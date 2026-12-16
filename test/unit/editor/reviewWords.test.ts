import * as assert from 'assert';
import { ReadOnly, lockActionsKey, lockKey, lockOf, readOnlyLock } from '../../../src/editor/readOnly';
import { REVIEW_REFUSAL, REVIEW_UNREADABLE, ReviewSummary, reviewKeys, reviewLock, reviewSourceOpen } from '../../../src/editor/review';

const summary = (over: Partial<ReviewSummary> = {}): ReviewSummary => ({ index: 1, count: 7, invisibleOnly: false, identical: false, label: 'Notes.md (HEAD)', ...over });

/** The words of the review mode (1B cut 2, plan §5.6) and the lock it composes with read-only (Q1). */
suite('Editor review: the words and the lock', () => {
    test('the note: "Change 2 of 7", short "2/7", its hover what the page is compared with', () => {
        const lock = reviewLock(summary(), null, false);
        assert.strictEqual(lock.full, 'Change 2 of 7');
        assert.strictEqual(lock.short, '2/7');
        assert.strictEqual(lock.title, 'Compared with Notes.md (HEAD)');
        assert.strictEqual(lock.spoken, 'Change 2 of 7');
        assert.strictEqual(lock.shortBelow, 600);
        assert.strictEqual(lock.refusal, 'Read-only while changes are shown — "Hide changes" to edit.');
        assert.strictEqual(lock.refusal, REVIEW_REFUSAL);
    });

    test('the buttons: ↑ ↓ as icons with the keys in their hover, then "Hide changes" (short "Hide")', () => {
        const lock = reviewLock(summary(), null, false);
        assert.deepStrictEqual(lock.actions, [
            { id: 'previous-change', label: 'Previous Change', title: 'Previous Change (Shift+Alt+F5)', icon: 'arrow-up', iconOnly: true },
            { id: 'next-change', label: 'Next Change', title: 'Next Change (Alt+F5)', icon: 'arrow-down', iconOnly: true },
            { id: 'hide-changes', label: 'Hide changes', short: 'Hide', title: 'Hide changes and edit again', icon: 'eye-closed', shortBelow: 420 },
        ]);
        // A Mac names the keys as its keyboard does, in words (as Match Case's Cmd+Option+C).
        assert.deepStrictEqual(reviewKeys(true), { next: 'Option+F5', previous: 'Shift+Option+F5' });
        assert.strictEqual(reviewLock(summary(), null, true).actions[1].title, 'Next Change (Option+F5)');
    });

    test('no changes to step through: "No visible changes" or "No changes", no ↑ ↓', () => {
        const invisible = reviewLock(summary({ index: -1, count: 0, invisibleOnly: true }), null, false);
        assert.strictEqual(invisible.full, 'No visible changes');
        assert.strictEqual(invisible.title, 'Only spaces or line breaks differ — the text diff shows them');
        assert.deepStrictEqual(invisible.actions.map(a => a.id), ['hide-changes']);
        const identical = reviewLock(summary({ index: -1, count: 0, identical: true }), null, false);
        assert.strictEqual(identical.full, 'No changes');
        assert.strictEqual(identical.title, 'Both sides hold the same text');
        assert.deepStrictEqual(identical.actions.map(a => a.id), ['hide-changes']);
    });

    test('over a read-only version: the review\'s note and buttons, the read-only refusal, Hide without "and edit again"; hidden, the read-only lock again', () => {
        const git: ReadOnly = { reason: 'git', openFile: true };
        const over = lockOf(git, summary());
        assert.ok(over !== null);
        assert.strictEqual(over.full, 'Change 2 of 7');
        assert.strictEqual(over.refusal, readOnlyLock(git).refusal);
        assert.deepStrictEqual(over.actions.map(a => a.id), ['previous-change', 'next-change', 'hide-changes']);
        assert.strictEqual(over.actions[2].title, 'Hide changes');
        assert.deepStrictEqual(lockOf(git, null), readOnlyLock(git));
        // The review alone.
        assert.deepStrictEqual(lockOf(undefined, summary()), reviewLock(summary(), null, false));
        assert.strictEqual(lockOf(undefined, null), null);
    });

    test('a step is another lock with the same buttons: the row keeps the focused button', () => {
        const one = reviewLock(summary({ index: 0 }), null, false);
        const two = reviewLock(summary({ index: 1 }), null, false);
        assert.notStrictEqual(lockKey(one), lockKey(two));
        assert.strictEqual(lockActionsKey(one.actions), lockActionsKey(two.actions));
    });

    test('the refusals of entering', () => {
        assert.strictEqual(reviewSourceOpen('Ctrl+Enter'), 'Not shown — this source has changes not applied. Apply them (Ctrl+Enter) or cancel (Esc), then try again.');
        assert.strictEqual(REVIEW_UNREADABLE, 'Changes not shown — the earlier version could not be read.');
    });
});
