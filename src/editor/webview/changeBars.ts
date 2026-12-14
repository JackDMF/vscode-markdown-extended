/**
 * The change bars of the review mode (1B, sketch §3.3): one bar per changed
 * block at the column's left edge, inside the column — the column moves in by
 * 12 px while the page reviews (`mep-review`, `editor.css`), the `$…$` times
 * stay in the margin where they stood. Coloured as VS Code's gutter (added,
 * modified, removed — removed dashed, so the form says it too), the current
 * change's bar wider.
 *
 * Drawn in a layer of the mount's own (`.mep-chg-layer`), as the find bar's
 * frames are (`findFrames.ts`): not inside a block, whose box may clip what
 * stands out of it (an admonition's), and never in the document's DOM. A bar
 * takes the pointer for its hover (`Added`, `Removed`, `Changed`).
 */

import type { EditorView } from 'prosemirror-view';
import type { Change } from '../changes';

export type BarKind = 'added' | 'modified' | 'removed';

/** Which bar wins where one block shows several changes. */
const RANK: Record<BarKind, number> = { added: 0, modified: 1, removed: 2 };

/** The bar's hover, by its kind (plan §5.6). */
export const BAR_TITLE: Record<BarKind, string> = { added: 'Added', modified: 'Changed', removed: 'Removed' };

/** The strip the column moves in by while the page reviews: the bar stands in it. */
export const STRIP_PX = 12;

/** A bar to draw: the element whose height it runs, its kind, and whether it shows the current change. */
interface BarSpec {
    el: HTMLElement;
    kind: BarKind;
    current: boolean;
}

/** The pieces a change shows as a bar: a removed block its own (its widget), the rest the block it is in. */
function barsOf(view: EditorView, change: Change, index: number): { el: HTMLElement | null; kind: BarKind }[] {
    const out: { el: HTMLElement | null; kind: BarKind }[] = [];
    if (change.removed?.block === true) {
        out.push({ el: view.dom.querySelector<HTMLElement>(`[data-chg-removed="${index}"]`), kind: 'removed' });
        if (change.from === change.to) {
            return out;
        }
    }
    const dom = view.nodeDOM(change.barAt);
    const el = dom instanceof HTMLElement ? dom : null;
    out.push({ el, kind: change.block === true ? 'added' : 'modified' });
    return out;
}

export class ChangeBars {
    private readonly layer: HTMLElement;

    constructor(private readonly view: EditorView, mount: HTMLElement) {
        this.layer = document.createElement('div');
        this.layer.className = 'mep-chg-layer';
        mount.append(this.layer);
    }

    get element(): HTMLElement {
        return this.layer;
    }

    destroy(): void {
        this.layer.remove();
    }

    clear(): void {
        this.layer.replaceChildren();
    }

    /** Draw the bars of `changes`, `current`'s wider. */
    draw(changes: readonly Change[], current: number): void {
        const specs = new Map<HTMLElement, BarSpec>();
        changes.forEach((change, i) => {
            for (const { el, kind } of barsOf(this.view, change, i)) {
                if (el === null) {
                    continue;
                }
                const known = specs.get(el);
                if (known === undefined) {
                    specs.set(el, { el, kind, current: i === current });
                } else {
                    known.current ||= i === current;
                    if (RANK[kind] > RANK[known.kind]) {
                        known.kind = kind;
                    }
                }
            }
        });
        const origin = this.layer.getBoundingClientRect();
        const column = this.view.dom.getBoundingClientRect();
        const padding = parseFloat(getComputedStyle(this.view.dom).paddingLeft) || 0;
        const left = column.left + padding - STRIP_PX - origin.left;
        const bars: HTMLElement[] = [];
        for (const spec of specs.values()) {
            const r = spec.el.getBoundingClientRect();
            if (r.height <= 0) {
                continue;
            }
            const bar = document.createElement('div');
            bar.className = `mep-chg-bar mep-chg-bar-${spec.kind}${spec.current ? ' mep-chg-bar-current' : ''}`;
            bar.dataset.chgTitle = BAR_TITLE[spec.kind];
            bar.style.left = `${left}px`;
            bar.style.top = `${r.top - origin.top}px`;
            bar.style.height = `${r.height}px`;
            bars.push(bar);
        }
        this.layer.replaceChildren(...bars);
    }
}
