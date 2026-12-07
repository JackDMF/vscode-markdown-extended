/**
 * The real workbench, driven through the Chrome DevTools Protocol: for the
 * live suites (`*.live.e2e.test.ts`), which check what only VS Code itself
 * decides — which undo a key, a menu entry or a command reaches, what a
 * replace from the search view does to the document's undo stack.
 *
 * They run only with `MEP_LIVE_WS` set (`test/runTest.ts`): VS Code then
 * opens that folder with a debugging port, and `connectWorkbench` attaches
 * Puppeteer to its window. Keys and clicks are real input events; the state
 * is read through the extension API and the pages' DOM.
 */
import * as puppeteer from 'puppeteer';
import * as vscode from 'vscode';

/** Whether the live suites run: VS Code was started on a folder with a debugging port. */
export const LIVE = process.env.MEP_LIVE_WS !== undefined;

export const VISUAL_EDITOR = 'markdownExtended.visualEditor';

export const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** `probe()` until it answers something other than `undefined` or `false`, or `ms` pass: its last answer. */
export async function until<T>(probe: () => Promise<T | undefined> | T | undefined, ms: number): Promise<T | undefined> {
    const end = Date.now() + ms;
    for (;;) {
        const v = await probe();
        if ((v !== undefined && v !== false) || Date.now() > end) {
            return v;
        }
        await delay(100);
    }
}

export interface Workbench {
    browser: puppeteer.Browser;
    page: puppeteer.Page;
}

