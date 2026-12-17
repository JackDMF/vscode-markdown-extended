/**
 * The way into the review mode against the real workbench (1B cut 3): the
 * button a text diff's title bar shows, what a click on it brings to the
 * front, and which of the two — the page or the text diff beside — VS Code's
 * compare keys step. Only with `MEP_LIVE_WS` (`liveWorkbench.ts`); the files
 * and the git repository are the suite's own, in a folder of the workspace.
 *
 * `MEP_REVIEW_FILES` (a JSON list of `{ name, path, left, right, version? }`,
 * `path` in the workspace folder, a copy; `left`/`right` git refs) shows those
 * files' changes too, for looking at real ones: count, first hovers and a shot
 * each in `MEP_LIVE_OUT`, nothing asserted of what they say. The right side is
 * the file itself, written as `right` has it — with `version`, git's version
 * (a commit in the Timeline), or with `local`, the file against its local
 * history, both sides saved in VS Code.
 */
import * as assert from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as puppeteer from 'puppeteer';
import * as vscode from 'vscode';
import { LIVE, VISUAL_EDITOR, Workbench, clickText, closeAll, connectWorkbench, delay, frameCaret, frameHint, inWorkspace, press, textOf, until, waitFrames } from './liveWorkbench';

const OUT = process.env.MEP_LIVE_OUT;
const BUTTON = 'Show Changes in Visual Editor';
const FOLDER = 'mep-review-live';

const COMMITTED = [
    '# Garden notes', '', 'Water the plants every morning and *check* the leaves.', '', 'The shed needs a lock.', '',
    'This paragraph goes away.', '', 'Last line stays.', '',
].join('\n');
/** Three changes: a word added, `*check*` → `_check_`, a paragraph removed. */
const CHANGED = [
    '# Garden notes', '', 'Water the young plants every morning and _check_ the leaves.', '', 'The shed needs a lock.', '', 'Last line stays.', '',
].join('\n');

/** Both, with a fourth change far below: a text diff that steps to it scrolls. */
const FILLER = Array.from({ length: 80 }, (_, i) => `Filler line ${i + 1}.`).join('\n\n');
const far = (text: string, word: string) => `${text}\n${FILLER}\n\nThe ${word} end.\n`;

interface GitApi {
    openRepository(root: vscode.Uri): Promise<unknown>;
    toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
}

