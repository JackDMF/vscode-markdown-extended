import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import type { WebviewMessage } from '../../../src/editor/protocol';
import { readOnlyLock } from '../../../src/editor/readOnly';
import type { ReadOnly } from '../../../src/editor/readOnly';
import { REVIEW_REFUSAL, REVIEW_UNREADABLE } from '../../../src/editor/review';
import { contrastOf } from './refusals.e2e.test';
import { DARK_MODERN, LIGHT_MODERN, applyTheme } from './themes';
import { EditorPage, EXTENSION_ID, MOD, PM_MULTI_CLICK_MS, closeEditorPage, clickText, delay, editCommand, hoverTip, openEditorPage, pointAt, settle, shot } from './pageHarness';

/** The earlier version: a paragraph, a lock, a paragraph to be removed, a note, a source block, a last line. */
export const BASE = [
    '# Garden notes',
    '',
    'Water the plants every morning and *check* the leaves on the left side.',
    '',
    'The shed needs a new lock before the winter.',
    '',
    '_This whole paragraph goes away_ with its words.',
    '',
    'A note[^1] stays here.',
    '',
    '<div>raw block one</div>',
    '',
    'Last line stays.',
    '',
    '[^1]: The note text.',
    '',
].join('\n');

/**
 * The page's text, seven changes against `BASE` (`diffDocs`): 1 words added
 * ("in the big pots"), 2 `*check*` → `_check_`, 3 words removed ("on the left
 * side"), 4 the `_This whole paragraph_` paragraph removed, 5 a paragraph
 * added, 6 the source block changed, 7 words added in bold ("and grows").
 */
export const CURRENT = [
    '# Garden notes',
    '',
    'Water the plants in the big pots every morning and _check_ the leaves.',
    '',
    'The shed needs a new lock before the winter.',
    '',
    'A note[^1] stays here.',
    '',
    'Fresh lines arrive below it.',
    '',
    '<div>raw block two</div>',
    '',
    'Last line stays and **grows**.',
    '',
    '[^1]: The note text.',
    '',
].join('\n');

export const LABEL = 'garden.md (HEAD)';

const GIT: ReadOnly = { reason: 'git', openFile: true };

/** The status a step says: `Change 2 of 7: Formatting changed — was Italic (*), now Emphasis (_)`. */
const FORMATTING = 'Formatting changed — was Italic (*), now Emphasis (_)';

/**
 * The review mode in the page (1B, cut 2), in the real bundle, driven as the
 * host will drive it: a `document`, then `review` with the earlier version.
 * The marks and bars, what of them never reaches the document, stepping,
 * leaving, the states around entering, the row in three widths. Each case on
 * a page of its own.
 */
