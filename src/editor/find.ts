/**
 * The Visual Editor's own find bar (roadmap 2B, Daniel 2026-12-04/05): what
 * is searched and how it matches, without a page.
 *
 * - **What you see, not the source** (Q5): the text of every textblock — a
 *   paragraph, a heading, a list item's, a table cell, a quote's, a note's
 *   reference and text, a sidebar, a footnote's text, a code block — and the
 *   rendered text of a source block or of injected content. Not what only a
 *   hover, a bar or a field shows: link targets, attributes, footnote labels,
 *   an inline footnote's text, the properties, Markdown's markers. Marks do
 *   not split the text: "Gott" is found in `Got*t*`.
 * - **Spaces match spaces, quotes match quotes** (Q2.2): every space
 *   separator (a no-break space, the narrow ones) is a space, `"` is „ “ ”
 *   and `'` is ’ ‘ ‚ — typed on any keyboard, found as printed. Nothing else
 *   is folded: ä is not a, ß is not ss.
 * - **Case** is ignored unless Match Case is on.
 * - **Where a hit is drawn** (Q7, Daniel 2026-12-07): the word — in text, in
 *   the rendering of a source block or injected content (an atom: the page
 *   finds the word in its DOM), in an admonition's title. Each occurrence is
 *   one hit.
 * - **Every hit is found and counted** (Daniel 2026-12-07): the count names
 *   them all (`1200 of 1855`), and each is reached by stepping.
 *
 * Folding never changes a string's length, so an index in the folded text is
 * an index in the text, and a character's position in the document is read
 * off the run it came from.
 *
 * No DOM here: the rendered text of an atom is the caller's to give (`atomText`).
 */

import type { Node } from 'prosemirror-model';

/** Where a hit is drawn: the word in the text, a whole atom block, or an admonition's title bar. */
export type HitKind = 'text' | 'block' | 'title';

export interface FindHit {
    kind: HitKind;
    /**
     * Where it starts and ends in the document: the text's positions; for a
     * block, the block's start and end; for a title, the admonition's start
     * and the start of its content.
     */
    from: number;
    to: number;
    /** The run it was found in (`FindResult.texts`), and where in that run's text it starts. */
    run: number;
    offset: number;
    length: number;
    /** Which occurrence in its run it is: two hits in one block are told apart by it. */
    ordinal: number;
}

export interface FindResult {
    hits: FindHit[];
    /** Each run's text as shown, for what a screen reader is told about a hit. */
    texts: string[];
}

/** A run of text the page shows together: its characters, each one's document position, and where its hits are drawn. */
interface Run {
    text: string;
    /** The position of each character in a text run; `null` for a block or a title run, whose hits are the node's. */
    at: number[] | null;
    kind: HitKind;
    /** A block's or an admonition's position. */
    pos: number;
    end: number;
}

/** What stands between two parts of a run that do not read on — an image, a note's edge, a line break: no query crosses it. */
const SEPARATOR = '\u0000';

/** The quotes a typed `"` stands for, and those a typed `'` stands for. */
const DOUBLE_QUOTES = new Set(['"', '„', '“', '”']);
const SINGLE_QUOTES = new Set(['\'', '’', '‘', '‚']);
const SPACE = /\p{Zs}/u;

/** One character as it is compared: spaces as a space, quotes as their typed form, and — without `matchCase` — lower case where that keeps its length. */
export function foldChar(c: string, matchCase: boolean): string {
    if (c === ' ') {
        return c;
    }
    if (SPACE.test(c)) {
        return ' ';
    }
    if (DOUBLE_QUOTES.has(c)) {
        return '"';
    }
    if (SINGLE_QUOTES.has(c)) {
        return '\'';
    }
    if (matchCase) {
        return c;
    }
    const lower = c.toLowerCase();
    return lower.length === c.length ? lower : c;
}

/** `text` folded character by character (`foldChar`): the same length, so an index in it is an index in `text`. */
export function foldText(text: string, matchCase: boolean): string {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        out += foldChar(text[i], matchCase);
    }
    return out;
}

