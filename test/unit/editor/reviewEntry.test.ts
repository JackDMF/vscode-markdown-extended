import * as assert from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { InsertBlockResult, VisualEditorApi } from '../../../src/editor/host/activeEditor';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { GitApiView, GitChangeView, baseLabel, diffTabFor, gitApi, isWorkingTreeBase, stagedIn, readBase, reviewColumn, showChanges } from '../../../src/editor/host/review';
import { VisualEditorSession } from '../../../src/editor/host/session';
import { TabGroupsView, VISUAL_EDITOR_VIEW_TYPE, visualEditorColumns } from '../../../src/editor/host/viewType';
import type { HostMessage, WebviewMessage } from '../../../src/editor/protocol';

const EXTENSION_ID = 'jackdmf.markdown-extended-pro';

const FILE = vscode.Uri.file('/garden/lesson.md');
const OTHER = vscode.Uri.file('/garden/other.md');

const git = (ref: string, path = '/garden/lesson.md') => vscode.Uri.from({ scheme: 'git', path, query: JSON.stringify({ path, ref }) });

const diff = (modified = FILE, original = git('~')) => new vscode.TabInputTextDiff(original, modified);
const visual = (uri = FILE) => new vscode.TabInputCustom(uri, VISUAL_EDITOR_VIEW_TYPE);

/** VS Code's tab groups as an extension sees them: per group its tabs' inputs and which is in front; the group `active` has the focus. */
function groupsOf(groups: { tabs: unknown[]; front?: number }[], active = 0): TabGroupsView {
    const all = groups.map(({ tabs, front = 0 }, g) => {
        const group = { viewColumn: g + 1, isActive: g === active } as unknown as { tabs: vscode.Tab[]; activeTab?: vscode.Tab };
        group.tabs = tabs.map((input, i) => ({ input, label: `tab ${g + 1}.${i + 1}`, isActive: i === front }) as unknown as vscode.Tab);
        group.activeTab = group.tabs[front];
        return group as unknown as vscode.TabGroup;
    });
    return { all, activeTabGroup: all[active] };
}

suite('Editor review entry: the diff a command is run for', () => {
    test('the title button\'s uri: the active group\'s diff before the same diff in another group', () => {
        const found = diffTabFor(FILE, groupsOf([{ tabs: [diff()] }, { tabs: [diff(FILE, git('HEAD'))] }], 1));
        assert.strictEqual(found?.group.viewColumn, 2);
        assert.strictEqual(found?.original.toString(), git('HEAD').toString());
        assert.strictEqual(found?.modified.toString(), FILE.toString());
        assert.strictEqual(found?.tab.label, 'tab 2.1');
    });

    test('a diff beside, not in focus: in front of its group before one in the background', () => {
        const groups = groupsOf([{ tabs: [visual(OTHER)] }, { tabs: [diff(FILE, git('HEAD')), visual()], front: 1 }, { tabs: [diff()] }]);
        assert.strictEqual(diffTabFor(FILE, groups)?.group.viewColumn, 3);
        assert.strictEqual(diffTabFor(FILE, groupsOf([{ tabs: [visual(OTHER), diff()] }]))?.tab.label, 'tab 1.2', 'one in the background is still the uri\'s');
    });

    test('the right side decides: no diff whose left side is the uri, no diff of another file', () => {
        assert.strictEqual(diffTabFor(FILE, groupsOf([{ tabs: [diff(OTHER, FILE)] }])), undefined);
    });

    test('without a uri (the palette) the active tab only: a text diff there, else none', () => {
        assert.strictEqual(diffTabFor(undefined, groupsOf([{ tabs: [diff(OTHER)] }]))?.modified.toString(), OTHER.toString());
        assert.strictEqual(diffTabFor(undefined, groupsOf([{ tabs: [visual(), diff()] }])), undefined, 'a diff in the background is not meant');
        assert.strictEqual(diffTabFor(undefined, groupsOf([{ tabs: [visual()] }, { tabs: [diff()] }])), undefined, 'nor one in another group');
        assert.strictEqual(diffTabFor(undefined, groupsOf([{ tabs: [] }])), undefined, 'no tab at all');
    });
});

