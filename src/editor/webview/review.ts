/**
 * The review mode in the page (roadmap 3, 1B: changes shown in the Visual
 * Editor; sketch `roadmap-3-diff-sketch.md` §3.3, plan §5.5): the page's
 * document with its changes against an earlier version marked by shape, in
 * the text colour — never a fill in a highlight's hue (Daniel 2026-12-06,
 * the mixed marks):
 *
 * - words added: a solid underline (`mep-chg-ins`);
 * - words removed: the old words kept inline, muted, in a thin drawn bracket,
 *   not struck — never mistakable for `~~` text (`mep-chg-del`, a widget);
 * - the same words in another highlight, an attribute, a link's target, an
 *   image's source: a dotted underline (`mep-chg-fmt`); a block's own
 *   attributes and a source block changed: the block framed, dotted;
 * - a block added: its bar only; a block removed: shown whole, muted, the
 *   chip `removed` (`removedDom.ts`);
 * - and a bar at the column's left edge per changed block (`changeBars.ts`).
 *
 * All of it decorations and a layer: the document, the file, copy, find and
 * export never see it. The words of each mark are its hover and its
 * `aria-description`; a removed piece is hidden from a screen reader and said
 * by the status region as the reader steps to it.
 *
 * Stepping — ↑ ↓ in the row, Alt+F5 / Shift+Alt+F5 in the page (VS Code's
 * compare keys), the host's `reviewStep` — never moves the caret: the
 * current change is brought into view below the header only where it is off
 * screen, and said. Esc does not leave (D3.4).
 */

import type { Node } from 'prosemirror-model';
import { EditorState, Plugin, PluginView } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { Change, Changes, changeTitle } from '../changes';
import { NO_CHANGES, NO_VISIBLE_CHANGES } from '../review';
import { plainTip } from '../tips';
import { BAR_TITLE, ChangeBars } from './changeBars';
import { rowCeiling } from './clearance';
import { announceHint } from './hint';
import { ImageAddress, removedBlock, removedInline } from './removedDom';
import { ReviewMeta, ReviewState, TextOf, reviewKey, reviewStateField } from './reviewState';
import { Tooltips } from './tooltip';

export { reviewKey, reviewSummary } from './reviewState';

/** What the review needs from the page. */
export interface ReviewHost {
    /** The text a document writes, as the page writes it: tells identical sides from invisible differences. */
    textOf: TextOf;
    /** The page's address for an image's `src`, where it has one (a removed image drawn). */
    imageAddress: ImageAddress;
}

/** On the mount while the page reviews: the column moves in by the bar's strip (`editor.css`). */
export const REVIEW_CLASS = 'mep-review';

/** What a change says, on its hover and to a screen reader. A replacement says both of its sides. */
export function changeWords(change: Change): string {
    return change.kind === 'replaced' ? `${changeTitle(change, 'removed')} · ${changeTitle(change, 'inserted')}` : changeTitle(change, 'inserted');
}

/** The status line of a step: `Change 2 of 7: Formatting changed — was Italic (*), now Emphasis (_)`. */
export function statusOf(s: ReviewState): string {
    const count = s.changes.list.length;
    const change = s.changes.list[s.current];
    if (change === undefined) {
        return s.changes.invisibleOnly ? NO_VISIBLE_CHANGES : NO_CHANGES;
    }
    return `Change ${s.current + 1} of ${count}: ${changeWords(change)}`;
}

/** Whether `from`–`to` is exactly a block node of `state`'s document (a container's or an atom's own attributes): framed, not underlined. */
function isBlockRange(state: EditorState, from: number, to: number): boolean {
    const node = state.doc.nodeAt(from);
    return node !== null && !node.isInline && from + node.nodeSize === to;
}

/** Whether the character of `doc` from `pos` is a space; `false` at a node's edge and past the document. */
function spaceAt(doc: Node, pos: number): boolean {
    return pos >= 0 && pos < doc.content.size && /^\s$/.test(doc.textBetween(pos, pos + 1));
}

/**
 * Removed words without the spaces at their ends, and the sides of their
 * bracket that keep a space's room instead: where the earlier version had a
 * space there and the text at `change.from` has none — `leaves [on the left
 * side].`, `seeds [in rows] and`. Words replaced always stand apart from the
 * new ones after them. Spaces alone are drawn as they are.
 */
