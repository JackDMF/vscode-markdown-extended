/**
 * What counts as content (Daniel, 2026-09-29): the one fact a floating layer
 * keeps off — a character of a textblock, a table's cell, an image, an atom,
 * another extension's lens row — and where the chrome over the page ends
 * (`rowCeiling`). Where a layer goes is `placement.ts`'s:
 * its policy reads this oracle to break a tie between below and above.
 *
 * DOM geometry only, read from the view.
 */
import { EditorView } from 'prosemirror-view';

/** A rectangle in the window's coordinates. */
export interface Band {
    left: number;
    right: number;
    top: number;
    bottom: number;
}

/** How far apart the points are that a band is probed at. */
const PROBE_STEP = 16;

/** How far apart the rows are that a band is probed at: closer than the height of a line of text. */
const ROW_STEP = 6;

/** On the mount while the placement probes (`placement.ts`): the page's floating chrome takes no hit then (`editor.css`). */
export const PROBING_CLASS = 'mep-probing';

/**
 * What counts as occupied besides text: a cell of a table the editor edits —
 * an empty one too, since a cell is the table's content and the page draws it
 * to be seen (`editor.css`) — an image, an atom of any kind, and another
 * extension's lens row above a block.
 */
const OCCUPIED = '.ProseMirror > table td, .ProseMirror > table th, img:not(.ProseMirror-separator), .mep-atom, .mep-inline-atom, .mep-lens-row';

/** The lines of the header fixed at the editor's top: the formatting row, and the find bar under it while it is open. */
const HEAD_LINES = ':scope > .mep-toolbar, :scope > .mep-find:not([hidden])';

/**
 * The bottom of the header fixed at the editor's top in `mount` — the
 * formatting row and what stands under it: nothing is placed under it. The
 * row's lock note stands in the row, so it adds no line (wave 2 #2).
 */
export function rowCeiling(mount: HTMLElement): number {
    let bottom = 0;
    mount.querySelectorAll(HEAD_LINES).forEach(line => {
        bottom = Math.max(bottom, line.getBoundingClientRect().bottom);
    });
    return bottom;
}

/**
 * Whether anything the page shows as content lies in `band`: a character of a
 * textblock, or what `OCCUPIED` names. Probed at points across the band's
 * middle and near its edges: a point over a line of text resolves to a
 * position whose character stands at that point; a point beside a short line,
 * or between blocks, resolves to a position somewhere else, which is no text.
 */
