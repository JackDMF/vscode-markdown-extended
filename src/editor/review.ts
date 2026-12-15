/**
 * The words of the review mode (roadmap 3, 1B: changes shown in the Visual
 * Editor, `roadmap-3-diff-sketch.md` §3.2, plan §5.6): the page shows its
 * document with the changes against an earlier version marked, and is
 * read-only while it does. That is the page lock of #190 (`readOnly.ts`,
 * `PageLock`) with its own note, three buttons and one refusal — composed with
 * the read-only lock by `lockOf`, never replacing it: over a version that is
 * read-only anyway the refusal stays the read-only one, and once the changes
 * are hidden the read-only note stands again (Daniel, 2026-12-10, Q1).
 *
 * No DOM, no `vscode`: the page and the tests read the same words.
 */

import type { PageLock, PageLockAction } from './readOnly';

/** What the lock needs to know of the review the page shows (`webview/review.ts`, `reviewSummary`). */
export interface ReviewSummary {
    /** The current change, 0-based; -1 where there is none. */
    index: number;
    /** How many changes are marked. */
    count: number;
    /** The texts differ, and nothing of it shows (spaces, line breaks). */
    invisibleOnly: boolean;
    /** Both sides hold the same text. */
    identical: boolean;
    /** What the page is compared with, as the text diff's tab names its left side: `Lesson.md (HEAD)`. */
    label: string;
}

/** Below this row width the note shows its short form (`2/7`), as the find bar's count does (sketch §3.5). */
export const REVIEW_SHORT_NOTE_BELOW = 600;
/** Below this row width **Hide changes** shows its short form (`Hide`), as the find bar does below 420 px. */
export const REVIEW_SHORT_ACTIONS_BELOW = 420;

/** The verb that leaves the review: the mirror of "Show Changes" (D3.3). */
export const HIDE_CHANGES_LABEL = 'Hide changes';

/** Said at the caret for every edit the review refuses (typing, paste, drop, a checkbox). */
export const REVIEW_REFUSAL = `Read-only while changes are shown — "${HIDE_CHANGES_LABEL}" to edit.`;

/** The earlier version could not be read or parsed: the page stays as it is (sketch §3.5). */
export const REVIEW_UNREADABLE = 'Changes not shown — the earlier version could not be read.';

/** Entering refused: a source box holds text not applied (the 4.13/4.14 rule, sketch §3.5). `applyKey` is the platform's Apply key. */
export function reviewSourceOpen(applyKey: string): string {
    return `Not shown — this source has changes not applied. Apply them (${applyKey}) or cancel (Esc), then try again.`;
}

/** The keys that step, as the platform's keyboard names them in words (`Cmd+Option+C` for Match Case): VS Code's compare keys (D3.8). */
export function reviewKeys(mac: boolean): { next: string; previous: string } {
    const alt = mac ? 'Option' : 'Alt';
    return { next: `${alt}+F5`, previous: `Shift+${alt}+F5` };
}

/** The note where the two sides hold the same text (Q1). */
export const NO_CHANGES = 'No changes';
/** The note where only spaces or line breaks differ. */
export const NO_VISIBLE_CHANGES = 'No visible changes';

/** The note: where the reader is among the changes, or why there are none to step through. */
function noteOf(review: ReviewSummary): { full: string; short: string; title: string } {
    if (review.count > 0) {
        const at = Math.max(0, review.index) + 1;
        return { full: `Change ${at} of ${review.count}`, short: `${at}/${review.count}`, title: `Compared with ${review.label}` };
    }
    if (review.invisibleOnly) {
        return { full: NO_VISIBLE_CHANGES, short: NO_VISIBLE_CHANGES, title: 'Only spaces or line breaks differ — the text diff shows them' };
    }
    return { full: NO_CHANGES, short: NO_CHANGES, title: 'Both sides hold the same text' };
}

/**
 * The lock of the review: its note (`Change 2 of 7`, short `2/7`, its hover
 * what the page is compared with), ↑ ↓ — only where there are changes — and
 * **Hide changes**. `readOnly`, the lock of a document that is read-only
 * anyway: its refusal, and Hide's hover without "and edit again" (Q1).
 */
export function reviewLock(review: ReviewSummary, readOnly: PageLock | null, mac: boolean): PageLock {
    const note = noteOf(review);
    const keys = reviewKeys(mac);
    const step: PageLockAction[] = review.count > 0
        ? [
            { id: 'previous-change', label: 'Previous Change', title: `Previous Change (${keys.previous})`, icon: 'arrow-up', iconOnly: true },
            { id: 'next-change', label: 'Next Change', title: `Next Change (${keys.next})`, icon: 'arrow-down', iconOnly: true },
        ]
        : [];
    const hide: PageLockAction = {
        id: 'hide-changes',
        label: HIDE_CHANGES_LABEL,
        short: 'Hide',
        title: readOnly === null ? `${HIDE_CHANGES_LABEL} and edit again` : HIDE_CHANGES_LABEL,
        icon: 'eye-closed',
        shortBelow: REVIEW_SHORT_ACTIONS_BELOW,
    };
    return {
        full: note.full,
        short: note.short,
        title: note.title,
        shortBelow: REVIEW_SHORT_NOTE_BELOW,
        spoken: note.full,
        refusal: readOnly?.refusal ?? REVIEW_REFUSAL,
        actions: [...step, hide],
    };
}
