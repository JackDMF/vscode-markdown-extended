import * as assert from 'assert';
import { Node } from 'prosemirror-model';
import { deleteSelection, joinBackward, joinForward, setBlockType, splitBlock } from 'prosemirror-commands';
import { closeHistory, redo, undo } from 'prosemirror-history';
import { EditorState, TextSelection, Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { parseDocument, serializeDocument } from '../../../src/editor';
import { attrsEngineFor, currentInlineDefinition } from '../../../src/editor/inlineEngine';
import { editorSchema as S } from '../../../src/editor/schema';
import { causeReason } from '../../../src/editor/serialize';
import { settled, typedBesideMark, typedOverSpace, typedWithSpace } from '../../../src/editor/webview/markSpace';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { editorPlugins } from '../../../src/editor/webview/plugins';
import { hostEngine } from './helpers';

/**
 * The space put in where text is typed right beside a `_x_` or `__x__` run
 * (`markSpace.ts`, #226), on the page's state with all its plugins.
 * The caret is put beside a word the page shows.
 */

const write = (doc: Node) => serializeDocument({ doc, eol: '\n', tail: '' }, { defaultWrap: 90 });

/** The page's state for `source`, the caret right before (`side` -1) or right after `word`. */
function at(source: string, word: string, side: -1 | 1 = -1): EditorState {
    const definition = currentInlineDefinition();
    const state = EditorState.create({ doc: parseDocument(attrsEngineFor(definition), source, {}, definition).doc, plugins: editorPlugins() });
    let pos = -1;
    state.doc.descendants((node, start) => {
        if (pos < 0 && node.isText && (node.text ?? '').includes(word)) {
            pos = start + (node.text ?? '').indexOf(word) + (side < 0 ? 0 : word.length);
        }
        return pos < 0;
    });
    assert.ok(pos >= 0, `no ${word} in ${source}`);
    return caretAt(state, pos);
}

const caretAt = (state: EditorState, pos: number) => state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));

/** One key as the page takes it: the space passed or put in, else the text as ProseMirror inserts it, unless refused. */
function key(state: EditorState, text: string): EditorState {
    const tr = typedOverSpace(state, text) ?? typedWithSpace(state, text) ?? state.tr.insertText(text);
    const { state: next, transactions } = state.applyTransaction(tr);
    assert.ok(transactions.length > 0, `${text} is refused`);
    return next;
}

const type = (state: EditorState, text: string) => [...text].reduce(key, state);

/** The text right before and right after the caret, in its textblock. */
function around(state: EditorState): [string, string] {
    const { $head } = state.selection;
    return [$head.parent.textBetween(0, $head.parentOffset), $head.parent.textBetween($head.parentOffset, $head.parent.content.size)];
}

function run(state: EditorState, command: typeof undo): EditorState {
    let next = state;
    assert.ok(command(state, tr => { next = state.apply(tr); }));
    return next;
}

