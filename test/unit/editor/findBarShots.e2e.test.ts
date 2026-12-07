import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { EditorPage, EXTENSION_ID, MOD, SHOTS_DIR, clickText, computedColour, delay, openEditorPage } from './pageHarness';
import { contrastOf } from './refusals.e2e.test';
import { DARK_MODERN, HC_DARK, LIGHT_MODERN, Theme, applyTheme } from './themes';

/** Daniel's petrol stylesheet as `markdown.styles` loads it, read in place; the petrol cases skip without it. */
const PETROL = process.env.MEP_USER_CSS ?? path.join(os.homedir(), 'Repositories', 'Theokratie-Archiv', 'Styles.petrol.css');

/** Lesson 1A of the pioneer school, shortened (the mock-ups' text): all six highlights, a margin note, an admonition with the six on its ground. */
const LESSON = [
    '# Was erwartet dich in der Pionierdienstschule?',
    '',
    '## Jehova ist ein großer Lehrer',
    '',
    '*Jehova ist der „Große Lehrer“* (++Jes. 30:20|Gott verbirgt sich nicht, wir sehen ihn mit eigenen Augen++). Gleich nach der Erschaffung seines _erstgeborenen Sohnes_ fing er mit dem _Ausbilden_ an. __Gottes Volk__ sollte sich versammeln, bei denen **aus Gottes Gesetz** vorgelesen wurde. Auch die ~~ersten Christen~~ kamen zusammen und machten guten Gebrauch von Got*tes inspiriertem Wort*. Er gebot ==Vätern==, ihre ==Familie== zu unterrichten – wer gottesfürchtig lebt, gibt weiter, was er gelernt hat.',
    '',
    '!!! note "Zum Nachdenken"',
    '    Wende ==das Gelernte== auf dich an: **Was hat das mit mir zu tun?** ~~Welcher Grundsatz aus Gottes Wort ist gemeint?~~ *Wie kann ich meinen Dienst verbessern?* _Wie hilft mir das in der Versammlung?_ __Wie wird meine Freundschaft mit Gott noch inniger?__ ==Gottes Liebe== macht gottgefällige Menschen froh.',
    '',
    '<div class="quelle">Aus einem Quellblock: <b>Gott</b> lehrt, und Gottes Wort leitet.</div>',
    '',
].join('\n');

const slug = (theme: Theme) => theme.name.toLowerCase().replace(/\s+/g, '-');

interface Measure {
    contrast: number;
    colour: string;
    back: string;
    least: number;
    text?: string;
    /** Known and accepted below the target (Daniel, 2026-12-06: the == line without a user stylesheet, #207): measured, not held. */
    accepted?: string;
}

/**
 * What the eye sees at `el`: its colour (or `prop`'s, a border's or an
 * outline's), and the surface beneath — the backgrounds up the tree laid over
 * each other until one is opaque. `from` starts the surface at the parent: a
 * hit's frame stands on what is under the hit.
 */
