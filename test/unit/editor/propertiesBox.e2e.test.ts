import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { WebviewMessage } from '../../../src/editor/protocol';
import { closeEditorPage, delay, editCommand, EditorPage, MOD, EXTENSION_ID, openEditorPage, settle, shot } from './pageHarness';
import { contrastOf } from './refusals.e2e.test';
import { DARK_MODERN, LIGHT_MODERN, applyTheme } from './themes';

const FRONT = [
    '---',
    'title: Page',
    'tags: a',
    '---',
    '',
    'Some text.',
    '',
].join('\n');

/** What the box's text becomes in the file once saved: the YAML, a fence typed in it, and a paragraph after. */
const SPLIT = '---\ntitle: Page\ntags: a\n---\n\nNew para\n---\n\nSome text.\n';

const CLOSED = 'Source closed — the front matter changed outside the editor.';
const CLOSED_BLOCK = 'Source closed — the block changed outside the editor.';

type CopyText = Extract<WebviewMessage, { type: 'copyText' }>;

/**
 * The front matter's source box (Edit as source) and what the page itself
 * takes in while it is open: the host's parse of a save from it, which can
 * read the YAML typed as the front matter and blocks after it (as #50 does
 * for a source block's box), and a change from outside over a box emptied.
 * Each case on a page of its own.
 */
