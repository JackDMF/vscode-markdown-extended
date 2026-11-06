import * as assert from 'assert';
import { Node } from 'prosemirror-model';
import { parseDocument } from '../../../src/editor/parse';
import { PAIRING_LIMIT, pairedBlock } from '../../../src/editor/sharedEnds';
import { hostEngine } from './helpers';

/**
 * `pairedBlock` (`sharedEnds.ts`): which block of the host's new parse a
 * block of the page's document became, read off the blocks around it — what
 * a held space's block is found by (`webview/completion.ts`, #43: S7, S9 from review #32
 * R3, new S10, S11). The block looked for is any paragraph reading "Lies 1.".
 */
suite('Editor: the block a block became, by the blocks around it', () => {
    const md = hostEngine();
    const doc = (text: string): Node => parseDocument(md, text, {}).doc;
    const lies = (child: Node) => child.textContent === 'Lies 1.';
    const paired = (before: string, index: number, after: string) => pairedBlock(doc(before), index, doc(after), lies);

    test('nothing changed: the block at its place', () => {
        assert.strictEqual(paired('Lies 1. \n\nMitte.\n\nLies 1.\n', 2, 'Lies 1. \n\nMitte.\n\nLies 1. \n'), 2);
        assert.strictEqual(paired('Lies 1.\n\nMitte.\n\nLies 1. \n', 0, 'Lies 1. \n\nMitte.\n\nLies 1. \n'), 0);
    });

    test('S7: a block inserted before, a twin right before it — the block, not the twin', () => {
        assert.strictEqual(paired('Lies 1. \n\nLies 1.\n', 1, 'Neu\n\nLies 1. \n\nLies 1. \n'), 2);
    });

    test('S9: a block deleted before and one inserted after — the block between its neighbours', () => {
        assert.strictEqual(paired('A\n\nB\n\nLies 1.\n\nC\n', 2, 'B\n\nLies 1. \n\nC\n\nD\n'), 1);
    });

    test('blocks inserted on both sides, others changed far from it', () => {
        assert.strictEqual(paired('A\n\nB\n\nLies 1.\n\nC\n\nE\n', 2, 'Neu\n\nA\n\nB\n\nLies 1. \n\nC\n\nD\n\nE anders\n'), 3);
    });

    test('S10: the block gone, a twin left where it stood — none', () => {
        assert.strictEqual(paired('Lies 1. \n\nLies 1.\n', 1, 'Lies 1. \n'), null);
    });

    test('S11: a twin inserted right beside it — none', () => {
        assert.strictEqual(paired('Lies 1.\n', 0, 'Lies 1. \n\nLies 1. \n'), null);
        assert.strictEqual(paired('A\n\nLies 1.\n', 1, 'A\n\nLies 1. \n\nLies 1. \n'), null);
    });

    test('no block it accepts: none', () => {
        assert.strictEqual(paired('A\n\nLies 1.\n\nC\n', 1, 'A\n\nLies 2.\n\nC\n'), null);
        assert.strictEqual(paired('A\n\nLies 1.\n', 1, 'A\n'), null);
    });

    test('an index outside the document: none', () => {
        assert.strictEqual(paired('Lies 1.\n', 1, 'Lies 1.\n'), null);
        assert.strictEqual(paired('Lies 1.\n', -1, 'Lies 1.\n'), null);
    });

    const many = (count: number) => Array.from({ length: count }, (_, k) => `Absatz ${k}.`).join('\n\n');
    const within = Math.floor(Math.sqrt(PAIRING_LIMIT)) - 2;
    const past = Math.ceil(Math.sqrt(PAIRING_LIMIT));

    test('far from it, a block inserted before many, within the limit: found by pairing', () => {
        const started = Date.now();
        assert.strictEqual(paired(`${many(within)}\n\nLies 1.\n`, within, `Neu\n\n${many(within)}\n\nLies 1. \n`), within + 1);
        assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
    });

    test('past the limit, the shared end reaching from it: the block before that end', () => {
        assert.strictEqual(paired(`${many(past)}\n\nLies 1.\n`, past, `Neu\n\n${many(past)}\n\nLies 1. \n`), past + 1);
        assert.strictEqual(paired(`${many(past)}\n\nLies 1.\n\nC\n`, past, `${many(past).replace('Absatz 0.\n\n', '')}\n\nNeu\n\nLies 1. \n\nC\n`), past);
    });

    test('past the limit, the shared start reaching up to it: the block after that start', () => {
        assert.strictEqual(paired(`Lies 1.\n\n${many(past)}\n`, 0, `Lies 1. \n\n${many(past)}\n\nNeu\n`), 0);
        assert.strictEqual(paired(`A\n\nLies 1.\n\n${many(past)}\n`, 1, `A\n\nLies 1. \n\n${many(past).replace('Absatz 7.\n\n', '')}\n\nNeu\n`), 1);
    });

    test('past the limit, a look-alike beside it or left where it stood, or neither end shared: none', () => {
        // S7 far from it: the look-alike right before it, written with its space.
        assert.strictEqual(paired(`${many(past)}\n\nLies 1.\n\nLies 1.\n`, past + 1, `Neu\n\n${many(past)}\n\nLies 1. \n\nLies 1. \n`), null);
        // S10 far from it: the typed block gone, its look-alike before it left.
        assert.strictEqual(paired(`${many(past)}\n\nLies 1.\n\nLies 1.\n`, past + 1, `Neu\n\n${many(past)}\n\nLies 1. \n`), null);
        // S11 far from it: a look-alike inserted right before it.
        assert.strictEqual(paired(`${many(past)}\n\nLies 1.\n`, past, `Neu\n\n${many(past)}\n\nLies 1. \n\nLies 1. \n`), null);
        // Changed above and below.
        assert.strictEqual(paired(`Alt\n\n${many(past)}\n\nLies 1.\n\nX\n`, past + 1, `Neu\n\n${many(past)}\n\nLies 1. \n\nY\n`), null);
    });
});
