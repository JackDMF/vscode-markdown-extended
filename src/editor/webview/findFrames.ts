/**
 * The find bar's frames for hits the text decorations cannot draw (`find.ts`
 * draws those in the text): a word in the rendering of a source block or of
 * injected content, and a word in an admonition's title (Daniel 2026-12-07,
 * review of 2B). Both are atoms to ProseMirror — their DOM is the node view's
 * or the schema's, not text it maps positions into — so the word is found in
 * that DOM (the n-th occurrence of the query in its text, n the hit's
 * `ordinal`), and its frame is a box laid over it in a layer of the mount's
 * own: the atom's DOM is not touched, its rendering and its round trip stay
 * as they are. Where the word cannot be found in the DOM (an open source box,
 * a rendering whose text reads otherwise), the block is framed whole.
 *
 * Only the hits near the screen are drawn (a block of 150 KB can hold
 * hundreds); the view draws again on a change of the state, a scroll and a
 * change of size.
 */

import type { Node } from 'prosemirror-model';
import type { EditorView } from 'prosemirror-view';
import { FindHit, occurrences } from '../find';

/** The text nodes of an atom's rendering in order, and where each starts in their joined text — what a hit's word is looked up in. */
interface TextIndex {
    nodes: Text[];
    starts: number[];
    text: string;
}

/** A word's place in the DOM: its range's boxes. */
type Boxes = DOMRect[];

/** Hidden content (scripts, styles, a template, an open source box's textarea) is no text a person sees. */
const SKIPPED = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'TEXTAREA', 'NOSCRIPT']);

/** Above this many hits in one block the visible ones are found by bisection, not by measuring each. */
const MEASURE_ALL = 300;

function textIndexOf(container: HTMLElement): TextIndex {
    const nodes: Text[] = [];
    const starts: number[] = [];
    let text = '';
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: n => (n.nodeType === 1 && SKIPPED.has((n as Element).tagName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
        if (n.nodeType === 3) {
            nodes.push(n as Text);
            starts.push(text.length);
            text += (n as Text).data;
        }
    }
    return { nodes, starts, text };
}

/** The text node holding offset `at` of the joined text, and the offset in it. */
function pointAt(index: TextIndex, at: number, end: boolean): [Text, number] | null {
    let lo = 0;
    let hi = index.nodes.length - 1;
    if (hi < 0) {
        return null;
    }
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        // An end at a node's start belongs to the node before.
        if (end ? index.starts[mid] < at : index.starts[mid] <= at) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return [index.nodes[lo], at - index.starts[lo]];
}

/**
 * Whether an index still reads `container` as it is: the same element, its
 * children not swapped (an opened source box's textarea, a rendering drawn
 * anew on cancel — both inside the same element, the node unchanged), its
 * text nodes still in the page.
 */
function current(entry: { container: HTMLElement; first: ChildNode | null; index: TextIndex }, container: HTMLElement): boolean {
    const nodes = entry.index.nodes;
    return entry.container === container && container.isConnected && container.firstChild === entry.first
        && (nodes.length === 0 || (nodes[0].isConnected && nodes[nodes.length - 1].isConnected));
}

/**
 * Whether `node` stands in the folded part of a closed `<details>` (not its
 * `<summary>`): the browser lays it out nowhere, yet a range in it reports a
 * box at the page's left edge — a frame there would point at nothing.
 */
function folded(node: Text): boolean {
    let child: ChildNode = node;
    for (let parent = node.parentElement; parent !== null; child = parent, parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement && !parent.open && child !== parent.querySelector(':scope > summary')) {
            return true;
        }
    }
    return false;
}

export interface FrameQuery {
    query: string;
    matchCase: boolean;
}

/** The DOM of an atom hit: where its words are read, and the box to frame whole when they are not found. */
function holderOf(view: EditorView, hit: FindHit): { whole: HTMLElement; words: HTMLElement | null } | null {
    const dom = view.nodeDOM(hit.from);
    if (!(dom instanceof HTMLElement)) {
        return null;
    }
    if (hit.kind === 'title') {
        const title = dom.querySelector<HTMLElement>(':scope > .admonition-title');
        return title === null ? null : { whole: title, words: title };
    }
    return { whole: dom, words: dom.querySelector<HTMLElement>(':scope > .mep-atom-content') ?? dom };
}

/**
 * Finds an atom hit's word in the page and draws the frames. One per view;
 * its index of an atom's text is kept while the atom's node and the query are
 * the same.
 */
export class AtomFrames {
    private readonly layer: HTMLElement;
    private readonly indexes = new WeakMap<Node, { container: HTMLElement; first: ChildNode | null; key: string; index: TextIndex; found: number[] }>();

    constructor(private readonly view: EditorView, mount: HTMLElement) {
        this.layer = document.createElement('div');
        this.layer.className = 'mep-find-layer';
        this.layer.setAttribute('aria-hidden', 'true');
        mount.append(this.layer);
    }