suite('Editor properties: the source box and the page\'s own parse (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;

    const showDocument = async (text: string) => {
        const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await delay(150);
    };

    const open = async (text: string, width?: number) => {
        editor = await openEditorPage(width === undefined ? {} : { width });
        if (!editor) {
            return false;
        }
        page = editor.page;
        version = 0;
        await page.evaluate(() => {
            try {
                window.localStorage.clear();
            } catch {
                // No storage on this origin: the panel opens collapsed anyway.
            }
        });
        await showDocument(text);
        return true;
    };

    /** Edit as source, clicked as a person does; the caret at the box's end. */
    const openYamlBox = async () => {
        const source = await (await page.waitForSelector('.mep-properties .mep-props-source'))?.boundingBox();
        assert.ok(source);
        await page.mouse.click(source.x + source.width / 2, source.y + source.height / 2);
        await page.waitForSelector('.mep-props-editor');
        await delay(80);
    };

    const save = async () => {
        await page.keyboard.down(MOD);
        await page.keyboard.press('s');
        await page.keyboard.up(MOD);
        await delay(200);
    };

    const selectAll = async () => {
        await page.keyboard.down(MOD);
        await page.keyboard.press('a', editCommand('a'));
        await page.keyboard.up(MOD);
    };

    const edits = async () => (editor as EditorPage).edits();
    const copied = async () => (await (editor as EditorPage).posted()).filter((m): m is CopyText => m.type === 'copyText').map(m => m.text);
    const hint = () => page.$eval('.mep-hint', el => ({ text: el.textContent ?? '', tone: (el as HTMLElement).dataset.tone, shown: !(el as HTMLElement).hidden }));
    const yamlBoxOpen = async () => (await page.$('.mep-props-editor')) !== null;
    const count = () => page.$eval('.mep-properties .mep-props-count', el => el.textContent?.trim());

    /** Every edit's text from the `from`th on, each holding `needle` at most once. */
    const neverTwice = async (from: number, needle: string) => {
        for (const e of (await edits()).slice(from)) {
            assert.ok(e.text.split(needle).length <= 2, `"${needle}" twice in ${JSON.stringify(e.text)}`);
        }
    };

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    // -- the host's parse of a save from the box ------------------------------------------------------

    test('a save from the box whose YAML holds a fence and a paragraph after it: the parse makes them blocks after the front matter, the box closes, the text saved once; the next save writes nothing twice', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\n---\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, SPLIT, 'the save carries the box');
        const from = (await edits()).length;
        // The host's parse of the page's own text — a save from the YAML box asks for none itself, but any
        // reparse brings it (an extension's insertion, below): the front matter ends at the fence typed,
        // "New para" and the fence after it are a setext heading, a source block.
        await showDocument(saved.text);
        assert.strictEqual(await yamlBoxOpen(), false, 'the box is closed: what it held is in the file');
        assert.strictEqual(await count(), '2', 'the panel shows the front matter as it now is');
        assert.deepStrictEqual(await copied(), [], 'nothing lost, nothing on the clipboard');
        assert.strictEqual((await hint()).shown, false, 'nothing to say');
        assert.strictEqual(await page.evaluate(() => document.activeElement?.classList.contains('ProseMirror')), true, 'the keyboard in the editor');
        // Where the box's text ends: "New para" and the fence after it, a setext heading the editor keeps as a source block — selected.
        assert.deepStrictEqual(await page.$$eval('.mep-raw-block.ProseMirror-selectednode', els => els.map(el => el.querySelector('.mep-atom-content')?.textContent?.trim())), ['New para'], 'the block where the box\'s text ends is selected');
        // Another save, and leaving the editor, write the box's text no second time.
        await save();
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle();
        await neverTwice(from, 'New para');
        assert.ok((await edits()).slice(from).every(e => e.text === saved.text), JSON.stringify((await edits()).slice(from)));
    });

    test('an extension inserting a block while the box holds a fence and a paragraph: the box is committed, the parse of the insertion splits it, the box closes; the next save writes nothing twice', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\n---\n\nNew para');
        await (editor as EditorPage).send({ type: 'insertBlock', requestId: 1, src: '> Quote', focus: false });
        await settle();
        const answers = (await (editor as EditorPage).posted()).filter(m => m.type === 'blockInserted');
        assert.deepStrictEqual(answers, [{ type: 'blockInserted', requestId: 1, inserted: true }], 'the properties\' box is committed, not refused');
        const inserted = (await edits()).pop();
        assert.ok(inserted?.reparse, 'the insertion asks for the host\'s parse');
        assert.ok(inserted.text.startsWith('---\ntitle: Page\ntags: a\n---\n\nNew para\n---\n') && inserted.text.includes('> Quote'), JSON.stringify(inserted.text));
        const from = (await edits()).length;
        await showDocument(inserted.text);
        assert.strictEqual(await yamlBoxOpen(), false, 'the box is closed: what it held is in the file');
        assert.strictEqual(await count(), '2');
        assert.deepStrictEqual(await copied(), []);
        await save();
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle();
        await neverTwice(from, 'New para');
        assert.ok((await edits()).slice(from).every(e => e.text === inserted.text), JSON.stringify((await edits()).slice(from)));
    });

    test('typing in the box after the save, before the parse that splits it came back: the box closes, its whole text on the clipboard, a refusal says so; nothing written twice', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\n---\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, SPLIT);
        await page.keyboard.type(' more');
        const from = (await edits()).length;
        await showDocument(saved.text);
        assert.strictEqual(await yamlBoxOpen(), false);
        assert.deepStrictEqual(await copied(), ['title: Page\ntags: a\n---\n\nNew para more'], 'what the save did not carry is on the clipboard');
        const said = await hint();
        assert.deepStrictEqual([said.shown, said.tone], [true, 'refusal']);
        assert.ok(said.text.startsWith('Saved — it became separate blocks.'), said.text);
        await save();
        await settle();
        await neverTwice(from, 'New para');
    });

    // -- a box emptied, then a change from outside -----------------------------------------------------

    for (const [what, emptying] of [['emptied', async () => page.keyboard.press('Backspace')], ['left with blank lines only', async () => page.keyboard.type('\n\n')]] as const) {
        test(`the box ${what}, then the YAML changed outside: closed, nothing put on the clipboard, a neutral word`, async function () {
            this.timeout(30000);
            if (!await open(FRONT)) {
                this.skip();
            }
            await openYamlBox();
            await selectAll();
            await emptying();
            await showDocument(FRONT.replace('tags: a', 'tags: b'));
            assert.strictEqual(await yamlBoxOpen(), false, 'the box is closed');
            assert.deepStrictEqual(await copied(), [], 'the clipboard keeps what it held');
            const said = await hint();
            assert.deepStrictEqual([said.shown, said.tone, said.text], [true, 'neutral', CLOSED]);
        });
    }

    test('a source block\'s box emptied, then the block changed outside: closed, nothing put on the clipboard, a neutral word', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        const box = await (await page.waitForSelector('.mep-raw-block .mep-atom-content'))?.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + 10, box.y + box.height / 2, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor');
        await delay(80);
        await selectAll();
        await page.keyboard.press('Backspace');
        await showDocument(text.replace('raw', 'changed outside'));
        assert.strictEqual(await page.$('.mep-raw-editor'), null);
        assert.deepStrictEqual(await copied(), []);
        const said = await hint();
        assert.deepStrictEqual([said.shown, said.tone, said.text], [true, 'neutral', CLOSED_BLOCK]);
    });

    test('the neutral word for an emptied box, at 380 px in Light and Dark: inside the window, at the panel, readable', async function () {
        this.timeout(30000);
        if (!await open(FRONT, 380)) {
            this.skip();
        }
        await openYamlBox();
        await selectAll();
        await page.keyboard.press('Backspace');
        await showDocument(FRONT.replace('tags: a', 'tags: b'));
        for (const theme of [LIGHT_MODERN, DARK_MODERN]) {
            await applyTheme(page, theme);
            await delay(100);
            const placed = await page.evaluate(() => {
                const el = document.querySelector('.mep-hint') as HTMLElement;
                const r = el.getBoundingClientRect();
                const panel = (document.querySelector('.mep-properties') as HTMLElement).getBoundingClientRect();
                const style = getComputedStyle(el);
                return {
                    left: r.left, right: r.right, width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth,
                    nearPanel: Math.abs(r.top - panel.bottom) < 80 || Math.abs(r.bottom - panel.top) < 80,
                    colour: style.color, back: style.backgroundColor, shown: !el.hidden, tone: el.dataset.tone, text: el.textContent,
                };
            });
            await shot(page, `yaml-box-emptied-closed-${theme === LIGHT_MODERN ? 'light' : 'dark'}-380.png`);
            assert.ok(placed.shown, theme.name);
            assert.deepStrictEqual([placed.tone, placed.text], ['neutral', CLOSED], theme.name);
            assert.ok(placed.left >= 0 && placed.right <= placed.width, `${theme.name}: ${JSON.stringify(placed)}`);
            assert.ok(placed.scrollWidth <= placed.width, `${theme.name}: no horizontal scroll`);
            assert.ok(placed.nearPanel, `${theme.name}: ${JSON.stringify(placed)}`);
            const ratio = contrastOf(placed.colour, placed.back);
            console.log(`      ${theme.name}: hint ${placed.colour} on ${placed.back}, contrast ${ratio.toFixed(2)}`);
            assert.ok(ratio >= 4.5, `${theme.name}: contrast ${ratio.toFixed(2)}`);
        }
    });
});
