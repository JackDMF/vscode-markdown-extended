/**
 * What changed between an earlier version of a document and the one the
 * Visual Editor shows (roadmap 3, 1B: changes shown in the Visual Editor) —
 * computed on the two ProseMirror documents, both parsed by the same engine,
 * never on the Markdown lines (`roadmap-3-diff-plan.md` §3.1, §5.4).
 *
 * - **Blocks first.** A node's children are compared by their visible
 *   signature (`visibleKey`, Myers in `sequenceDiff.ts`). In a run of removed
 *   and added siblings, nodes of one kind are paired by how much of their text
 *   stayed (`PAIR_KEPT`); a pair is compared inside, the rest are whole blocks
 *   removed or added.
 * - **Then words.** A paired paragraph or heading is compared word by word;
 *   whitespace is never a word, so spacing, line wrapping and blank lines are
 *   never a change (D3.7). Inside words that stayed, the formatting is compared
 *   character by character, `*` against `_` included (Q4): Daniel's highlight
 *   colours are marks.
 * - **Rewritten.** A paragraph of which less than half stayed **and** that
 *   changed in three or more places **and** lost words for others reads
 *   better as the old one and the new one than as a salad of words
 *   (`REWRITE_KEPT`, `REWRITE_RUNS`; Daniel 2026-12-10, measured on a lesson
 *   history). What only gained words, or only lost them, stays word by word
 *   however many places: nothing of it is a salad.
 * - **Source blocks, code blocks, front matter, rules** are compared whole; a
 *   changed one is framed (`source`). Tables of equal shape are compared cell
 *   by cell, others as a whole.
 * - **Source meta is never a change**: what only says how the file wrote a
 *   block (`src`, `gap`, wrap widths, the bullet character, `tight` …).
 *   `ATTRIBUTE_CLASSES` names every attribute of the schema; a test fails on
 *   one that is not named, so the next schema change cannot flag every
 *   paragraph unseen.
 *
 * The result is positions — in the current document for what is there, in
 * the earlier one for what was removed — and words for the hover. The page
 * draws it as decorations; the document, the file, find and export never see
 * it.
 *
 * No DOM, no `vscode`: the page and the tests use it alike.
 */

import type { Mark, Node } from 'prosemirror-model';
import { domAttrsOf } from './attrs';
import { holderOfCarrier, namesOf } from './inlineLiterals';
import { NOTE_NODES } from './schema';
import { Edit, diffSequences } from './sequenceDiff';

/** A paired paragraph is shown as removed and added when less than this share of its words stayed … */
export const REWRITE_KEPT = 0.5;
/** … and it changed in at least this many places, and both lost and gained words (`rewritten`). */
export const REWRITE_RUNS = 3;
/** Two siblings of one kind are compared inside only when at least this share of the longer one's words stayed (or half of the shorter one's — `likeness`); else one is removed, the other added. */
export const PAIR_KEPT = 0.15;
/** Past `(N+M)·D` of this for one sequence, its block is taken as rewritten as a whole (`diffSequences`' cap); in pairing, what two siblings share in any order stands in (`likeness`). */
export const DIFF_CAP = 2_000_000;
/** A run of removed and added siblings larger than this (removed × added) is paired by position, not by the best match. */
const PAIR_SEARCH = 30 * 30;

export type ChangeKind = 'added' | 'removed' | 'replaced' | 'formatting' | 'attributes' | 'source';

/** What a formatting or attributes change is about: the hover's words depend on it. */
export type ChangeWhat = 'formatting' | 'attributes' | 'link' | 'image' | 'block-type';

export interface Change {
    kind: ChangeKind;
    /** Inserted or reformatted range in the current doc; `from === to` for a pure removal (the widget's position). */
    from: number;
    to: number;
    /** Removed content: a range of the base doc, and whether it is whole blocks (drawn as a block) or inline words. */
    removed?: { from: number; to: number; block: boolean };
    /** A whole block added (bar only, no underline) — `from`/`to` are the node's. */
    block?: boolean;
    /** For formatting/attributes/link/image/block type: the hover's two sides, already in words. */
    was?: string;
    now?: string;
    what?: ChangeWhat;
    /** The innermost block whose bar shows it: its position in the current doc, or the removed block's widget position. */
    barAt: number;
}

export interface Changes {
    list: readonly Change[];
    /** The texts differ, and nothing of it is visible (only spaces, line breaks, how the file writes a mark). */
    invisibleOnly: boolean;
    /** Both sides hold the same text. */
    identical: boolean;
}

// ---------------------------------------------------------------------------
// What is visible
// ---------------------------------------------------------------------------

/**
 * How an attribute counts: `visible` — a different value is a change the
 * reader sees; `meta` — only how the file writes it (never a change);
 * `ignored` — another extension's object, not compared.
 */
export type AttributeClass = 'visible' | 'meta' | 'ignored';

const META = 'meta' as const;
const VISIBLE = 'visible' as const;
const IGNORED = 'ignored' as const;
/** `src`, `gap`, `joined`: where a block stood in the file and how it was written. */
const SOURCE_META = { src: META, gap: META, joined: META };
/** A block's `{…}` is visible; whether it stood on the line or after it is not. */
const SUFFIX = { attrsSuffix: VISIBLE, attrsPlacement: META };
/** A cell's alignment and the library's spans. */
const CELL = { colspan: VISIBLE, rowspan: VISIBLE, colwidth: VISIBLE, align: VISIBLE };

/**
 * Every node attribute of `editorSchema`, classified (`roadmap-3-diff-plan.md`
 * §5.4). On a source atom (`raw_block`, `injected_block`, `front_matter`) `src`
 * is the content, compared with its whitespace collapsed (`atomContent`).
 */
export const ATTRIBUTE_CLASSES: Readonly<Record<string, Readonly<Record<string, AttributeClass>>>> = {
    doc: {},
    paragraph: { ...SOURCE_META, wrapWidth: META, lineWidth: META, ...SUFFIX },
    heading: { level: VISIBLE, ...SOURCE_META, reqPrefix: VISIBLE, anchor: VISIBLE, attrsSuffix: VISIBLE },
    blockquote: { ...SOURCE_META, ...SUFFIX },
    container: { ...SOURCE_META, name: VISIBLE, info: VISIBLE, markup: META },
    admonition: { ...SOURCE_META, type: VISIBLE, title: VISIBLE, markup: META, header: META },
    bullet_list: { ...SOURCE_META, bullet: META, tight: META, ...SUFFIX },
    ordered_list: { ...SOURCE_META, order: VISIBLE, delimiter: META, tight: META, ...SUFFIX },
    list_item: { literal: VISIBLE },
    code_block: { ...SOURCE_META, params: VISIBLE, markup: META, ...SUFFIX },
    horizontal_rule: { ...SOURCE_META, markup: META, ...SUFFIX },
    table: { ...SOURCE_META, ...SUFFIX },
    footnote_entry: { label: VISIBLE, ...SOURCE_META, space: META, continuation: META, breakStyle: META },
    table_row: {},
    table_header: CELL,
    table_cell: CELL,
    front_matter: { src: VISIBLE },
    raw_block: { src: VISIBLE, gap: META, html: META, construct: META, footnotes: META },
    injected_block: { kind: VISIBLE, mark: IGNORED, html: META, src: VISIBLE, gap: META },
    text: {},
    image: { src: VISIBLE, alt: VISIBLE, title: VISIBLE, literal: VISIBLE },
    hard_break: {},
    inline_atom: { html: META, mark: IGNORED },
    wiki_embed: { source: VISIBLE },
    emoji: { source: META, name: META, glyph: VISIBLE },
    footnote_ref: { label: VISIBLE, source: VISIBLE },
    sidenote: { literal: VISIBLE },
    marginal_note: { literal: VISIBLE },
    note_ref: { anchor: VISIBLE },
    sidenote_body: {},
    marginal_note_body: {},
    left_sidebar: { literal: VISIBLE },
    right_sidebar: { literal: VISIBLE },
};

