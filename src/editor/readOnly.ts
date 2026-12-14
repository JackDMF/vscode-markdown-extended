/**
 * A document the Visual Editor shows but does not write (#190): what makes one
 * read-only, and what the page says about it.
 *
 * The rule is Daniel's (2026-12-05): read-only is where VS Code's own text
 * editor would be read-only — VS Code cannot write the document. Not "not a
 * plain file": a new untitled file and a file opened over Remote (SSH, WSL, a
 * container) are writable, and stay editable.
 *
 * The words live here, not in the page's markup, so that the page draws any
 * lock of the whole page the same way — a note in the formatting row, at most
 * three buttons after it, one refusal at the caret (`PageLock`). The review
 * mode of the diff (1B, `roadmap-3-diff-sketch.md`) is that same lock with
 * its own words and buttons.
 *
 * No `vscode` here: the host gathers the facts (`host/readOnly.ts`), the page
 * imports the words.
 */

import { ReviewSummary, reviewLock } from './review';

/**
 * Why a document is read-only: a version from git (`git:`), or any other
 * document VS Code cannot save — a read-only file system, another extension's
 * virtual document, a file made read-only by `files.readonlyInclude` or its
 * permissions (`files.readonlyFromPermissions`).
 */
export type ReadOnlyReason = 'git' | 'not-writable';

/**
 * What the host tells the page about a read-only document, with each
 * `document`: why, and whether the file a version from git belongs to exists
 * (then the page offers **Open file**).
 */
export interface ReadOnly {
    reason: ReadOnlyReason;
    openFile: boolean;
}

/** What the host knows of a document when it decides (`readOnlyReason`). */
export interface ReadOnlyFacts {
    /** The document uri's scheme. */
    scheme: string;
    /** `workspace.fs.isWritableFileSystem(scheme)`: `false` for a read-only provider, `undefined` where no file system is behind the scheme. */
    writable: boolean | undefined;
    /** The file system says this one file is read-only (`FileStat.permissions`). */
    fileReadonly: boolean;
    /** The person's settings make it read-only: `files.readonlyInclude` without `files.readonlyExclude`, or `files.readonlyFromPermissions` on a locked file. */
    bySetting: boolean;
}

/**
 * Whether VS Code can write the document, as its text editor decides: `null`
 * when it can. An untitled file has no file system behind it and is writable;
 * any other scheme without one is another extension's content
 * (`TextDocumentContentProvider`), which VS Code shows read-only — but `file:`,
 * which always has one on the desktop, is never taken for that should the
 * answer not be known yet. A provider that cannot write (git's) makes every
 * document under it read-only.
 */
export function readOnlyReason(facts: ReadOnlyFacts): ReadOnlyReason | null {
    if (facts.scheme === 'untitled') {
        return null;
    }
    if (facts.writable === false) {
        return facts.scheme === 'git' ? 'git' : 'not-writable';
    }
    if ((facts.writable === undefined && facts.scheme !== 'file') || facts.fileReadonly || facts.bySetting) {
        return 'not-writable';
    }
    return null;
}

/**
 * What the scheme alone says (`ReadOnlyFacts.writable`), known at once: a
 * provider that cannot write, or a scheme with no file system (not untitled,
 * not `file:`), makes the document read-only before the rest is read — **Open
 * file** unknown yet, so not offered. `undefined` where the scheme leaves it
 * writable (`file:`, Remote, untitled): the person's settings and the file's
 * permissions decide there, and are not known yet.
 */
export function schemeReadOnly(scheme: string, writable: boolean | undefined): ReadOnly | undefined {
    const reason = readOnlyReason({ scheme, writable, fileReadonly: false, bySetting: false });
    return reason === null ? undefined : { reason, openFile: false };
}

