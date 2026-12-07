import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { WebviewMessage } from '../../../src/editor/protocol';
import { clickText, closeEditorPage, delay, editCommand, EditorPage, MOD, EXTENSION_ID, openEditorPage, settle, shot } from './pageHarness';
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

/** A box emptied, closed by a change from outside: not applied, and nothing said of the clipboard, which keeps what it held. */
const NOT_APPLIED = 'Not applied — the front matter changed outside the editor.';
const NOT_APPLIED_BLOCK = 'Not applied — the block changed outside the editor.';
/** A box emptied after the save, closed by that save's parse. */
const CHANGED_AFTER_SAVE = 'Saved — it became separate blocks. What you changed after saving isn\'t in the file.';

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

    /**
     * The host's answer to the page's last edit, as it gives one: the parse of
     * that text when the edit asked for it (`reparse`), else nothing — the
     * document already holds the page's text.
     */
    const answer = async () => {
        const last = (await edits()).pop();
        assert.ok(last);
        if (last.reparse) {
            await showDocument(last.text);
        }
        return last;
    };

    /** Open a source block's box: a double click on its rendering. */
    const openRawBox = async () => {
        const box = await (await page.waitForSelector('.mep-raw-block .mep-atom-content'))?.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + 10, box.y + box.height / 2, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor');
        await delay(80);
    };

    /** The hint where it stands, with its colours, after `theme` is applied; a shot as `name`. */
    const measureHint = async (theme: typeof LIGHT_MODERN, name: string, near: string) => {
        await applyTheme(page, theme);
        await delay(100);
        const placed = await page.evaluate((nearSelector: string) => {
            const el = document.querySelector('.mep-hint') as HTMLElement;
            const r = el.getBoundingClientRect();
            const at = (document.querySelector(nearSelector) as HTMLElement).getBoundingClientRect();
            const style = getComputedStyle(el);
            return {
                left: r.left, right: r.right, width: window.innerWidth, scrollWidth: document.documentElement.scrollWidth,
                near: Math.abs(r.top - at.bottom) < 80 || Math.abs(r.bottom - at.top) < 80,
                colour: style.color, back: style.backgroundColor, shown: !el.hidden, tone: el.dataset.tone, text: el.textContent,
            };
        }, near);
        await shot(page, name);
        assert.ok(placed.shown, theme.name);
        assert.ok(placed.left >= 0 && placed.right <= placed.width, `${theme.name}: ${JSON.stringify(placed)}`);
        assert.ok(placed.scrollWidth <= placed.width, `${theme.name}: no horizontal scroll`);
        assert.ok(placed.near, `${theme.name}: at ${near}: ${JSON.stringify(placed)}`);
        const ratio = contrastOf(placed.colour, placed.back);
        console.log(`      ${name}: ${placed.colour} on ${placed.back}, contrast ${ratio.toFixed(2)}`);
        assert.ok(ratio >= 4.5, `${theme.name}: contrast ${ratio.toFixed(2)}`);
        return placed;
    };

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

    // -- a commit from the box asks for the host's parse ------------------------------------------------

    test('a save from the box whose YAML holds a fence and a paragraph after it asks for the parse: the parse makes them blocks after the front matter, the box closes, the text saved once; the next save writes nothing twice', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\n---\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, SPLIT, 'the save carries the box');
        assert.deepStrictEqual([saved.save, saved.reparse], [true, true], 'the save asks for the host\'s parse');
        const from = (await edits()).length;
        // The front matter ends at the fence typed; "New para" and the closing fence are a setext heading, a source block.
        await showDocument(saved.text);
        assert.strictEqual(await yamlBoxOpen(), false, 'the box is closed: what it held is in the file');
        assert.strictEqual(await count(), '2', 'the panel shows the front matter as it now is');
        assert.deepStrictEqual(await copied(), [], 'nothing lost, nothing on the clipboard');
        assert.strictEqual((await hint()).shown, false, 'nothing to say');
        assert.strictEqual(await page.evaluate(() => document.activeElement?.classList.contains('ProseMirror')), true, 'the keyboard in the editor');
        assert.deepStrictEqual(await page.$$eval('.mep-raw-block.ProseMirror-selectednode', els => els.map(el => el.querySelector('.mep-atom-content')?.textContent?.trim())), ['New para'], 'the block where the box\'s text ends is selected');
        await save();
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle();
        await neverTwice(from, 'New para');
        assert.ok((await edits()).slice(from).every(e => e.text === saved.text), JSON.stringify((await edits()).slice(from)));
    });

    for (const [how, commit] of [
        ['Ctrl+Enter', async () => {
            await page.keyboard.down(MOD);
            await page.keyboard.press('Enter');
            await page.keyboard.up(MOD);
        }],
        ['leaving the box', async () => {
            await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        }],
    ] as const) {
        test(`${how} on the box whose YAML holds a fence and a paragraph: the edit asks for the parse, which shows the paragraph as its own block; nothing written twice`, async function () {
            this.timeout(30000);
            if (!await open(FRONT)) {
                this.skip();
            }
            await openYamlBox();
            await page.keyboard.type('\n---\n\nNew para');
            await commit();
            await settle();
            const written = await answer();
            assert.strictEqual(written.text, SPLIT);
            assert.strictEqual(written.reparse, true, 'the commit asks for the host\'s parse');
            assert.strictEqual(await count(), '2', 'the panel holds only the YAML before the fence');
            assert.deepStrictEqual(await page.$$eval('.mep-raw-block .mep-atom-content', els => els.map(el => el.textContent?.trim())), ['New para']);
            const from = (await edits()).length;
            await save();
            await settle();
            await neverTwice(from, 'New para');
            assert.deepStrictEqual(await copied(), []);
        });
    }

    for (const [how, commit] of [
        ['a save', async () => save()],
        ['Ctrl+Enter', async () => {
            await page.keyboard.down(MOD);
            await page.keyboard.press('Enter');
            await page.keyboard.up(MOD);
        }],
        ['leaving the box', async () => {
            await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        }],
    ] as const) {
        test(`${how} on the box with no line that ends the front matter asks for no parse`, async function () {
            this.timeout(30000);
            if (!await open(FRONT)) {
                this.skip();
            }
            await openYamlBox();
            await page.keyboard.type('\nauthor: me\nnote: a --- b');
            await commit();
            await settle();
            const last = (await edits()).pop();
            assert.strictEqual(last?.text, FRONT.replace('tags: a\n', 'tags: a\nauthor: me\nnote: a --- b\n'));
            assert.notStrictEqual(last.reparse, true, 'no fence line, no parse');
        });
    }

    test('typing in the text right after leaving the box with no fence line is kept: no parse comes to drop it (review M-A)', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\nauthor: me');
        // The click into the text leaves the box (its blur commits it); the typing follows at once.
        await clickText(page, 'Some text.');
        await page.keyboard.press('End');
        await page.keyboard.type(' XYZ');
        // The host answers the commit as it does: with the parse, should the commit have asked for one —
        // which would arrive while the typing still waits in the edit delay, and drop it.
        const asked = (await edits()).find(e => e.reparse === true);
        if (asked !== undefined) {
            await showDocument(asked.text);
        }
        await settle();
        const all = await edits();
        assert.strictEqual(all[all.length - 1]?.text, '---\ntitle: Page\ntags: a\nauthor: me\n---\n\nSome text. XYZ\n', 'the typing is in the file');
        assert.ok(all.every(e => e.reparse !== true), JSON.stringify(all.map(e => e.reparse)));
    });

    test('a row\'s edit asks for no parse: a row cannot end the front matter', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        const toggle = await (await page.waitForSelector('.mep-properties .mep-props-toggle'))?.boundingBox();
        assert.ok(toggle);
        await page.mouse.click(toggle.x + toggle.width / 2, toggle.y + toggle.height / 2);
        const field = await page.waitForSelector('.mep-prop-row[data-key="tags"] input.mep-prop-input', { visible: true });
        await field?.click({ clickCount: 3 });
        await page.keyboard.type('b');
        await page.keyboard.press('Enter');
        await settle();
        const last = (await edits()).pop();
        assert.strictEqual(last?.text, FRONT.replace('tags: a', 'tags: b'));
        assert.notStrictEqual(last.reparse, true);
    });

    test('a save from the box with a fence, then a change from outside elsewhere: the box closed at the save\'s parse, so nothing goes on the clipboard and nothing says "not applied" (review M1)', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\n---\n\nNew para');
        await save();
        // The host answers as it does: the parse when the save asked for it.
        const saved = await answer();
        await showDocument(saved.text.replace('Some text.', 'Some text, changed outside.'));
        assert.strictEqual(await yamlBoxOpen(), false);
        assert.deepStrictEqual(await copied(), [], 'the text is in the file: pasting it again would write it twice');
        const said = await hint();
        assert.ok(!said.text.startsWith('Not applied'), JSON.stringify(said));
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

    // -- what the box holds when its save's parse closes it ----------------------------------------------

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
        assert.ok(said.text.startsWith('Saved — it became separate blocks. What you typed after saving isn\'t in the file; the box\'s full text is on the clipboard.'), said.text);
        await save();
        await settle();
        await neverTwice(from, 'New para');
    });

    test('Enter at the end of the box after the save, before its parse came back: no change of the person\'s — the box closes, nothing copied, nothing said (review N1)', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\n---\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        assert.strictEqual(saved?.text, SPLIT);
        await page.keyboard.press('Enter');
        await showDocument(saved.text);
        assert.strictEqual(await yamlBoxOpen(), false);
        assert.deepStrictEqual(await copied(), []);
        assert.strictEqual((await hint()).shown, false);
    });

    for (const [kind, openBox, typing, text, saveText] of [
        ['the YAML box', () => openYamlBox(), '\n---\n\nNew para', FRONT, SPLIT],
        ['a source block\'s box', () => openRawBox(), '\n\nNew para', 'First.\n\n<div>raw</div>\n\nLast.\n', 'First.\n\n<div>raw</div>\n\nNew para\n\nLast.\n'],
    ] as const) {
        test(`${kind} emptied after the save, before the parse that splits it came back: closed, the clipboard untouched, a refusal without the clipboard (review M2)`, async function () {
            this.timeout(30000);
            if (!await open(text)) {
                this.skip();
            }
            await openBox();
            await page.keyboard.type(typing);
            await save();
            const saved = (await edits()).pop();
            assert.strictEqual(saved?.text, saveText);
            await selectAll();
            await page.keyboard.press('Backspace');
            await showDocument(saved.text);
            assert.strictEqual(await page.$('.mep-raw-editor'), null, 'the box is closed');
            assert.deepStrictEqual(await copied(), [], 'the clipboard keeps what it held');
            const said = await hint();
            assert.deepStrictEqual([said.shown, said.tone, said.text], [true, 'refusal', CHANGED_AFTER_SAVE]);
        });
    }

    // -- a box emptied, then a change from outside -----------------------------------------------------

    for (const [what, emptying] of [['emptied', async () => page.keyboard.press('Backspace')], ['left with blank lines only', async () => page.keyboard.type('\n\n')]] as const) {
        test(`the YAML box ${what}, then the YAML changed outside: closed, the clipboard untouched, a refusal without the clipboard (review M2)`, async function () {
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
            assert.deepStrictEqual([said.shown, said.tone, said.text], [true, 'refusal', NOT_APPLIED]);
        });
    }

    test('a source block\'s box emptied, then the block changed outside: closed, the clipboard untouched, a refusal without the clipboard (review M2)', async function () {
        this.timeout(30000);
        const text = 'First.\n\n<div>raw</div>\n\nLast.\n';
        if (!await open(text)) {
            this.skip();
        }
        await openRawBox();
        await selectAll();
        await page.keyboard.press('Backspace');
        await showDocument(text.replace('raw', 'changed outside'));
        assert.strictEqual(await page.$('.mep-raw-editor'), null);
        assert.deepStrictEqual(await copied(), []);
        const said = await hint();
        assert.deepStrictEqual([said.shown, said.tone, said.text], [true, 'refusal', NOT_APPLIED_BLOCK]);
    });

    // -- the two refusals without the clipboard, at 380 px ---------------------------------------------------

    test('the refusals for an emptied box at 380 px in Light and Dark: inside the window, at the panel, readable', async function () {
        this.timeout(40000);
        if (!await open(FRONT, 380)) {
            this.skip();
        }
        await openYamlBox();
        await selectAll();
        await page.keyboard.press('Backspace');
        await showDocument(FRONT.replace('tags: a', 'tags: b'));
        for (const [theme, name] of [[LIGHT_MODERN, 'light'], [DARK_MODERN, 'dark']] as const) {
            const placed = await measureHint(theme, `yaml-box-emptied-not-applied-${name}-380.png`, '.mep-properties');
            assert.deepStrictEqual([placed.tone, placed.text], ['refusal', NOT_APPLIED], theme.name);
        }
        await closeEditorPage(this, editor);
        editor = undefined;
        if (!await open(FRONT, 380)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\n---\n\nNew para');
        await save();
        const saved = (await edits()).pop();
        await selectAll();
        await page.keyboard.press('Backspace');
        await showDocument(saved?.text ?? '');
        for (const [theme, name] of [[LIGHT_MODERN, 'light'], [DARK_MODERN, 'dark']] as const) {
            const placed = await measureHint(theme, `yaml-box-emptied-after-save-${name}-380.png`, '.mep-properties');
            assert.deepStrictEqual([placed.tone, placed.text], ['refusal', CHANGED_AFTER_SAVE], theme.name);
        }
    });
});
