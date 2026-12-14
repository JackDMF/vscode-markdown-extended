import * as assert from 'assert';
import { Node } from 'prosemirror-model';
import { EditorState, Plugin, TextSelection, Transaction } from 'prosemirror-state';
import { parseDocument } from '../../../src/editor/parse';
import { createPositionMap } from '../../../src/editor/positions';
import { ReviewMeta, firstFrom, reviewKey, reviewStateField, reviewSummary, stepIndex } from '../../../src/editor/webview/reviewState';
import { hostEngine } from './helpers';

const md = hostEngine();
const parsed = (text: string) => parseDocument(md, text, {});
const textOf = (doc: Node) => createPositionMap({ doc, eol: '\n', tail: '' }, { defaultWrap: 90 }).text;

const BASE = [
    'One small step here.',
    '',
    'Two words stay.',
    '',
    'Three is plain.',
    '',
    'Four ends it.',
    '',
].join('\n');

/** Three changes: a word added in the first paragraph, a word replaced in the third, a paragraph removed (the fourth). */
const CURRENT = [
    'One very small step here.',
    '',
    'Two words stay.',
    '',
    'Three is bold.',
    '',
].join('\n');

function stateOf(text: string): EditorState {
    return EditorState.create({ doc: parsed(text).doc, plugins: [new Plugin({ key: reviewKey, state: reviewStateField(textOf) })] });
}

function meta(state: EditorState, m: ReviewMeta): EditorState {
    return state.apply(state.tr.setMeta(reviewKey, m));
}

function start(state: EditorState, base = BASE): EditorState {
    const doc = parsed(base).doc;
    return meta(state, { kind: 'start', base: doc, baseText: textOf(doc), label: 'Sample.md (HEAD)' });
}

/** The current document with `text` put in at `pos`, as a change from outside does. */
function insertAt(state: EditorState, pos: number, text: string): EditorState {
    const tr: Transaction = state.tr.insertText(text, pos);
    return state.apply(tr);
}

/** The review's state, changes as their start positions. */
function seen(state: EditorState) {
    const s = reviewKey.getState(state);
    assert.ok(s);
    return { current: s.current, count: s.changes.list.length, at: s.changes.list.map(c => c.from), reveal: s.reveal };
}

suite('Editor review: the state', () => {
    test('none until it starts; at start, change 1 of 3; the summary for the lock', () => {
        let state = stateOf(CURRENT);
        assert.strictEqual(reviewKey.getState(state), null);
        assert.strictEqual(reviewSummary(state), null);
        state = start(state);
        assert.deepStrictEqual({ current: seen(state).current, count: seen(state).count }, { current: 0, count: 3 });
        assert.deepStrictEqual(reviewSummary(state), { index: 0, count: 3, invisibleOnly: false, identical: false, label: 'Sample.md (HEAD)' });
        assert.strictEqual(meta(state, { kind: 'end' }).plugins.length, 1);
        assert.strictEqual(reviewKey.getState(meta(state, { kind: 'end' })), null);
    });

    test('a step goes on and wraps round both ways; each step is one more to reveal', () => {
        let state = start(stateOf(CURRENT));
        const r = seen(state).reveal;
        state = meta(state, { kind: 'step', direction: 1 });
        assert.strictEqual(seen(state).current, 1);
        state = meta(state, { kind: 'step', direction: 1 });
        state = meta(state, { kind: 'step', direction: 1 });
        assert.strictEqual(seen(state).current, 0, 'past the last, the first');
        state = meta(state, { kind: 'step', direction: -1 });
        assert.strictEqual(seen(state).current, 2, 'before the first, the last');
        assert.strictEqual(seen(state).reveal, r + 4);
        assert.strictEqual(stepIndex(-1, 0, 1), -1);
        assert.strictEqual(stepIndex(-1, 4, -1), 3);
        assert.strictEqual(firstFrom([], 3), -1);
    });

    test('identical sides and invisible-only sides: nothing to step through', () => {
        const same = start(stateOf(BASE));
        assert.deepStrictEqual(reviewSummary(same), { index: -1, count: 0, invisibleOnly: false, identical: true, label: 'Sample.md (HEAD)' });
        const wrapped = start(stateOf(BASE.replace('Two words stay.', 'Two words\nstay.')));
        assert.deepStrictEqual(reviewSummary(wrapped), { index: -1, count: 0, invisibleOnly: true, identical: false, label: 'Sample.md (HEAD)' });
        assert.strictEqual(seen(meta(same, { kind: 'step', direction: 1 })).current, -1);
    });

    test('a change of the document before the current change: found again, the reader at the same change', () => {
        let state = meta(start(stateOf(CURRENT)), { kind: 'step', direction: 1 });
        const was = seen(state);
        assert.strictEqual(was.current, 1);
        // Words put into the second paragraph, before the third paragraph's change: a fourth change, before it.
        state = insertAt(state, state.doc.child(0).nodeSize + 1 + 'Two'.length, ' more');
        const now = seen(state);
        assert.strictEqual(now.count, 4);
        assert.strictEqual(now.current, 2, 'still the "bold" change, now the third');
        assert.strictEqual(state.doc.textBetween(now.at[now.current], now.at[now.current] + 4), 'bold');
        assert.strictEqual(now.reveal, was.reveal, 'a document moves nothing into view');
    });

    test('a document from the host replacing the whole text, a paragraph put in before the current change: the reader at the same change', () => {
        let state = meta(start(stateOf(CURRENT)), { kind: 'step', direction: 1 });
        assert.strictEqual(seen(state).current, 1);
        // The page's resync: one replacement of everything, as a document from the host is taken in.
        const next = parsed(`Zero comes first.\n\n${CURRENT}`).doc;
        state = state.apply(state.tr.replaceWith(0, state.doc.content.size, next.content));
        const now = seen(state);
        assert.strictEqual(now.count, 4);
        assert.strictEqual(now.current, 2, 'still the "bold" change, now the third');
        assert.strictEqual(state.doc.textBetween(now.at[now.current], now.at[now.current] + 4), 'bold');
    });

    test('a change of the document after the current change: the reader stays where they were', () => {
        let state = start(stateOf(CURRENT));
        state = insertAt(state, state.doc.content.size - 2, ' again');
        const now = seen(state);
        assert.strictEqual(now.current, 0);
        assert.strictEqual(state.doc.textBetween(now.at[0], now.at[0] + 4), 'very');
    });

    test('the current change itself gone (the word taken out outside): the next one after where it stood', () => {
        let state = start(stateOf(CURRENT));
        const at = seen(state).at[0];
        // "very " deleted: the first paragraph is as the base's again.
        state = state.apply(state.tr.delete(at, at + 'very '.length));
        const now = seen(state);
        assert.strictEqual(now.count, 2);
        assert.strictEqual(now.current, 0, 'the next change after where it stood');
        assert.strictEqual(state.doc.textBetween(now.at[0], now.at[0] + 4), 'bold');
    });

    test('the caret moving changes nothing; a new start replaces the base and begins at change 1', () => {
        let state = meta(start(stateOf(CURRENT)), { kind: 'step', direction: 1 });
        const before = reviewKey.getState(state);
        state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 3)));
        assert.strictEqual(reviewKey.getState(state), before);
        state = start(state, CURRENT.replace('very ', ''));
        assert.deepStrictEqual({ current: seen(state).current, count: seen(state).count }, { current: 0, count: 1 });
    });
});
