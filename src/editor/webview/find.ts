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
import { EditorState, Plugin, PluginKey, PluginView, Selection, TextSelection } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { REDO_BINDINGS, UNDO_BINDING, bindingMatches, isMacPlatform } from '../keys';
import { FindHit, FindResult, SeedMode, countLabel, findHits, firstAtOrAfter, hitContext, sameOrNext, stepFromCaret, stepFromHit, wordAround } from '../find';
import { rowCeiling } from './clearance';
import { announceHint } from './hint';
import { FIND_BAR_CLASS } from './focusPlace';
import { Tooltips } from './tooltip';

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
    decorations: DecorationSet;
}

type FindMeta =
    | { kind: 'open'; query: string; origin: number; step?: 1 | -1 }
    | { kind: 'close' }
    | { kind: 'query'; query: string }
    | { kind: 'case'; matchCase: boolean }
    | { kind: 'step'; direction: 1 | -1 };

export const findKey = new PluginKey<FindState>('mepFind');

/** On the mount while the bar is open: the page keeps its line free under the row (`editor.css`). */
const OPEN_CLASS = 'mep-find-open';

const NO_RESULT: FindResult = { hits: [], more: false, texts: [] };

/** The query and Match Case, kept while the page lives — over the bar closing and over a view built anew after the error state. */
const kept = { query: '', matchCase: false };

/** The hits drawn: a word's pieces between marks as one box, a block or a title bar framed whole. */
function decorationsFor(doc: Node, result: FindResult, current: number): DecorationSet {
    const decorations: Decoration[] = [];
    const framed = new Map<number, { kind: 'block' | 'title'; end: number; current: boolean }>();
    result.hits.forEach((hit, i) => {
        const isCurrent = i === current;
        if (hit.kind !== 'text') {
            const was = framed.get(hit.from);
            framed.set(hit.from, { kind: hit.kind, end: hit.kind === 'block' ? hit.to : hit.from + (doc.nodeAt(hit.from)?.nodeSize ?? 1), current: isCurrent || (was?.current ?? false) });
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
    });
    for (const [pos, f] of framed) {
        const base = f.kind === 'block' ? 'mep-find-block' : 'mep-find-title';
        decorations.push(Decoration.node(pos, f.end, { class: f.current ? `${base} ${base}-current` : base }));
    }
    return DecorationSet.create(doc, decorations);
}

/** `s` with its result found again in `state`'s document, the current hit `pick`ed from it, drawn. */
function searched(s: FindState, state: EditorState, host: FindHost, pick: (result: FindResult) => number): FindState {
    const result = s.open ? findHits(state.doc, s.query, s.matchCase, host.atomText) : NO_RESULT;
    const current = pick(result);
    return { ...s, result, current, decorations: s.open ? decorationsFor(state.doc, result, current) : DecorationSet.empty };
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
            return { ...s, open: false, result: NO_RESULT, current: -1, decorations: DecorationSet.empty };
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
            return { ...s, current, selAt: head, reveal: s.reveal + 1, decorations: decorationsFor(state.doc, s.result, current) };
        }
    }
}

/** The page's find: the state, the hits drawn, Esc in the text closing the bar, and the bar itself (`FindBarView`). */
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
                decorations: DecorationSet.empty,
            }),
            apply(tr, s, _old, state) {
                const mapped = tr.docChanged ? { ...s, origin: tr.mapping.map(s.origin), selAt: tr.mapping.map(s.selAt) } : s;
                const meta = tr.getMeta(findKey) as FindMeta | undefined;
                if (meta !== undefined) {
                    return applyMeta(mapped, meta, state, host);
                }
                if (!tr.docChanged || !s.open) {
                    return mapped;
                }
                // The document changed under the open bar: found again, the current hit the same occurrence while it is there.
                const was: FindHit | undefined = s.result.hits[s.current];
                return searched(mapped, state, host, r => {
                    if (was === undefined) {
                        return firstAtOrAfter(r.hits, mapped.origin);
                    }
                    const from = tr.mapping.mapResult(was.from, 1);
                    return sameOrNext(r.hits, was, { from: from.pos, to: tr.mapping.map(was.to, -1), deleted: from.deleted });
                });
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
    private revealed = 0;
    private said = '';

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

    update(view: EditorView): void {
        const s = findKey.getState(view.state);
        if (s === undefined) {
            return;
        }
        const wasOpen = !this.bar.hidden;
        this.bar.hidden = !s.open;
        this.mount.classList.toggle(OPEN_CLASS, s.open);
        if (!s.open) {
            if (wasOpen) {
                this.said = '';
            }
            return;
        }
        if (document.activeElement !== this.input && this.input.value !== s.query) {
            this.input.value = s.query;
        }
        const total = s.result.hits.length;
        this.count.full.textContent = countLabel(s.query, s.current, total, s.result.more, false);
        this.count.short.textContent = countLabel(s.query, s.current, total, s.result.more, true);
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
    }

    destroy(): void {
        for (const [target, type, listener, capture] of this.listeners) {
            target.removeEventListener(type, listener, capture);
        }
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
        let el: Element | null = null;
        if (hit.kind === 'text') {
            el = this.view.dom.querySelector('.mep-find-current');
        } else {
            const dom = this.view.nodeDOM(hit.from);
            el = dom instanceof HTMLElement ? (hit.kind === 'title' ? dom.querySelector(':scope > .admonition-title') ?? dom : dom) : null;
        }
        if (el === null) {
            return;
        }
        const r = el.getBoundingClientRect();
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
        const count = countLabel(s.query, s.current, s.result.hits.length, s.result.more, false);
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