/** A button after the lock's note (`PageLock.actions`): what the page posts when it is pressed, its words, its hover and the codicon before its words. */
export interface PageLockAction {
    id: 'open-file' | 'previous-change' | 'next-change' | 'hide-changes';
    label: string;
    title: string;
    /** A codicon's name, drawn before the label as Export's is (`go-to-file`). */
    icon?: string;
    /** Its words where the row is too narrow for `label` even with the note short (`Hide`); `label` where none. */
    short?: string;
    /** Drawn as its codicon alone (↑ ↓): `label` its accessible name, `title` its hover. */
    iconOnly?: boolean;
    /** Below this row width `short` shows even where `label` would fit (the review's `Hide`, as the find bar's widths). */
    shortBelow?: number;
}

/**
 * A lock of the whole page: the formatting row's tools give way to a note,
 * `full` where it fits, else `short`, the full text its hover and the row's
 * description; `spoken` is said once when the page opens on it; `refusal` is
 * said at the caret for every edit the page refuses (typing, paste, drop,
 * cut); `actions` are the buttons after the note, at most three.
 */
export interface PageLock {
    full: string;
    short: string;
    /** The note's hover and the row's description where they say more than `full` (the review's `Compared with …`); else `full`, shown where `short` is. */
    title?: string;
    /** Below this row width `short` shows even where `full` would fit (the review's `2/7` under 600 px, sketch §3.5). */
    shortBelow?: number;
    spoken: string;
    refusal: string;
    actions: readonly PageLockAction[];
}

/** The verb of the button that opens the working file: the git extension's own ("Open File"). */
export const OPEN_FILE_LABEL = 'Open file';

/**
 * The lock of the page, from what holds it: the document's `readOnly` (the
 * host's word with each document) and the review of the diff (1B, the page's
 * own state, `review.ts`). `null` while neither does. A query, not a variable
 * the next document overwrites: either source may change without the other.
 * The review over a read-only document: the review's note and buttons, the
 * read-only refusal (Daniel, 2026-12-10, Q1); hidden, the read-only lock
 * again. `mac`: the keys' words.
 */
export function lockOf(readOnly: ReadOnly | undefined, review: ReviewSummary | null, mac = false): PageLock | null {
    const locked = readOnly === undefined ? null : readOnlyLock(readOnly);
    return review === null ? locked : reviewLock(review, locked, mac);
}

/**
 * What tells one lock from another for the page: its words and its buttons. Two
 * locks with the same key draw the same; a new key redraws the row (and is
 * said, where the page says a lock).
 */
export function lockKey(lock: PageLock | null): string {
    return lock === null ? '' : JSON.stringify(lock);
}

/**
 * What tells one row of lock buttons from another: each button's id, words,
 * hover and codicon. `''` for none. The row draws its buttons anew only for a
 * new key (`toolbar.ts`), so a lock whose note changes (`Change 2 of 7` →
 * `3 of 7`) keeps the focused button.
 */
export function lockActionsKey(actions: readonly PageLockAction[]): string {
    return actions.length === 0 ? '' : JSON.stringify(actions);
}

/** The words of a read-only document (sketch §3.3). */
export function readOnlyLock(readOnly: ReadOnly): PageLock {
    if (readOnly.reason === 'git') {
        return {
            full: 'Read-only · version from git',
            short: 'Read-only',
            spoken: 'Read-only, version from git',
            refusal: readOnly.openFile
                ? `Read-only — this is a version from git. "${OPEN_FILE_LABEL}" opens the file to edit.`
                : 'Read-only — this is a version from git.',
            actions: readOnly.openFile
                ? [{ id: 'open-file', label: OPEN_FILE_LABEL, title: 'Open the file itself in the Visual Editor to edit it', icon: 'go-to-file' }]
                : [],
        };
    }
    return {
        full: 'Read-only · VS Code can\'t save this file',
        short: 'Read-only',
        spoken: 'Read-only, VS Code can\'t save this file',
        refusal: 'Read-only — VS Code can\'t save changes to this file.',
        actions: [],
    };
}
