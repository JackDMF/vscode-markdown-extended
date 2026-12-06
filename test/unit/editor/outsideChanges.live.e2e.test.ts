/**
 * 3A against the real workbench (sketch `roadmap-1-outside-changes-sketch.md`,
 * section 5): Ctrl+Z in the Visual Editor does what Ctrl+Z in a text editor of
 * the same file would do — a replace from the search view or a text editor
 * beside, another writer's change, the page's own typing, in the order they
 * came — and Edit › Undo in the menu bar does what the key does.
 *
 * Only with `MEP_LIVE_WS` (`liveWorkbench.ts`): real keys and clicks through
 * the Chrome DevTools Protocol, the state read through the extension API and
 * the page's DOM. The workspace holds `u1.md`… with `SOURCE` in each, made by
 * the run script; each test takes a file of its own.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    LIVE, VISUAL_EDITOR, Workbench, clickText, closeAll, connectWorkbench, delay, frameCaret, frameHint, inWorkspace, menuEntry, pageText, press,
    replaceInSearchView, replaceInTextEditor, textOf, until, waitFrames, workbenchDialogs,
} from './liveWorkbench';
import { MOD, REDO, UNDO } from './pageHarness';

const SOURCE = '# Undo\n\nLine one alpha.\n\nLine two alpha again.\n';
const OMEGA = SOURCE.replace(/alpha/g, 'omega');
const OUT = process.env.MEP_LIVE_OUT;

suite('Editor changes from outside and one undo, live (e2e)', function () {
    let wb: Workbench;
    const results: Record<string, unknown> = {};
    const note = (key: string, value: unknown) => {
        results[key] = value;
        if (OUT) {
            fs.mkdirSync(OUT, { recursive: true });
            fs.writeFileSync(path.join(OUT, 'live-results.json'), `${JSON.stringify(results, null, 2)}\n`);
        }
    };
    const shot = async (name: string) => {
        if (OUT) {
            await wb.page.screenshot({ path: path.join(OUT, name) as `${string}.png` });
        }
    };

    suiteSetup(async function () {
        this.timeout(120000);
        if (!LIVE) {
            this.skip();
        }
        await vscode.extensions.getExtension('jackdmf.markdown-extended-pro')?.activate();
        wb = await connectWorkbench();
        await closeAll();
    });

    suiteTeardown(async () => {
        if (LIVE) {
            await closeAll();
            await wb?.browser.disconnect();
        }
    });

    const undoKey = () => press(wb, 'z', [MOD]);
    const redoKey = () => (process.platform === 'win32' ? press(wb, 'y', [MOD]) : press(wb, 'z', [MOD, 'Shift']));

    /** `uri` in the Visual Editor, its page's frame, and its document. */
    const openPage = async (name: string) => {
        const uri = inWorkspace(name);
        await vscode.commands.executeCommand('vscode.openWith', uri, VISUAL_EDITOR);
        const [frame] = await waitFrames(wb, 1);
        const doc = await vscode.workspace.openTextDocument(uri);
        await delay(800);
        return { uri, frame, doc };
    };

    /** The document holding `text`, within 5 s; the text it holds. */
    const holds = async (doc: vscode.TextDocument, text: string) => (await until(() => (doc.getText() === text ? true : undefined), 5000)) === true;

    test('acceptance 1: Replace All in the search view, then Ctrl+Z in the page: "alpha" back, the caret at it, the hint; the redo key: "omega" again', async function () {
        this.timeout(120000);
        const { frame, doc } = await openPage('u1.md');
        await replaceInSearchView('alpha', 'omega', 'u1.md');
        await press(wb, 'Enter');
        assert.ok(await holds(doc, OMEGA), `replaced: ${JSON.stringify(doc.getText())}`);
        await until(async () => ((await pageText(frame)).includes('omega') ? true : undefined), 5000);
        await clickText(wb, frame, 'Undo', 1);
        assert.strictEqual(await frameHint(frame), null, 'a replace made in the search view is told nothing when Daniel comes back');
        await undoKey();
        assert.ok(await holds(doc, SOURCE), `Ctrl+Z took the replace back: ${JSON.stringify(doc.getText())}`);
        await until(async () => ((await pageText(frame)).includes('alpha') ? true : undefined), 5000);
        await delay(300);
        const undone = { hint: await frameHint(frame), caret: await frameCaret(frame), page: await pageText(frame) };
        note('1.undone', undone);
        await shot('live-1-undone.png');
        assert.deepStrictEqual(undone.hint, { text: `Outside change undone — ${REDO} redoes`, tone: 'neutral' });
        assert.strictEqual(undone.caret, 'Line one alpha|.');
        await redoKey();
        assert.ok(await holds(doc, OMEGA), `the redo key brought it again: ${JSON.stringify(doc.getText())}`);
        await delay(500);
        note('1.redone', { hint: await frameHint(frame), page: await pageText(frame) });
        assert.deepStrictEqual(await frameHint(frame), { text: `Outside change redone — ${UNDO} undoes`, tone: 'neutral' });
        await closeAll();
    });

    test('acceptance 2: "Q" typed, a word of that paragraph replaced in the text editor beside; Ctrl+Z twice in the page: first the replace, then "Q"', async function () {
        this.timeout(120000);
        const { uri, frame, doc } = await openPage('u2.md');
        await clickText(wb, frame, 'Line one', 0);
        await wb.page.keyboard.type('Q');
        const typed = SOURCE.replace('Line one', 'QLine one');
        assert.ok(await holds(doc, typed));
        await replaceInTextEditor(doc, vscode.ViewColumn.Two, 'alpha', 'omega');
        assert.ok(await holds(doc, typed.replace(/alpha/g, 'omega')));
        const [page] = await waitFrames(wb, 1);
        await until(async () => ((await pageText(page)).includes('omega') ? true : undefined), 5000);
        await clickText(wb, page, 'two', 1);
        await undoKey();
        assert.ok(await holds(doc, typed), `first Ctrl+Z: the replace went: ${JSON.stringify(textOf(uri))}`);
        await delay(600);
        assert.strictEqual(doc.getText(), typed, 'one Ctrl+Z, one step: "Q" still there');
        await undoKey();
        assert.ok(await holds(doc, SOURCE), `second Ctrl+Z: "Q" went: ${JSON.stringify(textOf(uri))}`);
        await delay(600);
        note('2.page', await pageText(page));
        assert.ok(!(await pageText(page)).includes('QLine'));
        await closeAll();
    });

    test('acceptance 3: Replace All across two files, Ctrl+Z in the page of one: whatever VS Code asks, the page shows the file\'s text', async function () {
        this.timeout(120000);
        const { frame, doc } = await openPage('m1.md');
        await replaceInSearchView('alpha', 'omega', 'm*.md');
        await press(wb, 'Enter');
        assert.ok(await holds(doc, OMEGA));
        await until(async () => ((await pageText(frame)).includes('omega') ? true : undefined), 5000);
        await clickText(wb, frame, 'Undo', 1);
        await undoKey();
        await delay(1200);
        const asked = await workbenchDialogs(wb);
        note('3.dialogs', asked);
        await shot('live-3-after-undo.png');
        if (asked.dialogs.length > 0) {
            // VS Code's own question; mep words nothing there. Either answer: the page shows the file.
            await press(wb, 'Enter');
            await delay(1200);
        }
        const other = textOf(inWorkspace('m2.md')) ?? fs.readFileSync(inWorkspace('m2.md').fsPath, 'utf8');
        note('3.after', { m1: doc.getText(), m2: other, page: await pageText(frame) });
        assert.strictEqual((await pageText(frame)).includes('alpha'), doc.getText().includes('alpha'), 'the page shows what the file holds');
        await closeAll();
    });

    test('acceptance 4: Edit › Undo in the menu bar is VS Code\'s own undo — it takes back the page\'s typing and another writer\'s replace, and the page says nothing', async function () {
        this.timeout(120000);
        const { frame, doc } = await openPage('u4.md');
        await clickText(wb, frame, 'Line one', 0);
        await wb.page.keyboard.type('Q');
        assert.ok(await holds(doc, SOURCE.replace('Line one', 'QLine one')));
        assert.ok(await menuEntry(wb, 'Edit', 'Undo'), 'the Edit menu has Undo');
        assert.ok(await holds(doc, SOURCE), `Edit › Undo took the typing back: ${JSON.stringify(doc.getText())}`);
        await until(async () => (!(await pageText(frame)).includes('QLine') ? true : undefined), 5000);
        assert.strictEqual(await frameHint(frame), null, 'the page\'s own typing, taken back: no hint');
        await replaceInTextEditor(doc, vscode.ViewColumn.Two, 'alpha', 'omega');
        const [page] = await waitFrames(wb, 1);
        await until(async () => ((await pageText(page)).includes('omega') ? true : undefined), 5000);
        await clickText(wb, page, 'two', 1);
        assert.ok(await menuEntry(wb, 'Edit', 'Undo'));
        assert.ok(await holds(doc, SOURCE), `Edit › Undo took the replace back: ${JSON.stringify(doc.getText())}`);
        await delay(500);
        const afterMenu = { hint: await frameHint(page), page: await pageText(page) };
        note('4.afterMenuUndo', afterMenu);
        // Daniel 2026-12-06: the menu's undo stays VS Code's plain one — the menu holds the keyboard, so no hint is shown.
        assert.strictEqual(afterMenu.hint, null, 'another writer\'s replace taken back from the menu: no hint (the menu has the keyboard)');
        assert.ok(afterMenu.page.includes('alpha') && !afterMenu.page.includes('omega'), afterMenu.page);
        await closeAll();
    });

    test('acceptance 5: with the keyboard in the page, another writer changes the paragraph on screen: the hint; Ctrl+Z takes that change back', async function () {
        this.timeout(120000);
        const { uri, frame, doc } = await openPage('u5.md');
        await clickText(wb, frame, 'Line two', 2);
        // What Claude Code or another extension does: a WorkspaceEdit while the page has the keyboard.
        const at = doc.getText().indexOf('Line one alpha');
        const edit = new vscode.WorkspaceEdit();
        edit.replace(uri, new vscode.Range(doc.positionAt(at), doc.positionAt(at + 'Line one alpha'.length)), 'Line one changed by Claude');
        assert.ok(await vscode.workspace.applyEdit(edit));
        await until(async () => ((await pageText(frame)).includes('changed by Claude') ? true : undefined), 5000);
        await delay(300);
        const told = await frameHint(frame);
        note('5.hint', told);
        await shot('live-5-changed-outside.png');
        assert.deepStrictEqual(told, { text: `Changed outside the editor — ${UNDO} undoes`, tone: 'neutral' });
        await undoKey();
        assert.ok(await holds(doc, SOURCE), `Ctrl+Z took the change back: ${JSON.stringify(doc.getText())}`);
        await closeAll();
    });

    test('S2: two changes from outside, Ctrl+Z twice quickly: both undone; held down over three, all three', async function () {
        this.timeout(120000);
        const { uri, frame, doc } = await openPage('u8.md');
        const write = async (from: string, to: string) => {
            const at = doc.getText().indexOf(from);
            const edit = new vscode.WorkspaceEdit();
            edit.replace(uri, new vscode.Range(doc.positionAt(at), doc.positionAt(at + from.length)), to);
            assert.ok(await vscode.workspace.applyEdit(edit));
        };
        await clickText(wb, frame, 'Line two', 2);
        await write('one alpha', 'one omega');
        await write('two alpha', 'two omega');
        await until(async () => ((await pageText(frame)).includes('two omega') ? true : undefined), 5000);
        await delay(300);
        await undoKey();
        await undoKey();
        assert.ok(await holds(doc, SOURCE), `both undone: ${JSON.stringify(doc.getText())}`);
        await delay(600);
        await write('Line one', 'Line 1');
        await write('Line two', 'Line 2');
        await write('again', 'once more');
        await until(async () => ((await pageText(frame)).includes('once more') ? true : undefined), 5000);
        await delay(300);
        // Held down: the key's repeats, quicker than the answers.
        await wb.page.keyboard.down(MOD);
        for (let i = 0; i < 3; i++) {
            await wb.page.keyboard.press('z');
            await delay(30);
        }
        await wb.page.keyboard.up(MOD);
        assert.ok(await holds(doc, SOURCE), `all three undone: ${JSON.stringify(doc.getText())}`);
        note('S2.page', await pageText(frame));
        await closeAll();
    });

    test('the page\'s own steps move VS Code\'s history with them: two steps, Ctrl+Z in the page, then Ctrl+Z in a text editor of the file takes the step before', async function () {
        this.timeout(120000);
        const { frame, doc } = await openPage('u6.md');
        await clickText(wb, frame, 'Line one', 0);
        await wb.page.keyboard.type('A');
        assert.ok(await holds(doc, SOURCE.replace('Line one', 'ALine one')));
        await delay(700);
        await clickText(wb, frame, 'Line two', 0);
        await wb.page.keyboard.type('B');
        assert.ok(await holds(doc, SOURCE.replace('Line one', 'ALine one').replace('Line two', 'BLine two')));
        await delay(700);
        await undoKey();
        assert.ok(await holds(doc, SOURCE.replace('Line one', 'ALine one')), `the page took "B" back: ${JSON.stringify(doc.getText())}`);
        await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Two, preserveFocus: false });
        await delay(500);
        await vscode.commands.executeCommand('undo');
        assert.ok(await holds(doc, SOURCE), `the text editor's undo took "A", not "B" again: ${JSON.stringify(doc.getText())}`);
        await closeAll();
    });

    test('nothing left to undo: Ctrl+Z in the page is silent and changes nothing', async function () {
        this.timeout(120000);
        const { frame, doc } = await openPage('u7.md');
        await clickText(wb, frame, 'Line two', 2);
        await undoKey();
        await delay(800);
        assert.strictEqual(doc.getText(), SOURCE);
        assert.strictEqual(await frameHint(frame), null);
        assert.deepStrictEqual((await workbenchDialogs(wb)).dialogs, []);
        await closeAll();
    });
});
