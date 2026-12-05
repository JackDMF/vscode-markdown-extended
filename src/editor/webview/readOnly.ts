/**
 * The page over a document VS Code cannot write (#190, `../readOnly.ts`): it
 * reads as the file always does — the caret, a selection, Ctrl/Cmd+C, links,
 * footnote jumps, hovers, Export — and nothing typed lands in it.
 *
 * Two guards. `readOnlyRefuses` is asked for every transaction the view
 * dispatches (`main.ts`): one that changes the document is not applied, the
 * host's documents aside (`PRESERVE_SOURCE_META`, which the re-sync carries
 * and which never comes through `dispatch` anyway). That holds whatever made
 * the change — a key binding, a toolbar left over, a node view, a DOM change
 * ProseMirror read (it draws the old text again itself, as for any change it
 * did not apply). `readOnlyPlugin`, first among the page's plugins, keeps the
 * browser from making a change at all where it can — typing, paste, drop,
 * cut (which would copy, then be refused: Ctrl/Cmd+C is the copy) — and keeps
 * Ctrl/Cmd+Z and Y from VS Code: there is nothing to undo, silently.
 *
 * Each refusal is said at the caret (`hint.ts`), the lock's own words; a held
 * key is said once.
 */
import { Plugin, Transaction } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { PRESERVE_SOURCE_META } from '../fidelity';
import type { PageLock } from '../readOnly';
import { showRefusal } from './hint';

/** Say why the page did not take an edit: the lock's refusal, at the caret or at `near`. */
export function refuseEdit(view: EditorView, lock: PageLock, near?: Element): void {
    showRefusal(view, lock.refusal, near === undefined ? { at: 'caret' } : { at: 'caret', near });
}

/**
 * Whether the page refuses `tr` under `lock`: it changes the document and is
 * not the host's. A transaction the page made for itself (`addToHistory:
 * false`) is refused without a word: nobody pressed anything.
 */
export function readOnlyRefuses(view: EditorView, lock: PageLock | null, tr: Transaction): boolean {
    if (lock === null || !tr.docChanged || tr.getMeta(PRESERVE_SOURCE_META) === true) {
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
            handleKeyDown(_view, event) {
                if (lock() === null || event.altKey || !(event.ctrlKey || event.metaKey)) {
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
