import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { causeReason } from '../../../src/editor/serialize';
import { MarkdownIt } from '../../../src/@types/markdown-it';
import { EXTENSION_ID, EditorPage, MOD, clickText, closeEditorPage, delay, openEditorPage, settle } from './pageHarness';

const SECOND = 'Zweiter  Absatz mit *gelb* und __blau__.';
const SOURCE = `Ein Wort _check_ hier.\n\n${SECOND}\n`;

/**
 * #226 in the page: a letter typed right before a green word (`_check_`) was
 * saved as `X*check*` — yellow, another mark. The `_` cannot stand against a
 * letter, so the letter is refused with the reason, and the save keeps `_`;
 * the paragraph beside it is written byte for byte. Each case on a page of its
 * own, wide and narrow.
 */
suite('Editor emphasis delimiters: typing before a green word (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let md: MarkdownIt;

    const show = async (text: string, version: number) => {
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await delay(150);
    };
    const hint = () => page.$eval('.mep-hint', el => ((el as HTMLElement).hidden ? '' : el.textContent ?? ''));
    const greens = () => page.$$eval('.ProseMirror em', els => els.map(el => el.textContent));

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    for (const width of [1200, 420]) {
        test(`${width} px: X before _check_ is refused with the reason; Y at its end is saved as _checkY_, the other paragraph as it was`, async function () {
            this.timeout(30000);
            editor = await openEditorPage({ width, builtinMarkdown: false });
            if (!editor) {
                this.skip();
            }
            page = editor.page;
            md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
            await show(SOURCE, 1);

            // The caret right before `check`, after the space: the letter would carry no mark.
            await clickText(page, 'check', 0);
            await page.keyboard.type('X');
            await settle();
            assert.strictEqual(await hint(), causeReason({ kind: 'lost', noun: 'emphasis' }));
            assert.deepStrictEqual(await greens(), ['check'], 'the word is still green, and no X was typed');
            assert.ok((await editor.edits()).every(e => !e.text.includes('*check*')), 'no edit wrote the word yellow');

            // At the word's end the letter joins the mark: saved, still `_`.
            await clickText(page, 'check', 4);
            await page.keyboard.press('ArrowRight');
            await page.keyboard.type('Y');
            await settle();
            await page.keyboard.down(MOD);
            await page.keyboard.press('s');
            await page.keyboard.up(MOD);
            await settle();
            const edits = await editor.edits();
            const saved = edits[edits.length - 1];
            assert.strictEqual(saved.save, true);
            assert.strictEqual(saved.text, `Ein Wort _checkY_ hier.\n\n${SECOND}\n`);

            // The host's parse of the saved text, posted back, draws the word green again.
            await show(saved.text, 2);
            assert.deepStrictEqual(await greens(), ['checkY']);
        });
    }
});