function seen(page: puppeteer.Page, selector: string, prop: 'color' | 'borderTopColor' | 'outlineColor', index = 0, fromParent = false) {
    return page.evaluate((sel, p, i, parent) => {
        const el = document.querySelectorAll(sel)[i] as HTMLElement;
        const parse = (c: string): number[] => {
            const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
            if (m) {
                return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
            }
            // A colour-mix() or relative colour computes to color(srgb r g b / a), each 0–1 (the petrol stylesheet's mark grounds).
            const s = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(c);
            return s ? [Number(s[1]) * 255, Number(s[2]) * 255, Number(s[3]) * 255, s[4] === undefined ? 1 : Number(s[4])] : [0, 0, 0, 0];
        };
        const layers: number[][] = [];
        for (let e: Element | null = parent ? el.parentElement : el; e; e = e.parentElement) {
            const layer = parse(getComputedStyle(e).backgroundColor);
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
        const style = getComputedStyle(el) as unknown as Record<string, string>;
        return { colour: style[p], back: `rgb(${rgb.map(x => Math.round(x)).join(', ')})`, text: el.textContent ?? '', inMark: el.closest('mark') !== null };
    }, selector, prop, index, fromParent);
}

/** A frame laid over a source block's word (`findFrames.ts`): its border colour, and the surface under its middle — the backgrounds laid over each other. */
function framed(page: puppeteer.Page, index: number) {
    return page.evaluate(i => {
        const box = document.querySelectorAll('.mep-find-layer > .mep-find-box')[i] as HTMLElement;
        const r = box.getBoundingClientRect();
        const under = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        const parse = (c: string): number[] => {
            const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
            if (m) {
                return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
            }
            const s = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(c);
            return s ? [Number(s[1]) * 255, Number(s[2]) * 255, Number(s[3]) * 255, s[4] === undefined ? 1 : Number(s[4])] : [0, 0, 0, 0];
        };
        const layers: number[][] = [];
        for (let e: Element | null = under; e; e = e.parentElement) {
            const layer = parse(getComputedStyle(e).backgroundColor);
            if (layer[3] > 0) {
                layers.push(layer);
            }
            if (layer[3] >= 1) {
                break;
            }
        }
        let rgb = [255, 255, 255];
        for (const [red, green, blue, a] of layers.reverse()) {
            rgb = [red * a + rgb[0] * (1 - a), green * a + rgb[1] * (1 - a), blue * a + rgb[2] * (1 - a)];
        }
        return { colour: getComputedStyle(box).borderTopColor, back: `rgb(${rgb.map(x => Math.round(x)).join(', ')})`, text: under?.textContent?.slice(0, 40) ?? '' };
    }, index);
}

/**
 * The find bar and its hits in Dark Modern, Light Modern and High Contrast,
 * with Daniel's petrol stylesheet and without, wide and narrow: the count,
 * the field, "No results", Match Case on, every hit's frame against the
 * surface under it (text 4.5:1, lines 3:1). With `MEP_SHOTS_DIR` each state is
 * saved there and the measures written to `find-bar-contrast.json`.
 */
suite('Editor find bar: themes, widths and contrast (e2e)', () => {
    const measured: Record<string, Record<string, Measure>> = {};

    suiteTeardown(() => {
        if (SHOTS_DIR) {
            fs.mkdirSync(SHOTS_DIR, { recursive: true });
            fs.writeFileSync(path.join(SHOTS_DIR, 'find-bar-contrast.json'), `${JSON.stringify(measured, null, 2)}\n`);
        }
    });

    const cases: [Theme, number, boolean][] = [
        [DARK_MODERN, 1000, true], [LIGHT_MODERN, 1000, true], [HC_DARK, 1000, true],
        [DARK_MODERN, 560, true], [LIGHT_MODERN, 560, true],
        [DARK_MODERN, 380, true], [LIGHT_MODERN, 380, true],
        [DARK_MODERN, 1000, false], [LIGHT_MODERN, 1000, false], [HC_DARK, 1000, false],
    ];
    for (const [theme, width, petrol] of cases) {
        test(`${theme.name} at ${width} px${petrol ? ', Styles.petrol.css' : ', no user stylesheet'}: the bar's text and the hits' frames readable`, async function () {
            this.timeout(60000);
            if (petrol && !fs.existsSync(PETROL)) {
                this.skip();
            }
            const height = 700;
            const editor = await openEditorPage({ width, height, styles: ['markdown-extended.css', 'markdown-it-admonition.css', 'markdown-it-kbd.css'], userStyles: petrol ? [PETROL] : [] });
            if (!editor) {
                this.skip();
            }
            const page = (editor as EditorPage).page;
            const name = `find-${slug(theme)}-${width}${petrol ? '-petrol' : ''}`;
            const session = await page.createCDPSession();
            const save = async (file: string) => {
                if (SHOTS_DIR) {
                    fs.mkdirSync(SHOTS_DIR, { recursive: true });
                    // The clip is in the document's coordinates: the window as it is scrolled (a narrow page scrolls to its hit).
                    const at = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
                    const { data } = await session.send('Page.captureScreenshot', { format: 'png', clip: { ...at, width, height, scale: 1 } });
                    fs.writeFileSync(path.join(SHOTS_DIR, file), Buffer.from(data, 'base64'));
                }
            };
            // A colour with alpha (High Contrast's muted text) as it shows: laid over its surface.
            const shown = (colour: string, back: string): string => {
                const m = /rgba\(([\d.]+),\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)\)/.exec(colour);
                const b = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(back);
                if (!m || !b) {
                    return colour;
                }
                const a = Number(m[4]);
                return `rgb(${[1, 2, 3].map(k => Math.round(Number(m[k]) * a + Number(b[k]) * (1 - a))).join(', ')})`;
            };
            const ratio = (c: { colour: string; back: string }) => Number(contrastOf(shown(c.colour, c.back), c.back).toFixed(2));
            const result: Record<string, Measure> = {};
            const take = (what: string, c: { colour: string; back: string; text?: string; inMark?: boolean }, least: number) => {
                result[what] = { contrast: ratio(c), colour: c.colour, back: c.back, least, ...(c.text ? { text: c.text.slice(0, 40) } : {}), ...(!petrol && c.inMark ? { accepted: 'the == line without a user stylesheet (#207)' } : {}) };
            };
            try {
                await page.setViewport({ width, height, deviceScaleFactor: 2 });
                await applyTheme(page, theme);
                const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
                await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, LESSON, {})), version: 1, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
                await page.waitForFunction(() => document.querySelector('.ProseMirror')?.textContent?.includes('Pionierdienstschule'));
                await delay(300);
                await clickText(page, 'Pionierdienstschule');
                await page.keyboard.down(MOD);
                await page.keyboard.press('f');
                await page.keyboard.up(MOD);
                await page.$eval('.mep-find-input', el => (el as HTMLInputElement).select());
                await page.keyboard.type('Gott');
                // The current hit in the admonition, on Strong's ground (__), as the mock-ups show it.
                const index = await page.evaluate(() => Array.from(document.querySelectorAll('.mep-find-hit')).findIndex(el => el.closest('.admonition strong') !== null));
                const total = await page.$$eval('.mep-find-hit:not(.mep-find-end)', els => els.length);
                const steps = await page.evaluate(i => Array.from(document.querySelectorAll('.mep-find-hit')).slice(0, i).filter(el => !el.classList.contains('mep-find-end')).length, index);
                for (let i = 0; i < steps; i++) {
                    await page.keyboard.press('Enter');
                }
                await delay(300);
                assert.ok(total > 5, `hits drawn (${total})`);
                await save(`${name}-open.png`);
                const count = await seen(page, '.mep-find-count', 'color');
                take('count', count, 4.5);
                take('field text', await seen(page, '.mep-find-input', 'color', 0), 4.5);
                const fieldBack = (await seen(page, '.mep-find-input', 'color')).back;
                take('placeholder', { colour: computedColour(theme.variables['input-placeholderForeground']), back: fieldBack }, 4.5);
                take('field edge, focused', await seen(page, '.mep-find-field', 'borderTopColor', 0, true), 3);
                // Every frame against what is under it.
                const hits = await page.$$eval('.mep-find-hit', els => els.length);
                for (let i = 0; i < hits; i++) {
                    const hit = await seen(page, '.mep-find-hit', 'borderTopColor', i, true);
                    const current = await page.evaluate(k => document.querySelectorAll('.mep-find-hit')[k].classList.contains('mep-find-current'), i);
                    take(`hit ${i + 1}${current ? ' (current)' : ''}`, hit, 3);
                }
                // Each word framed in a source block (a box over its rendering): its frame against what is under its middle, the block on screen.
                await page.$eval('.mep-raw-block', el => el.scrollIntoView({ block: 'center' }));
                await delay(300);
                await save(`${name}-block.png`);
                const frames = await page.$$eval('.mep-find-layer > .mep-find-box', els => els.length);
                assert.ok(frames >= 2, `the source block's words framed (${frames})`);
                for (let i = 0; i < frames; i++) {
                    take(`frame in a source block ${i + 1}`, await framed(page, i), 3);
                }
                // Match Case on: its border against the bar.
                await page.keyboard.down('Alt');
                await page.keyboard.press('KeyC');
                await page.keyboard.up('Alt');
                await delay(200);
                const aa = await page.evaluate(() => Array.from(document.querySelectorAll('.mep-find-option')).findIndex(el => getComputedStyle(el).display !== 'none'));
                take('Match Case on, edge', await seen(page, '.mep-find-option', 'borderTopColor', aa, true), 3);
                take('Match Case on, icon', await seen(page, '.mep-find-option .codicon', 'color', aa), 3);
                await save(`${name}-aa.png`);
                await page.keyboard.down('Alt');
                await page.keyboard.press('KeyC');
                await page.keyboard.up('Alt');
                // No results.
                await page.$eval('.mep-find-input', el => (el as HTMLInputElement).select());
                await page.keyboard.type('Gottesdienst');
                await delay(200);
                take('No results', await seen(page, '.mep-find-count', 'color'), 4.5);
                await save(`${name}-none.png`);
                // Esc: the caret right after the hit, the bar gone.
                await page.$eval('.mep-find-input', el => (el as HTMLInputElement).select());
                await page.keyboard.type('Gott');
                for (let i = 0; i < steps; i++) {
                    await page.keyboard.press('Enter');
                }
                await page.keyboard.press('Escape');
                await delay(300);
                await save(`${name}-esc.png`);
                measured[name] = result;
                for (const [what, m] of Object.entries(result)) {
                    if (m.accepted === undefined) {
                        assert.ok(m.contrast >= m.least, `${name} ${what}: ${m.contrast}:1 (${m.colour} on ${m.back}), at least ${m.least}:1`);
                    }
                }
            } finally {
                await (editor as EditorPage).close();
            }
        });
    }
});
