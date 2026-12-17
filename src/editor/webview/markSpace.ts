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
 * kept off the same way: `_word_ n`. Text typed over a selection the same.
 *
 * Whether a space is needed is the parser's answer, never a list of
 * characters: the edit as typed is asked of the filter's own check
 * (`noteRefusal`), then the edit with the space. So `(` gets none. Every other
 * edit that would lose the mark — a paste, the space between two words
 * deleted, the mark put on part of a word — is the filter's to refuse.
 *
 * Two lines joined (#234) are given one as well: Backspace at the start of
 * `_word_`'s paragraph, Delete at the end of the one before, a selection
 * deleted from one line into another — whatever deletes the end of a line
 * between a letter and a run (`joinsIn`). The filter lets the edit through, and
 * the space follows in the same dispatch and the same step of the history
 * (`joining`), the caret before it.
 *
 * The space stays *pending* while the caret is in the text typed beside it, or
 * at the join, as a bracket an editor closes itself does: a space typed right
 * before it goes past it instead of doubling it, and it goes again where it
 * keeps nothing apart any more — all of that text deleted, or a line broken
 * before it. It is an ordinary space once the caret leaves or anything else in
 * the document changes; a space a person typed is never pending.
 *
 * A composition (an input method, a dead key: `´` then `é`) is never changed
 * while it runs: the page shows its text against the run, and the space is
 * *owed*. Owed spaces are places in the document, kept through every change
 * until they are put in or no longer needed, so however a composition is left —
 * ended, clicked away from, the page locked meanwhile, another one started —
 * none is forgotten. The filter lets an edit through where its document stands
 * with the owed spaces in (`owes`), what is written has them already
 * (`settled`), and they go into the page as soon as no composition runs and
 * the page is not locked: at the latest before the next key acts, or text
 * comes in without one, so that however fast it follows, the composed text is
 * still the last change and the space pending beside it, in its step.
 */
import { Mark, Node } from 'prosemirror-model';
import { undoDepth } from 'prosemirror-history';
import { EditorState, Plugin, PluginKey, TextSelection, Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { opensInsideWords } from '../../syntax/markers';
import { HISTORY_META, PRESERVE_SOURCE_META, asRepair, isRepair } from '../fidelity';
import { editorSchema } from '../schema';
import { TypedBesideMark, noteRefusal } from './notes';
import { readUnreadClick } from './unreadClick';

interface Range {
    from: number;
    to: number;
}

/** A space the editor put in, and the text typed beside it, none yet at a join: `space` is `to` before a run and at a join, `from - 1` after one. */
interface Pending extends Range {
    space: number;
}

interface MarkSpaceState {
    pending: Pending | null;
    /** The text of the composition `id`, while its last step is the document's last change. */
    composed: (Range & { id: unknown }) | null;
    /** Where the document needs a space that is not in yet, each between a run and the text against it; ascending. */
    owed: readonly number[];
}

const NOTHING: MarkSpaceState = { pending: null, composed: null, owed: [] };

const key = new PluginKey<MarkSpaceState>('mepMarkSpace');

/** Whether `mark` is written with a delimiter the parser does not read against a letter or digit (`_`, `__`). */
export function keptOffWords(mark: Mark): boolean {
    return (mark.type === editorSchema.marks.em || mark.type === editorSchema.marks.strong) && !opensInsideWords(String(mark.attrs.markup));
}

/** The side of `pos` a `_` or `__` run stands on, right against what is no part of it: `after` it first. `null` where none does, or a space is between. */
function runBeside(doc: Node, pos: number): 'before' | 'after' | null {
    const { nodeBefore, nodeAfter } = doc.resolve(pos);
    if (nodeBefore === null || nodeAfter === null || /\s$/.test(nodeBefore.text ?? '') || /^\s/.test(nodeAfter.text ?? '')) {
        return null;
    }
    const meets = (run: Node, other: Node) => run.marks.some(m => keptOffWords(m) && !m.isInSet(other.marks));
    return meets(nodeAfter, nodeBefore) ? 'after' : meets(nodeBefore, nodeAfter) ? 'before' : null;
}

/** The space that keeps the two sides of `pos` apart: it carries what both do (the bold around both), so it ends no mark and starts none. */
function spaceAt(doc: Node, pos: number): Node {
    const { nodeBefore, nodeAfter } = doc.resolve(pos);
    return editorSchema.text(' ', nodeBefore?.marks.filter(m => m.isInSet(nodeAfter?.marks ?? [])));
}

/**
 * `tr`, which put the text of `range` in, with a space at each of `places`, its
 * ends: the caret at the text's end, the space there pending, else the one
 * before it. The text and its spaces as one step, so text typed on is beside
 * them for the history and joins it.
 */
function withSpace(tr: Transaction, { from, to }: Range, places: readonly number[]): Transaction {
    const before = places.includes(from) ? [spaceAt(tr.doc, from)] : [];
    const after = places.includes(to) ? [spaceAt(tr.doc, to)] : [];
    const text: Node[] = [];
    tr.doc.slice(from, to).content.forEach(node => { text.push(node); });
    tr.replaceWith(from, to, [...before, ...text, ...after]);
    const start = from + before.length;
    const end = to + before.length;
    const pending: Pending = { from: start, to: end, space: after.length > 0 ? end : from };
    return tr.setSelection(TextSelection.create(tr.doc, pending.to)).setMeta(key, pending);
}

/**
 * `text` typed at the caret or over a selection, beside a `_` or `__` run, with
 * the space that keeps the run's mark; `null` where no space is needed, or
 * none would do.
 */
export function typedWithSpace(state: EditorState, text: string): Transaction | null {
    const sel = state.selection;
    if (!(sel instanceof TextSelection) || text === '') {
        return null;
    }
    const typed = () => state.tr.insertText(text);
    const plain = typed();
    const range = { from: sel.from, to: sel.from + text.length };
    if (plain.doc.content.size < range.to || plain.doc.textBetween(range.from, range.to) !== text) {
        return null;
    }
    const places = [range.to, range.from].filter(at => runBeside(plain.doc, at) !== null);
    if (places.length === 0 || stands(plain, state)) {
        return null;
    }
    return [...places.map(at => [at]), places].map(at => withSpace(typed(), range, at)).find(tr => stands(tr, state)) ?? null;
}

/**
 * A space typed right before the pending one: the caret past it, nothing put
 * in. `null` where none is pending there. The space is replaced by itself
 * where that joins the typing's step of the history, so the next word does
 * too, as after any space; a step of its own would undo nothing to be seen.
 */
export function typedOverSpace(state: EditorState, text: string): Transaction | null {
    const pending = key.getState(state)?.pending ?? null;
    const sel = state.selection;
    if (pending === null || text !== ' ' || !(sel instanceof TextSelection) || !sel.empty || sel.head !== pending.space) {
        return null;
    }
    const past = (tr: Transaction) => {
        tr.setSelection(TextSelection.create(tr.doc, pending.space + 1));
        // Formatting turned on before the space is still on after it, as after a typed one.
        return state.storedMarks === null ? tr : tr.setStoredMarks(state.storedMarks);
    };
    const replaced = past(state.tr.replace(pending.space, pending.space + 1, state.doc.slice(pending.space, pending.space + 1)));
    const next = state.applyTransaction(replaced);
    return next.transactions.length > 0 && undoDepth(next.state) === undoDepth(state) ? replaced : past(state.tr);
}

/** Each page state's owed spaces put in, asked many times over for one state. */
const settledOf = new WeakMap<EditorState, Transaction | null>();

/**
 * The transaction that puts the owed spaces in; `null` where none is owed. The
 * selection stays where it is, at a space on the text's side of it. Part of
 * the composition's step of the history while that is the last change; later,
 * outside the history, so that no undo of another step takes the space alone.
 */
function settling(state: EditorState): Transaction | null {
    const known = settledOf.get(state);
    if (known !== undefined) {
        return known;
    }
    const { composed, owed } = key.getState(state) ?? NOTHING;
    let tr: Transaction | null = null;
    if (owed.length > 0) {
        tr = state.tr;
        const after = (pos: number) => pos + owed.filter(at => at < pos || (at === pos && runBeside(state.doc, at) === 'before')).length;
        for (const at of [...owed].reverse()) {
            tr.insert(at, spaceAt(state.doc, at));
        }
        const sel = state.selection;
        if (sel instanceof TextSelection) {
            tr.setSelection(TextSelection.create(tr.doc, after(sel.anchor), after(sel.head)));
        }
        if (composed === null) {
            tr.setMeta('addToHistory', false);
        } else {
            tr.setMeta('composition', composed.id);
            const at = owed.find(o => o === composed.to || o === composed.from);
            const range = { from: after(composed.from), to: after(composed.to) };
            // Pending where the caret is still in the text; once it has left, the space is an ordinary one.
            if (at !== undefined && tr.selection.from >= range.from && tr.selection.to <= range.to) {
                tr.setMeta(key, { ...range, space: at === composed.to ? range.to : range.from - 1 } satisfies Pending);
            }
        }
    }
    settledOf.set(state, tr);
    return tr;
}

/**
 * The page with the spaces it still owes: what is written, so the host never
 * gets a mark's delimiters as text, whatever a composition has left undone.
 */
export function settled(state: EditorState): Pick<EditorState, 'doc' | 'selection'> {
    return settling(state) ?? state;
}

/** The ranges `tr` changed, in its document. */
export function changedRanges(tr: Transaction): Range[] {
    const ranges: Range[] = [];
    tr.mapping.maps.forEach((map, i) => {
        const later = tr.mapping.slice(i + 1);
        map.forEach((_start, _end, from, to) => ranges.push({ from: later.map(from, -1), to: later.map(to, 1) }));
    });
    return ranges;
}

/** The places in the top-level blocks `tr` changed where a run stands against other text. */
function meetingsIn(tr: Transaction): number[] {
    const places: number[] = [];
    const changed = changedRanges(tr);
    tr.doc.forEach((block, offset) => {
        if (changed.some(r => r.from < offset + block.nodeSize && r.to > offset)) {
            block.descendants((node, pos) => {
                if (node.isInline && runBeside(tr.doc, offset + 1 + pos) !== null) {
                    places.push(offset + 1 + pos);
                }
            });
        }
    });
    return places;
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

/** The text of the composition `tr` is a step of, after it: what it wrote before, and what `tr` changed beside it. */
function composedAfter(tr: Transaction, composed: MarkSpaceState['composed']): MarkSpaceState['composed'] {
    if (!tr.docChanged) {
        return composed;
    }
    if (isRepair(tr)) {
        return composed && { ...composed, ...carried(composed, tr).range };
    }
    const id: unknown = tr.getMeta('composition');
    if (id === undefined || tr.getMeta(key) !== undefined) {
        return null;
    }
    const earlier = composed !== null && composed.id === id ? carried(composed, tr) : null;
    if (earlier !== null && !earlier.outside) {
        return { id, ...earlier.range };
    }
    const changed = changedRanges(tr);
    return changed.length === 0 ? null : { id, from: Math.min(...changed.map(r => r.from)), to: Math.max(...changed.map(r => r.to)) };
}

/** What the filter's check says of `tr` with a space at each of `places` as well. */
function readsWith(tr: Transaction, places: readonly number[]): boolean {
    const probe = EditorState.create({ doc: tr.before }).tr;
    tr.steps.forEach(step => probe.step(step));
    for (const at of [...places].sort((a, b) => b - a)) {
        probe.insert(at, spaceAt(tr.doc, at));
    }
    return noteRefusal(probe) === null;
}

/**
 * Where `tr` deleted the end of a line — of a paragraph, an item, a cell, or a
 * hard break — and a run now stands against the text of the other line. Only
 * where nothing was put in between: a paste over the line's end is no join.
 */
function joinsIn(tr: Transaction): number[] {
    const back = tr.mapping.invert();
    return changedRanges(tr).filter(r => r.from === r.to && runBeside(tr.doc, r.from) !== null).map(r => r.from).filter(at => {
        const from = back.map(at, -1);
        const to = back.map(at, 1);
        let lineEnd = !tr.before.resolve(from).sameParent(tr.before.resolve(to));
        tr.before.nodesBetween(from, to, node => {
            lineEnd ||= node.type === editorSchema.nodes.hard_break;
        });
        return lineEnd;
    });
}

interface Owing {
    owed: readonly number[];
    /** Those of them where `tr` joined two lines: put in at once (`joining`). */
    joins?: readonly number[];
    /** The document stands only with owed spaces in, and does with them. */
    stands: boolean;
}

/** What each transaction leaves owed, asked by the filter and again as it is applied. */
const owings = new WeakMap<Transaction, { before: readonly number[]; owing: Owing }>();

/**
 * The places the document needs a space at after `tr`: those owed before, where
 * a run still stands against other text, the ends of what a composition put
 * in, where two lines were joined, and what an undo or redo, which is never
 * refused, brought together. A block whose content is the same keeps its
 * places; for the others the parser is asked again which are needed.
 */
function owingAfter(tr: Transaction, before: readonly number[]): Owing {
    const known = owings.get(tr);
    if (known !== undefined && known.before === before) {
        return known.owing;
    }
    const owing = findOwing(tr, before);
    owings.set(tr, { before, owing });
    return owing;
}

function findOwing(tr: Transaction, before: readonly number[]): Owing {
    const composing = tr.getMeta('composition') !== undefined;
    const history = tr.getMeta(HISTORY_META) !== undefined;
    if (!tr.docChanged) {
        return { owed: before, stands: false };
    }
    // Never in the host's document (a re-sync), nor after a repair of an edit already checked.
    const joins = composing || history || isRepair(tr) || tr.getMeta(PRESERVE_SOURCE_META) === true ? [] : joinsIn(tr);
    if (before.length === 0 && !composing && !history && joins.length === 0) {
        return { owed: before, stands: false };
    }
    const meets = (at: number) => runBeside(tr.doc, at) !== null;
    const unique = (places: number[]) => [...new Set(places)].sort((a, b) => a - b);
    const blockAt = (doc: Node, at: number) => doc.child(doc.resolve(at).index(0));
    const far: number[] = [];
    const near: number[] = [];
    for (const at of before) {
        const now = [tr.mapping.map(at, 1), tr.mapping.map(at, -1)].find(meets);
        if (now !== undefined) {
            (blockAt(tr.before, at).content.eq(blockAt(tr.doc, now).content) ? far : near).push(now);
        }
    }
    const kept = unique([...far, ...near]);
    if (isRepair(tr)) {
        return { owed: kept, stands: false };
    }
    const made = unique(history ? meetingsIn(tr) : composing ? changedRanges(tr).flatMap(r => [r.to, r.from]).filter(meets) : joins)
        .filter(at => !kept.includes(at));
    if (kept.length + made.length === 0) {
        return { owed: [], stands: false };
    }
    const reads = (places: readonly number[]) => readsWith(tr, [...far, ...places]);
    let needed = [[], near, ...made.map(at => [...near, at]), [...near, ...made]].find(reads);
    if (needed === undefined) {
        return { owed: kept, stands: false };
    }
    for (const at of needed.length > 1 ? needed : []) {
        const without = needed.filter(other => other !== at);
        needed = reads(without) ? without : needed;
    }
    return { owed: unique([...far, ...needed]), joins: joins.filter(at => needed.includes(at)), stands: true };
}

/**
 * The spaces of the lines `transactions` joined, put into `state`, the document
 * after them: a repair (`asRepair`), as the filter let the join through with
 * them in (`owes`). A caret at a join stays before the space, which is pending
 * there. `null` where there is none to put in.
 */
function joining(transactions: readonly Transaction[], state: EditorState): Transaction | null {
    const places = new Set<number>();
    transactions.forEach((tr, i) => {
        for (const at of owings.get(tr)?.owing.joins ?? []) {
            const now = transactions.slice(i + 1).reduce((pos, later) => later.mapping.map(pos, -1), at);
            if (runBeside(state.doc, now) !== null) {
                places.add(now);
            }
        }
    });
    if (places.size === 0) {
        return null;
    }
    const tr = state.tr;
    for (const at of [...places].sort((a, b) => b - a)) {
        tr.insert(at, spaceAt(state.doc, at));
    }
    const sel = state.selection;
    if (sel instanceof TextSelection) {
        const after = (pos: number) => pos + [...places].filter(at => at < pos).length;
        tr.setSelection(TextSelection.create(tr.doc, after(sel.anchor), after(sel.head)));
        if (sel.empty && places.has(sel.head)) {
            const at = tr.selection.head;
            tr.setMeta(key, { from: at, to: at, space: at } satisfies Pending);
        }
    }
    return asRepair(tr);
}

/** Whether the save reads `tr` back as shown, the spaces still owed in `state` put in. */
function stands(tr: Transaction, state: EditorState): boolean {
    return noteRefusal(tr) === null || owingAfter(tr, (key.getState(state) ?? NOTHING).owed).stands;
}

/**
 * `text` typed at the selection: the pending space passed, or one put in. An
 * owed one goes in first, and the text then is typed here whatever it is:
 * where the caller would put it is a place in the document before. Whether it
 * was handled here.
 */
function type(view: EditorView, text: string): boolean {
    const owed = view.composing ? null : settling(view.state);
    if (owed !== null) {
        view.dispatch(owed);
    }
    const tr = typedOverSpace(view.state, text) ?? typedWithSpace(view.state, text) ?? (owed === null ? null : view.state.tr.insertText(text));
    if (tr === null) {
        return false;
    }
    view.dispatch(tr.scrollIntoView());
    return true;
}

/** What the notes' plugin asks of this one: text it puts in itself beside a note, and the edits its filter lets through. */
export const typedBesideMark: TypedBesideMark = {
    type,
    owes: (tr, state) => owingAfter(tr, (key.getState(state) ?? NOTHING).owed).stands,
};

/** The pending space of `before` where the text typed beside it is gone, or a line starts at it now: it keeps nothing apart. */
function idleSpace(before: EditorState, transactions: readonly Transaction[], state: EditorState): number | null {
    const pending = key.getState(before)?.pending ?? null;
    if (pending === null || transactions.some(tr => tr.getMeta(HISTORY_META) !== undefined)) {
        return null;
    }
    let { from, to, space } = pending;
    for (const { mapping } of transactions) {
        const moved = mapping.mapResult(space, 1);
        if (moved.deleted) {
            return null;
        }
        [from, to, space] = [mapping.map(from, -1), mapping.map(to, 1), moved.pos];
    }
    const $space = state.doc.resolve(space);
    if (!$space.parent.isTextblock || $space.nodeAfter?.isText !== true || !($space.nodeAfter.text ?? '').startsWith(' ')) {
        return null;
    }
    const lineStart = pending.space === pending.to && ($space.nodeBefore === null || $space.nodeBefore.type === editorSchema.nodes.hard_break);
    // At a join nothing is typed yet: what changes there, the block's type or the mark, deletes no text.
    const emptied = pending.from < pending.to && from === to && !transactions.some(tr => tr.getMeta('composition') !== undefined);
    return lineStart || emptied ? space : null;
}

/**
 * A composition that is over though no `compositionend` said so — its text was
 * drawn anew under it, as where the page was locked — ended for ProseMirror
 * too, which would take every key after it for the input method's.
 */
function endLostComposition(view: EditorView): void {
    if (view.composing) {
        view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    }
}

/** The owed spaces put in, once nothing is in the way of it: after the events of the moment, the selection as the browser shows it. */
class Settling {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private wasLocked = false;

    constructor(private readonly view: EditorView, private readonly locked: () => boolean) {
        this.soon();
    }

    update(): void {
        const locked = this.locked();
        if (this.wasLocked && !locked) {
            // Locking and unlocking draw the page anew: no composition from before goes on.
            endLostComposition(this.view);
        }
        this.wasLocked = locked;
        this.soon();
    }

    destroy(): void {
        clearTimeout(this.timer);
    }

    soon(): void {
        if (this.timer === undefined && this.due()) {
            this.timer = setTimeout(() => this.now());
        }
    }

    private due(): boolean {
        return !this.view.composing && !this.locked() && (key.getState(this.view.state) ?? NOTHING).owed.length > 0;
    }

    now(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        if (!this.due()) {
            return;
        }
        if (this.view.hasFocus()) {
            // A click that ended the composition: ProseMirror reads where it put the caret before the space is drawn.
            readUnreadClick(this.view);
        }
        const tr = this.due() ? settling(this.view.state) : null;
        if (tr !== null) {
            this.view.dispatch(tr);
        }
    }
}

/**
 * After the input rules: a block typed as Markdown at a line's start (`1. `) is
 * a block first. `locked`: whether the page takes no change now; an owed space
 * waits until it does.
 */
export function markSpacePlugin(locked: () => boolean = () => false): Plugin {
    const settlings = new WeakMap<EditorView, Settling>();
    return new Plugin<MarkSpaceState>({
        key,
        state: {
            init: () => NOTHING,
            apply(tr, value) {
                const { owed } = owingAfter(tr, value.owed);
                const composed = composedAfter(tr, value.composed);
                const pending = pendingAfter(tr, value.pending);
                return pending === null && composed === null && owed.length === 0 ? NOTHING : { pending, composed, owed };
            },
        },
        // The space of two lines joined, and the pending one gone where it keeps nothing apart any more: in the same step of the history.
        appendTransaction(transactions, oldState, state) {
            const joined = joining(transactions, state);
            if (joined !== null) {
                return joined;
            }
            const space = transactions.some(tr => tr.docChanged) ? idleSpace(oldState, transactions, state) : null;
            const tr = space === null ? null : state.tr.delete(space, space + 1);
            return tr !== null && stands(tr, state) ? tr : null;
        },
        view(view) {
            const settling = new Settling(view, locked);
            settlings.set(view, settling);
            return settling;
        },
        props: {
            handleTextInput(view, from, to, text, deflt) {
                if (view.composing || deflt().getMeta('composition') !== undefined) {
                    return false;
                }
                const sel = view.state.selection;
                return from === sel.from && to === sel.to && type(view, text);
            },
            handleDOMEvents: {
                // Over a selection before the browser changes anything: a letter the selected text holds too
                // would reach ProseMirror as a deletion around it.
                beforeinput(view, event) {
                    if (event.isComposing || view.composing || event.inputType !== 'insertText' || typeof event.data !== 'string'
                        || view.state.selection.empty || !type(view, event.data)) {
                        return false;
                    }
                    event.preventDefault();
                    return true;
                },
                keydown(view, event) {
                    if (!event.isComposing && event.keyCode !== 229) {
                        endLostComposition(view);
                        // The key acts on the text with its space in; its timer may not have fired yet.
                        settlings.get(view)?.now();
                    }
                    return false;
                },
                // After ProseMirror has read the composition's last text, as its input rules wait for it.
                compositionend(view) {
                    setTimeout(() => settlings.get(view)?.soon());
                    return false;
                },
            },
        },
    });
}