/** Puppeteer attached to the test VS Code's window. */
export async function connectWorkbench(): Promise<Workbench> {
    const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${process.env.MEP_LIVE_PORT ?? '9333'}`, defaultViewport: null, protocolTimeout: 60000 });
    const page = (await browser.pages()).find(p => p.url().includes('workbench'));
    if (!page) {
        throw new Error('no workbench window');
    }
    return { browser, page };
}

/** A file of the workspace folder. */
export function inWorkspace(name: string): vscode.Uri {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!folder) {
        throw new Error('no workspace folder');
    }
    return vscode.Uri.joinPath(folder, name);
}

/** Every editor closed, what they changed saved (a dirty editor would ask). */
export async function closeAll(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.files.saveAll');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('workbench.action.closePanel');
    await vscode.commands.executeCommand('workbench.action.closeSidebar');
    await delay(600);
}

/** The frames that hold a Visual Editor page, left to right. */
export async function editorFrames(wb: Workbench): Promise<puppeteer.Frame[]> {
    const found: { f: puppeteer.Frame; x: number }[] = [];
    for (const f of wb.page.frames()) {
        try {
            const pm = await f.$('.ProseMirror');
            const box = pm ? await pm.boundingBox() : null;
            if (pm && box && box.width > 0) {
                found.push({ f, x: box.x });
            }
        } catch {
            // a frame detached meanwhile
        }
    }
    return found.sort((a, b) => a.x - b.x).map(e => e.f);
}

/** The first `n` Visual Editor frames, once there are that many (15 s at most). */
export async function waitFrames(wb: Workbench, n: number, ms = 15000): Promise<puppeteer.Frame[]> {
    let frames: puppeteer.Frame[] = [];
    await until(async () => ((frames = await editorFrames(wb)).length >= n ? true : undefined), ms);
    if (frames.length < n) {
        throw new Error(`${frames.length} Visual Editor frames, ${n} expected`);
    }
    return frames;
}

/** The editor's text in `frame`. */
export function pageText(frame: puppeteer.Frame): Promise<string> {
    return frame.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '');
}

/** Workbench coordinates of character `k` of the first `needle` in the frame's editor text. */
export async function pointIn(frame: puppeteer.Frame, needle: string, k = 0): Promise<{ x: number; y: number }> {
    const frameElement = await frame.frameElement();
    const outer = frameElement ? await frameElement.boundingBox() : null;
    const inner = await frame.evaluate((n, kk) => {
        const root = document.querySelector('.ProseMirror') as HTMLElement;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const at = (node.textContent ?? '').indexOf(n);
            if (at >= 0) {
                const range = document.createRange();
                range.setStart(node, at + kk);
                range.setEnd(node, at + kk + 1);
                const r = range.getBoundingClientRect();
                return { x: r.left + 1, y: (r.top + r.bottom) / 2 };
            }
        }
        return null;
    }, needle, k);
    if (!inner || !outer) {
        throw new Error(`"${needle}" not in the page`);
    }
    return { x: outer.x + inner.x, y: outer.y + inner.y };
}

/** A real click on character `k` of `needle` in the frame's editor. */
export async function clickText(wb: Workbench, frame: puppeteer.Frame, needle: string, k = 0): Promise<void> {
    const p = await pointIn(frame, needle, k);
    await wb.page.mouse.click(p.x, p.y);
    await delay(300);
}

/** `key` pressed with `mods` held, as real key events. */
export async function press(wb: Workbench, key: puppeteer.KeyInput, mods: puppeteer.KeyInput[] = []): Promise<void> {
    for (const m of mods) {
        await wb.page.keyboard.down(m);
    }
    await wb.page.keyboard.press(key);
    for (const m of [...mods].reverse()) {
        await wb.page.keyboard.up(m);
    }
}

/** The text VS Code holds for `uri`, if it is open. */
export function textOf(uri: vscode.Uri): string | undefined {
    return vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString())?.getText();
}

/** The workbench's dialogs and notifications showing, as text. */
export function workbenchDialogs(wb: Workbench): Promise<{ dialogs: string[]; notifications: string[] }> {
    return wb.page.evaluate(() => {
        const visible = (e: Element) => {
            const r = (e as HTMLElement).getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        };
        return {
            dialogs: Array.from(document.querySelectorAll('.monaco-dialog-box')).filter(visible).map(e => (e as HTMLElement).innerText.slice(0, 300)),
            notifications: Array.from(document.querySelectorAll('.notification-list-item-message')).map(e => (e as HTMLElement).innerText.slice(0, 200)),
        };
    });
}

/** Replace All of `search` with `replace` in a text editor of `doc` in `column`, VS Code's find widget. */
export async function replaceInTextEditor(doc: vscode.TextDocument, column: vscode.ViewColumn, search: string, replace: string): Promise<void> {
    await vscode.window.showTextDocument(doc, { viewColumn: column, preserveFocus: false });
    await delay(400);
    await vscode.commands.executeCommand('editor.actions.findWithArgs', { searchString: search, replaceString: replace, isRegex: false });
    await delay(300);
    await vscode.commands.executeCommand('editor.action.replaceAll');
    await delay(300);
    await vscode.commands.executeCommand('closeFindWidget');
    await delay(300);
}

/** Replace All from the search view: `search` → `replace` in the files `include` names. */
export async function replaceInSearchView(search: string, replace: string, include: string): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.findInFiles', { query: search, replace, triggerSearch: true, filesToInclude: include, isRegex: false });
    await delay(2500);
    await vscode.commands.executeCommand('search.action.replaceAll');
    await delay(1500);
}

/** The hint showing in the frame's page, if one is. */
export function frameHint(frame: puppeteer.Frame): Promise<{ text: string; tone: string | undefined } | null> {
    return frame.evaluate(() => {
        const el = document.querySelector('.mep-hint') as HTMLElement | null;
        return el && !el.hidden ? { text: el.textContent ?? '', tone: el.dataset.tone } : null;
    });
}

/** The text node the caret is in, in the frame's page, `|` the caret. */
export function frameCaret(frame: puppeteer.Frame): Promise<string> {
    return frame.evaluate(() => {
        const s = window.getSelection();
        const t = s?.focusNode?.textContent ?? '';
        const at = s?.focusOffset ?? 0;
        return `${t.slice(0, at)}|${t.slice(at)}`;
    });
}

/** Click an entry of the menu bar's menu `menu` (custom title bar): the Edit menu's Undo, say. */
export async function menuEntry(wb: Workbench, menu: string, entry: string): Promise<boolean> {
    const buttons = await wb.page.$$('.menubar-menu-button');
    let opened = false;
    for (const b of buttons) {
        if ((await b.evaluate(e => (e as HTMLElement).innerText.trim())) === menu) {
            await b.click();
            opened = true;
            break;
        }
    }
    if (!opened) {
        return false;
    }
    await delay(500);
    const item = await wb.page.evaluateHandle(name => Array.from(document.querySelectorAll('.monaco-menu .action-label'))
        .find(e => (e as HTMLElement).innerText.trim() === name) ?? null, entry);
    const el = item.asElement() as puppeteer.ElementHandle<Element> | null;
    if (!el) {
        await wb.page.keyboard.press('Escape');
        return false;
    }
    await el.click();
    await delay(800);
    return true;
}
