/**
 * Typing while the host parses the page's own text, against the real
 * workbench (`ownParse.e2e.test.ts` plays the host; here VS Code's own
 * round trip decides the timing): the properties' YAML box left with a fence
 * line in it, a source block's box left whose text the parse makes two
 * blocks, and typing at once in the text. Only with `MEP_LIVE_WS`
 * (`liveWorkbench.ts`); each test writes and takes a file of its own. A long
 * tail of paragraphs makes the host's parse take long enough for the typing
 * to be made while it is on its way.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { LIVE, VISUAL_EDITOR, Workbench, closeAll, connectWorkbench, delay, frameHint, inWorkspace, pageText, pointIn, press, until, waitFrames } from './liveWorkbench';
import { MOD } from './pageHarness';

const TAIL = Array.from({ length: 1500 }, (_, i) => `Filler paragraph ${i + 1} with a few words in it.`).join('\n\n');
const FRONT = `---\ntitle: Page\ntags: a\n---\n\nSome text.\n\n${TAIL}\n`;
const RAW = `First.\n\n<div>raw</div>\n\nLast.\n\n${TAIL}\n`;
const OUT = process.env.MEP_LIVE_OUT;

suite('Editor typing while the host parses the page\'s own text, live (e2e)', function () {
    let wb: Workbench;
    const results: Record<string, unknown> = {};
    const note = (key: string, value: unknown) => {
        results[key] = value;
        if (OUT) {
            fs.mkdirSync(OUT, { recursive: true });
            fs.writeFileSync(path.join(OUT, 'own-parse-live-results.json'), `${JSON.stringify(results, null, 2)}\n`);
        }
    };

    suiteSetup(async function () {
        this.timeout(120000);
        if (!LIVE) {
            this.skip();
        }
        await vscode.extensions.getExtension('jackdmf.markdown-extended-pro')?.activate();
        wb = await connectWorkbench();
        await closeAll();
    });

    suiteTeardown(async () => {
        if (LIVE) {
            await closeAll();
            await wb?.browser.disconnect();
        }
    });

    /** `name` written with `text` and opened in the Visual Editor: its page's frame and its document. */
    const openPage = async (name: string, text: string) => {
        const uri = inWorkspace(name);
        fs.writeFileSync(uri.fsPath, text, 'utf8');
        await vscode.commands.executeCommand('vscode.openWith', uri, VISUAL_EDITOR);
        const [frame] = await waitFrames(wb, 1);
        const doc = await vscode.workspace.openTextDocument(uri);
        await delay(1500);
        return { frame, doc };
    };

    /** The document holding `text`, within 8 s. */
    const holds = async (doc: vscode.TextDocument, text: string) => (await until(() => (doc.getText() === text ? true : undefined), 8000)) === true;

    /** A real click on the element `selector` of the frame; `dbl`, a double click near its left edge. */
    const clickIn = async (frame: Awaited<ReturnType<typeof waitFrames>>[number], selector: string, dbl = false) => {
        // In the workbench's coordinates already: puppeteer adds the frames' offsets itself.
        const box = await (await frame.waitForSelector(selector))?.boundingBox();
        assert.ok(box, selector);
        await wb.page.mouse.click(box.x + (dbl ? 10 : box.width / 2), box.y + box.height / 2, dbl ? { clickCount: 2 } : {});
        await delay(300);
    };

    /** Into the text at the end of the paragraph holding `needle` — which leaves the open box — and `typed` at once. */
    const typeAtOnce = async (frame: Awaited<ReturnType<typeof waitFrames>>[number], needle: string, typed: string) => {
        const p = await pointIn(frame, needle, 0);
        await wb.page.mouse.click(p.x, p.y);
        await press(wb, 'End');
        await wb.page.keyboard.type(typed);
    };

    for (const [what, file, open, typedInBox, needle, committed] of [
        ['the YAML box with a fence line', FRONT, '.mep-properties .mep-props-source', '\n---\n\nNew para', 'Some text.',
            FRONT.replace('tags: a\n---\n', 'tags: a\n---\n\nNew para\n---\n')],
        ['a source block\'s box whose text the parse makes two blocks', RAW, '.mep-raw-block .mep-atom-content', '\n\nNew para', 'First.',
            RAW.replace('<div>raw</div>\n', '<div>raw</div>\n\nNew para\n')],
    ] as const) {
        test(`${what} left for the text, typing at once: the typing is in the file and on the page, nothing written twice, and one Ctrl+Z takes back the typing only`, async function () {
            this.timeout(120000);
            await closeAll();
            const name = `own-${what.length}.md`;
            const { frame, doc } = await openPage(name, file);
            // The page takes the keyboard first: a webview's first click may only focus it.
            const at = await pointIn(frame, needle, 0);
            await wb.page.mouse.click(at.x, at.y);
            await delay(400);
            await clickIn(frame, open, open.includes('raw'));
            const box = open.includes('raw') ? '.mep-raw-editor' : '.mep-props-editor';
            if (OUT) {
                fs.mkdirSync(OUT, { recursive: true });
                await wb.page.screenshot({ path: path.join(OUT, `own-${what.length}-box.png`) as `${string}.png` });
            }
            await frame.waitForSelector(box, { timeout: 5000 });
            await wb.page.keyboard.type(typedInBox);
            await typeAtOnce(frame, needle, ' XYZ');
            const typed = committed.replace(needle, `${needle} XYZ`);
            const landed = await holds(doc, typed);
            await delay(1500);
            const after = { file: doc.getText().slice(0, 120), page: (await pageText(frame)).slice(0, 120), hint: await frameHint(frame) };
            note(`${what}.after`, after);
            assert.ok(landed, `the typing is in the file: ${JSON.stringify(after)}`);
            assert.ok((await pageText(frame)).includes(`${needle} XYZ`), 'and on the page');
            assert.strictEqual(doc.getText().split('New para').length, 2, 'the box\'s text once');
            assert.strictEqual(await frameHint(frame), null, 'nothing lost, nothing said');
            await press(wb, 'z', [MOD]);
            assert.ok(await holds(doc, committed), `one Ctrl+Z: the typing only: ${JSON.stringify(doc.getText().slice(0, 120))}`);
            await delay(800);
            assert.strictEqual(doc.getText(), committed, 'the box\'s commit stays');
            await closeAll();
        });
    }
});
