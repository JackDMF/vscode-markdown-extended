import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import type { ReadOnly } from '../../../src/editor/readOnly';
import { readOnlyLock } from '../../../src/editor/readOnly';
import { EditorPage, EXTENSION_ID, closeEditorPage, clickText, delay, editCommand, openEditorPage, pointAt, settle, showDiagnostics, MOD } from './pageHarness';

/** A version from git of a lesson: a link, a footnote, a source block to try each read-only rule on. */
export const READ_ONLY_DOC = [
    '# Old version',
    '',
    'First paragraph with a [link](https://example.com/) and a note[^1] in it.',
    '',
    'Second paragraph to type in.',
    '',
    '<div>raw block</div>',
    '',
    'Last paragraph.',
    '',
    '[^1]: The footnote text.',
    '',
].join('\n');

/** The same with front matter, for the properties panel. */
const WITH_PROPERTIES = [
    '---',
    'title: Lesson',
    'draft: true',
    'tags: [one, two]',
    '---',
    '',
    '# Old version',
    '',
    'Words.',
    '',
].join('\n');

/** Footnotes whose entries are not in number order: Sort Footnotes would move them. */
const OUT_OF_ORDER = [
    '# Old version',
    '',
    'First[^b] and then[^a].',
    '',
    'Second paragraph to type in.',
    '',
    '[^a]: The A note.',
    '',
    '[^b]: The B note.',
    '',
].join('\n');

export const GIT: ReadOnly = { reason: 'git', openFile: true };
const GIT_LOCK = readOnlyLock(GIT);

const SELECTION_BAR = '.mep-object-toolbar[data-trigger="selection"]:not([hidden])';

/**
 * The page over a document VS Code cannot write (#190), in the real bundle:
 * the row's note and "Open file", every way an edit could come in refused at
 * the caret with nothing posted, what reads and copies still working, the
 * narrow row, and the lock across a re-sync. Each case on a page of its own.
 */
