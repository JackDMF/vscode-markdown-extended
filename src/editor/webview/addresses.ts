import { Plugin, PluginKey } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { asRepair, changedRangesOf, isRepair } from '../fidelity';
import { followAddresses } from '../addresses';
import { currentInlineEngine } from '../inlineEngine';

/** What an input method put in since the last look at the addresses beside it: its ranges in the document, and the composition that is a step of the history. */
interface Composed {
    id: unknown;
    ranges: readonly { from: number; to: number }[];
}

const key = new PluginKey<Composed | null>('mepComposedAddress');

/** How long after `compositionend` the composed text is surely in the document: ProseMirror reads it from the page within 20 ms. */
const COMPOSED_MS = 50;

/**
 * Text an input method puts in or right against an address (`´` then `é`)
 * leads the link there once the composition is over: the fidelity plugin,
 * which follows every other edit at once (`followAddresses`), leaves a running
 * one alone, since drawing its text anew under the link would break it off. A
 * part of the composition's step of the history.
 */
export function composedAddressPlugin(): Plugin<Composed | null> {
    const follow = (view: EditorView) => {
        const composed = view.isDestroyed || view.composing ? null : key.getState(view.state) ?? null;
        if (composed === null) {
            return;
        }
        const tr = view.state.tr;
        const { storedMarks } = view.state;
        if (followAddresses(currentInlineEngine(), tr, composed.ranges)) {
            view.dispatch(asRepair(tr.setStoredMarks(storedMarks)).setMeta('composition', composed.id).setMeta(key, true));
        }
    };
    return new Plugin<Composed | null>({
        key,
        state: {
            init: () => null,
            apply(tr, composed) {
                const id: unknown = tr.getMeta('composition');
                if (tr.getMeta(key) === true) {
                    return null;
                }
                const kept = composed?.ranges.map(r => ({ from: tr.mapping.map(r.from, -1), to: tr.mapping.map(r.to, 1) })) ?? [];
                if (tr.docChanged && id !== undefined && !isRepair(tr)) {
                    return { id, ranges: [...(composed?.id === id ? kept : []), ...changedRangesOf([tr])] };
                }
                return composed === null ? null : { ...composed, ranges: kept };
            },
        },
        props: {
            handleDOMEvents: {
                compositionend(view) {
                    setTimeout(() => follow(view), COMPOSED_MS);
                    return false;
                },
            },
        },
    });
}
