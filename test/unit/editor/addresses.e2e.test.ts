import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { MarkdownIt } from '../../../src/@types/markdown-it';
import { EXTENSION_ID, EditorPage, MOD, clickText, closeEditorPage, delay, editCommand, openEditorPage, settle } from './pageHarness';

/** ProseMirror's history starts a new step after a pause this long (`newGroupDelay`, 500 ms). */
const PAUSE = 700;

/**
 * #231 in the page: a web address typed with real keys kept only the
 * characters whose keystroke was not refused. Each case on a page of its own.
 */
suite('Editor addresses: typed and pasted in the page (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let md: MarkdownIt;

    const show = async (text: string, version: number) => {
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 400, includes: false, inline: DEFAULT_INLINE_ENGINE });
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
    /** Each link's text and where it leads. */
    const links = () => page.$$eval('.ProseMirror a[href]', els => els.map(el => `${el.textContent ?? ''} -> ${el.getAttribute('href') ?? ''}`));
    const press = async (key: puppeteer.KeyInput) => {
        await page.keyboard.down(MOD);
        await page.keyboard.press(key, editCommand(key));
        await page.keyboard.up(MOD);
        await delay(100);
    };
    /** The caret right after the first `needle`. */
    const caretAfter = async (needle: string) => {
        await clickText(page, needle, needle.length - 1);
        await page.keyboard.press('ArrowRight');
    };
    const save = async () => {
        await settle();
        await press('s');
        await settle();
        const edits = await (editor as EditorPage).edits();
        assert.strictEqual(edits[edits.length - 1].save, true);
        return edits[edits.length - 1].text;
    };
    const paste = async (data: Record<string, string>) => {
        await page.evaluate(entries => {
            const clipboard = new DataTransfer();
            for (const [type, value] of Object.entries(entries)) {
                clipboard.setData(type, value);
            }
            (document.querySelector('.ProseMirror') as HTMLElement).dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
        }, data);
        await delay(100);
    };

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    for (const width of [1200, 420]) {
        test(`${width} px: typed in plain text and at a mark's end, saved as typed, and shown and kept after a reload`, async function () {
            await open(this, 'Eins. Und ==gelb== dann ~~rot~~ dann _blau_ dann **fett** aus.\n', width);
            for (const [after, address] of [['Eins', ' https://x.de/a_c%20d'], ['gelb', ' https://x.de/%C3%A4'], ['rot', ' https://x.de/~user/a*b'], ['blau', ' https://de.example.org/wiki/Foo_(Bar)'], ['fett', ' www.x.de/a_(b)']]) {
                await caretAfter(after);
                await page.keyboard.type(address);
                assert.strictEqual(await hint(), '', address);
            }
            assert.deepStrictEqual([await texts('mark'), await texts('s'), await texts('em'), await texts('b')],
                [['gelb https://x.de/%C3%A4'], ['rot https://x.de/~user/a*b'], ['blau https://de.example.org/wiki/Foo_(Bar)'], ['fett www.x.de/a_(b)']]);
            const saved = await save();
            assert.strictEqual(saved, 'Eins https://x.de/a_c%20d. Und ==gelb <https://x.de/%C3%A4>== dann ~~rot <https://x.de/~user/a*b>~~ dann _blau <https://de.example.org/wiki/Foo_(Bar)>_ dann **fett www.x.de/a_(b)** aus.\n');

            // Read back, each is a link; an edit beside them leaves every byte of them.
            await show(saved, 2);
            assert.deepStrictEqual(await links(), ['https://x.de/a_c d -> https://x.de/a_c%20d', 'https://x.de/ä -> https://x.de/%C3%A4', 'https://x.de/~user/a*b -> https://x.de/~user/a*b',
                'https://de.example.org/wiki/Foo_(Bar) -> https://de.example.org/wiki/Foo_(Bar)']);
            await caretAfter('aus');
            await page.keyboard.type('!');
            assert.strictEqual(await save(), saved.replace('aus.', 'aus!.'));
        });
    }

    test('typed on at the end of an address the file holds: the link grows with it, one undo takes both back', async function () {
        await open(this, 'Ein <https://x.de/a> hier und https://x.de/b dort.\n');
        await caretAfter('x.de/a');
        await page.keyboard.type('.h');
        assert.deepStrictEqual(await links(), ['https://x.de/a.h -> https://x.de/a.h', 'https://x.de/b -> https://x.de/b']);
        await page.keyboard.type('tml');
        await caretAfter('x.de/b');
        await delay(PAUSE);
        await page.keyboard.type('_c');
        assert.deepStrictEqual(await links(), ['https://x.de/a.html -> https://x.de/a.html', 'https://x.de/b_c -> https://x.de/b_c']);
        assert.strictEqual(await hint(), '');
        await delay(PAUSE);
        await press('z');
        assert.deepStrictEqual((await links())[1], 'https://x.de/b -> https://x.de/b');
        await page.keyboard.type('. Ja');
        assert.deepStrictEqual((await links())[1], 'https://x.de/b -> https://x.de/b');
        assert.strictEqual(await save(), 'Ein <https://x.de/a.html> hier und https://x.de/b. Ja dort.\n');
    });

    test('text beside an address stays outside its link: typed on, joined with Backspace, its space deleted', async function () {
        await open(this, 'The <https://example.com>-Page is.\n\nSee <https://example.com/a>\n\nWord here and https://example.com/b too.\n');
        await caretAfter('Page');
        await page.keyboard.type('s');
        await clickText(page, 'Word', 0);
        await page.keyboard.press('Backspace');
        await clickText(page, 'too', 0);
        await page.keyboard.press('Backspace');
        assert.strictEqual(await hint(), '');
        assert.deepStrictEqual(await links(), ['https://example.com -> https://example.com', 'https://example.com/a -> https://example.com/a', 'https://example.com/b -> https://example.com/b']);
        // Typed there itself, it is the address'.
        await caretAfter('com/a');
        await page.keyboard.type('.h');
        assert.deepStrictEqual((await links())[1], 'https://example.com/a.h -> https://example.com/a.h');
        assert.strictEqual(await save(), 'The <https://example.com>-Pages is.\n\nSee <https://example.com/a.h>Word here and <https://example.com/b>too.\n');
    });

    for (const [name, source, saved] of [
        ['a right sidebar', 'See @x <https://example.com/a>@ now.\n', 'See @x <https://example.com/a.hb>9@ now.\n'],
        ['a sidenote', 'See ++ref|x <https://example.com/a>++ now.\n', 'See ++ref|x <https://example.com/a.hb>9++ now.\n'],
        ['a highlight', 'See ==x <https://example.com/a>== now.\n', 'See ==x <https://example.com/a.hb>9== now.\n'],
        ['a list item', '- See <https://example.com/a>\n', '- See <https://example.com/a.hb>9\n'],
    ] as const) {
        test(`at the end of an address in ${name}: typed keys are the address', a paste is not`, async function () {
            await open(this, source);
            await caretAfter('com/a');
            await page.keyboard.type('.hx');
            await page.keyboard.press('Backspace');
            await page.keyboard.type('b');
            assert.deepStrictEqual(await links(), ['https://example.com/a.hb -> https://example.com/a.hb']);
            await paste({ 'text/plain': '9' });
            assert.deepStrictEqual(await links(), ['https://example.com/a.hb -> https://example.com/a.hb']);
            assert.strictEqual(await hint(), '');
            assert.strictEqual(await save(), saved);
        });
    }

    test('typed over the end of an address: what is left of it and what is typed is the address', async function () {
        await open(this, 'See https://example.com/abc now.\n');
        await caretAfter('com/abc');
        await page.keyboard.down('Shift');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.up('Shift');
        await page.keyboard.type('xy');
        assert.deepStrictEqual(await links(), ['https://example.com/axy -> https://example.com/axy']);
        assert.strictEqual(await save(), 'See https://example.com/axy now.\n');
    });

    test('Remove sidebar, keep text, beside an address: the text is none of it', async function () {
        await open(this, 'See <https://example.com>@345@ now.\n');
        await clickText(page, '345', 1);
        const verb = await page.waitForSelector('.mep-object-toolbar[data-trigger="selection"]:not([hidden]) [data-verb="remove-note"]', { visible: true, timeout: 5000 });
        const box = await verb?.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await delay(100);
        assert.deepStrictEqual([await texts('p:first-child'), await links()], [['See https://example.com345 now.'], ['https://example.com -> https://example.com']]);
        assert.strictEqual(await save(), 'See <https://example.com>345 now.\n');
    });

    test('a letter composed at an address\' end (´ then é) is taken and followed', async function () {
        await open(this, 'Ein https://x.de/caf hier.\n');
        // The first edit of a paragraph draws it anew, which ends any composition in it, beside an address or not.
        await caretAfter('hier');
        await page.keyboard.type('!');
        await caretAfter('caf');
        await delay(PAUSE);
        const cdp = await page.createCDPSession();
        for (const step of ['´', 'é']) {
            await cdp.send('Input.imeSetComposition', { text: step, selectionStart: step.length, selectionEnd: step.length });
            await delay(60);
        }
        await cdp.send('Input.insertText', { text: 'é' });
        await delay(150);
        assert.deepStrictEqual(await links(), ['https://x.de/café -> https://x.de/caf%C3%A9'], 'once it is over, with nothing typed after it');
        await page.keyboard.type('s');
        assert.deepStrictEqual(await links(), ['https://x.de/cafés -> https://x.de/caf%C3%A9s']);
        assert.strictEqual(await save(), 'Ein https://x.de/cafés hier!.\n');
        // The letter typed after it is a step of its own, as after any composition; the composed one goes with its link.
        await press('z');
        assert.deepStrictEqual(await links(), ['https://x.de/café -> https://x.de/caf%C3%A9']);
        await press('z');
        assert.deepStrictEqual(await links(), ['https://x.de/caf -> https://x.de/caf']);
    });

    test('written while a letter is composed at an address\' end, the address leads to it already', async function () {
        await open(this, 'Ein https://x.de/caf hier.\n');
        await caretAfter('hier');
        await page.keyboard.type('!');
        await caretAfter('caf');
        await delay(PAUSE);
        const cdp = await page.createCDPSession();
        await cdp.send('Input.imeSetComposition', { text: 'é', selectionStart: 1, selectionEnd: 1 });
        await settle();
        // What is written meanwhile — the composition still runs, the page's link not yet followed.
        const edits = await (editor as EditorPage).edits();
        assert.strictEqual(edits[edits.length - 1].text, 'Ein https://x.de/café hier!.\n');
        await page.keyboard.down(MOD);
        await page.keyboard.press('s', editCommand('s'));
        await page.keyboard.up(MOD);
        await settle();
        const saved = await (editor as EditorPage).edits();
        assert.strictEqual(saved[saved.length - 1].text, 'Ein https://x.de/café hier!.\n');
        await cdp.send('Input.insertText', { text: 'é' });
        await delay(150);
        assert.deepStrictEqual(await links(), ['https://x.de/café -> https://x.de/caf%C3%A9']);
        assert.strictEqual(await save(), 'Ein https://x.de/café hier!.\n');
    });

    test('pasted as text at a highlight\'s end and before one, whole', async function () {
        await open(this, 'Ein ==gelb== und ~~rot~~ hier.\n');
        await caretAfter('gelb');
        await paste({ 'text/plain': ' https://x.de/a%20b_(c)' });
        assert.strictEqual(await hint(), '');
        await clickText(page, 'rot', 0);
        await paste({ 'text/plain': 'https://x.de/a_' });
        assert.strictEqual(await hint(), '');
        assert.strictEqual(await save(), 'Ein ==gelb <https://x.de/a%20b_(c)>== und <https://x.de/a_>~~rot~~ hier.\n');
    });

    test('emphasis inside a word and addresses pasted from outside together: each as #234 and #231 write it', async function () {
        await open(this, 'Ende.\n');
        await caretAfter('Ende');
        await page.keyboard.type(' ');
        await paste({ 'text/html': '<p>Die <strong>A</strong>PI unter <a href="https://x.de/a_b">https://x.de/a_b</a>x, <a href="https://x.de/a%20b">https://x.de/a b</a> und <em>un</em>glaub</p>' });
        assert.strictEqual(await hint(), '');
        assert.deepStrictEqual(await links(), ['https://x.de/a_b -> https://x.de/a_b', 'https://x.de/a b -> https://x.de/a%20b']);
        assert.strictEqual(await save(), 'Ende Die **A**PI unter <https://x.de/a_b>x, https://x.de/a%20b und *un*glaub.\n');
    });

    test('an address copied in the editor, or with its link from elsewhere, is pasted as the address, not [text](address)', async function () {
        await open(this, 'https://x.de/a%20b\n\nEnde.\n');
        await page.evaluate(() => {
            document.addEventListener('copy', e => {
                (window as unknown as { copied: unknown }).copied = { 'text/html': e.clipboardData?.getData('text/html'), 'text/plain': e.clipboardData?.getData('text/plain') };
            }, { once: true });
        });
        await clickText(page, 'https', 0);
        await page.keyboard.down('Shift');
        await page.keyboard.press('End');
        await page.keyboard.up('Shift');
        await delay(150);
        await press('c');
        const copied = await page.evaluate(() => (window as unknown as { copied: Record<string, string> }).copied);
        await caretAfter('Ende');
        await page.keyboard.type(' ');
        await paste(copied);
        await page.keyboard.type(' ');
        await paste({ 'text/html': '<a href="https://x.de/c_d">https://x.de/c_d</a>' });
        await page.keyboard.type(' ');
        await paste({ 'text/html': '<a href="https://x.de/e">Seite</a>' });
        assert.strictEqual(await save(), 'https://x.de/a%20b\n\nEnde https://x.de/a%20b https://x.de/c_d [Seite](https://x.de/e).\n');
    });
});