/** The git extension's API as far as the label reads it: one repository, `staged` its index changes. */
function fakeGit(staged: Partial<GitChangeView & { uri: vscode.Uri }>[], root = '/garden'): GitApiView {
    const changes = staged.map(c => ({ uri: c.uri as vscode.Uri, originalUri: c.originalUri, renameUri: c.renameUri }));
    return { getRepository: uri => (uri.path.startsWith(`${root}/`) ? { state: { indexChanges: changes } } : null) };
}

suite('Editor review entry: the earlier version', () => {
    test('a version from git by its file and ref, a commit by 8 of its hash', () => {
        const hash = '0123456789abcdef0123456789abcdef01234567';
        for (const [ref, label] of [
            ['HEAD', 'lesson.md (HEAD)'], ['~', 'lesson.md (Index)'], ['', 'lesson.md (Index)'],
            [hash, 'lesson.md (01234567)'], [`${hash}^`, 'lesson.md (01234567^)'], ['main', 'lesson.md (main)'], ['deadbeef', 'lesson.md (deadbeef)'],
        ]) {
            assert.strictEqual(baseLabel(git(ref), 'lesson.md (Working Tree)'), label, ref);
        }
        assert.strictEqual(baseLabel(git('HEAD', '/c:/Garden/My lesson.md'), 'x'), 'My lesson.md (HEAD)', 'a Windows path');
        assert.strictEqual(baseLabel(vscode.Uri.from({ scheme: 'git', path: '/garden/lesson.md', query: 'odd' }), 'x'), 'lesson.md', 'a query that is not the git extension\'s');
    });

    test('the working tree\'s base: HEAD while nothing of the file is staged, the index when something is, the index when that is not known', () => {
        assert.strictEqual(baseLabel(git('~'), 'x', false), 'lesson.md (HEAD)');
        assert.strictEqual(baseLabel(git('~'), 'x', true), 'lesson.md (Index)');
        assert.strictEqual(baseLabel(git('~'), 'x', undefined), 'lesson.md (Index)', 'the index is the text compared, staged or not');
        // Other refs do not look at it.
        assert.strictEqual(baseLabel(git('HEAD'), 'x', true), 'lesson.md (HEAD)');
        assert.strictEqual(baseLabel(git(''), 'x', false), 'lesson.md (Index)', 'a staged diff\'s right side is the index');
        assert.strictEqual(baseLabel(git('main'), 'x', false), 'lesson.md (main)');
        assert.strictEqual(baseLabel(FILE.with({ scheme: 'showModifications' }), 'x', false), 'Saved version');
        assert.strictEqual(baseLabel(OTHER, 'other.md ↔ lesson.md', false), 'other.md');
        assert.deepStrictEqual([git('~'), git(''), git('HEAD'), OTHER].map(isWorkingTreeBase), [true, false, false, false]);
    });

    test('Compare with Saved is the saved version; any other the left part of the tab\'s label, or the label', () => {
        assert.strictEqual(baseLabel(FILE.with({ scheme: 'showModifications' }), 'lesson.md (in file) ↔ lesson.md'), 'Saved version');
        assert.strictEqual(baseLabel(OTHER, 'other.md ↔ lesson.md'), 'other.md');
        assert.strictEqual(baseLabel(FILE.with({ scheme: 'vscode-local-history' }), 'lesson.md (File Saved • Today) ↔ lesson.md'), 'lesson.md (File Saved • Today)');
        assert.strictEqual(baseLabel(OTHER, 'Suggested lesson'), 'Suggested lesson');
    });

    test('its text is read as a document: an untitled file too; what cannot be opened is undefined, never thrown', async () => {
        const untitled = await vscode.workspace.openTextDocument({ language: 'markdown', content: '# Untitled\n' });
        assert.strictEqual(await readBase(untitled.uri), '# Untitled\n');
        assert.strictEqual(await readBase(vscode.Uri.file('/no/such/folder/lesson.md')), undefined);
        assert.strictEqual(await readBase(vscode.Uri.from({ scheme: 'mep-no-such-scheme', path: '/lesson.md' })), undefined);
    });
});

