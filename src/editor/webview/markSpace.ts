/**
 * The space the editor puts in itself when text is typed right beside an
 * emphasised (`_x_`) or strongly emphasised (`__x__`) run (#226).
 *
 * The parser reads no `_` or `__` against a letter or digit, and the save
 * never writes another delimiter for it (another mark, another colour), so
 * `n` typed right before `_word_` cannot be saved as it stands. Typed text is
 * given a space there: `n _word_`, the caret between the two, so typing goes on
 * as `neu _word_`. Text typed right after a run joins its mark, as it always
 * has; only where it does not (the formatting turned off before typing) it is
 * kept off the same way: `_word_ n`.
 *
 * Whether a space is needed is the parser's answer, never a list of
 * characters: the edit as typed is asked of the filter's own check
 * (`noteRefusal`), then the edit with the space. So `(` gets none. Every other
 * edit that would lose the mark — a paste, a deletion, text typed over a
 * selection, the mark put on part of a word — is the filter's to refuse.
 *
 * The space stays *pending* while the caret is in the text typed beside it, as
 * a bracket an editor closes itself does: a space typed right before it goes
 * past it instead of doubling it, and deleting all of that text takes the space
 * along. It is an ordinary space once the caret leaves or anything else in
 * the document changes; a space a person typed is never pending.
 *
 * A composition (an input method, a dead key: `´` then `é`) is never changed
 * while it runs: the page shows the text against the run until it ends, let
 * through by the filter (`owes`) only where the space will keep the mark, and
 * the space comes with its end, in the same step of the history. What is
 * written meanwhile has the space already (`settledDoc`).
 */
import { Fragment, Mark, Node } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, TextSelection, Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { opensInsideWords } from '../../syntax/markers';
import { HISTORY_META, isRepair } from '../fidelity';
import { editorSchema } from '../schema';
import { TypedBesideMark, noteRefusal } from './notes';

interface Range {
    from: number;
    to: number;
}

/** A space the editor put in, and the text typed beside it: `space` is `to` before a run, `from - 1` after one. */
interface Pending extends Range {
    space: number;
}

/** The text of the composition `id` as it stands in the document. */
interface Composed extends Range {
    id: unknown;
    /** It replaced a selection: no text typed at a caret, so the filter's to refuse. */
    over: boolean;
}

interface MarkSpaceState {
    pending: Pending | null;
    composed: Composed | null;
    /** Where the space the composed text needs goes once the composition ends (`owes`). */
    owed: Gap | null;
}

/** A side of a text that meets a `_` or `__` run, and the marks a space there carries. */
interface Gap {
    side: 'before run' | 'after run';
    marks: readonly Mark[];
}

const NOTHING: MarkSpaceState = { pending: null, composed: null, owed: null };

const key = new PluginKey<MarkSpaceState>('mepMarkSpace');

/** Whether `mark` is written with a delimiter the parser does not read against a letter or digit (`_`, `__`). */
function keptOffWords(mark: Mark): boolean {
    return (mark.type === editorSchema.marks.em || mark.type === editorSchema.marks.strong) && !opensInsideWords(String(mark.attrs.markup));
}

/**
 * Where text with `marks` in `[from, to)` meets a `_` or `__` run it is not
 * part of: the one after it first. A space there carries what both sides do
 * (the bold around both), so it ends no mark and starts none.
 */
function gapsBeside(doc: Node, { from, to }: Range, marks: readonly Mark[]): Gap[] {
    const gaps: Gap[] = [];
    const meet = (side: Gap['side'], node: Node | null) => {
        if (node?.marks.some(m => keptOffWords(m) && !m.isInSet(marks))) {
            gaps.push({ side, marks: marks.filter(m => m.isInSet(node.marks)) });
        }
    };
    meet('before run', doc.resolve(to).nodeAfter);
    meet('after run', doc.resolve(from).nodeBefore);
    return gaps;
}

/**
 * `tr` with `[from, to)` replaced by `content` and the space of `gap`, the
 * caret `caret` characters into the content, and the space pending. One step,
 * so text typed on is beside it for the history and joins its group.
 */
function withSpace(tr: Transaction, { from, to }: Range, content: Fragment, gap: Gap, caret: number): Transaction {
    const space = Fragment.from(editorSchema.text(' ', gap.marks));
    const before = gap.side === 'before run';
    const start = before ? from : from + 1;
    const end = start + content.size;
    tr.replaceWith(from, to, before ? content.append(space) : space.append(content));
    const pending: Pending = { from: start, to: end, space: before ? end : from };
    return tr.setSelection(TextSelection.create(tr.doc, start + caret)).setMeta(key, pending);
}