export function removedGaps(base: Node, doc: Node, change: Change): { from: number; to: number; before: boolean; after: boolean } {
    const removed = change.removed as { from: number; to: number };
    let { from, to } = removed;
    while (from < to && spaceAt(base, from)) {
        from++;
    }
    while (to > from && spaceAt(base, to - 1)) {
        to--;
    }
    if (from === to) {
        return { from: removed.from, to: removed.to, before: false, after: false };
    }
    const $at = doc.resolve(change.from);
    const first = $at.parentOffset === 0;
    const last = $at.parentOffset === $at.parent.content.size;
    return {
        from,
        to,
        before: !first && spaceAt(base, from - 1) && !spaceAt(doc, change.from - 1),
        after: !last && (change.kind === 'replaced' || spaceAt(base, to)) && !spaceAt(doc, change.from),
    };
}

const decorationsOf = new WeakMap<Changes, DecorationSet>();

/** The marks of the review's changes, made once per set of changes (a step changes none of them). */
function decorations(state: EditorState, s: ReviewState, host: ReviewHost): DecorationSet {
    const known = decorationsOf.get(s.changes);
    if (known !== undefined) {
        return known;
    }
    const out: Decoration[] = [];
    s.changes.list.forEach((change, i) => {
        const index = String(i);
        const words = changeTitle(change, 'inserted');
        const removed = change.removed;
        if (removed !== undefined) {
            const title = changeTitle(change, 'removed');
            const gaps = removed.block ? { ...removed, before: false, after: false } : removedGaps(s.base, state.doc, change);
            const make = removed.block
                ? () => {
                    const node = s.base.nodeAt(removed.from);
                    const el = node === null ? document.createElement('div') : removedBlock(node, host.imageAddress);
                    el.dataset.chgRemoved = index;
                    return mark(el, index, title);
                }
                : () => {
                    const el = removedInline(s.base, gaps.from, gaps.to, host.imageAddress);
                    el.classList.toggle('mep-chg-gap-before', gaps.before);
                    el.classList.toggle('mep-chg-gap-after', gaps.after);
                    return mark(el, index, title);
                };
            out.push(Decoration.widget(change.from, make, {
                side: -1,
                marks: [],
                ignoreSelection: true,
                // The index in the key: after a document from outside the same removed piece may be another change's
                // number, and a widget kept by its key would keep the old one (`data-chg`, its bar, the step to it).
                // The gaps too: they follow the text beside the piece.
                key: `chg:${s.serial}:${index}:${removed.block ? 'b' : 'i'}:${removed.from}:${removed.to}:${gaps.before ? 1 : 0}${gaps.after ? 1 : 0}`,
            }));
        }
        if (change.from === change.to) {
            return;
        }
        const attrs = (cls: string) => ({ class: cls, 'data-chg': index, 'data-chg-title': words, 'aria-description': words });
        switch (change.kind) {
            case 'added':
            case 'replaced':
                out.push(change.block === true
                    ? Decoration.node(change.from, change.to, attrs('mep-chg-block mep-chg-added'))
                    : Decoration.inline(change.from, change.to, attrs('mep-chg-ins')));
                break;
            case 'formatting':
            case 'attributes':
                out.push(isBlockRange(state, change.from, change.to)
                    ? Decoration.node(change.from, change.to, attrs('mep-chg-block mep-chg-frame'))
                    : Decoration.inline(change.from, change.to, attrs('mep-chg-fmt')));
                break;
            case 'source':
                out.push(Decoration.node(change.from, change.to, attrs('mep-chg-block mep-chg-frame mep-chg-source')));
                break;
            case 'removed':
                break;
        }
    });
    const set = DecorationSet.create(state.doc, out);
    decorationsOf.set(s.changes, set);
    return set;
}

/** A removed piece: its change's index, its words for the hover — and hidden from a screen reader, which hears the status instead. */
function mark(el: HTMLElement, index: string, title: string): HTMLElement {
    el.dataset.chg = index;
    el.dataset.chgTitle = title;
    el.setAttribute('aria-hidden', 'true');
    return el;
}

/** Step to the next (`1`) or previous (`-1`) change, the caret where it is. */
export function stepReview(view: EditorView, direction: 1 | -1): void {
    if (reviewKey.getState(view.state)) {
        view.dispatch(view.state.tr.setMeta(reviewKey, { kind: 'step', direction } satisfies ReviewMeta));
    }
}

/** The review's plugin: its state, its marks and its view. Before the find bar's, whose frames are drawn over the marks. */
export function reviewPlugin(host: ReviewHost): Plugin<ReviewState | null> {
    return new Plugin<ReviewState | null>({
        key: reviewKey,
        state: reviewStateField(host.textOf),
        view: view => new ReviewView(view),
        props: {
            decorations(state) {
                const s = reviewKey.getState(state);
                return s ? decorations(state, s, host) : null;
            },
        },
    });
}

/** Whether a key goes to a field of its own (the find bar's, a box): Alt+F5 there is not the page's. */
function inField(target: EventTarget | null): boolean {
    return target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
}

