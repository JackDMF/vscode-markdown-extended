import * as assert from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { editorPage, localResourceRoots } from '../../../src/editor/host/html';
import { InsertBlockResult, VisualEditorApi } from '../../../src/editor/host/activeEditor';
import { VISUAL_EDITOR_VIEW_TYPE } from '../../../src/editor/host/provider';
import { readOnlyOf, workingFileOf } from '../../../src/editor/host/readOnly';
import { READ_ONLY_WAIT_MS, SessionWebview, VisualEditorSession } from '../../../src/editor/host/session';
import { HostMessage, WebviewMessage } from '../../../src/editor/protocol';
import { ReadOnly, lockActionsKey, lockKey, lockOf, readOnlyLock, readOnlyReason, schemeReadOnly } from '../../../src/editor/readOnly';
import { keptReadOnly } from '../../../src/editor/verbs';

const EXTENSION_ID = 'jackdmf.markdown-extended-pro';
const SOURCE = '# Lesson\n\nFirst line of the committed text.\n\nSecond paragraph stays.\n';

/** A file system that cannot write, as git's and the Timeline's are: VS Code's `isWritableFileSystem` says `false` for its scheme. */
const READONLY_SCHEME = 'mep-readonly-test';
/** Another extension's virtual documents: a content provider, no file system — `isWritableFileSystem` says `undefined`. */
const VIRTUAL_SCHEME = 'mep-virtual-test';

class ReadonlyFiles implements vscode.FileSystemProvider {
    private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    readonly onDidChangeFile = this.changed.event;
    constructor(private readonly files: Map<string, string>) { }
    watch(): vscode.Disposable {
        return new vscode.Disposable(() => undefined);
    }
    stat(uri: vscode.Uri): vscode.FileStat {
        const text = this.files.get(uri.path);
        if (text === undefined) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: text.length };
    }
    readDirectory(): [string, vscode.FileType][] {
        return [];
    }
    createDirectory(uri: vscode.Uri): void {
        throw vscode.FileSystemError.NoPermissions(uri);
    }
    readFile(uri: vscode.Uri): Uint8Array {
        const text = this.files.get(uri.path);
        if (text === undefined) {
            throw vscode.FileSystemError.FileNotFound(uri);
        }
        return Buffer.from(text, 'utf8');
    }
    writeFile(uri: vscode.Uri): void {
        throw vscode.FileSystemError.NoPermissions(uri);
    }
    delete(uri: vscode.Uri): void {
        throw vscode.FileSystemError.NoPermissions(uri);
    }
    rename(uri: vscode.Uri): void {
        throw vscode.FileSystemError.NoPermissions(uri);
    }
}

/** A webview stand-in: records what the host posts and lets the test speak for the page. */
class FakeWebview implements SessionWebview {
    readonly posted: HostMessage[] = [];
    private readonly emitter = new vscode.EventEmitter<WebviewMessage>();
    readonly onDidReceiveMessage = this.emitter.event;
    postMessage(message: HostMessage): Thenable<boolean> {
        this.posted.push(message);
        return Promise.resolve(true);
    }
    send(message: WebviewMessage): void {
        this.emitter.fire(message);
    }
    documents(): Extract<HostMessage, { type: 'document' }>[] {
        return this.posted.filter((m): m is Extract<HostMessage, { type: 'document' }> => m.type === 'document');
    }
}

function tempMarkdown(text: string, name = `mep-read-only-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.md`): vscode.Uri {
    const file = path.join(os.tmpdir(), name);
    fs.writeFileSync(file, text, 'utf8');
    return vscode.Uri.file(file);
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function until<T>(probe: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
    const end = Date.now() + timeoutMs;
    for (;;) {
        const value = probe();
        if (value !== undefined || Date.now() > end) {
            return value;
        }
        await delay(50);
    }
}

function customTabs(uri: vscode.Uri): vscode.Tab[] {
    return vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input instanceof vscode.TabInputCustom
        && tab.input.viewType === VISUAL_EDITOR_VIEW_TYPE && tab.input.uri.toString() === uri.toString());
}

