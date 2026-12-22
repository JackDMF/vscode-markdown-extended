/**
 * The Visual Editor's own find bar (roadmap 2B, `find.ts` for what matches):
 * Ctrl/Cmd+F opens a line under the formatting row — a field, the count
 * (`3 of 12`), Match Case, previous, next, close — and the hits are framed in
 * the text (style A, Daniel 2026-12-04): in the theme's text colour, square,
 * the current one solid 2 px, the others dashed 1 px, drawn as a border that
 * takes no room, one box across a mark boundary.
 *
 * Why its own bar: Ctrl+F did nothing in the page, and the webview's find
 * widget was ruled out (its yellow and orange are two of the six marks, it has
 * no count, it covers the row, and Esc leaves the hit selected so the next key
 * overwrites it). Under the row, not floating at the top right, because the
 * margin notes stand there.
 *
 * - The hits, the current one and the query are plugin state: a change of the
 *   document from anywhere (typing, a re-sync, an outside change) finds again,
 *   the current hit staying the same occurrence while it exists.
 * - Stepping never moves the selection: Esc does, leaving the caret at the
 *   end of the current hit, nothing selected (Daniel, live probe 2026-12-04).
 *   A step goes on from the current hit, or from the caret where the caret
 *   moved since (a click into the page).
 * - The bar changes nothing in the document, so it works on a read-only page.
 * - While the keyboard is in the bar the row says the focus is outside the
 *   text (`focusPlace.ts`: the bar declares itself a control).
 */

import { Node } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, PluginView, Selection, TextSelection, Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { REDO_BINDINGS, UNDO_BINDING, bindingMatches, isMacPlatform } from '../keys';
import { FindHit, FindResult, SeedMode, countLabel, findHits, firstAtOrAfter, firstEndingAfter, hitContext, sameOrNext, stepFromCaret, stepFromHit, wordAround } from '../find';
import { rowCeiling } from './clearance';
import { announceHint } from './hint';
import { FIND_BAR_CLASS } from './focusPlace';
import { AtomFrames } from './findFrames';
import { Tooltips } from './tooltip';
import { readUnreadClick } from './unreadClick';

/** What the bar needs from the page: an atom's rendered text, and VS Code's seeding setting. */
export interface FindHost {
    atomText(node: Node): string;
    seedMode(): SeedMode;
}

export interface FindState {
    open: boolean;
    query: string;
    matchCase: boolean;
    result: FindResult;
    /** The current hit's index in `result.hits`; `-1` for none. */
    current: number;
    /** Where a new query starts looking (the caret as the bar opened, or the seeded word's start), mapped through changes. */
    origin: number;
    /** The selection's head when the bar last looked at it, mapped: a head elsewhere now is a caret the person moved. */
    selAt: number;
    /** Counts the moves of the current hit that are to be brought into view and told. */
    reveal: number;
    /**
     * The document changed since the hits were found: they are mapped through
     * the change, and found again once the typing pauses (`REFRESH_MS`).
     */
    stale: boolean;
    /** While `stale`: the hit current before the first change, mapped since — the one the search after the pause looks for. */
    anchor: FindHit | null;
    /** Past `DRAW_ALL` hits, the part of the document on screen (positions): the text hits drawn are those near it. */
    window: { from: number; to: number } | null;
    /** The text hits drawn (`decorationsFor`); an atom's and a title's are drawn by the view (`findFrames.ts`). */
    decorations: DecorationSet;
}

type FindMeta =
    | { kind: 'open'; query: string; origin: number; step?: 1 | -1 }
    | { kind: 'close' }
    | { kind: 'query'; query: string }
    | { kind: 'case'; matchCase: boolean }
    | { kind: 'step'; direction: 1 | -1 }
    | { kind: 'refresh' }
    | { kind: 'window'; from: number; to: number };

export const findKey = new PluginKey<FindState>('mepFind');

/** On the mount while the bar is open: the page keeps its line free under the row (`editor.css`). */
const OPEN_CLASS = 'mep-find-open';

/** Up to this many hits all are drawn; past it, those near the screen (`FindState.window`) and the current one. */
export const DRAW_ALL = 999;

/** Hits drawn on each side beyond those on screen, past `DRAW_ALL`: room to scroll before the window moves. */
const DRAW_BEYOND = 200;

/** How long the bar waits after a change to the document before it finds again: a keystroke costs a mapping, not a search. */
export const REFRESH_MS = 150;

const NO_RESULT: FindResult = { hits: [], texts: [] };

/** The query and Match Case, kept while the page lives — over the bar closing and over a view built anew after the error state. */
const kept = { query: '', matchCase: false };

/**
 * The indices of the hits to draw: all up to `DRAW_ALL`; past it those
 * overlapping `window` and `DRAW_BEYOND` on each side — around the current
 * one while no window is known — and the current one.
 */
