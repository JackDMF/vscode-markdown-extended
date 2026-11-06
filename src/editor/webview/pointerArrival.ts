/**
 * Whether the pointer came to an element by moving (Daniel, 2026-11-06): a
 * menu follows the pointer only then. A menu, or a submenu the keys open, can
 * appear under a pointer at rest; the browser then hovers the entry under it
 * all the same (a synthetic move after the layout, at the last position), and
 * that entry would take the focus from the keys' entry (`followPointer`) and
 * close the submenu they opened. Such an arrival comes where the pointer
 * already was; a real one comes before its move is seen, from elsewhere.
 */

/** Where the pointer was at its last move or press, in the window; `null` before the page has seen one. */
let pointerLastAt: { x: number; y: number } | null = null;
let pointerWatched = false;

/**
 * `handler` when the pointer comes onto `el` by moving — a menu follows the
 * pointer only then (Daniel, 2026-11-06). A menu, or a submenu the keys open,
 * can appear under a pointer at rest; the browser then hovers the entry under
 * it all the same (a synthetic move after the layout, at the last position),
 * and that entry would take the focus from the keys' entry (`followPointer`)
 * and close the submenu they opened. Such an arrival comes where the pointer
 * already was; a real one comes before its move is seen, from elsewhere.
 */
export function onPointerArrival(el: HTMLElement, handler: () => void): void {
    watchPointer();
    el.addEventListener('mouseenter', e => {
        if (pointerMovedTo(e as MouseEvent)) {
            handler();
        }
    });
}

/** Whether `e` (a `mouseenter`) came with the pointer moving: from another place than its last, or the first the page sees. */
function pointerMovedTo(e: MouseEvent): boolean {
    return pointerLastAt === null || pointerLastAt.x !== e.clientX || pointerLastAt.y !== e.clientY;
}

/** The pointer's place kept from its moves and presses, once per page, ahead of any other listener. */
function watchPointer(): void {
    if (pointerWatched || typeof window === 'undefined') {
        return;
    }
    pointerWatched = true;
    const note = (e: Event) => {
        pointerLastAt = { x: (e as MouseEvent).clientX, y: (e as MouseEvent).clientY };
    };
    window.addEventListener('mousemove', note, true);
    window.addEventListener('mousedown', note, true);
}