/** Every mark of `editorSchema`: `ignored` as a whole (Req Explorer's decoration, written as nothing), or its attributes classified. */
export const MARK_CLASSES: Readonly<Record<string, typeof IGNORED | Readonly<Record<string, AttributeClass>>>> = {
    req_ref: IGNORED,
    attr_span: { literal: VISIBLE },
    em: { markup: VISIBLE, literal: VISIBLE },
    strong: { markup: VISIBLE, literal: VISIBLE },
    strike: { literal: VISIBLE },
    mark: { literal: VISIBLE },
    // `linkify` / `autolink` / `[text](href)` draw the same link.
    link: { href: VISIBLE, title: VISIBLE, markup: META, source: META, literal: VISIBLE },
    kbd: { literal: VISIBLE },
    sup: { literal: VISIBLE },
    sub: { literal: VISIBLE },
    code: { literal: VISIBLE },
};

/** Compared whole, never word by word: changed → framed (`source`). */
const ATOM_NODES: ReadonlySet<string> = new Set(['front_matter', 'raw_block', 'injected_block', 'code_block', 'horizontal_rule']);
const SIDEBAR_NODES: ReadonlySet<string> = new Set(['left_sidebar', 'right_sidebar']);
const CELL_NODES: ReadonlySet<string> = new Set(['table_header', 'table_cell']);

/** How a node is compared (the diff's granularity, chosen per node — `roadmap-3-diff-plan.md` §4). */
export type NodeFamily = 'textblock' | 'container' | 'atom';

export function nodeFamily(node: Node): NodeFamily {
    if (ATOM_NODES.has(node.type.name) || node.isAtom) {
        return 'atom';
    }
    return node.isTextblock ? 'textblock' : 'container';
}

/** A `{…}` literal, the block's or an inline element's, is compared by what it renders: `{class=sq}` is `{.sq}`. */
const LITERALS: ReadonlySet<string> = new Set(['attrsSuffix', 'literal']);

function compared(name: string, value: unknown): unknown {
    return LITERALS.has(name) ? domAttrsOf(value as string | null) : value;
}

/** Whether two `{…}` literals render alike. */
function sameLiteral(a: unknown, b: unknown): boolean {
    return JSON.stringify(compared('literal', a)) === JSON.stringify(compared('literal', b));
}

function visibleAttrs(node: Node): Record<string, unknown> {
    const classes = ATTRIBUTE_CLASSES[node.type.name] ?? {};
    const out: Record<string, unknown> = {};
    for (const name of Object.keys(node.attrs)) {
        // An attribute no table names is compared: a false change is seen, a missed one is not (the schema test names them all).
        const cls = classes[name] ?? VISIBLE;
        if (cls === VISIBLE) {
            out[name] = compared(name, node.attrs[name]);
        }
    }
    return out;
}

/** The marks the reader sees, in the schema's order. */
function visibleMarks(marks: readonly Mark[]): Mark[] {
    return marks.filter(m => MARK_CLASSES[m.type.name] !== IGNORED);
}

function markKey(mark: Mark): string {
    const classes = MARK_CLASSES[mark.type.name];
    const attrs: Record<string, unknown> = {};
    for (const name of Object.keys(mark.attrs)) {
        if (classes === IGNORED || (classes[name] ?? VISIBLE) === VISIBLE) {
            attrs[name] = compared(name, mark.attrs[name]);
        }
    }
    return `${mark.type.name}${JSON.stringify(attrs)}`;
}

function marksKey(marks: readonly Mark[]): string {
    return visibleMarks(marks).map(markKey).join('');
}

const collapse = (text: string) => text.replace(/\s+/gu, ' ');

/** A code block's text as compared: each line without its trailing whitespace, no blank lines at the end. */
function codeText(text: string): string {
    return text.split(/\r?\n/).map(line => line.replace(/\s+$/u, '')).join('\n').replace(/\n+$/, '');
}

/** What an atom shows, as compared: a source block's text with whitespace collapsed, a code block's with trailing whitespace trimmed. */
function atomContent(node: Node): string {
    switch (node.type.name) {
        case 'code_block':
            return `${node.attrs.params as string}\n${codeText(node.textContent)}`;
        case 'raw_block':
        case 'front_matter':
            return collapse((node.attrs.src as string | null) ?? '').trim();
        case 'injected_block':
            return `${node.attrs.kind as string}\n${collapse((node.attrs.src as string | null) ?? '').trim()}`;
        default:
            return '';
    }
}

const keys = new WeakMap<Node, string>();

/**
 * A node's visible signature: its type, its visible attributes, its marks and
 * its children's signatures, text with whitespace runs collapsed. Two nodes
 * with equal signatures look the same; unequal ones are compared inside (for
 * an atom: changed). Cached per node object: nodes are immutable.
 */
export function visibleKey(node: Node): string {
    const known = keys.get(node);
    if (known !== undefined) {
        return known;
    }
    let key: string;
    if (node.isText) {
        key = `"${collapse(node.text ?? '')}"${marksKey(node.marks)}`;
    } else {
        const own = { ...visibleAttrs(node) };
        let inner: string;
        if (ATOM_NODES.has(node.type.name)) {
            delete own.src;
            inner = atomContent(node);
        } else {
            const parts: string[] = [];
            node.forEach(child => {
                parts.push(visibleKey(child));
            });
            inner = parts.join('\u0001');
        }
        key = `${node.type.name}${JSON.stringify(own)}${marksKey(node.marks)}[${inner}]`;
    }
    keys.set(node, key);
    return key;
}

// ---------------------------------------------------------------------------
// Names for the hover (§5.6)
// ---------------------------------------------------------------------------

/** The delimiter a highlight mark is named with, where its name says it: `*` `_` `**` `__` `~~` `==`. */
function delimiterOf(mark: Mark): string | null {
    switch (mark.type.name) {
        case 'em':
        case 'strong':
            return mark.attrs.markup as string;
        case 'strike':
            return '~~';
        case 'mark':
            return '==';
        default:
            return null;
    }
}

/**
 * A mark's name in the hover: the row's names with the delimiter for the six
 * highlights (`Italic (*)`, `Emphasis (_)`, `Bold (**)`, `Strong (__)`,
 * `Strikethrough (~~)`, `Highlight (==)`), the registry's label for the others
 * (`Code`, `Link`, `Span` …); a `{…}` literal after it.
 */
export function markName(mark: Mark): string {
    const holder = holderOfCarrier(mark.type.name);
    const label = holder === undefined ? mark.type.name : namesOf(holder, mark.attrs.markup).label;
    const delimiter = delimiterOf(mark);
    const literal = mark.attrs.literal as string | null | undefined;
    return `${label}${delimiter === null ? '' : ` (${delimiter})`}${literal ? ` ${literal}` : ''}`;
}

