import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import { EditorPage, EXTENSION_ID, MOD, SHOTS_DIR, delay, hoverTip, openEditorPage } from './pageHarness';
import { contrastOf } from './refusals.e2e.test';
import { DARK_MODERN, HC_DARK, LIGHT_MODERN, LIGHT_PLUS, Theme, applyTheme } from './themes';

/** Daniel's petrol stylesheet as `markdown.styles` loads it, read in place; the petrol cases skip without it. */
const PETROL = process.env.MEP_USER_CSS ?? path.join(os.homedir(), 'Repositories', 'Theokratie-Archiv', 'Styles.petrol.css');

/** The earlier version: all six highlights, a sidenote, a paragraph to remove, a note with the six on its ground. (No `$…$` time: the page's engine reads it as math.) */
const BASE = [
    '# Planning the garden year',
    '',
    '## Spring work',
    '',
    '*Prepare the soil* early (++Note 3|loosen it first, then add compost++). After the frost we _sow the seeds_ in rows and start *planting* the beds. __The tool shed__ holds **every spare pot** we have. The ~~old fence~~ came down last autumn and ==the gate== stays open.',
    '',
    '_A paragraph about watering_ that is no longer needed.',
    '',
    'The path to the beds stays as it is.',
    '',
    '!!! note "To think about"',
    '    Check ==the plan== against the weather: **what fits this week?** ~~Which beds need rest?~~ _How much water is left?_ __Who helps on Saturday?__ ==Fresh herbs== make every meal better.',
    '',
    '## Work left for autumn',
    '',
].join('\n');

/**
 * Eight changes, seven as the mock-ups' (`mockups-find-diff`): words added, words
 * removed and `*` → `_` in the paragraph; a paragraph removed, one added; in
 * the note a change to `*` and a word added in `__`; last a heading removed,
 * which a user stylesheet colours.
 */
const CURRENT = BASE
    .replace('After the frost we _sow the seeds_ in rows and start *planting*', 'After the frost at the start of March we _sow the seeds_ and start _planting_')
    .replace('_A paragraph about watering_ that is no longer needed.', 'Mulch keeps the ground moist through the summer.')
    .replace('_How much water is left?_ __Who helps', '*How much water is left?* __Who else helps')
    .replace('## Work left for autumn\n', '');

const slug = (theme: Theme) => theme.name.toLowerCase().replace('+', ' plus').replace(/[^a-z0-9]+/g, '-');

interface Seen {
    colour: string;
    back: string;
    text: string;
    inMark: boolean;
}

interface Measure {
    contrast: number;
    colour: string;
    back: string;
    least: number;
    text?: string;
    /** Known and accepted below the target (the == line without a user stylesheet, #207, as find's frames): measured, not held. */
    accepted?: string;
}

/**
 * What the eye sees of each element `selector` finds: a colour of it (or of
 * its `pseudo`), and the surface beneath each piece of text it holds — the
 * backgrounds up the tree laid over each other until one is opaque. A line
 * drawn by an ancestor (an underline) runs over every descendant's ground,
 * so each is a pair; `under` the surface at the element's middle instead
 * (a bar beside the text).
 */
function seen(page: puppeteer.Page, selector: string, prop: string, pseudo: string | null = null, under = false): Promise<Seen[]> {
    return page.evaluate((sel, p, ps, at) => {
        const parse = (c: string): number[] => {
            const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
            if (m) {
                return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
            }
            const s = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(c);
            return s ? [Number(s[1]) * 255, Number(s[2]) * 255, Number(s[3]) * 255, s[4] === undefined ? 1 : Number(s[4])] : [0, 0, 0, 0];
        };
        const surface = (start: Element | null): string => {
            const layers: number[][] = [];
            for (let e: Element | null = start; e; e = e.parentElement) {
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
            return `rgb(${rgb.map(x => Math.round(x)).join(', ')})`;
        };
        const out: { colour: string; back: string; text: string; inMark: boolean }[] = [];
        for (const el of Array.from(document.querySelectorAll(sel))) {
            const style = getComputedStyle(el, ps) as unknown as Record<string, string>;
            let colour = style[p];
            // A dashed bar is a gradient of its colour and nothing.
            if (p === 'backgroundColor' && parse(colour)[3] === 0) {
                colour = /rgba?\([^)]*\)/.exec(style.backgroundImage)?.[0] ?? colour;
            }
            if (at) {
                const r = el.getBoundingClientRect();
                const below = document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).find(e => !e.closest('.mep-chg-layer'));
                out.push({ colour, back: surface(below ?? null), text: '', inMark: false });
                continue;
            }
            const grounds = new Set<Element>([el]);
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
                if ((n.textContent ?? '').trim() !== '' && n.parentElement) {
                    grounds.add(n.parentElement);
                }
            }
            for (const g of grounds) {
                out.push({ colour, back: surface(g), text: (g.textContent ?? '').slice(0, 40), inMark: g.closest('mark') !== null });
            }
        }
        return out;
    }, selector, prop, pseudo, under);
}

