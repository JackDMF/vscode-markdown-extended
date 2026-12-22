import * as assert from 'assert';
import { Node } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { DecorationSet } from 'prosemirror-view';
import { FindHit, countLabel, findHits, foldText, hitContext, occurrences, sameOrNext, seedModeOf, stepFromCaret, stepFromHit, wordAround } from '../../../src/editor/find';
import { parseDocument } from '../../../src/editor/parse';
import { DRAW_ALL, FindHost, drawnRange, findKey, findPlugin, seedOf } from '../../../src/editor/webview/find';
import { resyncTransaction } from '../../../src/editor/webview/resync';
import { hostEngine } from './helpers';

const md = hostEngine();
const docOf = (text: string): Node => parseDocument(md, text, {}).doc;
const noAtoms = () => '';

/** The text each hit covers in `doc` (a block's or a title's hits as `[kind]`). */
function covered(doc: Node, query: string, matchCase = false, atomText: (node: Node) => string = noAtoms): string[] {
    return findHits(doc, query, matchCase, atomText).hits.map(h => (h.kind === 'text' ? doc.textBetween(h.from, h.to) : `[${h.kind}]`));
}

/**
 * What the find bar searches and how it matches (roadmap 2B, `find.ts`):
 * the text the page shows, not the source; spaces and quotes folded as the
 * archive's JW texts print them; Match Case; a hit drawn as the word, or the
 * whole atom; and the bar's state as it follows changes and steps.
 */
