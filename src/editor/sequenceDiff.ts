/**
 * The shortest edit between two sequences (Myers, "An O(ND) Difference
 * Algorithm and Its Variations", 1986): which items of `a` stay, which go and
 * which of `b` come — for the changes the Visual Editor shows against an
 * earlier version (roadmap 3, 1B, `changes.ts`), where the items are a
 * node's children or a paragraph's words.
 *
 * Generic over the items and their equality, so the caller says what counts
 * as the same (a block's visible signature, a word's text). Our own, not a
 * library: about eighty lines, and nothing new in the page's bundle
 * (`roadmap-3-diff-plan.md` §3.3).
 *
 * A cap bounds the work: Myers takes O((N+M)·D) steps for D differences, so a
 * pathological pair (two long, wholly different paragraphs) is answered with
 * `null` once `(N+M)·D` would pass `cap`, and the caller treats it as
 * rewritten as a whole.
 *
 * No DOM, no `vscode`: the page and the tests use it alike.
 */

/** One run of the edit: `length` items that stay (`same`), go from `a` at `a` (`removed`), or come from `b` at `b` (`added`). */
export interface Edit {
    kind: 'same' | 'removed' | 'added';
    /** Where the run starts in `a` — for an `added` run, the place in `a` it comes before. */
    a: number;
    /** Where the run starts in `b` — for a `removed` run, the place in `b` it went before. */
    b: number;
    length: number;
}

/**
 * The edit from `a` to `b` with the fewest removed and added items, as runs
 * in order; between two `same` runs at most one `removed` run, then at most
 * one `added` run. `null` when the work would pass `cap` (no cap by default).
 */
export function diffSequences<T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean, cap = Infinity): Edit[] | null {
    // The common start and end cost nothing and are most of a lightly changed text.
    let start = 0;
    while (start < a.length && start < b.length && eq(a[start], b[start])) {
        start++;
    }
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && eq(a[endA - 1], b[endB - 1])) {
        endA--;
        endB--;
    }
    const steps = middleSteps(a, b, start, endA, start, endB, eq, cap);
    if (steps === null) {
        return null;
    }
    const edits: Edit[] = [];
    pushRun(edits, 'same', 0, 0, start);
    let i = 0;
    while (i < steps.length) {
        if (steps[i] === SAME) {
            const from = i;
            while (i < steps.length && steps[i] === SAME) {
                i++;
            }
            pushRun(edits, 'same', start + countOf(steps, 0, from, true), start + countOf(steps, 0, from, false), i - from);
            continue;
        }
        // A region between two runs that stay: its removed items are one run of `a`, its added ones one run of `b`.
        const from = i;
        while (i < steps.length && steps[i] !== SAME) {
            i++;
        }
        const atA = start + countOf(steps, 0, from, true);
        const atB = start + countOf(steps, 0, from, false);
        const removed = countKind(steps, from, i, REMOVED);
        const added = countKind(steps, from, i, ADDED);
        pushRun(edits, 'removed', atA, atB, removed);
        pushRun(edits, 'added', atA + removed, atB, added);
    }
    pushRun(edits, 'same', endA, endB, a.length - endA);
    return edits;
}

const SAME = 0;
const REMOVED = 1;
const ADDED = 2;

function pushRun(edits: Edit[], kind: Edit['kind'], a: number, b: number, length: number): void {
    if (length > 0) {
        edits.push({ kind, a, b, length });
    }
}

/** How many items of `a` (`inA`) or of `b` the steps `from`…`to` pass. */
function countOf(steps: readonly number[], from: number, to: number, inA: boolean): number {
    let n = 0;
    for (let i = from; i < to; i++) {
        if (steps[i] === SAME || steps[i] === (inA ? REMOVED : ADDED)) {
            n++;
        }
    }
    return n;
}

function countKind(steps: readonly number[], from: number, to: number, kind: number): number {
    let n = 0;
    for (let i = from; i < to; i++) {
        if (steps[i] === kind) {
            n++;
        }
    }
    return n;
}

/**
 * Myers' greedy forward search over `a[a0…a1)` and `b[b0…b1)`, one step per
 * item (`SAME`, `REMOVED`, `ADDED`), in order. Each round's furthest reaches
 * are kept (only diagonals −d…d: O(D²) numbers) to walk the path back.
 */
function middleSteps<T>(a: readonly T[], b: readonly T[], a0: number, a1: number, b0: number, b1: number, eq: (x: T, y: T) => boolean, cap: number): number[] | null {
    const n = a1 - a0;
    const m = b1 - b0;
    if (n === 0 || m === 0) {
        return [...new Array<number>(n).fill(REMOVED), ...new Array<number>(m).fill(ADDED)];
    }
    const max = n + m;
    // v[k + max]: the furthest x reached on diagonal k (y = x − k).
    const v = new Int32Array(2 * max + 2);
    const rounds: Int32Array[] = [];
    for (let d = 0; d <= max; d++) {
        if (max * d > cap) {
            return null;
        }
        for (let k = -d; k <= d; k += 2) {
            let x = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
            let y = x - k;
            while (x < n && y < m && eq(a[a0 + x], b[b0 + y])) {
                x++;
                y++;
            }
            v[max + k] = x;
            if (x >= n && y >= m) {
                rounds.push(v.slice(max - d, max + d + 1));
                return backtrack(rounds, n, m);
            }
        }
        rounds.push(v.slice(max - d, max + d + 1));
    }
    return backtrack(rounds, n, m);
}

/** The path back from (n, m) through each round's reaches (`rounds[d][k + d]`), as steps from the start. */
function backtrack(rounds: readonly Int32Array[], n: number, m: number): number[] {
    const steps: number[] = [];
    let x = n;
    let y = m;
    for (let d = rounds.length - 1; d > 0; d--) {
        const before = rounds[d - 1];
        const at = (k: number) => before[k + d - 1];
        const k = x - y;
        const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
        const prevK = down ? k + 1 : k - 1;
        const prevX = at(prevK);
        const prevY = prevX - prevK;
        // The snake after the move: items that stay.
        const afterX = down ? prevX : prevX + 1;
        while (x > afterX) {
            steps.push(SAME);
            x--;
            y--;
        }
        steps.push(down ? ADDED : REMOVED);
        x = prevX;
        y = prevY;
    }
    while (x > 0) {
        steps.push(SAME);
        x--;
        y--;
    }
    return steps.reverse();
}
