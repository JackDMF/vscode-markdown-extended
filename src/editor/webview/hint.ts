/**
 * The page's hint: a line of text for a moment beside what it is about, and
 * one status region that says it to a screen reader. One per editor view.
 *
 * Two tones. A **refusal** says why something was not done, then what to do
 * (#10): one component — the hover widget's surface, an amber bar, the
 * message with its values in muted mono — in three placements: at the caret
 * (or at an element there: a property row, a selected block), at a pressed
 * control (a row tool, a bar's verb: under the row or the bar), at a pressed
 * menu entry (beside the menu). The fourth placement, in a field, is the
 * field's own line (`fieldRow.ts`), drawn with the same bar. A refusal goes
 * at the next caret move, change of the document, press, focus elsewhere,
 * mode change or document from the host with another text — whatever comes
 * first after the gesture that caused it (it is *armed* one frame later) —
 * else after its time, which grows with its length (`refusalMs`); a row inside
 * a menu has no time (the entries below it would jump under a resting
 * pointer), it ends with the menu or at the next press, focus or caret move. The same
 * refusal again is placed and timed anew and said again, unless it is a
 * repeat at the same place within a second of the last one (a held key,
 * silent for as long as it is held).
 *
 * A **neutral** hint announces the result of a verb that leaves nothing
 * visible behind but a disappearance ("Note deleted — Ctrl+Z"). A hint that
 * reports a change of the document, with the key that undoes it
 * (`showChangeHint`), is stale at the next change and goes then; one that says
 * what an edit did to a paragraph (`showParagraphHint`) stays while the caret
 * is in that paragraph, until an undo or redo; any other neutral hint stays
 * its time.
 *
 * The drawn hint is `aria-hidden`: what is heard is the persistent, visually
 * hidden `.mep-live` region, emptied and set again on the next frame so a
 * repeat is announced too.
 */