suite('Editor review entry: the Visual Editor that shows the changes', () => {
    const diffIn = (groups: TabGroupsView) => {
        const found = diffTabFor(FILE, groups);
        assert.ok(found);
        return found;
    };

    test('none open: the diff\'s group', () => {
        const groups = groupsOf([{ tabs: [visual(OTHER)] }, { tabs: [diff()] }], 1);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), undefined, groups), 2);
    });

    test('one open in another group, in the background too: there', () => {
        const groups = groupsOf([{ tabs: [diff()] }, { tabs: [visual(OTHER), visual()] }]);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), undefined, groups), 2);
    });

    test('two open: the one active last; one that is gone is not asked for', () => {
        const groups = groupsOf([{ tabs: [diff(), visual()] }, { tabs: [visual()] }]);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), 2, groups), 2);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), 1, groups), 1);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), 3, groups), 1);
    });
});

/** The manifest's way in, the palette's and the keys' conditions: what the workbench shows is the live suite's (`review.live.e2e.test.ts`). */
suite('Editor review entry: the manifest', () => {
    const { contributes } = vscode.extensions.getExtension(EXTENSION_ID)?.packageJSON as { contributes: {
        commands: { command: string; title: string; icon?: string }[];
        menus: Record<string, { command: string; when: string; group?: string }[]>;
        keybindings: { command: string; key: string; when: string }[];
    } };
    const IN_DIFF = 'isInDiffEditor && resourceLangId == markdown && !isWeb';
    const REVIEWING = 'activeCustomEditorId == markdownExtended.visualEditor && markdownExtended.visualEditor.reviewing';
    const whenOf = (menu: string, command: string) => contributes.menus[menu].filter(m => m.command === `markdownExtended.${command}InVisualEditor`).map(m => m.when);

    test('the button in a Markdown diff\'s title bar, an icon with its words; the same command in the palette there', () => {
        assert.deepStrictEqual(whenOf('editor/title', 'showChanges'), [IN_DIFF]);
        assert.deepStrictEqual(whenOf('commandPalette', 'showChanges'), [IN_DIFF]);
        const show = contributes.commands.find(c => c.command === 'markdownExtended.showChangesInVisualEditor');
        assert.ok(show?.icon);
        assert.strictEqual(show.title, 'Show Changes in Visual Editor');
    });

    test('leaving and stepping only while the active Visual Editor shows changes: the palette and VS Code\'s compare keys', () => {
        for (const command of ['hideChanges', 'nextChange', 'previousChange']) {
            assert.deepStrictEqual(whenOf('commandPalette', command), [REVIEWING], command);
        }
        assert.deepStrictEqual(contributes.keybindings.map(({ command, key, when }) => [command, key, when]), [
            ['markdownExtended.nextChangeInVisualEditor', 'alt+f5', REVIEWING],
            ['markdownExtended.previousChangeInVisualEditor', 'shift+alt+f5', REVIEWING],
        ]);
    });
});

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until<T>(probe: () => T | undefined, ms: number): Promise<T | undefined> {
    for (const end = Date.now() + ms; ; await delay(50)) {
        const value = probe();
        if (value !== undefined || Date.now() > end) {
            return value;
        }
    }
}

/**
 * The command in the real editor: which tab it brings forward, and that the
 * page there is in the review — told by what other extensions hear:
 * `insertBlock` refused with `read-only` while the changes are shown.
 */
