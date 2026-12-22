import * as assert from 'assert';
import * as puppeteer from 'puppeteer';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { DEFAULT_INLINE_ENGINE } from '../../../src/editor/inlineEngine';
import { parseDocument, parsedDocumentToJSON } from '../../../src/editor/parse';
import type { ReadOnly } from '../../../src/editor/readOnly';
import { EditorPage, EditorPageOptions, EXTENSION_ID, MOD, clickText, closeEditorPage, computedColour, delay, openEditorPage, pointAt, settle } from './pageHarness';
import { DARK_MODERN, HC_DARK, LIGHT_MODERN, Theme, applyTheme } from './themes';

/** A theme's colour as the browser computes it. */
const colourOf = (theme: Theme, name: string) => computedColour(theme.variables[name]);

/** A lesson: hits in plain text, across a highlight's edge, after a no-break space, in quotes, in a margin note, in a source block and an admonition's title. */
export const FIND_DOC = [
    '# Lektion',
    '',
    'Gleich nach der Erschaffung fing Got*tes* Volk an. 1. Johannes 4:8 sagt: „Gott ist Liebe“.',
    '',
    'Ein zweiter Absatz mit gott und ++Jes. 30:20|Gott verbirgt sich nicht++ darin.',
    '',
    '<div>Gott im Quellblock, Gott</div>',
    '',
    '!!! note "Gott und wir"',
    '    Text der Notiz mit Gott.',
    '',
    'Letzter Absatz.',
    '',
].join('\n');

/** Hits: Got|tes, Gott (quote), gott, Gott (note), 2 × block, title, Gott (admonition text). */
const HITS = 8;

const SELECTOR = {
    bar: '.mep-find',
    input: '.mep-find-input',
    count: '.mep-find-count',
    prev: '.mep-find-prev',
    next: '.mep-find-next',
    close: '.mep-find-close',
};

/**
 * The Visual Editor's own find bar (roadmap 2B), in the real bundle: Ctrl/Cmd+F,
 * the line under the row, the count, the boxes in the text, the keys, Esc
 * leaving a caret at the hit, the narrow bar, a read-only page. Each case on a
 * page of its own.
 */