/** Several marks in one hover side: `Italic (*) + Highlight (==)`; none: `plain`. */
function markNames(marks: readonly Mark[]): string {
    return marks.length === 0 ? 'plain' : marks.map(markName).join(' + ');
}

/** A textblock's name as the Block type menu gives it (`webview/toolbar/actions.ts`): `Paragraph`, `Heading 2`. */
function blockTypeName(node: Node): string {
    switch (node.type.name) {
        case 'paragraph':
            return 'Paragraph';
        case 'heading':
            return `Heading ${node.attrs.level as number}`;
        case 'table_header':
            return 'Header cell';
        case 'table_cell':
            return 'Cell';
        default:
            return node.type.name;
    }
}

const NONE = 'none';

/**
 * A block's visible attributes as the file writes them, for the hover's two
 * sides: `{.x}`, `!!! tip "Title"`, `1.` — `none` where it has none. As
 * `rendered`, its `{…}` is what it renders (`{class=sq}` is `{.sq}`): what
 * blocks of two kinds are compared by.
 */
function blockLiteral(node: Node, as: 'written' | 'rendered' = 'written'): string {
    const a = node.attrs;
    const suffix = (a.attrsSuffix as string | null | undefined) ?? null;
    const parts: string[] = [];
    switch (node.type.name) {
        case 'admonition':
            parts.push(`!!! ${a.type as string}${a.title ? ` "${a.title as string}"` : ''}`);
            break;
        case 'container':
            parts.push(`::: ${a.name as string}${a.info as string}`);
            break;
        case 'bullet_list':
            parts.push(a.bullet as string);
            break;
        case 'ordered_list':
            parts.push(`${a.order as number}${a.delimiter as string}`);
            break;
        case 'list_item':
            return (a.literal as string | null) ?? NONE;
        case 'footnote_entry':
            parts.push(`[^${a.label as string}]:`);
            break;
        case 'heading':
            if (a.reqPrefix) {
                parts.push(a.reqPrefix as string);
            }
            break;
        default:
            if (CELL_NODES.has(node.type.name)) {
                return a.align ? `align: ${a.align as string}` : NONE;
            }
    }
    if (suffix !== null) {
        parts.push(as === 'written' ? suffix : JSON.stringify(domAttrsOf(suffix)));
    }
    return parts.length === 0 ? NONE : parts.join(' ');
}