export function contentIn(view: EditorView, band: Band): boolean {
    if (band.right <= band.left || band.bottom <= band.top) {
        return false;
    }
    const rows = [band.top + 2, (band.top + band.bottom) / 2, band.bottom - 2];
    for (const y of rows) {
        for (let x = band.left + 2; x <= band.right - 2; x += PROBE_STEP) {
            if (contentAt(view, x, y)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * The left edge of what stands in `band` — a part of the margin beside the
 * text column — or `null` where nothing does: a note's body, a sidebar or
 * other floated or positioned content of the document (a user stylesheet's
 * margin), else content as `contentIn` knows it. What overlaps `anchor` is
 * the layer's own subject (the floated sidebar a bar is about, the note body
 * a selection is in) and is passed over. Probed as `contentIn` is, at half
 * its step: a bar may stand there only where nothing does (Daniel, #15).
 */
export function marginContentLeft(view: EditorView, band: Band, anchor: Band): number | null {
    if (band.right <= band.left || band.bottom <= band.top) {
        return null;
    }
    let left: number | null = null;
    const rows = [band.top + 2, (band.top + band.bottom) / 2, band.bottom - 2];
    for (const y of rows) {
        for (let x = band.left + 2; x <= band.right - 2 && (left === null || x < left); x += PROBE_STEP / 2) {
            const item = marginItemAt(view, x, y);
            if (item === null) {
                continue;
            }
            const r = item.getBoundingClientRect();
            if (r.left < anchor.right && r.right > anchor.left && r.top < anchor.bottom && r.bottom > anchor.top) {
                continue;
            }
            const at = Math.max(band.left, Math.min(r.left, x));
            left = left === null ? at : Math.min(left, at);
        }
    }
    return left;
}

/**
 * The boxes of the floated or positioned content (a note, a sidebar, a `~…~`
 * the stylesheet floats) that stands in `band` — a part of the margin — but
 * the layer's own subject (what overlaps `subject`), the way `marginContentLeft`
 * sees margin content, probed at a step of 8 px down and 16 px across.
 */
export function marginItemRects(view: EditorView, band: Band, subject: Band): Band[] {
    const found = new Map<Element, Band>();
    for (let y = band.top; y <= band.bottom; y += PROBE_STEP / 2) {
        for (let x = band.left + 2; x <= band.right - 2; x += PROBE_STEP) {
            const item = marginItemAt(view, x, y);
            if (item === null || found.has(item)) {
                continue;
            }
            const r = item.getBoundingClientRect();
            if (!(r.left < subject.right && r.right > subject.left && r.top < subject.bottom && r.bottom > subject.top) && r.right > r.left && r.bottom > r.top) {
                found.set(item, { left: r.left, top: r.top, right: r.right, bottom: r.bottom });
            }
        }
    }
    return Array.from(found.values());
}

/** What of the document stands at `x`, `y` as margin content (`marginContentLeft`): its floated or positioned box, else the element holding content there; `null` for none. */
function marginItemAt(view: EditorView, x: number, y: number): Element | null {
    const element = document.elementFromPoint(x, y);
    if (element === null || element === view.dom || !view.dom.contains(element)) {
        return null;
    }
    for (let at: Element | null = element; at !== null && at !== view.dom; at = at.parentElement) {
        const style = getComputedStyle(at);
        if (style.float !== 'none' || style.position === 'absolute' || style.position === 'fixed') {
            return at;
        }
    }
    return contentAt(view, x, y) ? element : null;
}

/**
 * The right edge of the content in `band` — a part of the text column — or
 * `null` where it holds none (`contentIn`'s fact): probed from the band's
 * right edge leftwards, at half `contentIn`'s step, up to one step past the
 * content found. How far a layer at a note's body in the margin may reach
 * into the column (#15: only where the column has no text at its height).
 */
export function contentRight(view: EditorView, band: Band): number | null {
    if (band.right <= band.left || band.bottom <= band.top) {
        return null;
    }
    const step = PROBE_STEP / 2;
    const rows = [band.top + 2, (band.top + band.bottom) / 2, band.bottom - 2];
    for (let x = band.right - 2; x >= band.left + 2; x -= step) {
        if (rows.some(y => contentAt(view, x, y))) {
            return Math.min(band.right, x + step);
        }
    }
    return null;
}

/**
 * The left edge of the content in `band` — a part of the text column — or
 * `null` where it holds none (`contentIn`'s fact): `contentRight`'s mirror,
 * probed from the band's left edge rightwards, at half `contentIn`'s step, up
 * to one step before the content found. How far a layer at a note in the left
 * margin may reach into the column (the mirror of #15: only where the column
 * has no text at its height).
 */
export function contentLeft(view: EditorView, band: Band): number | null {
    if (band.right <= band.left || band.bottom <= band.top) {
        return null;
    }
    const step = PROBE_STEP / 2;
    // Rows close enough that no line of text falls between two (a tall layer, a field, has a tall band).
    const rows: number[] = [];
    for (let y = band.top + 2; y < band.bottom - 2; y += ROW_STEP) {
        rows.push(y);
    }
    rows.push(band.bottom - 2);
    for (let x = band.left + 2; x <= band.right - 2; x += step) {
        if (rows.some(y => contentAt(view, x, y))) {
            return Math.max(band.left, x - step);
        }
    }
    return null;
}

/**
 * The heights, from `top` to `bottom` in steps of `ROW_STEP`, at which the
 * column has content between `left` and `right` — probed once, for a layer
 * that looks for a height with none (`placeAtLeftMargin`): a candidate height
 * is free when no occupied one lies in its band.
 */
export function contentRows(view: EditorView, left: number, right: number, top: number, bottom: number): number[] {
    const out: number[] = [];
    for (let y = top; y <= bottom; y += ROW_STEP) {
        for (let x = left + 2; x <= right - 2; x += PROBE_STEP) {
            if (contentAt(view, x, y)) {
                out.push(y);
                break;
            }
        }
    }
    return out;
}

/**
 * The top and bottom of the line of text in `root` that runs through the
 * height `y` — its text's line boxes there, a floated note body left out
 * (`textRects`) — or `null` where no text does.
 */
export function lineAt(root: Element, y: number): { top: number; bottom: number } | null {
    const line = textRects(root).filter(r => r.top <= y && r.bottom >= y);
    return line.length === 0 ? null : { top: Math.min(...line.map(r => r.top)), bottom: Math.max(...line.map(r => r.bottom)) };
}

/**
 * The top of `dom`'s first line of text and the bottom of its last, a
 * floated note body left out (`textRects`); `null` for an element that shows
 * no text. A floated sidebar's bar keeps off these lines (#15).
 */
export function textLines(dom: Element): { top: number; bottom: number } | null {
    const rects = textRects(dom);
    return rects.length === 0 ? null : { top: Math.min(...rects.map(r => r.top)), bottom: Math.max(...rects.map(r => r.bottom)) };
}

function contentAt(view: EditorView, x: number, y: number): boolean {
    const element = document.elementFromPoint(x, y);
    if (element !== null && view.dom.contains(element) && element.closest(OCCUPIED) !== null) {
        return true;
    }
    const hit = view.posAtCoords({ left: x, top: y });
    if (!hit) {
        return false;
    }
    if (hit.inside >= 0) {
        const node = view.state.doc.nodeAt(hit.inside);
        if (node?.isAtom && node.isBlock) {
            const dom = view.nodeDOM(hit.inside);
            const r = dom instanceof Element ? dom.getBoundingClientRect() : null;
            return r !== null && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
        }
    }
    const $pos = view.state.doc.resolve(hit.pos);
    if (!$pos.parent.inlineContent || $pos.parent.content.size === 0) {
        return false;
    }
    // Text at the point: a character on either side of the position whose box spans it.
    // (A point beside a line's end resolves to the end, with no character there.)
    const start = $pos.start();
    const end = $pos.end();
    for (const [from, to] of [[hit.pos - 1, hit.pos], [hit.pos, hit.pos + 1]]) {
        if (from < start || to > end) {
            continue;
        }
        const a = view.coordsAtPos(from, 1);
        const b = view.coordsAtPos(to, -1);
        const left = Math.min(a.left, b.left) - 1;
        const right = Math.max(a.left, b.left) + 1;
        if (a.top <= y && a.bottom >= y && x >= left && x <= right) {
            return true;
        }
    }
    return false;
}

/**
 * The top of the first line of `dom`'s content: where a block's text starts,
 * as its line boxes say — a floated note body left out. `null` for an element
 * that shows no text.
 */
export function firstLineTop(dom: Element): number | null {
    const rects = textRects(dom);
    return rects.length === 0 ? null : Math.min(...rects.map(r => r.top));
}

/**
 * The line boxes of the text inside `root`, whitespace-only text left out, and
 * text in a floated element (a note body set into the margin) too: it is no
 * part of the line it hangs beside, as `anchorOf` in `placement.ts` keeps
 * to a note's reference for the same reason.
 */
function textRects(root: Element): DOMRect[] {
    const rects: DOMRect[] = [];
    const floated = new Map<Element, boolean>();
    const isFloated = (el: Element | null): boolean => {
        for (let at = el; at !== null && at !== root; at = at.parentElement) {
            let known = floated.get(at);
            if (known === undefined) {
                known = getComputedStyle(at).float !== 'none';
                floated.set(at, known);
            }
            if (known) {
                return true;
            }
        }
        return false;
    };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if ((node.textContent ?? '').trim() === '' || isFloated(node.parentElement)) {
            continue;
        }
        range.selectNodeContents(node);
        for (const r of Array.from(range.getClientRects())) {
            if (r.width > 0 && r.height > 0) {
                rects.push(r);
            }
        }
    }
    return rects;
}
