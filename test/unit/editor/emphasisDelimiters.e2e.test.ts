import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { causeReason } from '../../../src/editor/serialize';
import { MarkdownIt } from '../../../src/@types/markdown-it';
import { EXTENSION_ID, EditorPage, MOD, clickText, closeEditorPage, delay, editCommand, openEditorPage, settle } from './pageHarness';

const SECOND = 'Zweiter  Absatz mit *gelb* und __blau__.';
const SOURCE = `Ein Wort _check_ hier.\n\n${SECOND}\n`;

/** ProseMirror's history starts a new step after a pause this long (`newGroupDelay`, 500 ms). */
const PAUSE = 700;

/**
 * #226 in the page: a letter typed right before a green word (`_check_`) was
 * saved as `X*check*` — yellow, another mark. The `_` cannot stand against a
 * letter, so the editor puts a space between the two (`markSpace.ts`), the
 * caret before it; a space typed there goes past it. Each case on a page of its
 * own, with real keys and a real input method's events.
 */
suite('Editor emphasis delimiters: typing beside a green word (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let md: MarkdownIt;

    const show = async (text: string, version: number) => {
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await delay(150);
    };
    const open = async (context: Mocha.Context, text: string, width = 1200) => {
        context.timeout(30000);
        editor = await openEditorPage({ width, builtinMarkdown: false });
        if (!editor) {
            context.skip();
        }
        page = editor.page;
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        await show(text, 1);
    };
    const hint = () => page.$eval('.mep-hint', el => ((el as HTMLElement).hidden ? '' : el.textContent ?? ''));
    const texts = (selector: string) => page.$$eval(`.ProseMirror ${selector}`, els => els.map(el => el.textContent));
    const greens = () => texts('em');
    const press = async (key: puppeteer.KeyInput, shift = false) => {
        await page.keyboard.down(MOD);
        if (shift) {
            await page.keyboard.down('Shift');
        }
        await page.keyboard.press(key, editCommand(key, shift));
        if (shift) {
            await page.keyboard.up('Shift');
        }
        await page.keyboard.up(MOD);
        await delay(100);
    };
    /** What Ctrl+S writes. */
    const save = async () => {
        await settle();
        await press('s');
        await settle();
        const edits = await (editor as EditorPage).edits();
        const saved = edits[edits.length - 1];
        assert.strictEqual(saved.save, true);
        return saved.text;
    };
    /**
     * The page after one letter typed elsewhere in the paragraph, the caret right before `check`, and an input
     * method there: `steps` composed one in place of the other. The letter first: the first edit of a paragraph
     * draws it anew, which ends any composition in it, beside a mark or not.
     */
    const compose = async (steps: readonly string[]): Promise<puppeteer.CDPSession> => {
        await clickText(page, 'Wort', 4);
        await page.keyboard.type('e');
        await clickText(page, 'check', 0);
        await delay(PAUSE);
        const cdp = await page.createCDPSession();
        for (const step of steps) {
            await cdp.send('Input.imeSetComposition', { text: step, selectionStart: step.length, selectionEnd: step.length });
            await delay(60);
        }
        return cdp;
    };

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    for (const width of [1200, 420]) {
        test(`${width} px: "neu mehr" typed right before _check_ is saved as "neu mehr _check_", one space each; Y at its end as _checkY_`, async function () {
            await open(this, SOURCE, width);
            await clickText(page, 'check', 0);
            await page.keyboard.type('n');
            await delay(50);
            assert.deepStrictEqual([await texts('p:first-child'), await greens(), await hint()], [['Ein Wort n check hier.'], ['check'], '']);
            await page.keyboard.type('eu mehr');
            assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort neu mehr check hier.']);

            // At the word's end the letter joins the mark: saved, still `_`.
            await clickText(page, 'check', 4);
            await page.keyboard.press('ArrowRight');
            await page.keyboard.type('Y');
            const saved = await save();
            assert.strictEqual(saved, `Ein Wort neu mehr _checkY_ hier.\n\n${SECOND}\n`);
            assert.ok((await (editor as EditorPage).edits()).every(e => !e.text.includes('*check')), 'no edit wrote the word yellow');

            // The host's parse of the saved text, posted back, draws the word green again.
            await show(saved, 2);
            assert.deepStrictEqual(await greens(), ['checkY']);
            assert.strictEqual(await hint(), '');
        });
    }

    test('the space typed right before the pending one goes past it; a second is a space of its own', async function () {
        await open(this, SOURCE);
        await clickText(page, 'check', 0);
        await page.keyboard.type('n ');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort n check hier.']);
        await page.keyboard.type(' ');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort n  check hier.']);
        await page.keyboard.type('(');
        // The save writes two spaces as one, as it does everywhere.
        assert.strictEqual(await save(), `Ein Wort n (_check_ hier.\n\n${SECOND}\n`);
    });

    test('once the caret has left, the space is an ordinary one: a space typed there is kept', async function () {
        await open(this, SOURCE);
        await clickText(page, 'check', 0);
        await page.keyboard.type('n');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.type(' ');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort n  check hier.']);
    });

    test('Ctrl+Z takes the letter and its space back at once, and redo brings both; Backspace over the letter takes the space too', async function () {
        await open(this, SOURCE);
        await clickText(page, 'check', 0);
        await page.keyboard.type('n');
        await delay(PAUSE);
        await press('z');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort check hier.']);
        await press('z', true);
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort n check hier.']);
        await press('z');
        await delay(PAUSE);
        // Typed on in one go: one step, as typing is grouped everywhere.
        await page.keyboard.type('neu');
        await delay(PAUSE);
        await press('z');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort check hier.']);
        await page.keyboard.type('ab');
        await page.keyboard.press('Backspace');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort a check hier.']);
        await page.keyboard.press('Backspace');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort check hier.']);
        assert.strictEqual(await save(), SOURCE);
    });

    test('after a blue word with the formatting turned off: __check__ n', async function () {
        await open(this, 'Ein Wort __check__.\n');
        await clickText(page, 'check', 4);
        await page.keyboard.press('ArrowRight');
        await press('b');
        await page.keyboard.type('neu');
        assert.deepStrictEqual([await texts('strong'), await hint()], [['check'], '']);
        assert.strictEqual(await save(), 'Ein Wort __check__ neu.\n');
    });

    test('in a heading and in a table cell: the same space, and typed past', async function () {
        await open(this, '## Ein _check_ hier\n\n| a | b |\n| - | - |\n| Ein __zelle__ | x |\n');
        await clickText(page, 'check', 0);
        await page.keyboard.type('neu da');
        await clickText(page, 'zelle', 0);
        await page.keyboard.type('neu da');
        assert.deepStrictEqual([await greens(), await texts('td strong'), await hint()], [['check'], ['zelle'], '']);
        const saved = await save();
        assert.ok(saved.startsWith('## Ein neu da _check_ hier\n'), saved);
        assert.ok(saved.includes('| Ein neu da __zelle__ | x |'), saved);
    });

    test('beside a sidenote, where the editor puts typed text in itself: the same space, and typed past', async function () {
        await open(this, 'Wort ++eins|zwei++_check_ hier.\n');
        // Out of the note, the caret right after it: a click there is the note's.
        await clickText(page, 'zwei', 2);
        await page.keyboard.press('Escape');
        await page.keyboard.type('neu ');
        assert.deepStrictEqual([await greens(), await hint()], [['check'], '']);
        assert.strictEqual(await save(), 'Wort ++eins|zwei++neu _check_ hier.\n');
    });

    test('the space before the word deleted is still refused with the reason', async function () {
        await open(this, SOURCE);
        await clickText(page, 'check', 0);
        await page.keyboard.press('Backspace');
        await settle();
        assert.strictEqual(await hint(), causeReason({ kind: 'lost', noun: 'emphasis' }));
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort check hier.']);
    });

    for (const [name, steps, text] of [['a dead key (´, é)', ['´'], 'é'], ['a composed letter held past the edit delay (¨, ä)', ['¨', 'ä'], 'ä'], ['an input method (か, かん, 漢)', ['か', 'かん'], '漢']] as const) {
        test(`${name} right before _check_: nothing is put in until it ends, then the space, undone with it`, async function () {
            await open(this, SOURCE);
            const cdp = await compose(steps);
            const composed = steps[steps.length - 1];
            assert.deepStrictEqual([await texts('p:first-child'), await hint()], [[`Ein Worte ${composed}check hier.`], ''], 'while it is composed');
            // What is written meanwhile keeps the word green: with the space, where the text needs one.
            await settle();
            const meanwhile = (await (editor as EditorPage).edits()).pop()?.text ?? '';
            assert.strictEqual(meanwhile, `Ein Worte ${composed}${steps.length > 1 ? ' ' : ''}_check_ hier.\n\n${SECOND}\n`);
            await cdp.send('Input.insertText', { text });
            await delay(100);
            assert.deepStrictEqual([await texts('p:first-child'), await greens(), await hint()], [[`Ein Worte ${text} check hier.`], ['check'], '']);
            await delay(PAUSE);
            await press('z');
            assert.deepStrictEqual(await texts('p:first-child'), ['Ein Worte check hier.'], 'one step: the text and its space');
            await press('z', true);
            await page.keyboard.type('n');
            assert.strictEqual(await save(), `Ein Worte ${text}n _check_ hier.\n\n${SECOND}\n`);
        });
    }

    test('typed on right after a composed letter, the space typed goes past the one put in', async function () {
        await open(this, SOURCE);
        const cdp = await compose(['´']);
        await cdp.send('Input.insertText', { text: 'é' });
        await page.keyboard.type('n ');
        await page.keyboard.type('(');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Worte én (check hier.']);
        assert.strictEqual(await save(), `Ein Worte én (_check_ hier.\n\n${SECOND}\n`);
    });

    test('a composition given up leaves the text as it was', async function () {
        await open(this, SOURCE);
        await compose(['か', '']);
        await delay(100);
        assert.deepStrictEqual([await texts('p:first-child'), await greens()], [['Ein Worte check hier.'], ['check']]);
        assert.strictEqual(await save(), `Ein Worte _check_ hier.\n\n${SECOND}\n`);
    });
});
