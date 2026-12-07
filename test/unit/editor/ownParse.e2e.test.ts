import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { judgeInsertion } from '../../../src/editor/host/insertCheck';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { WebviewMessage } from '../../../src/editor/protocol';
import { EditMessage, EditorPage, EXTENSION_ID, MOD, SHOTS_DIR, clickText, closeEditorPage, delay, openEditorPage, settle } from './pageHarness';
import { contrastOf } from './refusals.e2e.test';
import { DARK_MODERN, LIGHT_MODERN, Theme, applyTheme } from './themes';

type History = Extract<WebviewMessage, { type: 'history' }>;
type CopyText = Extract<WebviewMessage, { type: 'copyText' }>;

const RAW = 'First.\n\n<div>raw</div>\n\nLast.\n';
const FRONT = '---\ntitle: Page\ntags: a\n---\n\nSome text.\n';
const PLAIN = 'Intro paragraph.\n\nSecond paragraph here.\n\nLast paragraph.\n';
const TYPING_LOST = 'Your last typing wasn\'t kept — the file changed outside the editor at the same moment.';
const TYPING_LOST_WITH_REFUSED = 'Your last typing wasn\'t kept — a block another extension inserted was refused at the same moment.';

/**
 * Typing while the host parses the page's own text: a source box's commit, a
 * YAML box that writes a fence line, a save from an open box, a block another
 * extension inserted — each asks for the host's parse (`reparse`) — and an
 * engine changed, which posts the same text parsed again. The host's answer
 * is that text, and says so (`echo`); typed meanwhile, it would put back the
 * text without the typing, and the edit still in the delay would go with it.
 * The page keeps its document and asks for the parse of what it holds now.
 * The host's half (`echo`, and writing an edit made behind it) is played by
 * the test, as `session.ts` does it (`host.test.ts`). Each case on a page of
 * its own.
 */