suite('Editor mark space: text typed right beside _x_ and __x__ (#226)', () => {
    for (const d of ['_', '__']) {
        test(`n, neu and neu mehr typed right before ${d}check${d}: one space, the caret before it`, () => {
            const state = at(`Ein ${d}check${d} hier.\n`, 'check');
            const one = key(state, 'n');
            assert.deepStrictEqual(around(one), ['Ein n', ' check hier.']);
            assert.strictEqual(write(one.doc), `Ein n ${d}check${d} hier.\n`);
            assert.strictEqual(write(type(state, 'neu').doc), `Ein neu ${d}check${d} hier.\n`);
            const passed = type(state, 'neu ');
            assert.deepStrictEqual(around(passed), ['Ein neu ', 'check hier.']);
            assert.strictEqual(write(type(state, 'neu mehr').doc), `Ein neu mehr ${d}check${d} hier.\n`);
            assert.deepStrictEqual(around(type(state, 'neu mehr')), ['Ein neu mehr', ' check hier.']);
        });

        test(`right after ${d}check${d}: typed text joins the mark; with the mark turned off it stands after a space`, () => {
            const state = at(`Ein ${d}check${d}.\n`, 'check', 1);
            assert.ok(typedWithSpace(state, 'n') === null);
            assert.strictEqual(write(type(state, 'neu').doc), `Ein ${d}checkneu${d}.\n`);
            const off = state.apply(state.tr.setStoredMarks([]));
            const typed = type(off, 'neu');
            assert.deepStrictEqual(around(typed), ['Ein check neu', '.']);
            assert.strictEqual(write(typed.doc), `Ein ${d}check${d} neu.\n`);
            // A space typed there is one the person typed: no letter follows the caret's own.
            assert.strictEqual(write(type(typed, ' da').doc), `Ein ${d}check${d} neu da.\n`);
        });
    }

    test('the parser decides: letters and digits of any script get a space, what it reads the mark beside gets none', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        for (const [text, spaced] of [['n', true], ['7', true], ['ä', true], ['漢', true], ['٣', true], ['(', false], ['„', false], ['-', false], ['/', false], ['*', false], [' ', false], [' ', false]] as const) {
            assert.strictEqual(typedWithSpace(state, text) !== null, spaced, text);
            assert.strictEqual(noteRefusal(state.tr.insertText(text)) !== null, spaced, text);
        }
        // After the bracket, a letter needs one again.
        assert.strictEqual(write(type(state, '(n').doc), 'Ein (n _check_ hier.\n');
    });

    test('*, **, ~~ and == stand against a letter: no space', () => {
        for (const d of ['*', '**', '~~', '==']) {
            const state = at(`Ein ${d}check${d} hier.\n`, 'check');
            assert.ok(typedWithSpace(state, 'n') === null, d);
            assert.strictEqual(write(type(state, 'neu').doc), `Ein neu${d}check${d} hier.\n`);
        }
    });

    for (const [name, source, word, saved] of [
        ['a heading', '## Ein _check_ hier\n', 'check', '## Ein n _check_ hier\n'],
        ['a list item', '- Ein _check_ hier\n', 'check', '- Ein n _check_ hier\n'],
        ['a table cell', '| a | b |\n| - | - |\n| Ein _check_ | x |\n', 'check', '| a             | b |\n| ------------- | - |\n| Ein n _check_ | x |\n'],
        ['a wrapped line\'s start', 'Ein\n_check_ hier.\n', 'check', 'Ein n _check_\nhier.\n'],
        ['after a bracket', 'Ein (_check_) hier.\n', 'check', 'Ein (n _check_) hier.\n'],
        ['violet in green', 'Ein _**check**_ hier.\n', 'check', 'Ein n _**check**_ hier.\n'],
        ['green in violet over the same word (written green outside, as after any edit)', 'Ein **_check_** hier.\n', 'check', 'Ein n _**check**_ hier.\n'],
        ['green inside a longer violet run: the space is violet as the letter', '**Ein _check_ hier**\n', 'check', '**Ein n _check_ hier**\n'],
        ['after a link, which typing does not extend', '[da](u)_check_ hier.\n', 'check', '[da](u)n _check_ hier.\n'],
        // The green goes inside the link, where the parser reads it against a letter (#237): no space needed.
        ['green around a link', 'Ein _[check](u)_ hier.\n', 'check', 'Ein n[_check_](u) hier.\n'],
        ['a link whose whole text is green', 'Ein [_check_](u) hier.\n', 'check', 'Ein n[_check_](u) hier.\n'],
        ['a link that starts green: the bracket stands between, no space', 'Ein [_check_ da](u) hier.\n', 'check', 'Ein n[_check_ da](u) hier.\n'],
        ['right after yellow, which the letter joins: no space', 'Ein *da*_check_ hier.\n', 'check', 'Ein *dan*_check_ hier.\n'],
        ['a run with attributes', 'Ein _check_{.x} hier.\n', 'check', 'Ein n _check_{.x} hier.\n'],
        ['after a sidenote', 'Ein ++a|b++_check_ hier.\n', 'check', 'Ein ++a|b++n _check_ hier.\n'],
        ['in a sidenote\'s text', 'Ein ++a|da _check_ hier++.\n', 'check', 'Ein ++a|da n _check_ hier++.\n'],
        ['a paragraph\'s start: the letter takes the mark, as before', '_check_ hier.\n', 'check', '_ncheck_ hier.\n'],
        ['a cell\'s start: the same', '| a |\n| - |\n| _check_ |\n', 'check', '| a        |\n| -------- |\n| _ncheck_ |\n'],
    ] as const) {
        test(`${name}: ${source.trim().split('\n').pop()} → ${saved.trim().split('\n').pop()}`, () => {
            assert.strictEqual(write(key(at(source, word), 'n').doc), saved);
        });
    }

    test('only the pending space is passed: not one typed, nor the same once the caret left or the text changed elsewhere', () => {
        const state = at('Ein _check_ hier.\n\nZweiter.\n', 'check');
        const own = caretAt(state, state.selection.head - 1);
        assert.deepStrictEqual(around(own), ['Ein', ' check hier.']);
        assert.ok(typedOverSpace(own, ' ') === null, 'the space of the file');

        const typed = key(state, 'n');
        const { head } = typed.selection;
        assert.ok(typedOverSpace(typed, ' '));
        assert.ok(typedOverSpace(typed, 'x') === null);
        for (const away of [head - 2, head + 1]) {
            assert.ok(typedOverSpace(caretAt(caretAt(typed, away), head), ' ') === null, `the caret was at ${away - head}`);
        }
        const elsewhere = typed.apply(typed.tr.insertText('x', typed.doc.content.size - 1));
        assert.strictEqual(elsewhere.selection.head, head);
        assert.ok(typedOverSpace(elsewhere, ' ') === null);

        // Passed once: the next space is one of its own.
        const passed = key(typed, ' ');
        assert.ok(passed.doc.eq(typed.doc), 'nothing put in');
        assert.ok(typedOverSpace(passed, ' ') === null);
        assert.deepStrictEqual(around(key(passed, ' ')), ['Ein n  ', 'check hier.']);
    });

    test('formatting turned on before the space is passed is still on after it', () => {
        const typed = key(at('Ein _check_ hier.\n', 'check'), 'n');
        const bold = typed.apply(typed.tr.setStoredMarks([S.marks.strong.create({ markup: '**' })]));
        // Its own delimiter then stands against the green one, which the parser reads: no space.
        assert.strictEqual(write(type(bold, ' da').doc), 'Ein n **da**_check_ hier.\n');
    });

    test('typed over a selection that held the space before the mark, or part of the mark: a space where the text needs one', () => {
        const state = at('Ein alt _check_ und __blau__ hier.\n', 'check');
        const { head } = state.selection;
        for (const [from, to, text, saved] of [
            [head - 4, head, 'neu', 'Ein neu _check_ und __blau__ hier.\n'],
            [head - 4, head, 'neu da', 'Ein neu da _check_ und __blau__ hier.\n'],
            [head - 4, head + 2, 'n', 'Ein n _eck_ und __blau__ hier.\n'],
            [head - 4, head, '(', 'Ein (_check_ und __blau__ hier.\n'],
            // Between two runs: a space on both sides.
            [head + 5, head + 10, 'n', 'Ein alt _check_ n __blau__ hier.\n'],
        ] as const) {
            const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
            const typed = type(selected, text);
            assert.strictEqual(write(typed.doc), saved);
            const undone = run(typed, undo);
            assert.strictEqual(write(undone.doc), write(state.doc), `${text}: one step`);
            assert.deepStrictEqual([undone.selection.from, undone.selection.to], [from, to]);
        }
    });

    test('a line broken before the pending space: no space at the new line\'s start, one undo back', () => {
        for (const breakLine of [splitBlock, (state: EditorState, dispatch?: (tr: Transaction) => void) => (dispatch?.(state.tr.replaceSelectionWith(S.nodes.hard_break.create())), true)]) {
            const typed = type(at('Ein _check_ hier.\n', 'check'), 'neu');
            let broken = typed;
            breakLine(typed, tr => { broken = typed.apply(closeHistory(tr)); });
            const { $head } = broken.selection;
            assert.strictEqual($head.nodeAfter?.text, 'check');
            assert.ok(run(broken, undo).doc.eq(typed.doc));
        }
        // Broken inside the typed text, the space is still needed.
        const typed = type(at('Ein _check_ hier.\n', 'check'), 'neu');
        const inside = caretAt(typed, typed.selection.head - 1);
        let broken = inside;
        splitBlock(inside, tr => { broken = inside.apply(tr); });
        assert.deepStrictEqual(around(broken), ['', 'u check hier.']);
    });

    test('one undo takes the letter and its space; redo brings both', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        for (const [text, saved] of [['n', 'Ein n _check_ hier.\n'], ['neu', 'Ein neu _check_ hier.\n'], ['neu mehr da', 'Ein neu mehr da _check_ hier.\n']] as const) {
            const typed = type(state, text);
            const undone = run(typed, undo);
            assert.strictEqual(write(undone.doc), 'Ein _check_ hier.\n');
            assert.strictEqual(undone.selection.head, state.selection.head);
            assert.strictEqual(write(run(undone, redo).doc), saved);
        }
        const off = at('Ein _check_.\n', 'check', 1);
        assert.strictEqual(write(run(type(off.apply(off.tr.setStoredMarks([])), 'neu'), undo).doc), 'Ein _check_.\n');
    });

    test('the typed text deleted takes the pending space along, one undo bringing both back; a space left behind stays', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        const typed = type(state, 'ne');
        const { head } = typed.selection;
        const one = typed.apply(typed.tr.delete(head - 1, head));
        assert.deepStrictEqual(around(one), ['Ein n', ' check hier.']);
        const none = one.apply(one.tr.delete(head - 2, head - 1));
        assert.deepStrictEqual(around(none), ['Ein ', 'check hier.']);
        assert.strictEqual(write(run(none, undo).doc).includes('  '), false);

        const left = caretAt(caretAt(typed, 1), head);
        assert.deepStrictEqual(around(left.apply(left.tr.delete(head - 2, head))), ['Ein ', ' check hier.']);

        const after = at('Ein _check_.\n', 'check', 1);
        const beside = key(after.apply(after.tr.setStoredMarks([])), 'n');
        const end = beside.selection.head;
        assert.deepStrictEqual(around(beside.apply(beside.tr.delete(end - 1, end))), ['Ein check', '.']);
    });

    test('every other edit against the mark is refused as before', () => {
        const state = at('Ein alt _check_ hier.\n', 'check');
        const { head } = state.selection;
        const lost = causeReason({ kind: 'lost', noun: 'emphasis' });
        assert.strictEqual(noteRefusal(state.tr.delete(head - 1, head)), lost, 'the space deleted');
        assert.strictEqual(noteRefusal(state.tr.insertText('neu')), lost, 'text pasted');
        assert.strictEqual(noteRefusal(state.tr.addMark(head - 3, head - 2, S.marks.em.create({ markup: '_' }))), lost, 'the mark on part of a word');
        const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, head - 4, head)));
        assert.strictEqual(noteRefusal(selected.tr.insertText('n')), lost, 'text pasted or dropped over a selection');
        for (const tr of [state.tr.insertText('neu'), state.tr.delete(head - 1, head)]) {
            assert.strictEqual(state.applyTransaction(tr).transactions.length, 0, 'not applied');
        }
    });
});