suite('Editor review: the page (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;
    let md: Awaited<ReturnType<typeof buildEditorEngine>> | undefined;

    const open = async (hook: Mocha.Context, width = 1200, height = 800) => {
        editor = await openEditorPage({ width, height, styles: ['markdown-extended.css'] });
        if (!editor) {
            hook.skip();
        }
        page = (editor as EditorPage).page;
        version = 0;
    };

    const json = async (text: string) => {
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        return parsedDocumentToJSON(parseDocument(md, text, {}));
    };

    /** The host's document of `text`, read-only where `readOnly` says so. */
    const show = async (text = CURRENT, readOnly?: ReadOnly, marker = 'Garden notes') => {
        version++;
        await (editor as EditorPage).send({ type: 'document', json: await json(text), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE, readOnly });
        await page.waitForFunction(m => document.querySelector('.ProseMirror')?.textContent?.includes(m), {}, marker);
        await delay(150);
    };

    /** The host's `review` against `base`. */
    const review = async (base = BASE, label = LABEL) => {
        await (editor as EditorPage).send({ type: 'review', base: await json(base), label });
        await delay(200);
    };

    /** The page as `show` then `review` leave it, `width` wide. */
    const reviewing = async (hook: Mocha.Context, width = 1200, height = 800) => {
        await open(hook, width, height);
        await show();
        await review();
    };

    const posted = async (): Promise<WebviewMessage[]> => (editor as EditorPage).posted();
    const ofType = async <T extends WebviewMessage['type']>(type: T) => (await posted()).filter((m): m is Extract<WebviewMessage, { type: T }> => m.type === type);
    const edits = async () => ofType('edit');
    const text = () => page.$eval('.ProseMirror', el => el.textContent ?? '');
    const hint = () => page.$eval('.mep-hint', el => ({ text: el.textContent ?? '', shown: !(el as HTMLElement).hidden, tone: (el as HTMLElement).dataset.tone ?? '' }));
    const hideHint = () => page.evaluate(() => {
        const el = document.querySelector('.mep-hint') as HTMLElement | null;
        if (el) {
            el.hidden = true;
        }
    });
    const live = async () => {
        await delay(80);
        return page.$eval('.mep-editor > .mep-live', el => el.textContent ?? '');
    };
    /** The text of the block the caret is in, `|` the caret. */
    const caret = () => page.evaluate(() => {
        const s = window.getSelection();
        const node = s?.focusNode;
        if (!s || !node) {
            return '';
        }
        const el = node.nodeType === 1 ? node as Element : node.parentElement;
        const block = el?.closest('p, h1, h2, li') ?? el;
        if (!block) {
            return '';
        }
        const range = document.createRange();
        range.setStart(block, 0);
        range.setEnd(node, s.focusOffset);
        const before = range.toString();
        return `${before}|${(block.textContent ?? '').slice(before.length)}`;
    });
    const key = async (k: puppeteer.KeyInput, ...mods: puppeteer.KeyInput[]) => {
        for (const m of mods) {
            await page.keyboard.down(m);
        }
        await page.keyboard.press(k);
        for (const m of [...mods].reverse()) {
            await page.keyboard.up(m);
        }
        await delay(120);
    };

    /** The formatting row as a person sees it: the note, the lock's buttons (an icon's by its name), the tools, Export. */
    const row = () => page.$eval('.mep-toolbar', bar => {
        const visible = (el: Element | null) => el !== null && (el as HTMLElement).offsetParent !== null && el.getBoundingClientRect().width > 0;
        const note = bar.querySelector('.mep-row-lock-text');
        const rowBox = bar.getBoundingClientRect();
        return {
            note: visible(note) ? note?.textContent ?? '' : null,
            actions: Array.from(bar.querySelectorAll('.mep-row-lock-actions [data-lock-action]')).filter(visible)
                .map(el => el.classList.contains('mep-row-action-icon') ? `[${el.getAttribute('aria-label')}]` : el.textContent),
            groups: Array.from(bar.querySelectorAll(':scope > .mep-row-group')).filter(visible).length,
            description: bar.getAttribute('aria-description'),
            overflow: Array.from(bar.querySelectorAll(':scope > *')).filter(visible).some(el => el.getBoundingClientRect().right > rowBox.right + 0.5),
            noteCut: note !== null && (note as HTMLElement).scrollWidth > (note as HTMLElement).clientWidth + 1,
        };
    });
    /** The host's step, as the keys and the palette send it. */
    const step = async (direction: 1 | -1) => {
        await (editor as EditorPage).send({ type: 'reviewStep', direction });
        await delay(150);
    };
    const press = async (id: string) => {
        await page.click(`[data-lock-action="${id}"]`);
        await delay(150);
    };

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    test('the marks: words added underlined, the format change dotted, removed words and the removed paragraph drawn muted, the source block framed', async function () {
        this.timeout(30000);
        await reviewing(this);
        const marks = await page.evaluate(() => {
            const all = (sel: string) => Array.from(document.querySelectorAll(sel));
            const style = (el: Element) => getComputedStyle(el);
            return {
                review: document.querySelector('.mep-review .ProseMirror') !== null,
                // One change across a mark's edge is drawn in pieces (`and ` + `grows`): joined by its index.
                ins: Object.values(all('.ProseMirror .mep-chg-ins').reduce<Record<string, string>>((acc, el) => {
                    const i = (el as HTMLElement).dataset.chg ?? '';
                    acc[i] = (acc[i] ?? '') + (el.textContent ?? '');
                    return acc;
                }, {})),
                insLine: [...new Set(all('.ProseMirror .mep-chg-ins').map(el => `${style(el).textDecorationLine} ${style(el).textDecorationStyle}`))],
                fmt: all('.ProseMirror .mep-chg-fmt').map(el => `${el.textContent} ${style(el).textDecorationStyle}`),
                del: all('.ProseMirror .mep-chg-del').map(el => ({ text: el.textContent, line: style(el).textDecorationLine, editable: (el.closest('[contenteditable="false"]') !== null), hidden: el.closest('[aria-hidden="true"]') !== null })),
                removed: all('.ProseMirror .mep-chg-removed').map(el => ({ text: el.textContent, chip: el.querySelector('.mep-chg-chip') !== null })),
                added: all('.ProseMirror .mep-chg-added').map(el => el.textContent),
                source: all('.ProseMirror .mep-chg-frame.mep-chg-source').map(el => el.textContent?.trim()),
                described: all('.ProseMirror [data-chg][aria-description]').map(el => el.getAttribute('aria-description')),
            };
        });
        assert.ok(marks.review, 'the mount carries mep-review');
        assert.deepStrictEqual(marks.ins, ['in the big pots', 'and grows']);
        assert.deepStrictEqual(marks.insLine, ['underline solid']);
        assert.deepStrictEqual(marks.fmt, ['check dotted']);
        assert.strictEqual(marks.del.length, 1);
        assert.strictEqual(marks.del[0].text?.trim(), 'on the left side');
        assert.strictEqual(marks.del[0].line, 'none', 'not struck through');
        assert.ok(marks.del[0].editable && marks.del[0].hidden, 'a widget: not editable, hidden from a screen reader');
        assert.deepStrictEqual(marks.removed, [{ text: 'This whole paragraph goes away with its words.', chip: true }]);
        assert.deepStrictEqual(marks.added, ['Fresh lines arrive below it.']);
        assert.strictEqual(marks.source.length, 1, 'the source block framed');
        assert.ok(marks.described.includes(FORMATTING), `each mark says its words: ${JSON.stringify(marks.described)}`);
        assert.deepStrictEqual((await row()).note, 'Change 1 of 7');
    });

    test('what was removed is no part of the document: not copied, not found, not written; nothing posted while shown', async function () {
        this.timeout(30000);
        await reviewing(this);
        await page.evaluate(() => {
            const w = window as unknown as { clipped: string[] };
            w.clipped = [];
            document.addEventListener('copy', e => w.clipped.push((e as ClipboardEvent).clipboardData?.getData('text/plain') ?? ''));
        });
        await clickText(page, 'The shed', 2);
        await key('a', MOD);
        await page.keyboard.down(MOD);
        await page.keyboard.press('c', editCommand('c'));
        await page.keyboard.up(MOD);
        await delay(150);
        const clipped = await page.evaluate(() => (window as unknown as { clipped: string[] }).clipped);
        assert.ok(clipped.length > 0 && clipped.some(c => c.includes('in the big pots')), `copied: ${JSON.stringify(clipped)}`);
        assert.ok(!clipped.some(c => c.includes('left side') || c.includes('goes away') || c.includes('raw block one')), `nothing removed copied: ${JSON.stringify(clipped)}`);
        // Find: a word only in removed text has no hits; the count is the current text's.
        await key('f', MOD);
        await page.waitForSelector('.mep-find-input', { visible: true });
        for (const [needle, count] of [['left side', /^No results$/], ['goes away', /^No results$/], ['stays', / of 2$/]] as const) {
            await page.$eval('.mep-find-input', el => (el as HTMLInputElement).select());
            await page.keyboard.type(needle);
            await delay(200);
            const shown = await page.$$eval('.mep-find-count > *', els => els.filter(e => getComputedStyle(e).display !== 'none').map(e => e.textContent).join(''));
            assert.match(shown, count, `find "${needle}"`);
        }
        await settle();
        assert.deepStrictEqual(await edits(), [], 'no edit posted while the changes are shown');
        // Written: after Hide, one letter typed sends the text — without a removed word in it.
        await key('Escape');
        await press('hide-changes');
        await page.keyboard.type('Z');
        await settle();
        const sent = await edits();
        assert.strictEqual(sent.length, 1);
        assert.ok(!/left side|goes away|raw block one/.test(sent[0].text), `the file holds the current text only: ${sent[0].text}`);
        assert.ok(sent[0].text.includes('Fresh lines arrive below it.'));
    });

    test('the bars: one per changed block inside the column\'s left edge, removed dashed, the current one 5 px and moving with the steps', async function () {
        this.timeout(30000);
        await reviewing(this);
        const bars = () => page.evaluate(() => Array.from(document.querySelectorAll('.mep-chg-layer > .mep-chg-bar')).map(el => {
            const r = el.getBoundingClientRect();
            const line = getComputedStyle(el, '::before');
            return {
                kind: ['added', 'modified', 'removed'].find(k => el.classList.contains(`mep-chg-bar-${k}`)),
                current: el.classList.contains('mep-chg-bar-current'),
                line: line.width,
                dashed: line.backgroundImage.startsWith('repeating-linear-gradient'),
                top: Math.round(r.top),
                left: Math.round(r.left),
                height: Math.round(r.height),
            };
        }).sort((a, b) => a.top - b.top));
        const drawn = await bars();
        // A paragraph that stays, with words added, removed or formatted, is changed; one gone is removed; one new is added (as VS Code's gutter).
        assert.deepStrictEqual(drawn.map(b => b.kind), ['modified', 'removed', 'added', 'modified', 'modified']);
        assert.deepStrictEqual(drawn.map(b => b.current), [true, false, false, false, false]);
        assert.deepStrictEqual(drawn.map(b => b.line), ['5px', '3px', '3px', '3px', '3px']);
        assert.deepStrictEqual(drawn.map(b => b.dashed), [false, true, false, false, false]);
        assert.ok(drawn.every(b => b.height > 8), `each as tall as its block: ${JSON.stringify(drawn)}`);
        // Inside the column, left of its text: the text moved in by the strip.
        const textLeft = await page.$eval('.ProseMirror p', el => el.getBoundingClientRect().left);
        assert.ok(drawn.every(b => b.left + 12 <= textLeft + 0.5 && b.left >= textLeft - 13), `in the 12 px strip before the text at ${textLeft}: ${JSON.stringify(drawn.map(b => b.left))}`);
        // Change 4, the removed paragraph: its bar is the current one.
        for (let i = 0; i < 3; i++) {
            await press('next-change');
        }
        assert.deepStrictEqual((await bars()).map(b => b.current), [false, true, false, false, false]);
        // A narrower window: the bars measured again beside their blocks.
        await page.setViewport({ width: 700, height: 800 });
        await delay(300);
        const narrow = await bars();
        const narrowLeft = await page.$eval('.ProseMirror p', el => el.getBoundingClientRect().left);
        assert.strictEqual(narrow.length, 5);
        assert.ok(narrow.every(b => b.left + 12 <= narrowLeft + 0.5), `still before the text: ${JSON.stringify(narrow)}`);
        // Find's bar opening moves the column down: the bars go with it.
        await key('f', MOD);
        await page.waitForSelector('.mep-find-input', { visible: true });
        await delay(300);
        const paragraphTop = await page.$eval('.ProseMirror p', el => Math.round(el.getBoundingClientRect().top));
        const withFind = await bars();
        assert.ok(Math.abs(withFind[0].top - paragraphTop) <= 2, `the first bar beside its paragraph: ${withFind[0].top} and ${paragraphTop}`);
        await key('Escape');
        // Hide: no bar, no strip.
        await press('hide-changes');
        assert.strictEqual(await page.$$eval('.mep-chg-bar', els => els.length), 0);
        assert.strictEqual(await page.$('.mep-review'), null);
    });

    test('the removed paragraph keeps its highlight\'s colour; a note in removed words reads "reference (note text)" inline', async function () {
        this.timeout(30000);
        await open(this);
        await page.addStyleTag({ content: '.ProseMirror em { background-color: rgb(10, 120, 60); }' });
        const base = ['# Notes', '', 'Read the line ++page 4|a short remark++ once more today.', '', 'First _kept_ words.', '', '_Gone_ with the old words.', '', 'Second line.', ''].join('\n');
        const current = ['# Notes', '', 'Read the line once more today.', '', 'First _kept_ words.', '', 'Second line.', ''].join('\n');
        await show(current, undefined, 'Read the line');
        await review(base);
        const drawn = await page.evaluate(() => {
            const note = document.querySelector('.ProseMirror .mep-chg-del .mep-chg-note') as HTMLElement | null;
            const removedEm = document.querySelector('.ProseMirror .mep-chg-removed em');
            const liveEm = Array.from(document.querySelectorAll('.ProseMirror em')).find(el => el.closest('.mep-chg-removed') === null);
            return {
                note: note?.textContent ?? null,
                noteFloat: note ? getComputedStyle(note).float : null,
                noteInline: note ? getComputedStyle(note).display : null,
                marginNotes: document.querySelectorAll('.ProseMirror .mep-chg-del .sidenote, .ProseMirror .mep-chg-del [class*="sidenote"]').length,
                removedEm: removedEm ? getComputedStyle(removedEm).backgroundColor : null,
                liveEm: liveEm ? getComputedStyle(liveEm).backgroundColor : null,
            };
        });
        assert.strictEqual(drawn.note, 'page 4 (a short remark)');
        assert.strictEqual(drawn.noteFloat, 'none');
        assert.strictEqual(drawn.noteInline, 'inline');
        assert.strictEqual(drawn.marginNotes, 0, 'never the classes a stylesheet puts in the margin');
        assert.strictEqual(drawn.removedEm, 'rgb(10, 120, 60)');
        assert.strictEqual(drawn.removedEm, drawn.liveEm);
    });

    test('removed headings, paragraphs, list items and quotes are muted where a user stylesheet colours them; the marks in them keep their colours', async function () {
        this.timeout(30000);
        await open(this);
        await page.addStyleTag({ content: 'h2, p, li, blockquote { color: rgb(200, 0, 0); } :is(h2, p) > em { color: rgb(10, 120, 60); }' });
        const kept = '# Notes\n\nFirst words stay.\n\n## Kept\n';
        await show(kept, undefined, 'First words');
        await review(`${kept}\n## Gone _with_ it\n\nOld _words_ go.\n\n- An item\n\n> A quote\n`);
        const colours = await page.evaluate(() => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--vscode-descriptionForeground, GrayText)';
            document.querySelector('.ProseMirror')?.parentElement?.append(probe);
            const muted = getComputedStyle(probe).color;
            probe.remove();
            const of = (selector: string) => Array.from(document.querySelectorAll(`.ProseMirror .mep-chg-removed ${selector}`), el => {
                const colour = getComputedStyle(el).color;
                return colour === muted ? 'muted' : colour;
            });
            return { h2: of('h2'), p: of('p'), li: of('li'), quote: of('blockquote'), em: of('em'), live: getComputedStyle(document.querySelector('.ProseMirror > h2') as Element).color };
        });
        assert.deepStrictEqual(colours, {
            h2: ['muted'], p: ['muted', 'muted', 'muted'], li: ['muted'], quote: ['muted'],
            em: ['rgb(10, 120, 60)', 'rgb(10, 120, 60)'], live: 'rgb(200, 0, 0)',
        });
    });

    test('removed words keep a space\'s room where the earlier text had a space: before punctuation none after, mid-sentence on both sides, at a start none before', async function () {
        this.timeout(30000);
        await open(this);
        const doc = (...paragraphs: string[]) => ['# Gaps', ...paragraphs, ''].join('\n\n');
        await show(doc('Check the leaves.', 'Sow the seeds and wait.', 'Three is bold.', 'open the gate.'), undefined, 'Gaps');
        await review(doc('Check the leaves on the left side.', 'Sow the seeds in rows and wait.', 'Three is plain.', 'Now open the gate.'));
        await shot(page, 'review-gaps.png');
        const gaps = await page.evaluate(() => Array.from(document.querySelectorAll('.ProseMirror .mep-chg-del')).map(del => {
            const block = del.closest('p') as HTMLElement;
            const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
            let before: number | null = null;
            let after: number | null = null;
            const lines = del.getClientRects();
            // The nearest visible character on each side of the bracket.
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
                if (del.contains(n)) {
                    continue;
                }
                const isBefore = (del.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
                const text = n.textContent ?? '';
                for (let i = 0; i < text.length; i++) {
                    if (text[i].trim() === '') {
                        continue;
                    }
                    const range = document.createRange();
                    range.setStart(n, i);
                    range.setEnd(n, i + 1);
                    const r = range.getBoundingClientRect();
                    if (isBefore) {
                        before = lines[0].left - r.right;
                    } else if (after === null) {
                        after = r.left - lines[lines.length - 1].right;
                    }
                }
            }
            const room = (px: number | null) => (px === null ? 'edge' : px < 1.5 ? 'none' : px <= 7 ? 'space' : `${px} px`);
            return `${room(before)} [${del.textContent}] ${room(after)}`;
        }));
        assert.deepStrictEqual(gaps, ['space [on the left side] none', 'space [in rows] space', 'space [plain] space', 'edge [Now] space']);
    });

    test('a removed line break is drawn as ↵ in its bracket, not as an empty one; the sign is muted like the words, 4.5:1 in Dark and Light (R2)', async function () {
        this.timeout(30000);
        await open(this);
        const doc = (...paragraphs: string[]) => ['# Breaks', ...paragraphs, ''].join('\n\n');
        await show(doc('First line second line.', 'Alpha beta gamma.'), undefined, 'Breaks');
        await review(doc('First line\\\nsecond line.', 'Alpha\\\nbeta then\\\ngamma.'));
        const drawn = await page.evaluate(() => Array.from(document.querySelectorAll('.ProseMirror .mep-chg-del')).map(del => ({
            text: del.textContent,
            brs: del.querySelectorAll('br').length,
            signs: del.querySelectorAll('.mep-chg-br').length,
            ariaHidden: del.getAttribute('aria-hidden'),
            tip: (del as HTMLElement).dataset.chgTitle,
            lines: del.getClientRects().length,
        })));
        assert.ok(drawn.length >= 2, JSON.stringify(drawn));
        assert.ok(drawn.every(d => d.brs === 0 && d.signs >= 1 && d.ariaHidden === 'true' && d.tip !== undefined && d.lines === 1), JSON.stringify(drawn));
        assert.strictEqual(drawn[0].text, '\u21B5', 'a break alone: the sign in the bracket');
        assert.ok(drawn.some(d => (d.text ?? '').includes('then')), 'a break among words stays one bracket on one line');
        assert.strictEqual((await page.evaluate(() => document.querySelector('.ProseMirror')?.textContent ?? '')).includes('\u21B5'), true);
        for (const theme of [DARK_MODERN, LIGHT_MODERN]) {
            await applyTheme(page, theme);
            await delay(100);
            const m = await page.evaluate(() => {
                const sign = document.querySelector('.ProseMirror .mep-chg-br') as HTMLElement;
                const rgb = (c: string): number[] => {
                    const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(c);
                    if (m) {
                        return m.slice(1).filter(x => x !== undefined).map(Number);
                    }
                    const q = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(c);
                    return q ? [Number(q[1]) * 255, Number(q[2]) * 255, Number(q[3]) * 255, ...(q[4] === undefined ? [] : [Number(q[4])])] : [];
                };
                let back = [255, 255, 255];
                const layers: number[][] = [];
                for (let e: Element | null = sign; e; e = e.parentElement) {
                    const l = rgb(getComputedStyle(e).backgroundColor);
                    if (l.length > 0 && (l[3] ?? 1) > 0) {
                        layers.push(l);
                    }
                    if (l.length > 0 && (l[3] ?? 1) >= 1) {
                        break;
                    }
                }
                for (const [r, g, b, a = 1] of layers.reverse()) {
                    back = [r * a + back[0] * (1 - a), g * a + back[1] * (1 - a), b * a + back[2] * (1 - a)];
                }
                const [r, g, b, a = 1] = rgb(getComputedStyle(sign).color);
                const text = [r * a + back[0] * (1 - a), g * a + back[1] * (1 - a), b * a + back[2] * (1 - a)];
                const css = (c: number[]) => `rgb(${c.map(x => Math.round(x)).join(', ')})`;
                const words = getComputedStyle(sign.parentElement as Element).color;
                return { text: css(text), back: css(back), same: getComputedStyle(sign).color === words };
            });
            const ratio = contrastOf(m.text, m.back);
            console.log(`R2 contrast ${theme.name}: ${ratio.toFixed(2)}:1 (${m.text} on ${m.back})`);
            assert.ok(m.same, 'the sign has the words\' colour');
            assert.ok(ratio >= 4.5, `${theme.name}: ${ratio.toFixed(2)}:1`);
            await shot(page, `review-break-${theme.name.toLowerCase().replace(/\s+/g, '-')}.png`);
        }
    });

    test('↑ ↓ and the host\'s reviewStep step round, the caret where it was, each step said; focus stays on ↓; Alt+F5 is left to VS Code', async function () {
        this.timeout(30000);
        await reviewing(this);
        assert.deepStrictEqual((await row()).actions, ['[Previous Change]', '[Next Change]', 'Hide changes']);
        assert.strictEqual(await live(), 'Change 1 of 7: Added');
        await clickText(page, 'The shed', 2);
        const before = await caret();
        await press('next-change');
        assert.strictEqual((await row()).note, 'Change 2 of 7');
        assert.strictEqual(await live(), `Change 2 of 7: ${FORMATTING}`);
        assert.strictEqual(await caret(), before, 'the caret does not move');
        await clickText(page, 'The shed', 2);
        await step(1);
        assert.strictEqual((await row()).note, 'Change 3 of 7');
        await step(-1);
        await step(-1);
        await step(-1);
        assert.strictEqual((await row()).note, 'Change 7 of 7', 'round from the first to the last');
        await step(1);
        assert.strictEqual((await row()).note, 'Change 1 of 7', 'and from the last to the first');
        // The keys are the extension's keybindings: VS Code gets them from the page only where the page let them pass, and answers with `reviewStep`.
        await page.evaluate(() => {
            (window as unknown as { f5: boolean[] }).f5 = [];
            window.addEventListener('keydown', e => e.key === 'F5' && (window as unknown as { f5: boolean[] }).f5.push(e.defaultPrevented));
        });
        await key('F5', 'Alt');
        await key('F5', 'Shift', 'Alt');
        assert.deepStrictEqual(await page.evaluate(() => (window as unknown as { f5: boolean[] }).f5), [false, false], 'both reach VS Code');
        assert.strictEqual((await row()).note, 'Change 1 of 7', 'and the page does not step on its own');
        assert.strictEqual(await caret(), before);
        // The keyboard on ↓: Enter and Space step, and the focus stays there.
        await page.focus('[data-lock-action="next-change"]');
        await key('Enter');
        await key(' ' as puppeteer.KeyInput);
        await key('Enter');
        assert.strictEqual((await row()).note, 'Change 4 of 7');
        assert.strictEqual(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.lockAction), 'next-change');
        await step(-1);
        assert.strictEqual((await row()).note, 'Change 3 of 7');
        await settle();
        assert.deepStrictEqual(await edits(), []);
    });

    test('typing still in its delay as the changes are asked for goes to the host first, then reviewStarted; each review is answered', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        await clickText(page, 'The shed', 2);
        await page.keyboard.type('XY');
        await review();
        const order = (await posted()).map(m => m.type).filter(t => t === 'edit' || t.startsWith('review'));
        assert.deepStrictEqual(order, ['edit', 'reviewStarted']);
        assert.ok((await edits())[0].text.includes('ThXYe shed'), (await edits())[0].text);
        await review();
        assert.strictEqual((await ofType('reviewStarted')).length, 2);
    });

    for (const stage of ['name', 'value'] as const) {
        test(`a property being added as the changes are asked for (its ${stage} typed): on the clipboard and said in view, nothing written`, async function () {
            this.timeout(30000);
            await open(this);
            // The one change far below: entering scrolls to it, away from the properties.
            const filler = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}.`).join('\n\n');
            const front = `---\ntitle: Garden\n---\n\n# Garden notes\n\n${filler}\n\n`;
            await show(`${front}The new end.\n`);
            await page.click('.mep-properties .mep-props-toggle');
            await page.click('.mep-properties .mep-prop-add-button');
            await page.waitForSelector('[data-slot="add:name"]', { visible: true });
            await page.keyboard.type('speaker');
            if (stage === 'value') {
                await page.keyboard.press('Enter');
                await page.keyboard.type('Ann Lee');
            }
            await review(`${front}The old end.\n`);
            assert.strictEqual((await row()).note, 'Change 1 of 1', 'the changes are shown all the same');
            assert.deepStrictEqual((await ofType('copyText')).map(m => m.text), [stage === 'name' ? 'speaker: ' : 'speaker: Ann Lee']);
            assert.deepStrictEqual(await hint(), { text: 'Not applied — the changes are shown now. Your text is on the clipboard.', shown: true, tone: 'refusal' });
            const box = await page.$eval('.mep-hint', el => {
                const r = el.getBoundingClientRect();
                return { top: r.top, bottom: r.bottom, height: window.innerHeight };
            });
            assert.ok(box.top >= 0 && box.bottom <= box.height, `in view: ${JSON.stringify(box)}`);
            assert.ok(await page.evaluate(() => window.scrollY > 200), 'scrolled to the change');
            assert.deepStrictEqual(await edits(), []);
        });
    }

    test('a properties field typed in, and a new property without typing, as the changes are asked for: the typing written, the clipboard and the hint left alone', async function () {
        this.timeout(30000);
        await open(this);
        const text = '---\ntitle: Garden\n---\n\n# Garden notes\n\nThe new end.\n';
        await show(text);
        await page.click('.mep-properties .mep-props-toggle');
        await page.click('.mep-prop-row[data-key="title"] input.mep-prop-input');
        await page.keyboard.press('End');
        await page.keyboard.type(' typed');
        await review(text.replace('new', 'old'));
        assert.ok((await edits())[0]?.text.includes('title: Garden typed'), JSON.stringify(await edits()));
        assert.deepStrictEqual(await ofType('copyText'), []);
        await press('hide-changes');
        if (await page.$('.mep-prop-add-button') === null) {
            await page.click('.mep-properties .mep-props-toggle');
        }
        await page.click('.mep-properties .mep-prop-add-button');
        await hideHint();
        await review(text.replace('new', 'old'));
        assert.deepStrictEqual(await ofType('copyText'), []);
        assert.strictEqual((await hint()).shown, false, (await hint()).text);
    });

    test('another extension\'s lens is refused while the changes are shown, its refusal under the lens; run again after Hide', async function () {
        this.timeout(30000);
        await reviewing(this);
        await (editor as EditorPage).send({ type: 'lenses', version, blocks: 8, rows: [{ blockIndex: 6, items: [{ id: '1.0', title: 'Approve' }] }] });
        await page.waitForSelector('.mep-lens');
        await page.click('.mep-lens');
        await delay(120);
        assert.deepStrictEqual(await hint(), { text: REVIEW_REFUSAL, shown: true, tone: 'refusal' });
        const [lens, said] = await Promise.all(['.mep-lens', '.mep-hint'].map(at => page.$eval(at, el => {
            const r = el.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom };
        })));
        assert.ok(Math.min(Math.abs(said.top - lens.bottom), Math.abs(lens.top - said.bottom)) < 40, `at the lens: ${JSON.stringify({ lens, said })}`);
        assert.deepStrictEqual(await ofType('runLens'), []);
        await press('hide-changes');
        await page.click('.mep-lens');
        await delay(120);
        assert.deepStrictEqual((await ofType('runLens')).map(m => m.id), ['1.0']);
    });

    test('Esc does not leave; the find bar\'s Esc closes the bar and the changes stay', async function () {
        this.timeout(30000);
        await reviewing(this);
        await clickText(page, 'The shed', 2);
        await key('Escape');
        assert.strictEqual((await row()).note, 'Change 1 of 7');
        await key('f', MOD);
        await page.waitForSelector('.mep-find-input', { visible: true });
        await page.keyboard.type('shed');
        await key('Escape');
        assert.strictEqual(await page.$eval('.mep-find', el => (el as HTMLElement).hidden || getComputedStyle(el).display === 'none').catch(() => true), true, 'the bar closed');
        assert.strictEqual((await row()).note, 'Change 1 of 7');
        assert.ok(await page.$('.mep-chg-ins'), 'the marks stay');
    });

    test('typing, Enter, paste, drop and a checkbox are refused with the review\'s words; nothing posted', async function () {
        this.timeout(30000);
        await open(this);
        const front = (body: string) => ['---', 'title: Garden', 'done: true', '---', '', body, ''].join('\n');
        await show(front('# Garden notes\n\nWords stay here.\n\nMore words here.'));
        await page.click('.mep-properties .mep-props-toggle');
        await page.waitForSelector('.mep-prop-row', { visible: true });
        await review(front('# Garden notes\n\nWords stay here.'));
        assert.strictEqual((await row()).note, 'Change 1 of 1');
        const before = await text();
        await clickText(page, 'Words stay', 3);
        await page.keyboard.type('x');
        await delay(100);
        assert.strictEqual(await text(), before);
        assert.deepStrictEqual(await hint(), { text: REVIEW_REFUSAL, shown: true, tone: 'refusal' });
        await hideHint();
        await key('Enter');
        assert.strictEqual(await text(), before);
        assert.strictEqual((await hint()).text, REVIEW_REFUSAL);
        await hideHint();
        await page.evaluate(() => {
            const data = new DataTransfer();
            data.setData('text/plain', 'Pasted words');
            (document.querySelector('.ProseMirror') as HTMLElement).dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        await delay(100);
        assert.strictEqual(await text(), before, 'paste');
        assert.strictEqual((await hint()).text, REVIEW_REFUSAL);
        await hideHint();
        const at = await pointAt(page, 'More words', 2);
        await page.evaluate((x, y) => {
            const data = new DataTransfer();
            data.setData('text/plain', 'Dropped words');
            (document.elementFromPoint(x, y) as HTMLElement).dispatchEvent(new DragEvent('drop', { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true }));
        }, at.x, at.y);
        await delay(100);
        assert.strictEqual(await text(), before, 'drop');
        assert.strictEqual((await hint()).text, REVIEW_REFUSAL);
        // The properties' checkbox: the panel was drawn anew read-only (its state not kept by the harness: opened again).
        await hideHint();
        if (await page.$('.mep-prop-row[data-key="done"]') === null || !await page.$eval('.mep-prop-row[data-key="done"]', el => (el as HTMLElement).offsetParent !== null)) {
            await page.click('.mep-properties .mep-props-toggle');
            await page.waitForSelector('.mep-prop-row', { visible: true });
        }
        await page.click('.mep-prop-row[data-key="done"] input[type="checkbox"]');
        await delay(100);
        assert.strictEqual(await page.$eval('.mep-prop-row[data-key="done"] input[type="checkbox"]', i => (i as HTMLInputElement).checked), true);
        assert.strictEqual((await hint()).text, REVIEW_REFUSAL, 'refused at the box');
        await settle();
        assert.deepStrictEqual(await edits(), []);
    });

    test('Hide changes: the caret at the start of the change, the tools back, typing posts an edit, reviewEnded posted', async function () {
        this.timeout(30000);
        await reviewing(this);
        await press('next-change');
        await press('hide-changes');
        const shown = await row();
        assert.strictEqual(shown.note, null, 'no note');
        assert.ok(shown.groups > 0, 'the formatting tools back');
        assert.strictEqual(await page.$('.mep-chg-ins, .mep-chg-del, .mep-chg-removed, .mep-chg-bar'), null, 'no mark left');
        assert.strictEqual(await caret(), 'Water the plants in the big pots every morning and |check the leaves.', 'the caret at change 2');
        assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('ProseMirror')), 'the keyboard in the text');
        assert.deepStrictEqual(await ofType('reviewEnded'), [{ type: 'reviewEnded' }]);
        await page.keyboard.type('X');
        await settle();
        const sent = await edits();
        assert.strictEqual(sent.length, 1);
        // Right before a green word: the space between is the editor's (#226).
        assert.ok(sent[0].text.includes('and X _check_ the leaves.'), `typed where the caret was put: ${sent[0].text}`);
    });

    test('the host\'s reviewEnd leaves as Hide does; a removed change\'s place takes the caret', async function () {
        this.timeout(30000);
        await reviewing(this);
        for (let i = 0; i < 3; i++) {
            await press('next-change');
        }
        assert.strictEqual((await row()).note, 'Change 4 of 7');
        await (editor as EditorPage).send({ type: 'reviewEnd' });
        await delay(200);
        assert.strictEqual((await row()).note, null);
        assert.deepStrictEqual(await ofType('reviewEnded'), [{ type: 'reviewEnded' }]);
        // The removed paragraph stood before "A note": the caret where it stood.
        assert.match(await caret(), /^\|A note/);
        await page.keyboard.type('Y');
        await settle();
        assert.strictEqual((await edits()).length, 1);
    });

    test('reviewEnd with nothing shown is answered; a review waiting for the first document is dropped by it', async function () {
        this.timeout(30000);
        await open(this);
        await review();
        await (editor as EditorPage).send({ type: 'reviewEnd' });
        await delay(100);
        assert.deepStrictEqual(await ofType('reviewEnded'), [{ type: 'reviewEnded' }], 'answered before any document');
        await show();
        assert.strictEqual((await row()).note, null, 'the waiting review not entered');
        assert.strictEqual(await page.$('.mep-chg-ins'), null);
        await (editor as EditorPage).send({ type: 'reviewEnd' });
        await delay(100);
        assert.strictEqual((await ofType('reviewEnded')).length, 2, 'answered again, with the page editing');
        // A review sent before the document still comes once it is shown (a page of its own).
        await closeEditorPage(this, editor);
        await open(this);
        await review();
        await show();
        assert.strictEqual((await row()).note, 'Change 1 of 7');
    });

    test('a source box holding text not applied refuses the review under its block: the box and its text kept, reviewEnded { refused }', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const raw = await pointAt(page, 'raw block two', 1);
        await page.mouse.click(raw.x, raw.y, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor', { timeout: 3000 });
        await page.keyboard.press('End');
        await page.keyboard.type(' typed');
        await review();
        assert.match((await hint()).text, /^Not shown — this source has changes not applied\. Apply them \((Ctrl|Cmd)\+Enter\) or cancel \(Esc\), then try again\.$/);
        assert.ok(await page.$eval('.mep-raw-editor', el => (el as HTMLTextAreaElement).value.includes('typed')), 'the box keeps its text');
        assert.deepStrictEqual(await ofType('reviewEnded'), [{ type: 'reviewEnded', refused: 'source-open' }]);
        assert.doesNotMatch((await row()).note ?? '', /^Change/, 'not reviewing: the box\'s own note stays');
        assert.strictEqual(await page.$('.mep-chg-ins'), null);
    });

    test('a source box without changes is closed and the review shown', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        const raw = await pointAt(page, 'raw block two', 1);
        await page.mouse.click(raw.x, raw.y, { clickCount: 2 });
        await page.waitForSelector('.mep-raw-editor', { timeout: 3000 });
        await delay(PM_MULTI_CLICK_MS);
        await review();
        assert.strictEqual(await page.$('.mep-raw-editor'), null, 'the box closed');
        assert.strictEqual((await row()).note, 'Change 1 of 7');
        assert.deepStrictEqual(await ofType('reviewEnded'), []);
        await settle();
        assert.deepStrictEqual(await edits(), [], 'nothing to write');
    });

    test('reviewFailed: the refusal at the caret, the page as it was; one after a review ends it', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        await clickText(page, 'The shed', 2);
        await (editor as EditorPage).send({ type: 'reviewFailed', reason: 'unreadable' });
        await delay(150);
        assert.deepStrictEqual(await hint(), { text: REVIEW_UNREADABLE, shown: true, tone: 'refusal' });
        assert.strictEqual((await row()).note, null);
        await hideHint();
        await review();
        assert.strictEqual((await row()).note, 'Change 1 of 7');
        await (editor as EditorPage).send({ type: 'reviewFailed', reason: 'unreadable' });
        await delay(150);
        assert.strictEqual((await row()).note, null, 'normal mode');
        assert.strictEqual((await hint()).text, REVIEW_UNREADABLE);
        // Behind its `reviewStarted`, which may reach the host after it let the review go: without this one the host would write no typing.
        assert.deepStrictEqual((await posted()).map(m => m.type).filter(t => t.startsWith('review')), ['reviewStarted', 'reviewEnded']);
        await page.keyboard.type('Q');
        await settle();
        assert.strictEqual((await edits()).length, 1, 'editable again');
    });

    test('leaving that fails half-way still tells the host', async function () {
        this.timeout(30000);
        await reviewing(this);
        await page.evaluate(() => {
            (document.querySelector('.ProseMirror') as HTMLElement).focus = () => {
                throw new Error('no focus');
            };
        });
        await (editor as EditorPage).send({ type: 'reviewEnd' }).catch(() => undefined);
        await delay(150);
        assert.strictEqual((await ofType('reviewEnded')).length, 1);
    });

    test('a document from outside while the changes are shown: the count follows, the current change kept', async function () {
        this.timeout(30000);
        await reviewing(this);
        await press('next-change');
        await press('next-change');
        assert.strictEqual((await row()).note, 'Change 3 of 7');
        const taller = CURRENT.replace('Last line stays and **grows**.', 'Last line stays and **grows** tall.');
        await show(taller);
        await delay(150);
        assert.ok((await text()).includes('tall'));
        assert.strictEqual((await row()).note, 'Change 3 of 7', 'a change after the current one: the same change current');
        await show(taller.replace('# Garden notes', '# Garden notes\n\nA first line from outside.'));
        await delay(150);
        const note = (await row()).note;
        assert.strictEqual(note, 'Change 4 of 8', `a change before it: the same change, one further on (${note}; ${await page.$$eval('[data-chg]', els => els.map(e => `${(e as HTMLElement).dataset.chg}:${e.textContent?.slice(0, 20)}`).join(' | '))})`);
        assert.strictEqual((await hint()).shown && /undoes/.test((await hint()).text), false, 'no undo promised');
        // Every mark carries its new number, the removed ones too (drawn anew, not kept with the old one), and each bar is there.
        const numbered = () => page.evaluate(() => ({
            del: (document.querySelector('.ProseMirror .mep-chg-del') as HTMLElement | null)?.dataset.chg,
            removed: (document.querySelector('.ProseMirror .mep-chg-removed') as HTMLElement | null)?.dataset.chg,
            removedBar: (document.querySelector('.ProseMirror .mep-chg-removed') as HTMLElement | null)?.dataset.chgRemoved,
            bars: Array.from(document.querySelectorAll('.mep-chg-layer > .mep-chg-bar'))
                .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
                .map(el => `${['added', 'modified', 'removed'].find(k => el.classList.contains(`mep-chg-bar-${k}`))}${el.classList.contains('mep-chg-bar-current') ? '*' : ''}`),
        }));
        assert.deepStrictEqual(await numbered(), { del: '3', removed: '4', removedBar: '4', bars: ['added', 'modified*', 'removed', 'added', 'modified', 'modified'] });
        await press('next-change');
        assert.strictEqual((await row()).note, 'Change 5 of 8');
        assert.ok(await page.$('.ProseMirror [data-chg="4"].mep-chg-removed'), 'change 5 is the removed paragraph');
        assert.deepStrictEqual((await numbered()).bars, ['added', 'modified', 'removed*', 'added', 'modified', 'modified']);
        await settle();
        assert.deepStrictEqual(await edits(), []);
    });

    test('over a read-only version: the read-only refusal, Hide\'s hover without "and edit again", the read-only note after Hide', async function () {
        this.timeout(30000);
        await open(this);
        await show(CURRENT, GIT);
        assert.strictEqual((await row()).note, 'Read-only · version from git');
        await review();
        const state = await row();
        assert.strictEqual(state.note, 'Change 1 of 7');
        assert.deepStrictEqual(state.actions, ['[Previous Change]', '[Next Change]', 'Hide changes']);
        assert.strictEqual((await hoverTip(page, '[data-lock-action="hide-changes"]'))?.text, 'Hide changes');
        await clickText(page, 'The shed', 2);
        await page.keyboard.type('x');
        await delay(100);
        assert.strictEqual((await hint()).text, readOnlyLock(GIT)?.refusal);
        await press('hide-changes');
        const after = await row();
        assert.strictEqual(after.note, 'Read-only · version from git');
        assert.deepStrictEqual(after.actions, ['Open file']);
        assert.strictEqual(after.groups, 0, 'still no formatting tools');
        assert.deepStrictEqual(await ofType('reviewEnded'), [{ type: 'reviewEnded' }]);
    });

    test('hovers: each mark its words, a bar its kind, the note what the page is compared with, ↑ ↓ their keys', async function () {
        this.timeout(30000);
        await reviewing(this);
        assert.strictEqual((await hoverTip(page, '.ProseMirror .mep-chg-fmt'))?.text, FORMATTING);
        assert.strictEqual((await hoverTip(page, '.ProseMirror .mep-chg-ins'))?.text, 'Added');
        assert.strictEqual((await hoverTip(page, '.ProseMirror .mep-chg-del'))?.text, 'Removed');
        assert.strictEqual((await hoverTip(page, '.ProseMirror .mep-chg-source'))?.text, 'Changed — this block is shown as source; the text diff shows the lines');
        assert.strictEqual((await hoverTip(page, '.mep-chg-bar-modified'))?.text, 'Changed');
        assert.strictEqual((await hoverTip(page, '.mep-chg-bar-added'))?.text, 'Added');
        assert.strictEqual((await hoverTip(page, '.mep-row-lock'))?.text, `Compared with ${LABEL}`);
        assert.strictEqual((await row()).description, `Compared with ${LABEL}`);
        assert.strictEqual((await hoverTip(page, '[data-lock-action="next-change"]'))?.text, 'Next Change (Alt+F5)');
        assert.strictEqual((await hoverTip(page, '[data-lock-action="previous-change"]'))?.text, 'Previous Change (Shift+Alt+F5)');
        assert.strictEqual((await hoverTip(page, '[data-lock-action="hide-changes"]'))?.text, 'Hide changes and edit again');
    });

    test('both sides the same: "No changes", no arrows; only line breaks differ: "No visible changes"', async function () {
        this.timeout(30000);
        await open(this);
        await show();
        await review(CURRENT);
        let state = await row();
        assert.strictEqual(state.note, 'No changes');
        assert.deepStrictEqual(state.actions, ['Hide changes']);
        assert.strictEqual((await hoverTip(page, '.mep-row-lock'))?.text, 'Both sides hold the same text');
        await review(CURRENT.replace('The shed needs a new lock before the winter.', 'The shed needs a new lock\nbefore the winter.'));
        state = await row();
        assert.strictEqual(state.note, 'No visible changes');
        assert.strictEqual((await hoverTip(page, '.mep-row-lock'))?.text, 'Only spaces or line breaks differ — the text diff shows them');
        assert.strictEqual(await page.$('.mep-chg-bar'), null);
    });

    for (const [width, note, hide] of [[1000, 'Change 2 of 7', 'Hide changes'], [560, '2/7', 'Hide changes'], [380, '2/7', 'Hide']] as const) {
        test(`at ${width} px: "${note}", ↑ ↓ and "${hide}" in the row, nothing outside it`, async function () {
            this.timeout(30000);
            await reviewing(this, width, 700);
            await press('next-change');
            const state = await row();
            assert.strictEqual(state.note, note);
            assert.deepStrictEqual(state.actions, ['[Previous Change]', '[Next Change]', hide]);
            assert.strictEqual(state.overflow, false, 'nothing outside the row');
            assert.strictEqual(state.noteCut, false, 'the note whole');
            // The short note's description and hover lead with the whole note (B1).
            const described = note === '2/7' ? `Change 2 of 7 · Compared with ${LABEL}` : `Compared with ${LABEL}`;
            assert.strictEqual(state.description, described);
            assert.strictEqual((await hoverTip(page, '.mep-row-lock'))?.text, described);
            // The page's own width: no horizontal scroll from the bars or the strip.
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll');
        });
    }

    test('240 changes: a step takes under 16 ms', async function () {
        this.timeout(60000);
        await open(this);
        const lines = (word: string) => Array.from({ length: 240 }, (_, i) => `Line ${i + 1} ${word} here.`).join('\n\n');
        await show(`# Long\n\n${lines('moved')}\n`, undefined, 'Line 240');
        const started = Date.now();
        await review(`# Long\n\n${lines('was')}\n`);
        const entered = Date.now() - started;
        assert.strictEqual((await row()).note, 'Change 1 of 240');
        const times = await page.evaluate(() => {
            const out: number[] = [];
            for (let i = 0; i < 30; i++) {
                const t = performance.now();
                window.dispatchEvent(new MessageEvent('message', { data: { type: 'reviewStep', direction: 1 } }));
                out.push(performance.now() - t);
            }
            return out.sort((a, b) => a - b);
        });
        assert.strictEqual((await row()).note, 'Change 31 of 240');
        const median = times[Math.floor(times.length / 2)];
        console.log(`      review: entered in ${entered} ms (with the message's way); a step ${median.toFixed(2)} ms median, ${times[times.length - 1].toFixed(2)} ms at most`);
        assert.ok(median < 16, `a step ${median} ms`);
    });
});
