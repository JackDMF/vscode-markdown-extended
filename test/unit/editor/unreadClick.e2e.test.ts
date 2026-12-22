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

    /**
     * A click that brings the focus back into the text (#238): ProseMirror's
     * focus handler sets a 20 ms timer that writes the caret of its state into
     * the DOM where the two differ — the caret from before the click, where the
     * browser's `selectionchange` for the click has not come yet. The event is
     * held back here past that timer: 60 ms, then let through.
     */
    suite('#238 the click that brings the focus', () => {
        /** The text has the focus, ProseMirror's own focus timer run out. */
        const textFocused = () => page.evaluate(() => document.activeElement?.classList.contains('ProseMirror') === true);

        /** A click that brings the focus, held back past ProseMirror's focus timer: it holds. */
        const focusingClickHolds = async (needle: string) => {
            assert.strictEqual(await textFocused(), false, 'the text has not the focus before the click');
            await clickUnread(needle);
            await delay(60);
            assert.strictEqual(await textFocused(), true, 'the click brought the focus');
            await assertClickHeld(needle);
        };

        test('from find\'s line', async function () {
            this.timeout(60000);
            await open(this);
            await clickText(page, 'Intro', 1);
            await page.keyboard.down(MOD);
            await page.keyboard.press('f');
            await page.keyboard.up(MOD);
            await page.waitForSelector('.mep-find-input', { visible: true, timeout: 2000 });
            await page.keyboard.type('Kind');
            await delay(100);
            await focusingClickHolds('After the table.');
        });

        test('from an open Row ▾ menu', async function () {
            this.timeout(60000);
            // The menu stands below the table, over the line after it: the click goes further down.
            await open(this, `${DOC}\nOne.\n\nTwo.\n\nThree.\n\nLast line.\n`);
            await clickText(page, 'first', 1);
            const row = await page.waitForSelector(`${BAR} [data-verb="row"]`, { visible: true, timeout: 3000 });
            await page.waitForFunction(() => document.querySelector('.mep-layer[data-inert]') === null, { timeout: 2000 });
            await row?.click();
            await page.waitForSelector(`${BAR} [data-entry="insert-row-below"]`, { visible: true, timeout: 2000 });
            await delay(100);
            await focusingClickHolds('Last line.');
        });

        test('into a page without the focus, after a document arrived', async function () {
            this.timeout(60000);
            await open(this);
            await clickText(page, 'Intro', 1);
            await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
            await (editor as EditorPage).send(await documentOf(DOC));
            await delay(100);
            await focusingClickHolds('After the table.');
        });

        test('just after a focus of its own, as the window comes back', async function () {
            this.timeout(60000);
            await open(this);
            await clickText(page, 'Intro', 1);
            await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
            await delay(100);
            const p = await pointAt(page, 'After the table.', 2);
            // The focus first, the press inside ProseMirror's timer: the timer held until the press is in.
            await holdTimers(20);
            await hold();
            await page.evaluate(() => (document.querySelector('.ProseMirror') as HTMLElement).focus());
            await page.mouse.click(p.x, p.y);
            await delay(60);
            await runTimers();
            await assertClickHeld('After the table.');
        });

        test('the focus brought by Tab leaves the caret where it was', async function () {
            this.timeout(60000);
            await open(this);
            await clickText(page, 'After the table.', 3);
            // A text field right before the text: Tab from it goes to the text.
            await page.evaluate(() => {
                const root = document.querySelector('.ProseMirror') as HTMLElement;
                const input = document.createElement('input');
                input.id = 'before-text';
                (root.parentElement as HTMLElement).insertBefore(input, root);
                input.focus();
            });
            await page.keyboard.type('ab');
            await delay(100);
            assert.strictEqual(await textFocused(), false);
            await hold();
            await page.keyboard.press('Tab');
            await delay(60);
            assert.strictEqual(await textFocused(), true, 'Tab brought the focus');
            assert.strictEqual(await caretIn(), 'After the table.', 'the caret is where it was');
            await page.evaluate(() => {
                const held = (window as unknown as { held: Held }).held;
                window.removeEventListener('selectionchange', held.hold as (e: Event) => void, true);
                document.dispatchEvent(new Event('selectionchange'));
            });
            await delay(50);
            assert.strictEqual(await caretIn(), 'After the table.', 'and stays there');
            await page.keyboard.type('X');
            assert.strictEqual(await caretIn(), 'AftXer the table.', 'typing goes on there');
        });
    });

    /** What reads an unread click besides, and what a host's message leaves alone (#238). */
    suite('#238 besides', () => {
        test('a field dropped as its bar goes clears its range after the click', async function () {
            this.timeout(60000);
            await open(this, '# Top\n\nSee [the spec](spec.md) here.\n\nAfter the table.\n');
            await clickText(page, 'spec', 1);
            await page.waitForSelector(`${BAR} [data-verb="edit-link"]`, { visible: true, timeout: 3000 });
            await page.waitForFunction(() => document.querySelector('.mep-layer[data-inert]') === null, { timeout: 2000 });
            await page.click(`${BAR} [data-verb="edit-link"]`);
            await page.waitForSelector(`${BAR} .mep-inline-field`, { timeout: 2000 });
            await page.waitForSelector('.ProseMirror .mep-pending-range', { timeout: 2000 });
            // The window away (another application): the field is blurred and stays.
            await page.evaluate(() => {
                Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true });
                (document.activeElement as HTMLElement).blur();
                window.dispatchEvent(new Event('blur'));
            });
            await delay(100);
            // The host moves the caret to a heading (the outline): the link's bar goes, its field
            // with it — dropped in the view's update, its range cleared on a timer.
            await holdTimers(0);
            await (editor as EditorPage).send({ type: 'revealAnchor', anchor: 'top', line: 0 });
            await page.waitForFunction(() => document.querySelector('.mep-inline-field') === null, { timeout: 2000 });
            assert.ok(await page.$('.ProseMirror .mep-pending-range'), 'the range is still drawn: its timer has not run');
            await page.evaluate(() => {
                delete (document as unknown as { hasFocus?: unknown }).hasFocus;
            });
            await delay(60);
            await clickUnread('After the table.');
            await runTimers();
            assert.strictEqual(await page.$('.ProseMirror .mep-pending-range'), null, 'the range is cleared');
            await assertClickHeld('After the table.');
        });

        test('a message of the host leaves a composition alone', async function () {
            this.timeout(60000);
            await open(this);
            await clickText(page, 'Intro', 1);
            // The first edit of a paragraph draws it anew, which would end a composition in it.
            await page.keyboard.type('Z');
            await delay(300);
            const cdp = await page.createCDPSession();
            await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
            await delay(60);
            // What they draw may wait for the composition's end; each of them reads an unread click first.
            await (editor as EditorPage).send({ type: 'diagnostics', version, items: [item] });
            await (editor as EditorPage).send({ type: 'lenses', version, blocks: 3, rows: [{ blockIndex: 0, items: [{ id: 'a', title: '2 references' }] }] });
            await delay(200);
            const first = () => page.$eval('.ProseMirror > p', el => el.textContent);
            assert.strictEqual(await first(), 'IZかntro paragraph.', 'the composed text stands, once');
            await cdp.send('Input.insertText', { text: 'か' });
            await delay(100);
            assert.strictEqual(await first(), 'IZかntro paragraph.', 'the composition ended where it began, its text once');
            await page.keyboard.type('X');
            assert.strictEqual(await first(), 'IZかXntro paragraph.', 'and the caret after it');
            await page.waitForSelector('.ProseMirror .mep-lens-row', { timeout: 2000 });
        });

        test('a message of the host leaves a selection of cells alone', async function () {
            this.timeout(60000);
            await open(this);
            await clickText(page, 'Alpha', 1);
            const to = await pointAt(page, 'second', 2);
            await page.keyboard.down('Shift');
            await page.mouse.click(to.x, to.y);
            await page.keyboard.up('Shift');
            const cells = () => page.$$eval('.ProseMirror .selectedCell', els => els.map(el => el.textContent));
            await page.waitForFunction(() => document.querySelectorAll('.ProseMirror .selectedCell').length === 4, { timeout: 2000 });
            await delay(100);
            await showDiagnostics(editor as EditorPage, version, [item]);
            await (editor as EditorPage).send({ type: 'lenses', version, blocks: 3, rows: [{ blockIndex: 0, items: [{ id: 'a', title: '2 references' }] }] });
            await page.waitForSelector('.ProseMirror .mep-lens-row', { timeout: 2000 });
            await delay(100);
            assert.deepStrictEqual(await cells(), ['Alpha', 'first', 'Beta', 'second'], 'the cells are still selected');
        });
    });
});