suite('Editor typing while the host parses the page\'s own text (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;
    let md: Awaited<ReturnType<typeof buildEditorEngine>> | undefined;

    /** The host posts `text` as the next version; `echo`: the page's own text parsed again. */
    const showDocument = async (text: string, echo = false, wait = 150) => {
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        await (editor as EditorPage).send({
            type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, seq: version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE,
            ...(echo ? { echo: true as const } : {}),
        });
        await delay(wait);
    };

    const open = async (text: string) => {
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        editor = await openEditorPage({ width: 1000 });
        if (!editor) {
            return false;
        }
        page = editor.page;
        version = 0;
        await page.evaluate(() => {
            try {
                window.localStorage.clear();
            } catch {
                // No storage on this origin.
            }
        });
        await showDocument(text);
        await page.waitForSelector('.ProseMirror');
        return true;
    };

    const posted = async () => (editor as EditorPage).posted();
    const edits = async () => (await posted()).filter((m): m is EditMessage => m.type === 'edit');
    const histories = async () => (await posted()).filter((m): m is History => m.type === 'history');
    const copied = async () => (await posted()).filter((m): m is CopyText => m.type === 'copyText').map(m => m.text);
    const text = () => page.$eval('.ProseMirror', el => el.textContent ?? '');
    const blocks = () => page.$$eval('.ProseMirror > *', els => els.map(el => el.textContent?.trim()));
    const hint = () => page.$eval('.mep-hint', el => ({ text: el.textContent ?? '', tone: (el as HTMLElement).dataset.tone, shown: !(el as HTMLElement).hidden }))
        .catch(() => ({ text: '', tone: undefined, shown: false }));

    /** The last edit that asked for the host's parse. */
    const asked = async () => {
        const all = (await edits()).filter(e => e.reparse === true);
        const last = all[all.length - 1];
        assert.ok(last, 'an edit asked for the host\'s parse');
        return last;
    };

    /** Nothing typed has gone out yet: the host's answer comes while the typing waits in the delay. */
    const stillInDelay = async (needle: string) => {
        assert.ok((await edits()).every(e => !e.text.includes(needle)), `"${needle}" was sent before the host answered: the case did not happen`);
    };

    /** Every edit's text holds `needle` at most once. */
    const neverTwice = async (needle: string) => {
        for (const e of await edits()) {
            assert.ok(e.text.split(needle).length <= 2, `"${needle}" twice in ${JSON.stringify(e.text)}`);
        }
    };

    const undoKey = async () => {
        await page.keyboard.down(MOD);
        await page.keyboard.press('z');
        await page.keyboard.up(MOD);
        await delay(150);
    };

    const save = async () => {
        await page.keyboard.down(MOD);
        await page.keyboard.press('s');
        await page.keyboard.up(MOD);
        await delay(100);
    };

    /** Open the source block's box: a double click on its rendering. */
    const openRawBox = async () => {
        const box = await (await page.waitForSelector('.mep-raw-block .mep-atom-content'))?.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + 10, box.y + box.height / 2, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor');
        await delay(80);
    };

    /** Edit as source on the properties, as a person clicks it. */
    const openYamlBox = async () => {
        const source = await (await page.waitForSelector('.mep-properties .mep-props-source'))?.boundingBox();
        assert.ok(source);
        await page.mouse.click(source.x + source.width / 2, source.y + source.height / 2);
        await page.waitForSelector('.mep-props-editor');
        await delay(80);
    };

    /** Into the paragraph holding `needle`, at its end — which leaves an open box — and `typed` at once. Never the paragraph right after the box: its Apply and Cancel stand over it. */
    const typeAtEnd = async (needle: string, typed: string) => {
        await clickText(page, needle);
        await page.keyboard.press('End');
        await page.keyboard.type(typed);
    };

    /**
     * After the host's echo: the typing still on the page, then sent with the
     * request for a parse against that version; the host writes it and answers
     * with its parse, which is taken in. Returns that last text.
     */
    const typingGoesOn = async (expected: string) => {
        assert.ok((await text()).includes('XYZ'), 'the typing is still on the page');
        await settle();
        const last = (await edits()).pop();
        assert.strictEqual(last?.text, expected, 'the typing goes to the host');
        assert.strictEqual(last.reparse, true, 'with the request for the parse of what the page holds now');
        assert.deepStrictEqual([last.baseVersion, last.baseSeq], [version, version], 'against the document the echo brought');
        await showDocument(last.text, true);
        assert.ok((await text()).includes('XYZ'), 'the parse of it keeps the typing');
        assert.strictEqual((await hint()).shown, false, 'nothing lost, nothing said');
        assert.deepStrictEqual(await copied(), []);
        await neverTwice('XYZ');
        return last.text;
    };

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    test('a source box left for the text, whose parse makes two blocks, typing at once: the typing stays and reaches the host; one Ctrl+Z takes back the typing only', async function () {
        this.timeout(30000);
        if (!await open(RAW)) {
            this.skip();
        }
        await openRawBox();
        await page.keyboard.type('\n\nNew para');
        await typeAtEnd('First.', ' XYZ');
        await stillInDelay('XYZ');
        const commit = await asked();
        assert.strictEqual(commit.text, 'First.\n\n<div>raw</div>\n\nNew para\n\nLast.\n');
        await showDocument(commit.text, true);
        const last = await typingGoesOn('First. XYZ\n\n<div>raw</div>\n\nNew para\n\nLast.\n');
        await neverTwice('New para');
        assert.deepStrictEqual(await blocks(), ['First. XYZ', 'raw', 'New para', 'Last.'], 'the parse is taken in: a source block and a paragraph');
        await undoKey();
        assert.ok(!(await text()).includes('XYZ'), 'the typing taken back');
        assert.ok((await text()).includes('New para'), 'the box\'s commit not');
        const undo = (await histories()).pop();
        assert.deepStrictEqual([undo?.kind, undo?.steps, undo?.text], ['undo', 1, commit.text], `VS Code's history moves by the one edit the typing went as (${last.length})`);
    });

    test('typing sent behind a source box\'s commit, then deleted back to the commit\'s text before the echo comes: the page sends that text again, so the file is what the page shows; nothing said', async function () {
        this.timeout(30000);
        if (!await open(RAW)) {
            this.skip();
        }
        await openRawBox();
        await page.keyboard.type('\n\nNew para');
        await typeAtEnd('First.', ' XYZ');
        await delay(400);
        const commit = await asked();
        assert.strictEqual(commit.text, 'First.\n\n<div>raw</div>\n\nNew para\n\nLast.\n');
        const typed = (await edits()).pop();
        assert.strictEqual(typed?.text, 'First. XYZ\n\n<div>raw</div>\n\nNew para\n\nLast.\n', 'the typing went to the host, against the version before the echo: the host writes it (`heldBases`)');
        for (let i = 0; i < 4; i++) {
            await page.keyboard.press('Backspace');
        }
        const sentBefore = (await edits()).length;
        assert.strictEqual((await edits()).pop()?.text, typed.text, 'the deletion still waits in the delay as the echo comes: the case did not happen');
        await showDocument(commit.text, true);
        assert.strictEqual((await hint()).shown, false, 'nothing lost: the page holds what it typed');
        await settle();
        const after = (await edits()).slice(sentBefore);
        const last = after.pop();
        assert.strictEqual(last?.text, commit.text, 'the deletion goes to the host too: the file is the page\'s text again');
        assert.strictEqual(last.reparse, true, 'with the request for the parse of it');
        assert.deepStrictEqual([last.baseVersion, last.baseSeq], [version, version], 'against the document the echo brought');
        await showDocument(last.text, true);
        assert.ok(!(await text()).includes('XYZ'));
        assert.strictEqual((await hint()).shown, false);
        await neverTwice('XYZ');
        await neverTwice('New para');
    });

    test('the YAML box left with a fence line in it, typing in the text at once: the typing stays and reaches the host; one Ctrl+Z takes back the typing only', async function () {
        this.timeout(30000);
        if (!await open(FRONT)) {
            this.skip();
        }
        await openYamlBox();
        await page.keyboard.type('\n---\n\nNew para');
        await typeAtEnd('Some text.', ' XYZ');
        await stillInDelay('XYZ');
        const commit = await asked();
        assert.strictEqual(commit.text, '---\ntitle: Page\ntags: a\n---\n\nNew para\n---\n\nSome text.\n');
        await showDocument(commit.text, true);
        await typingGoesOn('---\ntitle: Page\ntags: a\n---\n\nNew para\n---\n\nSome text. XYZ\n');
        await neverTwice('New para');
        assert.strictEqual(await page.$eval('.mep-properties .mep-props-count', el => el.textContent?.trim()), '2', 'the parse is taken in: the front matter ends at the fence');
        await undoKey();
        assert.ok(!(await text()).includes('XYZ'));
        const undo = (await histories()).pop();
        assert.deepStrictEqual([undo?.kind, undo?.steps, undo?.text], ['undo', 1, commit.text]);
    });

    test('typing sent before the parse came back (a slow parse): the page keeps it, and asks for the parse of it; nothing said, one Ctrl+Z takes it back', async function () {
        this.timeout(30000);
        if (!await open(RAW)) {
            this.skip();
        }
        await openRawBox();
        await page.keyboard.type('\n\nNew para');
        await typeAtEnd('First.', ' XYZ');
        const commit = await asked();
        await settle();
        const typed = (await edits()).pop();
        assert.strictEqual(typed?.text, 'First. XYZ\n\n<div>raw</div>\n\nNew para\n\nLast.\n', 'the typing went out before the parse came');
        assert.strictEqual(typed.baseVersion, commit.baseVersion);
        const sentBefore = (await edits()).length;
        // The host wrote that typing over the parse it posted (`heldBases`); the page gets the parse of the commit.
        await showDocument(commit.text, true);
        assert.ok((await text()).includes('XYZ'), 'the typing is still on the page');
        assert.strictEqual((await hint()).shown, false, 'no change from outside: nothing said');
        const ask = (await edits()).slice(sentBefore);
        assert.deepStrictEqual(ask.map(e => [e.text, e.reparse, e.baseVersion]), [[typed.text, true, version]], 'the page asks for the parse of what the host now holds, the same text');
        await showDocument(typed.text, true);
        assert.deepStrictEqual(await blocks(), ['First. XYZ', 'raw', 'New para', 'Last.']);
        await neverTwice('XYZ');
        await undoKey();
        assert.ok(!(await text()).includes('XYZ'));
        const undo = (await histories()).pop();
        assert.deepStrictEqual([undo?.kind, undo?.steps, undo?.text], ['undo', 1, commit.text], 'one edit: the one the typing went as');
    });

    test('a save from an open source box, then a click into the text and typing at once: the typing stays and reaches the host', async function () {
        this.timeout(30000);
        if (!await open(RAW)) {
            this.skip();
        }
        await openRawBox();
        await page.keyboard.type('\n\nNew para');
        await save();
        const saved = await asked();
        assert.deepStrictEqual([saved.text, saved.save], ['First.\n\n<div>raw</div>\n\nNew para\n\nLast.\n', true]);
        await typeAtEnd('First.', ' XYZ');
        await stillInDelay('XYZ');
        await showDocument(saved.text, true);
        await typingGoesOn('First. XYZ\n\n<div>raw</div>\n\nNew para\n\nLast.\n');
        await neverTwice('New para');
        assert.deepStrictEqual(await blocks(), ['First. XYZ', 'raw', 'New para', 'Last.']);
    });

    test('the engine changed while typing waits in the delay: the same text parsed again keeps the typing, which then asks for the parse', async function () {
        this.timeout(30000);
        if (!await open(PLAIN)) {
            this.skip();
        }
        await typeAtEnd('Second', ' XYZ');
        await stillInDelay('XYZ');
        // `onDidChangeEngine`: the host posts the text the page last sent, parsed with the new engine.
        await showDocument(PLAIN, true);
        await typingGoesOn(PLAIN.replace('here.', 'here. XYZ'));
        await undoKey();
        const undo = (await histories()).pop();
        assert.deepStrictEqual([undo?.kind, undo?.steps, undo?.text], ['undo', 1, PLAIN]);
    });

    test('a block another extension inserted, typing at once: the typing stays and reaches the host, the caret where it was typed; Ctrl+Z is VS Code\'s, the typing first', async function () {
        this.timeout(30000);
        if (!await open(PLAIN)) {
            this.skip();
        }
        await clickText(page, 'Intro', 3);
        await (editor as EditorPage).send({ type: 'insertBlock', requestId: 1, src: '> Quoted.', focus: false });
        await page.waitForFunction(() => (window as unknown as { posted: { type: string }[] }).posted.some(m => m.type === 'blockInserted'), { timeout: 2000 });
        await typeAtEnd('Last paragraph', ' XYZ');
        await stillInDelay('XYZ');
        const inserted = await asked();
        assert.ok(inserted.insert, 'the insertion\'s edit');
        assert.strictEqual(judgeInsertion(md as NonNullable<typeof md>, inserted.text, inserted.insert).refused, undefined, 'the block stands alone');
        await showDocument(inserted.text, true);
        await typingGoesOn(PLAIN.replace('Intro paragraph.\n', 'Intro paragraph.\n\n> Quoted.\n').replace('Last paragraph.', 'Last paragraph. XYZ'));
        await page.waitForSelector('.ProseMirror > blockquote');
        const caret = await page.evaluate(() => window.getSelection()?.focusNode?.textContent ?? '');
        assert.strictEqual(caret, 'Last paragraph. XYZ', 'the caret stays in the text typed, not after the block');
        const before = (await histories()).length;
        await undoKey();
        const undo = (await histories()).slice(before);
        assert.deepStrictEqual(undo.map(h => [h.kind, h.steps, h.text]), [['undo', 1, undefined]],
            'VS Code\'s step: the typing went after the insertion, which is not the page\'s history\'s to take above it');
    });

    test('typing while a block another extension inserted is refused: the host\'s text without the blocks has none of it either, and the page says so', async function () {
        this.timeout(30000);
        if (!await open('Intro paragraph.\n\n```js\nlet a = 1;\n')) {
            this.skip();
        }
        await clickText(page, 'let a', 3);
        await (editor as EditorPage).send({ type: 'insertBlock', requestId: 1, src: '> Quoted.', focus: false });
        await page.waitForFunction(() => (window as unknown as { posted: { type: string }[] }).posted.some(m => m.type === 'blockInserted'), { timeout: 2000 });
        await clickText(page, 'Intro');
        await page.keyboard.type('XYZ');
        await stillInDelay('XYZ');
        const inserted = await asked();
        assert.ok(inserted.insert);
        const verdict = judgeInsertion(md as NonNullable<typeof md>, inserted.text, inserted.insert);
        assert.strictEqual(verdict.refused, 'not-separate');
        await (editor as EditorPage).send({ type: 'insertBlockRefused', requestId: 1, reason: 'not-separate' });
        await showDocument(verdict.text as string);
        assert.ok(!(await text()).includes('XYZ'), 'the page shows the file');
        assert.deepStrictEqual(await hint(), { text: TYPING_LOST_WITH_REFUSED, tone: 'refusal', shown: true });
        await undoKey();
        assert.deepStrictEqual((await histories()).map(h => [h.kind, h.steps, h.text]), [['undo', 1, undefined]], 'VS Code\'s step: the page\'s steps no longer match the file');
    });

    /** The same version posted again under another `seq`, as after an insertion refused with nothing written. */
    const sameVersionNewSeq = async () => {
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, PLAIN, {})), version, seq: 77, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await delay(150);
    };

    test('the caret carries the seq of the document the page holds: the host tells two documents of one version apart by it', async function () {
        this.timeout(30000);
        if (!await open(PLAIN)) {
            this.skip();
        }
        await sameVersionNewSeq();
        await clickText(page, 'Second', 3);
        await delay(250);
        const caret = (await posted()).filter((m): m is Extract<WebviewMessage, { type: 'caret' }> => m.type === 'caret').pop();
        assert.deepStrictEqual([caret?.baseVersion, caret?.baseSeq], [version, 77]);
    });

    test('a map answer carries the seq of the document the page holds', async function () {
        this.timeout(30000);
        if (!await open(PLAIN)) {
            this.skip();
        }
        await sameVersionNewSeq();
        await (editor as EditorPage).send({ type: 'map', id: 5, toSource: [3], toPage: [] });
        await delay(100);
        const mapped = (await posted()).filter((m): m is Extract<WebviewMessage, { type: 'mapped' }> => m.type === 'mapped').pop();
        assert.deepStrictEqual([mapped?.id, mapped?.baseVersion, mapped?.baseSeq], [5, version, 77]);
    });

    test('an echo that makes the page read-only is taken in as before: the page shows the document, and asks for no parse', async function () {
        this.timeout(30000);
        if (!await open(PLAIN)) {
            this.skip();
        }
        await typeAtEnd('Second', ' XYZ');
        await stillInDelay('XYZ');
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        await (editor as EditorPage).send({
            type: 'document', json: parsedDocumentToJSON(parseDocument(md, PLAIN, {})), version, seq: version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE,
            echo: true, readOnly: { reason: 'not-writable', openFile: false },
        });
        await delay(150);
        await settle();
        await delay(300);
        assert.ok(!(await text()).includes('XYZ'), 'the page shows the read-only document');
        assert.ok((await edits()).every(e => !e.text.includes('XYZ')), 'nothing asked of a document that cannot be written');
    });

    test('a document of another text while typing waits is still a change from outside: the typing is not kept, and the page says so', async function () {
        this.timeout(30000);
        if (!await open(PLAIN)) {
            this.skip();
        }
        await typeAtEnd('Second', ' XYZ');
        await showDocument(PLAIN.replace('Last', 'Changed last'));
        assert.ok(!(await text()).includes('XYZ'));
        assert.deepStrictEqual(await hint(), { text: TYPING_LOST, tone: 'refusal', shown: true });
    });
});