suite('Editor review entry, live (e2e)', function () {
    let wb: Workbench;
    let git: GitApi;
    const results: Record<string, unknown> = {};
    const note = (key: string, value: unknown) => {
        results[key] = value;
        if (OUT) {
            fs.mkdirSync(OUT, { recursive: true });
            fs.writeFileSync(path.join(OUT, 'review-live-results.json'), `${JSON.stringify(results, null, 2)}\n`);
        }
    };
    const shot = async (name: string) => {
        if (OUT) {
            await wb.page.screenshot({ path: path.join(OUT, `${name}.png`) });
        }
    };
    const folder = () => inWorkspace(FOLDER).fsPath;
    const run = (...args: string[]) => childProcess.execFileSync('git', args, { cwd: folder(), encoding: 'utf8' }).trim();
    const at = (name: string) => inWorkspace(`${FOLDER}/${name}`);

    suiteSetup(async function () {
        this.timeout(180000);
        if (!LIVE) {
            this.skip();
        }
        await vscode.extensions.getExtension('jackdmf.markdown-extended-pro')?.activate();
        fs.rmSync(folder(), { recursive: true, force: true });
        fs.mkdirSync(folder(), { recursive: true });
        run('init', '-q');
        run('config', 'user.email', 'live@example.invalid');
        run('config', 'user.name', 'live');
        const files = ['plain.md', 'open.md', 'keys.md', 'staged.md', 'saved.md', 'blank.md', 'commits.md'];
        files.forEach(name => fs.writeFileSync(path.join(folder(), name), COMMITTED));
        fs.writeFileSync(path.join(folder(), 'keys.md'), far(COMMITTED, 'old'));
        fs.writeFileSync(path.join(folder(), 'code.ts'), 'const a = 1;\n');
        run('add', '-A');
        run('commit', '-qm', 'one');
        fs.writeFileSync(path.join(folder(), 'commits.md'), CHANGED);
        fs.writeFileSync(path.join(folder(), 'added.md'), CHANGED);
        run('add', '-A');
        run('commit', '-qm', 'two');
        ['plain.md', 'open.md', 'staged.md'].forEach(name => fs.writeFileSync(path.join(folder(), name), CHANGED));
        fs.writeFileSync(path.join(folder(), 'keys.md'), far(CHANGED, 'new'));
        // A stylesheet the workspace names by a relative path, and an image beside a file: both are a version's too.
        fs.writeFileSync(path.join(folder(), 'page.css'), '.markdown-body h1 { color: rgb(1, 2, 3); }');
        fs.writeFileSync(path.join(folder(), 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
        fs.writeFileSync(path.join(folder(), 'blank.md'), COMMITTED.replace('lock.\n', 'lock.\n\n'));
        fs.writeFileSync(path.join(folder(), 'code.ts'), 'const a = 2;\n');
        run('add', 'staged.md');
        const extension = await vscode.extensions.getExtension('vscode.git')?.activate() as { getAPI(v: 1): GitApi };
        git = extension.getAPI(1);
        await git.openRepository(vscode.Uri.file(folder()));
        wb = await connectWorkbench();
        await closeAll();
    });

    suiteTeardown(async () => {
        if (LIVE) {
            await closeAll();
            fs.rmSync(folder(), { recursive: true, force: true });
            await wb?.browser.disconnect();
        }
    });

    setup(async function () {
        this.timeout(30000);
        await closeAll();
    });

    /** The button in a title bar of the workbench, where one shows. */
    const button = async () => (await wb.page.evaluateHandle(label => Array.from(document.querySelectorAll('.editor-actions a.action-label, .title-actions a.action-label'))
        .find(a => (a.getAttribute('aria-label') ?? '').startsWith(label) && (a as HTMLElement).getBoundingClientRect().width > 0) ?? null, BUTTON)).asElement() as puppeteer.ElementHandle<Element> | null;
    /** A click on it; `beside`, with the diff in the first group not in focus, whose title bar shows no buttons until it is (VS Code's). */
    const click = async (beside = false) => {
        if (beside) {
            await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
        }
        // Where it stands once it stands still: the title bar draws its buttons anew as its group takes the focus.
        let last = '';
        const box = await until(async () => {
            const now = await (await button())?.boundingBox().catch(() => null) ?? null;
            const same = now !== null && JSON.stringify(now) === last;
            last = JSON.stringify(now);
            return same && now !== null ? now : undefined;
        }, 8000);
        assert.ok(box, 'the button in the diff\'s title bar');
        await wb.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    const openChange = async (uri: vscode.Uri, options: vscode.TextDocumentShowOptions = {}, ref = '~') => {
        await vscode.commands.executeCommand('vscode.diff', git.toGitUri(uri, ref), uri, `${path.basename(uri.fsPath)} (Working Tree)`, options);
        await delay(1200);
    };
    const tabs = () => vscode.window.tabGroups.all.map(g => g.tabs.map(t => (t.input instanceof vscode.TabInputTextDiff ? 'diff'
        : t.input instanceof vscode.TabInputCustom && t.input.viewType === VISUAL_EDITOR ? 'visual' : 'other') + (t.isActive ? '*' : '')));
    const row = (frame: puppeteer.Frame) => frame.evaluate(() => {
        const bar = document.querySelector('.mep-toolbar');
        const lock = bar?.querySelector('.mep-row-lock-text') as HTMLElement | null;
        // In half the window the note is short: `2/7`, read as the whole one.
        return { note: lock && lock.offsetParent !== null ? (lock.textContent ?? '').replace(/^(\d+)\/(\d+)$/, 'Change $1 of $2') : null, description: bar?.getAttribute('aria-description') ?? null };
    });
    /** The page whose row says `said`, within 10 s. */
    const reviewing = async (said: RegExp) => {
        const [frame] = await waitFrames(wb, 1);
        const last = await until(async () => {
            const now = await row(frame);
            return now.note !== null && said.test(now.note) ? now : undefined;
        }, 10000);
        assert.ok(last, `the row says ${said}: ${JSON.stringify(await row(frame))}`);
        return { frame, ...last };
    };
    /** `texts` saved in VS Code one after the other into `file`, and the Timeline's entry of the one before the last opened: whether it is a diff. */
    const openHistoryDiff = async (file: vscode.Uri, texts: string[]) => {
        const doc = await vscode.workspace.openTextDocument(file);
        await vscode.window.showTextDocument(doc);
        // Each save is an entry of the local history, not merged into the one before (10 s by default).
        const history = vscode.workspace.getConfiguration('workbench.localHistory');
        await history.update('mergeWindow', 1, vscode.ConfigurationTarget.Global);
        for (const text of texts) {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(file, new vscode.Range(0, 0, doc.lineCount, 0), text);
            await vscode.workspace.applyEdit(edit);
            await doc.save();
            await delay(1500);
        }
        await history.update('mergeWindow', undefined, vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('timeline.focus');
        // The newest first; a file in git has its commits below them.
        const entry = await until(async () => (await wb.page.evaluateHandle(() => Array.from(document.querySelectorAll('.timeline-tree-view .monaco-list-row'))[1] ?? null))
            .asElement() as puppeteer.ElementHandle<Element> | null ?? undefined, 10000);
        await entry?.click();
        await delay(1500);
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        return input instanceof vscode.TabInputTextDiff && input.original.scheme === 'vscode-local-history';
    };
    const inView = (frame: puppeteer.Frame) => frame.evaluate(() => {
        const r = document.querySelector('[data-chg="0"]')?.getBoundingClientRect();
        return r !== undefined && r.top >= 0 && r.bottom <= window.innerHeight;
    });

    test('a git working tree diff has the button; a click: "Change 1 of 3" in view, the diff\'s tab there; typing refused; Hide: the caret at the change, typing works', async function () {
        this.timeout(120000);
        const file = at('plain.md');
        await vscode.commands.executeCommand('git.openChange', file);
        await delay(1200);
        assert.deepStrictEqual(tabs(), [['diff*']]);
        await shot('entry-diff');
        await click();
        const { frame, note: said, description } = await reviewing(/^Change 1 of 3$/);
        assert.strictEqual(said, 'Change 1 of 3');
        note('git working tree', { description, tabs: tabs() });
        assert.ok(description?.includes('Compared with plain.md (HEAD)'), description ?? '');
        assert.deepStrictEqual(tabs(), [['diff', 'visual*']]);
        assert.ok(await inView(frame), 'the first change in view');
        await shot('entry-review');
        await clickText(wb, frame, 'The shed', 3);
        await wb.page.keyboard.type('x');
        await delay(400);
        assert.strictEqual((await frameHint(frame))?.text, 'Read-only while changes are shown — "Hide changes" to edit.');
        assert.strictEqual(textOf(file), CHANGED);
        await (await frame.$('[data-lock-action="hide-changes"]'))?.click();
        await delay(400);
        assert.strictEqual((await row(frame)).note, null, 'the tools back');
        assert.ok((await frameCaret(frame)).startsWith('Water the |'), await frameCaret(frame));
        await wb.page.keyboard.type('very ');
        assert.ok(await until(() => (textOf(file)?.includes('Water the very young plants') ? true : undefined), 5000), textOf(file));
        assert.deepStrictEqual(tabs(), [['diff', 'visual*']], 'the diff\'s tab still there');
    });

    test('the Visual Editor open in the second group is the one used, its typing on the way kept', async function () {
        this.timeout(120000);
        const file = at('open.md');
        await openChange(file, { preview: false, viewColumn: vscode.ViewColumn.One });
        await vscode.commands.executeCommand('vscode.openWith', file, VISUAL_EDITOR, vscode.ViewColumn.Two);
        const [frame] = await waitFrames(wb, 1);
        await delay(1200);
        await clickText(wb, frame, 'The shed', 3);
        await wb.page.keyboard.type('ZZ');
        await click(true);
        await reviewing(/^Change 1 of 4$/);
        assert.deepStrictEqual(tabs(), [['diff*'], ['visual*']]);
        assert.strictEqual(vscode.window.tabGroups.activeTabGroup.viewColumn, 2);
        assert.ok(await until(() => (textOf(file)?.includes('ZZ') ? true : undefined), 3000), `the typing is in the file: ${textOf(file)}`);
    });

    test('Alt+F5 and Shift+Alt+F5 with the keyboard in the page step the page, not the text diff beside; from the find field too', async function () {
        this.timeout(120000);
        const file = at('keys.md');
        await openChange(file, { preview: false, viewColumn: vscode.ViewColumn.One });
        await vscode.commands.executeCommand('vscode.openWith', file, VISUAL_EDITOR, vscode.ViewColumn.Two);
        await waitFrames(wb, 1);
        await delay(1000);
        await click(true);
        const { frame } = await reviewing(/^Change 1 of 4$/);
        const diffTop = () => vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === file.toString())?.visibleRanges[0].start.line;
        assert.strictEqual(diffTop(), 0);
        const says = async (key: puppeteer.KeyInput[], wanted: string) => {
            await press(wb, 'F5', key);
            await until(async () => ((await row(frame)).note === wanted ? true : undefined), 3000);
            assert.strictEqual((await row(frame)).note, wanted, key.join('+'));
        };
        // As entered, without a click and at once: the keyboard went with the tab, and the keys are the page's before it shows its changes.
        await says(['Alt'], 'Change 2 of 4');
        await clickText(wb, frame, 'The shed', 3);
        await says(['Alt'], 'Change 3 of 4');
        await says(['Shift', 'Alt'], 'Change 2 of 4');
        await press(wb, 'f', ['Control']);
        await delay(400);
        await says(['Alt'], 'Change 3 of 4');
        await press(wb, 'Escape');
        // Two changes on in all: the text diff would stand at its third and last, far below.
        assert.strictEqual(diffTop(), 0, 'the text diff did not step');
        // Hidden, the keys are not the page's any more.
        await vscode.commands.executeCommand('markdownExtended.hideChangesInVisualEditor');
        assert.ok(await until(async () => ((await row(frame)).note === null ? true : undefined), 3000), 'hidden from the palette');
        await press(wb, 'F5', ['Alt']);
        await delay(500);
        assert.strictEqual((await row(frame)).note, null);
        // Shown again, with the keyboard in the text diff: there the keys are its own — its steps are seen here —, and the page stays.
        await click(true);
        await reviewing(/^Change 1 of 4$/);
        await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
        await delay(500);
        for (let k = 0; k < 2; k++) {
            await press(wb, 'F5', ['Alt']);
            await delay(600);
        }
        assert.ok((diffTop() ?? 0) > 50, `the text diff stepped to its last change: ${diffTop()}`);
        assert.strictEqual((await row(frame)).note, 'Change 1 of 4', 'the page stays where it is');
    });

    test('Alt+F5 in the very moment the page shows its changes steps it, twenty times over', async function () {
        this.timeout(180000);
        const file = at('keys.md');
        await openChange(file, { preview: false, viewColumn: vscode.ViewColumn.One });
        await vscode.commands.executeCommand('vscode.openWith', file, VISUAL_EDITOR, vscode.ViewColumn.Two);
        const [frame] = await waitFrames(wb, 1);
        await delay(1000);
        const lost: number[] = [];
        for (let round = 1; round <= 20; round++) {
            await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
            await delay(200);
            // The note watched frame by frame in the page, so the key comes as soon as a person could see it.
            const shown = frame.waitForFunction(() => /^(Change )?1( of |\/)4$/.test(document.querySelector('.mep-row-lock-text')?.textContent ?? ''), { polling: 'raf', timeout: 10000 });
            await vscode.commands.executeCommand('markdownExtended.showChangesInVisualEditor', file);
            await shown;
            await press(wb, 'F5', ['Alt']);
            if (await until(async () => ((await row(frame)).note === 'Change 2 of 4' ? true : undefined), 1500) !== true) {
                lost.push(round);
            }
            await vscode.commands.executeCommand('markdownExtended.hideChangesInVisualEditor');
            assert.ok(await until(async () => ((await row(frame)).note === null ? true : undefined), 3000), `hidden, round ${round}`);
        }
        assert.deepStrictEqual(lost, [], 'rounds whose key was lost');
    });

    test('a staged diff and a commit against its parent: the version read-only with its changes; after Hide its read-only note', async function () {
        this.timeout(120000);
        await vscode.commands.executeCommand('git.openChange', at('staged.md'));
        await delay(1200);
        await click();
        const { frame, description } = await reviewing(/^Change 1 of 3$/);
        note('staged', description);
        assert.ok(description?.includes('Compared with staged.md (HEAD)'), description ?? '');
        await (await frame.$('[data-lock-action="hide-changes"]'))?.click();
        assert.ok(await until(async () => (/^Read-only/.test((await row(frame)).note ?? '') ? true : undefined), 3000), JSON.stringify(await row(frame)));
        await closeAll();
        const commit = run('rev-parse', 'HEAD');
        const file = at('commits.md');
        await vscode.commands.executeCommand('vscode.diff', git.toGitUri(file, `${commit}^`), git.toGitUri(file, commit), `commits.md (${commit.slice(0, 7)}^) ↔ commits.md (${commit.slice(0, 7)})`);
        await delay(1200);
        await click();
        const second = await reviewing(/^Change 1 of 3$/);
        assert.ok(second.description?.includes(`Compared with commits.md (${commit.slice(0, 8)}^)`), second.description ?? '');
    });

    test('a staged version is drawn with the workspace\'s stylesheet and the image beside its file', async function () {
        this.timeout(120000);
        const styles = vscode.workspace.getConfiguration('markdown');
        await styles.update('styles', [`${FOLDER}/page.css`], vscode.ConfigurationTarget.Workspace);
        try {
            const file = at('pictured.md');
            fs.writeFileSync(file.fsPath, `${COMMITTED}\n![dot](dot.png)\n`);
            run('add', 'pictured.md');
            await vscode.commands.executeCommand('vscode.openWith', git.toGitUri(file, ''), VISUAL_EDITOR);
            const [frame] = await waitFrames(wb, 1);
            const look = () => frame.evaluate(() => ({
                heading: getComputedStyle(document.querySelector('.ProseMirror h1') as Element).color,
                image: (document.querySelector('.ProseMirror img[alt="dot"]') as HTMLImageElement | null)?.naturalWidth ?? null,
            }));
            await until(async () => ((await look()).image === 1 ? true : undefined), 5000);
            assert.deepStrictEqual(await look(), { heading: 'rgb(1, 2, 3)', image: 1 });
        } finally {
            await styles.update('styles', undefined, vscode.ConfigurationTarget.Workspace);
        }
    });

    test('Compare with Saved: the saved version, read though no file system is behind it', async function () {
        this.timeout(120000);
        const file = at('saved.md');
        const doc = await vscode.workspace.openTextDocument(file);
        await vscode.window.showTextDocument(doc);
        const edit = new vscode.WorkspaceEdit();
        edit.insert(file, new vscode.Position(4, 4), 'old ');
        await vscode.workspace.applyEdit(edit);
        await vscode.commands.executeCommand('workbench.files.action.compareWithSaved');
        await delay(1500);
        await click();
        const { description } = await reviewing(/^Change 1 of 1$/);
        assert.ok(description?.includes('Compared with Saved version'), description ?? '');
        assert.strictEqual(fs.readFileSync(file.fsPath, 'utf8'), COMMITTED, 'nothing saved');
    });

    test('a local history entry from the Timeline: its version', async function () {
        this.timeout(120000);
        const file = at('history.md');
        fs.writeFileSync(file.fsPath, COMMITTED);
        if (!await openHistoryDiff(file, [COMMITTED.replace('Last', 'Final'), CHANGED])) {
            await shot('entry-timeline');
            this.skip();
        }
        const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        note('local history', input instanceof vscode.TabInputTextDiff
            ? { original: input.original.scheme, modified: input.modified.scheme, label: vscode.window.tabGroups.activeTabGroup.activeTab?.label } : 'no diff');
        assert.ok(input instanceof vscode.TabInputTextDiff);
        await click();
        const { description } = await reviewing(/^(Change 1 of \d+|No changes)$/);
        note('local history review', description);
    });

    test('only a blank line more: "No visible changes"; a diff of another language has no button', async function () {
        this.timeout(120000);
        await vscode.commands.executeCommand('git.openChange', at('blank.md'));
        await delay(1200);
        await click();
        await reviewing(/^No visible changes$/);
        await closeAll();
        await vscode.commands.executeCommand('git.openChange', at('code.ts'));
        await delay(1500);
        assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTextDiff, true);
        assert.strictEqual(await button(), null);
    });

    test('no button: the multi-file diff of the repository\'s changes, and a file\'s first commit, which has no left side', async function () {
        this.timeout(60000);
        const commit = run('rev-parse', 'HEAD');
        const added = at('added.md');
        await vscode.commands.executeCommand('vscode.diff', git.toGitUri(added, `${commit}^`), git.toGitUri(added, commit), 'added.md').then(undefined, () => undefined);
        await delay(2000);
        await shot('entry-first-commit');
        assert.strictEqual(await button(), null, 'a first commit');
        await closeAll();
        await vscode.commands.executeCommand('git.viewChanges', { rootUri: vscode.Uri.file(folder()) }).then(undefined, () => undefined);
        await delay(2500);
        note('multi-diff', vscode.window.tabGroups.activeTabGroup.activeTab?.label ?? null);
        await shot('entry-multi-diff');
        assert.strictEqual(await button(), null, 'the multi-file diff');
    });

    test('a working tree diff of a file with staged changes: "(Index)", as the git extension lists it; once unstaged, "(HEAD)" again', async function () {
        this.timeout(120000);
        const file = at('open.md');
        const original = fs.readFileSync(file.fsPath, 'utf8');
        try {
            run('add', 'open.md');
            fs.writeFileSync(file.fsPath, `${original}\nA line the index does not have.\n`);
            await vscode.commands.executeCommand('git.refresh');
            await delay(1500);
            await vscode.commands.executeCommand('vscode.diff', git.toGitUri(file, '~'), file, 'open.md (Working Tree)');
            await delay(1200);
            await click();
            const staged = await reviewing(/^Change 1 of \d+$/);
            assert.ok(staged.description?.includes('Compared with open.md (Index)'), staged.description ?? '');
            // `~` of the staged file against a commit: the left side's file decides, not the right side's.
            await closeAll();
            await vscode.commands.executeCommand('vscode.diff', git.toGitUri(file, '~'), git.toGitUri(file, run('rev-parse', 'HEAD')), 'open.md (index ↔ commit)');
            await delay(1200);
            await click();
            const against = await reviewing(/^Change 1 of \d+$|^No visible changes/);
            assert.ok(against.description?.includes('Compared with open.md (Index)'), against.description ?? '');
            await closeAll();
            run('reset', '-q', 'open.md');
            await vscode.commands.executeCommand('git.refresh');
            await delay(1500);
            await vscode.commands.executeCommand('vscode.diff', git.toGitUri(file, '~'), file, 'open.md (Working Tree)');
            await delay(1200);
            await click();
            const plain = await reviewing(/^Change 1 of \d+$/);
            assert.ok(plain.description?.includes('Compared with open.md (HEAD)'), plain.description ?? '');
        } finally {
            run('reset', '-q', 'open.md');
            fs.writeFileSync(file.fsPath, original);
        }
    });

    const real = JSON.parse(process.env.MEP_REVIEW_FILES ?? '[]') as { name: string; path: string; left: string; right: string; version?: boolean; local?: boolean }[];
    for (const [i, entry] of real.entries()) {
        test(`real file ${i + 1}: its changes shown through the button`, async function () {
            this.timeout(120000);
            const file = inWorkspace(entry.path);
            const root = vscode.workspace.workspaceFolders?.[0].uri as vscode.Uri;
            await git.openRepository(root);
            const versionAt = (ref: string) => childProcess.execFileSync('git', ['show', `${ref}:${entry.path}`], { cwd: root.fsPath, encoding: 'utf8', maxBuffer: 1 << 26 });
            if (entry.local) {
                assert.ok(await openHistoryDiff(file, [versionAt(entry.left), versionAt(entry.right)]), 'a local history diff');
            } else {
                fs.writeFileSync(file.fsPath, versionAt(entry.right));
                await vscode.commands.executeCommand('vscode.diff', git.toGitUri(file, entry.left), entry.version ? git.toGitUri(file, entry.right) : file,
                    `${path.basename(file.fsPath)} (Working Tree)`, { preview: false });
            }
            await delay(1500);
            await shot(`${entry.name}-diff`);
            const started = Date.now();
            await click();
            const { frame, note: said, description } = await reviewing(/^(Change 1 of \d+|No (visible )?changes)$/);
            const entered = Date.now() - started;
            const hovers: string[] = [];
            for (let k = 0; k < 3; k++) {
                hovers.push(await frame.evaluate(n => {
                    const el = document.querySelector(`[data-chg="${n}"]`) as HTMLElement | null;
                    return el?.dataset.chgTitle ?? '';
                }, k));
            }
            await delay(600);
            await shot(`${entry.name}-review`);
            for (let k = 0; k < 2; k++) {
                await press(wb, 'F5', ['Alt']);
                await delay(400);
            }
            await shot(`${entry.name}-step`);
            note(entry.name, { note: said, description, entered, hovers, afterTwoSteps: (await row(frame)).note });
        });
    }
});
