import { Mark, Node } from 'prosemirror-model';

/**
 * Whether a node inside a top-level block is the same: type, marks, text and
 * children, at every depth — attributes aside, except a leaf's. A nested
 * paragraph's or list's attributes (`lineWidth`, `tight`, `src`) are facts
 * about its source that the page does not keep up to date as a person types,
 * and only the host's parse sets them again; a leaf's (an image's address, a
 * wiki embed's source, a footnote reference's label) are what it holds.
 */
function sameInside(a: Node, b: Node): boolean {
    if (a.type !== b.type || !Mark.sameSet(a.marks, b.marks)) {
        return false;
    }
    if (a.isText) {
        return a.text === b.text;
    }
    if (a.isLeaf) {
        return a.sameMarkup(b);
    }
    return sameChildren(a, b);
}

function sameChildren(a: Node, b: Node): boolean {
    if (a.childCount !== b.childCount) {
        return false;
    }
    for (let i = 0; i < a.childCount; i++) {
        if (!sameInside(a.child(i), b.child(i))) {
            return false;
        }
    }
    return true;
}

/**
 * Whether top-level block `a` is `b` as the page's re-sync reads it: the same
 * type, marks, text and structure, attributes aside at every depth (a leaf's
 * inside it excepted, `sameInside`). A source block — a top-level leaf — is
 * the same only with the same `src` where both have one: its source is what
 * it holds, and two raw blocks the parse divided otherwise (a comment the next
 * one closes) hold other text.
 */
export function sameContent(a: Node, b: Node): boolean {
    if (a.type !== b.type || !Mark.sameSet(a.marks, b.marks)) {
        return false;
    }
    if (a.isLeaf) {
        const x: unknown = a.attrs.src;
        const y: unknown = b.attrs.src;
        return !(typeof x === 'string' && typeof y === 'string' && x !== y);
    }
    return sameChildren(a, b);
}

/**
 * How many top-level children `old` and `next` share at the start (`head`)
 * and at the end (`tail`), the same as `sameContent` reads them: what the
 * page's re-sync from `old` to `next` keeps in place, every node in them given
 * `next`'s attributes (`webview/resync.ts`) — the run between is replaced. `head + tail` never exceeds either document's count.
 * Without `vscode` or the page, so the host can tell in advance what a re-sync
 * will replace (`host/insertCheck.ts`).
 */
export function sharedEnds(old: Node, next: Node): { head: number; tail: number } {
    const oldCount = old.childCount;
    const newCount = next.childCount;
    let head = 0;
    while (head < oldCount && head < newCount && sameContent(old.child(head), next.child(head))) {
        head++;
    }
    let tail = 0;
    while (tail < oldCount - head && tail < newCount - head
        && sameContent(old.child(oldCount - 1 - tail), next.child(newCount - 1 - tail))) {
        tail++;
    }
    return { head, tail };
}

/**
 * Whether the page's re-sync from `page` — its document with another
 * extension's blocks inserted as the source block at `index` — to `parsed`,
 * the host's parse of its text, replaces that source block and nothing else:
 * then undo takes out exactly the parsed blocks, as `insertBlock` promises
 * (ARCHITECTURE.md, "Undo after the parse"). Also when the source block stays
 * in place, read as one of its kind (a raw block of HTML), and all else is
 * kept. Not when the parse read the blocks into a construct left open before
 * them (a code fence, an HTML comment), read what follows into one they leave
 * open, or anything else outside them changed: the re-sync would replace a
 * wider run, and the insertion's history step would no longer reach it.
 */
export function insertionStandsAlone(page: Node, index: number, parsed: Node): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= page.childCount) {
        return false;
    }
    const { head, tail } = sharedEnds(page, parsed);
    // The page's children [head, end) are replaced by `added` of the parse's.
    const end = page.childCount - tail;
    const added = parsed.childCount - head - tail;
    if (head === end) {
        return added === 0;
    }
    return head === index && end === index + 1 && added > 0;
}

/** How many pairs of children `pairedBlock` compares at most: past it, it reads only the shared start or end (`pairedBlock`). */
export const PAIRING_LIMIT = 1_000_000;

