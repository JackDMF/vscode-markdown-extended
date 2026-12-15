import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { WebviewMessage } from '../../../src/editor/protocol';
import { SIDEBAR_GLUED_BEFORE } from '../../../src/editor/serialize';
import { INLINE_DELAY_MS } from '../../../src/editor/webview/objectToolbar';
import { OWN_COPY } from '../../../src/editor/webview/wikiEmbeds';
import { closeEditorPage, delay, EditMessage, EditorPage, EXTENSION_ID, leaveObjects, openEditorPage, pointAt as textPoint, settle, MOD, UNDO, editCommand } from './pageHarness';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';

/** The selection's object toolbar, shown. */
const BAR = '.mep-object-toolbar[data-trigger="selection"]:not([hidden])';
/** The pointer's, shown. */
const HOVER_BAR = '.mep-object-toolbar[data-trigger="hover"]:not([hidden])';

/**
 * The object toolbar in the real page, with the real mouse and keyboard and
 * this extension's note stylesheet loaded: every object carries its verbs the
 * same way — a note, a link, a source block — and each verb posts the text it
 * says it makes.
 */
suite('Editor object toolbar (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;

    const lastEdit = async (): Promise<EditMessage | undefined> => (await (editor as EditorPage).edits()).pop();

    const showDocument = async (text: string, marker: string) => {
        const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        // The keyboard out of the page first: the next test's document is no other writer's change to tell of (3A).
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await page.waitForFunction(m => document.querySelector('.ProseMirror')?.textContent?.includes(m), {}, marker);
        // Out of any object the last test left the caret or the pointer in, and back at the top it may have scrolled from.
        await page.mouse.move(2, 2);
        await leaveObjects(page);
        await page.evaluate(() => {
            (document.activeElement as HTMLElement | null)?.blur();
            window.scrollTo(0, 0);
        });
        await delay(400);
    };

    /** The point just inside the left edge of character `index` of `needle`. */
    const pointAt = (needle: string, index = 0) => textPoint(page, needle, index);

    /** A real click right before character `index` of `needle`; returns when it was pressed. */
    const clickBefore = async (needle: string, index = 0): Promise<number> => {
        const p = await pointAt(needle, index);
        const at = Date.now();
        await page.mouse.click(p.x, p.y);
        return at;
    };

    const clickVerb = async (verb: string, bar = BAR) => {
        const button = await page.waitForSelector(`${bar} [data-verb="${verb}"]`, { visible: true, timeout: 2000 });
        const box = await button?.boundingBox();
        assert.ok(box, `no box for ${verb}`);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await delay(80);
    };

    const barState = (selector = BAR) => page.$eval(selector, bar => ({
        object: (bar as HTMLElement).dataset.object,
        label: bar.querySelector('.mep-object-label')?.textContent,
        verbs: Array.from(bar.querySelectorAll('button[data-verb]')).map(v => (v as HTMLElement).dataset.verb),
    }));

    const hint = () => page.$eval('.mep-hint', el => ({ text: el.textContent, tone: (el as HTMLElement).dataset.tone, shown: !(el as HTMLElement).hidden }));

    const pressAlt = async (key: puppeteer.KeyInput) => {
        await page.keyboard.down('Alt');
        await page.keyboard.press(key);
        await page.keyboard.up('Alt');
        await delay(80);
    };

    const active = () => page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        return { verb: el?.dataset.verb ?? null, editor: el?.classList.contains('ProseMirror') ?? false, field: el?.classList.contains('mep-inline-field') ?? false };
    });

    suiteSetup(async function () {
        this.timeout(60000);
        editor = await openEditorPage({ width: 1000, styles: ['markdown-extended.css'] });
        if (!editor) {
            this.skip();
        }
        page = editor.page;
    });

    suiteTeardown(async function () {
        await closeEditorPage(this, editor);
    });

    test(`the caret in a sidenote shows no toolbar before ${INLINE_DELAY_MS} ms, then one naming it, above its line where text lies below, not over the caret's`, async function () {
        this.timeout(15000);
        await showDocument('Intro.\n\nAlpha ++beta ref|the body++ gamma.\n\nSecond paragraph.\n', 'Alpha');
        const pressed = await clickBefore('body', 1);
        await delay(150);
        assert.strictEqual(await page.$(BAR), null, 'nothing yet');
        await page.waitForSelector(BAR, { timeout: 2000 });
        assert.ok(Date.now() - pressed >= INLINE_DELAY_MS, 'not before the delay');
        assert.deepStrictEqual(await barState(), { object: 'note', label: 'Sidenote', verbs: ['convert-note', 'note-attributes', 'edit-source', 'delete-note'] });
        const geometry = await page.evaluate(sel => {
            const bar = (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
            const range = (document.getSelection() as Selection).getRangeAt(0);
            const caret = range.getClientRects()[0] ?? range.getBoundingClientRect();
            const ref = (document.querySelector('.ProseMirror .sn-ref') as HTMLElement).getClientRects()[0];
            return { barTop: bar.top, barBottom: bar.bottom, caretTop: caret.top, caretBottom: caret.bottom, refTop: ref.top };
        }, BAR);
        // Text under the line ("Second paragraph"), none above where the bar stands ("Intro." ends before it): the tie goes above (`placement.ts`).
        assert.ok(geometry.barBottom <= geometry.refTop, `above the note's first line: ${JSON.stringify(geometry)}`);
        assert.ok(geometry.barBottom <= geometry.caretTop || geometry.barTop >= geometry.caretBottom, `not over the caret's line: ${JSON.stringify(geometry)}`);

        // The caret leaving the note hides it at once.
        await clickBefore('Second', 2);
        await delay(100);
        assert.strictEqual(await page.$(BAR), null);
    });

    test('on a line just under the row, the bar goes below it at the note\'s start, never under the row or over the caret', async function () {
        this.timeout(15000);
        await showDocument('Alpha ++beta ref|the body++ gamma.\n\nSecond paragraph.\n', 'Alpha');
        // The line scrolled up to just under the row: no room above it for a bar.
        await page.evaluate(() => {
            const line = (document.querySelector('.ProseMirror > p') as HTMLElement).getBoundingClientRect();
            const row = (document.querySelector('.mep-toolbar') as HTMLElement).getBoundingClientRect();
            window.scrollBy(0, line.top - row.bottom - 6);
        });
        await delay(100);
        await clickBefore('ref', 1);
        await page.waitForSelector(BAR, { timeout: 2000 });
        const geometry = await page.evaluate(sel => {
            const bar = (document.querySelector(sel) as HTMLElement).getBoundingClientRect();
            const row = (document.querySelector('.mep-toolbar') as HTMLElement).getBoundingClientRect();
            const range = (document.getSelection() as Selection).getRangeAt(0);
            const caret = range.getClientRects()[0] ?? range.getBoundingClientRect();
            // Every line box of the document's text the bar overlaps.
            const covered: string[] = [];
            const walker = document.createTreeWalker(document.querySelector('.ProseMirror') as HTMLElement, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const r = document.createRange();
                r.selectNodeContents(node);
                if ((node.textContent ?? '').trim() !== '' && Array.from(r.getClientRects()).some(b => b.left < bar.right && b.right > bar.left && b.top < bar.bottom && b.bottom > bar.top)) {
                    covered.push(node.textContent ?? '');
                }
            }
            return { barTop: bar.top, barLeft: bar.left, rowBottom: row.bottom, caretBottom: caret.bottom, caretRight: caret.right, covered };
        }, BAR);
        assert.ok(geometry.barTop >= geometry.rowBottom, `not under the row: ${JSON.stringify(geometry)}`);
        // Above is under the row: below, over the next line's text if need be — never on the caret's line.
        assert.ok(geometry.barTop >= geometry.caretBottom, `below the line: ${JSON.stringify(geometry)}`);
    });

    test('Delete note posts the sentence with the reference in it, and says so beside the caret', async function () {
        this.timeout(15000);
        await showDocument('Alpha ++beta ref|the body++ gamma.\n', 'Alpha');
        await clickBefore('body', 1);
        await clickVerb('delete-note');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Alpha beta ref gamma.\n');
        assert.deepStrictEqual(await hint(), { text: `Note deleted — ${UNDO}`, tone: 'neutral', shown: true });
        assert.strictEqual(await page.$(BAR), null, 'no object at the caret any more');
        await page.keyboard.type('!');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Alpha beta ref! gamma.\n', 'the focus is back in the text, at the end of the kept text');
    });

    test('Convert to marginal note posts !!…!!, and the bar then offers the way back', async function () {
        this.timeout(15000);
        await showDocument('Alpha ++beta ref|the body++ gamma.\n', 'Alpha');
        await clickBefore('body', 1);
        await clickVerb('convert-note');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Alpha !!beta ref|the body!! gamma.\n');
        await page.waitForFunction(sel => document.querySelector(`${sel} .mep-object-label`)?.textContent === 'Marginal note', {}, BAR);
        assert.strictEqual(await page.$eval(`${BAR} [data-verb="convert-note"]`, el => el.textContent), 'Convert to sidenote');
    });

    test('Edit source opens the field with the note\'s ++…++; Enter posts the typed text asking for a re-parse; Esc changes nothing', async function () {
        this.timeout(15000);
        await showDocument('Alpha ++beta ref|the body++ gamma.\n', 'Alpha');
        await clickBefore('body', 1);
        await clickVerb('edit-source');
        const field = await page.$eval(`${BAR} .mep-inline-field`, el => (el as HTMLInputElement).value);
        assert.strictEqual(field, '++beta ref|the body++');
        assert.strictEqual((await active()).field, true, 'the field has the focus');
        const before = (await (editor as EditorPage).edits()).length;
        await page.keyboard.press('Escape');
        await delay(80);
        assert.strictEqual((await active()).editor, true, 'Esc returns to the text');
        assert.strictEqual(await page.$(`${BAR} .mep-inline-field`), null);
        await settle();
        assert.strictEqual((await (editor as EditorPage).edits()).length, before, 'nothing was edited');
        // Esc hid the slot until the caret leaves the note (`placement.ts`); Alt+Enter brings the bar back.
        assert.strictEqual(await page.$(BAR), null, 'Esc hid the bar with its field');
        await pressAlt('Enter');

        await clickVerb('edit-source');
        await page.keyboard.type('++beta ref|a new body++');
        await page.keyboard.press('Enter');
        // No settle: the edit goes at once, for the host to parse.
        const edit = await lastEdit();
        assert.strictEqual(edit?.reparse, true);
        assert.strictEqual(edit?.text, 'Alpha ++beta ref|a new body++ gamma.\n');
    });

    test('the caret in a link: Open, Edit link…, Attributes… and Remove link; Edit link… is prefilled; the new URL and the kept text are what is posted', async function () {
        this.timeout(15000);
        await showDocument('See [the spec](spec.md) here.\n', 'See');
        await clickBefore('spec', 1);
        await page.waitForSelector(BAR, { timeout: 2000 });
        assert.deepStrictEqual(await barState(), { object: 'link', label: 'Link', verbs: ['open-link', 'edit-link', 'link-attributes', 'remove-link'] });

        await clickVerb('edit-link');
        assert.strictEqual(await page.$eval(`${BAR} .mep-inline-field`, el => (el as HTMLInputElement).value), 'spec.md');
        await page.keyboard.type('other.md#part');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'See [the spec](other.md#part) here.\n');

        const opened = (await (editor as EditorPage).posted()).filter(m => m.type === 'openLink').length;
        await clickVerb('open-link');
        const links = (await (editor as EditorPage).posted()).filter((m): m is Extract<WebviewMessage, { type: 'openLink' }> => m.type === 'openLink');
        assert.deepStrictEqual(links.slice(opened), [{ type: 'openLink', href: 'other.md#part' }], 'the same path as Ctrl+click');

        await clickVerb('remove-link');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'See the spec here.\n');
        assert.strictEqual((await hint()).text, `Link removed — ${UNDO}`);
    });

    test('an Edit link… commit keeps the bar shown throughout: it does not blink out and wait for the delay again', async function () {
        this.timeout(15000);
        await showDocument('See [the spec](spec.md) here.\n', 'See');
        await clickBefore('spec', 1);
        await page.waitForSelector(BAR, { timeout: 2000 });
        await clickVerb('edit-link');
        // Every state the selection's bar takes from here on.
        await page.evaluate(() => {
            const bar = document.querySelector('.mep-object-toolbar[data-trigger="selection"]') as HTMLElement;
            const w = window as unknown as { barHidden: boolean[] };
            w.barHidden = [];
            new MutationObserver(() => w.barHidden.push(bar.hidden)).observe(bar, { attributes: true, attributeFilter: ['hidden'] });
        });
        await page.keyboard.type('other.md');
        await page.keyboard.press('Enter');
        await delay(INLINE_DELAY_MS + 200);
        assert.deepStrictEqual(await page.evaluate(() => (window as unknown as { barHidden: boolean[] }).barHidden.filter(h => h)), [], 'never hidden');
        assert.deepStrictEqual(await barState(), { object: 'link', label: 'Link', verbs: ['open-link', 'edit-link', 'link-attributes', 'remove-link'] });
        assert.strictEqual((await active()).editor, true, 'the focus is back in the text');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'See [the spec](other.md) here.\n');
    });

    test('a link\'s Attributes… refused for {title=x}: the field stays with what was typed and the reason beside it', async function () {
        this.timeout(15000);
        await showDocument('See [the spec](spec.md) here.\n', 'See');
        const before = (await (editor as EditorPage).edits()).length;
        await clickBefore('spec', 1);
        await clickVerb('link-attributes');
        await page.keyboard.down(MOD);
        await page.keyboard.press('a', editCommand('a'));
        await page.keyboard.up(MOD);
        await page.keyboard.type('{title=x}');
        await page.keyboard.press('Enter');
        await delay(150);
        const kept = await page.evaluate(sel => ({
            value: (document.querySelector(`${sel} .mep-inline-field`) as HTMLInputElement | null)?.value ?? null,
            refusal: document.querySelector(`${sel} .mep-field-refusal`)?.textContent ?? null,
        }), BAR);
        assert.strictEqual(kept.value, 'title=x', 'one outer pair stripped as the closing brace was typed');
        assert.strictEqual(kept.refusal, 'Not set: title is the link\'s title — "Show in text editor" changes it. Here, give it a class, an id or another attribute.');
        assert.strictEqual((await active()).field, true, 'the field keeps the focus');
        assert.strictEqual((await (editor as EditorPage).edits()).length, before, 'nothing written');
        await page.keyboard.press('Escape');
        await delay(100);
        assert.strictEqual(await page.$(`${BAR} .mep-inline-field`), null);
    });

    test('the field survives the window losing the focus, and has it again when the window returns; a click in the page cancels it', async function () {
        this.timeout(15000);
        await showDocument('See [the spec](spec.md) here.\n', 'See');
        await clickBefore('spec', 1);
        await clickVerb('edit-link');
        await page.keyboard.type('half');
        // What Alt+Tab to another application does: the document loses the
        // focus, the field is blurred, and the window gets `blur`; later `focus`.
        await page.evaluate(() => {
            const d = document as unknown as { hasFocus(): boolean; realHasFocus?: () => boolean };
            d.realHasFocus = d.hasFocus.bind(document);
            d.hasFocus = () => false;
            (document.activeElement as HTMLElement).blur();
            window.dispatchEvent(new Event('blur'));
        });
        await delay(100);
        assert.strictEqual(await page.$eval(`${BAR} .mep-inline-field`, el => (el as HTMLInputElement).value), 'half', 'kept, with what was typed');
        await page.evaluate(() => {
            const d = document as unknown as { hasFocus(): boolean; realHasFocus: () => boolean };
            d.hasFocus = d.realHasFocus;
            window.dispatchEvent(new Event('focus'));
        });
        await delay(80);
        assert.strictEqual((await active()).field, true, 'focused again');
        await page.keyboard.type('.md');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'See [the spec](half.md) here.\n');

        // Within the page, the focus moving elsewhere is a cancel.
        await clickVerb('edit-link');
        await page.keyboard.type('never');
        const before = (await (editor as EditorPage).edits()).length;
        await clickBefore('here', 2);
        await delay(100);
        assert.strictEqual(await page.$('.mep-inline-field'), null, 'cancelled');
        await settle();
        assert.strictEqual((await (editor as EditorPage).edits()).length, before, 'nothing was edited');
    });

    test('after Edit image… and an undo, the image\'s bar offers the alt text and the source the document holds again', async function () {
        this.timeout(15000);
        await showDocument('An ![pic](p.png) here.\n', 'An');
        // A broken image has no size of its own; give it one to click.
        await page.addStyleTag({ content: '.ProseMirror img { display: inline-block; width: 60px; height: 30px; }' });
        const img = await (await page.$('.ProseMirror img'))?.boundingBox();
        assert.ok(img);
        await page.mouse.click(img.x + img.width / 2, img.y + img.height / 2);
        await page.waitForSelector(`${BAR}[data-object="image"]`, { timeout: 2000 });
        assert.deepStrictEqual((await barState()).verbs, ['open-image', 'edit-image', 'image-attributes', 'delete-image']);
        await clickVerb('edit-image');
        assert.strictEqual(await page.$eval(`${BAR} .mep-inline-field`, el => (el as HTMLInputElement).value), 'pic', 'the alt text first');
        await page.keyboard.press('Enter');
        assert.strictEqual(await page.$eval(`${BAR} .mep-inline-field`, el => (el as HTMLInputElement).value), 'p.png', 'then the path');
        await page.keyboard.down(MOD);
        await page.keyboard.press('a', editCommand('a'));
        await page.keyboard.up(MOD);
        await page.keyboard.type('q.png');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'An ![pic](q.png) here.\n');

        await page.keyboard.down(MOD);
        await page.keyboard.press('z');
        await page.keyboard.up(MOD);
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'An ![pic](p.png) here.\n');
        await page.waitForSelector(`${BAR}[data-object="image"]`, { timeout: 2000 });
        await clickVerb('edit-image');
        await page.keyboard.press('Enter');
        assert.strictEqual(await page.$eval(`${BAR} .mep-inline-field`, el => (el as HTMLInputElement).value), 'p.png', 'not the undone q.png');
        await page.keyboard.press('Escape');
    });

    /** A click on the page's first image, sized so it can be clicked (a broken image has no size of its own); its bar shown. */
    const clickImage = async () => {
        await page.addStyleTag({ content: '.ProseMirror img { display: inline-block; width: 60px; height: 30px; }' });
        const img = await (await page.$('.ProseMirror img'))?.boundingBox();
        assert.ok(img);
        await page.mouse.click(img.x + img.width / 2, img.y + img.height / 2);
        await page.waitForSelector(`${BAR}[data-object="image"]`, { timeout: 2000 });
    };

    test('Attributes… on an image: the literal is written after its (…), drawn on the image at once, named by the bar, and {} removes it', async function () {
        this.timeout(15000);
        await showDocument('An ![pic](p.png) here.\n', 'An');
        await clickImage();
        assert.strictEqual(await page.$eval(`${BAR} [data-verb="image-attributes"]`, el => el.textContent), 'Attributes…');
        await clickVerb('image-attributes');
        assert.deepStrictEqual(await page.$eval(`${BAR} .mep-inline-field`, el => ({ value: (el as HTMLInputElement).value, caret: (el as HTMLInputElement).selectionStart })), { value: '', caret: 0 });
        await page.keyboard.type('.hero width=300');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'An ![pic](p.png){.hero width=300} here.\n');
        assert.deepStrictEqual(await page.$eval('.ProseMirror img', el => ({ width: el.getAttribute('width'), hero: el.classList.contains('hero') })), { width: '300', hero: true });
        assert.strictEqual((await hint()).text, `Attributes set — ${UNDO}`);
        await page.waitForSelector(`${BAR}[data-object="image"]`, { timeout: 2000 });
        assert.strictEqual(await page.$eval(BAR, el => el.getAttribute('aria-label')), 'Image {.hero width=300}, 4 actions, arrow keys to choose');

        await clickVerb('image-attributes');
        assert.strictEqual(await page.$eval(`${BAR} .mep-inline-field`, el => (el as HTMLInputElement).value), '.hero width=300', 'prefilled with the literal, between the braces the field draws');
        await page.keyboard.type('{}');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'An ![pic](p.png) here.\n');
        assert.deepStrictEqual(await page.$eval('.ProseMirror img', el => ({ width: el.getAttribute('width'), hero: el.classList.contains('hero') })), { width: null, hero: false });
        assert.strictEqual((await hint()).text, `Image attributes removed — ${UNDO}`, 'the hint names the part (#8)');
    });

    test('the caret in code carrying a literal: the bar names it Code, with Attributes… and Remove attributes, keep formatting', async function () {
        this.timeout(15000);
        await showDocument('Run `--flag`{.k} to skip the cache.\n', 'Run');
        await clickBefore('flag', 2);
        await page.waitForSelector(BAR, { timeout: 2000 });
        assert.deepStrictEqual(await barState(), { object: 'styled', label: 'Code {.k}', verbs: ['edit-attributes', 'remove-attributes'] });
        assert.strictEqual(await page.$eval(`${BAR} [data-verb="edit-attributes"]`, el => el.textContent), 'Attributes…');
        await clickVerb('edit-attributes');
        await page.keyboard.type('{.k .big}');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Run `--flag`{.k .big} to skip the cache.\n');
        assert.ok(await page.$('.ProseMirror code.k.big'));
        await clickVerb('remove-attributes');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Run `--flag` to skip the cache.\n');
    });

    test('a wiki embed is one unit drawn as its source: a click selects it, its bar names it, and Delete embed takes it out whole', async function () {
        this.timeout(15000);
        await showDocument('An ![[assets/_img.png]] here.\n', 'An');
        const drawn = await page.$eval('.ProseMirror .mep-wiki-embed', el => ({ text: el.textContent, editable: (el as HTMLElement).contentEditable }));
        assert.deepStrictEqual(drawn, { text: '![[assets/_img.png]]', editable: 'false' });
        const box = await (await page.$('.ProseMirror .mep-wiki-embed'))?.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForSelector(`${BAR}[data-object="wiki_embed"]`, { timeout: 2000 });
        assert.deepStrictEqual(await barState(), { object: 'wiki_embed', label: 'Wiki embed', verbs: ['convert-embed-to-text', 'delete-embed'] });
        await clickVerb('delete-embed');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'An here.\n');
    });

    test('Convert to text makes the embed its text with the caret after it, saved escaped; Ctrl+Z gives the atom back, and retyping the last ] makes it again', async function () {
        this.timeout(30000);
        const pickEmbed = async () => {
            const box = await (await page.$('.ProseMirror .mep-wiki-embed'))?.boundingBox();
            assert.ok(box);
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            await page.waitForSelector(`${BAR}[data-object="wiki_embed"]`, { timeout: 2000 });
        };
        const atoms = () => page.$$eval('.ProseMirror .mep-wiki-embed', els => els.length);
        const undo = async () => {
            await page.keyboard.down(MOD);
            await page.keyboard.press('z');
            await page.keyboard.up(MOD);
            await settle();
        };
        await showDocument('An ![[note]] here.\n', 'An');
        assert.strictEqual(await page.$eval('.ProseMirror .mep-wiki-embed', el => (el as HTMLElement).title.includes('Convert to text')), true, 'the chip\'s tooltip names the way to text');
        await pickEmbed();
        await clickVerb('convert-embed-to-text');
        assert.deepStrictEqual(await hint(), { text: `Embed converted to text — ${UNDO}`, tone: 'neutral', shown: true });
        await settle();
        assert.strictEqual(await atoms(), 0);
        assert.strictEqual((await lastEdit())?.text, 'An !\\[\\[note\\]\\] here.\n');
        assert.strictEqual(await page.$(BAR), null, 'the bar goes with the atom');

        // The caret is right after the closing ]]: a typed character lands there, and stays text.
        await page.keyboard.type('X');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'An !\\[\\[note\\]\\]X here.\n');
        assert.strictEqual(await atoms(), 0);
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');
        await page.keyboard.type(']');
        await settle();
        assert.strictEqual(await atoms(), 1, 'the last ] retyped');
        assert.strictEqual((await lastEdit())?.text, 'An ![[note]] here.\n');

        // One Ctrl+Z gives the atom back.
        await pickEmbed();
        await clickVerb('convert-embed-to-text');
        await settle();
        assert.strictEqual(await atoms(), 0);
        await undo();
        assert.strictEqual(await atoms(), 1);
        assert.strictEqual((await lastEdit())?.text, 'An ![[note]] here.\n');
    });

    test('Convert to text on an embed that ends a link keeps it in the link when the last ] is retyped', async function () {
        this.timeout(30000);
        const atoms = () => page.$$eval('.ProseMirror .mep-wiki-embed', els => els.length);
        await showDocument('See [the ![[note]]](https://e.org) now.\n', 'See');
        assert.strictEqual(await page.$eval('.ProseMirror .mep-wiki-embed', el => el.closest('a') !== null), true, 'the embed is in the link');
        const box = await (await page.$('.ProseMirror .mep-wiki-embed'))?.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForSelector(`${BAR}[data-object="wiki_embed"]`, { timeout: 2000 });
        await clickVerb('convert-embed-to-text');
        await settle();
        assert.strictEqual(await atoms(), 0);
        assert.strictEqual((await lastEdit())?.text, 'See [the !\\[\\[note\\]\\]](https://e.org) now.\n');

        // A character typed after the link's end is outside it; deleting it and the last ], then typing ] again, makes the atom in the link.
        await page.keyboard.type('X');
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Backspace');
        await page.keyboard.type(']');
        await settle();
        assert.strictEqual(await atoms(), 1, 'the last ] retyped');
assert.strictEqual(await page.$eval('.ProseMirror .mep-wiki-embed', el => el.closest('a') !== null), true, 'the embed is in the link again');
        assert.strictEqual((await lastEdit())?.text, 'See [the ![[note]]](https://e.org) now.\n');
    });

    test('![[name]] typed becomes an embed atom at its closing ]], and is saved as written', async function () {
        this.timeout(15000);
        await showDocument('An here.\n', 'An');
        await clickBefore('here', 0);
        await page.keyboard.type('![[a_b.png]] ');
        await settle();
        assert.strictEqual(await page.$eval('.ProseMirror .mep-wiki-embed', el => el.textContent), '![[a_b.png]]');
        assert.strictEqual((await lastEdit())?.text, 'An ![[a_b.png]] here.\n');
    });

    /** ProseMirror's selection read from the DOM's now, not when the browser gets to its `selectionchange`. */
    const selectionRead = () => page.evaluate(() => new Promise(resolve => {
        document.dispatchEvent(new Event('selectionchange'));
        requestAnimationFrame(() => resolve(null));
    }));

    /** A real click before `needle`'s character `index`, returned once the editor has read the caret it put there: a paste or a key before that goes to the old selection. */
    const clickBeforeRead = async (needle: string, index = 0) => {
        await clickBefore(needle, index);
        await page.waitForFunction(() => document.getSelection()?.isCollapsed === true, { timeout: 2000 });
        await selectionRead();
    };

    /** The one embed the typed `]` made, waited for rather than given a fixed time; fails naming `what`. */
    const embedMade = async (what: string) => {
        try {
            await page.waitForFunction(() => document.querySelectorAll('.ProseMirror .mep-wiki-embed').length === 1, { timeout: 2000, polling: 20 });
        } catch {
            assert.strictEqual(await page.$$eval('.ProseMirror .mep-wiki-embed', els => els.length), 1, what);
        }
    };

    const pasteText = (text: string) => page.evaluate(t => {
        const data = new DataTransfer();
        data.setData('text/plain', t);
        (document.querySelector('.ProseMirror') as HTMLElement).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, text);

    test('text pasted with ![[name]] in it, into a paragraph or a note, holds an embed atom and is saved as written', async function () {
        this.timeout(15000);
        await showDocument('An here.\n\nAlpha ++beta|the body++ gamma.\n', 'An');
        await clickBeforeRead('here', 0);
        await pasteText('see ![[x]] ');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'An see ![[x]] here.\n\nAlpha ++beta|the body++ gamma.\n');
        await clickBeforeRead('body', 0);
        await pasteText('see ![[y]] ');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'An see ![[x]] here.\n\nAlpha ++beta|the see ![[y]] body++ gamma.\n');
        assert.strictEqual(await page.$$eval('.ProseMirror .mep-wiki-embed', els => els.length), 2);
    });

    /** Ctrl+`key`, or Ctrl+Shift+`key`, as typed (⌘ on macOS): the browser's own copy and paste, through its clipboard (the page's, never the system's: the browser is headless). */
    const pressCtrl = async (key: puppeteer.KeyInput, shift = false) => {
        await page.keyboard.down(MOD);
        if (shift) {
            await page.keyboard.down('Shift');
        }
        await page.keyboard.press(key, editCommand(key, shift));
        if (shift) {
            await page.keyboard.up('Shift');
        }
        await page.keyboard.up(MOD);
    };

    /** From now on, the HTML each paste brings, read before the editor's handling (`pastedHtml`). */
    const watchPastes = () => page.evaluate(() => {
        const w = window as unknown as { pastedHtml?: string[] };
        if (w.pastedHtml === undefined) {
            w.pastedHtml = [];
            document.addEventListener('paste', e => w.pastedHtml?.push(e.clipboardData?.getData('text/html') ?? ''), { capture: true });
        }
    });
    /** The HTML of every paste since the last call. */
    const pastedHtml = () => page.evaluate(() => (window as unknown as { pastedHtml: string[] }).pastedHtml.splice(0));

    test('a paste of the editor\'s own copy keeps what it carried — literal text, atoms — through the clipboard, as plain text too, a drag between; HTML from elsewhere converts', async function () {
        this.timeout(20000);
        const source = 'Lit !\\[\\[x\\]\\] ![[a]] here.\n';
        await watchPastes();
        await pastedHtml();
        for (const plain of [false, true]) {
            await showDocument(source, 'Lit');
            // The whole document, the one paragraph, copied through the clipboard.
            await clickBefore('Lit', 0);
            await page.keyboard.down(MOD);
            await page.keyboard.press('a', editCommand('a'));
            await page.keyboard.up(MOD);
            await delay(100);
            await pressCtrl('KeyC');
            // Then a drag of other text, which serializes it like a copy: it is no copy.
            await clickBefore('here', 0);
            for (let k = 0; k < 4; k++) {
                await page.keyboard.down('Shift');
                await page.keyboard.press('ArrowRight');
                await page.keyboard.up('Shift');
            }
            await selectionRead();
            const dragged = await page.evaluate(({ x, y }) => {
                const data = new DataTransfer();
                const editor = document.querySelector('.ProseMirror') as HTMLElement;
                editor.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true }));
                editor.dispatchEvent(new DragEvent('dragend', { dataTransfer: data, bubbles: true }));
                return data.getData('text/plain');
            }, await pointAt('here', 1));
            assert.strictEqual(dragged, 'here', 'the drag serialized its text');
            await delay(100);
            await clickBeforeRead('here', 0);
            // Ctrl+V, or Ctrl+Shift+V, which brings the text alone.
            await pressCtrl('KeyV', plain);
            await settle();
            const how = plain ? 'plain paste' : 'paste';
            const html = await pastedHtml();
            if (plain) {
                assert.deepStrictEqual(html, [''], how);
            } else {
                // One paste, its HTML with the marker come through the clipboard, beside ProseMirror's own.
                assert.ok(html.length === 1 && html[0].includes(`${OWN_COPY}=`) && html[0].includes('data-pm-slice='), html.join('\n'));
            }
            assert.strictEqual(await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent), 'Lit ![[x]] ![[a]] Lit ![[x]] ![[a]] here.here.', how);
            // The literal stays literal, the atom stays an atom, in the copy as in the original.
            assert.strictEqual(await page.$$eval('.ProseMirror .mep-wiki-embed', els => els.length), 2, how);
            const saved = (await lastEdit())?.text ?? '';
            assert.deepStrictEqual([saved.split('Lit !\\[\\[x\\]\\] ![[a]]').length - 1, saved.includes('!\\[\\[a')], [2, false], saved);
        }
        // HTML from elsewhere — VS Code's text editor copies with highlighting — converts.
        await showDocument(source, 'Lit');
        await clickBefore('here', 0);
        await page.evaluate(() => {
            const data = new DataTransfer();
            data.setData('text/html', '<div><span>copy ![[y]]</span></div>');
            data.setData('text/plain', 'copy ![[y]]');
            (document.querySelector('.ProseMirror') as HTMLElement).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        await settle();
        // The document's own `![[a]]` and the pasted one.
        assert.strictEqual(await page.$$eval('.ProseMirror .mep-wiki-embed', els => els.length), 2);
        assert.ok((await lastEdit())?.text.includes('copy ![[y]]'), (await lastEdit())?.text);
    });

    const atomCount = () => page.$$eval('.ProseMirror .mep-wiki-embed', els => els.length);

    test('an own copy of list items, of a table cell\'s text, of a row of cells and of an embed atom keeps what it carried through the clipboard', async function () {
        this.timeout(30000);
        const shiftPress = async (key: puppeteer.KeyInput) => {
            await page.keyboard.down('Shift');
            await page.keyboard.press(key);
            await page.keyboard.up('Shift');
        };
        const table = '| h1 | h2 |\n| --- | --- |\n| Lit !\\[\\[x\\]\\] ![[a]] | b |\n\nhere.\n';
        const cases: { what: string; source: string; select: () => Promise<void>; into: string; literals: number }[] = [
            {
                what: 'list items', source: '- Lit !\\[\\[x\\]\\] ![[a]] one\n- two\n\nhere.\n', into: 'here', literals: 2,
                select: async () => {
                    await clickBeforeRead('Lit', 0);
                    await shiftPress('ArrowDown');
                    await shiftPress('End');
                },
            },
            {
                what: 'a table cell\'s text', source: table, into: 'here', literals: 2,
                select: async () => {
                    await clickBeforeRead('Lit', 0);
                    await shiftPress('End');
                },
            },
            {
                // Shift+click in another cell: prosemirror-tables' CellSelection, copied as rows; pasted over the header's cells.
                what: 'a row of cells', source: table, into: 'h1', literals: 2,
                select: async () => {
                    await clickBeforeRead('Lit', 0);
                    const b = await pointAt('b', 0);
                    await page.keyboard.down('Shift');
                    await page.mouse.click(b.x + 2, b.y);
                    await page.keyboard.up('Shift');
                    await page.waitForFunction(() => document.querySelectorAll('.ProseMirror .selectedCell').length === 2, { timeout: 2000 });
                },
            },
            {
                what: 'an embed atom', source: 'Lit !\\[\\[x\\]\\] ![[a]] here.\n', into: 'here', literals: 1,
                select: async () => {
                    const box = await (await page.$('.ProseMirror .mep-wiki-embed'))?.boundingBox();
                    assert.ok(box);
                    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
                    await page.waitForSelector('.ProseMirror .mep-wiki-embed.ProseMirror-selectednode', { timeout: 2000 });
                },
            },
        ];
        await watchPastes();
        for (const c of cases) {
            await showDocument(c.source, c.into);
            await c.select();
            await delay(100);
            await pressCtrl('KeyC');
            await clickBeforeRead(c.into, 0);
            await pastedHtml();
            await pressCtrl('KeyV');
            await settle();
            const html = await pastedHtml();
            assert.ok(html.length === 1 && html[0].includes(`${OWN_COPY}=`), `${c.what}: ${html.join('\n')}`);
            const saved = (await lastEdit())?.text ?? '';
            // The literal stays literal, the atom stays an atom, in the copy as in the original.
            assert.deepStrictEqual({ atoms: await atomCount(), literals: saved.split('!\\[\\[x\\]\\]').length - 1, embedX: saved.includes('![[x]]') }, { atoms: 2, literals: c.literals, embedX: false }, `${c.what}: ${saved}`);
        }
    });

    test('pasted HTML is the editor\'s own copy as the browser parses it: only when every top-level element it made carries the marker', async function () {
        this.timeout(20000);
        const marked = `<p ${OWN_COPY}="">x ![[a]]</p>`;
        // [what, the pasted HTML, whether it is the editor's own: `x ![[a]]` stays literal text].
        const cases: [string, string, boolean][] = [
            ['a stylesheet before a marked paragraph', `<style>a{}</style>${marked}`, true],
            ['a title, then a marked paragraph inside an unmarked div', `<title>t</title><div>${marked}</div>`, false],
            ['<!--> before a marked paragraph: an empty comment, as Chromium reads it', `<!-->${marked}`, true],
            ['--!> closing a comment before a marked paragraph', `<!-- a --!>${marked}`, true],
            ['Windows CF_HTML around a marked paragraph', `<html>\r\n<body>\r\n<!--StartFragment-->${marked}<!--EndFragment-->\r\n</body>\r\n</html>`, true],
            ['a meta, then a marked paragraph', `<meta charset='utf-8'>${marked}`, true],
            ['the marker\'s name in capitals', '<P DATA-MEP-COPY>x ![[a]]</P>', true],
            ['marked and unmarked paragraphs', `<p ${OWN_COPY}="">old</p><p>x ![[a]]</p>`, false],
            ['the marker in a script', `<script>"<p ${OWN_COPY}>"</script><p>x ![[a]]</p>`, false],
            ['the marker in a comment', `<!-- <p ${OWN_COPY}> --><p>x ![[a]]</p>`, false],
            ['the marker in an attribute\'s value', `<p title="${OWN_COPY}=''">x ![[a]]</p>`, false],
        ];
        for (const [what, html, own] of cases) {
            await showDocument('An here.\n', 'An');
            await clickBeforeRead('here', 0);
            await page.evaluate(h => {
                const data = new DataTransfer();
                data.setData('text/html', h);
                data.setData('text/plain', 'x ![[a]]');
                (document.querySelector('.ProseMirror') as HTMLElement).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
            }, html);
            await settle();
            const saved = (await lastEdit())?.text ?? '';
            assert.deepStrictEqual({ atoms: await atomCount(), literal: saved.includes('x !\\[\\[a\\]\\]') }, { atoms: own ? 0 : 1, literal: own }, `${what}: ${saved}`);
        }
    });

    test('a megabyte of pasted HTML of stray tags, which the browser drops, is read in time linear in its size', async function () {
        this.timeout(60000);
        /**
         * A paste of `cells` stray `<td>`s each followed by a stray end tag:
         * the browser drops both (a cell outside a table, an end tag closing
         * nothing), so the editor gets one run of text; milliseconds its
         * handling took. A tag reader that keeps every unclosed cell open and
         * searches them at each end tag takes time quadratic in it. The `<em>`
         * first: ProseMirror wraps HTML whose first tag of two letters or more
         * is a cell in a table, and a row of that many cells is no text.
         */
        let round = 0;
        const pasteCells = async (cells: number): Promise<number> => {
            await showDocument('An here.\n', 'An');
            // Never where the last click was: two there are a double click, which selects a word.
            await clickBeforeRead('here', 2 * (round++ % 2));
            return page.evaluate(n => {
                const data = new DataTransfer();
                data.setData('text/html', `<em>x</em>${'<td>a</b>'.repeat(n)}`);
                data.setData('text/plain', 'x');
                const editor = document.querySelector('.ProseMirror') as HTMLElement;
                const start = performance.now();
                editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
                return performance.now() - start;
            }, cells);
        };
        const quarterMegabyte = Math.ceil(256 * 1024 / '<td>a</b>'.length);
        await pasteCells(1000);
        const quarter = Math.min(await pasteCells(quarterMegabyte), await pasteCells(quarterMegabyte));
        const whole = Math.min(await pasteCells(4 * quarterMegabyte), await pasteCells(4 * quarterMegabyte));
        assert.ok(await page.evaluate(() => (document.querySelector('.ProseMirror')?.textContent ?? '').includes('aaaa')), 'pasted');
        // Linear: four times the size, about four times the time; a reading quadratic in it would take sixteen.
        assert.ok(whole < 10 * quarter, `a megabyte took ${whole.toFixed(1)} ms, a quarter of it ${quarter.toFixed(1)} ms`);
    });

    test('Backspace right after ]] gives back the typed text when the ] is the block\'s first edit', async function () {
        this.timeout(15000);
        // [source, a needle, the arrow presses from before it to right after the first `]`, what Backspace leaves].
        for (const [source, needle, arrows, written] of [
            ['Para ![[ab] tail\n', 'tail', -1, 'Para !\\[\\[ab\\]\\] tail\n'],
            ['A ++r|![[x]++ b\n', 'x', 2, 'A ++r|!\\[\\[x\\]\\]++ b\n'],
        ] as const) {
            await showDocument(source, needle);
            // The arrows move from the caret the editor has read, not from where `leaveObjects` left it.
            await clickBeforeRead(needle, 0);
            for (let k = 0; k < Math.abs(arrows); k++) {
                await page.keyboard.press(arrows < 0 ? 'ArrowLeft' : 'ArrowRight');
            }
            await selectionRead();
            await page.keyboard.type(']');
            await embedMade(source);
            await page.keyboard.press('Backspace');
            await settle();
            assert.strictEqual(await page.$('.ProseMirror .mep-wiki-embed'), null, source);
            assert.strictEqual((await lastEdit())?.text, written, source);
        }
    });

    test('Backspace right after ]] made an embed in a note gives back the typed text', async function () {
        this.timeout(15000);
        await showDocument('Alpha ++beta|the body++ gamma.\n', 'Alpha');
        await clickBeforeRead('body', 0);
        await page.keyboard.type('![[z]]');
        await embedMade('the note');
        await page.keyboard.press('Backspace');
        await settle();
        assert.strictEqual(await page.$('.ProseMirror .mep-wiki-embed'), null);
        assert.strictEqual((await lastEdit())?.text, 'Alpha ++beta|the !\\[\\[z\\]\\]body++ gamma.\n');
    });

    test('at a note\'s edge only the embed rule runs: a third backtick or "# " there is text, and the note stays', async function () {
        this.timeout(20000);
        const shape = () => page.evaluate(() => ({
            blocks: Array.from(document.querySelectorAll('.ProseMirror > *')).map(el => el.tagName),
            notes: document.querySelectorAll('.ProseMirror .sn-ref').length,
        }));
        await showDocument('``++r|b++ tail\n', 'tail');
        await clickBefore('tail', 0);
        await page.keyboard.press('Home');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.press('ArrowRight');
        await page.keyboard.type('`');
        await settle();
        assert.deepStrictEqual(await shape(), { blocks: ['P'], notes: 1 });
        await showDocument('++r|b++ tail\n', 'tail');
        await clickBefore('tail', 0);
        await page.keyboard.press('Home');
        await page.keyboard.type('# ');
        await settle();
        assert.deepStrictEqual(await shape(), { blocks: ['P'], notes: 1 });
        // The embed rule does run there.
        await page.keyboard.type('![[e]]');
        await settle();
        assert.strictEqual(await page.$$eval('.ProseMirror .mep-wiki-embed', els => els.length), 1);
    });

    test('a source block shows its bar while the pointer is on it, keeps it while the pointer crosses to it, and Delete block removes it', async function () {
        this.timeout(15000);
        await showDocument('Before.\n\n| a | b |\n| = | = |\n| 1 | 2 |\n\nAfter.\n', 'Before');
        const table = await (await page.$('.mep-raw-block table'))?.boundingBox();
        assert.ok(table);
        await page.mouse.move(table.x + table.width / 2, table.y + table.height / 2);
        await page.waitForSelector(HOVER_BAR, { timeout: 2000 });
        assert.deepStrictEqual(await barState(HOVER_BAR), { object: 'raw_block', label: 'Source · multimd table', verbs: ['show-in-text-editor', 'edit-source', 'delete-block'] });
        assert.strictEqual(await page.$(BAR), null, 'nothing is selected');

        const button = await (await page.$(`${HOVER_BAR} [data-verb="delete-block"]`))?.boundingBox();
        assert.ok(button);
        // Through the gap between the block and the bar, as a hand moves.
        await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2, { steps: 8 });
        assert.ok(await page.$(HOVER_BAR), 'the bar stays while the pointer crosses to it');
        await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Before.\n\nAfter.\n');
        assert.strictEqual((await hint()).text, `Block deleted — ${UNDO}`);
        await page.mouse.move(2, 2);
        await delay(500);
        assert.strictEqual(await page.$(HOVER_BAR), null, 'the pointer gone, the bar goes');
    });

    test('Alt+Enter opens the bar at once with the focus on its first verb that opens in place; the arrows move, Enter chooses, Esc returns to the text', async function () {
        this.timeout(15000);
        await showDocument('Alpha ++beta ref|the body++ gamma.\n', 'Alpha');
        await clickBefore('ref', 1);
        await delay(100);
        await pressAlt('Enter');
        assert.ok(await page.$(BAR), 'shown without the delay');
        // #15 F12: Attributes…, the first verb that opens in place — not Convert, which acts at once, nor Delete.
        assert.deepStrictEqual(await active(), { verb: 'note-attributes', editor: false, field: false }, 'Attributes…, not Convert, which acts at once, nor Delete');
        await page.keyboard.press('ArrowRight');
        assert.strictEqual((await active()).verb, 'edit-source');
        await page.keyboard.press('ArrowRight');
        assert.strictEqual((await active()).verb, 'delete-note');
        await page.keyboard.press('ArrowRight');
        assert.strictEqual((await active()).verb, 'convert-note', 'the arrows wrap');
        await page.keyboard.press('ArrowLeft');
        assert.strictEqual((await active()).verb, 'delete-note');
        await page.keyboard.press('Escape');
        await delay(80);
        assert.strictEqual((await active()).editor, true, 'Esc returns to the text');
        await page.keyboard.type('X');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Alpha ++beta rXef|the body++ gamma.\n', 'the caret is where it was');

        await pressAlt('Enter');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Alpha !!beta rXef|the body!! gamma.\n', 'Enter chose Convert to marginal note');
    });

    const verbLabel = (verb: string) => page.$eval(`${BAR} [data-verb="${verb}"]`, el => el.textContent);

    test('Alt+Enter in bold in a table: the table\'s bar, with Attributes of Bold… beside its Attributes…; its field writes the literal after the bold', async function () {
        this.timeout(15000);
        await showDocument('| a | b |\n| - | - |\n| **bold** | c |\n', 'bold');
        await clickBefore('bold', 2);
        await delay(100);
        await pressAlt('Enter');
        const state = await barState();
        assert.strictEqual(state.object, 'table');
        assert.deepStrictEqual(state.verbs, ['row', 'column', 'align', 'block-attributes', 'inline-attributes', 'edit-source', 'delete-table']);
        assert.strictEqual(await verbLabel('inline-attributes'), 'Attributes of Bold…', 'named as the row names **');
        await clickVerb('inline-attributes');
        assert.strictEqual(await page.$eval(`${BAR} .mep-object-label`, el => el.textContent), 'Bold · Attributes', 'named by the element it edits, not by the table');
        assert.strictEqual(await page.$$eval('.ProseMirror .mep-pending-range', els => els.map(el => el.textContent).join('')), 'bold', 'the bold the field edits is drawn, not the table');
        await page.keyboard.type('.b');
        await page.keyboard.press('Enter');
        await settle();
        assert.ok((await lastEdit())?.text.includes('| **bold**{.b} |'), (await lastEdit())?.text);
    });

    test('bold in a plain heading grows no bar on a caret rest; Alt+Enter shows the heading\'s, with Attributes of Bold…', async function () {
        this.timeout(15000);
        await showDocument('## A **bold** title\n\nText.\n', 'bold');
        await clickBefore('bold', 2);
        await delay(INLINE_DELAY_MS + 300);
        assert.strictEqual(await page.$(BAR), null, 'no bar on a caret rest');
        await pressAlt('Enter');
        assert.deepStrictEqual(await barState(), { object: 'heading', label: 'Heading 2', verbs: ['block-attributes', 'inline-attributes'] });
        await page.keyboard.press('Escape');
        await clickBefore('title', 2);
        await delay(INLINE_DELAY_MS + 300);
        assert.strictEqual(await page.$(BAR), null, 'gone once the caret leaves the bold');
    });

    test('Alt+Enter in code in a link: the link\'s bar, with Attributes of Code… beside its Attributes…', async function () {
        this.timeout(15000);
        await showDocument('See [the `x` here](u) now.\n', 'See');
        await clickBefore('here', 1);
        await clickBefore('x', 0);
        // The second click's caret, waited for rather than given a fixed time: right before the code's `x`.
        await page.waitForFunction(() => {
            const s = document.getSelection();
            const node = s?.focusNode;
            if (!s || !s.isCollapsed || !node || node.nodeType !== Node.TEXT_NODE) {
                return false;
            }
            const text = node.textContent ?? '';
            if (s.focusOffset < text.length) {
                return text[s.focusOffset] === 'x';
            }
            const walker = document.createTreeWalker(document.querySelector('.ProseMirror') as HTMLElement, NodeFilter.SHOW_TEXT);
            walker.currentNode = node;
            return walker.nextNode()?.textContent?.startsWith('x') === true;
        }, { timeout: 2000, polling: 20 });
        await delay(100);
        await pressAlt('Enter');
        assert.deepStrictEqual(await barState(), { object: 'link', label: 'Link', verbs: ['open-link', 'edit-link', 'link-attributes', 'inline-attributes', 'remove-link'] });
        assert.strictEqual(await verbLabel('inline-attributes'), 'Attributes of Code…');
    });

    test('Alt+Enter in code without attributes: a bar of its own with Attributes…, never shown on a caret rest; once it has them, the styled bar', async function () {
        this.timeout(15000);
        await showDocument('Run `x` to skip the cache.\n', 'Run');
        await clickBefore('x', 0);
        await delay(INLINE_DELAY_MS + 600);
        assert.strictEqual(await page.$(BAR), null, 'no bar on a caret rest');
        await pressAlt('Enter');
        assert.deepStrictEqual(await barState(), { object: 'holder', label: 'Code', verbs: ['edit-attributes'] });
        assert.deepStrictEqual(await active(), { verb: 'edit-attributes', editor: false, field: false });
        assert.strictEqual(await page.$eval(`${BAR} .mep-object-label`, el => (el.getAttribute('aria-description') ?? '')), '`x`: inline code — Attributes… gives it a {…}');
        await page.keyboard.press('Enter');
        assert.strictEqual((await active()).field, true);
        await page.evaluate(() => {
            const bar = document.querySelector('.mep-object-toolbar[data-trigger="selection"]') as HTMLElement;
            const w = window as unknown as { holderHidden: boolean[] };
            w.holderHidden = [];
            new MutationObserver(() => w.holderHidden.push(bar.hidden)).observe(bar, { attributes: true, attributeFilter: ['hidden'] });
        });
        await page.keyboard.type('.k');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Run `x`{.k} to skip the cache.\n');
        assert.strictEqual(await page.$eval(BAR, el => (el as HTMLElement).dataset.object), 'styled', 'the same bar, now the styled run\'s');
        assert.deepStrictEqual(await page.evaluate(() => (window as unknown as { holderHidden: boolean[] }).holderHidden.filter(h => h)), [], 'never hidden on the way');
        assert.strictEqual((await barState()).label, 'Code {.k}');
    });

    test('the caret in an admonition: Type from the menu of types, Edit title…; the page and the file say both', async function () {
        this.timeout(15000);
        await showDocument('Intro.\n\n!!! note "Old title"\n    Body text here.\n\nAfter.\n', 'Body');
        await clickBefore('text here', 1);
        await page.waitForSelector(BAR, { timeout: 2000 });
        assert.deepStrictEqual(await barState(), { object: 'admonition', label: 'Note admonition', verbs: ['edit-title', 'change-type', 'block-attributes', 'remove-admonition'] });

        await clickVerb('change-type');
        const choice = `${BAR} select.mep-inline-choice`;
        assert.strictEqual(await page.$eval(choice, el => (el as HTMLSelectElement).value), 'note', 'the current type is chosen');
        await page.select(choice, 'danger');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Intro.\n\n!!! danger "Old title"\n    Body text here.\n\nAfter.\n');
        assert.strictEqual(await page.$eval('.ProseMirror div.admonition.danger > p.admonition-title', el => el.textContent), 'Old title');

        await clickVerb('edit-title');
        assert.strictEqual(await page.$eval(`${BAR} .mep-inline-field`, el => (el as HTMLInputElement).value), 'Old title');
        await page.keyboard.type('New title');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Intro.\n\n!!! danger "New title"\n    Body text here.\n\nAfter.\n');
        assert.strictEqual(await page.$eval('.ProseMirror div.admonition.danger > p.admonition-title', el => el.textContent), 'New title');
    });

    test('the caret in a container: Remove container, keep content posts its paragraphs where it stood, and says so', async function () {
        this.timeout(15000);
        await showDocument('Intro.\n\n::: box\nFirst kept.\n\nSecond kept.\n:::\n\nAfter.\n', 'First');
        await clickBefore('First kept', 2);
        await page.waitForSelector(BAR, { timeout: 2000 });
        assert.deepStrictEqual(await barState(), { object: 'container', label: 'Container box', verbs: ['edit-classes', 'block-attributes', 'remove-container'] });
        await clickVerb('remove-container');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'Intro.\n\nFirst kept.\n\nSecond kept.\n\nAfter.\n');
        assert.strictEqual((await hint()).text, `Container removed — ${UNDO}`);
        assert.strictEqual(await page.$('.ProseMirror div[data-mep-container]'), null);
    });

    test('the caret in a span: Attributes… and Remove attributes, keep text', async function () {
        this.timeout(15000);
        await showDocument('A [styled]{.old} word.\n', 'styled');
        await clickBefore('styled', 2);
        await page.waitForSelector(BAR, { timeout: 2000 });
        assert.deepStrictEqual(await barState(), { object: 'span', label: 'Span', verbs: ['edit-attributes', 'remove-attributes'] });
        assert.strictEqual(await page.$eval(`${BAR} [data-verb="edit-attributes"]`, el => el.textContent), 'Attributes…');
        await clickVerb('edit-attributes');
        await page.keyboard.type('{.new #s}');
        await page.keyboard.press('Enter');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'A [styled]{.new #s} word.\n');
        assert.strictEqual(await page.$eval('.ProseMirror span.new', el => el.id), 's');
        await clickVerb('remove-attributes');
        await settle();
        assert.strictEqual((await lastEdit())?.text, 'A styled word.\n');
    });

    test('a verb that would glue a sidebar to a letter is disabled with the reason, and a click on it says no success', async function () {
        this.timeout(15000);
        const verbState = (verb: string) => page.$eval(`${BAR} [data-verb="${verb}"]`, el => ({ disabled: el.getAttribute('aria-disabled'), title: (el.getAttribute('aria-description') ?? '') }));
        // Right sidebars: VS Code's math extension, on in the test instance, claims every `$` first.
        await showDocument('A [styled]{.c}@y@ word.\n', 'styled');
        await clickBefore('styled', 2);
        await page.waitForSelector(BAR, { timeout: 2000 });
        assert.deepStrictEqual(await barState(), { object: 'span', label: 'Span', verbs: ['edit-attributes', 'remove-attributes'] });
        const removeAttributes = await verbState('remove-attributes');
        assert.strictEqual(removeAttributes.disabled, 'true');
        assert.ok(removeAttributes.title.endsWith(SIDEBAR_GLUED_BEFORE), removeAttributes.title);

        await showDocument('An![pic](p.png)@y@ here.\n', 'An');
        // A broken image has no size of its own; give it one to click, for this test only.
        const sized = await page.addStyleTag({ content: '.ProseMirror img { display: inline-block; width: 60px; height: 30px; }' });
        try {
            const img = await (await page.$('.ProseMirror img'))?.boundingBox();
            assert.ok(img);
            await page.mouse.click(img.x + img.width / 2, img.y + img.height / 2);
            await page.waitForSelector(`${BAR}[data-object="image"]`, { timeout: 2000 });
            const removeImage = await verbState('delete-image');
            assert.strictEqual(removeImage.disabled, 'true');
            assert.ok(removeImage.title.endsWith(SIDEBAR_GLUED_BEFORE), removeImage.title);
        } finally {
            await sized.evaluate(el => el.remove());
        }

        // Remove note likewise: its reference would be `beta@y@`.
        await showDocument('Alpha ++beta|the body++@y@ gamma.\n', 'Alpha');
        await clickBefore('body', 1);
        await page.waitForSelector(BAR, { timeout: 2000 });
        const removeNote = await verbState('delete-note');
        assert.strictEqual(removeNote.disabled, 'true');
        assert.ok(removeNote.title.endsWith(SIDEBAR_GLUED_BEFORE), removeNote.title);
        // Disabled, a click runs nothing — no success is said and nothing is posted — but says why at the verb (#10).
        const edits = (await (editor as EditorPage).edits()).length;
        await clickVerb('delete-note');
        await delay(100);
        assert.deepStrictEqual(await hint(), { text: SIDEBAR_GLUED_BEFORE, tone: 'refusal', shown: true }, 'the refusal, said at the verb');
        await settle();
        assert.strictEqual((await (editor as EditorPage).edits()).length, edits, 'nothing posted');
    });
});