export function drawnRange(hits: readonly FindHit[], current: number, window: { from: number; to: number } | null): { lo: number; hi: number } {
    if (hits.length <= DRAW_ALL) {
        return { lo: 0, hi: hits.length };
    }
    if (window === null) {
        const at = Math.max(0, current);
        return { lo: Math.max(0, at - DRAW_BEYOND), hi: Math.min(hits.length, at + DRAW_BEYOND + 1) };
    }
    const first = firstEndingAfter(hits, window.from);
    let last = first;
    while (last < hits.length && hits[last].from <= window.to) {
        last++;
    }
    return { lo: Math.max(0, first - DRAW_BEYOND), hi: Math.min(hits.length, last + DRAW_BEYOND) };
}

/** The text hits drawn: a word's pieces between marks as one box, the current one solid. */
function decorationsFor(doc: Node, result: FindResult, current: number, window: { from: number; to: number } | null): DecorationSet {
    const decorations: Decoration[] = [];
    const { lo, hi } = drawnRange(result.hits, current, window);
    const draw = (hit: FindHit, isCurrent: boolean) => {
        if (hit.kind !== 'text') {
            return;
        }
        const pieces: [number, number][] = [];
        doc.nodesBetween(hit.from, hit.to, (node, pos) => {
            if (node.isText) {
                pieces.push([Math.max(hit.from, pos), Math.min(hit.to, pos + node.nodeSize)]);
            }
            return true;
        });
        pieces.forEach(([from, to], k) => {
            const cls = ['mep-find-hit'];
            if (isCurrent) {
                cls.push('mep-find-current');
            }
            // A piece with a piece after it opens the box, one with a piece before it closes it: the inner edges are not drawn.
            if (k < pieces.length - 1) {
                cls.push('mep-find-start');
            }
            if (k > 0) {
                cls.push('mep-find-end');
            }
            decorations.push(Decoration.inline(from, to, { class: cls.join(' ') }));
        });
    };
    for (let i = lo; i < hi; i++) {
        draw(result.hits[i], i === current);
    }
    if (current >= 0 && (current < lo || current >= hi)) {
        draw(result.hits[current], true);
    }
    return DecorationSet.create(doc, decorations);
}

/** `s` with its result found again in `state`'s document, the current hit `pick`ed from it, drawn. */
function searched(s: FindState, state: EditorState, host: FindHost, pick: (result: FindResult) => number): FindState {
    const result = s.open ? findHits(state.doc, s.query, s.matchCase, host.atomText) : NO_RESULT;
    const current = pick(result);
    return { ...s, result, current, stale: false, anchor: null, decorations: s.open ? decorationsFor(state.doc, result, current, s.window) : DecorationSet.empty };
}

/**
 * Where an atom of the old document stands in `tr`'s: its mapped place, or —
 * where the change replaced it (a block written anew around an Enter before
 * it, a re-sync's run) — the node of the same kind with the same source and
 * rendering inside the stretch it was mapped to; `null` where it is gone.
 *
 * Twins (identical source blocks) in that stretch: where the old stretch held
 * as many as the new one, the one with as many twins before it as it had —
 * not the first of them. Where their number changed (a twin taken out or
 * added in the same step), which of them is this one cannot be told: then the
 * first of them, as before.
 */
function atomAfter(tr: Transaction, pos: number): { from: number; to: number } | null {
    const was = tr.before.nodeAt(pos);
    const mapped = tr.mapping.mapResult(pos, 1);
    if (!mapped.deleted) {
        return was === null ? null : { from: mapped.pos, to: mapped.pos + was.nodeSize };
    }
    if (was === null) {
        return null;
    }
    const twin = (node: Node) => node.type === was.type && node.attrs.src === was.attrs.src && node.attrs.html === was.attrs.html && node.attrs.title === was.attrs.title;
    /** The twins starting in `from`–`to` of `doc`, in order. */
    const twinsIn = (doc: Node, from: number, to: number) => {
        const out: number[] = [];
        doc.nodesBetween(from, to, (node, at) => {
            if (at >= from && twin(node)) {
                out.push(at);
                return false;
            }
            return true;
        });
        return out;
    };
    const lo = tr.mapping.map(pos, -1);
    const hi = Math.min(tr.doc.content.size, tr.mapping.map(pos + was.nodeSize, 1));
    const found = twinsIn(tr.doc, lo, hi);
    if (found.length === 0) {
        return null;
    }
    // The same stretch in the old document, and the twins in it.
    const back = tr.mapping.invert();
    const oldLo = Math.min(pos, back.map(lo, -1));
    const oldHi = Math.min(tr.before.content.size, Math.max(pos + was.nodeSize, back.map(hi, 1)));
    const old = twinsIn(tr.before, oldLo, oldHi);
    const index = old.length === found.length ? old.indexOf(pos) : 0;
    const at = found[Math.max(0, index)];
    return { from: at, to: at + (tr.doc.nodeAt(at)?.nodeSize ?? was.nodeSize) };
}