import { EditorState, NodeSelection, Plugin, PluginKey, Selection, Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { APPLY_BINDING, UNDO_BINDING, deleteKeyName, isMacPlatform, isWindowsPlatform, keyLabel, redoBinding } from '../keys';
import { REANNOUNCE_GAP_MS, refusalMs } from '../refusal';
import { Said, saidParts, saidText } from '../tips';
import { placeOfElement } from './focusPlace';
import { Frame, LAYER_GUTTER, Placement, Rect, VIEWPORT, caretRect, inlineBox, onLayerPlaced, placeAtControl, placeAtEntry, placeLayer, readFrame } from './placement';
import { partNode } from './tooltip';

export type HintTone = 'refusal' | 'neutral';

/** How long a neutral hint stays: a confirmation is glanced at. A refusal's time is `refusalMs`. */
const NEUTRAL_MS = 3000;

/** Where a refusal stands: at the caret (or at `near` there), under a pressed control, beside a pressed menu entry. */
export type RefusalPlace =
    | { at: 'caret'; near?: Element }
    | { at: 'control'; el: HTMLElement }
    | { at: 'menu-entry'; el: HTMLElement; menu: HTMLElement };

/** The surfaces a control stands on; the row and the menus are `position: fixed`, the bubble and the bars stand in the mount. */
const SURFACES = '.mep-toolbar, .mep-bubble, .mep-object-toolbar, .mep-menu';
const FIXED_SURFACES = '.mep-toolbar, .mep-menu';

function rectOf(r: DOMRect): Rect {
    return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

/**
 * The editor's overlay: a layer of its own beside `<body>`, not in it, so a
 * user stylesheet that narrows or styles the body (Styles.petrol.css at 520
 * px left a hint 64 px wide) gives a hint neither its width nor its type: its
 * room is the window's. Absolute at the page's origin, it scrolls with the
 * text as the mount does. One per page, made on first use.
 */
export function editorOverlay(): HTMLElement {
    let el = document.querySelector<HTMLElement>(':root > .mep-overlay');
    if (el === null) {
        el = document.createElement('div');
        el.className = 'mep-overlay';
        document.documentElement.append(el);
    }
    return el;
}

class CaretHint {
    private readonly el: HTMLElement;
    private readonly live: HTMLElement;
    /** Where the hint stands (`editorOverlay`) — but in a menu, as a row under its entry, where the menu has no room beside it. */
    private readonly overlay: HTMLElement;
    /** A press is down: a refusal standing as a row in a menu ends after it (`endSoon`), so the entries under it do not move under the pointer. */
    private pressing = false;
    /** The hint a press found showing (`shownCount` then), to end once the press is up; `null` for none. */
    private endAfterPress: number | null = null;
    /** How many hints were shown: a hint shown since a press began is not the one it ends. */
    private shownCount = 0;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private sayFrame = 0;
    private armFrame = 0;
    /** Whether the hint showing is a refusal: only a refusal is ended by the dismiss rule. */
    private refusal = false;
    /** Whether the refusal showing may be ended: from the frame after it was shown. */
    private armed = false;
    /** The selection the refusal showing was made at; a different one ends it. */
    private shownSel: Selection | null = null;
    /** The control or entry the refusal showing stands at, for `dismissRefusal(view, within)`. */
    private anchorEl: Element | null = null;
    /** The last announcement: what, where, when — a repeat within `REANNOUNCE_GAP_MS` at the same place is not said again. */
    private lastSaid: { text: string; at: string; time: number } | null = null;
    /** What the hint was last placed at — the caret's line, the table, a control — not where it landed, which the other layers move. */
    private placedAt = '';
    /** The element a hint at the caret was placed under (`placeCaret`'s `near`), to place it again there when a layer comes. */
    private near: Element | undefined;
    private readonly unwatch: () => void;
    private readonly listeners: [EventTarget, string, EventListener][] = [];

    constructor(private readonly view: EditorView) {
        this.el = document.createElement('div');
        this.el.className = 'mep-hint';
        this.el.setAttribute('aria-hidden', 'true');
        this.el.hidden = true;
        this.live = document.createElement('div');
        this.live.className = 'mep-live';
        this.live.setAttribute('role', 'status');
        this.live.setAttribute('aria-live', 'polite');
        this.live.setAttribute('aria-atomic', 'true');
        this.overlay = editorOverlay();
        this.overlay.append(this.el);
        view.dom.parentElement?.append(this.live);
        // Each returns at once unless an armed refusal shows: nothing per keystroke.
        this.listen(document, 'pointerdown', () => {
            this.pressing = true;
            if (this.armedRefusal()) {
                this.endSoon();
            }
        });
        // A press is over when it is up, cancelled (touch scrolling, a system gesture) or the window lost it: none of them may leave `pressing` set.
        const released = () => {
            this.pressing = false;
            const ending = this.endAfterPress;
            if (ending !== null) {
                this.endAfterPress = null;
                // After the click this press makes (the entry under the pointer is the one pressed), unless that click showed another.
                setTimeout(() => {
                    if (this.shownCount === ending) {
                        this.dismiss();
                    }
                }, 0);
            }
        };
        this.listen(document, 'pointerup', released);
        this.listen(document, 'pointercancel', released);
        this.listen(window, 'blur', released);
        this.listen(document, 'focusin', e => {
            if (this.armedRefusal() && e.target !== this.view.dom) {
                this.endSoon();
            }
        });
        this.listen(document, 'focusout', e => {
            if (this.armedRefusal() && e.target instanceof Element && placeOfElement(this.view, e.target).kind === 'control') {
                this.endSoon();
            }
        });
        this.listen(window, 'resize', () => {
            if (this.refusal && this.showing() && this.el.hasAttribute('data-fixed')) {
                this.dismiss();
            }
        });
        this.unwatch = onLayerPlaced(view, layer => this.layerPlaced(layer));
    }

    /**
     * A layer appeared or moved (`onLayerPlaced`): a hint at the caret that it
     * covers is placed again, stacked with it (`placeCaret`) — the bar that comes at the caret's rest
     * after the verb whose hint is showing (Insert › Footnote, a first
     * Backspace) does not hide the hint, nor the hint the bar (#9 wave 2).
     */
    private layerPlaced(layer: Rect): void {
        if (this.el.hidden || this.el.dataset.at !== 'caret' || (this.near !== undefined && !this.near.isConnected)) {
            return;
        }
        const r = this.el.getBoundingClientRect();
        if (r.left < layer.right && r.right > layer.left && r.top < layer.bottom && r.bottom > layer.top) {
            this.placeCaret(this.near, layer);
        }
    }

    private listen(target: EventTarget, type: string, fn: (e: Event) => void): void {
        target.addEventListener(type, fn, true);
        this.listeners.push([target, type, fn]);
    }

    private armedRefusal(): boolean {
        return this.refusal && this.armed && !this.el.hidden;
    }

    /** End the refusal — at once, but a row in a menu while a press is down only once it is up: it would move the entries under it. */
    private endSoon(): void {
        if (this.pressing && this.el.dataset.at === 'menu-row') {
            this.endAfterPress = this.shownCount;
            return;
        }
        this.dismiss();
    }

    /** The hint back in the overlay, out of a menu it stood in as a row. */
    private home(): void {
        if (this.el.parentElement !== this.overlay) {
            this.overlay.append(this.el);
        }
    }

    /** `p` (window coordinates) as the hint's place in the overlay. */
    private writeAt(p: Placement): void {
        const base = this.overlay.getBoundingClientRect();
        this.el.style.left = `${p.x - base.left}px`;
        this.el.style.top = `${p.y - base.top}px`;
    }

    /** A neutral hint (`kind` its lifetime) at the caret, or under `near`. */
    show(text: Said, tone: HintTone, near?: Element, kind: HintKind = 'plain'): void {
        if (tone === 'refusal') {
            this.refuse(text, { at: 'caret', near });
            return;
        }
        this.render(text, 'neutral', kind);
        const p = this.placeCaret(near);
        this.endRefusal();
        this.announce(saidText(text), p);
        clearTimeout(this.timer);
        if (kind !== 'paragraph') {
            this.timer = setTimeout(() => this.hide(), NEUTRAL_MS);
        }
    }

    /** A refusal at `place`: drawn, placed, timed, armed on the next frame, and said unless it repeats itself at once. */
    refuse(message: Said, place: RefusalPlace): void {
        const text = saidText(message);
        this.render(message, 'refusal', 'plain');
        let p: Placement | null;
        if (place.at === 'caret') {
            p = this.placeCaret(place.near);
            this.anchorEl = place.near ?? null;
        } else {
            p = this.placeAt(place);
            this.anchorEl = place.el;
        }
        this.refusal = true;
        this.armed = false;
        this.shownSel = this.view.state.selection;
        cancelAnimationFrame(this.armFrame);
        this.armFrame = requestAnimationFrame(() => {
            this.armed = true;
        });
        clearTimeout(this.timer);
        // A row inside a menu has no time: it ends with the menu, the next press, a focus or a caret move — it never leaves
        // under a resting pointer, so the entries below it never jump up (#10).
        if (this.el.dataset.at !== 'menu-row') {
            this.timer = setTimeout(() => this.hide(), refusalMs(text));
        }
        this.announce(text, p);
    }

    private render(message: Said, tone: HintTone, kind: HintKind): void {
        drawnCount++;
        this.home();
        this.shownCount++;
        this.el.replaceChildren(...saidParts(message).map(partNode));
        this.el.dataset.tone = tone;
        this.el.dataset.kind = kind;
        this.el.hidden = false;
    }

    /**
     * At the caret's line — a selected node's box for a node selection, the
     * table's in a table cell — or under `near`: placed as a layer, under it,
     * else above it, off every open layer.
     */
    private placeCaret(near?: Element, layer?: Rect): Placement | null {
        this.near = near;
        this.el.dataset.at = 'caret';
        this.el.removeAttribute('data-fixed');
        const mount = this.view.dom.parentElement;
        if (mount === null) {
            return null;
        }
        let at: Rect;
        const sel = this.view.state.selection;
        if (near) {
            at = rectOf(near.getBoundingClientRect());
        } else if (sel instanceof NodeSelection && this.view.nodeDOM(sel.from) instanceof Element) {
            // An inline node by its line (`inlineBox`): a raised `[n]`'s own box is inside the line the hint keeps off.
            at = (sel.node.isInline ? inlineBox(this.view, sel.from) : null) ?? rectOf((this.view.nodeDOM(sel.from) as Element).getBoundingClientRect());
        } else {
            at = tableAround(this.view, sel.head, mount) ?? caretRect(this.view, sel.head);
        }
        // Measured at the overlay's left edge: its width is its text's, not the room left where it stood.
        this.el.style.left = '0px';
        this.el.style.top = '0px';
        // Placed in the mount's frame, written in the overlay's coordinates.
        this.placedAt = placedKey(at);
        // A layer came over it: stacked with that layer — under it, at its left, else above the caret's line and
        // it — by the bars' own text test (UX review 2): never over the line being read above.
        const anchor = layer === undefined ? at : { left: layer.left, right: Math.max(at.right, layer.right), top: Math.min(at.top, layer.top), bottom: Math.max(at.bottom, layer.bottom) };
        const p = placeLayer(this.el, anchor, { view: this.view, mount, space: 'viewport', caret: near === undefined, covered: layer !== undefined });
        this.writeAt(p);
        this.el.toggleAttribute('data-flipped', p.side === 'above');
        return p;
    }

    /**
     * Under a pressed control (in the row's coordinates where the row is
     * fixed), or beside a pressed menu entry — where the window has no room
     * beside the menu (520 px and less), a row inside the menu right under the
     * entry, the menu's width (`menu-row`), never off at the window's corner.
     */
    private placeAt(place: Exclude<RefusalPlace, { at: 'caret' }>): Placement | null {
        const mount = this.view.dom.parentElement;
        if (mount === null) {
            return null;
        }
        this.el.dataset.at = place.at;
        this.el.removeAttribute('data-flipped');
        const surface = place.at === 'menu-entry' ? place.menu : place.el.closest(SURFACES) ?? place.el;
        const fixed = place.at === 'menu-entry' || surface.matches(FIXED_SURFACES);
        this.el.toggleAttribute('data-fixed', fixed);
        this.el.style.left = '0px';
        this.el.style.top = '0px';
        const size = { width: this.el.offsetWidth, height: this.el.offsetHeight };
        const control = rectOf(place.el.getBoundingClientRect());
        this.placedAt = placedKey(control);
        // The window less the layers' gutter at its right edge.
        const viewport = VIEWPORT();
        const inWindow: Frame = { ...viewport, layerEdge: viewport.layerEdge - LAYER_GUTTER };
        const p = place.at === 'menu-entry'
            ? placeAtEntry(size, rectOf(place.menu.getBoundingClientRect()), control, inWindow)
            : placeAtControl(size, control, rectOf(surface.getBoundingClientRect()), fixed ? inWindow : readFrame(mount));
        if (place.at === 'menu-entry' && p.side !== 'left' && p.side !== 'right') {
            // No room beside the menu: a row in it, under the entry (CSS: `.mep-hint[data-at="menu-row"]`).
            this.el.dataset.at = 'menu-row';
            this.el.removeAttribute('data-fixed');
            this.el.style.left = '';
            this.el.style.top = '';
            place.el.after(this.el);
            const row = this.el.getBoundingClientRect();
            return { x: row.left, y: row.top, side: 'below' };
        }
        if (fixed) {
            this.el.style.left = `${p.x}px`;
            this.el.style.top = `${p.y}px`;
        } else {
            this.writeAt(p);
        }
        return p;
    }

    /** Say `text` in the live region: emptied now, set on the next frame, so the same words are announced again. */
    private announce(text: string, p: Placement | null): void {
        const at = p === null ? '' : this.placedAt;
        const now = performance.now();
        const last = this.lastSaid;
        if (last !== null && last.text === text && last.at === at && now - last.time < REANNOUNCE_GAP_MS) {
            // A sliding window: a held key repeats faster than the gap, so it stays silent for the whole hold.
            last.time = now;
            return;
        }
        this.lastSaid = { text, at, time: now };
        this.say(text);
    }

    /** The live region only: emptied now, `text` set on the next frame. */
    say(text: string): void {
        this.live.textContent = '';
        cancelAnimationFrame(this.sayFrame);
        this.sayFrame = requestAnimationFrame(() => {
            this.live.textContent = text;
        });
    }

    /**
     * What the page shows already (a source block's reason on selection), said only: never over a
     * hint someone can see (#5a) — nor in place of a refusal's announcement still pending this frame.
     */
    sayQuietly(text: string): void {
        if (this.showing()) {
            return;
        }
        this.say(text);
    }

    /** Whether a hint is showing, and of `kind` where one is given. */
    showing(kind?: HintKind): boolean {
        return !this.el.hidden && (kind === undefined || this.el.dataset.kind === kind);
    }

    /** Whether a refusal is showing. */
    showingRefusal(): boolean {
        return this.refusal && !this.el.hidden;
    }

    hide(): void {
        clearTimeout(this.timer);
        this.el.hidden = true;
        // Out of a menu it stood in as a row: the menu is as it was.
        this.home();
        // What is said next is said, whatever was said last: the repeat guard is for a hint still showing (a held key).
        this.lastSaid = null;
        this.endRefusal();
    }

    /** End the refusal showing: hidden, its time and its pending announcement cancelled. */
    dismiss(within?: Element): void {
        if (!this.showingRefusal() || (within !== undefined && !(this.anchorEl !== null && within.contains(this.anchorEl)))) {
            return;
        }
        cancelAnimationFrame(this.sayFrame);
        this.hide();
    }

    private endRefusal(): void {
        this.refusal = false;
        this.armed = false;
        this.shownSel = null;
        this.anchorEl = null;
        cancelAnimationFrame(this.armFrame);
    }

    /**
     * The plugin's per-transaction look: until armed the refusal follows the
     * selection; armed, a different selection ends it, and so does the person's
     * own change of the document (`docChanged`) — an accepted edit that leaves the
     * caret in place, a forward Delete; not the host's rendering or a resync.
     * A refused transaction never changes the document. O(1).
     */
    selectionChanged(state: EditorState, docChanged = false): void {
        if (!this.showingRefusal()) {
            return;
        }
        if (!this.armed) {
            this.shownSel = state.selection;
        } else if (docChanged || (this.shownSel !== null && !state.selection.eq(this.shownSel))) {
            this.dismiss();
        }
    }

    /** Hide a hint that reported a change and is showing: the document changed since. */
    staleAfterChange(): void {
        if (this.showing('change')) {
            this.hide();
        }
    }

    /** Hide a hint that stands above the caret's line (`data-flipped`): the document changed since. */
    hideFlipped(): void {
        if (this.showing() && this.el.hasAttribute('data-flipped')) {
            this.hide();
        }
    }

    destroy(): void {
        this.unwatch();
        clearTimeout(this.timer);
        cancelAnimationFrame(this.sayFrame);
        cancelAnimationFrame(this.armFrame);
        for (const [target, type, fn] of this.listeners) {
            target.removeEventListener(type, fn, true);
        }
        this.el.remove();
        this.live.remove();
    }
}

const hints = new WeakMap<EditorView, CaretHint>();

/** How many hints and refusals were drawn so far, in any view: what changed it said something (`hintsDrawn`). */
let drawnCount = 0;

/**
 * A count that moves with every hint or refusal drawn: read before and after
 * handling something, it tells whether that handling said anything — a
 * document from the host that closed a field or refused an insertion has said
 * what matters, and the page does not say "changed outside" over it (3A).
 */
export function hintsDrawn(): number {
    return drawnCount;
}

/** How long a hint stays: its time (`plain`), until the next change (`change`), while the caret is in its paragraph (`paragraph`). A refusal is always `plain`. */
type HintKind = 'plain' | 'change' | 'paragraph';

/** The meta on a transaction whose paragraph a hint is about (`showParagraphHint`): the one its selection is in. */
export const HINT_PARAGRAPH_META = 'mepHintParagraph';

/** prosemirror-history's meta key: an undo or redo ends a paragraph's hint. */
const HISTORY_META = 'history$';

/**
 * The hint plugin's state: where the paragraph a hint is about stands (before it), followed through the
 * edits (`null` for none), and whether the last change of the document was the person's own (`own`).
 */
interface HintState {
    at: number | null;
    own: boolean;
}

const hintKey = new PluginKey<HintState>('mepHint');

/** Whether `tr` is a change the person made: one that changes the document and is not kept out of the history (a rendering from the host, a resync, a decoration's refresh). */
function ownChange(tr: Transaction): boolean {
    return tr.docChanged && tr.getMeta('addToHistory') !== false;
}

/** Before the paragraph `state`'s caret is in: the textblock holding the selection's head. */
function paragraphOf(state: EditorState): number {
    const $head = state.selection.$head;
    return $head.depth === 0 ? -1 : $head.before();
}

/** Show a refusal `message` at `place` (the caret unless given); a no-op for a view built without `hintPlugin`. */
export function showRefusal(view: EditorView, message: Said, place: RefusalPlace = { at: 'caret' }): void {
    hints.get(view)?.refuse(message, place);
}

/** End the refusal showing in `view` — any, or only one standing at an element inside `within` (a menu closing). */
export function dismissRefusal(view: EditorView, within?: Element): void {
    hints.get(view)?.dismiss(within);
}

/** Say `text` to a screen reader only, through the live region, drawn nowhere: what the page already shows is not shown twice. */
export function announceHint(view: EditorView, text: string): void {
    hints.get(view)?.sayQuietly(text);
}

/** Show `text` beside the caret of `view`, or under `near`; a refusal is `showRefusal` at the caret. A no-op for a view built without `hintPlugin`. */
export function showHint(view: EditorView, text: Said, tone: HintTone, near?: Element): void {
    hints.get(view)?.show(text, tone, near);
}

/**
 * Show `text`, which reports a change just made to the document (`Embed is
 * text — Ctrl+Z`), beside the caret of `view`: neutral, and gone at the next
 * change of the document, which makes it stale.
 */
export function showChangeHint(view: EditorView, text: Said, near?: Element): void {
    hints.get(view)?.show(text, 'neutral', near, 'change');
}

/**
 * Show `text`, which says what the transaction carrying `HINT_PARAGRAPH_META`
 * did to the paragraph the caret is in (`:)Z is no longer an emoji — Ctrl+Z`),
 * beside the caret of `view`: neutral, and there while the caret stays in that
 * paragraph, until an undo or a redo.
 */
export function showParagraphHint(view: EditorView, text: string): void {
    hints.get(view)?.show(text, 'neutral', undefined, 'paragraph');
}

/** Whether the platform names the editing modifier Cmd (macOS), not Ctrl. */
export function macKeys(): boolean {
    return isMacPlatform();
}

/** A deleting key as the platform's keyboard names it (`deleteKeyName`): a hint that names the key a press needs. */
export function deleteKey(key: 'Backspace' | 'Delete'): string {
    return deleteKeyName(key, macKeys());
}

/** The key that undoes — the page keymap's own binding (`keys.ts`) — as the platform names it, for a hint that offers the undo. */
export function undoKey(): string {
    return keyLabel(UNDO_BINDING, macKeys());
}

/** The key that redoes as VS Code does on the platform (`redoBinding`), as the platform names it: `Ctrl+Y` on Windows, `Ctrl+Shift+Z` on Linux, `Cmd+Shift+Z` on a Mac. */
export function redoKey(): string {
    return keyLabel(redoBinding(isWindowsPlatform()), macKeys());
}

/**
 * The one pattern of a hint that reports a change and offers its undo:
 * "<Object> <past participle> — <undo key>" (`Image deleted — Ctrl+Z`).
 */
export function undoHint(done: string): string {
    return `${done} — ${undoKey()}`;
}

/** The key that applies a source box (`APPLY_BINDING`), as the platform names it: `Cmd+Enter` on macOS, `Ctrl+Enter` elsewhere. */
export function applyKey(): string {
    return keyLabel(APPLY_BINDING, macKeys());
}

/** The hint's element for the view, made with the view and removed with it. */
export function hintPlugin(): Plugin {
    return new Plugin<HintState>({
        key: hintKey,
        state: {
            init: () => ({ at: null, own: false }),
            apply(tr, { at, own }, _old, state) {
                // One dispatch is the person's transaction and what plugins append to it: theirs if any of them is.
                const mine = ownChange(tr) || (own && tr.getMeta('appendedTransaction') !== undefined);
                if (tr.getMeta(HINT_PARAGRAPH_META) === true) {
                    return { at: paragraphOf(state), own: mine };
                }
                if (tr.getMeta(HISTORY_META) !== undefined || at === null) {
                    return { at: null, own: mine };
                }
                return { at: tr.mapping.map(at, -1), own: mine };
            },
        },
        view(editorView) {
            const hint = new CaretHint(editorView);
            hints.set(editorView, hint);
            return {
                // Before the plugins after it, whose views may show a hint for this very change.
                update(view, prevState) {
                    // A refusal ends at the next caret move or change of the document once armed (O(1): `Selection.eq`, a reference).
                    // Only the person's own change ends a refusal or takes a flipped hint away: a rendering from the host or a resync is not a gesture of theirs.
                    const changed = view.state.doc !== prevState.doc;
                    const own = changed && hintKey.getState(view.state)?.own === true;
                    hint.selectionChanged(view.state, own);
                    if (changed) {
                        hint.staleAfterChange();
                        // A hint flipped above the caret's line stands over the text being typed: the next change takes it away.
                        if (own) {
                            hint.hideFlipped();
                        }
                    }
                    // A paragraph's hint, once the caret has left that paragraph or an undo or redo ended it.
                    const at = hintKey.getState(view.state)?.at ?? null;
                    if (hint.showing('paragraph') && (at === null || at !== paragraphOf(view.state))) {
                        hint.hide();
                    }
                },
                destroy() {
                    hints.delete(editorView);
                    hint.destroy();
                },
            };
        },
    });
}

/** One place, to the pixel: what `announce` compares. */
function placedKey(r: Rect): string {
    return `${Math.round(r.left)},${Math.round(r.top)}`;
}

/**
 * The table the caret at `pos` stands in, where the window shows it whole: a
 * hint at the caret's line would cover the next row (or, flipped, the one
 * before), so it stands under or above the table, as the table's bar does.
 */
function tableAround(view: EditorView, pos: number, mount: HTMLElement): Rect | null {
    let table: Element | null = null;
    try {
        const { node } = view.domAtPos(pos);
        table = (node instanceof Element ? node : node.parentElement)?.closest('table') ?? null;
    } catch {
        return null;
    }
    if (table === null || !view.dom.contains(table)) {
        return null;
    }
    const r = table.getBoundingClientRect();
    const frame = readFrame(mount);
    return r.top >= frame.ceiling && r.bottom <= frame.floor ? rectOf(r) : null;
}