suite('Editor mark space: a composition right beside _x_ (#226)', () => {
    /** The owed spaces put in, as the page does once the composition is over. */
    const settle = (state: EditorState): EditorState => {
        const tr = settled(state);
        assert.ok(tr instanceof Transaction, 'a space is owed');
        return state.apply(tr);
    };

    /** A step of composition `id`, as ProseMirror reads it: `text` in place of `[from, to)`. */
    const compose = (state: EditorState, id: number, from: number, to: number, text: string): Transaction =>
        (text === '' ? state.tr.delete(from, to) : state.tr.insertText(text, from, to)).setMeta('composition', id);

    test('its text is let through with nothing put in, written with the space meanwhile', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        const { head } = state.selection;
        let now = state;
        for (const [to, text, meanwhile] of [[head, '´', 'Ein ´_check_ hier.\n'], [head + 1, 'é', 'Ein é _check_ hier.\n'], [head + 1, 'éa', 'Ein éa _check_ hier.\n']] as const) {
            const tr = compose(now, 1, head, to, text);
            now = now.apply(tr);
            assert.strictEqual(settled(now) instanceof Transaction, text !== '´', 'a space is owed');
            assert.deepStrictEqual(around(now), [`Ein ${text}`, 'check hier.']);
            assert.strictEqual(write(settled(now).doc), meanwhile);
        }
        // Given up: nothing is owed.
        now = now.apply(compose(now, 1, head, head + 2, ''));
        assert.strictEqual(write(settled(now).doc), 'Ein _check_ hier.\n');
    });

    test('right after a mark turned off: the space goes before the composed text', () => {
        const state = at('Ein _check_.\n', 'check', 1);
        const { head } = state.selection;
        const off = state.apply(state.tr.setStoredMarks([]));
        const tr = compose(off, 1, head, head, 'é');
        assert.strictEqual(typedBesideMark.owes(tr, off), true);
        assert.strictEqual(write(settled(off.apply(tr)).doc), 'Ein _check_ é.\n');
    });

    test('over a selection that held the space: the same', () => {
        const state = at('Ein alt _check_ hier.\n', 'check');
        const { head } = state.selection;
        let now = state.apply(compose(state, 1, head - 4, head, '´'));
        now = now.apply(compose(now, 1, head - 4, head - 3, 'é'));
        assert.deepStrictEqual(around(now), ['Ein é', 'check hier.']);
        assert.strictEqual(write(settled(now).doc), 'Ein é _check_ hier.\n');
        assert.strictEqual(write(run(settle(now), undo).doc), 'Ein alt _check_ hier.\n');
    });

    test('an owed space is kept through whatever comes before it is put in: typing elsewhere, another composition, undo and redo', () => {
        const state = at('Ein _check_ hier und __blau__.\n\nZweiter _gruen_ da.\n', 'check');
        const { head } = state.selection;
        const owing = state.apply(compose(state, 1, head, head, '한'));
        // Typed in the same paragraph, and in another.
        const end = owing.doc.content.size - 1;
        for (const [pos, saved] of [[head + 8, 'Ein 한 _check_ hXYier und __blau__.\n\nZweiter _gruen_ da.\n'], [end, 'Ein 한 _check_ hier und __blau__.\n\nZweiter _gruen_ da.XY\n']] as const) {
            const typed = type(caretAt(owing, pos), 'XY');
            assert.strictEqual(write(settled(typed).doc), saved);
            // Put in late, the space is in no one's step: the caret stays, and undo takes the typing alone.
            const done = settle(typed);
            assert.strictEqual(done.selection.head, typed.selection.head + 1);
            assert.strictEqual(write(run(done, undo).doc), 'Ein 한 _check_ hier und __blau__.\n\nZweiter _gruen_ da.\n');
        }
        // Another composition, left as the first: both are owed.
        const blue = end - 'Zweiter gruen da.'.length - 2 - '.'.length - 'blau'.length;
        const both = owing.apply(compose(caretAt(owing, blue), 2, blue, blue, '글'));
        assert.strictEqual(write(settled(both).doc), 'Ein 한 _check_ hier und 글 __blau__.\n\nZweiter _gruen_ da.\n');
        assert.strictEqual(write(settle(both).doc), write(settled(both).doc));
        // A redo that brings the composed text back before its space was in.
        const back = run(run(owing, undo), redo);
        assert.deepStrictEqual(around(back), ['Ein 한', 'check hier und blau.']);
        assert.strictEqual(write(settled(back).doc).split('\n')[0], 'Ein 한 _check_ hier und __blau__.');
    });

    test('its space goes in where the selection is not: the caret stays in the text it is in', () => {
        const state = at('Ein _check_ hier.\n\nZweiter da.\n', 'check');
        const { head } = state.selection;
        const owing = state.apply(compose(state, 1, head, head, '한'));
        assert.strictEqual(settle(owing).selection.head, owing.selection.head, 'before the space, where typing goes on');
        const away = caretAt(owing, owing.doc.content.size - 4);
        const [before, after] = around(away);
        assert.deepStrictEqual(around(settle(away)), [before, after]);
    });

    test('text that comes before the space is in, with no key to announce it: the space first, pending, and all of it one step', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        const { head } = state.selection;
        for (const [texts, shown] of [[['n', ' ', '('], ['Ein 한n (', 'check hier.']], [['n'], ['Ein 한n', ' check hier.']], [[' '], ['Ein 한 ', 'check hier.']]] as const) {
            const view = { state: state.apply(compose(state, 1, head, head, '한')), composing: false, dispatch(tr: Transaction) { this.state = this.state.apply(tr); } };
            for (const text of texts) {
                if (!typedBesideMark.type(view as unknown as EditorView, text)) {
                    view.dispatch(view.state.tr.insertText(text));
                }
            }
            assert.deepStrictEqual(around(view.state), shown);
            assert.ok(settled(view.state) === view.state, 'nothing is owed');
            assert.strictEqual(write(run(view.state, undo).doc), 'Ein _check_ hier.\n');
        }
    });

    test('one no space would help is refused as typed text is', () => {
        // A letter between a sidebar's marker and the mark: a space saves neither.
        const sidebar = at('Ein $x$_check_ hier.\n', 'check');
        const digit = compose(sidebar, 1, sidebar.selection.head, sidebar.selection.head, '5');
        assert.strictEqual(typedBesideMark.owes(digit, sidebar), noteRefusal(digit) !== null && typedWithSpace(sidebar, '5') !== null);
    });

    test('a step without a composition, nothing owed, is never let through', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        assert.strictEqual(typedBesideMark.owes(state.tr.insertText('n'), state), false);
    });
});

