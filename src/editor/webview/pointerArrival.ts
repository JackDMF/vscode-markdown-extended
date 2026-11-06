/**
 * Whether the pointer came to an element by moving (Daniel, 2026-11-06): a
 * menu follows the pointer only then. A menu, or a submenu the keys open, can
 * appear under a pointer at rest; the browser then hovers the entry under it
 * all the same (a synthetic move after the layout, or after a scroll, at the
 * pointer's last place), and that entry would take the focus from the keys'
 * entry (`followPointer`) and close the submenu they opened. Such an arrival
 * comes where the pointer already was; a real one comes before its move is
 * seen, from elsewhere.
 *
 * An arrival let go is not lost: the pointer's first real move on that element
 * — a pixel within it, no `mouseenter` of its own — is its arrival then.
 *
 * A menu the keys opened is at rest (`REST_CLASS`) until the pointer really
 * moves: it draws no entry under the resting pointer as `:hover`, which looks
 * like the focus (`editor.css`), so the one entry drawn selected is the one
 * Enter runs.
 */

/** On a menu the keys opened, until the pointer's first real move: no `:hover` drawn as the selection. */
export const REST_CLASS = 'mep-pointer-rest';

/** Where the pointer was at its last move or press, in the window; `null` before the page has seen one. */
let lastAt: { x: number; y: number } | null = null;
let watched = false;
/** The menus at rest, freed at the pointer's next real move. */
const resting = new Set<HTMLElement>();

/**
 * Whether `e` came with the pointer moving: from another place than its last.
 * Before the page has seen the pointer anywhere, it is a move — but not onto a
 * menu the keys opened (`REST_CLASS`), which is where a pointer at rest is met.
 */
export function arrivedMoving(e: MouseEvent, el: Element): boolean {
    watchPointer();
    if (lastAt === null) {
        return el.closest(`.${REST_CLASS}`) === null;
    }
    return lastAt.x !== e.clientX || lastAt.y !== e.clientY;
}

/**
 * `handler` when the pointer comes onto `el` by moving: at its `mouseenter`,
 * or, where that came with the pointer at rest, at its first real move on `el`.
 */
export function onPointerArrival(el: HTMLElement, handler: () => void): void {
    watchPointer();
    let heldAt: { x: number; y: number } | null = null;
    el.addEventListener('mouseenter', e => {
        const m = e as MouseEvent;
        if (arrivedMoving(m, el)) {
            heldAt = null;
            handler();
        } else {
            heldAt = { x: m.clientX, y: m.clientY };
        }
    });
    el.addEventListener('mousemove', e => {
        const m = e as MouseEvent;
        if (heldAt !== null && (heldAt.x !== m.clientX || heldAt.y !== m.clientY)) {
            heldAt = null;
            handler();
        }
    });
    el.addEventListener('mouseleave', () => {
        heldAt = null;
    });
}

/**
 * `panel`, a menu the keys opened, at rest until the pointer really moves or
 * presses (`REST_CLASS`); `atRest` false for one the pointer opened, which a
 * menu shown again keeps from no earlier opening.
 */
export function restPointer(panel: HTMLElement, atRest = true): void {
    watchPointer();
    panel.classList.toggle(REST_CLASS, atRest);
    if (atRest) {
        resting.add(panel);
    } else {
        resting.delete(panel);
    }
}

/** The pointer's place kept from its moves and presses, once per page, ahead of any other listener. */
function watchPointer(): void {
    if (watched || typeof window === 'undefined') {
        return;
    }
    watched = true;
    const note = (e: Event) => {
        const m = e as MouseEvent;
        const moved = lastAt !== null && (lastAt.x !== m.clientX || lastAt.y !== m.clientY);
        lastAt = { x: m.clientX, y: m.clientY };
        if (moved || e.type === 'mousedown') {
            resting.forEach(panel => panel.classList.remove(REST_CLASS));
            resting.clear();
        }
    };
    window.addEventListener('mousemove', note, true);
    window.addEventListener('mousedown', note, true);
}