suite('Editor find: what matches (2B)', () => {
    test('a typed space finds a no-break space and the narrow ones: "1. Johannes" finds 1. Johannes', () => {
        const doc = docOf('Lies 1. Johannes 4:8 und 21:3, 4 und Psalm 23.\n');
        assert.deepStrictEqual(covered(doc, '1. johannes'), ['1. Johannes']);
        assert.deepStrictEqual(covered(doc, '3, 4'), ['3, 4']);
        assert.deepStrictEqual(covered(doc, 'psalm 23'), ['Psalm 23']);
    });

    test('" finds „ “ ” and \' finds ’ ‘ ‚ — and nothing else is folded: ä is not a, ß is not ss', () => {
        const doc = docOf('Er sagte: „Gott ist Liebe“ und ‚gut‘, Jehovas Gottes’ Wort. Ärger, Straße.\n');
        assert.deepStrictEqual(covered(doc, '"gott ist liebe"'), ['„Gott ist Liebe“']);
        assert.deepStrictEqual(covered(doc, '\'gut\''), ['‚gut‘']);
        assert.deepStrictEqual(covered(doc, 'gottes\''), ['Gottes’']);
        assert.deepStrictEqual(covered(doc, 'arger'), []);
        assert.deepStrictEqual(covered(doc, 'strasse'), []);
        assert.deepStrictEqual(covered(doc, 'ärger'), ['Ärger']);
    });

    test('case is ignored unless Match Case is on', () => {
        const doc = docOf('Gott und gott und GOTT.\n');
        assert.deepStrictEqual(covered(doc, 'gott'), ['Gott', 'gott', 'GOTT']);
        assert.deepStrictEqual(covered(doc, 'Gott', true), ['Gott']);
    });

    test('marks do not split the text: "Gott" is found in Got*t*, as one hit over both pieces', () => {
        const doc = docOf('Gebrauch von Got*tes inspiriertem* Wort.\n');
        const { hits } = findHits(doc, 'gottes', false, noAtoms);
        assert.strictEqual(hits.length, 1);
        assert.strictEqual(doc.textBetween(hits[0].from, hits[0].to), 'Gottes');
        assert.deepStrictEqual(covered(doc, 'got*t'), [], 'the marker is not searched');
    });

    test('searched: headings, list items, quotes, table cells, code, a note\'s reference and text, sidebars, footnote texts', () => {
        const doc = docOf([
            '# Gott A',
            '',
            '- Gott B',
            '',
            '> Gott C',
            '',
            '| x |',
            '| - |',
            '| Gott D |',
            '',
            '```',
            'Gott E',
            '```',
            '',
            'Text ++Gott F|Gott G++ und $Gott H$ und @Gott I@ und Fußnote[^1].',
            '',
            '[^1]: Gott J',
            '',
        ].join('\n'));
        assert.deepStrictEqual(covered(doc, 'gott '), ['Gott ', 'Gott ', 'Gott ', 'Gott ', 'Gott ', 'Gott ', 'Gott ', 'Gott ', 'Gott ', 'Gott ']);
        assert.deepStrictEqual(covered(doc, 'gott').length, 10);
    });

    test('not searched: link targets, attributes, footnote labels, an inline footnote\'s text, the properties', () => {
        const doc = docOf([
            '---',
            'title: Gott',
            '---',
            '',
            'Ein [Link](https://gott.example/) und *Wort*{.gott} und[^gott] und^[Gott inline].',
            '',
            '[^gott]: Text.',
            '',
        ].join('\n'));
        assert.deepStrictEqual(covered(doc, 'gott'), []);
    });

    test('a hit does not run into a note or out of one', () => {
        const doc = docOf('Vor ++Jes. 1|Notiz++ nach.\n');
        assert.deepStrictEqual(covered(doc, 'vor jes'), []);
        assert.deepStrictEqual(covered(doc, 'jes. 1'), ['Jes. 1']);
        assert.deepStrictEqual(covered(doc, '1notiz'), []);
    });

    test('a source block\'s rendered text: each occurrence is a hit of its own, told apart by its ordinal; an admonition\'s title too', () => {
        const doc = docOf(['<div>raw</div>', '', '!!! note "Gott und wir"', '    Text mit Gott.', ''].join('\n'));
        const result = findHits(doc, 'gott', false, node => (node.type.name === 'raw_block' ? 'Gott im Block, Gott' : ''));
        assert.deepStrictEqual(result.hits.map(h => [h.kind, h.ordinal]), [['block', 0], ['block', 1], ['title', 0], ['text', 0]]);
        assert.strictEqual(result.hits[0].from, 0, 'the block\'s start');
        assert.strictEqual(result.hits[0].to, doc.child(0).nodeSize, 'and its end');
    });

    test('past 999 hits every one is found and counted — "5 of 1200" —, and the last is reached back from the first', () => {
        const doc = docOf(`${'a '.repeat(1200)}\n`);
        const result = findHits(doc, 'a', false, noAtoms);
        assert.strictEqual(result.hits.length, 1200);
        assert.strictEqual(countLabel('a', 4, result.hits.length, false), '5 of 1200');
        assert.strictEqual(countLabel('a', 1199, result.hits.length, true), '1200/1200', 'narrow');
        assert.strictEqual(stepFromHit(result.hits.length, 0, -1), 1199, 'back from the first: the 1200th');
        assert.strictEqual(stepFromCaret(result.hits, result.hits[1100].from, 1), 1100, 'from a caret far down');
    });

    test('the count: nothing for an empty field, "No results", "3 of 12", narrow "3/12"', () => {
        assert.strictEqual(countLabel('', -1, 0, false), '');
        assert.strictEqual(countLabel('x', -1, 0, false), 'No results');
        assert.strictEqual(countLabel('x', 2, 12, false), '3 of 12');
        assert.strictEqual(countLabel('x', 2, 12, true), '3/12');
    });

    test('folding keeps every length, so an index found is an index in the text', () => {
        const text = '„İst“ ’x’ ẞ';
        assert.strictEqual(foldText(text, false).length, text.length);
        assert.deepStrictEqual(occurrences('aaaa', 'aa', false), [0, 2], 'one occurrence after another, as an editor counts');
    });

    test('a step: forward the first hit at or after the caret, back the last before it — wrapping', () => {
        const doc = docOf('ab x ab x ab\n');
        const { hits } = findHits(doc, 'ab', false, noAtoms);
        assert.strictEqual(stepFromCaret(hits, hits[1].to, 1), 2, 'after Esc at a hit\'s end: the next');
        assert.strictEqual(stepFromCaret(hits, hits[1].to, -1), 1, 'and back: that hit again, as VS Code');
        assert.strictEqual(stepFromCaret(hits, hits[2].to, 1), 0, 'wraps forward');
        assert.strictEqual(stepFromCaret(hits, hits[0].from, -1), 2, 'and back');
        assert.strictEqual(stepFromHit(3, 2, 1), 0);
        assert.strictEqual(stepFromHit(3, 0, -1), 2);
    });

    test('what a screen reader hears: the words around the hit, not its whole block', () => {
        const doc = docOf(`${'Wort '.repeat(30)}Gott ${'Satz '.repeat(30)}\n`);
        const result = findHits(doc, 'gott', false, noAtoms);
        const said = hitContext(result, result.hits[0]);
        assert.ok(said.includes('Gott'), said);
        assert.ok(said.length < 80, said);
        assert.ok(!said.startsWith('ort'), 'cut at a word\'s edge');
    });

    test('VS Code\'s seeding setting as it reads it', () => {
        assert.strictEqual(seedModeOf(undefined), 'always');
        assert.strictEqual(seedModeOf('selection'), 'selection');
        assert.strictEqual(seedModeOf('never'), 'never');
        assert.strictEqual(seedModeOf(false), 'never');
        assert.deepStrictEqual(wordAround('ein Wort hier', 6), { start: 4, end: 8 });
        assert.strictEqual(wordAround('a  b', 2), null);
    });
});