/**
 * `hit` of the old document in `tr`'s, for the search after the pause to find
 * again: a word in the text with its edges kept outward (a word deleted and
 * typed again where it stood is that word again); a word in an atom on that
 * atom's place (`atomAfter`), where a change wrote the atom anew together with
 * what stands before it — mapped outward, it would stand at that run's start,
 * and the search would take the first hit there for it.
 */
function anchorAfter(tr: Transaction, hit: FindHit): FindHit {
    const node = hit.kind === 'text' ? null : tr.before.nodeAt(hit.from);
    const atom = node !== null && (hit.kind === 'title' ? node.type.name === 'admonition' : node.isAtom) ? atomAfter(tr, hit.from) : null;
    if (atom !== null) {
        return { ...hit, from: atom.from, to: hit.kind === 'title' ? atom.from + 1 : atom.to };
    }
    return { ...hit, from: tr.mapping.map(hit.from, -1), to: tr.mapping.map(hit.to, 1) };
}

/**
 * `s` after a change of the document under the open bar, without searching:
 * each hit mapped through it — one whose text went is dropped, as is an atom
 * that is gone (one written anew, the same, stays) — the current one the same
 * occurrence while it is there, else the next after where it stood; marked to
 * be found again. The hit that was current before the first such change is
 * kept (`anchor`), so the search after the pause finds that one again, not
 * the one standing in for it meanwhile.
 */
function mappedThrough(s: FindState, tr: Transaction): FindState {
    const hits: FindHit[] = [];
    let current = -1;
    const atoms = new Map<number, { from: number; to: number } | null>();
    s.result.hits.forEach((hit, i) => {
        let place: { from: number; to: number } | null;
        if (hit.kind === 'text') {
            const from = tr.mapping.map(hit.from, 1);
            const to = tr.mapping.map(hit.to, -1);
            place = to > from ? { from, to } : null;
        } else {
            if (!atoms.has(hit.from)) {
                atoms.set(hit.from, atomAfter(tr, hit.from));
            }
            const atom = atoms.get(hit.from) ?? null;
            // A title's hits stand on the admonition's start, to its content's start.
            place = atom === null ? null : { from: atom.from, to: hit.kind === 'title' ? atom.from + 1 : atom.to };
        }
        if (place === null) {
            return;
        }
        if (i === s.current) {
            current = hits.length;
        }
        hits.push({ ...hit, ...place });
    });
    const was = s.result.hits[s.current];
    if (current < 0 && was !== undefined) {
        current = firstAtOrAfter(hits, tr.mapping.map(was.from));
    }
    const before = s.anchor ?? was ?? null;
    const anchor = before === null ? null : anchorAfter(tr, before);
    const result = { ...s.result, hits };
    const same = current >= 0 && was !== undefined && hits[current].ordinal === was.ordinal && hits[current].run === was.run;
    return { ...s, result, current, anchor, stale: true, decorations: same ? s.decorations.map(tr.mapping, tr.doc) : decorationsFor(tr.doc, result, current, s.window) };
}

function applyMeta(s: FindState, meta: FindMeta, state: EditorState, host: FindHost): FindState {
    const head = state.selection.head;
    switch (meta.kind) {
        case 'open': {
            kept.query = meta.query;
            const next = { ...s, open: true, query: meta.query, origin: meta.origin, selAt: head, reveal: s.reveal + 1 };
            return searched(next, state, host, r => (meta.step === undefined ? firstAtOrAfter(r.hits, meta.origin) : stepFromCaret(r.hits, head, meta.step)));
        }
        case 'close':
            return { ...s, open: false, result: NO_RESULT, current: -1, stale: false, anchor: null, window: null, decorations: DecorationSet.empty };
        case 'query':
        case 'case': {
            // A caret the person moved since is where a new query starts looking.
            const origin = head !== s.selAt ? state.selection.from : s.origin;
            if (meta.kind === 'query') {
                kept.query = meta.query;
            } else {
                kept.matchCase = meta.matchCase;
            }
            const next = meta.kind === 'query' ? { ...s, query: meta.query } : { ...s, matchCase: meta.matchCase };
            return searched({ ...next, origin, selAt: head, reveal: s.reveal + 1 }, state, host, r => firstAtOrAfter(r.hits, origin));
        }
        case 'step': {
            if (!s.open) {
                return s;
            }
            const hits = s.result.hits;
            const current = head !== s.selAt || s.current < 0 ? stepFromCaret(hits, head, meta.direction) : stepFromHit(hits.length, s.current, meta.direction);
            // A step is the person's choice: the search after a pause keeps it, not the hit current before.
            return { ...s, current, selAt: head, anchor: null, reveal: s.reveal + 1, decorations: decorationsFor(state.doc, s.result, current, s.window) };
        }
        case 'refresh': {
            if (!s.open || !s.stale) {
                return s;
            }
            // Found again after the typing paused: the hit current before the change, mapped meanwhile, the same occurrence while it is there.
            const was: FindHit | null = s.anchor ?? s.result.hits[s.current] ?? null;
            return searched(s, state, host, r => (was === null ? firstAtOrAfter(r.hits, s.origin) : sameOrNext(r.hits, was, { from: was.from, to: was.to, deleted: false })));
        }
        case 'window': {
            if (!s.open) {
                return s;
            }
            const window = { from: meta.from, to: meta.to };
            return { ...s, window, decorations: decorationsFor(state.doc, s.result, s.current, window) };
        }
    }
}

