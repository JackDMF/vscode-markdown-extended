import * as assert from 'assert';
import { Node } from 'prosemirror-model';
import { redo, undo } from 'prosemirror-history';
import { EditorState, TextSelection, Transaction } from 'prosemirror-state';
import { parseDocument, serializeDocument } from '../../../src/editor';
import { attrsEngineFor, currentInlineDefinition } from '../../../src/editor/inlineEngine';
import { editorSchema as S } from '../../../src/editor/schema';
import { causeReason } from '../../../src/editor/serialize';
import { settledDoc, typedBesideMark, typedOverSpace, typedWithSpace } from '../../../src/editor/webview/markSpace';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { editorPlugins } from '../../../src/editor/webview/plugins';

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
    assert.strictEqual(noteRefusal(tr), null, `${text} is refused`);
    return state.apply(tr);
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
            assert.strictEqual(typedWithSpace(state, 'n'), null);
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
            assert.strictEqual(typedWithSpace(state, 'n'), null, d);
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
        ['green around a link', 'Ein _[check](u)_ hier.\n', 'check', 'Ein n _[check](u)_ hier.\n'],
        ['a link whose whole text is green (written green outside, as after any edit)', 'Ein [_check_](u) hier.\n', 'check', 'Ein n _[check](u)_ hier.\n'],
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
        assert.strictEqual(typedOverSpace(own, ' '), null, 'the space of the file');

        const typed = key(state, 'n');
        const { head } = typed.selection;
        assert.ok(typedOverSpace(typed, ' '));
        assert.strictEqual(typedOverSpace(typed, 'x'), null);
        for (const away of [head - 2, head + 1]) {
            assert.strictEqual(typedOverSpace(caretAt(caretAt(typed, away), head), ' '), null, `the caret was at ${away - head}`);
        }
        const elsewhere = typed.apply(typed.tr.insertText('x', typed.doc.content.size - 1));
        assert.strictEqual(elsewhere.selection.head, head);
        assert.strictEqual(typedOverSpace(elsewhere, ' '), null);

        // Passed once: the next space is one of its own.
        const passed = key(typed, ' ');
        assert.strictEqual(passed.doc, typed.doc, 'nothing put in');
        assert.strictEqual(typedOverSpace(passed, ' '), null);
        assert.deepStrictEqual(around(key(passed, ' ')), ['Ein n  ', 'check hier.']);
    });

    test('formatting turned on before the space is passed is still on after it', () => {
        const typed = key(at('Ein _check_ hier.\n', 'check'), 'n');
        const bold = typed.apply(typed.tr.setStoredMarks([S.marks.strong.create({ markup: '**' })]));
        // Its own delimiter then stands against the green one, which the parser reads: no space.
        assert.strictEqual(write(type(bold, ' da').doc), 'Ein n **da**_check_ hier.\n');
    });

    test('one undo takes the letter and its space; redo brings both', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        for (const [text, saved] of [['n', 'Ein n _check_ hier.\n'], ['neu', 'Ein neu _check_ hier.\n']] as const) {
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
        assert.strictEqual(typedWithSpace(selected, 'n'), null, 'typed over a selection');
        assert.strictEqual(noteRefusal(selected.tr.insertText('n')), lost);
        for (const tr of [state.tr.insertText('neu'), state.tr.delete(head - 1, head)]) {
            assert.strictEqual(state.applyTransaction(tr).transactions.length, 0, 'not applied');
        }
    });
});

suite('Editor mark space: a composition right beside _x_ (#226)', () => {
    /** A step of composition `id`, as ProseMirror reads it: `text` in place of `[from, to)`. */
    const compose = (state: EditorState, id: number, from: number, to: number, text: string): Transaction =>
        (text === '' ? state.tr.delete(from, to) : state.tr.insertText(text, from, to)).setMeta('composition', id);

    test('its text is let through with nothing put in, written with the space meanwhile', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        const { head } = state.selection;
        let now = state;
        for (const [to, text, meanwhile] of [[head, '´', 'Ein ´_check_ hier.\n'], [head + 1, 'é', 'Ein é _check_ hier.\n'], [head + 1, 'éa', 'Ein éa _check_ hier.\n']] as const) {
            const tr = compose(now, 1, head, to, text);
            assert.strictEqual(typedBesideMark.owes(tr, now), text !== '´');
            now = now.apply(tr);
            assert.deepStrictEqual(around(now), [`Ein ${text}`, 'check hier.']);
            assert.strictEqual(write(settledDoc(now)), meanwhile);
        }
        // Given up: nothing is owed.
        now = now.apply(compose(now, 1, head, head + 2, ''));
        assert.strictEqual(write(settledDoc(now)), 'Ein _check_ hier.\n');
    });

    test('right after a mark turned off: the space goes before the composed text', () => {
        const state = at('Ein _check_.\n', 'check', 1);
        const { head } = state.selection;
        const off = state.apply(state.tr.setStoredMarks([]));
        const tr = compose(off, 1, head, head, 'é');
        assert.strictEqual(typedBesideMark.owes(tr, off), true);
        assert.strictEqual(write(settledDoc(off.apply(tr))), 'Ein _check_ é.\n');
    });

    test('a composition over a selection, or one no space would help, is refused as typed text is', () => {
        const state = at('Ein alt _check_ hier.\n', 'check');
        const { head } = state.selection;
        assert.strictEqual(typedBesideMark.owes(compose(state, 1, head - 4, head, 'é'), state), false);
        // A letter between a sidebar's marker and the mark: a space saves neither.
        const sidebar = at('Ein $x$_check_ hier.\n', 'check');
        const digit = compose(sidebar, 1, sidebar.selection.head, sidebar.selection.head, '5');
        assert.strictEqual(typedBesideMark.owes(digit, sidebar), noteRefusal(digit) !== null && typedWithSpace(sidebar, '5') !== null);
    });

    test('a step without a composition is never let through', () => {
        const state = at('Ein _check_ hier.\n', 'check');
        assert.strictEqual(typedBesideMark.owes(state.tr.insertText('n'), state), false);
    });
});
