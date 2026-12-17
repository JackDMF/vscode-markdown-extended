import { EditorState } from 'prosemirror-state';
import { composedFollowed } from './addresses';
import { settled } from './markSpace';

/** Each page state as it is written, asked many times over for one state. */
const settledPages = new WeakMap<EditorState, Pick<EditorState, 'doc' | 'selection'>>();

/**
 * The page as the file is written from it, whatever a running composition has
 * left undone (#231, #226): the address it typed into or after leading where its
 * text says (`composedFollowed`), and the spaces beside emphasised words it owes
 * (`settled` in `markSpace.ts`). The page itself gets both once the composition
 * is over; what is saved, posted and measured meanwhile has them already.
 */
export function settledPage(state: EditorState): Pick<EditorState, 'doc' | 'selection'> {
    let known = settledPages.get(state);
    if (known === undefined) {
        // Marks only: the owed spaces are where they were.
        const followed = composedFollowed(state);
        known = settled(followed === null ? state : state.apply(followed));
        settledPages.set(state, known);
    }
    return known;
}