/** The words of a change, on its hover and for a screen reader (§5.6); `at` — whether the inserted or the removed part of a replacement is asked about. */
export function changeTitle(change: Change, at: 'inserted' | 'removed'): string {
    const sides = `was ${change.was ?? ''}, now ${change.now ?? ''}`;
    switch (change.kind) {
        case 'added':
            return 'Added';
        case 'removed':
            return 'Removed';
        case 'replaced':
            return at === 'removed' ? 'Removed' : 'Added';
        case 'formatting':
            return `Formatting changed — ${sides}`;
        case 'attributes':
            if (change.what === 'link') {
                return `Link target changed — ${sides}`;
            }
            if (change.what === 'image') {
                return `Image source changed — ${sides}`;
            }
            return `Attributes changed — ${sides}`;
        case 'source':
            return 'Changed — this block is shown as source; the text diff shows the lines';
    }
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/**
 * One character, inline leaf or note edge of a textblock, at positions
 * relative to the block's start. A character takes the combining marks after
 * it along, and is in NFC: `ä` typed as one code point or as `a` + `◌̈` is
 * one unit, the same either way.
 */
interface Unit {
    kind: 'char' | 'leaf' | 'edge';
    /** The character (NFC, with its combining marks), or the leaf's or edge's key. */
    text: string;
    from: number;
    to: number;
    marks: readonly Mark[];
    /** A leaf's node, or an edge's note. */
    node?: Node;
    /** A note edge: the note's position, which pairs its open and close. */
    noteAt?: number;
}

/** What is compared: a word, a punctuation character, an inline leaf, or a note's edge. */
interface Token {
    kind: 'word' | 'punct' | 'leaf' | 'edge';
    key: string;
    /** Characters it counts for in `kept`: a word's and punctuation's; a leaf and an edge none. */
    length: number;
    from: number;
    to: number;
    /** What is compared inside a token that stayed: its characters (no soft hyphen), or the leaf or edge. */
    units: readonly Unit[];
    edge?: 'open' | 'sep' | 'close';
    noteAt?: number;
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const WORD_JOINER = /['’-]/u;
/** Invisible characters inside a word: a soft hyphen, zero-width space, word joiner, BOM. Never a token, never a split. */
const IGNORABLE = /[\u00AD\u200B\u2060\uFEFF]/u;
const SPACE = /\s/u;

const EDGE = '\u0000';
/** A character and the combining marks after it (a mark at a text's start stands alone). */
const CHARACTER = /[\s\S]\p{M}*/gu;
const MARK = /\p{M}/u;

function leafKey(node: Node): string {
    const a = node.attrs;
    switch (node.type.name) {
        case 'image':
            // Its source and words are compared inside (`Image source changed`), so two images in one place stay one.
            return `${EDGE}image`;
        case 'emoji':
            return `${EDGE}emoji:${a.glyph as string}`;
        case 'wiki_embed':
            return `${EDGE}wiki:${a.source as string}`;
        case 'footnote_ref':
            return `${EDGE}fn:${(a.label as string | null) ?? `^${a.source as string}`}`;
        default:
            return `${EDGE}${node.type.name}${JSON.stringify(visibleAttrs(node))}`;
    }
}

/** A textblock's inline content as units, positions relative to the block (its content starts at 1). */
function unitsOf(block: Node): Unit[] {
    const out: Unit[] = [];
    const walk = (parent: Node, start: number) => {
        parent.forEach((child, offset) => {
            const at = start + offset;
            if (child.isText) {
                const text = child.text ?? '';
                if (!MARK.test(text) && text.normalize('NFC') === text) {
                    // Most text: one code point, one character.
                    let i = 0;
                    for (const ch of text) {
                        out.push({ kind: 'char', text: ch, from: at + i, to: at + i + ch.length, marks: child.marks });
                        i += ch.length;
                    }
                    return;
                }
                for (const m of text.matchAll(CHARACTER)) {
                    out.push({ kind: 'char', text: m[0].normalize('NFC'), from: at + (m.index as number), to: at + (m.index as number) + m[0].length, marks: child.marks });
                }
            } else if (NOTE_NODES.has(child.type.name)) {
                const end = at + child.nodeSize;
                const edge = (text: string, from: number, to: number, marks: readonly Mark[]) => out.push({ kind: 'edge', text, from, to, marks, node: child, noteAt: at });
                edge(`${EDGE}open:${child.type.name}`, at, at + 1, child.marks);
                if (SIDEBAR_NODES.has(child.type.name)) {
                    walk(child, at + 1);
                } else {
                    child.forEach((part, partOffset, index) => {
                        const partAt = at + 1 + partOffset;
                        if (index > 0) {
                            edge(`${EDGE}sep`, partAt - 1, partAt + 1, []);
                        }
                        walk(part, partAt + 1);
                    });
                }
                edge(`${EDGE}close:${child.type.name}`, end - 1, end, child.marks);
            } else if (child.isLeaf) {
                out.push({ kind: 'leaf', text: leafKey(child), from: at, to: at + child.nodeSize, marks: child.marks, node: child });
            } else {
                walk(child, at + 1);
            }
        });
    };
    walk(block, 1);
    return out;
}

const isWordChar = (u: Unit | undefined) => u !== undefined && u.kind === 'char' && WORD_CHAR.test(u.text);
const isIgnorable = (u: Unit | undefined) => u !== undefined && u.kind === 'char' && IGNORABLE.test(u.text);

const tokenCache = new WeakMap<Node, Token[]>();

/**
 * A textblock's tokens: maximal runs of letters, digits and combining marks
 * (with `'` `’` `-` between two of them), each other visible character alone,
 * each inline leaf, each note's edges. Whitespace is never a token. Positions
 * relative to the block.
 */
function tokensOf(block: Node): Token[] {
    const known = tokenCache.get(block);
    if (known !== undefined) {
        return known;
    }
    const units = unitsOf(block);
    const tokens: Token[] = [];
    // The next unit that is no invisible character, from `j` on.
    const significant = (j: number) => {
        while (isIgnorable(units[j])) {
            j++;
        }
        return j;
    };
    let i = 0;
    while (i < units.length) {
        const u = units[i];
        if (u.kind !== 'char') {
            tokens.push({
                kind: u.kind === 'leaf' ? 'leaf' : 'edge', key: u.text, length: 0, from: u.from, to: u.to, units: [u],
                ...(u.kind === 'edge' ? { edge: u.text.startsWith(`${EDGE}open`) ? 'open' as const : u.text === `${EDGE}sep` ? 'sep' as const : 'close' as const, noteAt: u.noteAt } : {}),
            });
            i++;
            continue;
        }
        if (SPACE.test(u.text) || IGNORABLE.test(u.text)) {
            i++;
            continue;
        }
        if (!WORD_CHAR.test(u.text)) {
            tokens.push({ kind: 'punct', key: u.text, length: u.text.length, from: u.from, to: u.to, units: [u] });
            i++;
            continue;
        }
        const word: Unit[] = [u];
        let j = i + 1;
        for (;;) {
            const k = significant(j);
            if (isWordChar(units[k])) {
                word.push(units[k]);
                j = k + 1;
            } else if (units[k]?.kind === 'char' && WORD_JOINER.test(units[k].text) && isWordChar(units[significant(k + 1)])) {
                word.push(units[k]);
                j = k + 1;
            } else {
                break;
            }
        }
        // NFC again over the whole word: Hangul jamo, for one, compose across units.
        const key = word.map(w => w.text).join('').normalize('NFC');
        tokens.push({ kind: 'word', key, length: key.length, from: word[0].from, to: word[word.length - 1].to, units: word });
        i = j;
    }
    tokenCache.set(block, tokens);
    return tokens;
}

/** A key and the characters it counts for in `kept`. */
interface Counted {
    key: string;
    length: number;
}

const countedCache = new WeakMap<Node, Counted[]>();

/** Every token a node shows, in order — a container's from all its textblocks and atoms: what pairing compares. */
function countedOf(node: Node): Counted[] {
    const known = countedCache.get(node);
    if (known !== undefined) {
        return known;
    }
    let out: Counted[];
    if (nodeFamily(node) === 'textblock') {
        out = tokensOf(node);
    } else if (nodeFamily(node) === 'atom') {
        out = (atomContent(node).match(/[\p{L}\p{N}\p{M}]+|[^\s\p{L}\p{N}\p{M}]/gu) ?? []).map(key => ({ key, length: key.length }));
    } else {
        out = [];
        // Appended one by one: a spread of a long list overflows the call stack.
        node.forEach(child => {
            for (const t of countedOf(child)) {
                out.push(t);
            }
        });
    }
    countedCache.set(node, out);
    return out;
}

const sameKey = (x: Counted, y: Counted) => x.key === y.key;

/** One step of the alignment of two token lists: a token that stayed (`i` in base, `j` in current), went, or came. */
type Step = { kind: 'same'; i: number; j: number } | { kind: 'removed'; i: number } | { kind: 'added'; j: number };

function stepsOf(edits: readonly Edit[]): Step[] {
    const steps: Step[] = [];
    for (const e of edits) {
        for (let n = 0; n < e.length; n++) {
            steps.push(e.kind === 'same' ? { kind: 'same', i: e.a + n, j: e.b + n } : e.kind === 'removed' ? { kind: 'removed', i: e.a + n } : { kind: 'added', j: e.b + n });
        }
    }
    return steps;
}

const sizeOf = (ts: readonly Counted[]) => ts.reduce((n, t) => n + t.length, 0);
const longerOf = (a: readonly Counted[], b: readonly Counted[]) => Math.max(sizeOf(a), sizeOf(b));
const shorterOf = (a: readonly Counted[], b: readonly Counted[]) => Math.min(sizeOf(a), sizeOf(b));

/**
 * How much of a paragraph stayed and in how many places it changed, for the
 * rewrite threshold (`roadmap-3-diff-plan.md` §3.2): `kept` — the characters
 * of the tokens that stayed, of the longer side's; `runs` — the maximal runs
 * of changed tokens (a removal right before an addition is one); `removed`
 * and `added` — the tokens that went and came.
 */
function measure(a: readonly Counted[], b: readonly Counted[], steps: readonly Step[]): Measure {
    let same = 0;
    let runs = 0;
    let removed = 0;
    let added = 0;
    let inChange = false;
    for (const s of steps) {
        if (s.kind === 'same') {
            same += a[s.i].length;
            inChange = false;
            continue;
        }
        if (s.kind === 'removed') {
            removed++;
        } else {
            added++;
        }
        if (!inChange) {
            runs++;
            inChange = true;
        }
    }
    const longer = longerOf(a, b);
    return { same, kept: longer === 0 ? 1 : same / longer, runs, removed, added };
}

interface Measure {
    /** The characters of the tokens that stayed. */
    same: number;
    kept: number;
    runs: number;
    removed: number;
    added: number;
}

/**
 * Whether a paired paragraph is shown as the old one and the new one: less
 * than half of it stayed, it changed in three places or more, and words of
 * it went and others came (Daniel, 2026-12-10). A paragraph that only gained
 * words — a question that got its answers, notes, references — or only lost
 * them is compared word by word, however many places.
 */
function rewritten(m: Measure): boolean {
    return m.kept < REWRITE_KEPT && m.runs >= REWRITE_RUNS && m.removed > 0 && m.added > 0;
}

/** A token list as a bag: each key, how often, and the characters it counts for. */
type Bag = Map<string, { count: number; length: number }>;

const bagCache = new WeakMap<readonly Counted[], { bag: Bag; size: number }>();

function bagOf(ts: readonly Counted[]): { bag: Bag; size: number } {
    const known = bagCache.get(ts);
    if (known !== undefined) {
        return known;
    }
    const bag: Bag = new Map();
    for (const t of ts) {
        const entry = bag.get(t.key);
        if (entry === undefined) {
            bag.set(t.key, { count: 1, length: t.length });
        } else {
            entry.count++;
        }
    }
    const out = { bag, size: sizeOf(ts) };
    bagCache.set(ts, out);
    return out;
}

/** The characters of the tokens two lists share, each key counted as often as both hold it: what stays in order is at most this. */
function sharedCharacters(a: readonly Counted[], b: readonly Counted[]): number {
    const [small, large] = [bagOf(a).bag, bagOf(b).bag].sort((x, y) => x.size - y.size);
    let shared = 0;
    for (const [key, entry] of small) {
        const other = large.get(key);
        if (other !== undefined) {
            shared += Math.min(entry.count, other.count) * entry.length;
        }
    }
    return shared;
}

/**
 * What pairing may spend on one run of removed and added siblings — cells
 * of the table, `(N+M)·D` of Myers, together. Past it, what two siblings
 * share in any order (`sharedCharacters`) stands in for what they share in
 * order: a paragraph paired on it is checked again where it is compared
 * (`textblock`), so the budget changes how long pairing takes, seldom what
 * is shown.
 */
const PAIR_BUDGET = 1_000_000;

interface Budget {
    left: number;
}

/** Whether two siblings pair, and how alike they are — at most what they share in any order (`bound`). */
interface Likeness {
    kept: number;
    pairs: boolean;
    /** The characters they share: in order, or (not `exact`) in any order. */
    same: number;
    /** Counted in order (the table, Myers), not only bounded by the bag of words. */
    exact: boolean;
}

/** The most `likeness` can find for two siblings: what they share in any order, of the longer one. */
function bound(a: readonly Counted[], b: readonly Counted[]): Likeness {
    const shared = sharedCharacters(a, b);
    const sizeA = bagOf(a).size;
    const sizeB = bagOf(b).size;
    const longer = Math.max(sizeA, sizeB);
    return { kept: longer === 0 ? 1 : shared / longer, pairs: alike(shared, longer, Math.min(sizeA, sizeB)), same: shared, exact: false };
}

/**
 * How alike two siblings are, for pairing (`measure`):
 * `kept`, and whether they pair at all — when at least `PAIR_KEPT` of the
 * longer one stayed, or at least half of the shorter one did. The second
 * keeps a question that gained a note or an answer many times its length a
 * pair, compared word by word (Daniel, 2026-12-10: "however long the
 * addition"), which `PAIR_KEPT` alone would split into removed and added.
 * Past the budget or the cap — a long list edited all through — the bound
 * (`bound`) stands in: such a list is compared item by item, not removed and
 * added whole.
 */
function likeness(a: readonly Counted[], b: readonly Counted[], budget: Budget): Likeness {
    // What the two share in any order bounds what stays in order: most candidates are ruled out without Myers.
    const most = bound(a, b);
    if (!most.pairs || budget.left <= 0) {
        return most;
    }
    const longer = longerOf(a, b);
    const shorter = shorterOf(a, b);
    // A short sibling against a long one: the table is cheaper than Myers, whose work grows with the difference in length.
    let same: number;
    const cells = a.length * b.length;
    if (cells <= LCS_TABLE && cells <= budget.left) {
        budget.left -= cells;
        same = commonCharacters(a, b);
    } else {
        const cap = Math.min(DIFF_CAP, budget.left);
        const edits = diffSequences(a, b, sameKey, cap);
        if (edits === null) {
            // Too long to align here, past the cap or the budget: what the two share in any order stands in.
            budget.left -= cap;
            return most;
        }
        let d = 0;
        same = 0;
        for (const e of edits) {
            if (e.kind !== 'same') {
                d += e.length;
                continue;
            }
            for (let n = e.a; n < e.a + e.length; n++) {
                same += a[n].length;
            }
        }
        budget.left -= (a.length + b.length) * Math.max(1, d);
    }
    return { kept: longer === 0 ? 1 : same / longer, pairs: alike(same, longer, shorter), same, exact: true };
}

/** Whether two siblings that share `same` characters in order pair (`likeness`): `PAIR_KEPT` of the longer, or half of the shorter. */
function alike(same: number, longer: number, shorter: number): boolean {
    return (longer === 0 ? 1 : same / longer) >= PAIR_KEPT || (shorter === 0 ? 1 : same / shorter) >= REWRITE_KEPT;
}

/** Past this many cells (tokens × tokens) pairing uses Myers, not the table (`commonCharacters`). */
const LCS_TABLE = 250_000;

/**
 * The characters of the longest common subsequence of two token lists,
 * weighted by length (the textbook table, one row kept). It bounds what
 * Myers keeps (the most tokens, not the most characters) from above, so a
 * pair it lets through is checked again on Myers' alignment (`textblock`).
 */
function commonCharacters(a: readonly Counted[], b: readonly Counted[]): number {
    const row = new Int32Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
        let diagonal = 0;
        for (let j = 1; j <= b.length; j++) {
            const up = row[j];
            row[j] = a[i - 1].key === b[j - 1].key ? diagonal + a[i - 1].length : Math.max(up, row[j - 1]);
            diagonal = up;
        }
    }
    return row[b.length];
}

// ---------------------------------------------------------------------------
// Formatting inside words that stayed
// ---------------------------------------------------------------------------

/** What differs between two characters' marks, in the hover's words; `null` when nothing visible does. */
interface Difference {
    kind: 'formatting' | 'attributes';
    what: ChangeWhat;
    was: string;
    now: string;
}

function quoted(value: unknown): string {
    return typeof value === 'string' && value !== '' ? `"${value}"` : NONE;
}

function markDifference(base: readonly Mark[], current: readonly Mark[]): Difference | null {
    const a = visibleMarks(base);
    const b = visibleMarks(current);
    const keysA = a.map(markKey);
    const keysB = b.map(markKey);
    const onlyA = a.filter((_, k) => !keysB.includes(keysA[k]));
    const onlyB = b.filter((_, k) => !keysA.includes(keysB[k]));
    if (onlyA.length === 0 && onlyB.length === 0) {
        return null;
    }
    if (onlyA.length === 1 && onlyB.length === 1 && onlyA[0].type === onlyB[0].type) {
        const [m, n] = [onlyA[0], onlyB[0]];
        if (m.type.name === 'link') {
            if (m.attrs.href !== n.attrs.href) {
                return { kind: 'attributes', what: 'link', was: m.attrs.href as string, now: n.attrs.href as string };
            }
            if (!sameLiteral(m.attrs.literal, n.attrs.literal)) {
                return { kind: 'attributes', what: 'attributes', was: (m.attrs.literal as string | null) ?? NONE, now: (n.attrs.literal as string | null) ?? NONE };
            }
            return { kind: 'attributes', what: 'attributes', was: quoted(m.attrs.title), now: quoted(n.attrs.title) };
        }
        // Same mark, same delimiter: only its `{…}` differs.
        if (m.attrs.markup === n.attrs.markup) {
            return { kind: 'attributes', what: 'attributes', was: (m.attrs.literal as string | null) ?? NONE, now: (n.attrs.literal as string | null) ?? NONE };
        }
    }
    return { kind: 'formatting', what: 'formatting', was: markNames(onlyA), now: markNames(onlyB) };
}

/** What differs on an image or a note that stayed, beside its marks: its source (`Image source changed`), its words or `{…}`. */
function nodeDifference(base: Node, current: Node): Difference | null {
    if (base.type.name === 'image') {
        if (base.attrs.src !== current.attrs.src) {
            return { kind: 'attributes', what: 'image', was: base.attrs.src as string, now: current.attrs.src as string };
        }
        for (const name of ['literal', 'alt', 'title']) {
            if (name === 'literal' ? !sameLiteral(base.attrs.literal, current.attrs.literal) : base.attrs[name] !== current.attrs[name]) {
                const side = (v: unknown) => (name === 'literal' ? (v as string | null) ?? NONE : v ? `${name}="${v as string}"` : NONE);
                return { kind: 'attributes', what: 'attributes', was: side(base.attrs[name]), now: side(current.attrs[name]) };
            }
        }
        return null;
    }
    if (base.attrs.literal !== undefined && !sameLiteral(base.attrs.literal, current.attrs.literal)) {
        return { kind: 'attributes', what: 'attributes', was: (base.attrs.literal as string | null) ?? NONE, now: (current.attrs.literal as string | null) ?? NONE };
    }
    return null;
}

const sameDifference = (x: Difference, y: Difference) => x.kind === y.kind && x.what === y.what && x.was === y.was && x.now === y.now;

/**
 * The formatting of the tokens that stayed, compared character by character
 * in order (`stayed`), each maximal run of one difference one change — runs
 * with the same difference in neighbouring tokens merged, the spaces between
 * them taken along: `*Der Tee ist heiß*` → `_Der Tee ist heiß_` is one change.
 * A token that changed, or a note's edge, ends a run (`close`).
 */
class FormattingRuns {
    private run: Change | null = null;
    private difference: Difference | null = null;

    constructor(private readonly list: Change[], private readonly blockPos: number) { }

    /** A token that stayed (`p` in base, `q` in current). */
    stayed(p: Token, q: Token): void {
        const at = this.blockPos;
        if (p.kind === 'edge') {
            // No run goes into or out of a note. A note's `{…}`, on its open edge: the whole note is what changed.
            this.close();
            const d = p.edge === 'open' ? nodeDifference(p.units[0].node as Node, q.units[0].node as Node) : null;
            if (d !== null) {
                this.list.push({ kind: d.kind, what: d.what, from: at + q.from, to: at + q.from + (q.units[0].node as Node).nodeSize, was: d.was, now: d.now, barAt: at });
            }
            return;
        }
        if (p.kind === 'leaf') {
            const d = nodeDifference(p.units[0].node as Node, q.units[0].node as Node);
            if (d !== null) {
                this.close();
                this.list.push({ kind: d.kind, what: d.what, from: at + q.from, to: at + q.to, was: d.was, now: d.now, barAt: at });
            }
        }
        // Units of a token that stayed pair one to one; where a word's NFC
        // spans a different number of them (composed across units), the
        // current side's last ones are compared with the earlier side's last.
        q.units.forEach((v, n) => {
            const u = p.units[Math.min(n, p.units.length - 1)];
            this.character(markDifference(u.marks, v.marks), v.from, v.to);
        });
    }

    /** The run so far, as a change. */
    close(): void {
        if (this.run !== null) {
            this.list.push(this.run);
        }
        this.run = null;
        this.difference = null;
    }

    private character(d: Difference | null, from: number, to: number): void {
        if (d === null) {
            this.close();
            return;
        }
        if (this.run !== null && this.difference !== null && sameDifference(this.difference, d)) {
            this.run.to = this.blockPos + to;
            return;
        }
        this.close();
        this.difference = d;
        this.run = { kind: d.kind, what: d.what, from: this.blockPos + from, to: this.blockPos + to, was: d.was, now: d.now, barAt: this.blockPos };
    }
}

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

/** A child with its position in its document. */
interface Placed {
    node: Node;
    pos: number;
}

function childrenOf(parent: Node, contentStart: number): Placed[] {
    const out: Placed[] = [];
    parent.forEach((node, offset) => {
        out.push({ node, pos: contentStart + offset });
    });
    return out;
}

const PARAGRAPH_LIKE: ReadonlySet<string> = new Set(['paragraph', 'heading']);
const LISTS: ReadonlySet<string> = new Set(['bullet_list', 'ordered_list']);

/** Whether two siblings may be compared inside: one kind, or a paragraph and a heading, or two lists. */
function pairable(x: Node, y: Node): boolean {
    return x.type === y.type
        || (PARAGRAPH_LIKE.has(x.type.name) && PARAGRAPH_LIKE.has(y.type.name))
        || (LISTS.has(x.type.name) && LISTS.has(y.type.name));
}

/** A table's shape: each row's number of cells. */
function shapeOf(table: Node): string {
    const rows: number[] = [];
    table.forEach(row => {
        rows.push(row.childCount);
    });
    return rows.join(',');
}

/** A pair of textblocks compared word by word, as measured (`diffDocs`' `measured`): what the threshold was decided on. */
export interface PairMeasure {
    base: Node;
    current: Node;
    kept: number;
    runs: number;
    /** The tokens that went, and that came. */
    removed: number;
    added: number;
    /** Shown as the old paragraph and the new one (`rewritten`). */
    rewritten: boolean;
}

/** A run of removed siblings, the added ones in their place (`at`), and which of them pair. */
interface Region {
    removed: readonly Placed[];
    added: readonly Placed[];
    at: number;
    pairs: readonly Pairing[];
}

/** How the children of two nodes compare: those that stayed (`edits`), and the regions between them. */
interface Plan {
    xs: readonly Placed[];
    edits: readonly Edit[];
    regions: readonly Region[];
}

/** The children of `a` (content at `aStart`) against those of `b` (content at `bStart`): Myers by visible signature, each region paired (`pairUp`). */
function planOf(a: Node, aStart: number, b: Node, bStart: number): Plan {
    const xs = childrenOf(a, aStart);
    const ys = childrenOf(b, bStart);
    const edits = diffSequences(xs, ys, (x, y) => visibleKey(x.node) === visibleKey(y.node), DIFF_CAP)
        ?? [{ kind: 'removed' as const, a: 0, b: 0, length: xs.length }, { kind: 'added' as const, a: xs.length, b: 0, length: ys.length }];
    const regions: Region[] = [];
    for (let k = 0; k < edits.length; k++) {
        const e = edits[k];
        if (e.kind === 'same') {
            continue;
        }
        const removed = e.kind === 'removed' ? xs.slice(e.a, e.a + e.length) : [];
        const next = e.kind === 'removed' ? edits[k + 1] : e;
        const added = next !== undefined && next.kind === 'added' ? ys.slice(next.b, next.b + next.length) : [];
        if (e.kind === 'removed' && next !== undefined && next.kind === 'added') {
            k++;
        }
        // Where the region ends in the current document: after what came, else where what went stood.
        const at = added.length > 0 ? added[0].pos : ys[e.b]?.pos ?? bStart + b.content.size;
        regions.push({ removed, added, at, pairs: pairUp(removed, added) });
    }
    return { xs, edits, regions };
}

/**
 * Whether a container's children come through: the characters of the
 * children that stayed, and of those its paired children share, are at least
 * half of the shorter side's (`REWRITE_KEPT`, the line of a paragraph
 * rewritten; on the shorter side, as `alike`'s second clause, so a list that
 * only grew or only shrank does). A list replaced by another one on its
 * subject shares words, not items: below the line.
 */
function comesThrough(plan: Plan, a: Node, b: Node): boolean {
    let through = 0;
    for (const e of plan.edits) {
        if (e.kind === 'same') {
            for (let n = e.a; n < e.a + e.length; n++) {
                through += sizeOf(countedOf(plan.xs[n].node));
            }
        }
    }
    for (const region of plan.regions) {
        for (const p of region.pairs) {
            through += p.same;
        }
    }
    return through >= REWRITE_KEPT * shorterOf(countedOf(a), countedOf(b));
}

class Differ {
    readonly list: Change[] = [];

    constructor(private readonly measured?: (pair: PairMeasure) => void) { }

    /** The children of `a` (content at `aStart`) against those of `b` (content at `bStart`). */
    children(a: Node, aStart: number, b: Node, bStart: number): void {
        this.apply(planOf(a, aStart, b, bStart));
    }

    /** The changes of a plan (`planOf`): each region's removed, added and paired siblings. */
    private apply(plan: Plan): void {
        for (const region of plan.regions) {
            this.region(region);
        }
    }

    /** A run of removed siblings and the added ones in their place (`at`, where it starts in the current doc): paired by kind and what stayed, the rest whole. */
    private region({ removed, added, at, pairs }: Region): void {
        let r = 0;
        let a = 0;
        // The position in the current document the next removed block is drawn at: before the next added one, else at the region's end.
        const end = added.length > 0 ? added[added.length - 1].pos + added[added.length - 1].node.nodeSize : at;
        const widgetAt = () => (a < added.length ? added[a].pos : end);
        for (const p of [...pairs, null]) {
            const [pr, pa] = p === null ? [removed.length, added.length] : [p.r, p.a];
            while (r < pr) {
                this.removedBlock(removed[r++], widgetAt());
            }
            while (a < pa) {
                this.addedBlock(added[a++]);
            }
            if (p !== null) {
                this.pair(removed[pr], added[pa], p.exact);
                r = pr + 1;
                a = pa + 1;
            }
        }
    }

    private removedBlock(x: Placed, at: number): void {
        this.list.push({ kind: 'removed', from: at, to: at, removed: { from: x.pos, to: x.pos + x.node.nodeSize, block: true }, barAt: at });
    }

    private addedBlock(y: Placed): void {
        this.list.push({ kind: 'added', from: y.pos, to: y.pos + y.node.nodeSize, block: true, barAt: y.pos });
    }

    /**
     * Two siblings paired: compared inside, by family. A container paired on
     * the words it shares in any order only (`exact` false: too long to
     * align when pairing) is compared inside when its children come through
     * (`comesThrough`); else it is the old one removed and the new one added.
     */
    private pair(x: Placed, y: Placed, exact: boolean): void {
        const family = nodeFamily(y.node);
        if (family === 'textblock') {
            this.textblock(x, y, false);
        } else if (family === 'atom') {
            this.atom(x, y);
        } else if (y.node.type.name === 'table') {
            this.table(x, y);
        } else {
            const plan = planOf(x.node, x.pos + 1, y.node, y.pos + 1);
            if (!exact && !comesThrough(plan, x.node, y.node)) {
                this.removedBlock(x, y.pos);
                this.addedBlock(y);
                return;
            }
            this.blockAttributes(x, y, { from: y.pos, to: y.pos + y.node.nodeSize });
            this.apply(plan);
        }
    }

    /**
     * The block's own visible attributes: `Attributes changed — was {.x}, now
     * {.y}` over `range`. A list that changed its kind is one; a heading's
     * level and a paragraph turned heading are its block type, said apart.
     */
    private blockAttributes(x: Placed, y: Placed, range: { from: number; to: number }): void {
        const own = (node: Node) => {
            const attrs = visibleAttrs(node);
            delete attrs.level;
            return JSON.stringify(attrs);
        };
        if (x.node.type === y.node.type ? own(x.node) === own(y.node) : blockLiteral(x.node, 'rendered') === blockLiteral(y.node, 'rendered')) {
            return;
        }
        this.list.push({ kind: 'attributes', what: 'attributes', ...range, was: blockLiteral(x.node), now: blockLiteral(y.node), barAt: y.pos });
    }

    private atom(x: Placed, y: Placed): void {
        if (x.node.type !== y.node.type || atomContent(x.node) !== atomContent(y.node)) {
            this.list.push({ kind: 'source', from: y.pos, to: y.pos + y.node.nodeSize, barAt: y.pos });
            return;
        }
        this.blockAttributes(x, y, { from: y.pos, to: y.pos + y.node.nodeSize });
    }

    /** A table of the same shape cell by cell; of another shape (a row or a column added or gone) framed as a whole. */
    private table(x: Placed, y: Placed): void {
        if (shapeOf(x.node) !== shapeOf(y.node)) {
            this.list.push({ kind: 'source', from: y.pos, to: y.pos + y.node.nodeSize, barAt: y.pos });
            return;
        }
        this.blockAttributes(x, y, { from: y.pos, to: y.pos + y.node.nodeSize });
        const rowsX = childrenOf(x.node, x.pos + 1);
        const rowsY = childrenOf(y.node, y.pos + 1);
        rowsY.forEach((rowY, r) => {
            const cellsX = childrenOf(rowsX[r].node, rowsX[r].pos + 1);
            childrenOf(rowY.node, rowY.pos + 1).forEach((cellY, c) => {
                if (visibleKey(cellsX[c].node) !== visibleKey(cellY.node)) {
                    this.textblock(cellsX[c], cellY, true);
                }
            });
        });
    }

    /**
     * Two paired textblocks: rewritten as a whole, or word by word with the
     * formatting of the words that stayed. A cell is never removed as a block
     * (a table's rows are fixed): a rewritten cell is its words replaced.
     */
    private textblock(x: Placed, y: Placed, cell: boolean): void {
        const ta = tokensOf(x.node);
        const tb = tokensOf(y.node);
        const edits = diffSequences(ta, tb, sameKey, DIFF_CAP);
        let steps: Step[] | null = null;
        if (edits === null) {
            console.warn('Changes: a paragraph too different to compare word by word is shown as rewritten.');
        } else {
            // Measured on the words as they align, before a note that came or went takes the words inside it along (`wholeNotes`).
            const aligned = stepsOf(edits);
            const measured = measure(ta, tb, aligned);
            if (!cell && !alike(measured.same, longerOf(ta, tb), shorterOf(ta, tb))) {
                // Paired on the table's count (`commonCharacters`), which can keep more than Myers does: not alike enough after all.
                this.removedBlock(x, y.pos);
                this.addedBlock(y);
                return;
            }
            const whole = rewritten(measured);
            this.measured?.({ base: x.node, current: y.node, ...measured, rewritten: whole });
            steps = whole ? null : wholeNotes(aligned, ta, tb);
        }
        if (steps === null) {
            this.list.push(cell
                ? { kind: 'replaced', from: y.pos + 1, to: y.pos + y.node.nodeSize - 1, removed: { from: x.pos + 1, to: x.pos + x.node.nodeSize - 1, block: false }, barAt: y.pos }
                : { kind: 'replaced', from: y.pos, to: y.pos + y.node.nodeSize, removed: { from: x.pos, to: x.pos + x.node.nodeSize, block: true }, block: true, barAt: y.pos });
            return;
        }
        const content = { from: y.pos + 1, to: y.pos + y.node.nodeSize - 1 };
        if (blockTypeName(x.node) !== blockTypeName(y.node)) {
            this.list.push({ kind: 'formatting', what: 'block-type', ...content, was: blockTypeName(x.node), now: blockTypeName(y.node), barAt: y.pos });
        }
        this.blockAttributes(x, y, content);
        this.words(steps, ta, tb, x.pos, y.pos);
    }

    /** Each run of changed tokens one change; inside tokens that stayed, each run of other formatting one (adjacent equal ones merged). */
    private words(steps: readonly Step[], ta: readonly Token[], tb: readonly Token[], xPos: number, yPos: number): void {
        const formatting = new FormattingRuns(this.list, yPos);
        let k = 0;
        while (k < steps.length) {
            const s = steps[k];
            if (s.kind === 'same') {
                formatting.stayed(ta[s.i], tb[s.j]);
                k++;
                continue;
            }
            formatting.close();
            const gone: Token[] = [];
            const came: Token[] = [];
            while (k < steps.length && steps[k].kind !== 'same') {
                const t = steps[k];
                if (t.kind === 'removed') {
                    gone.push(ta[t.i]);
                } else if (t.kind === 'added') {
                    came.push(tb[t.j]);
                }
                k++;
            }
            this.wordChange(gone, came, steps[k], tb, xPos, yPos);
        }
        formatting.close();
    }

    /** One run of changed tokens: added, removed (drawn before the next word that stayed), or replaced. */
    private wordChange(gone: readonly Token[], came: readonly Token[], after: Step | undefined, tb: readonly Token[], xPos: number, yPos: number): void {
        // A loop, not Math.min(...): a spread of a long list overflows the call stack.
        const span = (ts: readonly Token[]) => {
            let from = Infinity;
            let to = -Infinity;
            for (const t of ts) {
                from = Math.min(from, t.from);
                to = Math.max(to, t.to);
            }
            return { from, to };
        };
        const removed = gone.length > 0 ? (() => {
            const r = span(gone);
            return { from: xPos + r.from, to: xPos + r.to, block: false };
        })() : undefined;
        if (came.length > 0) {
            const r = span(came);
            this.list.push({ kind: removed === undefined ? 'added' : 'replaced', from: yPos + r.from, to: yPos + r.to, ...(removed === undefined ? {} : { removed }), barAt: yPos });
            return;
        }
        if (removed === undefined) {
            return;
        }
        // Before the next token that stayed; at the end of the block, right after its last token; in an empty block, at its start.
        const at = after !== undefined && after.kind === 'same' ? tb[after.j].from : tb.length > 0 ? tb[tb.length - 1].to : 1;
        this.list.push({ kind: 'removed', from: yPos + at, to: yPos + at, removed, barAt: yPos });
    }
}

/**
 * A note that came or went is one change, words inside it included: a word
 * that became a sidenote's reference (`Tee` → `++Tee|…++`) is no word that
 * stayed between two edges that came — the note around it is new. The words
 * between an edge pair that came (or went) are taken as replaced, and the
 * steps regrouped so that each region is its removals, then its additions.
 */
function wholeNotes(steps: Step[], ta: readonly Token[], tb: readonly Token[]): Step[] {
    const forced = new Set<number>();
    const mark = (side: 'removed' | 'added', tokens: readonly Token[]) => {
        // Where each token of that side stands among the steps.
        const stepAt = new Map<number, number>();
        steps.forEach((s, n) => {
            if (s.kind !== 'added' && side === 'removed') {
                stepAt.set(s.i, n);
            } else if (s.kind !== 'removed' && side === 'added') {
                stepAt.set(s.j, n);
            }
        });
        tokens.forEach((t, n) => {
            if (t.edge !== 'open' || steps[stepAt.get(n) as number].kind !== side) {
                return;
            }
            const close = tokens.findIndex((c, m) => m > n && c.edge === 'close' && c.noteAt === t.noteAt);
            if (close < 0 || steps[stepAt.get(close) as number].kind !== side) {
                return;
            }
            for (let m = n + 1; m < close; m++) {
                const at = stepAt.get(m) as number;
                if (steps[at].kind === 'same') {
                    forced.add(at);
                }
            }
        });
    };
    mark('removed', ta);
    mark('added', tb);
    if (forced.size === 0) {
        return steps;
    }
    const out: Step[] = [];
    let k = 0;
    while (k < steps.length) {
        if (steps[k].kind === 'same' && !forced.has(k)) {
            out.push(steps[k++]);
            continue;
        }
        const gone: Step[] = [];
        const came: Step[] = [];
        while (k < steps.length && !(steps[k].kind === 'same' && !forced.has(k))) {
            const s = steps[k++];
            if (s.kind === 'same') {
                gone.push({ kind: 'removed', i: s.i });
                came.push({ kind: 'added', j: s.j });
            } else {
                (s.kind === 'removed' ? gone : came).push(s);
            }
        }
        for (const s of gone.concat(came)) {
            out.push(s);
        }
    }
    return out;
}

/** A removed sibling (`r`) paired with an added one (`a`), with what they share (`likeness`). */
interface Pairing {
    r: number;
    a: number;
    same: number;
    exact: boolean;
}

/**
 * Removed and added siblings paired for a closer look: left to right, each
 * removed one with the most alike later added one of its kind (`likeness`).
 * Candidates are tried most alike in any order first (`bound`), and no
 * further once the best found keeps more than the next one could; all of a
 * run shares one budget (`PAIR_BUDGET`).
 */
function pairUp(removed: readonly Placed[], added: readonly Placed[]): Pairing[] {
    const pairs: Pairing[] = [];
    const budget: Budget = { left: PAIR_BUDGET };
    if (removed.length * added.length > PAIR_SEARCH) {
        for (let k = 0; k < Math.min(removed.length, added.length); k++) {
            if (!pairable(removed[k].node, added[k].node)) {
                continue;
            }
            const like = likeness(countedOf(removed[k].node), countedOf(added[k].node), budget);
            if (like.pairs) {
                pairs.push({ r: k, a: k, same: like.same, exact: like.exact });
            }
        }
        return pairs;
    }
    let from = 0;
    removed.forEach((x, r) => {
        const tokens = countedOf(x.node);
        const candidates: { a: number; most: Likeness }[] = [];
        for (let a = from; a < added.length; a++) {
            if (!pairable(x.node, added[a].node)) {
                continue;
            }
            const most = bound(tokens, countedOf(added[a].node));
            if (most.pairs) {
                candidates.push({ a, most });
            }
        }
        if (budget.left <= 0) {
            // Out of budget: the next added sibling, where an edit in place leaves it, if it may pair at all.
            if (candidates.length > 0 && candidates[0].a === from) {
                pairs.push({ r, a: from, same: candidates[0].most.same, exact: false });
                from++;
            }
            return;
        }
        candidates.sort((p, q) => q.most.kept - p.most.kept || p.a - q.a);
        let best: Pairing | null = null;
        let bestKept = -1;
        for (const { a, most } of candidates) {
            if (most.kept < bestKept) {
                break;
            }
            const like = likeness(tokens, countedOf(added[a].node), budget);
            if (like.pairs && (like.kept > bestKept || (like.kept === bestKept && best !== null && a < best.a))) {
                best = { r, a, same: like.same, exact: like.exact };
                bestKept = like.kept;
            }
        }
        if (best !== null) {
            pairs.push(best);
            from = best.a + 1;
        }
    });
    return pairs;
}

/**
 * The changes of `current` against `base`, in the current document's order.
 * `baseText` and `currentText`, where given, tell identical sides from
 * sides whose difference is invisible. `measured` hears each pair of
 * textblocks compared word by word (the history check, `changes.history.test.ts`).
 */
export function diffDocs(base: Node, current: Node, baseText?: string, currentText?: string, measured?: (pair: PairMeasure) => void): Changes {
    const identical = baseText !== undefined && currentText !== undefined ? baseText === currentText : base.eq(current);
    const differ = new Differ(measured);
    if (!identical && visibleKey(base) !== visibleKey(current)) {
        differ.children(base, 0, current, 0);
    }
    const list = differ.list
        .map((change, order) => ({ change, order }))
        .sort((p, q) => p.change.from - q.change.from || p.order - q.order)
        .map(p => p.change);
    return { list, invisibleOnly: !identical && list.length === 0, identical };
}
