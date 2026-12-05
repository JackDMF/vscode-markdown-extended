/**
 * The page over a document VS Code cannot write (#190, `../readOnly.ts`): it
 * reads as the file always does — the caret, a selection, Ctrl/Cmd+C, links,
 * footnote jumps, hovers, Export — and nothing typed lands in it.
 *
 * Two guards. `readOnlyRefuses` is asked for every transaction the view
 * dispatches (`main.ts`): one that changes the document is not applied —
 * whatever made it, whatever meta it carries: a key binding, a toolbar left
 * over, a node view, a palette command (Sort Footnotes, whose transaction
 * carries `PRESERVE_SOURCE_META` as the page's own writes of source do), a DOM
 * change ProseMirror read (it draws the old text again itself, as for any
 * change it did not apply). The host's documents never come through
 * `dispatch`: the re-sync applies its transaction with `updateState`. `readOnlyPlugin`, first among the page's plugins, keeps the
 * browser from making a change at all where it can — typing, paste, drop,
 * cut (which would copy, then be refused: Ctrl/Cmd+C is the copy), Backspace
 * and Delete before a selected block's own handler — and keeps Ctrl/Cmd+Z and
 * Y from VS Code: there is nothing to undo, silently.
 *
 * Each refusal is said at the caret (`hint.ts`), the lock's own words; a held
 * key is said once.
 */
import { Plugin, Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import type { PageLock } from '../readOnly';
import { showRefusal } from './hint';

/** Say why the page did not take an edit: the lock's refusal, at the caret or at `near`. */
export function refuseEdit(view: EditorView, lock: PageLock, near?: Element): void {
    showRefusal(view, lock.refusal, near === undefined ? { at: 'caret' } : { at: 'caret', near });
}

/**
 * Whether the page refuses `tr` under `lock`: it changes the document. A transaction the page made for itself (`addToHistory:
 * false`) is refused without a word: nobody pressed anything.
 */
export function readOnlyRefuses(view: EditorView, lock: PageLock | null, tr: Transaction): boolean {
    if (lock === null || !tr.docChanged) {
        return false;
    }
    if (tr.getMeta('addToHistory') !== false) {
        refuseEdit(view, lock);
    }
    return true;
}

/** The keys and DOM events the page takes first while `lock()` holds one: see the module comment. */
export function readOnlyPlugin(lock: () => PageLock | null): Plugin {
    const refused = (view: EditorView, event: Event): boolean => {
        const held = lock();
        if (held === null) {
            return false;
        }
        event.preventDefault();
        refuseEdit(view, held);
        return true;
    };
    return new Plugin({
        props: {
            handleKeyDown(view, event) {
                const held = lock();
                if (held === null) {
                    return false;
                }
                // Before a selected block's own handler (`sourceBlock.ts`), which would name a verb the page does not offer.
                if (!event.isComposing && (event.key === 'Backspace' || event.key === 'Delete')) {
                    refuseEdit(view, held);
                    return true;
                }
                if (event.altKey || !(event.ctrlKey || event.metaKey)) {
                    return false;
                }
                // Nothing to undo or redo: taken, so it reaches neither ProseMirror's history nor VS Code's.
                const key = event.key.toLowerCase();
                return key === 'z' || key === 'y';
            },
            handleDOMEvents: {
                // Typing, Enter, deletion, dictation: what the browser lets the page cancel. Composition cannot be
                // cancelled; its change is read and refused by `readOnlyRefuses`, and ProseMirror draws the text again.
                beforeinput: (view, event) => (event.cancelable ? refused(view, event) : false),
                cut: refused,
                paste: refused,
                drop: refused,
            },
        },
    });
}
