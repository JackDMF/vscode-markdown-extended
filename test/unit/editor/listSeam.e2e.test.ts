import * as assert from 'assert';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { clickText, closeEditorPage, delay, EditorPage, EXTENSION_ID, MOD, openEditorPage, settle } from './pageHarness';

/**
 * A list with wide markers edited on the page, saved, and the file opened again
 * (#244): the quote after it, indented by less than the list's text was, is
 * still the list's neighbour and not in its last item; and where indented code
 * stands there, the edit is refused with the hint and nothing is sent.
 */
suite('Editor list seam: an indented block after a list with wide markers (e2e)', () => {
    let editor: EditorPage | undefined;

    const show = async (text: string, version: number) => {
        const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await delay(150);
    };
    /** The page's top-level blocks, and how many quotes stand in a list. */
    const blocks = () => (editor as EditorPage).page.evaluate(() => ({
        top: Array.from(document.querySelectorAll('.ProseMirror > *')).filter(el => /^(UL|OL|BLOCKQUOTE|P|PRE)$/.test(el.tagName)).map(el => el.tagName),
        inList: document.querySelectorAll('.ProseMirror li blockquote').length,
    }));

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    test('typing and Enter in the list, saved and opened again: the quote stays after the list, and typing goes on', async function () {
        this.timeout(30000);
        editor = await openEditorPage();
        if (!editor) {
            this.skip();
        }
        const { page } = editor;
        await show('*   One item\n*   Last item\n\n  > A quote\n  > goes on.\n\nEnd.\n', 1);
        const before = await blocks();
        assert.deepStrictEqual(before, { top: ['UL', 'BLOCKQUOTE', 'P'], inList: 0 });
        await clickText(page, 'Last item');
        await page.keyboard.press('End');
        await page.keyboard.type(' more');
        await page.keyboard.press('Enter');
        await page.keyboard.type('New');
        await page.keyboard.down(MOD);
        await page.keyboard.press('s');
        await page.keyboard.up(MOD);
        await settle();
        const sent = (await editor.edits()).pop()?.text;
        assert.strictEqual(sent, '* One item\n* Last item more\n* New\n\n> A quote\n> goes on.\n\nEnd.\n');
        await closeEditorPage(this, editor);

        editor = await openEditorPage();
        assert.ok(editor);
        await show(sent, 1);
        assert.deepStrictEqual(await blocks(), before);
        await clickText(editor.page, 'New');
        await editor.page.keyboard.press('End');
        await editor.page.keyboard.type('er');
        await settle();
        assert.strictEqual((await editor.edits()).pop()?.text, sent.replace('New', 'Newer'));
    });

    test('indented code there: typing in the list is refused with the hint, and the file stays as it is', async function () {
        this.timeout(30000);
        editor = await openEditorPage();
        if (!editor) {
            this.skip();
        }
        await show('*    Only item\n\n    code\n\nEnd.\n', 1);
        await clickText(editor.page, 'Only item');
        await editor.page.keyboard.press('End');
        await editor.page.keyboard.type('x');
        const hint = await editor.page.$eval('.mep-hint', el => ({ text: el.textContent ?? '', shown: !(el as HTMLElement).hidden }));
        assert.ok(hint.shown && hint.text.includes('would move to another place'), JSON.stringify(hint));
        await settle();
        assert.deepStrictEqual(await editor.edits(), []);
        assert.deepStrictEqual((await blocks()).top, ['UL', 'PRE', 'P']);
    });
});