/** Where `query` occurs in `text`, from the left, each occurrence after the one before (as an editor's find counts). */
export function occurrences(text: string, query: string, matchCase: boolean): number[] {
    const needle = foldText(query.split(SEPARATOR).join(''), matchCase);
    if (needle === '') {
        return [];
    }
    const hay = foldText(text, matchCase);
    const out: number[] = [];
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + needle.length)) {
        out.push(at);
    }
    return out;
}

const SOURCE_ATOMS = new Set(['raw_block', 'injected_block']);

/** The text runs of `doc` in document order, as the page shows them (see the module comment). */
function runsOf(doc: Node, atomText: (node: Node) => string): Run[] {
    const runs: Run[] = [];
    doc.descendants((node, pos) => {
        const name = node.type.name;
        if (name === 'front_matter') {
            return false;
        }
        if (SOURCE_ATOMS.has(name)) {
            runs.push({ text: atomText(node), at: null, kind: 'block', pos, end: pos + node.nodeSize });
            return false;
        }
        if (name === 'admonition' && typeof node.attrs.title === 'string' && node.attrs.title !== '') {
            runs.push({ text: node.attrs.title, at: null, kind: 'title', pos, end: pos + 1 });
        }
        if (!node.isTextblock) {
            return true;
        }
        let text = '';
        const at: number[] = [];
        const separate = () => {
            text += SEPARATOR;
            at.push(-1);
        };
        const walk = (parent: Node, start: number) => {
            parent.forEach((child, offset) => {
                const p = start + offset;
                if (child.isText) {
                    const t = child.text ?? '';
                    text += t;
                    for (let i = 0; i < t.length; i++) {
                        at.push(p + i);
                    }
                } else if (child.isLeaf) {
                    separate();
                } else {
                    // A note's reference and text, a sidebar: read as text, but no query runs into or out of one.
                    separate();
                    walk(child, p + 1);
                    separate();
                }
            });
        };
        walk(node, pos + 1);
        runs.push({ text, at, kind: 'text', pos, end: pos + node.nodeSize });
        return false;
    });
    return runs;
}

/**
 * Every hit of `query` in `doc`, in document order. An empty query finds
 * nothing. `atomText` gives the text a source block or
 * injected content shows (its rendering's text).
 */
export function findHits(doc: Node, query: string, matchCase: boolean, atomText: (node: Node) => string): FindResult {
    const hits: FindHit[] = [];
    const texts: string[] = [];
    // Folding keeps lengths: a hit is as long as the query (an atom's separator never typed).
    const length = query.split(SEPARATOR).join('').length;
    if (length === 0) {
        return { hits, texts };
    }
    for (const run of runsOf(doc, atomText)) {
        const found = occurrences(run.text, query, matchCase);
        if (found.length === 0) {
            continue;
        }
        const index = texts.length;
        texts.push(run.text.split(SEPARATOR).join(' '));
        for (let k = 0; k < found.length; k++) {
            const offset = found[k];
            const [from, to] = run.at === null ? [run.pos, run.end] : [run.at[offset], run.at[offset + length - 1] + 1];
            hits.push({ kind: run.kind, from, to, run: index, offset, length, ordinal: k });
        }
    }
    return { hits, texts };
}