/**
 * `text` typed at the caret beside a `_` or `__` run, with the space that keeps
 * the run's mark; `null` where no space is needed, or none would do.
 */
export function typedWithSpace(state: EditorState, text: string): Transaction | null {
    const sel = state.selection;
    if (!(sel instanceof TextSelection) || !sel.empty) {
        return null;
    }
    const at = { from: sel.head, to: sel.head };
    // The marks `insertText` gives it.
    const marks = state.storedMarks ?? sel.$head.marks();
    const gaps = gapsBeside(state.doc, at, marks);
    if (gaps.length === 0 || noteRefusal(state.tr.insertText(text)) === null) {
        return null;
    }
    const content = Fragment.from(editorSchema.text(text, marks));
    return gaps.map(gap => withSpace(state.tr, at, content, gap, text.length)).find(tr => noteRefusal(tr) === null) ?? null;
}

/** A space typed right before the pending one: the caret past it, nothing put in. `null` where none is pending there. */
export function typedOverSpace(state: EditorState, text: string): Transaction | null {
    const pending = key.getState(state)?.pending ?? null;
    const sel = state.selection;
    if (pending === null || text !== ' ' || !(sel instanceof TextSelection) || !sel.empty || sel.head !== pending.space) {
        return null;
    }
    const tr = state.tr.setSelection(TextSelection.create(state.doc, pending.space + 1));
    // Formatting turned on before the space is still on after it, as after a typed one.
    return state.storedMarks === null ? tr : tr.setStoredMarks(state.storedMarks);
}

/** The space the composed text of `state` is owed, put in: in the composition's own step of the history. `null` where none is. */
function settling(state: EditorState): Transaction | null {
    const { composed, owed } = key.getState(state) ?? NOTHING;
    if (composed === null || owed === null) {
        return null;
    }
    const content = state.doc.slice(composed.from, composed.to).content;
    const caret = Math.min(Math.max(state.selection.head, composed.from), composed.to) - composed.from;
    return withSpace(state.tr, composed, content, owed, caret).setMeta('composition', composed.id);
}

/** The document as a composition ending now would leave it: what is written while one runs, so the host never gets a mark's delimiters as text. */
export function settledDoc(state: EditorState): Node {
    return settling(state)?.doc ?? state.doc;
}

/** `range` carried through `tr`, and whether `tr` changed text outside it (a plugin's repair sets attributes, no text). */
function carried(range: Range, tr: Transaction): { range: Range; outside: boolean } {
    let { from, to } = range;
    let outside = false;
    for (const map of tr.mapping.maps) {
        map.forEach((start, end) => {
            outside ||= (start < from || end > to) && !isRepair(tr);
        });
        from = map.map(from, -1);
        to = map.map(to, 1);
    }
    return { range: { from, to }, outside };
}

function pendingAfter(tr: Transaction, pending: Pending | null): Pending | null {
    const set = tr.getMeta(key) as Pending | undefined;
    if (set !== undefined || pending === null) {
        return set ?? null;
    }
    const { range, outside } = carried(pending, tr);
    const { from, to } = tr.selection;
    if (outside || from < range.from || to > range.to) {
        return null;
    }
    return { ...range, space: pending.space < pending.from ? range.from - 1 : range.to };
}

/** The text of the composition `tr` is part of, after it: what it wrote before, and what `tr` changed. */
function composedAfter(tr: Transaction, composed: Composed | null): Composed | null {
    const id: unknown = tr.getMeta('composition');
    if (id === undefined || !tr.docChanged || tr.getMeta(key) !== undefined) {
        if (composed === null || tr.getMeta(key) !== undefined) {
            return null;
        }
        const { range } = carried(composed, tr);
        return range.from < range.to ? { ...composed, ...range } : null;
    }
    let now = composed !== null && composed.id === id ? composed : null;
    for (const map of tr.mapping.maps) {
        const earlier = now;
        map.forEach((start, end, newStart, newEnd) => {
            const over = earlier === null ? start < end : earlier.over || start < earlier.from || end > earlier.to;
            now = earlier === null
                ? { id, from: newStart, to: newEnd, over }
                : { id, from: Math.min(map.map(earlier.from, -1), newStart), to: Math.max(map.map(earlier.to, 1), newEnd), over };
        });
    }
    return now;
}