/** The page's find: the state, the text hits drawn, Esc in the text closing the bar, and the bar itself (`FindBarView`). */
export function findPlugin(host: FindHost): Plugin<FindState> {
    return new Plugin<FindState>({
        key: findKey,
        state: {
            init: (_config, state) => ({
                open: false,
                query: kept.query,
                matchCase: kept.matchCase,
                result: NO_RESULT,
                current: -1,
                origin: state.selection.from,
                selAt: state.selection.head,
                reveal: 0,
                stale: false,
                anchor: null,
                window: null,
                decorations: DecorationSet.empty,
            }),
            apply(tr, s, _old, state) {
                let next = s;
                if (tr.docChanged) {
                    next = { ...s, origin: tr.mapping.map(s.origin), selAt: tr.mapping.map(s.selAt), window: s.window && { from: tr.mapping.map(s.window.from, -1), to: tr.mapping.map(s.window.to, 1) } };
                    // The document changed under the open bar: the hits follow it now, found again when the typing pauses (the view's timer).
                    if (s.open) {
                        next = mappedThrough(next, tr);
                    }
                }
                const meta = tr.getMeta(findKey) as FindMeta | undefined;
                return meta === undefined ? next : applyMeta(next, meta, state, host);
            },
        },
        view: view => new FindBarView(view, host),
        props: {
            decorations(state) {
                return findKey.getState(state)?.decorations ?? null;
            },
            // Last among the page's keys: what is open inside the text (a note, the caret's bar, the list) takes Esc first; the bar last.
            handleKeyDown(view, event) {
                if (event.key !== 'Escape' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
                    return false;
                }
                if (!findKey.getState(view.state)?.open) {
                    return false;
                }
                view.dispatch(view.state.tr.setMeta(findKey, { kind: 'close' }));
                return true;
            },
        },
    });
}

/** A textblock's characters as `find.ts` reads a run: text as it is, any other inline node as non-letters of its size, so an offset is a position. */
function charsOf(parent: Node): string {
    let out = '';
    parent.forEach(child => {
        out += child.isText ? child.text ?? '' : '\u0000'.repeat(child.nodeSize);
    });
    return out;
}

/**
 * What Ctrl/Cmd+F takes into the field, by VS Code's
 * `editor.find.seedSearchStringFromSelection`: a selection inside one
 * textblock and on one line; with `always`, else the word at the caret.
 * `selectionOnly`: the word is not taken (Ctrl+F with the bar open).
 */
export function seedOf(state: EditorState, mode: SeedMode, selectionOnly = false): { text: string; from: number } | null {
    const sel = state.selection;
    if (mode === 'never' || !(sel instanceof TextSelection)) {
        return null;
    }
    const { $from, $to } = sel;
    if (!$from.parent.isInline && !$from.parent.isTextblock) {
        return null;
    }
    const chars = charsOf($from.parent);
    const start = $from.start();
    if (!sel.empty) {
        if (!$from.sameParent($to)) {
            return null;
        }
        const text = chars.slice($from.pos - start, $to.pos - start);
        return text.includes('\u0000') || text.includes('\n') ? null : { text, from: $from.pos };
    }
    if (mode !== 'always' || selectionOnly) {
        return null;
    }
    const word = wordAround(chars, $from.pos - start);
    return word === null ? null : { text: chars.slice(word.start, word.end), from: start + word.start };
}

/** A codicon, as the row draws its own. */
function codicon(name: string): HTMLElement {
    const icon = document.createElement('span');
    icon.className = `codicon codicon-${name}`;
    icon.setAttribute('aria-hidden', 'true');
    return icon;
}

