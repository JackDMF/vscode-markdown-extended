import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { WebviewMessage } from '../../../src/editor/protocol';
import { closeEditorPage, delay, EditorPage, MOD, EXTENSION_ID, openEditorPage, settle } from './pageHarness';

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
});
