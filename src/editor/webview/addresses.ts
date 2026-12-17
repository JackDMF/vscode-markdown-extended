import { Node } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, Transaction } from 'prosemirror-state';
import { Mapping } from 'prosemirror-transform';
import type { EditorView } from 'prosemirror-view';
import { followAddresses, keepTypedOn, textTyped, typedAfter } from '../addresses';
import { addressesFollowed, asRepair, changedRangesOf, isRepair } from '../fidelity';
import { currentInlineEngine } from '../inlineEngine';

/** What an input method put in since the addresses were last looked at: its ranges, the document before it and the way from there, and the composition, a step of the history. */
interface Composed {
    id: unknown;
    ranges: readonly { from: number; to: number }[];
    before: Node;
    mapping: Mapping;
}

const key = new PluginKey<Composed | null>('mepAddresses');

/** How long after `compositionend` the composed text is surely in the document: ProseMirror reads it from the page within 20 ms. */
const COMPOSED_MS = 50;

/** The addresses the composition in `state` put text into or after, followed, in one step of it; `null` where there is none. Asked at its end, and of the page as it is written meanwhile (`settledPage`). */
export function composedFollowed(state: EditorState): Transaction | null {
    const composed = key.getState(state) ?? null;
    if (composed === null) {
        return null;
    }
    const tr = state.tr;
    const back = composed.mapping.invert();
    // No edit of its own: what was typed after an address, the composed text with it, as the document has it.
    const typed = typedAfter([tr], isRepair);
    if (!followAddresses(currentInlineEngine(), tr, { changed: composed.ranges, before: composed.before, back: pos => back.map(pos), typed })) {
        return null;
    }
    keepTypedOn(tr.doc, typed);
    return asRepair(tr.setStoredMarks(state.storedMarks)).setMeta('composition', composed.id).setMeta(key, true);
}

/**
 * Says what is typed (`textTyped`), before any plugin puts it in its own way
 * (`markSpace.ts`): first of the page's plugins, taking nothing itself.
 */
export function typedTextPlugin(): Plugin {
    return new Plugin({
        props: {
            handleTextInput(view, from, to, text) {
                textTyped(view.state.doc, from, to, text);
                return false;
            },
        },
    });
}

/**
 * Keeps a link whose text is its address leading there (`followAddresses`):
 * right after the edit, in its step of the history, as the check of the edit
 * reads it (`writtenEdit`). Before the emoji plugin, which asks the parser about
 * the document with the addresses followed, and the fidelity plugin.
 *
 * Text an input method puts in or against an address (`´` then `é`) is
 * followed once the composition is over: drawing its text anew under the link
 * would break it off.
 */
export function addressPlugin(): Plugin<Composed | null> {
    return new Plugin<Composed | null>({
        key,
        state: {
            init: () => null,
            apply(tr, composed) {
                const id: unknown = tr.getMeta('composition');
                if (tr.getMeta(key) === true) {
                    return null;
                }
                const ranges = composed?.ranges.map(r => ({ from: tr.mapping.map(r.from, -1), to: tr.mapping.map(r.to, 1) })) ?? [];
                if (tr.docChanged && id !== undefined && !isRepair(tr)) {
                    const same = composed !== null && composed.id === id ? composed : null;
                    return {
                        id, ranges: [...(same === null ? [] : ranges), ...changedRangesOf([tr])],
                        before: same?.before ?? tr.before, mapping: new Mapping([...(same?.mapping.maps ?? []), ...tr.mapping.maps]),
                    };
                }
                return composed === null ? null : { ...composed, ranges, mapping: new Mapping([...composed.mapping.maps, ...tr.mapping.maps]) };
            },
        },
        appendTransaction(transactions, _oldState, newState) {
            const tr = newState.tr;
            const { followed, typed } = addressesFollowed(tr, transactions);
            keepTypedOn(tr.doc, typed);
            return followed ? asRepair(tr) : null;
        },
        props: {
            handleDOMEvents: {
                compositionend(view: EditorView) {
                    setTimeout(() => {
                        const tr = view.isDestroyed || view.composing ? null : composedFollowed(view.state);
                        if (tr !== null) {
                            view.dispatch(tr);
                        }
                    }, COMPOSED_MS);
                    return false;
                },
            },
        },
    });
}
