import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { HistoryCause, WebviewMessage } from '../../../src/editor/protocol';
import type { ReadOnly } from '../../../src/editor/readOnly';
import { EditMessage, EditorPage, EditorPageOptions, EXTENSION_ID, MOD, SHOTS_DIR, UNDO, clickText, closeEditorPage, delay, openEditorPage, settle } from './pageHarness';
import { contrastOf } from './refusals.e2e.test';
import { DARK_MODERN, LIGHT_MODERN, Theme, applyTheme } from './themes';

const SOURCE = '# Undo\n\nLine one alpha.\n\nLine two alpha again.\n';

/** The redo key VS Code uses on the platform the browser runs on, as the hints name it. */
const REDO = process.platform === 'darwin' ? 'Cmd+Shift+Z' : process.platform === 'win32' ? 'Ctrl+Y' : 'Ctrl+Shift+Z';

const CHANGED_OUTSIDE = `Changed outside the editor — ${UNDO} undoes`;
const UNDONE = `Outside change undone — ${REDO} redoes`;
const REDONE = `Outside change redone — ${UNDO} undoes`;
const TYPING_LOST = 'Your last typing wasn\'t kept — the file changed outside the editor at the same moment.';

type History = Extract<WebviewMessage, { type: 'history' }>;

/** A long document: the change at its end is out of a short window's view. */
const LONG = ['# Long', '', ...Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} stays as it is.\n`), 'Last paragraph alpha.', ''].join('\n');

/**
 * 3A, the page's half (sketch `roadmap-1-outside-changes-sketch.md`): Ctrl+Z
 * takes back the latest change, whoever made it — the page's own step as the
 * page always has (the host told to move VS Code's history with it), any other
 * through the host (`history` without text); the documents the host answers
 * with say why the text changed, and the page says it where the keyboard is.
 * The host's half is played by the test. Each case on a page of its own.
 */
suite('Editor changes from outside and one undo (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;

    let md: Awaited<ReturnType<typeof buildEditorEngine>> | undefined;
    /** The host's document of `text`, saying why it changed. */
    const showDocument = async (text: string, why: { history?: HistoryCause; requested?: true; editDropped?: true; readOnly?: ReadOnly } = {}) => {
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE, ...why });
        await delay(150);
    };

    const open = async (text = SOURCE, options: EditorPageOptions = {}) => {
        editor = await openEditorPage(options);
        if (!editor) {
            return false;
        }
        page = editor.page;
        version = 0;
        await showDocument(text);
        return true;
    };

    const press = async (key: puppeteer.KeyInput, shift = false) => {
        await page.keyboard.down(MOD);
        if (shift) {
            await page.keyboard.down('Shift');
        }
        await page.keyboard.press(key);
        if (shift) {
            await page.keyboard.up('Shift');
        }
        await page.keyboard.up(MOD);
        await delay(120);
    };
    const undoKey = () => press('z');
    /** The redo key VS Code uses here: Ctrl+Shift+Z (Cmd+Shift+Z), Ctrl+Y on Windows. */
    const redoKey = () => (process.platform === 'win32' ? press('y') : press('z', true));

    const histories = async () => (await (editor as EditorPage).posted()).filter((m): m is History => m.type === 'history');
    /** The `edit` messages alone: `EditorPage.edits` counts a history step's text as one too. */
    const sentEdits = async () => (await (editor as EditorPage).posted()).filter((m): m is EditMessage => m.type === 'edit');
    const text = () => page.$eval('.ProseMirror', el => el.textContent ?? '');
    const hint = () => page.$eval('.mep-hint', el => ({ text: el.textContent ?? '', tone: (el as HTMLElement).dataset.tone, shown: !(el as HTMLElement).hidden })).catch(() => ({ text: '', tone: undefined, shown: false }));
    /** The text node the caret is in, `|` the caret. */
    const caret = () => page.evaluate(() => {
        const s = window.getSelection();
        const node = s?.focusNode;
        const t = node?.textContent ?? '';
        const at = s?.focusOffset ?? 0;
        return `${t.slice(0, at)}|${t.slice(at)}`;
    });
    /** The keyboard elsewhere — the search view, a text editor beside: the page's document has no focus. */
    const keyboardElsewhere = () => page.evaluate(() => {
        Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true });
    });

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    test('typing, then Ctrl+Z: the page takes its own step back, and asks the host to move VS Code\'s history with it; the redo key brings it again', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        await clickText(page, 'Line one', 0);
        await page.keyboard.type('Q');
        await settle();
        const edits = (await sentEdits()).length;
        assert.ok((await text()).includes('QLine one'));
        await undoKey();
        assert.ok(!(await text()).includes('QLine'), 'the page took its step back at once');
        let asked = await histories();
        assert.strictEqual(asked.length, 1, JSON.stringify(asked));
        assert.deepStrictEqual({ ...asked[0], baseVersion: 0 }, { type: 'history', kind: 'undo', steps: 1, baseVersion: 0, text: SOURCE });
        assert.strictEqual((await sentEdits()).length, edits, 'no edit: VS Code\'s undo takes it back');
        await redoKey();
        asked = await histories();
        assert.strictEqual(asked.length, 2);
        assert.deepStrictEqual([asked[1].kind, asked[1].steps, asked[1].text], ['redo', 1, SOURCE.replace('Line one', 'QLine one')]);
        assert.ok((await text()).includes('QLine one'));
        assert.strictEqual((await hint()).shown, false, 'the page\'s own undo and redo say nothing, as ever');
    });

    test('typed and undone inside the typing delay: the typing goes first, counted with the step', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        await clickText(page, 'Line one', 0);
        await page.keyboard.type('Q');
        await undoKey();
        const asked = await histories();
        assert.deepStrictEqual(asked.map(h => [h.kind, h.steps, h.text]), [['undo', 1, SOURCE]]);
        const edits = await sentEdits();
        assert.strictEqual(edits[edits.length - 1].text, SOURCE.replace('Line one', 'QLine one'), 'the typing was sent before the step was taken back');
    });

    test('acceptance 1: a replace from outside, then Ctrl+Z in the page: VS Code takes it back; its answer puts the caret at the change and says so; the redo key asks VS Code again', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        const replaced = SOURCE.replace(/alpha/g, 'omega');
        // Replace All in the search view: the keyboard is there, and the page says nothing.
        await keyboardElsewhere();
        await showDocument(replaced);
        assert.strictEqual((await hint()).shown, false, 'a change made with the keyboard elsewhere is told nothing');
        await page.evaluate(() => {
            delete (document as unknown as { hasFocus?: unknown }).hasFocus;
        });
        await clickText(page, 'Undo', 1);
        await undoKey();
        const asked = await histories();
        assert.deepStrictEqual(asked.map(h => [h.kind, h.steps, h.text]), [['undo', 1, undefined]], 'VS Code\'s step: no text');
        assert.ok((await text()).includes('omega'), 'nothing changes before the host answers');
        await showDocument(SOURCE, { history: { kind: 'undo', outside: true } });
        assert.ok((await text()).includes('alpha'));
        assert.deepStrictEqual(await hint(), { text: UNDONE, tone: 'neutral', shown: true });
        assert.strictEqual(await caret(), 'Line one alpha|.', 'the caret at the end of the change nearest to it');
        await redoKey();
        assert.deepStrictEqual((await histories()).map(h => [h.kind, h.text]), [['undo', undefined], ['redo', undefined]]);
        await showDocument(replaced, { history: { kind: 'redo', outside: true } });
        assert.deepStrictEqual(await hint(), { text: REDONE, tone: 'neutral', shown: true });
    });

    test('acceptance 2 (probe 6c): typing, then a replace in that paragraph from the text editor beside — Ctrl+Z is VS Code\'s, twice, the typing not taken back by the page first', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        await clickText(page, 'Line one', 0);
        await page.keyboard.type('Q');
        await settle();
        await keyboardElsewhere();
        await showDocument(SOURCE.replace('Line one alpha', 'QLine one omega'));
        await page.evaluate(() => {
            delete (document as unknown as { hasFocus?: unknown }).hasFocus;
        });
        await clickText(page, 'two', 1);
        await undoKey();
        assert.ok((await text()).includes('QLine one omega'), 'the page did not take "Q" back past the replace');
        await showDocument(SOURCE.replace('Line one', 'QLine one'), { history: { kind: 'undo', outside: true } });
        await undoKey();
        assert.deepStrictEqual((await histories()).map(h => [h.kind, h.steps, h.text]), [['undo', 1, undefined], ['undo', 1, undefined]]);
        await showDocument(SOURCE, { history: { kind: 'undo', outside: false } });
        assert.strictEqual((await hint()).shown, false, 'the page\'s own typing, taken back by VS Code: no hint');
        assert.ok(!(await text()).includes('QLine'));
    });

    test('typing, then another writer changes another paragraph: Ctrl+Z is VS Code\'s — the other writer\'s change first, the typing kept until the next', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        await clickText(page, 'Line one', 0);
        await page.keyboard.type('Q');
        await settle();
        // The paragraph typed in untouched: the page's step still applies — and is still not the latest change.
        await showDocument(SOURCE.replace('Line one', 'QLine one').replace('Line two alpha', 'Line two omega'));
        await undoKey();
        assert.ok((await text()).includes('QLine one'), 'the page did not take "Q" back past the other writer\'s change');
        assert.deepStrictEqual((await histories()).map(h => [h.kind, h.steps, h.text]), [['undo', 1, undefined]]);
    });

    test('acceptance 5: with the keyboard in the page, another writer changes the paragraph on screen: the text changes, the hint says so; Ctrl+Z asks VS Code', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        await clickText(page, 'Line two', 2);
        await showDocument(SOURCE.replace('Line one alpha', 'Line one changed by Claude'));
        assert.ok((await text()).includes('changed by Claude'));
        assert.deepStrictEqual(await hint(), { text: CHANGED_OUTSIDE, tone: 'neutral', shown: true });
        assert.strictEqual(await caret(), 'Li|ne two alpha again.', 'the caret stays where it was');
        await undoKey();
        assert.deepStrictEqual((await histories()).map(h => [h.kind, h.text]), [['undo', undefined]]);
    });

    test('a change off screen, a write the page asked for, the keyboard elsewhere: no hint', async function () {
        this.timeout(30000);
        if (!await open(LONG, { height: 400 })) {
            this.skip();
        }
        await clickText(page, 'Paragraph 1 ', 2);
        await showDocument(LONG.replace('Last paragraph alpha', 'Last paragraph omega'));
        assert.strictEqual((await hint()).shown, false, 'the change is not on screen');
        await showDocument(LONG.replace('Paragraph 2 stays', 'Paragraph 2 completed'), { requested: true });
        assert.strictEqual((await hint()).shown, false, 'a completion, a code action, a lens: the page asked for it');
        await keyboardElsewhere();
        await showDocument(LONG.replace('Paragraph 3 stays', 'Paragraph 3 replaced'));
        assert.strictEqual((await hint()).shown, false, 'the keyboard is elsewhere');
    });

    test('VS Code\'s undo of a change off screen: the caret goes there, and only then does the page scroll', async function () {
        this.timeout(30000);
        if (!await open(LONG, { height: 400 })) {
            this.skip();
        }
        await clickText(page, 'Paragraph 1 ', 2);
        const top = await page.evaluate(() => window.scrollY);
        // A change on screen: the caret moves to it, the page stays.
        await showDocument(LONG.replace('Paragraph 3 stays', 'Paragraph 3 moved'), { history: { kind: 'undo', outside: true } });
        assert.strictEqual(await caret(), 'Paragraph 3 moved| as it is.');
        assert.strictEqual(await page.evaluate(() => window.scrollY), top, 'in view already: no scroll');
        await showDocument(LONG.replace('Paragraph 3 stays', 'Paragraph 3 moved').replace('Last paragraph alpha', 'Last paragraph omega'), { history: { kind: 'undo', outside: true } });
        assert.strictEqual(await caret(), 'Last paragraph omega|.');
        const scrolled = await page.evaluate(() => window.scrollY);
        assert.ok(scrolled > top, `scrolled to the change (${top} → ${scrolled})`);
        const inView = await page.evaluate(() => {
            const r = window.getSelection()?.getRangeAt(0).getBoundingClientRect();
            return r !== undefined && r.top >= 0 && r.bottom <= window.innerHeight;
        });
        assert.ok(inView, 'the caret is in view');
        assert.deepStrictEqual(await hint(), { text: UNDONE, tone: 'neutral', shown: true });
    });

    test('typing still in the delay when another writer\'s change comes is not kept, and the page says so; so is an edit the host dropped', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        await clickText(page, 'Line two', 0);
        await page.keyboard.type('Z');
        // Inside the 250 ms delay.
        await showDocument(SOURCE.replace('Line one alpha', 'Line one changed'));
        assert.ok(!(await text()).includes('ZLine'), 'the typing is gone, as the README says');
        assert.deepStrictEqual(await hint(), { text: TYPING_LOST, tone: 'refusal', shown: true });
        await page.keyboard.press('ArrowRight');
        await delay(500);
        // Sent, then not written because the file changed meanwhile: the host says so.
        await showDocument(SOURCE.replace('Line one alpha', 'Line one changed again'), { editDropped: true });
        assert.deepStrictEqual(await hint(), { text: TYPING_LOST, tone: 'refusal', shown: true });
    });

    test('N3: another writer\'s change while a block inserted for another extension is on its way is a change from outside: said, and Ctrl+Z is VS Code\'s', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        await clickText(page, 'Line one', 2);
        await (editor as EditorPage).send({ type: 'insertBlock', requestId: 1, src: '> Quoted.\n', focus: false });
        await page.waitForFunction(() => (window as unknown as { posted: { type: string }[] }).posted.some(m => m.type === 'blockInserted'), { timeout: 2000 });
        // The host dropped the inserting edit for another writer's change, and shows that change.
        await showDocument(SOURCE.replace('Line two alpha', 'Line two omega'), { editDropped: true });
        const said = await hint();
        assert.ok(said.shown && said.tone === 'neutral' && said.text.startsWith('Changed outside the editor'), JSON.stringify(said));
        await undoKey();
        assert.deepStrictEqual((await histories()).map(h => [h.kind, h.steps, h.text]), [['undo', 1, undefined]]);
    });

    test('a read-only page asks nothing of the host for Ctrl+Z or the redo key', async function () {
        this.timeout(30000);
        if (!await open()) {
            this.skip();
        }
        await showDocument(SOURCE.replace('alpha', 'omega'), { readOnly: { reason: 'git', openFile: false } });
        await clickText(page, 'Line two', 2);
        await undoKey();
        await redoKey();
        assert.deepStrictEqual(await histories(), []);
    });

    test('a read-only page changed from outside promises no undo: no "Ctrl+Z undoes", no "redoes", the caret left where it was', async function () {
        this.timeout(30000);
        const readOnly = { reason: 'git', openFile: false } as const;
        if (!await open()) {
            this.skip();
        }
        await showDocument(SOURCE, { readOnly });
        await clickText(page, 'Line two', 2);
        await showDocument(SOURCE.replace('Line one alpha', 'Line one changed by Claude'), { readOnly });
        assert.ok((await text()).includes('changed by Claude'));
        assert.strictEqual((await hint()).shown, false, `no hint: ${JSON.stringify(await hint())}`);
        await showDocument(SOURCE, { readOnly, history: { kind: 'undo', outside: true } });
        assert.ok(!(await text()).includes('changed by Claude'));
        assert.strictEqual((await hint()).shown, false, `no redo hint: ${JSON.stringify(await hint())}`);
        assert.strictEqual(await caret(), 'Li|ne two alpha again.', 'the caret not moved to the change');
    });

    for (const [platform, redo] of [['Win32', 'Ctrl+Y'], ['MacIntel', 'Cmd+Shift+Z'], ['Linux x86_64', 'Ctrl+Shift+Z']] as const) {
        test(`on ${platform} the hint names ${redo}, the key VS Code redoes with there`, async function () {
            this.timeout(30000);
            if (!await open(SOURCE, { platform })) {
                this.skip();
            }
            await clickText(page, 'Line two', 2);
            await showDocument(SOURCE.replace('alpha', 'omega'));
            await showDocument(SOURCE, { history: { kind: 'undo', outside: true } });
            const undo = platform === 'MacIntel' ? 'Cmd+Z' : 'Ctrl+Z';
            assert.strictEqual((await hint()).text, `Outside change undone — ${redo} redoes`);
            await showDocument(SOURCE.replace('again', 'once more'));
            assert.strictEqual((await hint()).text, `Changed outside the editor — ${undo} undoes`);
        });
    }
});

/**
 * The hints of 3A in Dark Modern and Light Modern, wide and narrow (< 600 px):
 * readable (text at least 4.5:1 on the hint's own surface) and inside the
 * window. With `MEP_SHOTS_DIR` each is saved, and the measures written to
 * `outside-changes-contrast.json`.
 */
suite('Editor changes from outside: hints in themes and widths (e2e)', () => {
    const measured: Record<string, unknown> = {};

    suiteTeardown(() => {
        if (SHOTS_DIR) {
            fs.mkdirSync(SHOTS_DIR, { recursive: true });
            fs.writeFileSync(path.join(SHOTS_DIR, 'outside-changes-contrast.json'), `${JSON.stringify(measured, null, 2)}\n`);
        }
    });

    const slug = (theme: Theme) => theme.name.toLowerCase().replace(/\s+/g, '-');
    const kinds = ['changed', 'undone', 'lost'] as const;
    for (const theme of [DARK_MODERN, LIGHT_MODERN]) {
        for (const width of [800, 380]) {
            for (const kind of kinds) {
                test(`${theme.name} at ${width} px: the "${kind}" hint readable and inside the window`, async function () {
                    this.timeout(40000);
                    const editor = await openEditorPage({ width, height: 420, styles: ['markdown-extended.css'] });
                    if (!editor) {
                        this.skip();
                    }
                    const page = (editor as EditorPage).page;
                    try {
                        await applyTheme(page, theme);
                        const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
                        let version = 0;
                        const send = async (text: string, why: Record<string, unknown> = {}) => {
                            version++;
                            await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE, ...why });
                            await delay(200);
                        };
                        await send(SOURCE);
                        await clickText(page, 'Line two', 4);
                        if (kind === 'changed') {
                            await send(SOURCE.replace('Line one alpha', 'Line one changed by another writer'));
                        } else if (kind === 'undone') {
                            await send(SOURCE.replace(/alpha/g, 'omega'));
                            await send(SOURCE, { history: { kind: 'undo', outside: true } });
                        } else {
                            await page.keyboard.type('Z');
                            await send(SOURCE.replace('Line one alpha', 'Line one changed'));
                        }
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
                            return {
                                text: el.textContent ?? '', colour: getComputedStyle(el).color, back: `rgb(${rgb.map(v => Math.round(v)).join(', ')})`,
                                left: box.left, right: box.right, width: window.innerWidth,
                            };
                        });
                        const contrast = Number(contrastOf(m.colour, m.back).toFixed(2));
                        const name = `outside-${kind}-${slug(theme)}-${width}`;
                        measured[name] = { text: m.text, contrast, colour: m.colour, back: m.back, left: Math.round(m.left), right: Math.round(m.right) };
                        if (SHOTS_DIR) {
                            const session = await page.createCDPSession();
                            const { data } = await session.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height: 420, scale: 1 } });
                            fs.writeFileSync(path.join(SHOTS_DIR, `${name}.png`), Buffer.from(data, 'base64'));
                        }
                        assert.ok(contrast >= 4.5, `${name}: ${contrast}:1 (${m.colour} on ${m.back})`);
                        assert.ok(m.left >= 0 && m.right <= m.width, `${name}: the hint stands in the window (${m.left}–${m.right} of ${m.width})`);
                    } finally {
                        await (editor as EditorPage).close();
                    }
                });
            }
        }
    }
});
