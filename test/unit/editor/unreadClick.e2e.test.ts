import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import type { HostMessage } from '../../../src/editor/protocol';
import { DRAW_ALL, REFRESH_MS } from '../../../src/editor/webview/find';
import { FLASH_MS } from '../../../src/editor/webview/tables';
import { EditorPage, EXTENSION_ID, MOD, clickText, closeEditorPage, delay, openEditorPage, pointAt, showDiagnostics } from './pageHarness';

const BAR = '.mep-object-toolbar[data-trigger="selection"]:not([hidden])';
const TABLE = '| Name  |  Kind  |\n| :---- | :----: |\n| Alpha | first  |\n| Beta  | second |\n';
const DOC = `Intro paragraph.\n\n${TABLE}\nAfter the table.\n`;

/** What the test keeps on the page: the browser's `selectionchange`s held back, and the timers of one length. */
interface Held {
    count: number;
    hold?: (e: Event) => void;
    timers: (() => void)[];
    setTimeout?: typeof window.setTimeout;
}

/**
 * A click ProseMirror has not read yet, while the page draws something of its
 * own accord (`webview/unreadClick.ts`, #236). The order is forced, not timed:
 * the browser's `selectionchange` for the click is held back, the page's
 * redraw is made to happen, and only then is the event let through.
 */