/** A session over `document` with a stand-in page, which has said `ready` and been answered. */
async function openSession(
    document: vscode.TextDocument,
    executeCommand?: (command: string, ...args: unknown[]) => Thenable<unknown>,
    readOnlyOf?: (document: vscode.TextDocument) => Promise<ReadOnly | undefined>,
) {
    const engine = buildEditorEngine(EXTENSION_ID, () => undefined);
    const webview = new FakeWebview();
    const changed = new vscode.EventEmitter<void>();
    const session = new VisualEditorSession(document, webview, {
        engine: () => engine,
        onDidChangeEngine: changed.event,
        log: () => undefined,
        ...(executeCommand ? { executeCommand: executeCommand as <T>(command: string, ...args: unknown[]) => Thenable<T> } : {}),
        ...(readOnlyOf ? { readOnlyOf } : {}),
    });
    webview.send({ type: 'ready' });
    await session.settled();
    return {
        session, webview, dispose: () => {
            session.dispose();
            changed.dispose();
        },
    };
}

/** Whether a `git` the git extension can run is on this machine. */
function gitAvailable(): boolean {
    try {
        childProcess.execFileSync('git', ['--version'], { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

/** A repository in the temp folder with `lesson.md` committed, then changed in the working tree; its folder. */
function makeRepository(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mep-read-only-git-'));
    const git = (...args: string[]) => childProcess.execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'test');
    fs.writeFileSync(path.join(dir, 'lesson.md'), SOURCE, 'utf8');
    fs.writeFileSync(path.join(dir, 'gone.md'), '# Gone\n\nCommitted, then deleted.\n', 'utf8');
    git('add', '.');
    git('commit', '-qm', 'init');
    fs.writeFileSync(path.join(dir, 'lesson.md'), SOURCE.replace('committed', 'changed'), 'utf8');
    fs.rmSync(path.join(dir, 'gone.md'));
    return dir;
}

interface GitApi {
    openRepository(root: vscode.Uri): Promise<unknown>;
    toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
}

/** The git extension's API with the repository at `dir` open in it; `undefined` where git cannot run here. */
async function gitWith(dir: string): Promise<GitApi | undefined> {
    const extension = vscode.extensions.getExtension('vscode.git');
    if (!extension || !gitAvailable()) {
        return undefined;
    }
    const exports = await extension.activate() as { getAPI(version: 1): GitApi };
    const api = exports.getAPI(1);
    const repository = await api.openRepository(vscode.Uri.file(dir));
    return repository ? api : undefined;
}

suite('Editor read-only: the rule and its words', () => {
    test('read-only is "VS Code cannot write it": a read-only file system, a scheme without one, the file\'s or the settings\' word — never untitled', () => {
        const facts = { writable: true as boolean | undefined, fileReadonly: false, bySetting: false };
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'file' }), null, 'a file VS Code writes');
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'vscode-remote' }), null, 'Remote (SSH, WSL, a container) is writable');
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'untitled', writable: undefined }), null, 'a new untitled file');
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'git', writable: false }), 'git');
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'vscode-local-history', writable: false }), 'not-writable');
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'output', writable: undefined }), 'not-writable', 'another extension\'s content');
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'file', writable: undefined }), null, 'file: is never taken for a content provider');
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'file', fileReadonly: true }), 'not-writable');
        assert.strictEqual(readOnlyReason({ ...facts, scheme: 'file', bySetting: true }), 'not-writable');
    });

    test('the scheme alone, known at once: a read-only provider and a scheme without a file system are read-only, Open file not yet offered', () => {
        assert.deepStrictEqual(schemeReadOnly('git', false), { reason: 'git', openFile: false });
        assert.deepStrictEqual(schemeReadOnly('vscode-local-history', false), { reason: 'not-writable', openFile: false });
        assert.deepStrictEqual(schemeReadOnly('mep-virtual-test', undefined), { reason: 'not-writable', openFile: false });
        assert.strictEqual(schemeReadOnly('untitled', undefined), undefined);
        assert.strictEqual(schemeReadOnly('file', undefined), undefined, 'file: never for an answer not known yet');
        assert.strictEqual(schemeReadOnly('file', true), undefined, 'the settings and permissions decide, later');
        assert.strictEqual(schemeReadOnly('vscode-remote', true), undefined);
    });

    test('the words of the sketch: a version from git with and without its file, any other read-only document', () => {
        const git = readOnlyLock({ reason: 'git', openFile: true });
        assert.strictEqual(git.full, 'Read-only · version from git');
        assert.strictEqual(git.short, 'Read-only');
        assert.strictEqual(git.spoken, 'Read-only, version from git');
        assert.strictEqual(git.refusal, 'Read-only — this is a version from git. "Open file" opens the file to edit.');
        assert.deepStrictEqual(git.actions, [{ id: 'open-file', label: 'Open file', title: 'Open the file itself in the Visual Editor to edit it', icon: 'go-to-file' }]);
        const gone = readOnlyLock({ reason: 'git', openFile: false });
        assert.strictEqual(gone.full, 'Read-only · version from git');
        assert.strictEqual(gone.refusal, 'Read-only — this is a version from git.');
        assert.deepStrictEqual(gone.actions, []);
        const other = readOnlyLock({ reason: 'not-writable', openFile: false });
        assert.strictEqual(other.full, 'Read-only · VS Code can\'t save this file');
        assert.strictEqual(other.short, 'Read-only');
        assert.strictEqual(other.refusal, 'Read-only — VS Code can\'t save changes to this file.');
        assert.deepStrictEqual(other.actions, []);
    });

    test('the page\'s lock is a query over what holds it: read-only alone is the read-only lock; nothing holding it, none', () => {
        const readOnly: ReadOnly = { reason: 'git', openFile: true };
        assert.deepStrictEqual(lockOf(readOnly, null), readOnlyLock(readOnly));
        assert.strictEqual(lockOf(undefined, null), null);
        // The same words from a new object are the same lock: the page draws it once.
        assert.strictEqual(lockKey(lockOf(readOnly, null)), lockKey(readOnlyLock(readOnly)));
        assert.notStrictEqual(lockKey(lockOf(readOnly, null)), lockKey(lockOf({ reason: 'git', openFile: false }, null)));
        assert.strictEqual(lockKey(null), '');
    });

    test('the row draws the lock\'s buttons anew only for other buttons, not for another lock object with the same', () => {
        const git = readOnlyLock({ reason: 'git', openFile: true });
        assert.strictEqual(lockActionsKey(git.actions), lockActionsKey(readOnlyLock({ reason: 'git', openFile: true }).actions));
        assert.strictEqual(lockActionsKey([]), '');
        assert.notStrictEqual(lockActionsKey(git.actions), lockActionsKey([{ ...git.actions[0], label: 'Open' }]));
        assert.notStrictEqual(lockActionsKey(git.actions), lockActionsKey([{ ...git.actions[0], iconOnly: true }]));
    });

    test('a bar keeps the verbs that change nothing and other extensions\' lenses; everything else goes', () => {
        const kept = ['open-link', 'open-image', 'open-snippet', 'show-in-text-editor', 'go-to-footnote', 'back-to-reference', 'lens:3', 'lens:text-0', 'lens-overflow'];
        const gone = ['edit-link', 'remove-link', 'edit-source', 'delete-block', 'block-attributes', 'crumb-block', 'language', 'row', 'code-action:2', 'sort-footnotes', 'convert-note', 'change-type'];
        assert.deepStrictEqual(kept.filter(id => !keptReadOnly({ id })), []);
        assert.deepStrictEqual(gone.filter(id => keptReadOnly({ id })), []);
    });

    test('the file a git: uri is a version of: the path its query names, else its own path', () => {
        const file = vscode.Uri.file(path.join(os.tmpdir(), 'a b', 'lesson.md'));
        const git = file.with({ scheme: 'git', path: `${file.path}.git`, query: JSON.stringify({ path: file.fsPath, ref: 'HEAD' }) });
        assert.strictEqual(workingFileOf(git)?.toString(), file.toString());
        assert.strictEqual(workingFileOf(file.with({ scheme: 'git', query: 'not json' }))?.toString(), file.toString());
        assert.strictEqual(workingFileOf(file), undefined);
    });
});