suite('Editor find: the bar\'s state (2B)', () => {
    const host = (atom: (node: Node) => string = noAtoms): FindHost => ({ atomText: atom, seedMode: () => 'always' });

    /** A state of `text` with the find plugin, the caret at `caret` (a position). */
    function stateOf(text: string, caret = 1): EditorState {
        const doc = docOf(text);
        const state = EditorState.create({ doc, plugins: [findPlugin(host())] });
        return state.apply(state.tr.setSelection(TextSelection.create(doc, caret)));
    }
    const open = (state: EditorState, query: string, origin = state.selection.from) => state.apply(state.tr.setMeta(findKey, { kind: 'open', query, origin }));
    const step = (state: EditorState, direction: 1 | -1) => state.apply(state.tr.setMeta(findKey, { kind: 'step', direction }));
    /** What the view's timer sends once the typing pauses. */
    const refresh = (state: EditorState) => state.apply(state.tr.setMeta(findKey, { kind: 'refresh' }));
    const find = (state: EditorState) => findKey.getState(state) as NonNullable<ReturnType<typeof findKey.getState>>;
    const currentText = (state: EditorState) => {
        const s = find(state);
        const hit = s.result.hits[s.current];
        return hit === undefined ? null : `${state.doc.textBetween(hit.from, hit.to)}@${hit.from}`;
    };

    test('opening: the current hit is the first at or after the caret; Enter goes on from it, wrapping', () => {
        let state = stateOf('Gott eins, Gott zwei, Gott drei.\n', 8);
        state = open(state, 'gott');
        assert.strictEqual(find(state).current, 1);
        state = step(state, 1);
        assert.strictEqual(find(state).current, 2);
        state = step(state, 1);
        assert.strictEqual(find(state).current, 0, 'wraps');
        state = step(state, -1);
        assert.strictEqual(find(state).current, 2);
    });

    test('a step never moves the selection', () => {
        let state = open(stateOf('Gott und Gott.\n', 1), 'gott');
        const before = state.selection.toJSON();
        state = step(step(state, 1), 1);
        assert.deepStrictEqual(state.selection.toJSON(), before);
    });

    test('the document changes: the hits follow without a search; found again on refresh, the current hit the same occurrence, the count follows', () => {
        let state = open(stateOf('Gott eins, Gott zwei.\n', 1), 'gott');
        state = step(state, 1);
        const was = currentText(state);
        const moved = `Gott@${Number(was?.split('@')[1]) + 5}`;
        state = state.apply(state.tr.insertText('Gott ', 1));
        assert.strictEqual(find(state).stale, true, 'to be found again');
        assert.strictEqual(find(state).result.hits.length, 2, 'mapped, not searched: the typed one is not counted yet');
        assert.strictEqual(currentText(state), moved, 'the same occurrence, moved');
        state = refresh(state);
        assert.strictEqual(find(state).stale, false);
        assert.strictEqual(find(state).result.hits.length, 3);
        assert.strictEqual(currentText(state), moved, 'still the same occurrence');
    });

    test('the current hit removed: the next one is current', () => {
        let state = open(stateOf('Gott eins, Gott zwei, Gott drei.\n', 1), 'gott');
        state = step(state, 1);
        const { from, to } = find(state).result.hits[1];
        state = state.apply(state.tr.delete(from, to));
        assert.strictEqual(find(state).result.hits.length, 2);
        assert.strictEqual(find(state).current, 1, '"Gott drei" is now the second');
        state = refresh(state);
        assert.strictEqual(find(state).current, 1, 'and stays it when found again');
    });

    test('a caret moved since (a click into the page): the next step goes on from the caret, and so does a new query', () => {
        let state = open(stateOf('Gott eins, Gott zwei, Gott drei, Gott vier.\n', 1), 'gott');
        assert.strictEqual(find(state).current, 0);
        const third = find(state).result.hits[2];
        state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, third.from - 2)));
        state = step(state, 1);
        assert.strictEqual(find(state).current, 2, 'from the caret, not from the first hit');
        state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, find(state).result.hits[3].from)));
        state = state.apply(state.tr.setMeta(findKey, { kind: 'query', query: 'gott v' }));
        assert.strictEqual(currentText(state)?.startsWith('Gott v'), true);
    });

    test('closed, nothing is drawn and nothing is searched; the query is kept for the next opening', () => {
        let state = open(stateOf('Gott.\n'), 'gott');
        assert.ok(find(state).decorations.find().length > 0);
        state = state.apply(state.tr.setMeta(findKey, { kind: 'close' }));
        assert.strictEqual(find(state).decorations, DecorationSet.empty);
        assert.strictEqual(find(state).result.hits.length, 0);
        assert.strictEqual(find(state).query, 'gott');
        state = state.apply(state.tr.insertText('Gott ', 1));
        assert.strictEqual(find(state).result.hits.length, 0, 'a change under a closed bar finds nothing');
    });

    test('a hit across a mark\'s edge is drawn as pieces that open and close one box; the current one solid', () => {
        const state = open(stateOf('von Got*tes inspiriertem* Wort.\n'), 'gottes');
        const classes = find(state).decorations.find().map(d => (d as unknown as { type: { attrs: { class: string } } }).type.attrs.class);
        assert.deepStrictEqual(classes, ['mep-find-hit mep-find-current mep-find-start', 'mep-find-hit mep-find-current mep-find-end']);
    });

    test('a source block\'s hits are stepped one by one and drawn by the view, not as decorations in the text', () => {
        const doc = docOf('<div>raw</div>\n\nGott.\n');
        let state = EditorState.create({ doc, plugins: [findPlugin(host(n => (n.type.name === 'raw_block' ? 'Gott Gott' : '')))] });
        state = open(state, 'gott', 0);
        const classes = () => find(state).decorations.find().map(d => (d as unknown as { type: { attrs: { class: string } } }).type.attrs.class);
        assert.deepStrictEqual(find(state).result.hits.map(h => [h.kind, h.ordinal]), [['block', 0], ['block', 1], ['text', 0]]);
        assert.deepStrictEqual(classes(), ['mep-find-hit'], 'only the word in the text');
        state = step(state, 1);
        assert.strictEqual(find(state).current, 1, 'the block\'s second word');
        state = step(state, 1);
        assert.deepStrictEqual(classes(), ['mep-find-hit mep-find-current']);
    });

    test('a source block written anew the same (an Enter before it) keeps its hits and the current one; refresh keeps it too', () => {
        const doc = docOf('Davor.\n\n<div>raw</div>\n\nGott.\n');
        let state = EditorState.create({ doc, plugins: [findPlugin(host(n => (n.type.name === 'raw_block' ? 'Gott Gott' : '')))] });
        state = open(state, 'gott', 0);
        state = step(state, 1);
        assert.deepStrictEqual([find(state).current, find(state).result.hits[1].kind, find(state).result.hits[1].ordinal], [1, 'block', 1]);
        // The page's Enter at "Davor." writes the next block anew: replaced by the same node.
        let blockAt = -1;
        state.doc.forEach((node, offset) => {
            if (node.type.name === 'raw_block') {
                blockAt = offset;
            }
        });
        const block = state.doc.nodeAt(blockAt);
        assert.ok(block);
        const tr = state.tr.split(blockAt - 1);
        const at = tr.mapping.map(blockAt);
        tr.replaceWith(at, at + block.nodeSize, block.type.create(block.attrs));
        state = state.apply(tr);
        assert.strictEqual(find(state).result.hits.length, 3, 'the block\'s two hits stay');
        assert.deepStrictEqual([find(state).current, find(state).result.hits[1].ordinal], [1, 1], 'the current one the same word');
        state = refresh(state);
        assert.deepStrictEqual([find(state).current, find(state).result.hits.length], [1, 3], 'and after the search');
    });

    /** `text` with the find bar open on "gott" (a source block shows "Gott Gott"), stepped `steps` times from the start. */
    function blocksOpen(text: string, steps: number): EditorState {
        const doc = docOf(text);
        let state = EditorState.create({ doc, plugins: [findPlugin(host(n => (n.type.name === 'raw_block' ? 'Gott Gott' : '')))] });
        state = open(state, 'gott', 0);
        for (let i = 0; i < steps; i++) {
            state = step(state, 1);
        }
        return state;
    }
    /** The current hit as `[kind, which source block (0 for the first), ordinal]`. */
    const currentAtom = (state: EditorState) => {
        const s = find(state);
        const hit = s.result.hits[s.current];
        const blocks: number[] = [];
        state.doc.forEach((node, offset) => {
            if (node.type.name === 'raw_block') {
                blocks.push(offset);
            }
        });
        return [hit.kind, blocks.indexOf(hit.from), hit.ordinal];
    };

    test('a re-sync that writes a source block anew with a paragraph added before it: the current word in it stays current after the search', () => {
        const text = 'Davor.\n\n<div>raw</div>\n\nDanach.\n';
        let state = blocksOpen(text, 1);
        assert.deepStrictEqual(currentAtom(state), ['block', 0, 1], 'the block\'s second word');
        // One replace from the new paragraph to the changed last one, the block in it.
        state = state.apply(resyncTransaction(state, docOf(text.replace('Davor.\n', 'Davor.\n\nNeu.\n').replace('Danach.', 'Danach, neu.'))));
        assert.deepStrictEqual(currentAtom(state), ['block', 0, 1], 'meanwhile');
        state = refresh(state);
        assert.deepStrictEqual(currentAtom(state), ['block', 0, 1], 'after the search: not the block\'s first word');
    });

    test('the same with two identical source blocks: the current word in the second stays there, meanwhile and after the search', () => {
        const text = 'Davor.\n\n<div>raw</div>\n\nDazwischen.\n\n<div>raw</div>\n\nDanach.\n';
        let state = blocksOpen(text, 3);
        assert.deepStrictEqual(currentAtom(state), ['block', 1, 1]);
        state = state.apply(resyncTransaction(state, docOf(text.replace('Davor.\n', 'Davor.\n\nNeu.\n').replace('Danach.', 'Danach, neu.'))));
        assert.strictEqual(find(state).result.hits.length, 4, 'each block keeps its own two hits');
        assert.deepStrictEqual(currentAtom(state), ['block', 1, 1], 'meanwhile');
        state = refresh(state);
        assert.deepStrictEqual(currentAtom(state), ['block', 1, 1], 'after the search: not in the first block');
    });

    test('after a change, a word in an atom that is no longer where it stood: the next hit — a next atom\'s first word, not its word with the same ordinal', () => {
        const hit = (kind: FindHit['kind'], from: number, ordinal: number, run = 0): FindHit => ({ kind, from, to: from + 10, run, offset: 0, length: 4, ordinal });
        const hits = [hit('text', 1, 0), hit('block', 20, 0, 1), hit('block', 20, 1, 1), hit('block', 20, 2, 1), hit('text', 40, 0, 2)];
        assert.strictEqual(sameOrNext(hits, hit('block', 20, 1), { from: 20, to: 30, deleted: false }), 2, 'the same');
        assert.strictEqual(sameOrNext(hits, hit('block', 12, 2), { from: 12, to: 22, deleted: false }), 1, 'its atom gone: the next atom\'s first word');
        assert.strictEqual(sameOrNext(hits, hit('title', 12, 1), { from: 12, to: 13, deleted: false }), 1, 'another kind: the next hit');
        assert.strictEqual(sameOrNext(hits, hit('text', 12, 0), { from: 12, to: 16, deleted: false }), 1, 'a word in the text: the next hit');
    });

    test('the source block holding the current word deleted: after the search, the next block\'s first word is current', () => {
        const text = 'Davor.\n\n<div>eins</div>\n\nMitte.\n\n<div>zwei</div>\n\nDanach.\n';
        let state = blocksOpen(text, 1);
        assert.deepStrictEqual(currentAtom(state), ['block', 0, 1], 'the first block\'s second word');
        state = state.apply(resyncTransaction(state, docOf(text.replace('<div>eins</div>\n\n', ''))));
        state = refresh(state);
        assert.deepStrictEqual(currentAtom(state), ['block', 0, 0], 'the next block: its first word, not its second');
    });

    test('three identical source blocks, the first taken out and a paragraph added before them in one re-sync: the current word stays in its block', () => {
        const b = '<div>raw</div>\n\n';
        const text = `Davor.\n\n${b}${b}${b}Danach.\n`;
        let state = blocksOpen(text, 3);
        assert.deepStrictEqual(currentAtom(state), ['block', 1, 1], 'the second block\'s second word');
        state = state.apply(resyncTransaction(state, docOf(`Davor.\n\nNeu.\n\n${b}${b}Danach, neu.\n`)));
        state = refresh(state);
        assert.deepStrictEqual(currentAtom(state), ['block', 0, 1], 'the block once second, first now: not the third');
    });

    test('a twin added between two identical source blocks in one re-sync: which is which cannot be told — the first twin of the run, as before, never the one added', () => {
        const b = '<div>raw</div>\n\n';
        const text = `Davor.\n\n${b}Dazwischen.\n\n${b}Danach.\n`;
        let state = blocksOpen(text, 3);
        assert.deepStrictEqual(currentAtom(state), ['block', 1, 1], 'the second block\'s second word');
        state = state.apply(resyncTransaction(state, docOf(`Davor.\n\nNeu.\n\n${b}${b}Dazwischen.\n\n${b}Danach, neu.\n`)));
        state = refresh(state);
        assert.deepStrictEqual(currentAtom(state), ['block', 0, 1], 'the limit: the first of the twins, not the one added after it');
    });

    test('the search after a pause finds the hit that was current before the change, not the one standing in for it', () => {
        let state = open(stateOf('Gott eins, Gott zwei, Gott drei.\n', 1), 'gott');
        state = step(state, 1);
        const { from, to } = find(state).result.hits[1];
        state = state.apply(state.tr.delete(from, to));
        assert.strictEqual(find(state).current, 1, 'meanwhile "Gott drei" stands in');
        state = state.apply(state.tr.insertText('Gott', from));
        state = refresh(state);
        assert.strictEqual(currentText(state), `Gott@${from}`, 'the word typed again where the current one stood');
    });

    test('a step during the pause is the person\'s choice: the search after it keeps that hit, not the one current before the change', () => {
        let state = open(stateOf('Gott eins, Gott zwei, Gott drei.\n', 1), 'gott');
        state = state.apply(state.tr.insertText('x', state.doc.content.size - 1));
        state = step(state, 1);
        state = step(state, 1);
        assert.strictEqual(find(state).current, 2);
        state = refresh(state);
        assert.strictEqual(find(state).current, 2, '"Gott drei" stays current');
    });

    test(`past ${DRAW_ALL} hits only those near the screen are drawn, and the current one; up to it, all`, () => {
        let state = open(stateOf(`${'Gott '.repeat(3000)}\n`, 1), 'gott');
        const drawn = () => find(state).decorations.find().length;
        assert.strictEqual(find(state).result.hits.length, 3000);
        assert.ok(drawn() < 1000, `around the current one while no window is known (${drawn()})`);
        const far = find(state).result.hits[2500];
        state = state.apply(state.tr.setMeta(findKey, { kind: 'window', from: far.from, to: far.from + 100 }));
        const at = find(state).decorations.find().map(d => d.from);
        assert.ok(at.some(p => p >= far.from && p <= far.from + 100), 'those on screen');
        assert.ok(at.includes(find(state).result.hits[0].from), 'the current one, wherever it is');
        assert.ok(at.length < 1000, `not all (${at.length})`);
        const few = drawnRange(find(state).result.hits.slice(0, DRAW_ALL), 0, { from: 1, to: 2 });
        assert.deepStrictEqual(few, { lo: 0, hi: DRAW_ALL }, `up to ${DRAW_ALL}: all`);
    });

    test('Ctrl+F takes the selection, or the word at the caret — as VS Code\'s setting says', () => {
        let state = stateOf('Ein Wort hier.\n', 7);
        assert.deepStrictEqual(seedOf(state, 'always'), { text: 'Wort', from: 5 });
        assert.strictEqual(seedOf(state, 'selection'), null);
        assert.strictEqual(seedOf(state, 'never'), null);
        assert.strictEqual(seedOf(state, 'always', true), null, 'with the bar open, only a selection seeds');
        state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 9)));
        assert.deepStrictEqual(seedOf(state, 'selection'), { text: 'Ein Wort', from: 1 });
        assert.strictEqual(seedOf(state, 'never'), null, '"never": not even a selection');
        const two = stateOf('Eins.\n\nZwei.\n');
        const across = two.apply(two.tr.setSelection(TextSelection.create(two.doc, 2, 10)));
        assert.strictEqual(seedOf(across, 'always'), null, 'not across blocks');
    });
});