    destroy(): void {
        this.layer.remove();
    }

    clear(): void {
        this.layer.replaceChildren();
    }

    /**
     * The boxes of `hit`'s word, `null` where it is not found in the DOM
     * (then the block is framed whole); an empty list where it is there but
     * draws nothing (inside a closed `<details>`).
     */
    boxesOf(hit: FindHit, q: FrameQuery): Boxes | null {
        const holder = holderOf(this.view, hit);
        const node = this.view.state.doc.nodeAt(hit.from);
        if (holder === null || holder.words === null || node === null) {
            return null;
        }
        const container = holder.words;
        const key = `${q.matchCase ? 1 : 0}${q.query}`;
        let entry = this.indexes.get(node);
        if (entry === undefined || entry.key !== key || !current(entry, container)) {
            const index = textIndexOf(container);
            entry = { container, first: container.firstChild, key, index, found: occurrences(index.text, q.query, q.matchCase) };
            this.indexes.set(node, entry);
        }
        const at = entry.found[hit.ordinal];
        if (at === undefined) {
            return null;
        }
        const start = pointAt(entry.index, at, false);
        const end = pointAt(entry.index, at + hit.length, true);
        if (start === null || end === null) {
            return null;
        }
        if (folded(start[0])) {
            return [];
        }
        const range = document.createRange();
        range.setStart(start[0], start[1]);
        range.setEnd(end[0], end[1]);
        return Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
    }

    /** Where `hit` is on screen, for bringing it into view: its word's first box, else its block's. */
    rectOf(hit: FindHit, q: FrameQuery): DOMRect | null {
        const boxes = this.boxesOf(hit, q);
        if (boxes !== null && boxes.length > 0) {
            return boxes[0];
        }
        return holderOf(this.view, hit)?.whole.getBoundingClientRect() ?? null;
    }

    /** Draw the frames of the atom hits in `hits` near the screen (a screen above and below), `current` solid. */
    draw(hits: readonly FindHit[], current: number, q: FrameQuery): void {
        const out: HTMLElement[] = [];
        const origin = this.layer.getBoundingClientRect();
        const band = { top: -window.innerHeight, bottom: 2 * window.innerHeight };
        const box = (r: DOMRect, cls: string, grow: number) => {
            const el = document.createElement('div');
            el.className = cls;
            el.style.left = `${r.left - origin.left - grow}px`;
            el.style.top = `${r.top - origin.top - grow}px`;
            el.style.width = `${r.width + 2 * grow}px`;
            el.style.height = `${r.height + 2 * grow}px`;
            out.push(el);
        };
        let i = 0;
        while (i < hits.length) {
            const hit = hits[i];
            if (hit.kind === 'text') {
                i++;
                continue;
            }
            // The hits of one atom: one run, side by side in `hits`.
            let end = i + 1;
            while (end < hits.length && hits[end].kind === hit.kind && hits[end].from === hit.from) {
                end++;
            }
            this.drawAtom(hits, i, end, current, q, band, box);
            i = end;
        }
        this.layer.replaceChildren(...out);
    }

    private drawAtom(hits: readonly FindHit[], from: number, to: number, current: number, q: FrameQuery, band: { top: number; bottom: number },
        box: (r: DOMRect, cls: string, grow: number) => void): void {
        const holder = holderOf(this.view, hits[from]);
        if (holder === null) {
            return;
        }
        const whole = holder.whole.getBoundingClientRect();
        if (whole.bottom < band.top || whole.top > band.bottom) {
            return;
        }
        const isCurrent = current >= from && current < to;
        const frameWhole = () => box(whole, `mep-find-box mep-find-box-whole${isCurrent ? ' mep-find-box-current' : ''}`, isCurrent ? 4 : 3);
        const drawHit = (k: number, boxes: Boxes) => {
            const cls = `mep-find-box${k === current ? ' mep-find-box-current' : ''}`;
            for (const r of boxes) {
                box(r, cls, 2);
            }
        };
        const first = this.boxesOf(hits[from], q);
        if (first === null) {
            frameWhole();
            return;
        }
        const visible = (boxes: Boxes | null) => boxes !== null && boxes.some(r => r.bottom >= band.top && r.top <= band.bottom);
        let start = from;
        if (to - from > MEASURE_ALL) {
            // The first hit not above the band, by bisection: a rendering's words go down the page in order.
            let lo = from;
            let hi = to;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                const boxes = this.boxesOf(hits[mid], q);
                if (boxes !== null && boxes.length > 0 && boxes[boxes.length - 1].bottom < band.top) {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            start = lo;
        }
        for (let k = start; k < to; k++) {
            const boxes = k === from ? first : this.boxesOf(hits[k], q);
            if (boxes === null) {
                continue;
            }
            if (to - from > MEASURE_ALL && boxes.length > 0 && boxes[0].top > band.bottom) {
                break;
            }
            if (visible(boxes)) {
                drawHit(k, boxes);
            }
        }
    }
}
