import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { causeReason } from '../../../src/editor/serialize';
import { MarkdownIt } from '../../../src/@types/markdown-it';
import { EXTENSION_ID, EditorPage, MOD, clickText, closeEditorPage, delay, editCommand, openEditorPage, pointAt, settle } from './pageHarness';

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
        await page.keyboard.type('neu mehr');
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

    // [what is typed before the page's timers fire, and after, the paragraph then, and saved].
    for (const [first, then, shown, saved] of [
        [['n'], ['Space', '('], 'Ein Worte én (check hier.', 'Ein Worte én (_check_ hier.'],
        [['n', 'Space', '('], [], 'Ein Worte én (check hier.', 'Ein Worte én (_check_ hier.'],
        [['n'], ['Backspace', 'Backspace'], 'Ein Worte check hier.', 'Ein Worte _check_ hier.'],
        [['n', 'Backspace'], ['Space', 'a'], 'Ein Worte é a check hier.', 'Ein Worte é a _check_ hier.'],
        [['ArrowLeft', 'a'], ['ArrowRight', 'n'], 'Ein Worte aén check hier.', 'Ein Worte aén _check_ hier.'],
        [['Enter'], ['a'], 'Ein Worte é', 'Ein Worte é'],
    ] as const) {
        test(`typed right after a composed letter, before the page puts its space in: ${first.join(' ')}, then ${then.join(' ') || 'nothing'}`, async function () {
            await open(this, SOURCE);
            const cdp = await compose(['´']);
            // That space goes in from a timer. None set without a delay fires until told, so the order is the one of keys that come first.
            await page.evaluate(() => {
                const w = window as unknown as { setTimeout: unknown; release: () => number };
                const real = window.setTimeout.bind(window);
                const held: (() => void)[] = [];
                w.setTimeout = (run: () => void, ms?: number) => (ms === undefined ? -held.push(run) : real(run, ms));
                w.release = () => {
                    w.setTimeout = real;
                    held.forEach(run => run());
                    return held.length;
                };
            });
            await cdp.send('Input.insertText', { text: 'é' });
            for (const key of first) {
                await page.keyboard.press(key);
            }
            assert.ok(await page.evaluate(() => (window as unknown as { release: () => number }).release()) > 0, 'a timer was held');
            for (const key of then) {
                await page.keyboard.press(key);
            }
            assert.deepStrictEqual([(await texts('p'))[0], await greens(), await hint()], [shown, [first[0] === 'Enter' ? 'acheck' : 'check'], '']);
            assert.strictEqual((await save()).split('\n')[0], saved);
            // All of it undone: no space is left behind.
            await delay(PAUSE);
            for (let i = 0; i < 4; i++) {
                await press('z');
            }
            assert.ok(/^Ein Worte? check hier\.$/.test((await texts('p'))[0] ?? ''), `undone: ${(await texts('p'))[0]}`);
        });
    }

    test('typed over the word before the green one, its space included: every letter is taken, one undo back', async function () {
        await open(this, SOURCE);
        const select = async () => {
            await clickText(page, 'Wort', 0);
            await page.keyboard.down('Shift');
            for (let i = 0; i < 5; i++) {
                await page.keyboard.press('ArrowRight');
            }
            await page.keyboard.up('Shift');
        };
        await select();
        // The first letter is one of the selected text's: the browser's change is smaller than what was typed over.
        await page.keyboard.type('Wald');
        assert.deepStrictEqual([await texts('p:first-child'), await greens(), await hint()], [['Ein Wald check hier.'], ['check'], '']);
        await delay(PAUSE);
        await press('z');
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Wort check hier.']);
        await select();
        const cdp = await page.createCDPSession();
        for (const step of ['´', 'é']) {
            await cdp.send('Input.imeSetComposition', { text: step, selectionStart: 1, selectionEnd: 1 });
            await delay(60);
        }
        await cdp.send('Input.insertText', { text: 'é' });
        await delay(100);
        assert.deepStrictEqual([await greens(), await hint()], [['check'], '']);
        assert.ok(/é _check_ hier/.test(await save()));
    });

    test('Enter after "neu": the next line starts with the green word, no space before it', async function () {
        await open(this, SOURCE);
        await clickText(page, 'check', 0);
        await page.keyboard.type('neu');
        await page.keyboard.press('Enter');
        assert.deepStrictEqual((await texts('p')).slice(0, 2), ['Ein Wort neu', 'check hier.']);
        assert.strictEqual(await save(), `Ein Wort neu\n\n_check_ hier.\n\n${SECOND}\n`);
    });

    test('"1. " typed at a line\'s start before a blue word, the formatting turned off: a list whose item starts with the word', async function () {
        await open(this, '__check__ hier.\n');
        await clickText(page, 'check', 0);
        await press('b');
        await page.keyboard.type('1. ');
        assert.deepStrictEqual(await texts('li p'), ['check hier.']);
        assert.strictEqual(await save(), '1. __check__ hier.\n');
    });

    test('an address typed at the end of a green word is taken whole', async function () {
        await open(this, SOURCE);
        await clickText(page, 'check', 4);
        await page.keyboard.press('ArrowRight');
        await page.keyboard.type(' https://x.de/a');
        await settle();
        assert.strictEqual((await (editor as EditorPage).edits()).pop()?.text, `Ein Wort _check <https://x.de/a>_ hier.\n\n${SECOND}\n`);
        await page.keyboard.type(' b');
        assert.strictEqual(await hint(), '');
        assert.strictEqual(await save(), `Ein Wort _check https://x.de/a b_ hier.\n\n${SECOND}\n`);
    });

    for (const [where, leave, saved] of [
        ['a click in another paragraph', () => clickText(page, 'Absatz', 3), `Ein Worte 한 _check_ hier.\n\n${SECOND.replace('Absatz', 'AbsXYatz')}\n`],
        ['a click in the same paragraph', () => clickText(page, 'hier', 2), `Ein Worte 한 _check_ hiXYer.\n\n${SECOND}\n`],
        ['a slow click in another paragraph', async () => {
            const p = await pointAt(page, 'Absatz', 3);
            await page.mouse.move(p.x, p.y);
            await page.mouse.down();
            await delay(150);
            await page.mouse.up();
            await delay(80);
        }, `Ein Worte 한 _check_ hier.\n\n${SECOND.replace('Absatz', 'AbsXYatz')}\n`],
    ] as const) {
        test(`a composition left by ${where}: what is typed goes where the caret was put`, async function () {
            await open(this, SOURCE);
            await compose(['한']);
            await leave();
            await page.keyboard.type('XY');
            assert.strictEqual((await save()).replace('Zweiter Abs', 'Zweiter  Abs'), saved);
            assert.deepStrictEqual([(await greens())[0], await hint()], ['check', '']);
        });
    }

    test('a composition left with ↓, no end of it told: what is typed below and saved keeps the word green', async function () {
        await open(this, SOURCE);
        await compose(['한']);
        await page.keyboard.press('ArrowDown');
        await page.keyboard.type('XY');
        await settle();
        const sent = (await (editor as EditorPage).edits()).pop()?.text ?? '';
        assert.ok(sent.includes('한') && sent.includes(' _check_ hier.'), sent);
        const saved = await save();
        assert.ok(saved.includes('한') && saved.includes('XY') && saved.includes(' _check_ hier.'), saved);
    });

    test('a composition that ends while the changes are shown: the space is written, and put in once they are hidden', async function () {
        await open(this, SOURCE);
        const cdp = await compose(['한']);
        const base = parsedDocumentToJSON(parseDocument(md, SOURCE, {}));
        await (editor as EditorPage).send({ type: 'review', base, label: 'a.md (HEAD)' });
        await delay(200);
        await cdp.send('Input.insertText', { text: '한' });
        await delay(200);
        await (editor as EditorPage).send({ type: 'reviewEnd' });
        await delay(200);
        assert.deepStrictEqual(await texts('p:first-child'), ['Ein Worte 한 check hier.']);
        // Another composition below: the first text's space is not forgotten for it.
        await clickText(page, 'Absatz', 3);
        await page.keyboard.type('X');
        await cdp.send('Input.imeSetComposition', { text: '글', selectionStart: 1, selectionEnd: 1 });
        await delay(60);
        await cdp.send('Input.insertText', { text: '글' });
        const saved = await save();
        assert.ok(saved.startsWith('Ein Worte 한 _check_ hier.\n') && saved.includes('AbsX글atz'), saved);
        assert.ok((await (editor as EditorPage).edits()).every(e => !e.text.includes('한_')), 'never written against the word');
    });

    test('a block another extension inserts while a composition runs: the page it is sent with is the text it is sent with', async function () {
        await open(this, SOURCE);
        await compose(['한']);
        await (editor as EditorPage).send({ type: 'insertBlock', requestId: 1, src: '> Quoted.', focus: false });
        await delay(200);
        const edit = (await (editor as EditorPage).edits()).find(e => e.insert !== undefined);
        assert.ok(edit?.insert !== undefined);
        assert.ok(edit.text.startsWith('Ein Worte 한 _check_ hier.\n'), edit.text);
        const first = (edit.insert.page as { content: { content: { text?: string }[] }[] }).content[0];
        assert.strictEqual(first.content.map(n => n.text ?? '').join(''), 'Ein Worte 한 check hier.');
    });

    test('a composition given up leaves the text as it was', async function () {
        await open(this, SOURCE);
        await compose(['か', '']);
        await delay(100);
        assert.deepStrictEqual([await texts('p:first-child'), await greens()], [['Ein Worte check hier.'], ['check']]);
        assert.strictEqual(await save(), `Ein Worte _check_ hier.\n\n${SECOND}\n`);
    });
});