/** A control of the bar: the row's 22px tool, pressed with the pointer, Enter or Space. */
function tool(className: string, icon: string, label: string, role: 'button' | 'checkbox'): HTMLElement {
    const el = document.createElement('div');
    el.className = `mep-tool ${className}`;
    el.setAttribute('role', role);
    el.tabIndex = 0;
    el.setAttribute('aria-label', label);
    el.append(codicon(icon));
    return el;
}

/** The text of a count in its two forms, the narrow one shown under 600 px (`editor.css`). */
function countSpans(): { holder: HTMLElement; full: HTMLElement; short: HTMLElement } {
    const holder = document.createElement('span');
    holder.className = 'mep-find-count';
    holder.setAttribute('aria-hidden', 'true');
    const full = document.createElement('span');
    full.className = 'mep-find-count-full';
    const short = document.createElement('span');
    short.className = 'mep-find-count-short';
    holder.append(full, short);
    return { holder, full, short };
}

class FindBarView implements PluginView {
    private readonly mount: HTMLElement;
    private readonly bar: HTMLElement;
    private readonly input: HTMLInputElement;
    private readonly count: { holder: HTMLElement; full: HTMLElement; short: HTMLElement };
    /** Match Case beside the field, and inside it where the bar is narrow (`editor.css` shows one of them). */
    private readonly cases: HTMLElement[];
    private readonly prev: HTMLElement;
    private readonly next: HTMLElement;
    private readonly close: HTMLElement;
    /** What a screen reader hears on each step: the count and the words around the hit. */
    private readonly tips: Tooltips;
    private readonly listeners: [EventTarget, string, EventListener, boolean][] = [];
    /** The frames of the hits in atoms and titles, in a layer of the mount's own (`findFrames.ts`). */
    private readonly frames: AtomFrames;
    private readonly sizes: ResizeObserver | null;
    /** While open: a rendering drawn anew or a source box opened inside an atom, which no transaction tells, is drawn again. */
    private readonly changes: MutationObserver | null;
    private watching = false;
    private revealed = 0;
    private said = '';
    /** The state last drawn: the frames are drawn again when it changes. */
    private drawn: FindState | null = null;
    /** Finding again after a change, once the typing pauses (`REFRESH_MS`). */
    private refreshTimer: ReturnType<typeof setTimeout> | undefined;
    /** A scroll or a change of size, drawn on the next frame. */
    private layoutFrame = 0;