/**
 * The review mode (1B) in Dark Modern, Light Modern, Dark High Contrast and
 * Light+, with Daniel's petrol stylesheet and without, wide and narrow, as the
 * mock-ups `mockups-find-diff/diff-*` show it, current change 2: text at
 * least 4.5:1 (the row, removed words, the removed paragraph, its chip, the
 * hover), lines, bars and frames at least 3:1 against every ground they
 * stand on (the page, the note's, the six highlights'). With
 * `MEP_SHOTS_DIR` each state is saved there and the measures written to
 * `review-contrast.json`.
 */
suite('Editor review: themes, widths and contrast (e2e)', () => {
    const measured: Record<string, Record<string, Measure>> = {};

    suiteTeardown(() => {
        if (SHOTS_DIR) {
            fs.mkdirSync(SHOTS_DIR, { recursive: true });
            fs.writeFileSync(path.join(SHOTS_DIR, 'review-contrast.json'), `${JSON.stringify(measured, null, 2)}\n`);
        }
    });

    const cases: [Theme, number, boolean][] = [
        [DARK_MODERN, 1000, true], [LIGHT_MODERN, 1000, true], [HC_DARK, 1000, true],
        [DARK_MODERN, 560, true], [LIGHT_MODERN, 560, true],
        [DARK_MODERN, 380, true], [LIGHT_MODERN, 380, true],
        [DARK_MODERN, 1000, false], [LIGHT_MODERN, 1000, false], [HC_DARK, 1000, false], [LIGHT_PLUS, 1000, false],
    ];
    for (const [theme, width, petrol] of cases) {
        test(`${theme.name} at ${width} px${petrol ? ', Styles.petrol.css' : ', no user stylesheet'}: the marks, the bars and the row readable`, async function () {
            this.timeout(60000);
            if (petrol && !fs.existsSync(PETROL)) {
                this.skip();
            }
            const height = 760;
            const editor = await openEditorPage({ width, height, styles: ['markdown-extended.css', 'markdown-it-admonition.css', 'markdown-it-kbd.css'], userStyles: petrol ? [PETROL] : [] });
            if (!editor) {
                this.skip();
            }
            const page = (editor as EditorPage).page;
            const name = `review-${slug(theme)}-${width}${petrol ? '-petrol' : ''}`;
            const session = await page.createCDPSession();
            const save = async (file: string) => {
                if (SHOTS_DIR) {
                    fs.mkdirSync(SHOTS_DIR, { recursive: true });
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
            /** The least of what `found` sees, kept under `what`; `found` must hold something. */
            const take = (what: string, found: Seen[], least: number) => {
                assert.ok(found.length > 0, `${name}: nothing to measure for ${what}`);
                const held = found.filter(c => petrol || !c.inMark);
                const pool = held.length > 0 ? held : found;
                const worst = pool.reduce((w, c) => ratio(c) < ratio(w) ? c : w);
                result[what] = { contrast: ratio(worst), colour: worst.colour, back: worst.back, least, ...(worst.text ? { text: worst.text } : {}) };
                const accepted = found.filter(c => !petrol && c.inMark);
                if (accepted.length > 0) {
                    const low = accepted.reduce((w, c) => ratio(c) < ratio(w) ? c : w);
                    result[`${what} on == (no user stylesheet)`] = { contrast: ratio(low), colour: low.colour, back: low.back, least, text: low.text, accepted: 'the == line without a user stylesheet (#207)' };
                }
            };
            try {
                await page.setViewport({ width, height, deviceScaleFactor: 2 });
                await applyTheme(page, theme);
                if (petrol && width < 420) {
                    // The mock-ups' probe frame at 380 px: the petrol stylesheet keeps a 7 cm margin lane at every width, which leaves no column.
                    await page.addStyleTag({ content: ':root { --side-margin: 16px !important; } .ProseMirror :is(span.sidenote, span.right-sidebar) { display: none; }' });
                }
                const md = await buildEditorEngine(EXTENSION_ID, () => undefined);
                const json = (text: string) => parsedDocumentToJSON(parseDocument(md, text, {}));
                await (editor as EditorPage).send({ type: 'document', json: json(CURRENT), version: 1, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
                await page.waitForFunction(() => document.querySelector('.ProseMirror')?.textContent?.includes('Planning the garden'));
                await (editor as EditorPage).send({ type: 'review', base: json(BASE), label: 'garden.md (HEAD)' });
                await page.waitForSelector('.mep-chg-bar');
                await page.click('[data-lock-action="next-change"]');
                await page.mouse.move(1, height - 1);
                await delay(400);
                await page.evaluate(() => window.scrollTo(0, 0));
                await delay(200);
                await save(`${name}.png`);

                // Removed words keep a space's room after their bracket before the next word (C1): "seeds [in rows] and".
                const gap = await page.evaluate(() => {
                    const del = document.querySelector('.ProseMirror .mep-chg-del') as HTMLElement;
                    const next = del.nextSibling;
                    if (next === null || next.nodeType !== Node.TEXT_NODE || !(next.textContent ?? '').startsWith('and')) {
                        return { gap: -1, next: next?.textContent ?? null };
                    }
                    const range = document.createRange();
                    range.setStart(next, 0);
                    range.setEnd(next, 1);
                    const word = range.getBoundingClientRect();
                    // The removed words may break over lines themselves: their last line's box is the one the next word follows.
                    const lines = del.getClientRects();
                    const box = lines[lines.length - 1];
                    // The next word wrapped to the next line: the room is the bracket's margin alone.
                    const wrapped = word.top >= box.bottom - 2;
                    return { gap: wrapped ? parseFloat(getComputedStyle(del).marginRight) : word.left - box.right, next: next.textContent, wrapped };
                });
                assert.ok(gap.gap >= 3, `a space after the removed words: ${JSON.stringify(gap)}`);
                // The row: its note, Hide's words, the arrows.
                take('row: note', await seen(page, '.mep-row-lock-text', 'color'), 4.5);
                take('row: Hide changes', await seen(page, '[data-lock-action="hide-changes"] .mep-row-action-label', 'color'), 4.5);
                take('row: ↑ ↓ icons', await seen(page, '.mep-row-action-icon .codicon', 'color'), 3);
                // The marks, each against every ground under it.
                take('line: words added', await seen(page, '.ProseMirror .mep-chg-ins', 'textDecorationColor'), 3);
                take('line: formatting changed', await seen(page, '.ProseMirror .mep-chg-fmt', 'textDecorationColor'), 3);
                take('text: removed words', await seen(page, '.ProseMirror .mep-chg-del', 'color'), 4.5);
                take('bracket: removed words', await seen(page, '.ProseMirror .mep-chg-del', 'borderTopColor', '::before'), 3);
                take('text: removed paragraph', await seen(page, '.ProseMirror .mep-chg-removed p', 'color'), 4.5);
                take('text: removed heading', await seen(page, '.ProseMirror .mep-chg-removed h2', 'color'), 4.5);
                take('text: removed paragraph, its highlight', await seen(page, '.ProseMirror .mep-chg-removed :is(i, em, b, strong, s, mark)', 'color'), 4.5);
                take('chip: removed, text', await seen(page, '.ProseMirror .mep-chg-chip', 'color'), 4.5);
                take('chip: removed, edge', await seen(page, '.ProseMirror .mep-chg-chip', 'borderTopColor'), 3);
                // The bars against what is behind them.
                for (const kind of ['added', 'modified', 'removed']) {
                    take(`bar: ${kind}`, await seen(page, `.mep-chg-bar-${kind}`, 'backgroundColor', '::before', true), 3);
                }
                // The hover of the format change.
                await page.$eval('.ProseMirror .mep-chg-fmt', el => el.scrollIntoView({ block: 'center' }));
                await delay(200);
                const tip = await hoverTip(page, '.ProseMirror .mep-chg-fmt');
                assert.strictEqual(tip?.text, 'Formatting changed — was Italic (*), now Emphasis (_)');
                take('hover: text', await seen(page, '.mep-tooltip', 'color'), 4.5);
                await save(`${name}-hover.png`);
                await page.mouse.move(1, height - 1);
                // The note in the admonition: its marks on the note's ground and on the highlights'.
                await page.$eval('.ProseMirror .admonition', el => el.scrollIntoView({ block: 'center' }));
                await delay(300);
                await save(`${name}-note.png`);
                // Find open over the review: frames and lines side by side.
                if (width === 1000) {
                    await page.evaluate(() => window.scrollTo(0, 0));
                    await page.click('.ProseMirror h2');
                    await page.keyboard.down(MOD);
                    await page.keyboard.press('f');
                    await page.keyboard.up(MOD);
                    await page.waitForSelector('.mep-find-input', { visible: true });
                    await page.keyboard.type('the');
                    await delay(300);
                    await page.evaluate(() => window.scrollTo(0, 0));
                    await delay(100);
                    await save(`${name}-find.png`);
                }
                measured[name] = result;
                for (const [what, m] of Object.entries(result)) {
                    if (m.accepted === undefined) {
                        assert.ok(m.contrast >= m.least, `${name} ${what}: ${m.contrast}:1 (${m.colour} on ${m.back}${m.text ? `, "${m.text}"` : ''}), at least ${m.least}:1`);
                    }
                }
            } finally {
                await (editor as EditorPage).close();
            }
        });
    }
});
