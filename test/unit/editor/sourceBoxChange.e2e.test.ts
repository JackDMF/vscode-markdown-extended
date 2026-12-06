import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { WebviewMessage } from '../../../src/editor/protocol';
import { closeEditorPage, delay, editCommand, EditorPage, EXTENSION_ID, MOD, openEditorPage, settle, shot } from './pageHarness';
import { DARK_MODERN, applyTheme } from './themes';

const SOURCE = [
    'First paragraph.',
    '',
    '<div>raw block</div>',
    '',
    'Last paragraph.',
    '',
].join('\n');

const FRONT = [
    '---',
    'title: Page',
    'tags: a',
    '---',
    '',
    'Some text.',
    '',
].join('\n');

const NOT_APPLIED = 'Not applied — the block changed outside the editor. Your text is on the clipboard.';
const CLOSED = 'Source closed — the block changed outside the editor.';

type CopyText = Extract<WebviewMessage, { type: 'copyText' }>;

/**
 * An open source box while the file changes outside the editor (#23): Find/Replace
 * in the text editor, another extension, Claude — the host posts the changed
 * document while the box is open. A change to the box's block closes it
 * unapplied, its typing on the clipboard; a change elsewhere leaves it open.
 * Each case on a page of its own.
 */
suite('Editor source box and a change from outside (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;

    const showDocument = async (text: string) => {
        const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await delay(150);
    };

    /** A page of `width` px with `text` shown. */
    const open = async (text: string, width?: number) => {
        editor = await openEditorPage(width === undefined ? {} : { width });
        if (!editor) {
            return false;
        }
        page = editor.page;
        version = 0;
        await showDocument(text);
        return true;
    };

    /** Open the raw block's source box as a person does: a double click on its rendering. */
    const openBox = async () => {
        const box = await (await page.waitForSelector('.mep-raw-block .mep-atom-content'))?.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + 10, box.y + box.height / 2, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor');
        await delay(80);
    };

    const apply = async () => {
        await page.keyboard.down(MOD);
        await page.keyboard.press('Enter');
        await page.keyboard.up(MOD);
        await settle();
    };

    const edits = async () => (editor as EditorPage).edits();
    const copied = async () => (await (editor as EditorPage).posted()).filter((m): m is CopyText => m.type === 'copyText').map(m => m.text);
    const hint = () => page.$eval('.mep-hint', el => ({ text: el.textContent ?? '', tone: (el as HTMLElement).dataset.tone, shown: !(el as HTMLElement).hidden }));
    const boxOpen = async () => (await page.$('.mep-raw-editor')) !== null;
    /** The hint says only that another writer changed the file, the keyboard being in the page (3A): neutral, nothing about the box. */
    const saysChangedOutside = async (message: string) => {
        const said = await hint();
        assert.ok(said.shown && said.tone === 'neutral' && said.text.startsWith('Changed outside the editor'), `${message}: ${JSON.stringify(said)}`);
    };
    /** What has the focus: the editor with its block selected, a box, the panel's button. */
    const focus = () => page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return {
            inEditor: el?.classList.contains('ProseMirror') ?? false,
            blockSelected: document.querySelector('.mep-raw-block.ProseMirror-selectednode') !== null,
            className: el?.className ?? '',
        };
    });

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    test('typing in the box, then the block changed outside: the box closes unapplied, the typing on the clipboard, a refusal at the block, which keeps the keyboard', async function () {
        this.timeout(30000);
        if (!await open(SOURCE)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        const before = (await edits()).length;
        await showDocument(SOURCE.replace('raw block', 'changed outside'));
        assert.strictEqual(await boxOpen(), false, 'the box is closed');
        assert.ok((await page.$eval('.mep-raw-block', el => el.textContent ?? '')).includes('changed outside'), 'the block shows the change from outside');
        assert.deepStrictEqual(await copied(), ['<div>raw block</div> typed'], 'what the box held, on the clipboard');
        const said = await hint();
        assert.deepStrictEqual([said.shown, said.tone], [true, 'refusal']);
        assert.ok(said.text.startsWith(NOT_APPLIED), said.text);
        assert.deepStrictEqual(await focus(), { inEditor: true, blockSelected: true, className: (await focus()).className });

        // Typing on: the selected source block refuses a character, as ever; the file keeps the change from outside.
        await page.keyboard.type('x');
        await settle();
        const after = (await edits()).slice(before);
        assert.ok(after.every(e => e.text.includes('<div>changed outside</div>') && !e.text.includes('raw block')), JSON.stringify(after));
    });

    test('the box opened, nothing typed, the block changed outside: closed, nothing copied, a neutral word; a click elsewhere writes nothing over the change', async function () {
        this.timeout(30000);
        if (!await open(SOURCE)) {
            this.skip();
        }
        await openBox();
        const before = (await edits()).length;
        await showDocument(SOURCE.replace('raw block', 'changed outside'));
        assert.strictEqual(await boxOpen(), false);
        assert.deepStrictEqual(await copied(), []);
        const said = await hint();
        assert.deepStrictEqual([said.shown, said.tone, said.text], [true, 'neutral', CLOSED]);
        const p = await page.$eval('.ProseMirror p', el => { const r = el.getBoundingClientRect(); return { x: r.left + 5, y: r.top + r.height / 2 }; });
        await page.mouse.click(p.x, p.y);
        await settle();
        const after = (await edits()).slice(before);
        assert.ok(after.every(e => !e.text.includes('raw block')), JSON.stringify(after));
    });

    test('a change elsewhere in the file leaves the box open with its typing and the focus; Apply writes both', async function () {
        this.timeout(30000);
        if (!await open(SOURCE)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await showDocument(SOURCE.replace('First paragraph.', 'First paragraph, replaced outside.').replace('Last paragraph.', 'Last one, replaced too.'));
        assert.strictEqual(await boxOpen(), true, 'the box stays open');
        assert.deepStrictEqual(await page.$eval('.mep-raw-editor', el => ({ value: (el as HTMLTextAreaElement).value, focused: document.activeElement === el })),
            { value: '<div>raw block</div> typed', focused: true });
        assert.deepStrictEqual(await copied(), []);
        await page.keyboard.type('!');
        await apply();
        const last = (await edits()).pop();
        assert.strictEqual(last?.text, 'First paragraph, replaced outside.\n\n<div>raw block</div> typed!\n\nLast one, replaced too.\n');
    });

    test('blocks added before the block and changed after it, the block itself untouched: the box stays open with its typing', async function () {
        this.timeout(30000);
        if (!await open(SOURCE)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await showDocument(SOURCE.replace('First paragraph.', 'New one.\n\n- an item\n\nFirst paragraph, changed.').replace('Last paragraph.', 'Last, changed.\n\nAnd more.'));
        assert.strictEqual(await page.$eval('.mep-raw-editor', el => (el as HTMLTextAreaElement).value), '<div>raw block</div> typed');
        assert.deepStrictEqual(await copied(), []);
        await page.keyboard.press('ArrowLeft');
        await showDocument('<div>raw block</div>\n');
        // Every other block gone: ProseMirror draws the block anew, and the page opens its box again as it was.
        assert.deepStrictEqual(await page.$eval('.mep-raw-editor', el => {
            const a = el as HTMLTextAreaElement;
            return { value: a.value, focused: document.activeElement === a, start: a.selectionStart, end: a.selectionEnd };
        }), { value: '<div>raw block</div> typed', focused: true, start: 25, end: 25 });
        assert.deepStrictEqual(await copied(), []);
        await saysChangedOutside('nothing to say about the box: only that the file changed outside the editor (3A)');
        await page.keyboard.type('!');
        await apply();
        assert.strictEqual((await edits()).pop()?.text, '<div>raw block</div> type!d\n');
    });

    test('two blocks of the same source, much changed around them: the box stays on its own block; that block removed closes it, never moving it to the other', async function () {
        this.timeout(30000);
        const twice = 'Intro.\n\n<div>same</div>\n\nMiddle.\n\n<div>same</div>\n\nEnd.\n';
        if (!await open(twice)) {
            this.skip();
        }
        // The second block's box.
        const blocks = await page.$$('.mep-raw-block .mep-atom-content');
        const second = await blocks[1].boundingBox();
        assert.ok(second);
        await page.mouse.click(second.x + 10, second.y + second.height / 2, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor');
        await page.keyboard.type(' two');
        await showDocument('New.\n\n<div>same</div>\n\nMiddle, changed.\n\n<div>same</div>\n');
        assert.deepStrictEqual(await page.$$eval('.mep-raw-block', els => els.map(el => (el.querySelector('.mep-raw-editor') as HTMLTextAreaElement | null)?.value ?? null)),
            [null, '<div>same</div> two'], 'the box is on the second block still');
        await showDocument('New.\n\n<div>same</div>\n\nMiddle, changed.\n');
        assert.strictEqual(await page.$('.mep-raw-editor'), null, 'its block removed: closed, not moved to the other one');
        assert.deepStrictEqual(await copied(), ['<div>same</div> two']);
    });

    test('the block removed outside while the box holds typing: the typing on the clipboard, the hint at the caret', async function () {
        this.timeout(30000);
        if (!await open(SOURCE)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await showDocument('First paragraph.\n\nLast paragraph.\n');
        assert.strictEqual(await page.$('.mep-raw-block'), null);
        assert.deepStrictEqual(await copied(), ['<div>raw block</div> typed']);
        const said = await hint();
        assert.ok(said.shown && said.text.startsWith(NOT_APPLIED), said.text);
        assert.strictEqual((await focus()).inEditor, true, 'the keyboard stays in the page');
    });

    test('Delete block with the box open is the person\'s own: nothing copied, no hint of a change from outside', async function () {
        this.timeout(30000);
        if (!await open(SOURCE)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        const button = await page.waitForSelector('.mep-object-toolbar[data-trigger="selection"][data-object="raw_block"]:not([hidden]) [data-verb="delete-block"]', { visible: true });
        const box = await button?.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await settle();
        assert.strictEqual(await page.$('.mep-raw-block'), null);
        assert.deepStrictEqual(await copied(), []);
        // The host's parse of the page's own edit: the same text, no change from outside.
        const last = (await edits()).pop();
        assert.ok(last);
        await showDocument(last.text);
        assert.deepStrictEqual(await copied(), []);
        const said = await hint();
        assert.ok(!said.text.includes('outside the editor'), said.text);
    });

    test('in a narrow window the refusal stands inside the window, at the block', async function () {
        this.timeout(30000);
        if (!await open(SOURCE, 420)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await showDocument(SOURCE.replace('raw block', 'changed outside'));
        const placed = await page.evaluate(() => {
            const r = (document.querySelector('.mep-hint') as HTMLElement).getBoundingClientRect();
            const block = (document.querySelector('.mep-raw-block') as HTMLElement).getBoundingClientRect();
            return { left: r.left, right: r.right, width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth, nearBlock: Math.abs(r.top - block.bottom) < 80 || Math.abs(r.bottom - block.top) < 80 };
        });
        await shot(page, 'source-box-changed-outside-light-420.png');
        assert.ok(placed.left >= 0 && placed.right <= placed.width, JSON.stringify(placed));
        assert.ok(placed.scrollWidth <= placed.width, 'no horizontal scroll');
        assert.ok(placed.nearBlock, JSON.stringify(placed));
        await applyTheme(page, DARK_MODERN);
        await shot(page, 'source-box-changed-outside-dark-420.png');
    });

    test('the front matter\'s source box: its YAML changed outside closes it unapplied, the typing on the clipboard, Edit as source keeps the keyboard', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        const source = await (await page.waitForSelector('.mep-properties .mep-props-source'))?.boundingBox();
        assert.ok(source);
        await page.mouse.click(source.x + source.width / 2, source.y + source.height / 2);
        await page.waitForSelector('.mep-props-editor');
        await page.keyboard.type('\nauthor: me');
        const before = (await edits()).length;
        await showDocument(FRONT.replace('tags: a', 'tags: b'));
        assert.strictEqual(await page.$('.mep-props-editor'), null, 'the box is closed');
        assert.deepStrictEqual(await copied(), ['title: Page\ntags: a\nauthor: me']);
        const said = await hint();
        assert.ok(said.shown && said.text.startsWith('Not applied — the front matter changed outside the editor.'), said.text);
        assert.strictEqual((await focus()).className, 'mep-props-source', 'Edit as source has the focus');
        await page.keyboard.press('Tab');
        await settle();
        assert.ok((await edits()).slice(before).every(e => e.text.includes('tags: b') && !e.text.includes('author: me')));
    });

    test('the front matter\'s box with a change elsewhere stays open; a save from it writes both and leaves it open', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await page.click('.mep-properties .mep-props-source');
        await page.waitForSelector('.mep-props-editor');
        await page.keyboard.type('\nauthor: me');
        await showDocument(FRONT.replace('Some text.', 'Some text, changed outside.'));
        assert.strictEqual(await page.$eval('.mep-props-editor', el => (el as HTMLTextAreaElement).value), 'title: Page\ntags: a\nauthor: me');
        await page.keyboard.down(MOD);
        await page.keyboard.press('s');
        await page.keyboard.up(MOD);
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, '---\ntitle: Page\ntags: a\nauthor: me\n---\n\nSome text, changed outside.\n');
        await showDocument(saved.text);
        assert.notStrictEqual(await page.$('.mep-props-editor'), null, 'the host\'s parse of the save leaves the box open');
        assert.deepStrictEqual(await copied(), []);
        // Saved and confirmed: a change to the YAML from outside now loses nothing of the person's.
        await showDocument(saved.text.replace('tags: a', 'tags: b'));
        assert.strictEqual(await page.$('.mep-props-editor'), null);
        assert.deepStrictEqual(await copied(), []);
        assert.strictEqual((await hint()).tone, 'neutral');
    });

    // -- review 1: a save the host dropped (M1), a source block inserted before the box's (M2) -----------

    const save = async () => {
        await page.keyboard.down(MOD);
        await page.keyboard.press('s');
        await page.keyboard.up(MOD);
        await delay(200);
    };

    /** Open the box of the `index`th source block. */
    const openBoxAt = async (index: number) => {
        const at = await page.evaluate((i: number) => {
            const r = (document.querySelectorAll('.mep-raw-block .mep-atom-content')[i] as HTMLElement).getBoundingClientRect();
            return { x: r.left + 10, y: r.top + r.height / 2 };
        }, index);
        await page.mouse.click(at.x, at.y, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor');
        await delay(80);
    };

    /** The value of each source block's open box, `null` where none is open. */
    const boxes = () => page.$$eval('.mep-raw-block', els => els.map(el => (el.querySelector('.mep-raw-editor') as HTMLTextAreaElement | null)?.value ?? null));

    test('a save from the box the host dropped (the file changed meanwhile, elsewhere): the typing is on the clipboard, a refusal says so', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await save();
        assert.strictEqual((await edits()).pop()?.text, 'First.\n\n<div>raw</div> typed\n\nLast.\n', 'the save carries the box');
        // The host did not write it: the file had changed elsewhere, and that is what it posts.
        await showDocument(text.replace('Last.', 'Last, changed outside.'));
        assert.strictEqual(await boxOpen(), false);
        assert.deepStrictEqual(await copied(), ['<div>raw</div> typed']);
        const said = await hint();
        assert.ok(said.shown && said.tone === 'refusal' && said.text.startsWith(NOT_APPLIED), said.text);
    });

    test('a block another extension inserts while the box holds typing is refused (source-open): nothing committed, and a change elsewhere from outside leaves the box open with its typing, nothing on the clipboard', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await (editor as EditorPage).send({ type: 'insertBlock', requestId: 1, src: '> Quote', focus: false });
        await settle();
        const answers = (await (editor as EditorPage).posted()).filter(m => m.type === 'blockInserted');
        assert.deepStrictEqual(answers, [{ type: 'blockInserted', requestId: 1, inserted: false, reason: 'source-open' }]);
        assert.deepStrictEqual(await edits(), [], 'the box was not committed');
        await showDocument(text.replace('First.', 'First, changed outside.'));
        assert.deepStrictEqual(await boxes(), ['<div>raw</div> typed']);
        assert.deepStrictEqual(await copied(), []);
    });

    test('the front matter: a save from the box the host dropped, then a change elsewhere: the YAML typed is on the clipboard', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await page.click('.mep-properties .mep-props-source');
        await page.waitForSelector('.mep-props-editor');
        await page.keyboard.type('\nauthor: me');
        await save();
        await showDocument(FRONT.replace('Some text.', 'Some text, changed outside.'));
        assert.deepStrictEqual(await copied(), ['title: Page\ntags: a\nauthor: me']);
        const said = await hint();
        assert.ok(said.shown && said.tone === 'refusal' && said.text.startsWith('Not applied — the front matter changed outside the editor.'), said.text);
    });

    test('a source block inserted right before the box\'s: the box stays open on its own block, its typing and the focus kept; Apply writes it there', async function () {
        this.timeout(30000);
        if (!await open('First.\n\n<div>raw</div>\n\nLast.\n')) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await showDocument('First.\n\n<div>new</div>\n\n<div>raw</div>\n\nLast.\n');
        assert.deepStrictEqual(await boxes(), [null, '<div>raw</div> typed']);
        assert.strictEqual(await page.evaluate(() => document.activeElement?.className), 'mep-raw-editor');
        assert.deepStrictEqual(await copied(), []);
        await saysChangedOutside('nothing about the box');
        await apply();
        assert.strictEqual((await edits()).pop()?.text, 'First.\n\n<div>new</div>\n\n<div>raw</div> typed\n\nLast.\n');
    });

    test('a source block before the box\'s removed, or changed, or blank lines added before it: the box stays open with its typing', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>other</div>\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBoxAt(1);
        await page.keyboard.type(' typed');
        await showDocument(text.replace('other', 'other changed'));
        assert.deepStrictEqual(await boxes(), [null, '<div>raw</div> typed'], 'the block before changed');
        await showDocument('First.\n\n<div>raw</div>\n\nLast.\n');
        assert.deepStrictEqual(await boxes(), ['<div>raw</div> typed'], 'the block before removed');
        await showDocument('First.\n\n\n\n<div>raw</div>\n\nLast.\n');
        assert.deepStrictEqual(await boxes(), ['<div>raw</div> typed'], 'blank lines added before it');
        assert.deepStrictEqual(await copied(), []);
        assert.strictEqual(await page.evaluate(() => document.activeElement?.className), 'mep-raw-editor');
    });

    test('nothing typed, the source block before the box\'s removed: the box stays open on its block', async function () {
        this.timeout(30000);
        if (!await open('First.\n\n<div>other</div>\n\n<div>raw</div>\n\nLast.\n')) {
            this.skip();
        }
        await openBoxAt(1);
        await showDocument('First.\n\n<div>raw</div>\n\nLast.\n');
        assert.deepStrictEqual(await boxes(), ['<div>raw</div>']);
        assert.deepStrictEqual(await copied(), []);
    });

    test('a CRLF file: a change elsewhere, a save from the box and its echo, another change elsewhere — the box stays open throughout', async function () {
        this.timeout(30000);
        const text = 'First.\r\n\r\n<div>\r\nraw\r\n</div>\r\n\r\nLast.\r\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await showDocument(text.replace('Last.', 'Last, changed.'));
        assert.deepStrictEqual(await boxes(), ['<div>\nraw\n</div> typed']);
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, 'First.\r\n\r\n<div>\r\nraw\r\n</div> typed\r\n\r\nLast, changed.\r\n');
        await showDocument(saved.text);
        await page.keyboard.type('!');
        await showDocument(saved.text.replace('First.', 'First, changed.'));
        assert.deepStrictEqual(await boxes(), ['<div>\nraw\n</div> typed!']);
        assert.deepStrictEqual(await copied(), []);
    });

    test('the block turned into a paragraph outside, with typing: the typing on the clipboard', async function () {
        this.timeout(30000);
        if (!await open('First.\n\n<div>raw</div>\n\nLast.\n')) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' typed');
        await showDocument('First.\n\nraw\n\nLast.\n');
        assert.strictEqual(await page.$('.mep-raw-block'), null);
        assert.deepStrictEqual(await copied(), ['<div>raw</div> typed']);
        assert.ok((await hint()).text.startsWith(NOT_APPLIED));
    });

    // -- #50: a save from the box whose text the host's parse makes into another block, or more than one -----

    /** Every edit's text after the first `from`, each holding `needle` at most once. */
    const neverTwice = async (from: number, needle: string) => {
        for (const e of (await edits()).slice(from)) {
            assert.ok(e.text.split(needle).length <= 2, `"${needle}" twice in ${JSON.stringify(e.text)}`);
        }
    };

    /** Where the caret is: the text of the block it is in and its offset there; `null` with no caret in the editor. */
    const caret = () => page.evaluate(() => {
        const sel = window.getSelection();
        const el = sel?.anchorNode?.parentElement?.closest('.ProseMirror > *');
        return sel && sel.isCollapsed && el ? { block: el.textContent, offset: sel.anchorOffset } : null;
    });

    test('a save from the box whose text the parse makes into two blocks (#50): the box closes, its text saved once, the caret where it ends; nothing writes it twice', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type('\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, 'First.\n\n<div>raw</div>\n\nNew para\n\nLast.\n', 'the save carries the box');
        assert.deepStrictEqual([saved.save, saved.reparse], [true, true]);
        const from = (await edits()).length;
        // The host's parse of the page's own text: a source block and a paragraph.
        await showDocument(saved.text);
        assert.strictEqual(await boxOpen(), false, 'the box is closed: what it held is in the file');
        assert.deepStrictEqual(await page.$$eval('.ProseMirror > *', els => els.map(el => el.textContent?.trim())), ['First.', 'raw', 'New para', 'Last.']);
        assert.deepStrictEqual(await copied(), [], 'nothing lost, nothing on the clipboard');
        assert.strictEqual((await hint()).shown, false, 'nothing to say');
        assert.strictEqual((await focus()).inEditor, true, 'the keyboard in the editor');
        assert.deepStrictEqual(await caret(), { block: 'New para', offset: 8 }, 'the caret where the box\'s text ends');
        // Leaving the editor writes no box's text again.
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle();
        assert.ok((await edits()).slice(from).every(e => e.text === saved.text), JSON.stringify((await edits()).slice(from)));
        // Typing goes on where the box's text ended.
        await page.mouse.click(...Object.values(await page.$eval('.ProseMirror > p:nth-child(3)', el => { const r = el.getBoundingClientRect(); return { x: r.right - 2, y: r.top + r.height / 2 }; })) as [number, number]);
        await page.keyboard.press('End');
        await page.keyboard.type('!');
        await settle();
        await neverTwice(from, 'New para');
        assert.strictEqual((await edits()).pop()?.text, 'First.\n\n<div>raw</div>\n\nNew para!\n\nLast.\n');
    });

    test('typing in the box after the save, before the parse that makes it two blocks came back: the box closes, the whole text on the clipboard, a refusal says so; nothing written twice', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type('\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        await page.keyboard.type(' more');
        const from = (await edits()).length;
        await showDocument(saved?.text ?? '');
        assert.strictEqual(await boxOpen(), false);
        assert.deepStrictEqual(await copied(), ['<div>raw</div>\n\nNew para more'], 'what the save did not carry is on the clipboard');
        assert.deepStrictEqual(await page.$$eval('.ProseMirror > *', els => els.map(el => el.textContent?.trim())), ['First.', 'raw', 'New para', 'Last.']);
        assert.deepStrictEqual(await caret(), { block: 'New para', offset: 8 });
        const said = await hint();
        assert.deepStrictEqual([said.shown, said.tone], [true, 'refusal']);
        assert.ok(said.text.startsWith('Saved — it became separate blocks. What you typed after saving isn\'t in the file; the box\'s full text is on the clipboard.'), said.text);
        assert.strictEqual((await focus()).inEditor, true);
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle();
        await neverTwice(from, 'New para');
        assert.ok((await edits()).slice(from).every(e => e.text === saved?.text), JSON.stringify((await edits()).slice(from)));
    });

    test('in a narrow window the refusal for typing after the save stands inside the window, at the source block', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text, 420)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type('\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        await page.keyboard.type(' more');
        await showDocument(saved?.text ?? '');
        const placed = await page.evaluate(() => {
            const r = (document.querySelector('.mep-hint') as HTMLElement).getBoundingClientRect();
            const block = (document.querySelector('.mep-raw-block') as HTMLElement).getBoundingClientRect();
            return { left: r.left, right: r.right, width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth, nearBlock: Math.abs(r.top - block.bottom) < 80 || Math.abs(r.bottom - block.top) < 80 };
        });
        await shot(page, 'source-box-parsed-apart-light-420.png');
        assert.ok(placed.left >= 0 && placed.right <= placed.width, JSON.stringify(placed));
        assert.ok(placed.scrollWidth <= placed.width, 'no horizontal scroll');
        assert.ok(placed.nearBlock, JSON.stringify(placed));
        await applyTheme(page, DARK_MODERN);
        await shot(page, 'source-box-parsed-apart-dark-420.png');
    });

    /** Ctrl+S (Cmd+S) in the box and the host's parse of that save posted back: the text saved. */
    const saveAndParse = async () => {
        await save();
        const saved = (await edits()).pop();
        assert.ok(saved?.save, 'a save went');
        await showDocument(saved.text);
        return saved.text;
    };

    test('Enter at the end of the box, then three saves: the blank line is not written, the file the same each time; the box stays open with its text and the focus; a block another extension inserts is not refused', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' x');
        await page.keyboard.press('Enter');
        const once = 'First.\n\n<div>raw</div> x\n\nLast.\n';
        assert.strictEqual(await saveAndParse(), once);
        assert.strictEqual(await saveAndParse(), once, 'the second save adds no blank line');
        assert.strictEqual(await saveAndParse(), once, 'nor the third');
        assert.deepStrictEqual(await boxes(), ['<div>raw</div> x\n'], 'the box still shows the line Enter made');
        assert.deepStrictEqual(await page.$eval('.mep-raw-editor', el => [(el as HTMLTextAreaElement).selectionStart, document.activeElement === el]), ['<div>raw</div> x\n'.length, true]);
        assert.deepStrictEqual(await copied(), []);
        assert.strictEqual((await hint()).shown, false);
        // Nothing in the box the file does not hold: another extension's block is taken.
        await (editor as EditorPage).send({ type: 'insertBlock', requestId: 1, src: '> Quote', focus: false });
        await settle();
        const answers = (await (editor as EditorPage).posted()).filter(m => m.type === 'blockInserted');
        assert.deepStrictEqual(answers, [{ type: 'blockInserted', requestId: 1, inserted: true }]);
        const inserted = (await edits()).pop()?.text ?? '';
        assert.strictEqual(inserted, 'First.\n\n<div>raw</div> x\n\n> Quote\n\nLast.\n');
        // The host's parse with the block: the box stays open; typed on its new line and applied, written once.
        await showDocument(inserted);
        assert.deepStrictEqual(await boxes(), ['<div>raw</div> x\n']);
        await page.keyboard.type('<p>y</p>');
        await apply();
        assert.strictEqual((await edits()).pop()?.text, 'First.\n\n<div>raw</div> x\n<p>y</p>\n\n> Quote\n\nLast.\n');
    });

    test('Enter at the end of the box, nothing else typed, then the block changed outside: closed, nothing copied, a neutral word', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.press('Enter');
        await showDocument(text.replace('raw', 'changed outside'));
        assert.strictEqual(await boxOpen(), false);
        assert.deepStrictEqual(await copied(), []);
        const said = await hint();
        assert.deepStrictEqual([said.shown, said.tone, said.text], [true, 'neutral', CLOSED]);
    });

    test('typing and Enter at the end of the box, saved, then the block changed outside: closed, nothing copied, a neutral word', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type(' x');
        await page.keyboard.press('Enter');
        const saved = await saveAndParse();
        assert.deepStrictEqual(await boxes(), ['<div>raw</div> x\n']);
        await showDocument(saved.replace('raw', 'changed outside'));
        assert.strictEqual(await boxOpen(), false);
        assert.deepStrictEqual(await copied(), []);
        const said = await hint();
        assert.deepStrictEqual([said.shown, said.tone, said.text], [true, 'neutral', CLOSED]);
    });

    test('blank lines typed at the start of the box, then two saves: not written, the file as it was; the box stays open', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.evaluate(() => (document.querySelector('.mep-raw-editor') as HTMLTextAreaElement).setSelectionRange(0, 0));
        await page.keyboard.press('Enter');
        await page.keyboard.press('Enter');
        assert.strictEqual(await saveAndParse(), text);
        assert.strictEqual(await saveAndParse(), text);
        assert.deepStrictEqual(await boxes(), ['\n\n<div>raw</div>']);
        assert.strictEqual(await page.evaluate(() => document.activeElement?.className), 'mep-raw-editor');
        assert.deepStrictEqual(await copied(), []);
        // A word typed now is written without the blank lines.
        await page.keyboard.press('End');
        await page.keyboard.type(' y');
        assert.strictEqual(await saveAndParse(), 'First.\n\n<div>raw</div> y\n\nLast.\n');
        assert.deepStrictEqual(await boxes(), ['\n\n<div>raw</div> y']);
    });

    test('a save from the box whose text ends with its own block after a paragraph: the box closes, its block selected and drawn so', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.evaluate(() => (document.querySelector('.mep-raw-editor') as HTMLTextAreaElement).setSelectionRange(0, 0));
        await page.keyboard.type('Para\n\n');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, 'First.\n\nPara\n\n<div>raw</div>\n\nLast.\n');
        await showDocument(saved.text);
        assert.strictEqual(await boxOpen(), false);
        assert.deepStrictEqual(await page.$$eval('.ProseMirror > *', els => els.map(el => el.textContent?.trim())), ['First.', 'Para', 'raw', 'Last.']);
        const now = await focus();
        assert.deepStrictEqual([now.inEditor, now.blockSelected], [true, true], 'the keyboard on the block, its outline drawn');
        assert.deepStrictEqual(await copied(), []);
    });

    test('a save from the box whose text opens a comment that takes in the block after it: the box closes on its own block, selected and drawn so', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.down(MOD);
        await page.keyboard.press('a', editCommand('a'));
        await page.keyboard.up(MOD);
        await page.keyboard.type('<!-- open');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, 'First.\n\n<!-- open\n\nLast.\n');
        const from = (await edits()).length;
        await showDocument(saved.text);
        assert.strictEqual(await boxOpen(), false);
        assert.strictEqual(await page.$$eval('.mep-raw-block', els => els.length), 1, 'the comment took in the last paragraph');
        const now = await focus();
        assert.deepStrictEqual([now.inEditor, now.blockSelected], [true, true], 'the keyboard on the block, its outline drawn');
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle();
        assert.ok((await edits()).slice(from).every(e => e.text === saved.text), JSON.stringify((await edits()).slice(from)));
        assert.deepStrictEqual(await copied(), []);
    });

    test('a parse that makes another block two, while a box on a block after it holds typing: that box stays open with its typing and the focus', async function () {
        this.timeout(30000);
        if (!await open('First.\n\n<div>a</div>\n\n<div>b</div>\n\nLast.\n')) {
            this.skip();
        }
        await openBoxAt(0);
        await page.keyboard.type('\n\nPara A');
        await apply();
        await openBoxAt(1);
        await page.keyboard.type(' typed');
        const sent = (await edits()).pop();
        assert.strictEqual(sent?.text, 'First.\n\n<div>a</div>\n\nPara A\n\n<div>b</div>\n\nLast.\n');
        assert.strictEqual(sent.reparse, true);
        await showDocument(sent.text);
        assert.deepStrictEqual(await boxes(), [null, '<div>b</div> typed']);
        assert.strictEqual(await page.evaluate(() => document.activeElement?.className), 'mep-raw-editor');
        assert.deepStrictEqual(await copied(), []);
        assert.strictEqual((await hint()).shown, false);
    });

    test('undo after the box closed for its parse takes the save\'s text out once, redo puts it back once', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type('\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        const from = (await edits()).length;
        await showDocument(saved?.text ?? '');
        assert.strictEqual(await boxOpen(), false);
        await page.keyboard.down(MOD);
        await page.keyboard.press('z');
        await page.keyboard.up(MOD);
        await settle();
        assert.strictEqual((await edits()).pop()?.text, text, 'undo gives the file before the box\'s text');
        await page.keyboard.down(MOD);
        await page.keyboard.down('Shift');
        await page.keyboard.press('z');
        await page.keyboard.up('Shift');
        await page.keyboard.up(MOD);
        await settle();
        assert.strictEqual((await edits()).pop()?.text, saved?.text, 'redo gives the saved text');
        await neverTwice(from, 'New para');
        assert.strictEqual(await boxOpen(), false);
    });

    test('a save from the box whose text the parse leaves one source block: the box stays open with its text and the focus; Apply afterwards writes the typing once', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.type('\n<p>more</p>');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, 'First.\n\n<div>raw</div>\n<p>more</p>\n\nLast.\n');
        await showDocument(saved.text);
        assert.deepStrictEqual(await boxes(), ['<div>raw</div>\n<p>more</p>']);
        assert.strictEqual(await page.evaluate(() => document.activeElement?.className), 'mep-raw-editor');
        await page.keyboard.type('!');
        await apply();
        assert.strictEqual((await edits()).pop()?.text, 'First.\n\n<div>raw</div>\n<p>more</p>!\n\nLast.\n');
        assert.deepStrictEqual(await copied(), []);
    });

    test('a save from the box whose text the parse makes into a paragraph: the box closes, its text saved once, the keyboard in the editor', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openBox();
        await page.keyboard.down(MOD);
        await page.keyboard.press('a', editCommand('a'));
        await page.keyboard.up(MOD);
        await page.keyboard.type('Plain words');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, 'First.\n\nPlain words\n\nLast.\n');
        const from = (await edits()).length;
        await showDocument(saved.text);
        assert.strictEqual(await boxOpen(), false);
        assert.strictEqual(await page.$('.mep-raw-block'), null);
        assert.deepStrictEqual(await copied(), []);
        assert.strictEqual((await focus()).inEditor, true, 'the keyboard in the editor');
        assert.deepStrictEqual(await caret(), { block: 'Plain words', offset: 11 }, 'the caret where the box\'s text ends');
        await page.keyboard.type('!');
        await settle();
        await neverTwice(from, 'Plain words');
        const last = (await edits()).pop();
        assert.strictEqual(last?.text, 'First.\n\nPlain words!\n\nLast.\n', 'typing on goes on at the end of the paragraph');
    });
});
