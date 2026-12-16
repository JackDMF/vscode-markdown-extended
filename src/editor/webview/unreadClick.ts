import type { EditorView } from 'prosemirror-view';

/**
 * A click ProseMirror has not read yet, read now — before the page draws
 * something nobody asked for with a key or a press: from a timer, a frame, or
 * a message of the host.
 *
 * A click moves the DOM caret at once; ProseMirror hears of it in a
 * `selectionchange`, a task of its own. Whatever is dispatched between the two
 * and draws the text anew — a decoration is enough — ends with ProseMirror
 * writing the selection of its state into the DOM: the caret from before the
 * click, and the click is gone (#236). So the page says itself that the
 * selection changed, and ProseMirror reads it by its own rules: a widget's or
 * a node view's selection it ignores stays ignored, one without the focus is
 * not read, an unchanged one does nothing.
 *
 * It may dispatch: never inside a view's update, and a transaction is made
 * after it, from the state as it is then.
 */
export function readUnreadClick(view: EditorView): void {
    view.dom.ownerDocument.dispatchEvent(new Event('selectionchange'));
}