suite('Editor read-only: a version from git looks as its file', () => {
    const dir = path.join(os.tmpdir(), `mep-git-look-${process.pid}-${Date.now()}`);
    const file = vscode.Uri.file(path.join(dir, 'notes', 'lesson.md'));
    const version = file.with({ scheme: 'git', query: JSON.stringify({ path: file.fsPath, ref: 'HEAD' }) });
    const asWebviewUri = (uri: vscode.Uri) => vscode.Uri.parse(`https://${uri.scheme}.webview.test${uri.path}`);

    suiteSetup(() => {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'page.css'), '.mep-test-sheet { color: teal; }');
    });
    suiteTeardown(() => fs.rmSync(dir, { recursive: true, force: true }));
    teardown(() => sinon.restore());

    test('a relative markdown.styles entry is the workspace folder\'s: the version is drawn with it, as the file is', () => {
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension);
        const folder = { uri: vscode.Uri.file(dir), name: 'garden', index: 0 };
        // As VS Code: a `git:` uri is in no workspace folder.
        sinon.stub(vscode.workspace, 'getWorkspaceFolder').callsFake(uri => (uri.scheme === 'file' && uri.path.startsWith(folder.uri.path) ? folder : undefined));
        const real = vscode.workspace.getConfiguration;
        sinon.stub(vscode.workspace, 'getConfiguration').callsFake((section, scope) => (section === 'markdown' && (scope as vscode.Uri | undefined)?.toString() === folder.uri.toString()
            ? { inspect: () => ({ key: 'styles', workspaceFolderValue: ['page.css'] }) } as unknown as vscode.WorkspaceConfiguration
            : real.call(vscode.workspace, section, scope)));
        const webview = { cspSource: 'https://webview.test', asWebviewUri } as unknown as vscode.Webview;
        for (const uri of [file, version]) {
            assert.ok(editorPage(webview, extension.extensionUri, uri).includes('<!-- page.css -->'), uri.scheme);
        }
    });

    test('its images are those beside its file, from a folder the webview may read', async function () {
        this.timeout(10000);
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension);
        assert.ok(localResourceRoots(extension.extensionUri, version).map(r => r.toString()).includes(vscode.Uri.joinPath(file, '..').toString()));
        const webview = new FakeWebview();
        const engine = buildEditorEngine(EXTENSION_ID, () => undefined);
        const changed = new vscode.EventEmitter<void>();
        const document = { uri: version, languageId: 'markdown', version: 1, getText: () => SOURCE } as unknown as vscode.TextDocument;
        const session = new VisualEditorSession(document, Object.assign(webview, { asWebviewUri }), { engine: () => engine, onDidChangeEngine: changed.event, log: () => undefined });
        try {
            webview.send({ type: 'resolveImages', requestId: 1, srcs: ['plan.png'] });
            const answer = await until(() => webview.posted.find((m): m is Extract<HostMessage, { type: 'imagesResolved' }> => m.type === 'imagesResolved'), 3000);
            assert.deepStrictEqual(answer?.sources, { 'plan.png': asWebviewUri(vscode.Uri.joinPath(file, '..', 'plan.png')).toString() });
        } finally {
            session.dispose();
            changed.dispose();
        }
    });
});