/** The first hit (by index) that ends after `pos`: where the hits overlapping a range from `pos` start. `hits.length` for none. */
export function firstEndingAfter(hits: readonly FindHit[], pos: number): number {
    let lo = 0;
    let hi = hits.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (hits[mid].to <= pos) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/** The first hit at or after `pos`, wrapping to the first; `-1` for none. */
export function firstAtOrAfter(hits: readonly FindHit[], pos: number): number {
    if (hits.length === 0) {
        return -1;
    }
    const at = startingAtOrAfter(hits, pos);
    return at === hits.length ? 0 : at;
}

/** The index of the first hit that starts at or after `pos`, `hits.length` for none (the hits are in document order). */
function startingAtOrAfter(hits: readonly FindHit[], pos: number): number {
    let lo = 0;
    let hi = hits.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (hits[mid].from < pos) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * The hit a step goes to from the caret at `caret`: forward, the first that
 * starts at or after it; back, the last that starts before it — so after Esc
 * (the caret at a hit's end) the next is the one after it and the previous
 * that hit again, as in VS Code. Wraps; `-1` for none.
 */
export function stepFromCaret(hits: readonly FindHit[], caret: number, direction: 1 | -1): number {
    if (hits.length === 0) {
        return -1;
    }
    if (direction === 1) {
        return firstAtOrAfter(hits, caret);
    }
    // The one before the first that starts at or after the caret, wrapping to the last.
    const at = startingAtOrAfter(hits, caret);
    return at === 0 ? hits.length - 1 : at - 1;
}

/** The hit a step goes to from hit `current`: the next or the previous, wrapping. */
export function stepFromHit(count: number, current: number, direction: 1 | -1): number {
    if (count === 0) {
        return -1;
    }
    if (current < 0) {
        return direction === 1 ? 0 : count - 1;
    }
    return (current + direction + count) % count;
}

/**
 * After a change, the hit that is still `was` — the same occurrence, its
 * place mapped (`mapped`) — else the next one after where it stood, wrapping;
 * `-1` for none. A word in an atom is told by its atom's place and its
 * ordinal in it; where its atom is not at that place (the atom changed), and
 * the next hit is a word in an atom of the same kind, the word with its
 * ordinal in that atom, if it has one.
 */
export function sameOrNext(hits: readonly FindHit[], was: FindHit, mapped: { from: number; to: number; deleted: boolean }): number {
    if (!mapped.deleted) {
        const same = hits.findIndex(h => h.kind === was.kind && h.from === mapped.from && (h.kind === 'text' ? h.to === mapped.to : h.ordinal === was.ordinal));
        if (same >= 0) {
            return same;
        }
    }
    const next = firstAtOrAfter(hits, mapped.from);
    if (next >= 0 && was.kind !== 'text' && hits[next].kind === was.kind) {
        const atom = hits[next].from;
        for (let i = next; i < hits.length && hits[i].kind === was.kind && hits[i].from === atom; i++) {
            if (hits[i].ordinal === was.ordinal) {
                return i;
            }
        }
    }
    return next;
}

/** What the count says: nothing for an empty query, `No results`, else `3 of 12` (narrow `3/12`) — every hit counted, `1200 of 1855` too. */
export function countLabel(query: string, current: number, total: number, narrow: boolean): string {
    if (query === '') {
        return '';
    }
    if (total === 0) {
        return 'No results';
    }
    const of = `${total}`;
    const k = current < 0 ? '?' : `${current + 1}`;
    return narrow ? `${k}/${of}` : `${k} of ${of}`;
}

/** What a screen reader hears of a hit: the words around it in its run, cut at word edges, about `room` characters each side. */
export function hitContext(result: FindResult, hit: FindHit, room = 30): string {
    const text = result.texts[hit.run] ?? '';
    let start = Math.max(0, hit.offset - room);
    let end = Math.min(text.length, hit.offset + hit.length + room);
    if (start > 0) {
        const space = text.indexOf(' ', start);
        start = space >= 0 && space < hit.offset ? space + 1 : start;
    }
    if (end < text.length) {
        const space = text.lastIndexOf(' ', end);
        end = space > hit.offset + hit.length ? space : end;
    }
    return text.slice(start, end).replace(/\s+/g, ' ').trim();
}

/** VS Code's `editor.find.seedSearchStringFromSelection`: whether Ctrl+F takes the selection, or the word at the caret too. */
export type SeedMode = 'never' | 'always' | 'selection';

/** The setting as VS Code reads it: `never`, `selection`, else `always` (its default; the old `true` too, `false` is `never`). */
export function seedModeOf(value: unknown): SeedMode {
    if (value === false || value === 'never') {
        return 'never';
    }
    return value === 'selection' ? 'selection' : 'always';
}

const WORD_CHAR = /[\p{L}\p{M}\p{N}_]/u;

/**
 * The word around offset `at` of `text` (a run's characters, each atom one
 * character that is no letter): its start and end, `null` where no letter
 * touches `at`.
 */
export function wordAround(text: string, at: number): { start: number; end: number } | null {
    let start = at;
    let end = at;
    while (start > 0 && WORD_CHAR.test(text[start - 1])) {
        start--;
    }
    while (end < text.length && WORD_CHAR.test(text[end])) {
        end++;
    }
    return end > start ? { start, end } : null;
}
