/**
 * The review mode's state (1B, plan §5.5): the earlier version the page is
 * compared with, the changes of its document against it (`../changes.ts`)
 * and the change the reader is at. Plugin state, so it follows every
 * document: a change from outside — typing in the text diff beside, another
 * extension, another Visual Editor of the file — finds the changes again
 * against the same base, and the reader stays at the change they were at, or
 * the next one after where it stood.
 *
 * The page cannot type while it reviews (the lock), so documents are rare and
 * the changes are found again at once, in `apply`.
 *
 * No DOM here: the decorations, the bars and the hovers are `review.ts`'s.
 */

import type { Node } from 'prosemirror-model';
import { EditorState, PluginKey, StateField, Transaction } from 'prosemirror-state';
import { Change, Changes, diffDocs } from '../changes';
import type { ReviewSummary } from '../review';

export interface ReviewState {
    /** The earlier version, fixed at entry. */
    base: Node;
    /** Its text, as the page would write it: tells identical sides from sides that differ invisibly. */
    baseText: string;
    /** What it is called (`Compared with …`). */
    label: string;
    changes: Changes;
    /** The change the reader is at; -1 while there is none. */
    current: number;
    /** Where the current change starts, mapped through every change of the document since it was chosen. */
    anchor: number;
    /** Counts the moves to bring into view and say (an entry, a step): a new document moves nothing. */
    reveal: number;
    /** Counts the entries: a new base, drawn anew. */
    serial: number;
}

export type ReviewMeta =
    | { kind: 'start'; base: Node; baseText: string; label: string }
    | { kind: 'step'; direction: 1 | -1 }
    | { kind: 'end' };

export const reviewKey = new PluginKey<ReviewState | null>('mepReview');

/** The text a document writes, as the page writes it (`main.ts`, `serialize`). */
export type TextOf = (doc: Node) => string;

let serials = 0;

/** Where a change stands for stepping and for the caret: its start (a removal's widget position). */
export function changeAt(change: Change): number {
    return change.from;
}

/** The first change starting at or after `pos`; past the last, the first (wrapping, as a step does); -1 for none. */
export function firstFrom(list: readonly Change[], pos: number): number {
    if (list.length === 0) {
        return -1;
    }
    const at = list.findIndex(c => changeAt(c) >= pos);
    return at < 0 ? 0 : at;
}

/** One step from `current` in `direction`, wrapping round as VS Code's compare editor does. */
export function stepIndex(current: number, count: number, direction: 1 | -1): number {
    if (count === 0) {
        return -1;
    }
    if (current < 0) {
        return direction > 0 ? 0 : count - 1;
    }
    return (current + direction + count) % count;
}

function started(meta: Extract<ReviewMeta, { kind: 'start' }>, state: EditorState, textOf: TextOf): ReviewState {
    const changes = diffDocs(meta.base, state.doc, meta.baseText, textOf(state.doc));
    const current = changes.list.length > 0 ? 0 : -1;
    return {
        base: meta.base,
        baseText: meta.baseText,
        label: meta.label,
        changes,
        current,
        anchor: current < 0 ? 0 : changeAt(changes.list[current]),
        reveal: 1,
        serial: ++serials,
    };
}

/**
 * Where `pos` of the document before `tr` stands after it, by what changed
 * between the two documents, not by how the transaction said it: a document
 * from the host comes as one replacement of much more than changed (the
 * page's resync), which would carry every position inside it to its start.
 * Before the first difference a position stays; after the last it moves by
 * what was put in or taken out; inside it, it goes to where the difference
 * starts — the next change from there is the reader's.
 */
export function mapAcross(tr: Transaction, pos: number): number {
    const before = tr.before.content;
    const after = tr.doc.content;
    const start = before.findDiffStart(after);
    if (start === null || pos <= start) {
        return pos;
    }
    const end = before.findDiffEnd(after);
    if (end === null) {
        return pos;
    }
    // The two ends may overlap the start where the same text was put in next to itself: moved past it.
    const overlap = start - Math.min(end.a, end.b);
    const a = overlap > 0 ? end.a + overlap : end.a;
    const b = overlap > 0 ? end.b + overlap : end.b;
    return pos >= a ? pos + (b - a) : start;
}

/** The document changed under the review: its changes found again, the reader at the same change or the next one after it. */
function followed(s: ReviewState, tr: Transaction, textOf: TextOf): ReviewState {
    const anchor = mapAcross(tr, s.anchor);
    const changes = diffDocs(s.base, tr.doc, s.baseText, textOf(tr.doc));
    const current = firstFrom(changes.list, anchor);
    return { ...s, changes, current, anchor: current < 0 ? anchor : changeAt(changes.list[current]) };
}

/** The plugin's state field: `null` while the page does not review. */
export function reviewStateField(textOf: TextOf): StateField<ReviewState | null> {
    return {
        init: () => null,
        apply(tr, s, _old, state) {
            const meta = tr.getMeta(reviewKey) as ReviewMeta | undefined;
            if (meta?.kind === 'start') {
                return started(meta, state, textOf);
            }
            if (meta?.kind === 'end') {
                return null;
            }
            if (s === null) {
                return null;
            }
            let next = tr.docChanged ? followed(s, tr, textOf) : s;
            if (meta?.kind === 'step') {
                const current = stepIndex(next.current, next.changes.list.length, meta.direction);
                next = { ...next, current, anchor: current < 0 ? next.anchor : changeAt(next.changes.list[current]), reveal: next.reveal + 1 };
            }
            return next;
        },
    };
}

/** What the lock needs to know of the review (`../review.ts`); `null` while the page does not review. */
export function reviewSummary(state: EditorState): ReviewSummary | null {
    const s = reviewKey.getState(state);
    if (s === null || s === undefined) {
        return null;
    }
    return { index: s.current, count: s.changes.list.length, invisibleOnly: s.changes.invisibleOnly, identical: s.changes.identical, label: s.label };
}