/**
 * The hint for typing lost to a refused insertion, in Dark Modern and Light
 * Modern at 380 px: readable (text at least 4.5:1 on the hint's own surface),
 * inside the window and not cut off. With `MEP_SHOTS_DIR` each is saved.
 */
suite('Editor typing while the host parses the page\'s own text: the hint in themes, narrow (e2e)', () => {
    const slug = (theme: Theme) => theme.name.toLowerCase().replace(/\s+/g, '-');
    const WIDTH = 380;
    const HEIGHT = 420;
    for (const theme of [DARK_MODERN, LIGHT_MODERN]) {
        test(`${theme.name} at ${WIDTH} px: typing lost to a refused block, said readably and whole`, async function () {
            this.timeout(40000);
            const editor = await openEditorPage({ width: WIDTH, height: HEIGHT, styles: ['markdown-extended.css'] });
            if (!editor) {
                this.skip();
            }
            const page = (editor as EditorPage).page;
            try {
                await applyTheme(page, theme);
                const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
                const SOURCE = 'Intro paragraph.\n\n```js\nlet a = 1;\n';
                let version = 0;
                const send = async (text: string) => {
                    version++;
                    await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, seq: version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
                    await delay(150);
                };
                await send(SOURCE);
                await page.waitForSelector('.ProseMirror');
                await clickText(page, 'let a', 3);
                await (editor as EditorPage).send({ type: 'insertBlock', requestId: 1, src: '> Quoted.', focus: false });
                await page.waitForFunction(() => (window as unknown as { posted: { type: string }[] }).posted.some(m => m.type === 'blockInserted'), { timeout: 2000 });
                await clickText(page, 'Intro');
                await page.keyboard.type('XYZ');
                const inserted = (await (editor as EditorPage).posted()).filter((m): m is EditMessage => m.type === 'edit' && m.insert !== undefined).pop();
                assert.ok(inserted?.insert, 'the insertion went to the host');
                const verdict = judgeInsertion(md, inserted.text, inserted.insert);
                assert.strictEqual(verdict.refused, 'not-separate');
                await (editor as EditorPage).send({ type: 'insertBlockRefused', requestId: 1, reason: 'not-separate' });
                await send(verdict.text as string);
                await page.waitForSelector('.mep-hint:not([hidden])', { timeout: 2000 });
                await delay(250);
                const m = await page.$eval('.mep-hint', el => {
                    const parse = (c: string): number[] => {
                        const x = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
                        return x ? [Number(x[1]), Number(x[2]), Number(x[3]), x[4] === undefined ? 1 : Number(x[4])] : [0, 0, 0, 0];
                    };
                    const layers: number[][] = [];
                    for (let p: Element | null = el; p; p = p.parentElement) {
                        const layer = parse(getComputedStyle(p).backgroundColor);
                        if (layer[3] > 0) {
                            layers.push(layer);
                        }
                        if (layer[3] >= 1) {
                            break;
                        }
                    }
                    let rgb = [255, 255, 255];
                    for (const [r, g, b, a] of layers.reverse()) {
                        rgb = [r * a + rgb[0] * (1 - a), g * a + rgb[1] * (1 - a), b * a + rgb[2] * (1 - a)];
                    }
                    const box = el.getBoundingClientRect();
                    const line = parseFloat(getComputedStyle(el).lineHeight);
                    return {
                        text: el.textContent ?? '', colour: getComputedStyle(el).color, back: `rgb(${rgb.map(v => Math.round(v)).join(', ')})`,
                        left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: window.innerWidth, height: window.innerHeight,
                        cut: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
                        lines: Number.isFinite(line) && line > 0 ? Math.round(el.clientHeight / line) : undefined,
                    };
                });
                const contrast = Number(contrastOf(m.colour, m.back).toFixed(2));
                const name = `own-parse-refused-${slug(theme)}-${WIDTH}`;
                console.log(`      ${name}: ${contrast}:1 (${m.colour} on ${m.back}), ${Math.round(m.left)}–${Math.round(m.right)} of ${m.width}, ${Math.round(m.top)}–${Math.round(m.bottom)} of ${m.height}, about ${m.lines} lines, cut ${m.cut}`);
                if (SHOTS_DIR) {
                    fs.mkdirSync(SHOTS_DIR, { recursive: true });
                    const session = await page.createCDPSession();
                    const { data } = await session.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT, scale: 1 } });
                    fs.writeFileSync(path.join(SHOTS_DIR, `${name}.png`), Buffer.from(data, 'base64'));
                }
                assert.strictEqual(m.text, TYPING_LOST_WITH_REFUSED);
                assert.ok(contrast >= 4.5, `${name}: ${contrast}:1 (${m.colour} on ${m.back})`);
                assert.ok(m.left >= 0 && m.right <= m.width, `${name}: the hint stands in the window (${m.left}–${m.right} of ${m.width})`);
                assert.ok(m.top >= 0 && m.bottom <= m.height, `${name}: the hint stands in the window (${m.top}–${m.bottom} of ${m.height})`);
                assert.ok(!m.cut, `${name}: the hint's text is not cut off`);
            } finally {
                await (editor as EditorPage).close();
            }
        });
    }
});
