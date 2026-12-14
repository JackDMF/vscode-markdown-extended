import * as assert from 'assert';
import { Edit, diffSequences } from '../../../src/editor/sequenceDiff';

const same = (x: string, y: string) => x === y;

/** The runs as short strings: `=2` two stay, `-1` one goes, `+3` three come. */
function shape(edits: Edit[] | null): string {
    return edits === null ? 'null' : edits.map(e => `${e.kind === 'same' ? '=' : e.kind === 'removed' ? '-' : '+'}${e.length}`).join(' ');
}

/** `b` rebuilt from `a` and the edit, and every `same` item checked equal on both sides. */
function apply<T>(a: readonly T[], b: readonly T[], edits: Edit[]): T[] {
    const out: T[] = [];
    let atA = 0;
    let atB = 0;
    for (const e of edits) {
        assert.strictEqual(e.a, atA, 'runs follow each other in a');
        assert.strictEqual(e.b, atB, 'runs follow each other in b');
        if (e.kind === 'same') {
            for (let i = 0; i < e.length; i++) {
                assert.strictEqual(a[e.a + i], b[e.b + i]);
                out.push(a[e.a + i]);
            }
            atA += e.length;
            atB += e.length;
        } else if (e.kind === 'removed') {
            atA += e.length;
        } else {
            out.push(...b.slice(e.b, e.b + e.length));
            atB += e.length;
        }
    }
    assert.strictEqual(atA, a.length);
    assert.strictEqual(atB, b.length);
    return out;
}

/** The length of the longest common subsequence, by the textbook table. */
function lcs<T>(a: readonly T[], b: readonly T[]): number {
    const row = new Array<number>(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
        let diagonal = 0;
        for (let j = 1; j <= b.length; j++) {
            const up = row[j];
            row[j] = a[i - 1] === b[j - 1] ? diagonal + 1 : Math.max(row[j], row[j - 1]);
            diagonal = up;
        }
    }
    return row[b.length];
}

/** A seeded generator, so a failing pair can be told again. */
function random(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 2 ** 32;
    };
}

/**
 * The shortest edit between two sequences (roadmap 3, 1B, `sequenceDiff.ts`):
 * Myers' algorithm, generic over items and their equality, with a cap on the
 * work for a pathological pair.
 */
suite('Editor changes: the shortest edit between two sequences (1B)', () => {
    test('empty sides: nothing, all added, all removed', () => {
        assert.deepStrictEqual(diffSequences([], [], same), []);
        assert.deepStrictEqual(diffSequences([], ['a', 'b'], same), [{ kind: 'added', a: 0, b: 0, length: 2 }]);
        assert.deepStrictEqual(diffSequences(['a', 'b'], [], same), [{ kind: 'removed', a: 0, b: 0, length: 2 }]);
    });

    test('equal sequences are one run that stays', () => {
        assert.deepStrictEqual(diffSequences(['a', 'b', 'c'], ['a', 'b', 'c'], same), [{ kind: 'same', a: 0, b: 0, length: 3 }]);
    });

    test('a common start and end stay around what changed between them', () => {
        assert.strictEqual(shape(diffSequences(['a', 'b', 'x', 'c'], ['a', 'b', 'y', 'z', 'c'], same)), '=2 -1 +2 =1');
        assert.strictEqual(shape(diffSequences(['a', 'b'], ['a', 'b', 'c'], same)), '=2 +1');
        assert.strictEqual(shape(diffSequences(['x', 'a', 'b'], ['a', 'b'], same)), '-1 =2');
    });

    test('interleaved changes: each region removed first, then added, the runs between kept', () => {
        const a = ['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'the', 'dog'];
        const b = ['the', 'slow', 'brown', 'fox', 'walks', 'over', 'the', 'lazy', 'dog'];
        const edits = diffSequences(a, b, same);
        assert.strictEqual(shape(edits), '=1 -1 +1 =2 -1 +1 =2 +1 =1');
        assert.deepStrictEqual(apply(a, b, edits as Edit[]), b);
    });

    test('the caller\'s equality decides what is the same', () => {
        const edits = diffSequences(['A', 'b'], ['a', 'B'], (x, y) => x.toLowerCase() === y.toLowerCase());
        assert.strictEqual(shape(edits), '=2');
    });

    test('past the cap the answer is null; within it, the edit', () => {
        const a = Array.from({ length: 50 }, (_, i) => `a${i}`);
        const b = Array.from({ length: 50 }, (_, i) => `b${i}`);
        assert.strictEqual(diffSequences(a, b, same, 1000), null, '(N+M)·D passes 1000 long before D = 100');
        assert.strictEqual(shape(diffSequences(a, b, same, 100 * 100)), '-50 +50');
        // The common start and end are no work: a long equal text with one change is within a small cap.
        const long = Array.from({ length: 5000 }, (_, i) => `w${i}`);
        const changed = [...long.slice(0, 2500), 'new', ...long.slice(2500)];
        assert.strictEqual(shape(diffSequences(long, changed, same, 10)), '=2500 +1 =2500');
    });

    test('minimal: 200 random pairs, removed + added = N + M − 2·LCS, and the edit rebuilds b', () => {
        const next = random(1209);
        for (let round = 0; round < 200; round++) {
            const alphabet = 2 + Math.floor(next() * 4);
            const a = Array.from({ length: Math.floor(next() * 30) }, () => String(Math.floor(next() * alphabet)));
            const b = Array.from({ length: Math.floor(next() * 30) }, () => String(Math.floor(next() * alphabet)));
            const edits = diffSequences(a, b, same) as Edit[];
            const changed = edits.filter(e => e.kind !== 'same').reduce((n, e) => n + e.length, 0);
            assert.strictEqual(changed, a.length + b.length - 2 * lcs(a, b), `round ${round}: ${a.join('')} → ${b.join('')}`);
            assert.deepStrictEqual(apply(a, b, edits), b, `round ${round}`);
            // Never two runs of one kind in a row: a region is one removed run, then one added run.
            for (let i = 1; i < edits.length; i++) {
                assert.ok(!(edits[i].kind === edits[i - 1].kind), `round ${round}: two ${edits[i].kind} runs in a row`);
                assert.ok(!(edits[i].kind === 'removed' && edits[i - 1].kind === 'added'), `round ${round}: added before removed`);
            }
        }
    });
});