suite('Editor read-only: what VS Code can write', () => {
    const files = new Map<string, string>([['/lesson.md', SOURCE]]);
    let registrations: vscode.Disposable[] = [];

    suiteSetup(() => {
        registrations = [
            vscode.workspace.registerFileSystemProvider(READONLY_SCHEME, new ReadonlyFiles(files), { isReadonly: true }),
            vscode.workspace.registerTextDocumentContentProvider(VIRTUAL_SCHEME, { provideTextDocumentContent: () => SOURCE }),
        ];
    });

    suiteTeardown(() => registrations.forEach(r => r.dispose()));

    test('a file and a new untitled file are writable; a read-only file system and a content provider\'s document are not', async function () {
        this.timeout(20000);
        const file = tempMarkdown(SOURCE);
        try {
            assert.strictEqual(await readOnlyOf(await vscode.workspace.openTextDocument(file)), undefined, 'file:');
            // Empty, so it is not dirty: nothing is left to ask about when the test VS Code closes.
            const untitled = await vscode.workspace.openTextDocument({ language: 'markdown', content: '' });
            assert.strictEqual(untitled.uri.scheme, 'untitled');
            assert.strictEqual(await readOnlyOf(untitled), undefined, 'untitled:');
            const readonly = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: READONLY_SCHEME, path: '/lesson.md' }));
            assert.deepStrictEqual(await readOnlyOf(readonly), { reason: 'not-writable', openFile: false });
            const virtual = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: VIRTUAL_SCHEME, path: '/lesson.md' }));
            assert.deepStrictEqual(await readOnlyOf(virtual), { reason: 'not-writable', openFile: false });
        } finally {
            fs.rmSync(file.fsPath, { force: true });
        }
    });

    test('files.readonlyInclude makes a file read-only, files.readonlyExclude takes it back; readonlyFromPermissions reads the write bit', async function () {
        this.timeout(20000);
        const file = tempMarkdown(SOURCE, `mep-ro-setting-${process.pid}-${Date.now()}.md`);
        const files = vscode.workspace.getConfiguration('files');
        try {
            const document = await vscode.workspace.openTextDocument(file);
            await files.update('readonlyInclude', { '**/mep-ro-setting-*.md': true }, vscode.ConfigurationTarget.Global);
            assert.deepStrictEqual(await readOnlyOf(document), { reason: 'not-writable', openFile: false }, 'included');
            await files.update('readonlyExclude', { [`**/${path.basename(file.fsPath)}`]: true }, vscode.ConfigurationTarget.Global);
            assert.strictEqual(await readOnlyOf(document), undefined, 'excluded again');
            await files.update('readonlyInclude', { '**/mep-ro-setting-*.md': false }, vscode.ConfigurationTarget.Global);
            await files.update('readonlyExclude', undefined, vscode.ConfigurationTarget.Global);
            assert.strictEqual(await readOnlyOf(document), undefined, 'a pattern set to false includes nothing');
            if (process.platform !== 'win32') {
                fs.chmodSync(file.fsPath, 0o444);
                assert.strictEqual(await readOnlyOf(document), undefined, 'a locked file is writable to VS Code unless the setting says otherwise');
                await files.update('readonlyFromPermissions', true, vscode.ConfigurationTarget.Global);
                assert.deepStrictEqual(await readOnlyOf(document), { reason: 'not-writable', openFile: false }, 'locked, with readonlyFromPermissions');
                // As VS Code decides: where readonlyInclude matches, readonlyExclude alone decides — the permissions are not asked.
                await files.update('readonlyInclude', { '**/mep-ro-setting-*.md': true }, vscode.ConfigurationTarget.Global);
                await files.update('readonlyExclude', { [`**/${path.basename(file.fsPath)}`]: true }, vscode.ConfigurationTarget.Global);
                assert.strictEqual(await readOnlyOf(document), undefined, 'included and excluded: writable, locked or not');
            }
        } finally {
            await files.update('readonlyInclude', undefined, vscode.ConfigurationTarget.Global);
            await files.update('readonlyExclude', undefined, vscode.ConfigurationTarget.Global);
            await files.update('readonlyFromPermissions', undefined, vscode.ConfigurationTarget.Global);
            fs.chmodSync(file.fsPath, 0o644);
            fs.rmSync(file.fsPath, { force: true });
        }
    });

    test('a version from git is read-only with "Open file" while its file exists, without it once the file is gone', async function () {
        this.timeout(60000);
        const dir = makeRepository();
        try {
            const git = await gitWith(dir);
            if (!git) {
                this.skip();
            }
            const lesson = vscode.Uri.file(path.join(dir, 'lesson.md'));
            const version = await vscode.workspace.openTextDocument(git.toGitUri(lesson, 'HEAD'));
            assert.strictEqual(version.getText(), SOURCE, 'the committed text');
            assert.deepStrictEqual(await readOnlyOf(version), { reason: 'git', openFile: true });
            const gone = await vscode.workspace.openTextDocument(git.toGitUri(vscode.Uri.file(path.join(dir, 'gone.md')), 'HEAD'));
            assert.deepStrictEqual(await readOnlyOf(gone), { reason: 'git', openFile: false });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

suite('Editor read-only: the session writes nothing', () => {
    const files = new Map<string, string>([['/lesson.md', SOURCE]]);
    let registration: vscode.Disposable | undefined;
    let document: vscode.TextDocument;

    suiteSetup(async () => {
        registration = vscode.workspace.registerFileSystemProvider(READONLY_SCHEME, new ReadonlyFiles(files), { isReadonly: true });
        document = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: READONLY_SCHEME, path: '/lesson.md' }));
    });

    suiteTeardown(() => registration?.dispose());

    test('the document is posted with readOnly; a file and an untitled file without it', async function () {
        this.timeout(20000);
        const opened = await openSession(document);
        const file = tempMarkdown(SOURCE);
        try {
            const expected: ReadOnly = { reason: 'not-writable', openFile: false };
            assert.deepStrictEqual(opened.webview.documents()[0]?.readOnly, expected);
            const plain = await openSession(await vscode.workspace.openTextDocument(file));
            const untitled = await openSession(await vscode.workspace.openTextDocument({ language: 'markdown', content: '' }));
            try {
                assert.ok(plain.webview.documents()[0], 'a document for the file');
                assert.strictEqual(plain.webview.documents()[0].readOnly, undefined);
                assert.ok(untitled.webview.documents()[0], 'a document for the untitled file');
                assert.strictEqual(untitled.webview.documents()[0].readOnly, undefined);
            } finally {
                plain.dispose();
                untitled.dispose();
            }
        } finally {
            opened.dispose();
            fs.rmSync(file.fsPath, { force: true });
        }
    });

    test('a change to files.readonlyInclude is shown at once: the open file turns read-only, and writable again', async function () {
        this.timeout(20000);
        const file = tempMarkdown(SOURCE, `mep-ro-live-${process.pid}-${Date.now()}.md`);
        const files = vscode.workspace.getConfiguration('files');
        const opened = await openSession(await vscode.workspace.openTextDocument(file));
        try {
            assert.strictEqual(opened.webview.documents()[0]?.readOnly, undefined, 'writable at first');
            await files.update('readonlyInclude', { '**/mep-ro-live-*.md': true }, vscode.ConfigurationTarget.Global);
            const locked = await until(() => opened.webview.documents()[1], 5000);
            assert.deepStrictEqual(locked?.readOnly, { reason: 'not-writable', openFile: false }, 'a document with readOnly');
            await files.update('readonlyInclude', undefined, vscode.ConfigurationTarget.Global);
            const unlocked = await until(() => opened.webview.documents()[2], 5000);
            assert.ok(unlocked, 'a document again');
            assert.strictEqual(unlocked.readOnly, undefined, 'without readOnly');
            await opened.session.settled();
            assert.strictEqual(opened.webview.documents().length, 3, 'one document per change, none more');
        } finally {
            opened.dispose();
            await files.update('readonlyInclude', undefined, vscode.ConfigurationTarget.Global);
            fs.rmSync(file.fsPath, { force: true });
        }
    });

    test('an answer that does not come (a share gone offline) keeps the page from staying blank; when it comes late it is shown', async function () {
        this.timeout(20000);
        let answer: (readOnly: ReadOnly | undefined) => void = () => undefined;
        const asked = new Promise<ReadOnly | undefined>(resolve => {
            answer = resolve;
        });
        const file = tempMarkdown(SOURCE);
        const started = Date.now();
        // Asked once when the session starts and once for `ready`: both wait on the same answer.
        const opened = await openSession(await vscode.workspace.openTextDocument(file), undefined, () => asked);
        try {
            const [first] = opened.webview.documents();
            assert.ok(first, 'a document without the answer');
            assert.strictEqual(first.readOnly, undefined, 'writable, as a fact that cannot be read counts');
            assert.ok(Date.now() - started < READ_ONLY_WAIT_MS + 3000, 'within the wait');
            answer({ reason: 'not-writable', openFile: false });
            const late = await until(() => opened.webview.documents()[1], 5000);
            assert.deepStrictEqual(late?.readOnly, { reason: 'not-writable', openFile: false }, 'the late answer shown with a document of its own');
        } finally {
            opened.dispose();
            fs.rmSync(file.fsPath, { force: true });
        }
    });

    test('on a read-only provider whose whole answer is late, the scheme decides at once: an edit and an insertion in the wait are refused', async function () {
        this.timeout(20000);
        let answer: (readOnly: ReadOnly | undefined) => void = () => undefined;
        const asked = new Promise<ReadOnly | undefined>(resolve => {
            answer = resolve;
        });
        const opened = await openSession(document, undefined, () => asked);
        try {
            const [first] = opened.webview.documents();
            assert.ok(first, 'a document past the wait');
            opened.webview.send({ type: 'edit', text: SOURCE.replace('committed', 'coZZmmitted'), baseVersion: first.version });
            await opened.session.settled();
            const written = document.getText();
            assert.strictEqual(document.getText(), SOURCE, 'the edit not written');
            assert.strictEqual(document.isDirty, false);
            assert.deepStrictEqual(await opened.session.insertBlock('> ## Römer 12:2 {.nwtsty}\n> Text'), { inserted: false, reason: 'read-only' });
            assert.strictEqual(document.getText(), written, 'the block not written');
            assert.deepStrictEqual(first.readOnly, { reason: 'not-writable', openFile: false }, 'the page told: read-only by its scheme, before the whole answer');
            answer({ reason: 'not-writable', openFile: false });
            await delay(50);
            await opened.session.settled();
            assert.strictEqual(document.getText(), SOURCE);
        } finally {
            opened.dispose();
        }
    });

    test('a session closed while its answer is still on its way leaves nothing waiting: insertBlock answers closed at once', async function () {
        this.timeout(20000);
        const file = tempMarkdown(SOURCE);
        let calls = 0;
        const never = new Promise<ReadOnly | undefined>(() => undefined);
        const opened = await openSession(await vscode.workspace.openTextDocument(file), undefined, () => (calls++ === 0 ? Promise.resolve(undefined) : never));
        try {
            // A setting change reads again, and that answer never comes.
            await vscode.workspace.getConfiguration('files').update('readonlyInclude', { '**/mep-never-*.md': true }, vscode.ConfigurationTarget.Global);
            const result = opened.session.insertBlock('Block.');
            // The insertion in the queue, waiting on that answer; then the session goes.
            await delay(150);
            opened.dispose();
            // Well before the wait would end by itself.
            const settled = await Promise.race([result, delay(READ_ONLY_WAIT_MS / 3).then(() => 'still waiting' as const)]);
            assert.deepStrictEqual(settled, { inserted: false, reason: 'closed' }, 'answered at once');
        } finally {
            opened.dispose();
            await vscode.workspace.getConfiguration('files').update('readonlyInclude', undefined, vscode.ConfigurationTarget.Global);
            fs.rmSync(file.fsPath, { force: true });
        }
    });

    test('an edit from the page is not written — not even in memory — and the page is shown the document again', async function () {
        this.timeout(20000);
        const opened = await openSession(document);
        try {
            const [first] = opened.webview.documents();
            opened.webview.send({ type: 'edit', text: SOURCE.replace('committed', 'coZZmmitted'), baseVersion: first.version });
            await opened.session.settled();
            assert.strictEqual(document.getText(), SOURCE);
            assert.strictEqual(document.isDirty, false);
            const docs = opened.webview.documents();
            assert.strictEqual(docs.length, 2, 'shown the document again');
            assert.ok(docs[1].readOnly, 'still read-only');
        } finally {
            opened.dispose();
        }
    });

    test('insertBlock is refused with read-only, nothing written and nothing asked of the page', async function () {
        this.timeout(20000);
        const opened = await openSession(document);
        try {
            const result: InsertBlockResult = await opened.session.insertBlock('> ## Römer 12:2 {.nwtsty}\n> Text');
            assert.deepStrictEqual(result, { inserted: false, reason: 'read-only' });
            assert.strictEqual(document.getText(), SOURCE);
            assert.ok(!opened.webview.posted.some(m => m.type === 'insertBlock'), 'the page was not asked');
        } finally {
            opened.dispose();
        }
    });

    test('requests that would write are answered with nothing: code actions, quick fixes, completion, includes, files', async function () {
        this.timeout(20000);
        const opened = await openSession(document);
        try {
            const version = opened.webview.documents()[0].version;
            const at = { line: 2, character: 3 };
            opened.webview.send({ type: 'actionsFor', requestId: 1, blockIndex: 1, blocks: 3 });
            opened.webview.send({ type: 'quickFixesFor', requestId: 2, baseVersion: version, range: { start: at, end: at } });
            opened.webview.send({ type: 'complete', requestId: 3, baseVersion: version, position: at });
            opened.webview.send({ type: 'applyCompletion', requestId: 4, index: 0, baseVersion: version, position: at });
            opened.webview.send({ type: 'pickInclude', requestId: 5 });
            opened.webview.send({ type: 'saveImage', requestId: 6, bytes: Buffer.from('png').toString('base64'), suggestedName: 'shot.png' });
            opened.webview.send({ type: 'insertFiles', requestId: 7, uris: [vscode.Uri.file(os.tmpdir()).toString()] });
            await opened.session.settled();
            await delay(200);
            const answer = (type: string) => opened.webview.posted.find(m => m.type === type) as Record<string, unknown> | undefined;
            assert.deepStrictEqual(answer('actions')?.items, []);
            assert.deepStrictEqual(answer('quickFixes')?.items, []);
            assert.deepStrictEqual(answer('completions')?.items, []);
            assert.strictEqual(answer('completionApplied')?.caret, null);
            assert.strictEqual(answer('includeChosen')?.insert, undefined);
            assert.deepStrictEqual(opened.webview.posted.filter(m => m.type === 'filesChosen').map(m => (m as { files: unknown[] }).files), [[], []]);
            assert.strictEqual(document.getText(), SOURCE);
        } finally {
            opened.dispose();
        }
    });
});