suite('Editor review entry: in the real editor', () => {
    const SCHEME = 'mep-review-base-test';
    const BASE = '# Garden\n\nWater the plants every morning.\n';
    const CURRENT = '# Garden\n\nWater the plants every evening.\n';
    const bases = new Map<string, string>();
    let registration: vscode.Disposable;
    let api: VisualEditorApi;
    let file: vscode.Uri;
    let base: vscode.Uri;

    suiteSetup(async function () {
        this.timeout(30000);
        registration = vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
            provideTextDocumentContent: uri => {
                const text = bases.get(uri.path);
                if (text === undefined) {
                    throw new Error('no such version');
                }
                return text;
            },
        });
        api = (await vscode.extensions.getExtension(EXTENSION_ID)?.activate() as { visualEditor: VisualEditorApi }).visualEditor;
    });

    suiteTeardown(() => registration.dispose());

    setup(async () => {
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        file = vscode.Uri.file(path.join(os.tmpdir(), `mep-review-entry-${process.pid}-${Date.now()}.md`));
        fs.writeFileSync(file.fsPath, CURRENT, 'utf8');
        base = vscode.Uri.from({ scheme: SCHEME, path: file.path });
        bases.set(base.path, BASE);
    });

    teardown(async () => {
        const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === file.toString());
        if (open?.isDirty) {
            await open.save();
        }
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        fs.rmSync(file.fsPath, { force: true });
    });

    const openDiff = async (viewColumn = vscode.ViewColumn.One, preview = true) => {
        await vscode.commands.executeCommand('vscode.diff', base, file, `${path.basename(file.fsPath)} (Earlier) ↔ now`, { viewColumn, preview });
        assert.ok(await until(() => diffTabFor(file), 5000), 'the diff\'s tab');
    };
    const diffTabs = () => vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t => t.input instanceof vscode.TabInputTextDiff).length;
    /** What `insertBlock` answers once it is `reason` or inserts; its last answer past 15 s. */
    const answer = async (wanted: (r: InsertBlockResult) => boolean) => {
        let result: InsertBlockResult = { inserted: false, reason: 'no-editor' };
        for (const end = Date.now() + 15000; Date.now() < end; await delay(100)) {
            result = await api.insertBlock(file, '> Quote');
            if (wanted(result)) {
                break;
            }
        }
        return result;
    };
    const locked = (r: InsertBlockResult) => 'reason' in r && r.reason === 'read-only';
    const text = () => vscode.workspace.textDocuments.find(d => d.uri.toString() === file.toString())?.getText();

    test('the button: a Visual Editor tab in the diff\'s group, the diff\'s tab (a preview) still there, the page read-only; Hide gives it back', async function () {
        this.timeout(60000);
        await openDiff(vscode.ViewColumn.Two);
        const group = diffTabFor(file)?.group.viewColumn;
        // What the title button passes.
        await vscode.commands.executeCommand('markdownExtended.showChangesInVisualEditor', file, { groupId: 0 });
        assert.deepStrictEqual(await until(() => (visualEditorColumns(file).length > 0 ? visualEditorColumns(file) : undefined), 10000), [group]);
        assert.strictEqual(diffTabs(), 1, 'the diff stays');
        assert.deepStrictEqual(await answer(locked), { inserted: false, reason: 'read-only' });
        assert.strictEqual(text(), CURRENT);
        assert.ok(await until(() => (api.active()?.uri.toString() === file.toString() ? true : undefined), 5000), 'the Visual Editor in front, with the keyboard');
        for (const command of ['nextChange', 'previousChange', 'hideChanges']) {
            await vscode.commands.executeCommand(`markdownExtended.${command}InVisualEditor`);
        }
        assert.deepStrictEqual(await answer(r => r.inserted), { inserted: true }, 'writable again after Hide');
        assert.strictEqual(diffTabs(), 1, 'the diff is still there');
    });

    test('the file open in the Visual Editor in the second group: that tab, no second one', async function () {
        this.timeout(60000);
        await openDiff(vscode.ViewColumn.One, false);
        await vscode.commands.executeCommand('vscode.openWith', file, VISUAL_EDITOR_VIEW_TYPE, vscode.ViewColumn.Two);
        assert.deepStrictEqual(await until(() => (visualEditorColumns(file).length > 0 ? visualEditorColumns(file) : undefined), 10000), [2]);
        await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
        assert.ok(await until(() => diffTabFor(undefined), 5000), 'the diff in front');
        // From the palette: nothing passed.
        await vscode.commands.executeCommand('markdownExtended.showChangesInVisualEditor');
        assert.deepStrictEqual(await answer(locked), { inserted: false, reason: 'read-only' });
        assert.deepStrictEqual(visualEditorColumns(file), [2]);
        assert.strictEqual(vscode.window.tabGroups.activeTabGroup.viewColumn, 2, 'brought to the front where it is');
        assert.strictEqual(diffTabs(), 1);
    });

    test('an earlier version that cannot be read: the Visual Editor opens all the same, and writes', async function () {
        this.timeout(60000);
        bases.delete(base.path);
        await vscode.commands.executeCommand('vscode.diff', base, file, 'x').then(undefined, () => undefined);
        assert.ok(await until(() => diffTabFor(file), 5000), 'the diff\'s tab');
        await vscode.commands.executeCommand('markdownExtended.showChangesInVisualEditor', file);
        assert.deepStrictEqual(await answer(r => r.inserted), { inserted: true });
        assert.strictEqual(visualEditorColumns(file).length, 1);
    });

    test('what the Visual Editor is handed: the left side\'s text and its name in the diff\'s tab; an unreadable one, that', async function () {
        this.timeout(60000);
        await openDiff();
        // A session of this module's beside the extension's own: the review goes to it, where what is posted can be read.
        const posted: HostMessage[] = [];
        const engine = buildEditorEngine(EXTENSION_ID, () => undefined);
        const page = new vscode.EventEmitter<WebviewMessage>();
        const rebuilt = new vscode.EventEmitter<void>();
        const session = new VisualEditorSession(await vscode.workspace.openTextDocument(file), {
            postMessage: m => {
                posted.push(m);
                return Promise.resolve(true);
            },
            onDidReceiveMessage: page.event,
        }, { engine: () => engine, onDidChangeEngine: rebuilt.event, log: () => undefined });
        try {
            page.fire({ type: 'ready' });
            await session.settled();
            await showChanges(file);
            await session.settled();
            const review = posted.find((m): m is Extract<HostMessage, { type: 'review' }> => m.type === 'review');
            assert.ok(review, posted.map(m => m.type).join());
            assert.strictEqual(review.label, `${path.basename(file.fsPath)} (Earlier)`);
            assert.ok(JSON.stringify(review.base.doc).includes('every morning'));
            // The diff again, its left side a version that is gone.
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await vscode.commands.executeCommand('vscode.diff', base.with({ path: '/gone.md' }), file, 'gone.md ↔ now').then(undefined, () => undefined);
            assert.ok(await until(() => diffTabFor(file), 5000), 'the second diff\'s tab');
            await showChanges(file);
            await session.settled();
            assert.deepStrictEqual(posted.filter(m => m.type.startsWith('review')).map(m => m.type), ['review', 'reviewFailed']);
        } finally {
            session.dispose();
            page.dispose();
            rebuilt.dispose();
        }
    });
});