suite('Editor mark space: two lines joined at _x_ and __x__ (#234)', () => {
    /** The key's command as the page runs it, unless refused. */
    function join(state: EditorState, command: typeof undo): EditorState {
        let next = state;
        assert.ok(command(state, tr => {
            const applied = state.applyTransaction(tr);
            assert.ok(applied.transactions.length > 0, 'refused');
            next = applied.state;
        }), 'nothing to join');
        return next;
    }
    const backspace = (source: string, second: string) => join(at(source, second), joinBackward);
    const del = (source: string, first: string) => join(at(source, first, 1), joinForward);

    for (const d of ['_', '__']) {
        test(`Backspace at the start of ${d}check${d}, Delete at the end of the line before: one space, the caret before it, one undo`, () => {
            for (const [source, first, second, saved, before, after] of [
                [`Ein Wort\n\n${d}check${d} hier.\n`, 'Wort', 'check', `Ein Wort ${d}check${d} hier.\n`, 'Ein Wort', ' check hier.'],
                [`Ein ${d}check${d}\n\nmehr.\n`, 'check', 'mehr', `Ein ${d}check${d} mehr.\n`, 'Ein check', ' mehr.'],
            ] as const) {
                for (const [from, joined] of [[at(source, second), backspace(source, second)], [at(source, first, 1), del(source, first)]] as const) {
                    assert.strictEqual(write(joined.doc), saved);
                    assert.deepStrictEqual(around(joined), [before, after]);
                    const undone = run(joined, undo);
                    assert.ok(undone.doc.eq(from.doc), 'one step');
                    assert.strictEqual(undone.selection.head, from.selection.head);
                    assert.ok(run(undone, redo).doc.eq(joined.doc));
                    // The space is pending as beside typed text: typed, it is passed; Enter there parts the lines as they were.
                    const passed = key(joined, ' ');
                    assert.ok(passed.doc.eq(joined.doc));
                    assert.deepStrictEqual(around(passed), [`${before} `, after.slice(1)]);
                    assert.strictEqual(write(join(joined, splitBlock).doc), source);
                }
            }
        });
    }

    test('typed on at the join: before the space, which stays when that text is deleted again', () => {
        const typed = type(backspace('Ein Wort\n\n_check_ hier.\n', 'check'), 'en da');
        assert.strictEqual(write(typed.doc), 'Ein Worten da _check_ hier.\n');
        const { head } = typed.selection;
        assert.strictEqual(write(typed.apply(typed.tr.delete(head - 5, head)).doc), 'Ein Wort _check_ hier.\n');
    });

    for (const [name, source, second, saved] of [
        ['a heading', '## Titel\n\n_check_ hier\n', 'check', '## Titel _check_ hier\n'],
        ['a heading joined to a paragraph', 'Wort\n\n## _check_ hier\n', 'check', 'Wort _check_ hier\n'],
        ['a quote', '> Wort\n>\n> _check_ hier\n', 'check', '> Wort _check_ hier\n'],
        ['a list item\'s second paragraph', '1. Wort\n\n   _check_ hier\n', 'check', '1. Wort _check_ hier\n'],
        ['a digit', 'Vers 7\n\n_check_ hier\n', 'check', 'Vers 7 _check_ hier\n'],
        ['green against blue', 'Ein _Wort_\n\n__check__ hier\n', 'check', 'Ein _Wort_ __check__ hier\n'],
        ['violet around both: the space is violet', '**Wort**\n\n**_check_ hier**\n', 'check', '**Wort _check_ hier**\n'],
        // Where the parser needs none, none.
        ['a green link: the green inside it (#237)', 'Wort\n\n_[check](u)_ hier\n', 'check', 'Wort[_check_](u) hier\n'],
        ['after a full stop', 'Wort.\n\n_check_ hier\n', 'check', 'Wort._check_ hier\n'],
        ['after a bracket', 'Wort (\n\n_check_ hier\n', 'check', 'Wort (_check_ hier\n'],
        ['after violet', '**Wort**\n\n_check_ hier\n', 'check', '**Wort**_check_ hier\n'],
        ['green to green', 'Ein _Wort_\n\n_check_ hier\n', 'check', 'Ein _Wortcheck_ hier\n'],
        ['no mark', 'Wort\n\ncheck hier\n', 'check', 'Wortcheck hier\n'],
        ['yellow', 'Wort\n\n*check* hier\n', 'check', 'Wort*check* hier\n'],
        ['violet', 'Wort\n\n**check** hier\n', 'check', 'Wort**check** hier\n'],
        ['red', 'Wort\n\n~~check~~ hier\n', 'check', 'Wort~~check~~ hier\n'],
        ['orange', 'Wort\n\n==check== hier\n', 'check', 'Wort==check== hier\n'],
    ] as const) {
        test(`${name}: ${saved.trim()}`, () => {
            assert.strictEqual(write(backspace(source, second).doc), saved);
        });
    }

    test('a space at the line\'s end is not doubled', () => {
        const state = type(at('Wort\n\n_check_ hier\n', 'Wort', 1), ' ');
        assert.deepStrictEqual(around(join(state, joinForward)), ['Wort ', 'check hier']);
    });

    test('a list item: the first key makes it a paragraph of the item before, as ever, the second joins the lines', () => {
        const item = backspace('- Wort\n- _check_ hier\n', 'check');
        assert.strictEqual(write(item.doc), '- Wort\n\n  _check_ hier\n');
        assert.strictEqual(write(join(item, joinBackward).doc), '- Wort _check_ hier\n');
    });

    test('a hard break deleted joins its two lines alike', () => {
        const state = at('Wort\\\n_check_ hier\n', 'check');
        const { head } = state.selection;
        const joined = state.apply(state.tr.delete(head - 1, head));
        assert.strictEqual(write(joined.doc).replace('_\n', '_ '), 'Wort _check_ hier\n', 'wrapped at the width the lines had');
        assert.deepStrictEqual(around(joined), ['Wort', ' check hier']);
    });

    /** The selection from inside `first` (after `skip` characters) to right before `second`, deleted. */
    const deleted = (source: string, first: string, skip: number, second: string) => {
        const state = at(source, second);
        const from = at(source, first).selection.head + skip;
        return join(state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, state.selection.head))), deleteSelection);
    };

    test('a selection deleted from one line into the next, up to the mark or out of it, is the same join', () => {
        const joined = deleted('Ein Wort\n\nMitte\n\nDa _check_ hier.\n', 'Wort', 2, 'check');
        assert.strictEqual(write(joined.doc), 'Ein Wo _check_ hier.\n');
        assert.deepStrictEqual(around(joined), ['Ein Wo', ' check hier.']);
        assert.strictEqual(write(run(joined, undo).doc), 'Ein Wort\n\nMitte\n\nDa _check_ hier.\n');
        assert.strictEqual(write(deleted('Ein __check__ da\n\nNoch mehr.\n', 'check', 2, 'mehr').doc), 'Ein __ch__ mehr.\n');
        // Within one line it is words parted by a space no more: refused, as that space deleted is.
        const line = at('Ein Wort da _check_ hier.\n', 'check');
        const tr = line.tr.delete(line.selection.head - 5, line.selection.head);
        assert.strictEqual(line.applyTransaction(tr).transactions.length, 0);
    });

    test('in a table: from one cell, or one row, into another (#233)', () => {
        const table = '| a | b |\n| - | - |\n| eins | zwei |\n| drei | vier _check_ da |\n';
        for (const [first, rows] of [
            ['zwei', ['| eins | zw _check_ da |']],
            ['eins', ['| ei _check_ da |   |']],
            ['drei', ['| eins          | zwei |', '| dr _check_ da |      |']],
        ] as const) {
            const joined = deleted(table, first, 2, 'check');
            assert.deepStrictEqual(write(joined.doc).trim().split('\n').slice(2), rows);
            assert.strictEqual(write(run(joined, undo).doc), table);
        }
    });

    test('the space at a join stays where the block or the mark is changed right after it: no text was typed there to be deleted', () => {
        const joined = backspace('Ein Wort\n\n_check_ hier.\n', 'check');
        const from = joined.selection.head + 1;
        const to = from + 'check'.length;
        const em = S.marks.em;
        for (const [name, change, saved] of [
            ['a code block', (tr: Transaction) => tr.setBlockType(from, from, S.nodes.code_block), '```\nEin Wort check hier.\n```\n'],
            ['a heading', (tr: Transaction) => tr.setBlockType(from, from, S.nodes.heading, { level: 2 }), '## Ein Wort _check_ hier.\n'],
            ['the mark removed', (tr: Transaction) => tr.removeMark(from, to, em), 'Ein Wort check hier.\n'],
            ['another delimiter', (tr: Transaction) => tr.addMark(from, to, em.create({ markup: '*' })), 'Ein Wort *check* hier.\n'],
            ['another mark', (tr: Transaction) => tr.removeMark(from, to, em).addMark(from, to, S.marks.mark.create()), 'Ein Wort ==check== hier.\n'],
        ] as const) {
            assert.strictEqual(write(joined.applyTransaction(change(joined.tr)).state.doc), saved, name);
        }
        const asCode = join(joined, setBlockType(S.nodes.code_block) as typeof undo);
        assert.strictEqual(asCode.doc.textContent, 'Ein Wort check hier.', 'by the menu\'s command');
    });

    test('every selection across a table and the paragraphs around it, deleted: never refused but within one line, and saved as shown', () => {
        const host = hostEngine();
        const shown = (doc: Node) => {
            const out: string[] = [];
            doc.descendants(node => {
                out.push(...[...(node.text ?? '')].filter(ch => /\S/.test(ch)).map(ch => `${ch}[${node.marks.map(m => m.type.name + String(m.attrs.markup ?? '')).sort().join('+')}]`));
            });
            return out.join(' ');
        };
        let deletions = 0;
        for (const source of [
            'Vor da\n\n| aa | bb |\n| - | - |\n| eins | zwei |\n| drei | vier |\n\nNach da\n',
            'Vor _da_ x\n\n| a _b_ c | bb |\n| - | - |\n| eins | a __zw__ ei |\n| d *re* i | vier _ch_ x |\n\nNach __da__ y\n',
        ]) {
            const definition = currentInlineDefinition();
            const state = EditorState.create({ doc: parseDocument(attrsEngineFor(definition), source, {}, definition).doc, plugins: editorPlugins() });
            const places: number[] = [];
            for (let pos = 0; pos <= state.doc.content.size; pos++) {
                if (state.doc.resolve(pos).parent.inlineContent) {
                    places.push(pos);
                }
            }
            for (const from of places) {
                for (const to of places.filter(pos => pos > from)) {
                    const selected = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
                    const what = `${state.doc.textBetween(from, to, '|')} in ${source}`;
                    const { state: next, transactions } = selected.applyTransaction(selected.tr.deleteSelection());
                    if (transactions.length === 0) {
                        assert.ok(source.includes('_') && selected.selection.$from.sameParent(selected.selection.$to), `refused: ${what}`);
                        continue;
                    }
                    assert.strictEqual(shown(parseDocument(host, write(next.doc), {}).doc), shown(next.doc), what);
                    deletions++;
                }
            }
        }
        assert.ok(deletions > 2000, String(deletions));
    });

    test('text pasted over the line\'s end is no join: refused where a letter of it stands against the mark', () => {
        const state = at('Ein Wort\n\n_check_ hier.\n', 'check');
        const { head } = state.selection;
        assert.strictEqual(state.applyTransaction(state.tr.insertText('neu', head - 4, head)).transactions.length, 0);
    });

    test('every line\'s end against every line\'s start: joined, read back as shown, every delimiter kept, a space only where the parser needs one', () => {
        const ends = ['Wort', 'Wort 7', 'Wort.', 'Wort (', 'Wort *da*', 'Wort _da_', 'Wort **da**', 'Wort __da__', 'Wort ~~da~~', 'Wort ==da==', 'Wort _**da**_', 'Wort __*da*__', 'Wort [da](u)', 'Wort `da`', 'Wort ^da^', 'Wort _da_{.x}', 'Wort ++a|b++', 'Wort https://x.de/a'];
        const starts = ['check hier', '*check* hier', '_check_ hier', '**check** hier', '__check__ hier', '~~check~~ hier', '==check== hier', '_**check** da_ hier', '**_check_ da** hier', '__*check*__ hier', '_[check](u)_ hier', '[_check_ da](u) hier', '_check_{.x} hier', '`check` hier', '(_check_) hier'];
        /** What is shown: each character but white space with its marks, emphasis by its delimiter. */
        const shown = (doc: Node) => {
            const out: string[] = [];
            doc.descendants(node => {
                const marks = node.marks.filter(m => m.type !== S.marks.link).map(m => m.type.name + String(m.attrs.markup ?? '') + String(m.attrs.literal ?? '')).sort().join('+');
                out.push(...[...(node.text ?? '')].filter(ch => /\S/.test(ch)).map(ch => `${ch}[${marks}]`));
            });
            return out.join(' ');
        };
        const definition = currentInlineDefinition();
        // Read back by the host's engine, not the page's the edits are checked with.
        const host = hostEngine();
        let spaced = 0;
        let refused = 0;
        for (const end of ends) {
            for (const start of starts) {
                const source = `${end}\n\n${start}\n`;
                let state = EditorState.create({ doc: parseDocument(attrsEngineFor(definition), source, {}, definition).doc, plugins: editorPlugins() });
                state = caretAt(state, state.doc.child(0).nodeSize + 1);
                let joining: Transaction | undefined;
                assert.ok(joinBackward(state, tr => { joining = tr; }));
                const { state: next, transactions } = state.applyTransaction(joining as Transaction);
                if (transactions.length === 0) {
                    refused++;
                    continue;
                }
                const written = write(next.doc);
                assert.strictEqual(shown(next.doc), shown(state.doc), `${source} → ${written}`);
                assert.strictEqual(shown(parseDocument(host, written, {}).doc), shown(state.doc), `${source} → ${written}`);
                const space = next.doc.textContent.length - state.doc.textContent.length;
                assert.ok(space === 0 || (space === 1 && noteRefusal(joining as Transaction) !== null), written);
                spaced += space;
            }
        }
        assert.ok(spaced > 30, String(spaced));
        assert.strictEqual(refused, 0, `refused: ${refused}`);
    });
});
