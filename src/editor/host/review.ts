import * as vscode from 'vscode';
import { TabGroupsView, visualEditorColumns } from './viewType';

/**
 * The way into the review mode (1B, `../review.ts`): **Show Changes in Visual
 * Editor**, the button in a text diff's title bar. What it shows is what the
 * diff shows — its right side, the page, against its left side, the earlier
 * version — so the diff is read off its tab: a title button is handed the right
 * side's uri and nothing of the left one, and the palette hands nothing.
 *
 * Here what can be told from VS Code's tabs and uris; the Visual Editor over
 * the right side takes the rest (`session.ts`, `startReview`).
 */

/** The text diff a command was run for: its tab, the group it is in, its two sides. */
export interface DiffTab {
    group: vscode.TabGroup;
    tab: vscode.Tab;
    original: vscode.Uri;
    modified: vscode.Uri;
}

/**
 * The text diff whose right side is `uri` (what the title button passes): the
 * active group's active tab first, then another group's active tab — the
 * button of a diff beside, not in focus —, then any tab. Without `uri` (the
 * palette) the active tab, when it is a text diff; a diff in the background is
 * not what the person means then.
 */
export function diffTabFor(uri: vscode.Uri | undefined, groups: TabGroupsView = vscode.window.tabGroups): DiffTab | undefined {
    const diffOf = (group: vscode.TabGroup, tab: vscode.Tab | undefined): DiffTab | undefined => (
        tab?.input instanceof vscode.TabInputTextDiff && (uri === undefined || tab.input.modified.toString() === uri.toString())
            ? { group, tab, original: tab.input.original, modified: tab.input.modified }
            : undefined);
    const active = groups.activeTabGroup;
    const front = diffOf(active, active.activeTab);
    if (front !== undefined || uri === undefined) {
        return front;
    }
    const inGroups = (tabsOf: (group: vscode.TabGroup) => readonly (vscode.Tab | undefined)[]) => groups.all
        .flatMap(group => tabsOf(group).map(tab => diffOf(group, tab)))
        .find(diff => diff !== undefined);
    return inGroups(group => [group.activeTab]) ?? inGroups(group => group.tabs);
}

/**
 * The text of the diff's left side, `undefined` when it cannot be read. Read
 * as a document, never through `workspace.fs`: the saved version of **Compare
 * with Saved** and an untitled file have no file system behind them, and the
 * diff holds the document open already.
 */
export async function readBase(original: vscode.Uri): Promise<string | undefined> {
    try {
        return (await vscode.workspace.openTextDocument(original)).getText();
    } catch {
        return undefined;
    }
}

/** The scheme of **Compare with Saved**'s left side: the file as it is on disk. */
const SAVED_SCHEME = 'showModifications';

/** Between the names of two files VS Code compares, in the tab's label it makes: `a.md ↔ b.md`. */
const BETWEEN = ' ↔ ';

/**
 * What the earlier version is called, after "Compared with". A version from
 * git by its file and ref — `Lesson.md (HEAD)`, `Lesson.md (Index)`, a commit
 * by the first 8 of its hash —; **Compare with Saved**'s by what it is; any
 * other by the left part of the diff tab's label, or the whole of a label
 * that names no two sides.
 */
export function baseLabel(original: vscode.Uri, tabLabel: string): string {
    if (original.scheme === SAVED_SCHEME) {
        return 'Saved version';
    }
    if (original.scheme === 'git') {
        const file = original.path.slice(original.path.lastIndexOf('/') + 1);
        const ref = gitRef(original);
        return ref === undefined ? file : `${file} (${ref})`;
    }
    const between = tabLabel.indexOf(BETWEEN);
    return between > 0 ? tabLabel.slice(0, between) : tabLabel;
}

/** The version a `git:` uri names (the git extension's `{ path, ref }`), in words; `undefined` where it names none. */
function gitRef(uri: vscode.Uri): string | undefined {
    let ref: unknown;
    try {
        ref = (JSON.parse(uri.query) as { ref?: unknown } | null)?.ref;
    } catch {
        // Not the git extension's query.
    }
    if (typeof ref !== 'string') {
        return undefined;
    }
    // `~`: the git extension's "what the working tree is compared with" — the index, which is HEAD where nothing is staged.
    if (ref === '' || ref === '~') {
        return 'Index';
    }
    // A commit, or the one before it (`<hash>^`).
    return ref.replace(/^([0-9a-f]{8})[0-9a-f]{32}(?![0-9a-f])/, '$1');
}

/**
 * The group whose Visual Editor shows the changes of `modified` (D3.1): the
 * one a Visual Editor over it is open in — of several, the one active last
 * (`lastActive`) —, else the diff's own. `vscode.openWith` finds an open one
 * only in the group it is told.
 */
export function reviewColumn(
    modified: vscode.Uri, diff: DiffTab, lastActive: vscode.ViewColumn | undefined, groups: TabGroupsView = vscode.window.tabGroups,
): vscode.ViewColumn {
    const open = visualEditorColumns(modified, groups);
    return open.find(column => column === lastActive) ?? open[0] ?? diff.group.viewColumn;
}