suite('Editor click not read yet (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;

    const documentOf = async (text: string): Promise<HostMessage> => {
        const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        return { type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE };
    };

    /** A page of its own showing `text`; the case skips without a bundle or a browser. */
    const open = async (hook: Mocha.Context, text = DOC) => {
        editor = await openEditorPage({ width: 1000, height: 700, styles: ['markdown-extended.css'] });
        if (!editor) {
            hook.skip();
        }
        page = (editor as EditorPage).page;
        version = 0;
        await (editor as EditorPage).send(await documentOf(text));
        await page.waitForSelector('.ProseMirror');
        await delay(200);
        await page.evaluate(() => {
            (window as unknown as { held: Held }).held = { count: 0, timers: [] };
        });
    };

    /** From here on the browser's own `selectionchange` does not reach ProseMirror; the page's own does. */
    const hold = () => page.evaluate(() => {
        const held = (window as unknown as { held: Held }).held;
        held.hold = e => {
            if (e.isTrusted) {
                held.count++;
                e.stopImmediatePropagation();
            }
        };
        window.addEventListener('selectionchange', held.hold, true);
    });

    /** The held event arrives — held, not merely late: the browser may take its time with it. */
    const release = async () => {
        await page.waitForFunction(() => (window as unknown as { held: Held }).held.count > 0, { timeout: 2000 });
        await page.evaluate(() => {
            const held = (window as unknown as { held: Held }).held;
            window.removeEventListener('selectionchange', held.hold as (e: Event) => void, true);
            document.dispatchEvent(new Event('selectionchange'));
        });
        await delay(50);
    };

    /** Timers of `ms` set from here on run when the test says so (`runTimers`). */
    const holdTimers = (ms: number) => page.evaluate(length => {
        const held = (window as unknown as { held: Held }).held;
        const real = window.setTimeout;
        held.setTimeout = real;
        window.setTimeout = ((run: () => void, after?: number, ...args: unknown[]) => {
            if (after === length) {
                held.timers.push(run);
                return -1;
            }
            return real(run, after, ...args);
        }) as unknown as typeof window.setTimeout;
    }, ms);

    const runTimers = async () => {
        const ran = await page.evaluate(() => {
            const held = (window as unknown as { held: Held }).held;
            window.setTimeout = held.setTimeout as typeof window.setTimeout;
            const timers = held.timers.splice(0);
            timers.forEach(run => run());
            return timers.length;
        });
        assert.ok(ran > 0, 'the page had set its timer');
    };

    /** The text of the block or cell the DOM caret is in. */
    const caretIn = () => page.evaluate(() => {
        const at = (document.getSelection() as Selection).anchorNode;
        return (at instanceof Element ? at : at?.parentElement)?.closest('td, th, p')?.textContent ?? null;
    });

    /** A press on `needle` that ProseMirror does not hear of. */
    const clickUnread = async (needle: string) => {
        const p = await pointAt(page, needle, 2);
        await hold();
        await page.mouse.click(p.x, p.y);
        assert.strictEqual(await caretIn(), needle, 'the browser has put the caret where the click was');
    };

    /** The click has held: the caret is in `needle` before and after ProseMirror hears of it, and typing goes there. */
    const assertClickHeld = async (needle: string) => {
        assert.strictEqual(await caretIn(), needle, 'the caret is where the click put it');
        await release();
        assert.strictEqual(await caretIn(), needle, 'and stays there');
        await page.keyboard.type('X');
        const text = await caretIn() ?? '';
        assert.strictEqual(text.length, needle.length + 1, text);
        assert.strictEqual(text.replace('X', ''), needle, 'typing goes on there');
    };

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    test('the highlight of a new table row ends', async function () {
        this.timeout(60000);
        await open(this);
        await clickText(page, 'first', 1);
        const row = await page.waitForSelector(`${BAR} [data-verb="row"]`, { visible: true, timeout: 3000 });
        // The bar ignores the pointer for a moment after it appears.
        await page.waitForFunction(() => document.querySelector('.mep-layer[data-inert]') === null, { timeout: 2000 });
        await row?.click();
        const below = await page.waitForSelector(`${BAR} [data-entry="insert-row-below"]`, { visible: true, timeout: 2000 });
        await holdTimers(FLASH_MS);
        await below?.click();
        await page.waitForSelector('.ProseMirror .mep-cell-new', { timeout: 2000 });
        await delay(100);
        await clickUnread('second');
        await runTimers();
        assert.strictEqual(await page.$('.ProseMirror .mep-cell-new'), null, 'the highlight has ended');
        await assertClickHeld('second');
    });

    test('find looks again after typing', async function () {
        this.timeout(60000);
        await open(this);
        await page.keyboard.down(MOD);
        await page.keyboard.press('f');
        await page.keyboard.up(MOD);
        await page.waitForSelector('.mep-find-input', { visible: true, timeout: 2000 });
        await page.keyboard.type('Kind');
        await clickText(page, 'Intro', 1);
        await holdTimers(REFRESH_MS);
        await page.keyboard.type('Kind ');
        await delay(100);
        await clickUnread('After the table.');
        await runTimers();
        assert.strictEqual((await page.$$('.ProseMirror .mep-find-hit')).length, 2, 'the hit typed is drawn');
        await assertClickHeld('After the table.');
    });

    test('find draws the hits near the screen after a scroll', async function () {
        this.timeout(60000);
        await open(this, `${DOC}\n${'hit hit hit hit hit hit hit hit hit hit\n\n'.repeat(DRAW_ALL / 10 + 50)}`);
        await page.keyboard.down(MOD);
        await page.keyboard.press('f');
        await page.keyboard.up(MOD);
        await page.waitForSelector('.mep-find-input', { visible: true, timeout: 2000 });
        await page.keyboard.type('hit');
        await delay(500);
        await page.evaluate(() => window.scrollTo(0, 0));
        await clickText(page, 'Intro', 1);
        await delay(200);
        await clickUnread('After the table.');
        const last = () => page.evaluate(() => (document.querySelector('.ProseMirror > p:last-of-type') as HTMLElement).querySelector('.mep-find-hit') !== null);
        assert.strictEqual(await last(), false, 'the hits at the end are not drawn yet');
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await page.waitForFunction(() => (document.querySelector('.ProseMirror > p:last-of-type') as HTMLElement).querySelector('.mep-find-hit') !== null, { timeout: 5000 });
        await assertClickHeld('After the table.');
    });

    test('a property\'s field commits as the click leaves it', async function () {
        this.timeout(60000);
        await open(this, `---\ntitle: Demo\n---\n\n${DOC}`);
        await page.click('.mep-properties .mep-props-toggle');
        const field = await page.waitForSelector('.mep-prop-row[data-key="title"] input', { visible: true, timeout: 2000 });
        await clickText(page, 'Intro', 1);
        await field?.click();
        await page.keyboard.type('Z');
        const edits = (await (editor as EditorPage).edits()).length;
        await clickUnread('After the table.');
        await delay(400);
        assert.ok((await (editor as EditorPage).edits()).length > edits, 'the field was committed');
        await assertClickHeld('After the table.');
    });

    const item = { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, severity: 'warning' as const, message: 'A word' };
    const messages: [string, () => Promise<void>, string][] = [
        ['a diagnostic arrives', () => showDiagnostics(editor as EditorPage, version, [item]), '.ProseMirror [class*="mep-diag"]'],
        ['lenses arrive', () => (editor as EditorPage).send({ type: 'lenses', version, blocks: 3, rows: [{ blockIndex: 0, items: [{ id: 'a', title: '2 references' }] }] }), '.ProseMirror .mep-lens-row'],
        ['a change from outside arrives', async () => (editor as EditorPage).send(await documentOf(DOC.replace('Alpha', 'Gamma'))), ''],
        ['the changes against an earlier version are shown', async () => {
            const base = await documentOf(DOC.replace('Alpha', 'Gamma'));
            version--;
            await (editor as EditorPage).send({ type: 'review', base: (base as Extract<HostMessage, { type: 'document' }>).json, label: 'HEAD' });
        }, '.ProseMirror .mep-chg-ins'],
    ];
    for (const [name, send, drawn] of messages) {
        test(name, async function () {
            this.timeout(60000);
            await open(this);
            await clickText(page, 'Intro', 1);
            await clickUnread('After the table.');
            await send();
            if (drawn === '') {
                await page.waitForFunction(() => document.querySelector('.ProseMirror')?.textContent?.includes('Gamma'), { timeout: 2000 });
            } else {
                await page.waitForSelector(drawn, { timeout: 2000 });
            }
            if (drawn.includes('chg')) {
                // The page is locked: no typing to follow the caret with.
                assert.strictEqual(await caretIn(), 'After the table.', 'the caret is where the click put it');
                await release();
                assert.strictEqual(await caretIn(), 'After the table.', 'and stays there');
                return;
            }
            await assertClickHeld('After the table.');
        });
    }
});
