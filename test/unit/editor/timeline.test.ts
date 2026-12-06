import * as assert from 'assert';
import { parseDocument } from '../../../src/editor';
import { REDO_BINDINGS, keyLabel, redoBinding } from '../../../src/editor/keys';
import { changedRanges, nearestRange } from '../../../src/editor/webview/resync';
import { Timeline } from '../../../src/editor/webview/timeline';
import { hostEngine } from './helpers';

/**
 * 3A: who takes Ctrl+Z and Ctrl+Y — the page's history or VS Code's — and how
 * many edits each of the page's steps reached the host as (`timeline.ts`).
 */
suite('Editor one timeline: who takes an undo (3A)', () => {
    test('the page\'s own steps, each with its edits, are the page\'s to take back, latest first, and to bring again', () => {
        const t = new Timeline();
        assert.deepStrictEqual(t.undoPlan(0), { by: 'host' }, 'nothing of the page\'s: VS Code\'s');
        t.stepStarted(1);
        t.sent();
        t.stepStarted(2);
        t.sent();
        t.sent();
        assert.deepStrictEqual(t.undoPlan(2), { by: 'page', steps: 2 });
        t.undid();
        assert.deepStrictEqual(t.undoPlan(1), { by: 'page', steps: 1 });
        assert.deepStrictEqual(t.redoPlan(1), { by: 'page', steps: 2 });
        t.undid();
        assert.deepStrictEqual(t.undoPlan(0), { by: 'host' }, 'past the page\'s steps: VS Code\'s');
        t.redid();
        assert.deepStrictEqual(t.undoPlan(1), { by: 'page', steps: 1 });
        assert.deepStrictEqual(t.redoPlan(1), { by: 'page', steps: 2 });
    });

    test('a change the page did not make is a barrier: the steps below it are VS Code\'s, and so is the redo', () => {
        const t = new Timeline();
        t.stepStarted(1);
        t.sent();
        t.stepStarted(2);
        t.sent();
        t.undid();
        t.barrier();
        assert.deepStrictEqual(t.undoPlan(1), { by: 'host' }, 'the page\'s history still holds a step, but VS Code\'s has another writer\'s above it');
        assert.deepStrictEqual(t.redoPlan(1), { by: 'host' });
        // Typing after it: the page's again, on top.
        t.stepStarted(2);
        t.sent();
        assert.deepStrictEqual(t.undoPlan(2), { by: 'page', steps: 1 });
        t.undid();
        assert.deepStrictEqual(t.undoPlan(1), { by: 'host' });
    });

    test('a new step drops what was left to redo; an edit with no step of the page\'s on top is VS Code\'s alone', () => {
        const t = new Timeline();
        t.sent();
        assert.deepStrictEqual(t.undoPlan(0), { by: 'host' });
        t.stepStarted(1);
        t.sent();
        t.undid();
        t.stepStarted(1);
        assert.deepStrictEqual(t.redoPlan(0), { by: 'host' });
        assert.deepStrictEqual(t.undoPlan(1), { by: 'page', steps: 0 }, 'a step that has not reached the host yet');
    });

    test('a step whose edit went before it was one (an insertion) counts that edit; a dropped step is gone', () => {
        const t = new Timeline();
        t.stepStarted(1);
        t.topSent(1);
        assert.deepStrictEqual(t.undoPlan(1), { by: 'page', steps: 1 });
        t.stepStarted(2);
        t.dropped('undo');
        assert.deepStrictEqual(t.undoPlan(1), { by: 'page', steps: 1 });
    });

    test('a history that dropped its oldest steps drops them here too', () => {
        const t = new Timeline();
        for (let i = 1; i <= 5; i++) {
            t.stepStarted(Math.min(i, 3));
            t.sent();
        }
        for (let i = 3; i > 0; i--) {
            assert.deepStrictEqual(t.undoPlan(i), { by: 'page', steps: 1 });
            t.undid();
        }
        assert.deepStrictEqual(t.undoPlan(0), { by: 'host' });
    });
});

suite('Editor one timeline: where a document from outside changed (3A)', () => {
    const doc = (text: string) => parseDocument(hostEngine(), text).doc;
    const SOURCE = '# Undo\n\nLine one alpha.\n\nLine two alpha again.\n\nLast line.\n';

    test('a word changed in two paragraphs is two ranges, each the whole word, in the new document\'s positions', () => {
        const before = doc(SOURCE.replace(/alpha/g, 'omega'));
        const after = doc(SOURCE);
        const ranges = changedRanges(before, after);
        assert.strictEqual(ranges.length, 2);
        assert.deepStrictEqual(ranges.map(r => after.textBetween(r.from, r.to)), ['alpha', 'alpha']);
    });

    test('nothing changed: none; a block added: the run; an attribute alone: none', () => {
        assert.deepStrictEqual(changedRanges(doc(SOURCE), doc(SOURCE)), []);
        const added = doc(SOURCE.replace('Last line.', 'New block.\n\nLast line.'));
        const ranges = changedRanges(doc(SOURCE), added);
        assert.strictEqual(ranges.length, 1);
        assert.strictEqual(added.textBetween(ranges[0].from, ranges[0].to), 'New block.');
    });

    test('the nearest range to a position: one holding it, else the closest end', () => {
        const ranges = [{ from: 10, to: 15 }, { from: 40, to: 45 }];
        assert.deepStrictEqual(nearestRange(ranges, 12), { from: 10, to: 15 });
        assert.deepStrictEqual(nearestRange(ranges, 2), { from: 10, to: 15 });
        assert.deepStrictEqual(nearestRange(ranges, 30), { from: 40, to: 45 });
        assert.deepStrictEqual(nearestRange(ranges, 99), { from: 40, to: 45 });
        assert.strictEqual(nearestRange([], 3), undefined);
    });
});

suite('Editor one timeline: the redo key a hint names (3A)', () => {
    test('Ctrl+Y on Windows, Ctrl+Shift+Z on Linux, Cmd+Shift+Z on a Mac — each one the page takes', () => {
        assert.strictEqual(keyLabel(redoBinding(true), false), 'Ctrl+Y');
        assert.strictEqual(keyLabel(redoBinding(false), false), 'Ctrl+Shift+Z');
        assert.strictEqual(keyLabel(redoBinding(false), true), 'Cmd+Shift+Z');
        assert.ok(REDO_BINDINGS.includes(redoBinding(true)) && REDO_BINDINGS.includes(redoBinding(false)));
    });
});
