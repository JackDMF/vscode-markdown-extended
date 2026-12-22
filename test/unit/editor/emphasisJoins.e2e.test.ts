import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { causeReason } from '../../../src/editor/serialize';
import { strippedNotice } from '../../../src/editor/webview/pastedEmphasis';
import { OWN_COPY } from '../../../src/editor/webview/wikiEmbeds';
import { MarkdownIt } from '../../../src/@types/markdown-it';
import { EXTENSION_ID, EditorPage, MOD, clickText, closeEditorPage, delay, editCommand, openEditorPage, pointAt, settle } from './pageHarness';

/** Past ProseMirror's `newGroupDelay` (500 ms): what follows is a history step of its own. */
const PAUSE = 700;
const LOST = causeReason({ kind: 'lost', noun: 'emphasis' });

/**
 * #234 in the page, with real keys and the browser's clipboard events: lines
 * joined at a green word (`_check_`) get the space the parser needs, and
 * emphasis pasted from outside into a word is written `*` there. Each case on a
 * page of its own.
 */
suite('Editor emphasis: joined lines and text from outside (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let md: MarkdownIt;

    const open = async (context: Mocha.Context, text: string, width = 1200) => {
        context.timeout(30000);
        editor = await openEditorPage({ width, builtinMarkdown: false });
        if (!editor) {
            context.skip();
        }
        page = editor.page;
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        await editor.send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version: 1, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await delay(150);
    };
    const hint = () => page.$eval('.mep-hint', el => ((el as HTMLElement).hidden ? '' : el.textContent ?? ''));
    const texts = (selector: string) => page.$$eval(`.ProseMirror ${selector}`, els => els.map(el => el.textContent));
    /** The caret: the text of its block before and after it. */
    const around = () => page.evaluate(() => {
        const sel = document.getSelection() as Selection;
        const node = sel.focusNode as Node;
        const block = (node instanceof Element ? node : node.parentElement)?.closest('p, h1, h2, td, th') as HTMLElement;
        const before = document.createRange();
        before.setStart(block, 0);
        before.setEnd(node, sel.focusOffset);
        return [before.toString(), (block.textContent ?? '').slice(before.toString().length)];
    });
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
    /** The caret at the end of the block that ends with `word`. */
    const clickEnd = async (word: string) => {
        await clickText(page, word, word.length - 1);
        await page.keyboard.press('End');
        await delay(50);
    };
    /** The selection from before `from`'s character `index` to before `to`, by a click and a Shift+click. */
    const select = async (from: string, index: number, to: string) => {
        await clickText(page, from, index);
        await page.keyboard.down('Shift');
        await clickText(page, to, 0);
        await page.keyboard.up('Shift');
        await delay(50);
    };
    const paste = async (html: string, text = 'x') => {
        await page.evaluate((h, t) => {
            const data = new DataTransfer();
            data.setData('text/html', h);
            data.setData('text/plain', t);
            (document.querySelector('.ProseMirror') as HTMLElement).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        }, html, text);
        await delay(100);
    };

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    const LINES = 'Ein Wort\n\n_check_ hier.\n\nDa __blau__\n\nmehr davon.\n';

    for (const width of [1200, 420]) {
        test(`${width} px: Backspace at the start of _check_ joins the lines with one space, the caret before it; Ctrl+Z parts them, redo joins them`, async function () {
            await open(this, LINES, width);
            await clickText(page, 'check', 0);
            await page.keyboard.press('Backspace');
            await delay(50);
            assert.deepStrictEqual([await around(), await texts('em'), await hint()], [['Ein Wort', ' check hier.'], ['check'], '']);
            await delay(PAUSE);
            await press('z');
            assert.deepStrictEqual((await texts('p')).slice(0, 2), ['Ein Wort', 'check hier.']);
            await press('z', true);
            assert.deepStrictEqual((await texts('p'))[0], 'Ein Wort check hier.');
            assert.strictEqual(await save(), LINES.replace('Wort\n\n_', 'Wort _'));
            assert.ok((await (editor as EditorPage).edits()).every(e => !e.text.includes('Wort_') && !e.text.includes('*')), 'never written against the word');
        });
    }

    test('Delete at the end of the line before: the same; the space typed there goes past it, and the next word stands before _check_', async function () {
        await open(this, LINES);
        await clickEnd('Wort');
        await page.keyboard.press('Delete');
        await delay(50);
        assert.deepStrictEqual(await around(), ['Ein Wort', ' check hier.']);
        await page.keyboard.type(' ');
        assert.deepStrictEqual(await around(), ['Ein Wort ', 'check hier.']);
        await page.keyboard.type('neu');
        assert.deepStrictEqual([(await texts('p'))[0], await texts('em'), await hint()], ['Ein Wort neu check hier.', ['check'], '']);
        assert.strictEqual(await save(), LINES.replace('Wort\n\n_', 'Wort neu _'));
    });

    test('a blue word at the end of the first line, by Delete and by Backspace', async function () {
        await open(this, LINES);
        await clickEnd('blau');
        await page.keyboard.press('Delete');
        await delay(50);
        assert.deepStrictEqual(await around(), ['Da blau', ' mehr davon.']);
        await delay(PAUSE);
        await press('z');
        await clickText(page, 'mehr', 0);
        await page.keyboard.press('Backspace');
        await delay(50);
        assert.deepStrictEqual([await around(), await texts('strong'), await hint()], [['Da blau', ' mehr davon.'], ['blau'], '']);
        assert.strictEqual(await save(), LINES.replace('__\n\nmehr', '__ mehr'));
    });

    test('Enter right after the join parts the lines as they were; the space before the word deleted is refused as ever', async function () {
        await open(this, LINES);
        await clickText(page, 'check', 0);
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Enter');
        assert.deepStrictEqual((await texts('p')).slice(0, 2), ['Ein Wort', 'check hier.']);
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Delete');
        await delay(50);
        assert.deepStrictEqual([(await texts('p'))[0], await hint()], ['Ein Wort check hier.', LOST]);
    });

    test('in a heading, a quote and a list, where the first Backspace makes the item a paragraph of the one before', async function () {
        await open(this, '## Titel\n\n_eins_ da\n\n> Zitat\n>\n> _zwei_ da\n\n- Punkt\n- _drei_ da\n');
        for (const word of ['eins', 'zwei', 'drei']) {
            await clickText(page, word, 0);
            await page.keyboard.press('Backspace');
            await delay(50);
        }
        await page.keyboard.press('Backspace');
        await delay(50);
        assert.deepStrictEqual([await texts('em'), await hint()], [['eins', 'zwei', 'drei'], '']);
        assert.strictEqual(await save(), '## Titel _eins_ da\n\n> Zitat _zwei_ da\n\n- Punkt _drei_ da\n');
    });

    test('a line break (Shift+Enter) before the word deleted with Backspace: the same', async function () {
        await open(this, 'Ein Wort\\\n_check_ hier.\n');
        await clickText(page, 'check', 0);
        await page.keyboard.press('Backspace');
        await delay(50);
        assert.deepStrictEqual([await around(), await texts('em'), await hint()], [['Ein Wort', ' check hier.'], ['check'], '']);
        assert.strictEqual((await save()).replace(/\n(?=.)/, ' '), 'Ein Wort _check_ hier.\n');
    });

    for (const [name, remove] of [['Backspace', () => page.keyboard.press('Backspace')], ['Delete', () => page.keyboard.press('Delete')], ['Ctrl+X', () => press('x')]] as const) {
        test(`a selection from one line up to the green word of another, deleted with ${name}: the same join`, async function () {
            await open(this, 'Ein Wort\n\nMitte\n\nUnd _check_ hier.\n');
            await select('Wort', 2, 'check');
            await remove();
            await delay(50);
            assert.deepStrictEqual([await around(), await texts('em'), await hint()], [['Ein Wo', ' check hier.'], ['check'], '']);
            assert.strictEqual(await save(), 'Ein Wo _check_ hier.\n');
        });
    }

    test('a selection across table rows up to a green word, deleted: the word stays green, a space before it (#233)', async function () {
        await open(this, '| a | b |\n| - | - |\n| eins | zwei |\n| drei | vier _check_ da |\n');
        // Text selected from cell to cell: a click with Shift, as a drag, selects the cells themselves.
        await clickText(page, 'eins', 2);
        await page.evaluate(() => {
            const text = (selector: string) => (document.querySelector(`.ProseMirror ${selector}`) as HTMLElement).firstChild as Text;
            (document.getSelection() as Selection).setBaseAndExtent(text('tr:nth-child(2) td'), 2, text('tr:nth-child(3) td:nth-child(2)'), 5);
        });
        await delay(100);
        await page.keyboard.press('Backspace');
        await delay(50);
        assert.deepStrictEqual([await texts('td'), await texts('em'), await hint()], [['ei check da', ''], ['check'], '']);
        assert.ok((await save()).includes('| ei _check_ da |'));
    });

    test('text dragged over from a paragraph into a table\'s header, deleted: no refusal', async function () {
        await open(this, 'Vor da\n\n| aa | bb |\n| - | - |\n| eins | zwei |\n| drei | vier |\n');
        const from = await pointAt(page, 'Vor', 2);
        const to = await pointAt(page, 'aa', 1);
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(to.x, to.y, { steps: 8 });
        await page.mouse.up();
        await delay(100);
        await page.keyboard.press('Backspace');
        await delay(50);
        assert.strictEqual(await hint(), '');
        const saved = await save();
        assert.ok(saved.startsWith('Vo') && !saved.includes('da') && saved.includes('| drei | vier |'), saved);
    });

    test('Block type → Code block right after a join: the space between the words stays', async function () {
        await open(this, LINES);
        await clickText(page, 'check', 0);
        await page.keyboard.press('Backspace');
        await page.click('.mep-toolbar .mep-menu-face[data-menu="block-type"]');
        await page.waitForSelector('.mep-menu[data-menu="block-type"]:not([hidden])');
        await page.click('.mep-menu[data-menu="block-type"] [data-action="code-block"]');
        await delay(100);
        assert.ok((await save()).includes('Ein Wort check hier.'));
    });

    const SOURCE = 'Ein Wort _check_ hier.\n';

    for (const [html, saved] of [
        ['<p>Viel Text. <strong>A</strong>PI und mehr.</p>', 'Ein Wort _check_ hier. Viel Text. **A**PI und mehr.\n'],
        ['un<em>glaub</em>lich, <em>ganz</em>', 'Ein Wort _check_ hier. un*glaub*lich, _ganz_\n'],
        ['<b>V</b>iel, <i>ganz</i>', 'Ein Wort _check_ hier. **V**iel, *ganz*\n'],
        ['<strong>Name:</strong>Text, <b>Ort:</b>Bern', 'Ein Wort _check_ hier. __Name__:Text, **Ort**:Bern\n'],
        ['<ul><li>un<em>glaub</em>lich</li><li><strong>zwei</strong></li></ul>', null],
    ] as const) {
        test(`pasted from outside: ${html}`, async function () {
            await open(this, SOURCE);
            await clickEnd('hier.');
            await page.keyboard.type(' ');
            await delay(PAUSE);
            await paste(html);
            assert.strictEqual(await hint(), '');
            const text = await save();
            if (saved !== null) {
                assert.strictEqual(text, saved);
            } else {
                assert.ok(text.includes('un*glaub*lich') && /__zwei__|\*\*zwei\*\*/.test(text) && text.includes(' _check_'), text);
            }
            await delay(PAUSE);
            await press('z');
            assert.deepStrictEqual(await texts('p'), ['Ein Wort check hier. '], 'one step');
        });
    }

    test('a part of a word whose formatting cannot be saved there goes in without it, and a hint names it', async function () {
        await open(this, SOURCE);
        await clickEnd('hier.');
        await page.keyboard.type(' ');
        await paste('un<mark><em>glaub</em></mark>lich, <code><em>Code</em></code>s');
        assert.strictEqual(await hint(), strippedNotice(['glaub', 'Code']));
        assert.deepStrictEqual([await texts('i'), await texts('mark'), await texts('code')], [['glaub'], [], ['Code']]);
        await page.keyboard.type('X');
        await delay(50);
        assert.strictEqual(await hint(), '', 'gone at the next change');
        assert.strictEqual(await save(), 'Ein Wort _check_ hier. un*glaub*lich, `Code`sX\n');
    });

    for (const [html, saved, inLinks] of [
        ['un<a href="https://example.com"><em>glaub</em></a>lich', 'un[_glaub_](https://example.com)lich', { em: ['glaub'] }],
        ['un<a href="https://example.com"><b>glaub</b></a>lich', 'un[**glaub**](https://example.com)lich', { b: ['glaub'] }],
        // Short enough that the line is not wrapped at 90 when typed in again.
        ['<a href="https://e.org"><i>Link</i></a>s und <a href="https://e.org"><s>Link</s></a>s', '[*Link*](https://e.org)s und [~~Link~~](https://e.org)s', { i: ['Link'], s: ['Link'] }],
    ] as const) {
        test(`a linked, emphasised part of a word pasted from outside keeps both, the emphasis inside the link (#237): ${html}`, async function () {
            await open(this, SOURCE);
            await clickEnd('hier.');
            await page.keyboard.type(' ');
            await paste(html);
            assert.strictEqual(await hint(), '');
            const text = await save();
            assert.strictEqual(text, `Ein Wort _check_ hier. ${saved}\n`);
            // Opened again from what was saved: the emphasis inside the link; changed, the paragraph is written the same.
            await (editor as EditorPage).close();
            await open(this, text);
            for (const [tag, want] of Object.entries(inLinks)) {
                // The page nests the marks in schema order: the emphasis' element holds the link's.
                assert.deepStrictEqual(await texts(`${tag} a`), want, `${tag} on the link's text`);
            }
            await clickText(page, 'Ein', 0);
            await page.keyboard.type('X');
            assert.strictEqual(await hint(), '');
            assert.strictEqual(await save(), `X${text}`);
        });
    }

    test('typed on after a paste from outside, and a paste right after a letter', async function () {
        await open(this, SOURCE);
        await clickText(page, 'Wort', 2);
        await paste('<em>x</em>');
        await page.keyboard.type('y');
        assert.deepStrictEqual([await texts('i'), await texts('em'), await hint()], [['xy'], ['check'], '']);
        assert.strictEqual(await save(), 'Ein Wo*xy*rt _check_ hier.\n');
    });

    test('a table pasted from outside into a table: the part of a word in its cell', async function () {
        await open(this, '| a | b |\n| - | - |\n| eins | zwei |\n');
        await clickText(page, 'eins', 1);
        await paste('<table><tr><td>un<em>glaub</em>lich</td><td><em>da</em></td></tr></table>');
        assert.strictEqual(await hint(), '');
        const saved = await save();
        assert.ok(saved.includes('un*glaub*lich') && saved.includes('_da_'), saved);
    });

    test('dropped from outside into a word', async function () {
        await open(this, SOURCE);
        const p = await pointAt(page, 'hier', 2);
        await page.evaluate(({ x, y }) => {
            const data = new DataTransfer();
            data.setData('text/html', '<strong>A</strong>PI');
            data.setData('text/plain', 'API');
            (document.elementFromPoint(x, y) as HTMLElement).dispatchEvent(new DragEvent('drop', { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true }));
        }, p);
        await delay(100);
        assert.strictEqual(await hint(), '');
        assert.strictEqual(await save(), 'Ein Wort _check_ hi**A**PIer.\n');
    });

    test('copied in the editor, the green word keeps its _: pasted against a letter it is refused, beside a space it goes in', async function () {
        await open(this, SOURCE);
        await select('check', 0, 'hier');
        await page.keyboard.down('Shift');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.up('Shift');
        await press('c');
        await clickText(page, 'Wort', 2);
        await press('v');
        assert.deepStrictEqual([await texts('p'), await hint()], [['Ein Wort check hier.'], LOST]);
        // Nor after a paste from outside, whose delimiters were nobody's.
        await clickText(page, 'hier', 2);
        await paste('<em>x</em>');
        await clickText(page, 'Wort', 2);
        await press('v');
        assert.strictEqual(await hint(), LOST);
        await clickText(page, 'Wort', 0);
        await press('v');
        // Right before "Wort": a letter after it.
        assert.strictEqual(await hint(), LOST);
        assert.strictEqual(await save(), 'Ein Wort _check_ hi*x*er.\n');
    });

    test('HTML holding a copy from a Visual Editor anywhere, and the green word dragged in the page: refused too', async function () {
        await open(this, SOURCE);
        await clickText(page, 'hier', 2);
        await paste(`<div>da <p ${OWN_COPY}="" data-pm-slice="1 1 []"><em>neu</em></p></div>`);
        await paste(`<p ${OWN_COPY}="" data-pm-slice="1 1 []">un<em>glaub</em>lich</p>`);
        assert.deepStrictEqual([await texts('p'), await hint()], [['Ein Wort check hier.'], LOST]);
        await select('check', 0, 'hier');
        const from = await pointAt(page, 'check', 2);
        const to = await pointAt(page, 'Wort', 2);
        await page.evaluate((a, b) => {
            const data = new DataTransfer();
            const root = document.querySelector('.ProseMirror') as HTMLElement;
            root.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, clientX: a.x, clientY: a.y, bubbles: true, cancelable: true }));
            (document.elementFromPoint(b.x, b.y) as HTMLElement).dispatchEvent(new DragEvent('drop', { dataTransfer: data, clientX: b.x, clientY: b.y, bubbles: true, cancelable: true }));
        }, from, to);
        await delay(100);
        assert.deepStrictEqual([await texts('p'), await texts('i')], [['Ein Wort check hier.'], []]);
    });

    test('a letter pasted against the document\'s green word is refused, from outside too', async function () {
        await open(this, SOURCE);
        await clickText(page, 'check', 0);
        await paste('<p>neu</p>');
        assert.deepStrictEqual([await texts('p'), await hint()], [['Ein Wort check hier.'], LOST]);
    });
});