suite('Editor find bar (e2e)', () => {
    let editor: EditorPage | undefined;
    let page: puppeteer.Page;
    let version = 0;
    let md: Awaited<ReturnType<typeof buildEditorEngine>> | undefined;

    const show = async (text: string, readOnly?: ReadOnly) => {
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        version++;
        await (editor as EditorPage).send({ type: 'document', json: parsedDocumentToJSON(parseDocument(md, text, {})), version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE, readOnly });
        await page.waitForSelector('.ProseMirror');
        await delay(200);
    };

    /** A page of its own showing `text`; the case skips without a bundle or a browser. */
    const open = async (hook: Mocha.Context, text = FIND_DOC, options: EditorPageOptions = {}, readOnly?: ReadOnly) => {
        editor = await openEditorPage({ width: 1000, height: 700, styles: ['markdown-extended.css', 'markdown-it-admonition.css'], ...options });
        if (!editor) {
            hook.skip();
        }
        page = (editor as EditorPage).page;
        version = 0;
        await show(text, readOnly);
    };

    teardown(async function () {
        await closeEditorPage(this, editor);
        editor = undefined;
    });

    /** Press `key` with the platform's modifier (Cmd on a Mac page, Ctrl elsewhere). */
    const chord = async (key: string, mod: puppeteer.KeyInput = MOD, extra: puppeteer.KeyInput[] = []) => {
        await page.keyboard.down(mod);
        for (const k of extra) {
            await page.keyboard.down(k);
        }
        await page.keyboard.press(key as puppeteer.KeyInput);
        for (const k of [...extra].reverse()) {
            await page.keyboard.up(k);
        }
        await page.keyboard.up(mod);
        await delay(80);
    };
    const findKeys = (mod: puppeteer.KeyInput = MOD) => chord('f', mod);
    const type = async (text: string) => {
        await page.keyboard.type(text);
        await delay(80);
    };
    const press = async (key: puppeteer.KeyInput, shift = false) => {
        if (shift) {
            await page.keyboard.down('Shift');
        }
        await page.keyboard.press(key);
        if (shift) {
            await page.keyboard.up('Shift');
        }
        await delay(80);
    };
    const replaceQuery = async (text: string) => {
        await page.$eval(SELECTOR.input, el => (el as HTMLInputElement).select());
        await type(text);
    };

    /** The bar as a person sees it. */
    const bar = () => page.evaluate(sel => {
        const el = document.querySelector(sel.bar) as HTMLElement;
        const shown = (q: string) => {
            const e = el.querySelector(q) as HTMLElement | null;
            if (!e) {
                return false;
            }
            const r = e.getBoundingClientRect();
            return getComputedStyle(e).display !== 'none' && r.width > 0 && r.right <= el.getBoundingClientRect().right + 0.5;
        };
        const visibleText = (q: string) => Array.from(el.querySelectorAll(`${q} > *`)).filter(e => getComputedStyle(e).display !== 'none').map(e => e.textContent).join('');
        return {
            open: !el.hidden,
            focus: document.activeElement?.className ?? '',
            count: visibleText(sel.count),
            live: document.querySelector('.mep-editor > .mep-live')?.textContent ?? '',
            value: (el.querySelector(sel.input) as HTMLInputElement).value,
            selectedAll: (() => {
                const i = el.querySelector(sel.input) as HTMLInputElement;
                return i.selectionStart === 0 && i.selectionEnd === i.value.length;
            })(),
            matchCase: Array.from(el.querySelectorAll('.mep-find-option')).filter(e => getComputedStyle(e).display !== 'none').map(e => e.getAttribute('aria-checked'))[0],
            field: shown('.mep-find-field'),
            prev: shown(sel.prev),
            next: shown(sel.next),
            close: shown(sel.close),
            caseBeside: shown('.mep-find-option-beside'),
            caseInside: shown('.mep-find-option-inside'),
            overflow: el.scrollWidth > el.clientWidth + 1,
        };
    }, SELECTOR);

    /** The boxes drawn in the text: each hit's text, current or not. */
    const boxes = () => page.evaluate(() => Array.from(document.querySelectorAll('.ProseMirror .mep-find-hit')).map(el => `${el.classList.contains('mep-find-current') ? '*' : ''}${el.textContent}`));

    const caret = () => page.evaluate(() => {
        const sel = getSelection() as Selection;
        const node = sel.anchorNode;
        const text = node?.textContent ?? '';
        return { collapsed: sel.isCollapsed, before: text.slice(Math.max(0, sel.anchorOffset - 6), sel.anchorOffset), inText: document.activeElement?.classList.contains('ProseMirror') ?? false };
    });

    test('Ctrl/Cmd+F opens the bar as a line under the row, the keyboard in "Find"; the page moves down by that line; the row says the focus is outside the text', async function () {
        this.timeout(30000);
        await open(this);
        const before = await page.$eval('.ProseMirror h1', el => el.getBoundingClientRect().top);
        await clickText(page, 'Letzter');
        await findKeys();
        const state = await bar();
        assert.strictEqual(state.open, true);
        assert.strictEqual(state.focus, 'mep-find-input', 'the keyboard in the field');
        const geometry = await page.evaluate(() => ({
            row: (document.querySelector('.mep-toolbar') as HTMLElement).getBoundingClientRect().bottom,
            bar: (r => ({ top: r.top, left: r.left, height: r.height }))((document.querySelector('.mep-find') as HTMLElement).getBoundingClientRect()),
            placeholder: (document.querySelector('.mep-find-input') as HTMLInputElement).placeholder,
            label: document.querySelector('.mep-find-input')?.getAttribute('aria-label'),
            role: document.querySelector('.mep-find-input')?.getAttribute('role'),
            lock: document.querySelector('.mep-row-lock-text')?.textContent,
            barBack: getComputedStyle(document.querySelector('.mep-find') as HTMLElement).backgroundColor,
            rowBack: getComputedStyle(document.querySelector('.mep-toolbar') as HTMLElement).backgroundColor,
        }));
        assert.ok(Math.abs(geometry.bar.top - geometry.row) <= 1, `right under the row (${geometry.bar.top} vs ${geometry.row})`);
        assert.strictEqual(geometry.bar.left, 0);
        assert.strictEqual(geometry.placeholder, 'Find');
        assert.strictEqual(geometry.label, 'Find in document');
        assert.strictEqual(geometry.role, 'searchbox');
        assert.strictEqual(geometry.lock, 'Focus is outside the text · Esc or click into the text');
        assert.strictEqual(geometry.barBack, geometry.rowBack, 'the row\'s ground: one header of two lines');
        const after = await page.$eval('.ProseMirror h1', el => el.getBoundingClientRect().top);
        assert.ok(Math.abs(after - before - geometry.bar.height) <= 1, `the page moved down by the bar's line (${after - before} vs ${geometry.bar.height})`);
        assert.strictEqual(state.value, 'Letzter', 'seeded with the word at the caret');
        assert.strictEqual(state.selectedAll, true, 'its text selected');
    });

    test('typing: boxes in the text, "1 of n", told to a screen reader; a hit across a highlight\'s edge is one box, after a no-break space and in quotes it is found', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('gott');
        const state = await bar();
        assert.strictEqual(state.count, `1 of ${HITS}`);
        assert.ok(state.live.startsWith(`1 of ${HITS}: `), state.live);
        assert.strictEqual(await page.$$eval('.mep-editor [role="status"]', els => els.length), 1, 'said through the mount\'s one status region');
        assert.deepStrictEqual(await boxes(), ['*Got', '*t', 'Gott', 'gott', 'Gott', 'Gott'], 'the word in the text; Got|tes in two pieces');
        const edge = await page.evaluate(() => {
            const [a, b] = Array.from(document.querySelectorAll('.mep-find-current')) as HTMLElement[];
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return { aRight: getComputedStyle(a).borderRightWidth, bLeft: getComputedStyle(b).borderLeftWidth, gap: rb.left - ra.right, top: Math.abs(ra.top - rb.top) };
        });
        assert.deepStrictEqual([edge.aRight, edge.bLeft], ['0px', '0px'], 'the edges between the pieces are not drawn');
        assert.ok(Math.abs(edge.gap) <= 1 && edge.top <= 1, `the pieces touch: one box (${JSON.stringify(edge)})`);
        await replaceQuery('1. johannes');
        assert.strictEqual((await bar()).count, '1 of 1', 'a typed space finds 1. Johannes');
        await replaceQuery('"gott ist liebe"');
        assert.strictEqual((await bar()).count, '1 of 1', '" finds „ “');
    });

    /** The current frame laid over an atom's word (`findFrames.ts`), and the box of the element `holder` it stands in. */
    const atomFrame = (holder: string) => page.evaluate(sel => {
        const box = document.querySelector('.mep-find-layer > .mep-find-box-current') as HTMLElement | null;
        const host = document.querySelector(sel) as HTMLElement | null;
        const r = box?.getBoundingClientRect();
        const h = host?.getBoundingClientRect();
        return {
            frame: r ? { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height, style: `${getComputedStyle(box as HTMLElement).borderTopStyle} ${getComputedStyle(box as HTMLElement).borderTopWidth}` } : null,
            holder: h ? { top: h.top, bottom: h.bottom, left: h.left, right: h.right, width: h.width } : null,
            whole: document.querySelectorAll('.mep-find-box-whole').length,
            others: document.querySelectorAll('.mep-find-layer > .mep-find-box:not(.mep-find-box-current)').length,
        };
    }, holder);

    test('a word in a source block and in an admonition\'s title is framed itself, not its block; each occurrence counts', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('quellblock');
        assert.strictEqual((await bar()).count, '1 of 1');
        let at = await atomFrame('.mep-raw-block');
        assert.ok(at.frame && at.holder, JSON.stringify(at));
        assert.strictEqual(at.frame.style, 'solid 2px');
        assert.strictEqual(at.whole, 0, 'not the block');
        assert.ok(at.frame.width < at.holder.width / 3, `the word's width, not the block's (${at.frame.width} of ${at.holder.width})`);
        assert.ok(at.frame.top >= at.holder.top - 4 && at.frame.bottom <= at.holder.bottom + 4, 'inside the block');
        await replaceQuery('gott im quell');
        await replaceQuery('gott');
        // In the block: two words, each its own hit; the first is current after the text hits before it.
        const blockHits = await page.$$eval('.mep-find-layer > .mep-find-box', els => els.length);
        assert.ok(blockHits >= 3, `the block's two words and the title's word are framed (${blockHits})`);
        await replaceQuery('und wir');
        at = await atomFrame('.admonition > .admonition-title');
        assert.ok(at.frame && at.holder, JSON.stringify(at));
        assert.ok(at.frame.width < at.holder.width / 2, `the words in the title, not its bar (${at.frame.width} of ${at.holder.width})`);
        assert.strictEqual(at.whole, 0);
    });

    test('a source block with no rendering shows its source, and its source is what is found and framed', async function () {
        this.timeout(30000);
        await open(this);
        md ??= await buildEditorEngine(EXTENSION_ID, () => undefined);
        // As the page gets a block no token renders: its html empty, its source shown as source.
        const json = parsedDocumentToJSON(parseDocument(md, FIND_DOC, {}));
        const raw = (json.doc.content as { type: string; attrs: Record<string, unknown> }[]).find(n => n.type === 'raw_block');
        assert.ok(raw, 'the fixture has a source block');
        raw.attrs.html = '';
        version++;
        await (editor as EditorPage).send({ type: 'document', json, version, defaultWrap: 90, includes: false, inline: DEFAULT_INLINE_ENGINE });
        await delay(200);
        assert.ok((await page.$eval('.mep-raw-block', el => el.textContent ?? '')).includes('<div>'), 'the source shown');
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('<div>');
        assert.strictEqual((await bar()).count, '1 of 1', 'found in the source it shows');
        const at = await atomFrame('.mep-raw-block');
        assert.ok(at.frame && at.holder && at.frame.width < at.holder.width / 3, JSON.stringify(at));
    });

    test('a source block\'s box opened and cancelled with the bar open: the whole block framed while it is open, the word again after Esc', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('quellblock');
        let at = await atomFrame('.mep-raw-block');
        assert.ok(at.frame && at.holder && at.whole === 0 && at.frame.width < at.holder.width / 3, `the word framed: ${JSON.stringify(at)}`);
        const block = await (await page.$('.ProseMirror > .mep-raw-block'))?.boundingBox();
        assert.ok(block);
        await page.mouse.click(block.x + block.width / 2, block.y + block.height / 2, { clickCount: 2, delay: 40 });
        await page.waitForSelector('.mep-raw-editor');
        await delay(200);
        at = await atomFrame('.mep-raw-block');
        assert.ok(at.frame && at.holder, JSON.stringify(at));
        assert.strictEqual(at.whole, 1, 'the box shows the source: the whole block framed');
        assert.ok(at.frame.width > at.holder.width * 0.8 && at.frame.bottom >= at.holder.bottom - 4, `around the open box, not at the word's old place: ${JSON.stringify(at)}`);
        await page.keyboard.press('Escape');
        await delay(200);
        assert.strictEqual(await page.$('.mep-raw-editor'), null, 'the box closed');
        assert.strictEqual((await bar()).count, '1 of 1');
        at = await atomFrame('.mep-raw-block');
        assert.ok(at.frame && at.holder, `the word framed again: ${JSON.stringify(at)}`);
        assert.strictEqual(at.whole, 0, 'the word, not the block');
        assert.ok(at.frame.width < at.holder.width / 3 && at.frame.top >= at.holder.top - 4 && at.frame.bottom <= at.holder.bottom + 4, JSON.stringify(at));
    });

    test('Enter right before a source block: its hits stay counted and framed, the current one stays — also when it is a word in the block', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('gott');
        assert.strictEqual((await bar()).count, `1 of ${HITS}`);
        const enterAfterDarin = async () => {
            await clickText(page, 'darin');
            await page.keyboard.press('End');
            await page.keyboard.press('Enter');
            // Right away, inside the pause before the search runs again.
            return { count: (await bar()).count, framed: await page.$$eval('.mep-find-layer > .mep-find-box', els => els.length) };
        };
        assert.deepStrictEqual(await enterAfterDarin(), { count: `1 of ${HITS}`, framed: 3 }, 'the block\'s two words and the title\'s');
        await page.focus(SELECTOR.input);
        await press('Enter');
        assert.strictEqual((await bar()).count, `5 of ${HITS}`, 'from the caret moved there: the block\'s first word');
        await press('Enter');
        assert.strictEqual((await bar()).count, `6 of ${HITS}`, 'the second word in the block');
        assert.strictEqual((await enterAfterDarin()).count, `6 of ${HITS}`);
        await delay(300);
        assert.strictEqual((await bar()).count, `6 of ${HITS}`, 'and once found again');
        const at = await atomFrame('.mep-raw-block');
        assert.ok(at.frame && at.holder && at.whole === 0 && at.frame.top >= at.holder.top - 4 && at.frame.bottom <= at.holder.bottom + 4, `the current one is the block's word: ${JSON.stringify(at)}`);
    });

    /** The current atom frame: which source block it is in (0 for the first), and which of that block's framed words, from the left. */
    const currentInBlock = () => page.evaluate(() => {
        const current = document.querySelector('.mep-find-layer > .mep-find-box-current');
        if (current === null) {
            return null;
        }
        const r = current.getBoundingClientRect();
        const blocks = Array.from(document.querySelectorAll('.ProseMirror > .mep-raw-block')).map(b => b.getBoundingClientRect());
        const block = blocks.findIndex(b => r.top >= b.top - 4 && r.bottom <= b.bottom + 4);
        if (block < 0) {
            return { block, word: -1 };
        }
        const b = blocks[block];
        const lefts = Array.from(document.querySelectorAll('.mep-find-layer > .mep-find-box')).map(el => el.getBoundingClientRect())
            .filter(x => x.top >= b.top - 4 && x.bottom <= b.bottom + 4).map(x => x.left).sort((x, y) => x - y);
        return { block, word: lefts.indexOf(r.left) };
    });

    test('a re-sync that writes a source block anew and adds a paragraph before it: the current word in the block stays current', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('gott');
        await press('Enter');
        await press('Enter');
        await press('Enter');
        await press('Enter');
        await press('Enter');
        assert.strictEqual((await bar()).count, `6 of ${HITS}`, 'the block\'s second word');
        assert.deepStrictEqual(await currentInBlock(), { block: 0, word: 1 });
        // A paragraph before the block and a change after it: the re-sync replaces the run from the new paragraph to the last one, the block in it.
        await show(FIND_DOC.replace('<div>', 'Ein eingefügter Absatz.\n\n<div>').replace('Letzter Absatz.', 'Letzter Absatz, geändert.'));
        await delay(300);
        assert.strictEqual((await bar()).count, `6 of ${HITS}`, 'found again: still the block\'s second word');
        assert.deepStrictEqual(await currentInBlock(), { block: 0, word: 1 });
    });

    test('the same with two identical source blocks: the current word in the second stays current, not one in the first', async function () {
        this.timeout(30000);
        const twins = ['# Zwei', '', 'Davor.', '', '<div>Gott und Gott</div>', '', 'Dazwischen.', '', '<div>Gott und Gott</div>', '', 'Danach.', ''].join('\n');
        await open(this, twins);
        await clickText(page, 'Zwei');
        await findKeys();
        await replaceQuery('gott');
        await press('Enter', true);
        assert.strictEqual((await bar()).count, '4 of 4', 'the second block\'s second word');
        assert.deepStrictEqual(await currentInBlock(), { block: 1, word: 1 });
        await show(twins.replace('Davor.\n', 'Davor.\n\nNeu davor.\n').replace('Danach.', 'Danach, geändert.'));
        await delay(300);
        assert.strictEqual((await bar()).count, '4 of 4', 'found again: still the second block\'s second word');
        assert.deepStrictEqual(await currentInBlock(), { block: 1, word: 1 });
        await press('Enter', true);
        assert.strictEqual((await bar()).count, '3 of 4', 'a step back from there: the second block\'s first word');
        assert.deepStrictEqual(await currentInBlock(), { block: 1, word: 0 });
    });

    test('a word inside a closed <details> of a source block: counted, framed nowhere, and stepping goes past it on both sides', async function () {
        this.timeout(30000);
        await open(this, ['# Mehr', '', 'Gott im Text.', '', '<details><summary>Mehr dazu</summary><p>Gott im Verborgenen.</p></details>', '', 'Gott danach.', ''].join('\n'));
        assert.strictEqual(await page.$eval('.mep-raw-block details', el => (el as HTMLDetailsElement).open), false, 'the <details> is closed');
        await clickText(page, 'Mehr');
        await findKeys();
        await replaceQuery('gott');
        assert.strictEqual((await bar()).count, '1 of 3', 'the word inside counts');
        assert.deepStrictEqual((await boxes()).filter(b => b.startsWith('*')), ['*Gott']);
        await press('Enter');
        assert.strictEqual((await bar()).count, '2 of 3', 'the word inside is reached');
        assert.deepStrictEqual((await boxes()).filter(b => b.startsWith('*')), [], 'no current box in the text');
        assert.strictEqual(await page.$$eval('.mep-find-layer > .mep-find-box', els => els.length), 0, `no frame — neither the word nor its block: ${await page.$eval('.mep-find-layer', el => el.innerHTML)}`);
        assert.strictEqual(await page.$eval('.mep-raw-block details', el => (el as HTMLDetailsElement).open), false, 'the <details> stays closed');
        await press('Enter');
        assert.strictEqual((await bar()).count, '3 of 3', 'on past it');
        assert.deepStrictEqual((await boxes()).filter(b => b.startsWith('*')), ['*Gott']);
        await press('Enter', true);
        assert.strictEqual((await bar()).count, '2 of 3', 'back to it');
        await press('Enter', true);
        assert.strictEqual((await bar()).count, '1 of 3', 'back past it');
        assert.deepStrictEqual((await boxes()).filter(b => b.startsWith('*')), ['*Gott']);
    });

    test('a short document: a <details> opened and closed by hand with the bar open — the frames follow at once, none left where a word was', async function () {
        this.timeout(30000);
        await open(this, ['# Kurz', '', '<details><summary>Mehr dazu</summary><p>Gott im Verborgenen.</p></details>', '', '<div>Gott unten</div>', ''].join('\n'));
        await clickText(page, 'Kurz');
        await findKeys();
        await replaceQuery('gott');
        assert.strictEqual((await bar()).count, '1 of 2', 'the word in the closed <details> current');
        /** The frames drawn: the current one's place against the <details>' text and the lower block. */
        const frames = () => page.evaluate(() => {
            const inside = (r: DOMRect, b: DOMRect) => r.top >= b.top - 4 && r.bottom <= b.bottom + 4 && r.left >= b.left - 4 && r.right <= b.right + 4;
            const p = document.querySelector('.mep-raw-block details p')?.getBoundingClientRect();
            const blocks = Array.from(document.querySelectorAll('.ProseMirror > .mep-raw-block'));
            const lower = blocks[blocks.length - 1].getBoundingClientRect();
            const all = Array.from(document.querySelectorAll('.mep-find-layer > .mep-find-box')).map(el => ({ current: el.classList.contains('mep-find-box-current'), r: el.getBoundingClientRect() }));
            return {
                total: all.length,
                currentInDetails: all.filter(f => f.current && p !== undefined && p.height > 0 && inside(f.r, p)).length,
                otherInLower: all.filter(f => !f.current && inside(f.r, lower)).length,
            };
        });
        assert.deepStrictEqual(await frames(), { total: 1, currentInDetails: 0, otherInLower: 1 }, 'closed: only the lower block\'s word');
        await page.$eval('.mep-raw-block details', el => {
            (el as HTMLDetailsElement).open = true;
        });
        await delay(150);
        assert.deepStrictEqual(await frames(), { total: 2, currentInDetails: 1, otherInLower: 1 }, 'opened: the word inside framed, the lower one moved down with its block');
        await page.$eval('.mep-raw-block details', el => {
            (el as HTMLDetailsElement).open = false;
        });
        await delay(150);
        assert.deepStrictEqual(await frames(), { total: 1, currentInDetails: 0, otherInLower: 1 }, 'closed again: no frame left where the word was');
        assert.strictEqual((await bar()).count, '1 of 2');
    });

    test('a tall source block: each step frames the next word in it and brings that word into view, never the block\'s top; Esc puts the caret right after the block', async function () {
        this.timeout(40000);
        const lines = Array.from({ length: 90 }, (_, i) => `<p>Zeile ${i + 1}${i % 30 === 10 ? ' mit Jehova' : ''}</p>`);
        await open(this, ['# Lang', '', 'Davor.', '', `<div>${lines.join('')}</div>`, '', 'Danach im Text.', ''].join('\n'), { height: 500 });
        await clickText(page, 'Davor');
        await findKeys();
        await replaceQuery('jehova');
        assert.strictEqual((await bar()).count, '1 of 3');
        const ceiling = await page.evaluate(() => (document.querySelector('.mep-find') as HTMLElement).getBoundingClientRect().bottom);
        let lastY = -1;
        for (let k = 1; k <= 3; k++) {
            if (k > 1) {
                await press('Enter');
            }
            const at = await atomFrame('.mep-raw-block');
            const y = await page.evaluate(() => window.scrollY);
            assert.ok(at.frame && at.holder, `hit ${k}: ${JSON.stringify(at)}`);
            assert.ok(at.frame.top >= ceiling && at.frame.bottom <= 500, `hit ${k}'s word in view under the header (${at.frame.top}–${at.frame.bottom})`);
            assert.ok(at.frame.width < at.holder.width / 3, `hit ${k}: the word framed`);
            assert.ok(y > lastY, `hit ${k}: the page went on down (${lastY} → ${y}), not back to the block's top`);
            lastY = y;
        }
        await press('Escape');
        const after = await page.evaluate(() => {
            const sel = getSelection() as Selection;
            return { collapsed: sel.isCollapsed, text: sel.anchorNode?.textContent ?? '', offset: sel.anchorOffset, inText: document.activeElement?.classList.contains('ProseMirror') ?? false };
        });
        assert.deepStrictEqual(after, { collapsed: true, text: 'Danach im Text.', offset: 0, inText: true }, 'right after the block: the next text\'s start');
    });

    test(`past ${999} hits: the count names them all, every hit is reached — back from the first to the last, from the caret far down — and only those near the screen are drawn`, async function () {
        this.timeout(60000);
        const paragraphs = Array.from({ length: 300 }, (_, i) => `Absatz ${i + 1}: Gott, Gott, Gott und Gott.`);
        await open(this, ['# Viele', '', ...paragraphs.flatMap(p => [p, ''])].join('\n'));
        await clickText(page, 'Viele');
        await findKeys();
        await replaceQuery('gott');
        assert.strictEqual((await bar()).count, '1 of 1200', 'every hit counted, no "999+"');
        await press('Enter', true);
        assert.strictEqual((await bar()).count, '1200 of 1200', 'back from the first: the last, the 1200th');
        const current = await page.evaluate(() => {
            const el = document.querySelector('.ProseMirror .mep-find-current') as HTMLElement | null;
            const r = el?.getBoundingClientRect();
            return { text: el?.closest('p')?.textContent ?? '', inView: r !== undefined && r.top >= 0 && r.bottom <= window.innerHeight };
        });
        assert.deepStrictEqual(current, { text: 'Absatz 300: Gott, Gott, Gott und Gott.', inView: true });
        const drawn = await page.$$eval('.ProseMirror .mep-find-hit', els => els.length);
        assert.ok(drawn > 0 && drawn < 1200, `only those near the screen are drawn (${drawn} of 1200)`);
        await press('Escape');
        await page.evaluate(() => Array.from(document.querySelectorAll('.ProseMirror p')).find(p => p.textContent?.startsWith('Absatz 250:'))?.scrollIntoView({ block: 'center' }));
        await delay(100);
        await clickText(page, 'Absatz 250:');
        await press('F3');
        assert.strictEqual((await bar()).count, '997 of 1200', 'F3 from the caret in "Absatz 250": its first Gott, the 997th');
    });

    test('Enter and Shift+Enter step, wrapping; ↓ and ↑ do the same with the keyboard left in the field; Alt+C is Match Case', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('gott');
        await press('Enter');
        assert.strictEqual((await bar()).count, `2 of ${HITS}`);
        await press('Enter', true);
        await press('Enter', true);
        assert.strictEqual((await bar()).count, `${HITS} of ${HITS}`, 'back past the first wraps to the last');
        await page.click(SELECTOR.next);
        await delay(80);
        let state = await bar();
        assert.strictEqual(state.count, `1 of ${HITS}`, '↓ wraps to the first');
        assert.strictEqual(state.focus, 'mep-find-input', 'the keyboard stays in the field');
        await page.click(SELECTOR.prev);
        await delay(80);
        assert.strictEqual((await bar()).count, `${HITS} of ${HITS}`);
        await page.keyboard.down('Alt');
        await page.keyboard.press('KeyC');
        await page.keyboard.up('Alt');
        await delay(80);
        state = await bar();
        assert.strictEqual(state.matchCase, 'true');
        assert.strictEqual(state.value, 'gott', 'Alt+C types nothing');
        assert.strictEqual(state.count, '1 of 1', 'only "gott"');
        await page.click('.mep-find-option-beside');
        await delay(80);
        assert.strictEqual((await bar()).matchCase, 'false', 'Aa toggles it off');
    });

    test('Esc: the bar closes, the caret right after the hit, nothing selected; a typed X adds an X; the page moves back up', async function () {
        this.timeout(30000);
        await open(this);
        const before = await page.$eval('.ProseMirror h1', el => el.getBoundingClientRect().top);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('gott');
        await press('Enter');
        await press('Escape');
        const state = await bar();
        assert.strictEqual(state.open, false);
        const at = await caret();
        assert.strictEqual(at.collapsed, true, 'nothing selected');
        assert.strictEqual(at.inText, true, 'the keyboard back in the text');
        assert.ok(at.before.endsWith('Gott'), `after the hit: "${at.before}"`);
        assert.strictEqual(await page.$$eval('.mep-find-hit', els => els.length), 0, 'no boxes left');
        await type('X');
        await settle();
        const edits = await (editor as EditorPage).edits();
        const written = edits.length > 0 ? edits[edits.length - 1].text : '(nothing written)';
        assert.ok(written.includes('„GottX ist'), `X added after the word, not over it: ${written}`);
        const after = await page.$eval('.ProseMirror h1', el => el.getBoundingClientRect().top);
        assert.ok(Math.abs(after - before) <= 1, 'the page moved back up');
    });

    test('Esc with no hit leaves the caret where it was; Esc in the text with the bar open closes it, the caret staying', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Letzter', 3);
        await findKeys();
        await replaceQuery('xyzzy');
        assert.strictEqual((await bar()).count, 'No results');
        await press('Escape');
        let at = await caret();
        assert.strictEqual(at.before, 'Let', 'where it was');
        await findKeys();
        await replaceQuery('absatz');
        await clickText(page, 'zweiter', 2);
        await press('Escape');
        assert.strictEqual((await bar()).open, false, 'Esc in the text closes the bar');
        at = await caret();
        assert.strictEqual(at.before, 'Ein zw', 'the caret stays');
    });

    test('"No results" is muted, not red: VS Code\'s description colour', async function () {
        this.timeout(30000);
        await open(this);
        await applyTheme(page, DARK_MODERN);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('gott');
        assert.strictEqual(await page.$eval('.mep-find-count', el => getComputedStyle(el).color), colourOf(DARK_MODERN, 'foreground'), 'a count in the text colour');
        await replaceQuery('xyzzy');
        const colour = await page.$eval('.mep-find-count', el => getComputedStyle(el).color);
        assert.strictEqual(colour, colourOf(DARK_MODERN, 'descriptionForeground'));
        assert.strictEqual(await page.$$eval('.mep-find-prev.mep-disabled, .mep-find-next.mep-disabled', els => els.length), 2, 'nothing to step to');
    });

    test('editing with the bar open: the hits follow, the current one stays; Enter goes on from where the caret was clicked', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('absatz');
        assert.strictEqual((await bar()).count, '1 of 2');
        await clickText(page, 'Letzter');
        await type('Absatz ');
        // Found again once the typing pauses.
        await delay(300);
        assert.strictEqual((await bar()).count, '1 of 3', 'the new one counted; the current one the same');
        assert.strictEqual((await bar()).open, true, 'the bar stays');
        await page.focus(SELECTOR.input);
        await press('Enter');
        assert.deepStrictEqual((await boxes()).filter(b => b.startsWith('*')), ['*Absatz'], 'one current');
        assert.strictEqual((await bar()).count, '3 of 3', 'from the caret: the next after it is "Absatz" of "Letzter Absatz"');
    });

    test('a document from the host while the bar is open (another writer): found again, the current hit the same, the bar and the keyboard where they were', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('absatz');
        await press('Enter');
        assert.strictEqual((await bar()).count, '2 of 2', '"Letzter Absatz" current');
        await show(FIND_DOC.replace('# Lektion\n', '# Lektion\n\nEin neuer Absatz oben.\n'));
        const state = await bar();
        assert.strictEqual(state.open, true, 'the bar stays');
        assert.strictEqual(state.focus, 'mep-find-input', 'the keyboard stays in the field');
        assert.strictEqual(state.count, '3 of 3', 'the new one counted; "Letzter Absatz" still current');
        assert.deepStrictEqual((await boxes()).filter(b => b.startsWith('*')), ['*Absatz']);
        const current = await page.$eval('.mep-find-current', el => el.closest('p')?.textContent ?? '');
        assert.strictEqual(current, 'Letzter Absatz.');
    });

    test('a hit in a margin note far down is scrolled into view on Enter', async function () {
        this.timeout(30000);
        const long = ['# Lang', '', ...Array.from({ length: 40 }, (_, i) => `Absatz ${i + 1} bleibt.\n`), 'Hier ++Ref|eine Randnotiz mit Zielwort++ am Ende.', ''].join('\n');
        await open(this, long, { width: 1300, height: 500 });
        await clickText(page, 'Lang');
        await findKeys();
        await replaceQuery('zielwort');
        const r = await page.$eval('.mep-find-current', el => {
            const rect = el.getBoundingClientRect();
            return { top: rect.top, bottom: rect.bottom, inNote: el.closest('.sidenote') !== null };
        });
        assert.strictEqual(r.inNote, true, 'the hit is in the note');
        const head = await page.$eval('.mep-find', el => el.getBoundingClientRect().bottom);
        assert.ok(r.top >= head && r.bottom <= 500, `in view under the header (${r.top}–${r.bottom}, header ${head})`);
    });

    test('a read-only page: the bar works and Esc leaves the caret at the hit; nothing is sent', async function () {
        this.timeout(30000);
        await open(this, FIND_DOC, {}, { reason: 'git', openFile: true });
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('liebe');
        assert.strictEqual((await bar()).count, '1 of 1');
        await press('Escape');
        assert.ok((await caret()).before.endsWith('Liebe'));
        await settle();
        assert.strictEqual((await (editor as EditorPage).edits()).length, 0);
    });

    test('the next and previous keys step with the keyboard left in the text; Ctrl+H opens the same bar (Windows, Linux)', async function () {
        this.timeout(30000);
        await open(this, FIND_DOC, { platform: 'Linux x86_64' });
        await clickText(page, 'zweiter', 2);
        await press('F3');
        let state = await bar();
        assert.strictEqual(state.open, true, 'F3 opens the bar');
        assert.strictEqual(state.value, 'zweiter', 'with the word at the caret');
        assert.strictEqual((await caret()).inText, true, 'the keyboard stays in the text');
        await page.keyboard.press('Escape');
        await clickText(page, 'Lektion');
        await findKeys('Control');
        await replaceQuery('gott');
        await clickText(page, 'zweiter', 2);
        await press('F3');
        state = await bar();
        assert.strictEqual(state.count, `3 of ${HITS}`, 'F3 from the caret: the next after it');
        await press('F3', true);
        assert.strictEqual((await bar()).count, `2 of ${HITS}`, 'Shift+F3 back');
        assert.strictEqual((await caret()).inText, true);
        await page.keyboard.press('Escape');
        await chord('h', 'Control');
        assert.strictEqual((await bar()).open, true, 'Ctrl+H opens it');
        assert.strictEqual((await bar()).focus, 'mep-find-input');
    });

    test('F3 after Esc goes on with the last query, not the word Esc left the caret at (VS Code\'s default seeding)', async function () {
        this.timeout(30000);
        await open(this, FIND_DOC, { platform: 'Linux x86_64' });
        await clickText(page, 'Lektion');
        await findKeys('Control');
        await replaceQuery('gott ist');
        assert.strictEqual((await bar()).count, '1 of 1');
        await press('Escape');
        assert.ok((await caret()).before.endsWith('ist'), 'the caret at the end of "ist", a word');
        await press('F3');
        const state = await bar();
        assert.strictEqual(state.value, 'gott ist', 'the last query');
        assert.strictEqual(state.count, '1 of 1');
    });

    test('a Mac: Cmd+F opens, Cmd+G and Cmd+Shift+G step, Cmd+Option+F opens the bar; Ctrl+H stays the Mac\'s', async function () {
        this.timeout(30000);
        await open(this, FIND_DOC, { platform: 'MacIntel' });
        // The last query, not the word at the caret after Esc: the steps are what is tried here.
        await (editor as EditorPage).send({ type: 'findSettings', seed: 'never' });
        await clickText(page, 'Lektion');
        await chord('f', 'Meta');
        await replaceQuery('gott');
        await press('Escape');
        await chord('g', 'Meta');
        assert.strictEqual((await bar()).open, true, 'Cmd+G opens and steps');
        assert.strictEqual((await caret()).inText, true);
        const first = (await bar()).count;
        await chord('g', 'Meta');
        assert.notStrictEqual((await bar()).count, first, 'Cmd+G steps');
        await chord('g', 'Meta', ['Shift']);
        assert.strictEqual((await bar()).count, first, 'Cmd+Shift+G back');
        await page.keyboard.press('Escape');
        await delay(80);
        await chord('f', 'Meta', ['Alt']);
        assert.strictEqual((await bar()).focus, 'mep-find-input', 'Cmd+Option+F, the replace key, opens the find bar');
        await chord('KeyC', 'Meta', ['Alt']);
        assert.strictEqual((await bar()).matchCase, 'true', 'Cmd+Option+C is Match Case, as in VS Code\'s find widget');
        // Option+C as a Mac keyboard sends it: the character it types (ç), left to the field.
        const optionC = await page.$eval('.mep-find-input', el => {
            const e = new KeyboardEvent('keydown', { key: 'ç', code: 'KeyC', altKey: true, bubbles: true, cancelable: true });
            el.dispatchEvent(e);
            return e.defaultPrevented;
        });
        await delay(80);
        assert.strictEqual(optionC, false, 'Option+C alone types its character: not taken');
        assert.strictEqual((await bar()).matchCase, 'true', 'and is not Match Case');
        await page.keyboard.press('Escape');
        await delay(80);
        const prevented = await page.evaluate(() => {
            let seen = false;
            window.addEventListener('keydown', e => {
                seen = e.defaultPrevented;
            }, { once: true });
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', ctrlKey: true, bubbles: true, cancelable: true }));
            return seen;
        });
        assert.strictEqual(prevented, false, 'Ctrl+H on a Mac is not the find bar\'s');
    });

    test('Ctrl/Cmd+F is kept from VS Code; with no document shown (the error state) it is VS Code\'s', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        const probe = () => page.evaluate(mod => {
            let reached = false;
            const listener = () => {
                reached = true;
            };
            window.addEventListener('keydown', listener);
            const e = new KeyboardEvent('keydown', { key: 'f', ctrlKey: mod === 'Control', metaKey: mod === 'Meta', bubbles: true, cancelable: true });
            (document.activeElement ?? document.body).dispatchEvent(e);
            window.removeEventListener('keydown', listener);
            return { reached, prevented: e.defaultPrevented };
        }, MOD);
        assert.deepStrictEqual(await probe(), { reached: false, prevented: true }, 'VS Code\'s forwarding (on the window, bubbling) never sees it');
        await (editor as EditorPage).send({ type: 'error', message: 'cannot' });
        await delay(150);
        assert.deepStrictEqual(await probe(), { reached: true, prevented: false });
        assert.strictEqual(await page.$('.mep-find'), null, 'no page, no bar');
    });

    test('keys in the field: VS Code\'s shortcuts go on to it (Ctrl+P, Ctrl+Shift+P, F1, Ctrl+W, Ctrl+Tab); the bar\'s own keys and undo stay, and Ctrl+Z undoes only the field', async function () {
        this.timeout(30000);
        await open(this, FIND_DOC, { platform: 'Linux x86_64' });
        await clickText(page, 'Lektion');
        await findKeys('Control');
        await replaceQuery('gott');
        /** Whether a key pressed in the field reaches VS Code's forwarding (a listener on the window, bubbling), and whether the page took its default. */
        const reaches = (init: KeyboardEventInit) => page.evaluate(k => {
            let reached = false;
            const listener = () => {
                reached = true;
            };
            window.addEventListener('keydown', listener);
            const e = new KeyboardEvent('keydown', { ...k, bubbles: true, cancelable: true });
            (document.querySelector('.mep-find-input') as HTMLElement).dispatchEvent(e);
            window.removeEventListener('keydown', listener);
            return { reached, prevented: e.defaultPrevented };
        }, init as Record<string, unknown>);
        const passing: [string, KeyboardEventInit][] = [
            ['Ctrl+P', { key: 'p', code: 'KeyP', ctrlKey: true }],
            ['Ctrl+Shift+P', { key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true }],
            ['F1', { key: 'F1', code: 'F1' }],
            ['Ctrl+W', { key: 'w', code: 'KeyW', ctrlKey: true }],
            ['Ctrl+Tab', { key: 'Tab', code: 'Tab', ctrlKey: true }],
            ['Ctrl+Shift+Tab', { key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true }],
        ];
        for (const [name, init] of passing) {
            assert.deepStrictEqual(await reaches(init), { reached: true, prevented: false }, `${name} goes on to VS Code`);
        }
        const kept: [string, KeyboardEventInit][] = [
            ['Ctrl+Z', { key: 'z', code: 'KeyZ', ctrlKey: true }],
            ['Ctrl+Shift+Z', { key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true }],
            ['Ctrl+Y', { key: 'y', code: 'KeyY', ctrlKey: true }],
            ['Enter', { key: 'Enter', code: 'Enter' }],
            ['Alt+C', { key: 'c', code: 'KeyC', altKey: true }],
            // The page's save, as from anywhere in the page.
            ['Ctrl+S', { key: 's', code: 'KeyS', ctrlKey: true }],
        ];
        for (const [name, init] of kept) {
            assert.strictEqual((await reaches(init)).reached, false, `${name} stays the bar's`);
        }
        await page.$eval('.mep-find-input', el => (el as HTMLInputElement).setSelectionRange(4, 4));
        await type('x');
        assert.strictEqual((await bar()).value, 'gottx');
        const before = (await (editor as EditorPage).edits()).length;
        await chord('z', 'Control');
        assert.strictEqual((await bar()).value, 'gott', 'Ctrl+Z took the x out of the field');
        await settle();
        assert.strictEqual((await (editor as EditorPage).edits()).length, before, 'the document is not touched');
        assert.ok((await page.$eval('.ProseMirror', el => el.textContent ?? '')).includes('Gleich nach der Erschaffung'));
    });

    test('seeding as VS Code\'s setting says: a selection; "never" shows the last query', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'zweiter');
        await page.keyboard.down('Shift');
        for (let i = 0; i < 6; i++) {
            await page.keyboard.press('ArrowRight');
        }
        await page.keyboard.up('Shift');
        await delay(80);
        await findKeys();
        assert.strictEqual((await bar()).value, 'zweite', 'the selection');
        await press('Escape');
        await (editor as EditorPage).send({ type: 'findSettings', seed: 'never' });
        await clickText(page, 'Letzter');
        await findKeys();
        assert.strictEqual((await bar()).value, 'zweite', 'not the word: the last query');
        await press('Escape');
        await clickText(page, 'Letzter');
        await page.keyboard.down('Shift');
        for (let i = 0; i < 4; i++) {
            await page.keyboard.press('ArrowRight');
        }
        await page.keyboard.up('Shift');
        await delay(80);
        await findKeys();
        assert.strictEqual((await bar()).value, 'zweite', 'not the selection either');
    });

    test('Tab goes through Match Case, previous, next and close', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('gott');
        const order: string[] = [];
        for (let i = 0; i < 4; i++) {
            await press('Tab');
            order.push(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? ''));
        }
        assert.deepStrictEqual(order, ['Match Case', 'Previous Match', 'Next Match', 'Close']);
        await press('Enter');
        assert.strictEqual((await bar()).open, false, 'Enter on × closes');
        assert.strictEqual((await caret()).inText, true);
    });

    test('a pointer press on ↓ while the keyboard is in the text leaves it there', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('gott');
        await clickText(page, 'Letzter', 2);
        await page.click(SELECTOR.next);
        await delay(80);
        assert.strictEqual((await caret()).inText, true);
        assert.strictEqual((await caret()).before, 'Le', 'the caret not moved');
    });

    for (const [width, short, inside] of [[560, true, false], [400, true, true]] as const) {
        test(`at ${width} px: the field, the count as "k/n", ↑ ↓ × all there, nothing scrolls sideways${inside ? '; Match Case inside the field' : ''}`, async function () {
            this.timeout(30000);
            await open(this, FIND_DOC, { width });
            await clickText(page, 'Lektion');
            await findKeys();
            await replaceQuery('gott');
            const state = await bar();
            assert.strictEqual(state.count, short ? `1/${HITS}` : `1 of ${HITS}`);
            assert.deepStrictEqual([state.field, state.prev, state.next, state.close], [true, true, true, true]);
            assert.strictEqual(state.caseBeside, !inside);
            assert.strictEqual(state.caseInside, inside);
            assert.strictEqual(state.overflow, false);
        });
    }

    test('style A: the hits in the theme\'s text colour, square, dashed 1 px, the current one solid 2 px, the text not moved; High Contrast in its border colours', async function () {
        this.timeout(30000);
        await open(this);
        await clickText(page, 'Lektion');
        await findKeys();
        await replaceQuery('xyzzy');
        const before = await pointAt(page, 'Volk');
        await replaceQuery('gott');
        const style = await page.evaluate(() => {
            const read = (el: Element) => {
                const s = getComputedStyle(el);
                return `${s.borderTopStyle} ${s.borderTopWidth} ${s.borderTopColor} r${s.borderTopLeftRadius}`;
            };
            return { other: read(document.querySelector('.mep-find-hit:not(.mep-find-current)') as Element), current: read(document.querySelector('.mep-find-current') as Element) };
        });
        const fg = colourOf(LIGHT_MODERN, 'editor-foreground');
        assert.strictEqual(style.other, `dashed 1px ${fg} r0px`);
        assert.strictEqual(style.current, `solid 2px ${fg} r0px`);
        const after = await pointAt(page, 'Volk');
        assert.ok(Math.abs(after.x - before.x) <= 0.5 && Math.abs(after.y - before.y) <= 0.5, `the text does not move (${JSON.stringify(before)} → ${JSON.stringify(after)})`);
        await applyTheme(page, HC_DARK);
        const hc = await page.evaluate(() => ({
            other: getComputedStyle(document.querySelector('.mep-find-hit:not(.mep-find-current)') as Element).borderTopColor,
            current: getComputedStyle(document.querySelector('.mep-find-current') as Element).borderTopColor,
        }));
        assert.deepStrictEqual(hc, { other: colourOf(HC_DARK, 'contrastBorder'), current: colourOf(HC_DARK, 'contrastActiveBorder') });
    });
});
