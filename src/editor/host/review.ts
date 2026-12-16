import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Command } from '../../commands/command';
import type { ActiveVisualEditorTracker } from './activeEditor';
import { ReviewRequest, lastActiveColumn, reviewInVisualEditor, reviewingSession } from './session';
import { TabGroupsView, VISUAL_EDITOR_VIEW_TYPE, visualEditorColumns } from './viewType';

/**
 * The way into the review mode (1B, `../review.ts`): **Show Changes in Visual
 * Editor**, the button in a text diff's title bar. What it shows is what the
 * diff shows — its right side, the page, against its left side, the earlier
 * version — so the diff is read off its tab: a title button is handed the right
 * side's uri and nothing of the left one, and the palette hands nothing.
 *
 * The Visual Editor over the right side takes the rest (`session.ts`,
 * `startReview`). The commands beside it — leave, next, previous — reach the
 * page of the active Visual Editor: the palette's, and the step keys (VS
 * Code's compare keys), which are keybindings of ours. VS Code hears a key
 * from the page only where the page did not take it, so the page takes
 * neither.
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
 *
 * The git extension's `~` is the index, which holds what HEAD holds until
 * something is staged. `staged` says whether the file has staged changes
 * (`stagedIn`): `false` names HEAD, `true` the index; `undefined` — not known —
 * the index, which is true either way, as that is the text compared.
 */
export function baseLabel(original: vscode.Uri, tabLabel: string, staged?: boolean): string {
    if (original.scheme === SAVED_SCHEME) {
        return 'Saved version';
    }
    if (original.scheme === 'git') {
        const file = original.path.slice(original.path.lastIndexOf('/') + 1);
        const ref = gitRef(original, staged);
        return ref === undefined ? file : `${file} (${ref})`;
    }
    const between = tabLabel.indexOf(BETWEEN);
    return between > 0 ? tabLabel.slice(0, between) : tabLabel;
}

/** Whether a `git:` uri names the git extension's working tree base `~`, the index — and not a ref (`''` is the index too, of a staged diff). */
export function isWorkingTreeBase(original: vscode.Uri): boolean {
    return original.scheme === 'git' && queryRef(original) === '~';
}

/** The slice of the git extension's API (`vscode.git`, `getAPI(1)`) the label reads; the rest of it is not ours to type. */
export interface GitApiView {
    readonly state?: string;
    readonly onDidChangeState?: vscode.Event<string>;
    getRepository(uri: vscode.Uri): GitRepositoryView | null;
}

export interface GitRepositoryView {
    readonly state: { readonly indexChanges: readonly GitChangeView[] };
}

export interface GitChangeView {
    readonly uri: vscode.Uri;
    readonly originalUri?: vscode.Uri;
    readonly renameUri?: vscode.Uri;
}

/** The same file by its path: where the file system ignores case so does this; a link in the way resolves where the file exists. */
function samePath(a: vscode.Uri, b: vscode.Uri): boolean {
    if (a.scheme !== 'file' || b.scheme !== 'file') {
        return a.toString() === b.toString();
    }
    const fold = (p: string) => (process.platform === 'linux' ? p : p.toLowerCase());
    if (fold(path.resolve(a.fsPath)) === fold(path.resolve(b.fsPath))) {
        return true;
    }
    try {
        const [x, y] = [fs.statSync(a.fsPath), fs.statSync(b.fsPath)];
        return x.ino !== 0 && x.ino === y.ino && x.dev === y.dev;
    } catch {
        return false;
    }
}

/**
 * Whether `file` has staged changes: the repository that holds it lists it in
 * its `indexChanges` — as the file itself, or, for a rename, by its new or old
 * name. `undefined` where that cannot be told: no API, no repository for the
 * file (not scanned yet, or none), or a state that does not read.
 */
export function stagedIn(api: GitApiView | undefined, file: vscode.Uri): boolean | undefined {
    try {
        const repository = api?.getRepository(file);
        if (!repository) {
            return undefined;
        }
        return repository.state.indexChanges.some(change => [change.uri, change.originalUri, change.renameUri]
            .some(uri => uri !== undefined && samePath(uri, file)));
    } catch {
        return undefined;
    }
}

/** How long the git extension is given to activate and to have scanned its repositories: the label is not worth more of a wait. */
const GIT_WAIT_MS = 400;