suite('Editor read-only: Open file and the API, in the real editor', () => {
    test('a git: version opened in the Visual Editor refuses insertBlock (read-only); an untitled file and a file take it', async function () {
        this.timeout(90000);
        const extension = vscode.extensions.getExtension(EXTENSION_ID);
        assert.ok(extension);
        const api = (await extension.activate() as { visualEditor: VisualEditorApi }).visualEditor;
        const dir = makeRepository();
        const file = tempMarkdown(SOURCE);
        /** `insertBlock` until the page it goes to has its document (the page loads meanwhile). */
        const insert = async (uri: vscode.Uri, markdown: string): Promise<InsertBlockResult> => {
            let result: InsertBlockResult = { inserted: false, reason: 'no-editor' };
            for (const end = Date.now() + 15000; 'reason' in result && (result.reason === 'error-state' || result.reason === 'no-editor') && Date.now() < end; await delay(150)) {
                result = await api.insertBlock(uri, markdown);
            }
            return result;
        };
        const opened: vscode.Uri[] = [];
        try {
            const git = await gitWith(dir);
            if (!git) {
                this.skip();
            }
            const lesson = vscode.Uri.file(path.join(dir, 'lesson.md'));
            const version = git.toGitUri(lesson, 'HEAD');
            await vscode.commands.executeCommand('vscode.openWith', version, VISUAL_EDITOR_VIEW_TYPE);
            opened.push(version);
            assert.ok(await until(() => customTabs(version)[0], 10000), 'the version in a Visual Editor tab');
            assert.deepStrictEqual(await insert(version, '> Quote'), { inserted: false, reason: 'read-only' });
            const text = vscode.workspace.textDocuments.find(d => d.uri.toString() === version.toString());
            assert.strictEqual(text?.getText(), SOURCE, 'the version untouched');
            assert.strictEqual(text?.isDirty, false);

            const untitled = await vscode.workspace.openTextDocument({ language: 'markdown', content: '' });
            await vscode.commands.executeCommand('vscode.openWith', untitled.uri, VISUAL_EDITOR_VIEW_TYPE);
            opened.push(untitled.uri);
            assert.deepStrictEqual(await insert(untitled.uri, '> Quote'), { inserted: true }, 'untitled stays editable');
            assert.ok(untitled.getText().includes('> Quote'), untitled.getText());
            // Reverted and closed in front, so no "save?" waits at the end.
            await vscode.commands.executeCommand('vscode.openWith', untitled.uri, VISUAL_EDITOR_VIEW_TYPE);
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');

            await vscode.commands.executeCommand('vscode.openWith', file, VISUAL_EDITOR_VIEW_TYPE);
            opened.push(file);
            assert.deepStrictEqual(await insert(file, '> Quote'), { inserted: true }, 'a file stays editable');
            const plain = vscode.workspace.textDocuments.find(d => d.uri.toString() === file.toString());
            assert.ok(plain?.getText().includes('\n\n> Quote\n'), plain?.getText());
            assert.ok(await plain?.save());
        } finally {
            for (const uri of opened) {
                for (const tab of customTabs(uri)) {
                    await vscode.window.tabGroups.close(tab, true);
                }
            }
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            fs.rmSync(dir, { recursive: true, force: true });
            fs.rmSync(file.fsPath, { force: true });
        }
    });

    test('Open file opens the file the version belongs to in the Visual Editor, in the version\'s group; an open Visual Editor of it is brought to the front where it is', async function () {
        this.timeout(60000);
        const dir = makeRepository();
        const calls: unknown[][] = [];
        try {
            const git = await gitWith(dir);
            if (!git) {
                this.skip();
            }
            const lesson = vscode.Uri.file(path.join(dir, 'lesson.md'));
            const version = await vscode.workspace.openTextDocument(git.toGitUri(lesson, 'HEAD'));
            const opened = await openSession(version, (command, ...args) => {
                calls.push([command, ...args]);
                return Promise.resolve(undefined);
            });
            try {
                assert.deepStrictEqual(opened.webview.documents()[0]?.readOnly, { reason: 'git', openFile: true });
                opened.webview.send({ type: 'openFile' });
                await until(() => (calls.length > 0 ? true : undefined), 5000);
                const [command, target, viewType, options] = calls[0] as [string, vscode.Uri, string, { viewColumn: unknown; preview: boolean }];
                assert.strictEqual(command, 'vscode.openWith');
                assert.strictEqual(target.toString(), lesson.toString());
                assert.strictEqual(viewType, VISUAL_EDITOR_VIEW_TYPE);
                assert.strictEqual(options.preview, false);

                // The file opened in the Visual Editor in the second group: Open file brings that tab forward there.
                await vscode.commands.executeCommand('vscode.openWith', lesson, VISUAL_EDITOR_VIEW_TYPE, vscode.ViewColumn.Two);
                assert.ok(await until(() => customTabs(lesson)[0], 10000));
                calls.length = 0;
                opened.webview.send({ type: 'openFile' });
                await until(() => (calls.length > 0 ? true : undefined), 5000);
                assert.strictEqual((calls[0][3] as { viewColumn: unknown }).viewColumn, vscode.ViewColumn.Two);
            } finally {
                opened.dispose();
            }
        } finally {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