/**
 * The top-level child of `next` that `old`'s child `index` became, read off
 * the children around it rather than its place: `old` and `next` paired child
 * for child, in order, as many as can be — every other child with one the same
 * as `sameContent` reads it, child `index` with one `pairs` accepts — and the
 * child named is the one every such pairing gives `index`. `null` where they
 * leave it open: two pairings give it two children, or one gives it none (a
 * child alike standing where it stood, it gone). What both share at the start
 * before `index` and at the end after it is paired as it stands
 * (`sharedEnds`); the rest by the longest common subsequence, from both ends
 * up to `index`. Where the rest is more than `PAIRING_LIMIT` lets compare (a
 * change far from `index` in a long file), the shortcut instead: the child
 * the shared end puts right before it — or the shared start right after it —
 * when that is the only one in the rest `pairs` accepts and like none of
 * `old`'s there; else none. Without `vscode` or the page
 * (`webview/completion.ts`, a held space's block).
 */
export function pairedBlock(old: Node, index: number, next: Node, pairs: (child: Node, index: number) => boolean): number | null {
    const oldCount = old.childCount;
    const newCount = next.childCount;
    if (!Number.isInteger(index) || index < 0 || index >= oldCount) {
        return null;
    }
    let head = 0;
    while (head < index && head < newCount && sameContent(old.child(head), next.child(head))) {
        head++;
    }
    let tail = 0;
    while (tail < oldCount - 1 - index && tail < newCount - head
        && sameContent(old.child(oldCount - 1 - tail), next.child(newCount - 1 - tail))) {
        tail++;
    }
    // Between: `old`'s children [head, oldCount - tail), `index` among them, and `next`'s [head, newCount - tail).
    const rows = oldCount - tail - head;
    const cols = newCount - tail - head;
    if (rows * cols > PAIRING_LIMIT) {
        return pairedBeside(old, index, next, pairs, head, tail);
    }
    const at = index - head;
    const same = (i: number, j: number) => sameContent(old.child(head + i), next.child(head + j));
    // before[j]: the most pairs of `old`'s children before `at` with `next`'s first j.
    let before = new Int32Array(cols + 1);
    for (let i = 0; i < at; i++) {
        const row = new Int32Array(cols + 1);
        for (let j = 1; j <= cols; j++) {
            row[j] = same(i, j - 1) ? before[j - 1] + 1 : Math.max(before[j], row[j - 1]);
        }
        before = row;
    }
    // after[j]: the most pairs of `old`'s children after `at` with `next`'s from j on.
    let after = new Int32Array(cols + 1);
    for (let i = rows - 1; i > at; i--) {
        const row = new Int32Array(cols + 1);
        for (let j = cols - 1; j >= 0; j--) {
            row[j] = same(i, j) ? after[j + 1] + 1 : Math.max(after[j], row[j + 1]);
        }
        after = row;
    }
    let unpaired = 0;
    for (let j = 0; j <= cols; j++) {
        unpaired = Math.max(unpaired, before[j] + after[j]);
    }
    let most = unpaired;
    let found: number[] = [];
    for (let j = 0; j < cols; j++) {
        if (!pairs(next.child(head + j), head + j)) {
            continue;
        }
        const count = before[j] + 1 + after[j + 1];
        if (count > most) {
            most = count;
            found = [j];
        } else if (count === most) {
            found.push(j);
        }
    }
    return found.length === 1 && most > unpaired ? head + found[0] : null;
}

/**
 * `pairedBlock` past `PAIRING_LIMIT`: the child of `next` the shared end
 * (`tail`, reaching from `index` to `old`'s end) or the shared start (`head`,
 * reaching up to `index`) puts where `index` stands — taken only when it is
 * the one child in the run between that `pairs` accepts and none of `old`'s
 * other children there reads the same, so neither a look-alike beside it nor
 * one left where it stood is taken for it; else `null`. Linear, no pairing.
 */
function pairedBeside(old: Node, index: number, next: Node, pairs: (child: Node, index: number) => boolean, head: number, tail: number): number | null {
    const oldCount = old.childCount;
    const newCount = next.childCount;
    const at = tail === oldCount - 1 - index ? newCount - 1 - tail : head === index ? head : -1;
    if (at < head || at >= newCount - tail || !pairs(next.child(at), at)) {
        return null;
    }
    for (let j = head; j < newCount - tail; j++) {
        if (j !== at && pairs(next.child(j), j)) {
            return null;
        }
    }
    for (let i = head; i < oldCount - tail; i++) {
        if (i !== index && sameContent(old.child(i), next.child(at))) {
            return null;
        }
    }
    return at;
}