    constructor(private readonly view: EditorView, private readonly host: FindHost) {
        this.mount = view.dom.parentElement as HTMLElement;
        this.tips = Tooltips.for(this.mount);
        const mac = isMacPlatform();
        const matchCaseKey = mac ? 'Cmd+Option+C' : 'Alt+C';

        this.bar = document.createElement('div');
        this.bar.className = FIND_BAR_CLASS;
        this.bar.setAttribute('role', 'search');
        this.bar.hidden = true;

        const field = document.createElement('div');
        field.className = 'mep-find-field';
        this.input = document.createElement('input');
        this.input.className = 'mep-find-input';
        this.input.type = 'text';
        this.input.placeholder = 'Find';
        this.input.spellcheck = false;
        this.input.autocomplete = 'off';
        this.input.setAttribute('role', 'searchbox');
        this.input.setAttribute('aria-label', 'Find in document');
        const caseInside = tool('mep-find-option mep-find-option-inside', 'case-sensitive', 'Match Case', 'checkbox');
        field.append(this.input, caseInside);

        this.count = countSpans();
        const caseBeside = tool('mep-find-option mep-find-option-beside', 'case-sensitive', 'Match Case', 'checkbox');
        this.cases = [caseBeside, caseInside];
        this.prev = tool('mep-find-btn mep-find-prev', 'arrow-up', 'Previous Match', 'button');
        this.next = tool('mep-find-btn mep-find-next', 'arrow-down', 'Next Match', 'button');
        this.close = tool('mep-find-btn mep-find-close', 'close', 'Close', 'button');
        for (const el of this.cases) {
            el.setAttribute('aria-keyshortcuts', mac ? 'Meta+Alt+C' : 'Alt+C');
            this.tips.attach(el, () => ({ parts: [`Match Case (${matchCaseKey})`] }), 'below', false);
        }
        this.prev.setAttribute('aria-keyshortcuts', 'Shift+Enter');
        this.next.setAttribute('aria-keyshortcuts', 'Enter');
        this.close.setAttribute('aria-keyshortcuts', 'Escape');
        this.tips.attach(this.prev, () => ({ parts: ['Previous Match (Shift+Enter)'] }), 'below', false);
        this.tips.attach(this.next, () => ({ parts: ['Next Match (Enter)'] }), 'below', false);
        this.tips.attach(this.close, () => ({ parts: ['Close (Escape)'] }), 'below', false);


        this.bar.append(field, this.count.holder, caseBeside, this.prev, this.next, this.close);
        this.mount.insertBefore(this.bar, view.dom);
        this.frames = new AtomFrames(view, this.mount);
        // What is drawn near the screen follows a scroll and a change of size (a rendering's images loading, the window).
        this.listen(window, 'scroll', () => this.relayout());
        this.listen(window, 'resize', () => this.relayout());
        this.sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.relayout());
        this.sizes?.observe(view.dom);
        this.changes = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => this.relayout());
        // A <details> in a rendering opened or closed: its words come and go, and what stands under it moves —
        // in a short document without the page changing its size. `toggle` does not bubble: caught on the way down.
        this.listen(view.dom, 'toggle', () => this.relayout(), true);

        // The keyboard stays where it is when a control is pressed: in the field, or in the text.
        this.listen(this.bar, 'mousedown', e => {
            if (e.target !== this.input) {
                e.preventDefault();
            }
        });
        this.listen(this.input, 'input', () => this.dispatch({ kind: 'query', query: this.input.value }));
        for (const el of this.cases) {
            this.press(el, () => this.toggleCase());
        }
        this.press(this.prev, () => this.dispatch({ kind: 'step', direction: -1 }));
        this.press(this.next, () => this.dispatch({ kind: 'step', direction: 1 }));
        this.press(this.close, () => this.closeBar(this.bar.contains(document.activeElement)));
        this.listen(this.bar, 'keydown', e => this.barKey(e as KeyboardEvent));
        // Ctrl/Cmd+F and the stepping keys anywhere in the page, before VS Code's forwarding of keys sees them.
        this.listen(window, 'keydown', e => this.pageKey(e as KeyboardEvent), true);
        this.update(view);
    }

    update(view: EditorView, prevState?: EditorState): void {
        const s = findKey.getState(view.state);
        if (s === undefined) {
            return;
        }
        const wasOpen = !this.bar.hidden;
        this.bar.hidden = !s.open;
        this.mount.classList.toggle(OPEN_CLASS, s.open);
        this.watch(s.open);
        if (!s.open) {
            if (wasOpen) {
                this.said = '';
                this.frames.clear();
                this.drawn = null;
            }
            clearTimeout(this.refreshTimer);
            return;
        }
        if (s.stale && (prevState === undefined || prevState.doc !== view.state.doc)) {
            // Each change starts the wait again: found again once the typing pauses.
            clearTimeout(this.refreshTimer);
            this.refreshTimer = setTimeout(() => {
                if (findKey.getState(this.view.state)?.stale) {
                    readUnreadClick(this.view);
                    this.dispatch({ kind: 'refresh' });
                }
            }, REFRESH_MS);
        }
        if (document.activeElement !== this.input && this.input.value !== s.query) {
            this.input.value = s.query;
        }
        const total = s.result.hits.length;
        this.count.full.textContent = countLabel(s.query, s.current, total, false);
        this.count.short.textContent = countLabel(s.query, s.current, total, true);
        this.count.holder.classList.toggle('mep-find-none', s.query !== '' && total === 0);
        for (const el of this.cases) {
            el.setAttribute('aria-checked', String(s.matchCase));
            el.classList.toggle('mep-active', s.matchCase);
        }
        for (const el of [this.prev, this.next]) {
            el.classList.toggle('mep-disabled', total === 0);
            el.setAttribute('aria-disabled', String(total === 0));
        }
        if (s.reveal !== this.revealed) {
            this.revealed = s.reveal;
            this.revealCurrent(s);
            this.say(s);
        }
        if (s !== this.drawn) {
            this.drawn = s;
            this.frames.draw(s.result.hits, s.current, s);
            this.relayout();
        }
    }

    /** Watch the editor's DOM for changes inside atoms while the bar is open, and only then. */
    private watch(open: boolean): void {
        if (open === this.watching || this.changes === null) {
            return;
        }
        this.watching = open;
        if (open) {
            this.changes.observe(this.view.dom, { childList: true, subtree: true });
        } else {
            this.changes.disconnect();
        }
    }

    /** After a scroll or a change of size, on the next frame: the frames near the screen, and past `DRAW_ALL` the text hits drawn near it. */
    private relayout(): void {
        cancelAnimationFrame(this.layoutFrame);
        this.layoutFrame = requestAnimationFrame(() => {
            const s = findKey.getState(this.view.state);
            if (s === undefined || !s.open) {
                return;
            }
            this.frames.draw(s.result.hits, s.current, s);
            this.followWindow(s);
        });
    }

    /** Past `DRAW_ALL` hits: when the part on screen leaves the part whose hits are drawn, those near it are drawn instead. */
    private followWindow(s: FindState): void {
        const hits = s.result.hits;
        if (hits.length <= DRAW_ALL) {
            return;
        }
        const shown = this.onScreen();
        if (shown === null) {
            return;
        }
        if (s.window !== null) {
            const { lo, hi } = drawnRange(hits, s.current, s.window);
            const coverFrom = lo === 0 ? 0 : hits[lo - 1].to;
            const coverTo = hi >= hits.length ? this.view.state.doc.content.size : hits[hi].from;
            if (shown.from >= coverFrom && shown.to <= coverTo) {
                return;
            }
        }
        readUnreadClick(this.view);
        this.dispatch({ kind: 'window', from: shown.from, to: shown.to });
    }

    /** The positions at the top and the bottom of the room under the header. */
    private onScreen(): { from: number; to: number } | null {
        const box = this.view.dom.getBoundingClientRect();
        const left = box.left + Math.min(box.width / 2, 200);
        const top = Math.max(box.top, rowCeiling(this.mount)) + 1;
        const bottom = Math.min(box.bottom, window.innerHeight) - 1;
        if (bottom <= top) {
            return null;
        }
        const from = this.view.posAtCoords({ left, top })?.pos ?? 0;
        const to = this.view.posAtCoords({ left, top: bottom })?.pos ?? this.view.state.doc.content.size;
        return { from: Math.min(from, to), to: Math.max(from, to) };
    }

    destroy(): void {
        for (const [target, type, listener, capture] of this.listeners) {
            target.removeEventListener(type, listener, capture);
        }
        clearTimeout(this.refreshTimer);
        cancelAnimationFrame(this.layoutFrame);
        this.sizes?.disconnect();
        this.changes?.disconnect();
        this.frames.destroy();
        this.mount.classList.remove(OPEN_CLASS);
        this.bar.remove();
        this.tips.release();
    }

    private listen(target: EventTarget, type: string, listener: EventListener, capture = false): void {
        target.addEventListener(type, listener, capture);
        this.listeners.push([target, type, listener, capture]);
    }

    /** `el` acts on a click, and on Enter or Space while it has the focus. */
    private press(el: HTMLElement, act: () => void): void {
        this.listen(el, 'click', () => {
            if (!el.classList.contains('mep-disabled')) {
                act();
            }
        });
        this.listen(el, 'keydown', e => {
            const key = (e as KeyboardEvent).key;
            if (key === 'Enter' || key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                if (!el.classList.contains('mep-disabled')) {
                    act();
                }
            }
        });
    }

    private dispatch(meta: FindMeta): void {
        this.view.dispatch(this.view.state.tr.setMeta(findKey, meta));
    }

    private toggleCase(): void {
        const s = findKey.getState(this.view.state);
        if (s !== undefined) {
            this.dispatch({ kind: 'case', matchCase: !s.matchCase });
        }
    }

    /**
     * Ctrl/Cmd+F (and Ctrl+H, Cmd+Option+F on a Mac — VS Code's replace key
     * opens the same bar, there is no replace in v1): the bar opens, the
     * keyboard in the field, its text selected. F3 / Shift+F3 (Cmd+G /
     * Cmd+Shift+G on a Mac): the next or previous hit, the keyboard where it
     * is. Kept from VS Code (capturing on the window: its forwarding listens
     * on the window as the event bubbles).
     */
    private pageKey(e: KeyboardEvent): void {
        if (e.isComposing) {
            return;
        }
        const mac = isMacPlatform();
        const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
        const key = e.key.toLowerCase();
        if (mod && !e.altKey && !e.shiftKey && key === 'f') {
            this.openFromKeys();
        } else if (mac ? mod && e.altKey && !e.shiftKey && e.code === 'KeyF' : mod && !e.altKey && !e.shiftKey && key === 'h') {
            this.openFromKeys();
        } else if (e.key === 'F3' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            this.stepFromKeys(e.shiftKey ? -1 : 1);
        } else if (mac && mod && !e.altKey && key === 'g') {
            this.stepFromKeys(e.shiftKey ? -1 : 1);
        } else {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
    }

    private openFromKeys(): void {
        const s = findKey.getState(this.view.state);
        if (s === undefined) {
            return;
        }
        const inBar = this.bar.contains(document.activeElement);
        // Open, the keyboard elsewhere: a selection seeds the field anew; the word at the caret only as the bar opens.
        const seed = inBar ? null : seedOf(this.view.state, this.host.seedMode(), s.open);
        if (!s.open || seed !== null) {
            const query = seed?.text ?? s.query;
            this.input.value = query;
            this.dispatch({ kind: 'open', query, origin: seed?.from ?? this.view.state.selection.from });
        }
        this.input.focus();
        this.input.select();
    }

    private stepFromKeys(direction: 1 | -1): void {
        const s = findKey.getState(this.view.state);
        if (s === undefined) {
            return;
        }
        if (s.open) {
            this.dispatch({ kind: 'step', direction });
            return;
        }
        // The last query goes on; the selection or the word at the caret only where there is none (as VS Code's F3).
        const query = s.query !== '' ? s.query : seedOf(this.view.state, this.host.seedMode())?.text ?? '';
        this.input.value = query;
        this.dispatch({ kind: 'open', query, origin: this.view.state.selection.from, step: direction });
    }

    /**
     * The keys of the bar: Enter and Shift+Enter step, Alt+C (Cmd+Option+C on
     * a Mac, as VS Code's find widget) is Match Case, Esc closes — none of them
     * reaches VS Code — and undo and redo stay the field's: VS Code's would undo
     * the document. Every other key goes on to VS Code as from its own find
     * widget, so its shortcuts work from the field (Ctrl+P, Ctrl+Shift+P, F1,
     * Ctrl+W, Ctrl+Tab), as from a source box's textarea (`nodeViews.ts`).
     */
    private barKey(e: KeyboardEvent): void {
        if (e.isComposing) {
            e.stopPropagation();
            return;
        }
        const mac = isMacPlatform();
        if (e.key === 'Escape' && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            this.closeBar(true);
        } else if (e.target === this.input && e.key === 'Enter' && !e.altKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            e.stopPropagation();
            this.dispatch({ kind: 'step', direction: e.shiftKey ? -1 : 1 });
        } else if (isMatchCaseKey(e, mac)) {
            e.preventDefault();
            e.stopPropagation();
            this.toggleCase();
        } else if (e.target === this.input && [UNDO_BINDING, ...REDO_BINDINGS].some(binding => bindingMatches(binding, e, mac))) {
            // The field's own undo.
            e.stopPropagation();
        }
    }

    /**
     * Close the bar. From the bar (`toText`), the keyboard goes back into the
     * text with the caret at the end of the current hit, nothing selected —
     * after a block's hit, at the text after it; without a hit, where it was.
     */
    private closeBar(toText: boolean): void {
        const state = this.view.state;
        const s = findKey.getState(state);
        const hit = s?.result.hits[s.current];
        const tr = state.tr.setMeta(findKey, { kind: 'close' });
        if (toText) {
            const caret = hit === undefined ? null : caretAfter(state.doc, hit);
            this.view.focus();
            if (caret !== null) {
                tr.setSelection(caret).scrollIntoView();
            }
        }
        this.view.dispatch(tr);
    }

    /** The current hit into view where it is not: in the middle of the room under the header (a margin note's too). */
    private revealCurrent(s: FindState): void {
        const hit = s.result.hits[s.current];
        if (hit === undefined) {
            return;
        }
        // A word in the text, its decoration; in an atom or a title, its word as the frames find it — not the block's top.
        const r = hit.kind === 'text' ? this.view.dom.querySelector('.mep-find-current')?.getBoundingClientRect() ?? null : this.frames.rectOf(hit, s);
        if (r === null) {
            return;
        }
        const top = rowCeiling(this.mount) + 8;
        const bottom = window.innerHeight - 8;
        if (r.top >= top && r.bottom <= bottom) {
            return;
        }
        const room = bottom - top;
        window.scrollBy(0, r.height >= room ? r.top - top : r.top - (top + (room - r.height) / 2));
    }

    /** Tell a screen reader the count and the words around the current hit, once per move: through the mount's one status region (`hint.ts`). */
    private say(s: FindState): void {
        const count = countLabel(s.query, s.current, s.result.hits.length, false);
        const hit = s.result.hits[s.current];
        const text = hit === undefined ? count : `${count}: ${hitContext(s.result, hit)}`;
        if (text === this.said) {
            return;
        }
        this.said = text;
        announceHint(this.view, text);
    }
}

/** Where Esc leaves the caret for `hit`: at the end of a word; after a block, in the text that follows; in an admonition, at its text's start. */
function caretAfter(doc: Node, hit: FindHit): Selection | null {
    if (hit.kind === 'text') {
        return TextSelection.create(doc, hit.to);
    }
    const after = Selection.findFrom(doc.resolve(hit.to), 1, true);
    return after ?? (hit.kind === 'block' ? Selection.findFrom(doc.resolve(hit.from), -1, true) : null);
}

/** Match Case: Alt+C, on a Mac Cmd+Option+C — VS Code's find widget's keys; Option+C alone types a character there (ç). */
export function isMatchCaseKey(e: { code: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, mac: boolean): boolean {
    return e.code === 'KeyC' && e.altKey && !e.shiftKey && !e.ctrlKey && e.metaKey === mac;
}