suite('Editor read-only: the page (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;

    /** A page of its own for this case, `width` wide; the case skips without a bundle or a browser. */
    const open = async (hook: Mocha.Context, width = 1200) => {
        editor = await openEditorPage({ width, height: 700, styles: ['markdown-extended.css'] });
        if (!editor) {
            hook.skip();
        }
        page = (editor as EditorPage).page;
    };

    /** Post `text` parsed, as the host does, with `readOnly` as the host sends it. */
    const show = async (text = READ_ONLY_DOC, readOnly: ReadOnly | null = GIT, marker = 'Old version') => {
        const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE, readOnly: readOnly ?? undefined });
        await page.waitForFunction(m => document.querySelector('.ProseMirror')?.textContent?.includes(m), {}, marker);
        await delay(150);
    };

    const text = () => page.$eval('.ProseMirror', el => el.textContent ?? '');
    const edits = async () => (await (editor as EditorPage).edits()).length;
    const posted = async (type: string) => (await (editor as EditorPage).posted()).filter(m => m.type === type).length;
    const hint = () => page.$eval('.mep-hint', el => ({ text: el.textContent ?? '', shown: !(el as HTMLElement).hidden, tone: (el as HTMLElement).dataset.tone ?? '' }));
    const hideHint = () => page.evaluate(() => {
        const el = document.querySelector('.mep-hint') as HTMLElement | null;
        if (el) {
            el.hidden = true;
        }
    });

    /** The formatting row as a person sees it: the note, the lock's buttons, which groups show, the count and Export. */
    const row = () => page.$eval('.mep-toolbar', bar => {
        const visible = (el: Element | null) => el !== null && (el as HTMLElement).offsetParent !== null && el.getBoundingClientRect().width > 0;
        const note = bar.querySelector('.mep-row-lock-text');
        const rowBox = bar.getBoundingClientRect();
        return {
            note: visible(note) ? note?.textContent ?? '' : null,
            actions: Array.from(bar.querySelectorAll('.mep-row-lock-actions [data-lock-action]')).filter(visible).map(el => el.textContent),
            groups: Array.from(bar.querySelectorAll(':scope > .mep-row-group')).filter(visible).length,
            more: visible(bar.querySelector('.mep-row-more')),
            exportShown: visible(bar.querySelector('.mep-row-export')),
            description: bar.getAttribute('aria-description'),
            // Nothing of the row stands outside it.
            overflow: Array.from(bar.querySelectorAll(':scope > *')).filter(visible).some(el => el.getBoundingClientRect().right > rowBox.right + 0.5),
            noteCut: note !== null && (note as HTMLElement).scrollWidth > (note as HTMLElement).clientWidth + 1,
        };
    });

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    test('a version from git: the row reads "Read-only · version from git" and "Open file", no formatting tools; the count and Export stay', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        await showDiagnostics(editor as EditorPage, version, [{ range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } }, severity: 'warning', message: 'A warning' }]);
        const state = await row();
        assert.strictEqual(state.note, 'Read-only · version from git');
        assert.deepStrictEqual(state.actions, ['Open file']);
        assert.strictEqual(state.groups, 0, 'the formatting tools give way');
        assert.strictEqual(state.more, false, 'no "…" of refused tools');
        assert.strictEqual(state.exportShown, true, 'Export stays');
        assert.strictEqual(await page.$eval('.mep-diag-count', el => !(el as HTMLElement).hidden && el.getBoundingClientRect().width > 0), true, 'the problem count stays');
        assert.strictEqual(state.description, 'Read-only · version from git', 'the row carries the note as its description');
        assert.strictEqual(await page.$eval('.mep-live', el => el.textContent), 'Read-only, version from git', 'said once to a screen reader');
        assert.deepStrictEqual(await page.$eval('[data-lock-action="open-file"]', el => ({
            role: el.getAttribute('role'),
            icon: el.querySelector('.mep-face-icon[aria-hidden="true"] .codicon-go-to-file') !== null,
            name: el.textContent,
        })), { role: 'button', icon: true, name: 'Open file' }, 'a button with its codicon before its words');
    });

    test('typing, Enter, Backspace and Delete change nothing: the refusal at the caret, nothing posted', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const before = await text();
        await clickText(page, 'Second paragraph', 3);
        for (const press of [async () => page.keyboard.type('ZZ'), async () => page.keyboard.press('Enter'), async () => page.keyboard.press('Backspace'), async () => page.keyboard.press('Delete')]) {
            await hideHint();
            await press();
            await delay(100);
            assert.strictEqual(await text(), before, 'the text as it was');
            const said = await hint();
            assert.deepStrictEqual(said, { text: GIT_LOCK.refusal, shown: true, tone: 'refusal' });
        }
        await settle();
        assert.strictEqual(await edits(), 0, 'no edit posted');
        // A formatting key is refused the same way.
        await hideHint();
        await page.keyboard.down(MOD);
        await page.keyboard.press('b');
        await page.keyboard.up(MOD);
        await delay(100);
        assert.strictEqual((await hint()).text, GIT_LOCK.refusal, 'Ctrl/Cmd+B refused');
        assert.strictEqual(await page.$('.ProseMirror strong'), null, 'nothing made bold');
    });

    test('paste, drop and cut change nothing and are refused; cut does not copy; Ctrl/Cmd+C copies', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const before = await text();
        await page.evaluate(() => {
            const w = window as unknown as { clipped: string[] };
            w.clipped = [];
            for (const type of ['copy', 'cut']) {
                document.addEventListener(type, e => {
                    const data = (e as ClipboardEvent).clipboardData;
                    w.clipped.push(`${type}${e.defaultPrevented ? ' prevented' : ''}: ${data?.getData('text/plain') ?? ''}`);
                });
            }
        });
        await clickText(page, 'Second paragraph', 3);
        // Paste.
        await page.evaluate(() => {
            const data = new DataTransfer();
            data.setData('text/plain', 'Pasted words');
            (document.querySelector('.ProseMirror') as HTMLElement).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        await delay(100);
        assert.strictEqual(await text(), before, 'paste: the text as it was');
        assert.strictEqual((await hint()).text, GIT_LOCK.refusal, 'paste refused at the caret');
        // Drop of a file.
        await hideHint();
        const at = await pointAt(page, 'Last paragraph', 2);
        await page.evaluate((x, y) => {
            const data = new DataTransfer();
            data.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'image.png', { type: 'image/png' }));
            (document.elementFromPoint(x, y) as HTMLElement).dispatchEvent(new DragEvent('drop', { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true }));
        }, at.x, at.y);
        await delay(100);
        assert.strictEqual(await text(), before, 'drop: the text as it was');
        assert.strictEqual((await hint()).text, GIT_LOCK.refusal, 'drop refused');
        assert.strictEqual(await posted('saveImage') + await posted('insertFiles'), 0, 'nothing asked of the host');
        // Cut of a selected word.
        await hideHint();
        const word = await pointAt(page, 'Second paragraph', 0);
        await page.mouse.click(word.x, word.y, { clickCount: 2 });
        await delay(PM_DOUBLE);
        await page.keyboard.down(MOD);
        await page.keyboard.press('x', editCommand('x'));
        await page.keyboard.up(MOD);
        await delay(150);
        assert.strictEqual(await text(), before, 'cut: the text as it was');
        assert.strictEqual((await hint()).text, GIT_LOCK.refusal, 'cut refused');
        // Copy of the same selection.
        await page.keyboard.down(MOD);
        await page.keyboard.press('c', editCommand('c'));
        await page.keyboard.up(MOD);
        await delay(150);
        const clipped = await page.evaluate(() => (window as unknown as { clipped: string[] }).clipped);
        assert.ok(clipped.some(c => c.startsWith('cut prevented: ') && !c.includes('Second')), `cut puts nothing on the clipboard: ${JSON.stringify(clipped)}`);
        assert.ok(clipped.some(c => c.startsWith('copy') && c.includes('Second')), `copy writes the selection: ${JSON.stringify(clipped)}`);
        await settle();
        assert.strictEqual(await edits(), 0, 'no edit posted');
    });

    test('Ctrl/Cmd+Z and Y: nothing to undo, silent, and kept from VS Code; Ctrl/Cmd+S passes to VS Code', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const before = await text();
        await page.evaluate(() => {
            const w = window as unknown as { keys: string[] };
            w.keys = [];
            // What bubbles out of the page is what VS Code's keybindings see.
            window.addEventListener('keydown', e => w.keys.push(`${e.key}${e.defaultPrevented ? ' prevented' : ''}`));
        });
        await clickText(page, 'Second paragraph', 3);
        await hideHint();
        for (const key of ['z', 'y'] as const) {
            await page.keyboard.down(MOD);
            await page.keyboard.press(key, editCommand(key));
            await page.keyboard.up(MOD);
            await delay(100);
        }
        assert.strictEqual(await text(), before);
        assert.strictEqual((await hint()).shown, false, 'no word about it');
        await page.keyboard.down(MOD);
        await page.keyboard.press('s');
        await page.keyboard.up(MOD);
        await delay(100);
        const keys = await page.evaluate(() => (window as unknown as { keys: string[] }).keys);
        // VS Code hears a webview's key from a bubble-phase listener on its window: one that never gets there is the page's.
        assert.ok(!keys.some(k => /^[zy]/.test(k)), `undo and redo kept from VS Code: ${JSON.stringify(keys)}`);
        assert.ok(keys.includes('s'), `Ctrl/Cmd+S reaches VS Code unchanged, not taken by the page: ${JSON.stringify(keys)}`);
        assert.strictEqual(await edits(), 0);
    });

    test('a selection shows no bubble; a link\'s bar holds only Open; a source block has no bar, and a double click opens no box', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const start = await pointAt(page, 'First paragraph', 0);
        const end = await pointAt(page, 'First paragraph', 14);
        await page.mouse.move(start.x, start.y);
        await page.mouse.down();
        await page.mouse.move(end.x, end.y, { steps: 5 });
        await page.mouse.up();
        await delay(400);
        assert.strictEqual(await page.$('.mep-bubble:not([hidden])'), null, 'no bubble on a selection');
        // A link.
        await delay(PM_DOUBLE);
        await clickText(page, 'link', 2);
        await page.waitForSelector(SELECTION_BAR, { timeout: 2000 });
        const verbs = await page.$$eval(`${SELECTION_BAR} [data-verb]`, els => els.filter(el => (el as HTMLElement).offsetParent !== null).map(el => (el as HTMLElement).dataset.verb));
        assert.deepStrictEqual(verbs, ['open-link'], 'only the verb that changes nothing');
        assert.strictEqual(await page.$(`${SELECTION_BAR} .mep-crumbs, ${SELECTION_BAR} .mep-breadcrumb`), null, 'no breadcrumb to change the type');
        // The source block.
        await delay(PM_DOUBLE);
        await clickText(page, 'Last paragraph', 2);
        await hideHint();
        const raw = await pointAt(page, 'raw block', 1);
        await page.mouse.click(raw.x, raw.y, { clickCount: 2 });
        await delay(300);
        assert.strictEqual(await page.$('.mep-raw-editor'), null, 'no source box');
        const rawVerbs = await page.$$eval(`${SELECTION_BAR} [data-verb]`, els => els.filter(el => (el as HTMLElement).offsetParent !== null).map(el => (el as HTMLElement).dataset.verb));
        assert.deepStrictEqual(rawVerbs, ['show-in-text-editor'], 'its bar keeps only Show in text editor');
        assert.strictEqual((await hint()).text, GIT_LOCK.refusal, 'the double click says why');
        assert.strictEqual(await edits(), 0);
    });

    test('Ctrl/Cmd+click on a footnote reference jumps to its text', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const box = await (await page.$('.ProseMirror .mep-fn-ref'))?.boundingBox();
        assert.ok(box, 'a footnote reference');
        await page.keyboard.down(MOD);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.keyboard.up(MOD);
        await delay(300);
        const inEntry = await page.evaluate(() => {
            const sel = window.getSelection();
            const node = sel?.anchorNode ?? null;
            const el = node instanceof Element ? node : node?.parentElement ?? null;
            return el?.closest('.mep-fn-entry') !== null && el?.closest('.mep-fn-entry') !== undefined;
        });
        assert.strictEqual(inEntry, true, 'the caret in the footnote text');
        assert.strictEqual((await hint()).tone === 'refusal' && (await hint()).shown, false, 'no refusal for a jump');
        assert.strictEqual(await edits(), 0);
    });

    test('"Open file" by click, by Enter and by Space asks the host to open the file', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        await page.click('[data-lock-action="open-file"]');
        await delay(100);
        assert.strictEqual(await posted('openFile'), 1, 'a click');
        await page.focus('[data-lock-action="open-file"]');
        await page.keyboard.press('Enter');
        await delay(100);
        assert.strictEqual(await posted('openFile'), 2, 'Enter');
        await page.keyboard.press(' ');
        await delay(100);
        assert.strictEqual(await posted('openFile'), 3, 'Space');
        assert.strictEqual(await edits(), 0);
    });

    for (const width of [560, 380]) {
        test(`at ${width} px: "Read-only" whole in the row, "Open file" with its words, nothing outside the row`, async function () {
            this.timeout(30000);
            await open(this, width);
            await show();
            const state = await row();
            assert.ok(state.note === GIT_LOCK.full || state.note === GIT_LOCK.short, `the note whole, full or short: ${state.note}`);
            if (width < 600 && state.note !== GIT_LOCK.full) {
                assert.strictEqual(state.note, 'Read-only');
            }
            assert.strictEqual(state.noteCut, false, 'never cut');
            assert.deepStrictEqual(state.actions, ['Open file']);
            assert.strictEqual(state.overflow, false, 'nothing stands outside the row');
            assert.strictEqual(state.exportShown, true);
            assert.strictEqual(state.groups, 0);
        });
    }

    test('at 380 px any other read-only document: its note whole, full or short, no button, nothing outside the row', async function () {
        this.timeout(30000);
        await open(this, 380);
        await show(READ_ONLY_DOC, { reason: 'not-writable', openFile: false });
        const state = await row();
        const other = readOnlyLock({ reason: 'not-writable', openFile: false });
        assert.ok(state.note === other.full || state.note === other.short, `the note whole, full or short: ${state.note}`);
        assert.strictEqual(state.noteCut, false, 'never cut');
        assert.deepStrictEqual(state.actions, []);
        assert.strictEqual(state.overflow, false);
        assert.strictEqual(state.exportShown, true);
    });

    test('Sort Footnotes from the palette sorts nothing: the lock\'s refusal, not "Footnotes sorted", nothing posted', async function () {
        this.timeout(30000);
        await open(this);
        await show(OUT_OF_ORDER);
        const before = await text();
        await clickText(page, 'Second paragraph', 3);
        await hideHint();
        await (editor as EditorPage).send({ type: 'sortFootnotes' });
        await delay(150);
        assert.strictEqual(await text(), before, 'the entries where they were');
        assert.deepStrictEqual(await hint(), { text: GIT_LOCK.refusal, shown: true, tone: 'refusal' });
        await settle();
        assert.strictEqual(await edits(), 0, 'no edit posted');
    });

    test('Backspace and Delete on a selected source block: the lock\'s refusal, not the block\'s "Edit source"', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const before = await text();
        for (const key of ['Backspace', 'Delete'] as const) {
            await delay(PM_DOUBLE);
            await clickText(page, 'raw block', 1);
            await page.waitForSelector(SELECTION_BAR, { timeout: 2000 });
            await hideHint();
            await page.keyboard.press(key);
            await delay(100);
            assert.strictEqual(await text(), before, `${key}: the block stays`);
            assert.deepStrictEqual(await hint(), { text: GIT_LOCK.refusal, shown: true, tone: 'refusal' }, `${key}: the lock's words`);
        }
        await settle();
        assert.strictEqual(await edits(), 0);
    });

    test('a composition (IME) changes nothing: the text drawn again, nothing posted', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const before = await text();
        await clickText(page, 'Second paragraph', 3);
        const cdp = await page.createCDPSession();
        await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
        await delay(100);
        await cdp.send('Input.insertText', { text: '漢' });
        await delay(300);
        assert.strictEqual(await text(), before, 'the text as it was');
        await settle();
        assert.strictEqual(await edits(), 0, 'no edit posted');
    });

    test('a re-sync keeps the lock; a document that comes writable unlocks the page and an edit is posted again', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        // The index changed under it: the host's new text, still read-only.
        await show(READ_ONLY_DOC.replace('Last paragraph.', 'Last paragraph, changed.'), GIT, 'changed');
        assert.strictEqual((await row()).note, 'Read-only · version from git', 'still locked');
        await clickText(page, 'Second paragraph', 3);
        await page.keyboard.type('Z');
        await settle();
        assert.strictEqual(await edits(), 0);
        // The same document writable (a setting changed back).
        await show(READ_ONLY_DOC, null, 'Last paragraph.');
        const state = await row();
        assert.strictEqual(state.note, null, 'no note');
        assert.ok(state.groups > 0, 'the tools back');
        assert.deepStrictEqual(state.actions, []);
        await clickText(page, 'Second paragraph', 3);
        await page.keyboard.type('Z');
        await settle();
        assert.ok((await (editor as EditorPage).edits()).pop()?.text.includes('SecZond paragraph'), 'typing works');
    });

    test('the properties panel: values readable, not editable; its buttons gone; a checkbox refused at it', async function () {
        this.timeout(30000);
        await open(this);
        await show(WITH_PROPERTIES);
        await page.click('.mep-properties .mep-props-toggle');
        await page.waitForSelector('.mep-prop-row', { visible: true });
        const panel = await page.$eval('.mep-properties', el => ({
            inputs: Array.from(el.querySelectorAll('input.mep-prop-input')).map(i => (i as HTMLInputElement).readOnly),
            buttons: Array.from(el.querySelectorAll('.mep-props-source, .mep-prop-remove, .mep-prop-add, .mep-prop-chip-remove, .mep-prop-chip-add, .mep-prop-source-link'))
                .filter(b => (b as HTMLElement).offsetParent !== null).length,
        }));
        assert.ok(panel.inputs.length > 0 && panel.inputs.every(r => r), `every field read-only: ${JSON.stringify(panel.inputs)}`);
        assert.strictEqual(panel.buttons, 0, 'nothing that adds, removes or opens the YAML');
        // A value field: typing into it changes nothing.
        await page.click('.mep-prop-row[data-key="title"] input.mep-prop-input');
        await page.keyboard.type('X');
        await page.keyboard.press('Enter');
        await delay(100);
        assert.strictEqual(await page.$eval('.mep-prop-row[data-key="title"] input.mep-prop-input', i => (i as HTMLInputElement).value), 'Lesson');
        // The checkbox.
        await hideHint();
        await page.click('.mep-prop-row[data-key="draft"] input[type="checkbox"]');
        await delay(100);
        assert.strictEqual(await page.$eval('.mep-prop-row[data-key="draft"] input[type="checkbox"]', i => (i as HTMLInputElement).checked), true, 'the box as the file has it');
        assert.strictEqual((await hint()).text, GIT_LOCK.refusal, 'refused at the box');
        // Shift+Delete on a row, the remove button's key: nothing removed, and no "removed" said.
        await hideHint();
        await page.focus('.mep-prop-row[data-key="title"] input.mep-prop-input');
        await page.keyboard.down('Shift');
        await page.keyboard.press('Delete');
        await page.keyboard.up('Shift');
        await delay(150);
        assert.ok(await page.$('.mep-prop-row[data-key="title"]'), 'the row stays');
        assert.deepStrictEqual(await hint(), { text: GIT_LOCK.refusal, shown: true, tone: 'refusal' }, 'the lock\'s words, not "title removed"');
        await settle();
        assert.strictEqual(await edits(), 0);
    });

    test('lock while front matter shown: the panel already open turns read-only, and editable again when the lock goes', async function () {
        this.timeout(30000);
        await open(this);
        await show(WITH_PROPERTIES, null, 'Old version');
        await page.click('.mep-properties .mep-props-toggle');
        await page.waitForSelector('.mep-prop-row', { visible: true });
        const fields = () => page.$eval('.mep-properties', el => ({
            readOnly: Array.from(el.querySelectorAll('input.mep-prop-input')).map(i => (i as HTMLInputElement).readOnly),
            buttons: Array.from(el.querySelectorAll('.mep-props-source, .mep-prop-remove, .mep-prop-add')).filter(b => (b as HTMLElement).offsetParent !== null).length,
        }));
        // The harness's page has no storage, so a panel drawn anew opens collapsed (VS Code's webview remembers it).
        const expand = async () => {
            if (await page.$('.mep-prop-row') === null) {
                await page.click('.mep-properties .mep-props-toggle');
                await page.waitForSelector('.mep-prop-row', { visible: true });
            }
        };
        const writable = await fields();
        assert.ok(writable.readOnly.length > 0 && writable.readOnly.every(r => !r), `editable before: ${JSON.stringify(writable)}`);
        assert.ok(writable.buttons > 0, 'its buttons there before');
        // The same document comes read-only (the file's settings changed): the panel shown is drawn anew, locked.
        await show(WITH_PROPERTIES, GIT, 'Old version');
        await expand();
        const locked = await fields();
        assert.ok(locked.readOnly.length > 0 && locked.readOnly.every(r => r), `every field read-only: ${JSON.stringify(locked)}`);
        assert.strictEqual(locked.buttons, 0, 'nothing that adds, removes or opens the YAML');
        await page.click('.mep-prop-row[data-key="title"] input.mep-prop-input');
        await page.keyboard.type('X');
        await page.keyboard.press('Enter');
        await delay(100);
        assert.strictEqual(await page.$eval('.mep-prop-row[data-key="title"] input.mep-prop-input', i => (i as HTMLInputElement).value), 'Lesson', 'nothing typed in');
        // Writable again: the fields take typing.
        await show(WITH_PROPERTIES, null, 'Old version');
        await expand();
        const again = await fields();
        assert.ok(again.readOnly.length > 0 && again.readOnly.every(r => !r), `editable again: ${JSON.stringify(again)}`);
        await settle();
        assert.strictEqual(await edits(), 0, 'nothing posted on the way');
    });

    test('a lock that only says other words does not draw the page anew; one that comes or goes does', async function () {
        this.timeout(30000);
        await open(this);
        await show(WITH_PROPERTIES, GIT, 'Old version');
        const tag = () => page.evaluate(() => {
            (document.querySelector('.mep-properties') as HTMLElement & { mepTag?: number }).mepTag = 1;
        });
        const same = () => page.evaluate(() => (document.querySelector('.mep-properties') as HTMLElement & { mepTag?: number }).mepTag === 1);
        await tag();
        // Still read-only, other words and no button (the file is gone): the row changes, the node views stay.
        await show(WITH_PROPERTIES, { reason: 'git', openFile: false }, 'Old version');
        assert.deepStrictEqual((await row()).actions, [], 'the row drawn for the new lock');
        assert.strictEqual(await same(), true, 'the properties panel not drawn anew');
        await show(WITH_PROPERTIES, null, 'Old version');
        assert.strictEqual(await same(), false, 'drawn anew when the lock goes');
    });

    test('a source box holding typed text when the page turns read-only: closed, what was typed on the clipboard and said', async function () {
        this.timeout(30000);
        await open(this);
        await show(READ_ONLY_DOC, null, 'Old version');
        const raw = await pointAt(page, 'raw block', 1);
        await page.mouse.click(raw.x, raw.y, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor', { timeout: 3000 });
        await page.keyboard.press('End');
        await page.keyboard.type(' typed');
        await show(READ_ONLY_DOC, GIT, 'Old version');
        await delay(200);
        assert.strictEqual(await page.$('.mep-raw-editor'), null, 'no box on a locked page');
        const copied = (await (editor as EditorPage).posted()).filter(m => m.type === 'copyText').map(m => (m as { text: string }).text);
        assert.ok(copied.some(t => t.includes('typed')), `the typing on the clipboard: ${JSON.stringify(copied)}`);
        assert.strictEqual((await hint()).text, 'Not applied — the file became read-only. Your text is on the clipboard.', 'said why: the lock, not a change outside (A1)');
        assert.strictEqual(await edits(), 0, 'nothing written');
    });

    test('a source box without typing when the page turns read-only: closed, and said why', async function () {
        this.timeout(30000);
        await open(this);
        await show(READ_ONLY_DOC, null, 'Old version');
        const raw = await pointAt(page, 'raw block', 1);
        await page.mouse.click(raw.x, raw.y, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor', { timeout: 3000 });
        await show(READ_ONLY_DOC, GIT, 'Old version');
        await delay(200);
        assert.strictEqual(await page.$('.mep-raw-editor'), null, 'no box on a locked page');
        assert.strictEqual((await hint()).text, 'Source closed — the file became read-only.');
        assert.strictEqual((await (editor as EditorPage).posted()).filter(m => m.type === 'copyText').length, 0, 'the clipboard left alone');
    });

    test('a properties field holding typed text when the page turns read-only: its typing on the clipboard and said, nothing written', async function () {
        this.timeout(30000);
        await open(this);
        await show(WITH_PROPERTIES, null, 'Old version');
        await page.click('.mep-properties .mep-props-toggle');
        await page.waitForSelector('.mep-prop-row', { visible: true });
        await page.click('.mep-prop-row[data-key="title"] input.mep-prop-input');
        await page.keyboard.press('End');
        await page.keyboard.type(' typed');
        await show(WITH_PROPERTIES, GIT, 'Old version');
        await delay(200);
        const copied = (await (editor as EditorPage).posted()).filter(m => m.type === 'copyText').map(m => (m as { text: string }).text);
        assert.deepStrictEqual(copied, ['title: Lesson typed'], 'the field\'s typing, named by its property');
        assert.strictEqual((await hint()).text, 'Not applied — the file became read-only. Your text is on the clipboard.');
        assert.strictEqual(await edits(), 0, 'nothing written');
    });

    /** A document with a date, its panel open, then `typeIn` typed, and the page turning read-only: the clipboard and the hint after. */
    const typedThenReadOnly = async (hook: Mocha.Context, typeIn: () => Promise<void>, expected: string[]) => {
        const withDate = WITH_PROPERTIES.replace('draft: true', 'draft: true\ndate: 2026-12-01');
        await open(hook);
        await show(withDate, null, 'Old version');
        await page.click('.mep-properties .mep-props-toggle');
        await page.waitForSelector('.mep-prop-row', { visible: true });
        await typeIn();
        await show(withDate, GIT, 'Old version');
        await delay(400);
        const copied = (await (editor as EditorPage).posted()).filter(m => m.type === 'copyText').map(m => (m as { text: string }).text);
        assert.deepStrictEqual(copied, expected, 'the typing on the clipboard');
        assert.strictEqual((await hint()).text, 'Not applied — the file became read-only. Your text is on the clipboard.', 'the hint stays: the old field\'s blur says nothing over it');
        assert.strictEqual(await edits(), 0, 'nothing written');
    };

    test('a date half typed when the page turns read-only: its typing on the clipboard, and the hint says so, not the date format (R1)', async function () {
        this.timeout(30000);
        await typedThenReadOnly(this, async () => {
            const date = '.mep-prop-row[data-key="date"] input.mep-prop-input';
            await page.click(date);
            await page.keyboard.press('End');
            for (let i = 0; i < 4; i++) {
                await page.keyboard.press('Backspace');
            }
            assert.strictEqual(await page.$eval(date, i => (i as HTMLInputElement).value), '2026-1');
        }, ['date: 2026-1']);
    });

    test('a tag being added when the page turns read-only: its typing on the clipboard, and the hint says so (R1)', async function () {
        this.timeout(30000);
        await typedThenReadOnly(this, async () => {
            await page.click('.mep-prop-row[data-key="tags"] .mep-prop-chip-add');
            await page.waitForSelector('.mep-prop-chip-input', { visible: true });
            await page.keyboard.type('three');
        }, ['tags: three']);
    });

    test('a properties field typed in and deleted back, and an empty new property, when the page turns read-only: nothing lost, the clipboard and the hint left alone', async function () {
        this.timeout(30000);
        await open(this);
        await show(WITH_PROPERTIES, null, 'Old version');
        await page.click('.mep-properties .mep-props-toggle');
        await page.waitForSelector('.mep-prop-row', { visible: true });
        const title = '.mep-prop-row[data-key="title"] input.mep-prop-input';
        await page.click(title);
        await page.keyboard.press('End');
        await page.keyboard.type('X');
        await page.keyboard.press('Backspace');
        assert.strictEqual(await page.$eval(title, i => (i as HTMLInputElement).value), 'Lesson');
        await show(WITH_PROPERTIES, GIT, 'Old version');
        await delay(200);
        const copies = async () => (await (editor as EditorPage).posted()).filter(m => m.type === 'copyText').length;
        assert.strictEqual(await copies(), 0, 'the clipboard left alone');
        assert.strictEqual((await hint()).shown, false, `nothing said: ${(await hint()).text}`);
        // A new property opened, nothing typed in it.
        await show(WITH_PROPERTIES, null, 'Old version');
        if (await page.$('.mep-prop-row') === null) {
            await page.click('.mep-properties .mep-props-toggle');
            await page.waitForSelector('.mep-prop-row', { visible: true });
        }
        await page.click('.mep-properties .mep-prop-add-button');
        await page.waitForSelector('[data-slot="add:name"]', { visible: true });
        await show(WITH_PROPERTIES, GIT, 'Old version');
        await delay(200);
        assert.strictEqual(await copies(), 0, 'the clipboard left alone');
        assert.strictEqual((await hint()).shown, false, `nothing said: ${(await hint()).text}`);
        assert.strictEqual(await edits(), 0);
    });

    test('any other read-only document: "VS Code can\'t save this file", no button, its own refusal', async function () {
        this.timeout(30000);
        await open(this);
        await show(READ_ONLY_DOC, { reason: 'not-writable', openFile: false });
        const state = await row();
        assert.strictEqual(state.note, 'Read-only · VS Code can\'t save this file');
        assert.deepStrictEqual(state.actions, []);
        await clickText(page, 'Second paragraph', 3);
        await page.keyboard.type('Z');
        await delay(100);
        assert.strictEqual((await hint()).text, 'Read-only — VS Code can\'t save changes to this file.');
        // A version from git whose file is gone: no button, the short refusal.
        await show(READ_ONLY_DOC, { reason: 'git', openFile: false });
        assert.deepStrictEqual((await row()).actions, []);
        await hideHint();
        await clickText(page, 'Second paragraph', 3);
        await page.keyboard.type('Z');
        await delay(100);
        assert.strictEqual((await hint()).text, 'Read-only — this is a version from git.');
    });
});

/** Long enough after a click for ProseMirror not to count the next one as its double click. */
const PM_DOUBLE = 520;