/** The bars, the hovers, the keys, and bringing the current change into view. */
class ReviewView implements PluginView {
    private readonly mount: HTMLElement;
    private readonly bars: ChangeBars;
    private readonly tips: Tooltips;
    private readonly attached = new WeakSet<HTMLElement>();
    private readonly listeners: [EventTarget, string, EventListener, boolean][] = [];
    private readonly sizes: ResizeObserver | null;
    private drawn: ReviewState | null = null;
    private revealed = 0;
    private serial = 0;
    private frame = 0;
    private revealFrame = 0;

    constructor(private readonly view: EditorView) {
        this.mount = view.dom.parentElement as HTMLElement;
        this.bars = new ChangeBars(view, this.mount);
        this.tips = Tooltips.for(this.mount);
        // The hovers of the marks and the bars, attached as the pointer first comes to one: marks are drawn anew with each set of changes.
        const hover = (e: Event) => this.hover(e.target);
        this.listen(view.dom, 'mouseover', hover, true);
        this.listen(this.bars.element, 'mouseover', hover, true);
        // Alt+F5 / Shift+Alt+F5 anywhere in the page, before VS Code's forwarding of keys sees them (as find's F3).
        this.listen(window, 'keydown', e => this.key(e as KeyboardEvent), true);
        this.listen(window, 'resize', () => this.relayout());
        this.sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => this.relayout());
        this.sizes?.observe(view.dom);
        // The head growing (find's bar opening) moves the column down by the mount's padding: its border box changes, not its content's.
        this.sizes?.observe(this.mount, { box: 'border-box' });
        void document.fonts?.ready.then(() => this.relayout());
        this.update(view);
    }

    update(view: EditorView): void {
        const s = reviewKey.getState(view.state) ?? null;
        this.mount.classList.toggle(REVIEW_CLASS, s !== null);
        if (s === null) {
            if (this.drawn !== null) {
                this.drawn = null;
                this.bars.clear();
            }
            return;
        }
        if (s !== this.drawn) {
            this.drawn = s;
            this.bars.draw(s.changes.list, s.current);
        } else {
            // Another plugin's change of the page (find's bar, a hint) may have moved the column: measured again on the next frame.
            this.relayout();
        }
        if (s.serial !== this.serial || s.reveal !== this.revealed) {
            this.serial = s.serial;
            this.revealed = s.reveal;
            announceHint(view, statusOf(s));
            // Measured on the next frame: entering locks the page in the same dispatch, after this view's update, and the
            // node views drawn anew for the lock (`lockToggled`) may move what this frame would measure.
            cancelAnimationFrame(this.revealFrame);
            this.revealFrame = requestAnimationFrame(() => {
                const now = reviewKey.getState(this.view.state);
                if (now) {
                    this.reveal(now);
                }
            });
        }
    }

    destroy(): void {
        for (const [target, type, listener, capture] of this.listeners) {
            target.removeEventListener(type, listener, capture);
        }
        cancelAnimationFrame(this.frame);
        cancelAnimationFrame(this.revealFrame);
        this.sizes?.disconnect();
        this.bars.destroy();
        this.mount.classList.remove(REVIEW_CLASS);
        this.tips.release();
    }

    private listen(target: EventTarget, type: string, listener: EventListener, capture = false): void {
        target.addEventListener(type, listener, capture);
        this.listeners.push([target, type, listener, capture]);
    }

    /** After a change of size, a font, the margin lane: the bars measured again on the next frame. */
    private relayout(): void {
        cancelAnimationFrame(this.frame);
        this.frame = requestAnimationFrame(() => {
            const s = reviewKey.getState(this.view.state);
            if (s) {
                this.bars.draw(s.changes.list, s.current);
            }
        });
    }

    private hover(target: EventTarget | null): void {
        if (!(target instanceof Element)) {
            return;
        }
        const el = target.closest<HTMLElement>('[data-chg-title]');
        if (el === null || this.attached.has(el)) {
            return;
        }
        this.attached.add(el);
        this.tips.attach(el, () => plainTip(el.dataset.chgTitle ?? BAR_TITLE.modified), 'below', false);
    }

    private key(e: KeyboardEvent): void {
        if (e.isComposing || e.key !== 'F5' || !e.altKey || e.ctrlKey || e.metaKey || inField(e.target)) {
            return;
        }
        if (!reviewKey.getState(this.view.state)) {
            return;
        }
        e.preventDefault();
        e.stopPropagation();
        stepReview(this.view, e.shiftKey ? -1 : 1);
    }

    /** The current change into view where it is not: in the middle of the room under the header. */
    private reveal(s: ReviewState): void {
        if (s.current < 0) {
            return;
        }
        const el = this.view.dom.querySelector(`[data-chg="${s.current}"]`);
        const r = el?.getBoundingClientRect();
        if (r === undefined) {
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
}