/**
 * The space the composed text needs after `tr`, a step of its composition: the
 * one with which the edit is read back as shown. `null` where it needs none, or
 * none would do.
 */
function owedAfter(tr: Transaction, composed: Composed | null): Gap | null {
    if (composed === null || composed.over || composed.from >= composed.to) {
        return null;
    }
    const gaps = gapsBeside(tr.doc, composed, tr.doc.resolve(composed.from).nodeAfter?.marks ?? []);
    if (gaps.length === 0 || noteRefusal(tr) === null) {
        return null;
    }
    const content = tr.doc.slice(composed.from, composed.to).content;
    return gaps.find(gap => {
        const spaced = EditorState.create({ doc: tr.before }).tr;
        tr.steps.forEach(step => spaced.step(step));
        return noteRefusal(withSpace(spaced, composed, content, gap, 0)) === null;
    }) ?? null;
}

/** What each step of a composition leaves, asked by the filter and again as it is applied. */
const composing = new WeakMap<Transaction, { composed: Composed | null; owed: Gap | null }>();

function compositionAfter(tr: Transaction, value: MarkSpaceState): { composed: Composed | null; owed: Gap | null } {
    const known = composing.get(tr);
    if (known !== undefined) {
        return known;
    }
    const composed = composedAfter(tr, value.composed);
    const own = tr.docChanged && tr.getMeta('composition') !== undefined;
    const after = { composed, owed: composed === null ? null : own ? owedAfter(tr, composed) : value.owed };
    composing.set(tr, after);
    return after;
}

/** The composition over: the space its text is owed put in. Whether there was one. */
function settle(view: EditorView): boolean {
    const tr = settling(view.state);
    if (tr === null) {
        return false;
    }
    view.dispatch(tr.scrollIntoView());
    return true;
}

/** `text` typed at the caret: the pending space passed, or one put in. Whether it was handled here. */
function type(view: EditorView, text: string): boolean {
    const tr = typedOverSpace(view.state, text) ?? typedWithSpace(view.state, text);
    if (tr === null) {
        return false;
    }
    view.dispatch(tr.scrollIntoView());
    return true;
}

/** What the notes' plugin asks of this one: text it puts in itself beside a note, and the edits its filter lets through. */
export const typedBesideMark: TypedBesideMark = {
    type,
    owes: (tr, state) => tr.getMeta('composition') !== undefined && compositionAfter(tr, key.getState(state) ?? NOTHING).owed !== null,
};

/** After the input rules: a block typed as Markdown at a line's start (`1. `) is a block first. */
export function markSpacePlugin(): Plugin {
    return new Plugin<MarkSpaceState>({
        key,
        state: {
            init: () => NOTHING,
            apply(tr, value) {
                const { composed, owed } = compositionAfter(tr, value);
                const pending = pendingAfter(tr, value.pending);
                return pending === null && composed === null ? NOTHING : { pending, composed, owed };
            },
        },
        // All the text beside the pending space deleted: the space goes with it, in the same step of the history.
        appendTransaction(transactions, _oldState, state) {
            const pending = key.getState(state)?.pending ?? null;
            if (pending === null || pending.from < pending.to
                || transactions.some(tr => tr.getMeta(HISTORY_META) !== undefined || tr.getMeta('composition') !== undefined)) {
                return null;
            }
            const tr = state.tr.delete(pending.space, pending.space + 1);
            return noteRefusal(tr) === null ? tr : null;
        },
        props: {
            handleTextInput(view, from, to, text, deflt) {
                if (view.composing || deflt().getMeta('composition') !== undefined) {
                    return false;
                }
                // Typed before the end of the composition was heard (`compositionend` below): its space first.
                if (settle(view)) {
                    if (!type(view, text)) {
                        view.dispatch(view.state.tr.insertText(text).scrollIntoView());
                    }
                    return true;
                }
                return from === to && from === view.state.selection.head && type(view, text);
            },
            handleDOMEvents: {
                // After ProseMirror has read the composition's last text, as its input rules wait for it.
                compositionend(view) {
                    setTimeout(() => {
                        if (!view.isDestroyed && !view.composing) {
                            settle(view);
                        }
                    });
                    return false;
                },
            },
        },
    });
}
