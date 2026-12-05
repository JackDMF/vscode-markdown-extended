import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { EditorPage, EXTENSION_ID, SHOTS_DIR, clickText, delay, openEditorPage } from './pageHarness';
import type { ReadOnly } from '../../../src/editor/readOnly';
import { GIT, READ_ONLY_DOC } from './readOnly.e2e.test';
import { contrastOf } from './refusals.e2e.test';
import { DARK_MODERN, HC_DARK, LIGHT_MODERN, Theme, applyTheme } from './themes';

/**
 * A colour and the surface it stands on, as the eye sees it: the backgrounds up
 * the tree laid over each other — a hover's translucent tint over the row —
 * until one is opaque (the page's white below all).
 */
function colours(page: puppeteer.Page, selector: string) {
    return page.$eval(selector, el => {
        const parse = (c: string): number[] => {
            const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
            return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : [0, 0, 0, 0];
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
        return { colour: getComputedStyle(el).color, back: `rgb(${rgb.map(x => Math.round(x)).join(', ')})`, text: el.textContent ?? '' };
    });
}

const slug = (theme: Theme) => theme.name.toLowerCase().replace(/\s+/g, '-');

/**
 * The read-only page (#190) in Dark Modern, Light Modern and High Contrast,
 * 800 px wide (the most a shot of the Linux window holds) and narrow: the row's note, "Open file" at rest and under the pointer,
 * and the refusal at the caret, each measured against its own surface (text
 * at least 4.5:1). Each case on a page of its own. With `MEP_SHOTS_DIR` the
 * page is saved as it stands and the measures written to `readonly-contrast.json`.
 */
suite('Editor read-only: themes, widths and contrast (e2e)', () => {
    const measured: Record<string, unknown> = {};

    suiteTeardown(() => {
        if (SHOTS_DIR) {
            fs.mkdirSync(SHOTS_DIR, { recursive: true });
            fs.writeFileSync(path.join(SHOTS_DIR, 'readonly-contrast.json'), `${JSON.stringify(measured, null, 2)}\n`);
        }
    });

    const OTHER: ReadOnly = { reason: 'not-writable', openFile: false };
    const cases: [Theme, number, ReadOnly][] = [
        [DARK_MODERN, 800, GIT], [DARK_MODERN, 560, GIT], [DARK_MODERN, 380, GIT],
        [LIGHT_MODERN, 800, GIT], [LIGHT_MODERN, 560, GIT], [LIGHT_MODERN, 380, GIT],
        [HC_DARK, 800, GIT],
        [DARK_MODERN, 380, OTHER], [LIGHT_MODERN, 380, OTHER],
    ];
    for (const [theme, width, readOnly] of cases) {
        const git = readOnly.reason === 'git';
        test(`${theme.name} at ${width} px, ${git ? 'a version from git' : 'any other read-only document'}: the note${git ? ', "Open file"' : ''} and the refusal readable`, async function () {
            this.timeout(40000);
            const editor = await openEditorPage({ width, height: 520, styles: ['markdown-extended.css'] });
            if (!editor) {
                this.skip();
            }
            const page = (editor as EditorPage).page;
            const name = `readonly-${git ? '' : 'other-'}${slug(theme)}-${width}`;
            // The page as wide as laid out: on Linux the harness overrides the metrics only, a Puppeteer shot is the
            // window's 800 × 600, and one clipped by Puppeteer lays the page out anew; asked of the browser itself, neither.
            const session = await page.createCDPSession();
            const save = async (file: string) => {
                if (SHOTS_DIR) {
                    const { data } = await session.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height: 520, scale: 1 } });
                    fs.writeFileSync(path.join(SHOTS_DIR, file), Buffer.from(data, 'base64'));
                }
            };
            const ratio = (c: { colour: string; back: string }) => Number(contrastOf(c.colour, c.back).toFixed(2));
            try {
                await applyTheme(page, theme);
                const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
                await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, READ_ONLY_DOC, {})), version: 1, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE, readOnly });
                await page.waitForFunction(() => document.querySelector('.ProseMirror')?.textContent?.includes('Old version'));
                await delay(300);
                const note = await colours(page, '.mep-row-lock-text');
                // Text 4.5:1; the codicon, a graphic, 3:1 (WCAG 1.4.11).
                const result: Record<string, { contrast: number; colour: string; back: string; text?: string; least: number }> = {
                    note: { text: note.text, contrast: ratio(note), colour: note.colour, back: note.back, least: 4.5 },
                };
                await save(`${name}.png`);
                if (git) {
                    const button = await colours(page, '[data-lock-action="open-file"]');
                    const icon = await colours(page, '[data-lock-action="open-file"] .codicon');
                    await page.hover('[data-lock-action="open-file"]');
                    await delay(700);
                    const hovered = await colours(page, '[data-lock-action="open-file"]');
                    const hoveredIcon = await colours(page, '[data-lock-action="open-file"] .codicon');
                    await save(`${name}-hover.png`);
                    result.openFile = { text: button.text, contrast: ratio(button), colour: button.colour, back: button.back, least: 4.5 };
                    result.openFileIcon = { contrast: ratio(icon), colour: icon.colour, back: icon.back, least: 3 };
                    result.openFileHover = { contrast: ratio(hovered), colour: hovered.colour, back: hovered.back, least: 4.5 };
                    result.openFileHoverIcon = { contrast: ratio(hoveredIcon), colour: hoveredIcon.colour, back: hoveredIcon.back, least: 3 };
                    await page.mouse.move(2, 300);
                }
                await clickText(page, 'Second paragraph', 3);
                await page.keyboard.type('Z');
                await page.waitForSelector('.mep-hint:not([hidden])', { timeout: 2000 });
                await delay(200);
                const refusal = await colours(page, '.mep-hint');
                await save(`${name}-refusal.png`);
                result.refusal = { text: refusal.text, contrast: ratio(refusal), colour: refusal.colour, back: refusal.back, least: 4.5 };
                measured[name] = result;
                for (const [what, m] of Object.entries(result)) {
                    assert.ok(m.contrast >= m.least, `${name} ${what}: ${m.contrast}:1 (${m.colour} on ${m.back}), at least ${m.least}:1`);
                }
            } finally {
                await (editor as EditorPage).close();
            }
        });
    }
});