suite('Editor review entry: is the file staged', () => {
    test('nothing staged, this file staged, another file staged', () => {
        assert.strictEqual(stagedIn(fakeGit([]), FILE), false);
        assert.strictEqual(stagedIn(fakeGit([{ uri: FILE }]), FILE), true);
        assert.strictEqual(stagedIn(fakeGit([{ uri: OTHER }]), FILE), false);
    });

    test('a file renamed in the index, by either name; an added one', () => {
        const moved = vscode.Uri.file('/garden/moved.md');
        assert.strictEqual(stagedIn(fakeGit([{ uri: moved, originalUri: FILE, renameUri: moved }]), moved), true, 'new name');
        assert.strictEqual(stagedIn(fakeGit([{ uri: moved, originalUri: FILE, renameUri: moved }]), FILE), true, 'old name');
        assert.strictEqual(stagedIn(fakeGit([{ uri: FILE, originalUri: FILE }]), FILE), true, 'added');
        assert.strictEqual(stagedIn(fakeGit([{ uri: moved, originalUri: OTHER }]), FILE), false);
    });

    test('no extension, no repository for the file, one that throws: not known', () => {
        assert.strictEqual(stagedIn(undefined, FILE), undefined);
        assert.strictEqual(stagedIn(fakeGit([{ uri: FILE }], '/elsewhere'), FILE), undefined, 'not scanned, or not in one');
        assert.strictEqual(stagedIn({ getRepository: () => { throw new Error('Git model not found'); } }, FILE), undefined);
        assert.strictEqual(stagedIn({ getRepository: () => ({ state: undefined as never }) }, FILE), undefined, 'no state yet');
    });

    test('paths: case where the file system has none, a link in the way, a submodule\'s own repository', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mep-staged-'));
        try {
            fs.mkdirSync(path.join(dir, 'Real'));
            fs.writeFileSync(path.join(dir, 'Real', 'Lesson.md'), 'x');
            fs.symlinkSync(path.join(dir, 'Real'), path.join(dir, 'link'));
            const real = vscode.Uri.file(path.join(dir, 'Real', 'Lesson.md'));
            const viaLink = vscode.Uri.file(path.join(dir, 'link', 'Lesson.md'));
            const root = real.path.slice(0, real.path.lastIndexOf('/Real'));
            // The repository names the real path, the workspace folder the link.
            const api = (files: vscode.Uri[]): GitApiView => ({ getRepository: () => ({ state: { indexChanges: files.map(uri => ({ uri })) } }) });
            assert.strictEqual(stagedIn(api([real]), viaLink), true, 'symlinked workspace folder');
            assert.strictEqual(stagedIn(api([viaLink]), real), true);
            if (process.platform !== 'linux') {
                assert.strictEqual(stagedIn(api([vscode.Uri.file(real.fsPath.toUpperCase())]), real), true, 'a case-insensitive file system');
            }
            // Two repositories (multi-root, a submodule): the one `getRepository` returns for the file decides.
            const inner = { state: { indexChanges: [{ uri: real }] } };
            const outer = { state: { indexChanges: [] as GitChangeView[] } };
            const both: GitApiView = { getRepository: uri => (uri.path.startsWith(`${root}/Real/`) ? inner : outer) };
            assert.strictEqual(stagedIn(both, real), true);
            assert.strictEqual(stagedIn(both, vscode.Uri.file(`${root}/Other/b.md`)), false);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('the API: the git extension of this host, or none at all, without a long wait', async function () {
        this.timeout(10000);
        const started = Date.now();
        const api = await gitApi(300);
        assert.ok(Date.now() - started < 3000);
        assert.ok(api === undefined || typeof api.getRepository === 'function');
        // A host where it is not to be had in time.
        assert.strictEqual(await gitApi(0).then(() => 'answered'), 'answered');
    });

    test('the real git extension: a file staged in a repository it opened, another not; read from `state.indexChanges`', async function () {
        this.timeout(30000);
        const api = await gitApi(5000);
        if (api === undefined) {
            return this.skip();
        }
        const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mep-git-')));
        const git = (...args: string[]) => childProcess.execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
        try {
            git('init', '-q');
            git('config', 'user.email', 'a@example.invalid');
            git('config', 'user.name', 'a');
            fs.writeFileSync(path.join(dir, 'staged.md'), 'one\n');
            fs.writeFileSync(path.join(dir, 'plain.md'), 'one\n');
            git('add', '-A');
            git('commit', '-qm', 'one');
            fs.writeFileSync(path.join(dir, 'staged.md'), 'two\n');
            fs.writeFileSync(path.join(dir, 'plain.md'), 'two\n');
            git('add', 'staged.md');
            const opened = api as unknown as { openRepository(root: vscode.Uri): Promise<unknown> };
            await opened.openRepository(vscode.Uri.file(dir));
            const repository = api.getRepository(vscode.Uri.file(path.join(dir, 'staged.md')));
            assert.ok(repository, 'the repository is open');
            await (repository as unknown as { status(): Promise<void> }).status();
            assert.strictEqual(stagedIn(api, vscode.Uri.file(path.join(dir, 'staged.md'))), true);
            assert.strictEqual(stagedIn(api, vscode.Uri.file(path.join(dir, 'plain.md'))), false);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