/** The git extension's API, `undefined` where it is missing, disabled, or not ready within `GIT_WAIT_MS`. */
export async function gitApi(wait = GIT_WAIT_MS): Promise<GitApiView | undefined> {
    const timeout = new Promise<undefined>(resolve => setTimeout(resolve, wait));
    const ready = (async (): Promise<GitApiView | undefined> => {
        const extension = vscode.extensions.getExtension<{ getAPI(version: 1): GitApiView }>('vscode.git');
        const exports = await extension?.activate();
        const api = exports?.getAPI(1);
        if (api?.state === 'uninitialized' && api.onDidChangeState) {
            await new Promise<void>(resolve => {
                const listener = api.onDidChangeState?.(() => {
                    listener?.dispose();
                    resolve();
                });
            });
        }
        return api;
    })().catch(() => undefined);
    return Promise.race([ready, timeout]);
}

/** The `ref` in a `git:` uri's query; `undefined` where there is none. */
function queryRef(uri: vscode.Uri): string | undefined {
    try {
        const ref = (JSON.parse(uri.query) as { ref?: unknown } | null)?.ref;
        return typeof ref === 'string' ? ref : undefined;
    } catch {
        return undefined;
    }
}

/** The version a `git:` uri names (the git extension's `{ path, ref }`), in words; `undefined` where it names none. */
function gitRef(uri: vscode.Uri, staged: boolean | undefined): string | undefined {
    const ref = queryRef(uri);
    if (ref === undefined) {
        return undefined;
    }
    // `~`: the git extension's "what the working tree is compared with" — the index, which is HEAD where nothing is staged.
    if (ref === '~') {
        return staged === false ? 'HEAD' : 'Index';
    }
    if (ref === '') {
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

/**
 * Show the changes of the text diff in front — or, from its title button, of
 * the one whose right side is `target` — in the Visual Editor over its right
 * side: the one open, where it is, else a new tab in the diff's group; the
 * diff's tab stays (D3.1, D3.2). Run again, it compares afresh. An earlier
 * version that cannot be read still brings the Visual Editor to the front,
 * which says so.
 */
export async function showChanges(target?: vscode.Uri): Promise<void> {
    const diff = diffTabFor(target);
    if (diff === undefined) {
        vscode.window.showInformationMessage('Open a text diff of a Markdown file first, then run "Show Changes in Visual Editor".');
        return;
    }
    const { original, modified, tab } = diff;
    const baseText = await readBase(original);
    // Asked once, with the text: the label names what was read. Staging while the changes are shown does not change that text.
    const staged = isWorkingTreeBase(original) ? stagedIn(await gitApi(), modified) : undefined;
    const request: ReviewRequest = baseText === undefined ? { failed: 'unreadable' } : { baseText, label: baseLabel(original, tab.label, staged) };
    const column = reviewColumn(modified, diff, lastActiveColumn(modified));
    // Not a preview: that would take the place of the diff's own preview tab.
    await vscode.commands.executeCommand('vscode.openWith', modified, VISUAL_EDITOR_VIEW_TYPE, { viewColumn: column, preview: false });
    reviewInVisualEditor(modified, request, column);
}

/** `markdownExtended.showChangesInVisualEditor`: the text diff's title button, and the palette (`showChanges`). */
export class CommandShowChanges extends Command {
    constructor() {
        super('markdownExtended.showChangesInVisualEditor');
    }

    async execute(target?: unknown): Promise<void> {
        await showChanges(target instanceof vscode.Uri ? target : undefined);
    }
}

/** `markdownExtended.hideChangesInVisualEditor`: the active Visual Editor leaves its changes, as its **Hide changes** does. */
export class CommandHideChanges extends Command {
    constructor(private readonly tracker: ActiveVisualEditorTracker | undefined) {
        super('markdownExtended.hideChangesInVisualEditor');
    }

    execute(): void {
        activeReview(this.tracker)?.endReview();
    }
}

/** `markdownExtended.nextChangeInVisualEditor` and `…previousChange…`: the active Visual Editor's next (`1`) or previous (`-1`) change. */
export class CommandStepChange extends Command {
    constructor(private readonly tracker: ActiveVisualEditorTracker | undefined, private readonly direction: 1 | -1) {
        super(`markdownExtended.${direction === 1 ? 'next' : 'previous'}ChangeInVisualEditor`);
    }

    execute(): void {
        activeReview(this.tracker)?.stepReview(this.direction);
    }
}

/** The active Visual Editor's session, where it shows changes: VS Code offers these commands only then, and elsewhere they do nothing. */
function activeReview(tracker: ActiveVisualEditorTracker | undefined): ReturnType<typeof reviewingSession> {
    const active = tracker?.active();
    return active === undefined ? undefined : reviewingSession(active.uri);
}
