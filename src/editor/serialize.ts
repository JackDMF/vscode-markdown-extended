/* eslint-disable @typescript-eslint/naming-convention -- the serializer tables are keyed by the schema's node names, which ProseMirror spells in snake_case */
import { MarkdownSerializer, MarkdownSerializerState } from 'prosemirror-markdown';
import { Fragment, Mark, Node } from 'prosemirror-model';
import { Transform } from 'prosemirror-transform';
import type { Mapping } from 'prosemirror-transform';
import { ALPHANUMERIC, INLINE_MARKERS, KBD_MARKERS, NOTE_SEPARATOR, NOTE_SYNTAX, plainWikiEmbed, sidebarCanClose, sidebarCanOpen } from '../syntax/markers';
import { ADDRESS_PRETEST, TypedAddress, addressMarkOf, addressesIn, textAsWritten, wwwIn } from './addresses';
import { AttrPair, NOTE_SYNTAX_CHARS, fenceHolder, joinAttrs, parseAttrsLiteral, sameAttrs } from './attrs';
import { DEFAULT_FENCE, fenceOf, savedFence, savedOpeningLine } from './fences';
import { Environment, Token } from '../@types/markdown-it';
import { AttrsCut, attrsCutsIn, attrsGivenTo } from '../plugin/markdownItAttrs';
import { MDTable, TableAlign as MDTableAlign } from '../services/table/mdTable';
import { NOTE_NODES, SOURCE_NODES, TableAlign, WRAPPER_NODES, editorSchema, footnoteSpelling } from './schema';
import { HAS_AN_EMOJI } from './sourceReason';
import { parseDocument } from './parse';
import { inPlaceEnv } from './footnoteEngine';
import { NOTE_CLOSE_TOKENS, NOTE_OPEN_TOKENS } from './blocks';
import { INLINE_LITERAL_HOLDERS, holderOfCarrier, namesOf } from './inlineLiterals';
import { markNoun, noteNoun, partLabel } from './refusal';
import { Said, said, value } from './tips';
import { VERB, quotedVerb } from './verbs';
import { HOLD_CLOSE, HOLD_OPEN, HOLD_RE, characterCount, wrapInline } from './wrap';
import { MarkdownIt } from '../@types/markdown-it';
import { CHARACTER_REFERENCE } from '../plugin/markdownItSidenote';
import { SHORTCUT_PRETEST, shortcutEscapes } from './emojiShortcuts';
import { InlineEngineDefinition, ReadAutoLink, ReadSidebar, attrsEngineFor, currentInlineDefinition, currentInlineEngine, frontMatterEngineFor, currentReadsWikiEmbeds, placesOf as placesOfText, readAutoLinks, readSidebars, setCurrentInlineDefinition, sidebarsIn } from './inlineEngine';

/**
 * Writing the editor's document back to Markdown.
 *
 * A top-level block that still has its `src` is emitted as that slice, byte for
 * byte; so are front matter, raw blocks and an expansion's directive line, which
 * are never re-serialized. Only an editable block whose `src` the fidelity
 * plugin cleared is written by the rules below, and those rules are chosen to be
 * **stable**: serializing a changed block, parsing the result and serializing
 * again yields the same text, so a block saved twice is one diff, not two.
 */

export interface SerializeOptions {
    /**
     * The width a paragraph with no `wrapWidth` of its own is wrapped at: a new
     * one at exactly this, one that was a single line at the larger of this and
     * that line's width (`lineWidth`). The host passes its setting (default 90).
     */
    defaultWrap: number;
    /**
     * A paragraph or heading whose closing spaces are written, where they are
     * otherwise dropped: the caret's, while the page's completion list is
     * asked or open after a space typed at its end (`webview/completion.ts`),
     * so the providers see the space and the caret after it maps exactly. The
     * parser drops them again, so the block reads back the same. Never set for
     * a save, nor for the read-back's writer.
     */
    keepTrailingSpace?: Node | null;
}

/** The spaces `node` ends with, where `options` keeps them (`keepTrailingSpace`); `''` for every other node. */
function keptTrailingSpace(node: Node, options: SerializeOptions): string {
    if (options.keepTrailingSpace !== node || !node.lastChild?.isText) {
        return '';
    }
    return / +$/.exec(node.lastChild.text ?? '')?.[0] ?? '';
}

/**
 * How an address is written where it does not read back bare with the text
 * after it escaped: still bare, the character after it without its backslash,
 * which would be read into it (`open`: `[see https://x.de/a]`, `unescapedRun`);
 * in `<…>`; as `[text](href)` (a link's), or with the text around it, escaped
 * as any text (`text`, a typed one's). `split`: a `scheme://` in text, kept from
 * being read as an address with what is written after it (`https:\//`).
 */
type AddressForm = 'open' | 'angle' | 'inline' | 'text' | 'split';

/**
 * An address a trial wrote bare — a link read with linkify, or one in text
 * (`typedAddresses`): the textblock and the address's place in it
 * (`AddressForms`), where it starts in the trial's text, its text and
 * address, and how it is written if it does not read back so.
 */
interface BareLink {
    parent: Node;
    place: string;
    start: number;
    text: string;
    href: string;
    otherwise: AddressForm;
}

/** A `scheme://` a trial wrote in text: no address there (`https://` with nothing typed after it yet), or one its place takes no form of (a `|` in it, in a table cell). */
interface HollowAddress {
    parent: Node;
    place: string;
    scheme: string;
}

/** The addresses not written bare, by the textblock that holds them and their place in it: a link's child index, a typed one's with its number in that text (`3:0`). */
type AddressForms = Map<Node, Map<string, AddressForm>>;

/** A text a trial's `esc` wrote holding a shortcut: as escaped but for its shortcuts, and where it starts in the trial's text. */
interface EscapedText {
    base: string;
    start: number;
}

/**
 * The shortcut escapes of the textblock being written (`OrderedInlineState.judged`),
 * by the order of the `esc` calls that write a text holding a shortcut: the
 * k-th such call takes the k-th entry, when it is called with that entry's
 * text; `at`, the places in it a backslash goes, is `null` where the trial
 * could not tell where that text stands in what it wrote. `next` counts the
 * calls made so far.
 */
interface ShortcutPlan {
    next: number;
    entries: { base: string; at: number[] | null }[];
}

/** The parts of prosemirror-markdown's state it keeps internal but a wrapping serializer has to read. Stable since 1.0. */
interface StateInternals {
    out: string;
    delim: string;
    inAutolink: boolean | undefined;
    /** Whether the list being written is tight (`renderList`). */
    inTightList: boolean | undefined;
    /** Which form the link being written takes; this module's own field. */
    linkForm?: LinkForm;
    /** The addresses that would not read back bare, and how each is written instead (`OrderedInlineState.judged`); this module's own field. */
    addressForms?: AddressForms;
    /** Where a trial wrote each bare address, in its output (`OrderedInlineState.trial`); this module's own field. */
    bareLinks?: BareLink[];
    /** What a trial wrote that is no address yet (`OrderedInlineState.trial`); this module's own field. */
    hollowAddresses?: HollowAddress[];
    /** Where a trial's `esc` wrote each text holding a shortcut, in its output, which it writes with no shortcut escaped (`OrderedInlineState.trial`); this module's own field. */
    escapedTexts?: EscapedText[];
    /** The shortcut escapes of the textblock being written (`OrderedInlineState.judged`); this module's own field. */
    shortcutPlan?: ShortcutPlan;
    /** Which part of a note is being written, when one is; this module's own field (see `writeNote`). */
    notePart?: NotePart;
    /** The marker character of the note being written (`+`, `!`), when one is; this module's own field. */
    noteMarker?: string;
    /** Whether a table cell is being written (`writeTable`); this module's own field. */
    inTableCell?: boolean;
    /** How a hard break is written in the footnote entry being written (`footnote_entry`), when one is; this module's own field. */
    entryBreak?: string;
    /** The paragraph written next is a footnote entry's first, its `[^label]: ` written already: that head counts as wide as the indent of its lines after it (`footnote_entry`, plan §3a). */
    entryHead?: boolean;
    /** prosemirror-markdown's own: the block whose separator is still to be written, if any. */
    closed: unknown;
    /** prosemirror-markdown's own: write the pending block separator, `size` newlines' worth. */
    flushClose(size?: number): void;
    /** prosemirror-markdown's own: the serializer's node writers and mark specs, which a state of its own is made with. */
    nodes: unknown;
    marks: unknown;
    /** prosemirror-markdown's own: whether the output is at the start of a block, where a line-start character is escaped. */
    atBlockStart: boolean;
    /** prosemirror-markdown's own: the serializer spec of the mark named `name`. */
    getMark(name: string): MarkSpec;
    /** prosemirror-markdown's own: whether the next node from `index` that is not a hard break carries `marks` as its first marks. */
    isMarkAhead(parent: Node, index: number, marks: readonly Mark[]): boolean;
}

/** A mark's entry in the serializer's table (prosemirror-markdown's `MarkSerializerSpec`, which it does not export). */
type MarkSpec = ConstructorParameters<typeof MarkdownSerializer>[1][string];

/**
 * `text` with every marker character that stands in a run of two or more
 * replaced — each run would be the note's closing marker to the plugin's raw
 * search, escaped or not. A single one pairs with nothing: a destination ends
 * at `)`, a title at `"`.
 */
function breakMarkerRuns(text: string, ch: string | undefined, replace: (ch: string) => string): string {
    if (ch === undefined) {
        return text;
    }
    const run = new RegExp(`\\${ch}{2,}`, 'g');
    return text.replace(run, found => Array.from(found, replace).join(''));
}

/**
 * The parts of a note whose text needs more than CommonMark escaping. A
 * reference ends at the first `|`, which `markdownItSidenote.ts` finds in the
 * raw source before any backslash escape is read; a left sidebar ends at the
 * first `$`, a right one at the first `@`, that the inline parser reads as a
 * marker (`sidebarCanClose`), outside code, links and escapes. Those
 * characters are written as numeric character references in their part,
 * which the inline parser of the part turns back into the character, and
 * which no rule reads as a marker. A note ends at its marker pair,
 * which the escape of `ESCAPE_EXTRA` breaks up in text (`\+\+`); in a link's
 * destination and title, which take no backslash escape, a run of the marker
 * character is percent-encoded or a character reference (`breakMarkerRuns`),
 * and a bare or angle link holding one is written inline (`standsRaw`). Text under the
 * raw marks — code, and the terminator under sup and sub — has no escape at
 * all; the editor refuses to make it (`unwritableInNote`). In a sidebar
 * nothing is refused: the sidebar rule skips a code span whole, and text under
 * superscript and subscript keeps the backslash escape (`\$`), which their
 * plugins unescape and read no character reference in.
 */
export type NotePart = 'ref' | 'body' | 'left' | 'right';

/** Where an atom is written: a table cell, a note's part and the note's marker (`writtenAtom`; the positions read it too). */
export interface AtomPlace {
    inTableCell?: boolean;
    notePart?: NotePart;
    noteMarker?: string;
}

/** The character each part must not hold raw, as the escaped form `esc` gives it, and what it is written as instead. */
const PART_TERMINATORS: Readonly<Record<NotePart, { escaped: RegExp; raw: string; entity: string } | null>> = {
    ref: { escaped: /\|/g, raw: '|', entity: '&#124;' },
    body: null,
    left: { escaped: /\\\$/g, raw: '$', entity: '&#36;' },
    right: { escaped: /\\@/g, raw: '@', entity: '&#64;' },
};

function internals(state: MarkdownSerializerState): StateInternals {
    return state as unknown as StateInternals;
}

/**
 * An atom's source as it is written where it stands, from its plain form: a
 * wiki embed's is `plainWikiEmbed` of its source (the encodings below read
 * back, every other escape kept). Only a character the place reads as its own
 * syntax is encoded: in a table cell a `|` no backslash precedes (the table
 * plugin's reading: any backslash before it escapes it) as `\|` and a bare
 * backtick as `&#96;`; in a note's part its terminator (`PART_TERMINATORS`),
 * bare or escaped (the notes plugin finds it in the raw source either way),
 * and a run of the note's marker character as character references. The embed
 * plugin reads its name with escapes and references resolved
 * (`markdownItWikiEmbed.ts`), so each form is the same embed to it and to Foam,
 * and a block read from the file is written back as it was read.
 */
export function writtenAtom(plain: string, place: AtomPlace): string {
    // A source as characters: an escape pair is one, `\|` stands for `|`.
    const units = plain.match(/\\.|[^]/g) ?? [];
    const charOf = (unit: string) => (unit.length === 2 ? unit[1] : unit);
    const terminator = place.notePart === undefined ? null : PART_TERMINATORS[place.notePart];
    const marker = place.noteMarker;
    const written = units.map((unit, i) => {
        const ch = charOf(unit);
        if (terminator !== null && ch === terminator.raw) {
            return terminator.entity;
        }
        if (marker !== undefined && ch === marker && (charOf(units[i - 1] ?? '') === marker || charOf(units[i + 1] ?? '') === marker)) {
            return MARKER_REFERENCES[ch] ?? unit;
        }
        if (place.inTableCell && unit === '`') {
            return '&#96;';
        }
        return unit;
    }).join('');
    return place.inTableCell ? written.replace(/(?<!\\)\|/g, '\\|') : written;
}

/**
 * Escape a `!` that ends the output, unless a backslash already escapes it,
 * before a `[` that would make it part of the next construct: `![` an image,
 * `![[` a wiki embed. An escaped backslash (`\\!`) leaves the `!` bare, so the
 * backslashes before it are counted.
 */
function escapeTrailingBang(st: StateInternals): void {
    if (!st.out.endsWith('!')) {
        return;
    }
    let backslashes = 0;
    while (st.out.charAt(st.out.length - 2 - backslashes) === '\\') {
        backslashes++;
    }
    if (backslashes % 2 === 0) {
        st.out = st.out.slice(0, -1) + '\\!';
    }
}

// ---------------------------------------------------------------------------
// Escaping
// ---------------------------------------------------------------------------

/**
 * What prosemirror-markdown's CommonMark escaping does not cover and this
 * engine would otherwise read as syntax: an HTML tag or entity (`html: true`),
 * `==mark==`, `^sup^`, `++sidenote++`, `!!marginal note!!`, the sidebars'
 * markers — every `$`, which VS Code's math reads after a letter too
 * (`x$y$`), and an `@` where one could open (`sidebarCanOpen`: no ASCII letter
 * or digit right before it, as far as the text being escaped shows — its first
 * character is escaped either way; one that cannot open closes nothing, every
 * one that could being escaped: `a@b.c` and `Text@` stay as written), and an
 * emoji shortcode. Each gets a CommonMark backslash escape, which every rule
 * respects because the escape is consumed before they see the character. One
 * alternative per syntax, joined under the `u` flag. An emoji shortcut is
 * escaped after these, in the text they leave (`OrderedInlineState.esc`).
 */
const ESCAPE_EXTRA_PARTS: readonly string[] = [
    /<(?=[A-Za-z/!?])/.source, // an HTML tag
    /&(?=#?[0-9A-Za-z]+;)/.source, // an entity
    /=(?==)|(?<==)=/.source, // ==mark==
    /\+(?=\+)|(?<=\+)\+/.source, // ++sidenote++
    /!(?=!)|(?<=!)!/.source, // !!marginal note!!
    /[$^]|(?<![A-Za-z0-9])@/.source, // `$` (a left sidebar, VS Code's math), ^sup^, an `@` that could open
    /:(?=[A-Za-z_+-][\w+-]*:)/.source, // an emoji shortcode
];
const ESCAPE_EXTRA = new RegExp(ESCAPE_EXTRA_PARTS.join('|'), 'gu');

/** `text` with a backslash before the character at each of `at`, places of `text` in ascending order. */
function backslashedAt(text: string, at: readonly number[]): string {
    let written = '';
    let last = 0;
    for (const place of at) {
        written += `${text.slice(last, place)}\\`;
        last = place;
    }
    return written + text.slice(last);
}

/**
 * `escaped`, the library's escape of `text`, with each run of `_` written
 * whole: bare where the engine reads the bare run, where it stands in `text`,
 * as a delimiter that can neither open nor close (`scanDelims`, the very test
 * its emphasis rule makes — `snake__case`, `größe__x`), escaped every one
 * otherwise, and at either end of `text`, whose neighbour is not known here.
 * The library decided by `\w`, `_` among it and `é` not, and so escaped a run
 * at its outer ends only: `__abc__` after a closing `**` came out
 * `\__abc_\_`, which reads as an emphasis between two underscores.
 */
function underscoreRunsEscaped(text: string, escaped: string): string {
    if (!text.includes('_')) {
        return escaped;
    }
    // Whether each `_` of `text`, in order, is to be escaped.
    const escapes: boolean[] = [];
    let state: DelimiterScan | null = null;
    for (const run of text.matchAll(/_+/g)) {
        const end = run.index + run[0].length;
        let inert = false;
        if (run.index > 0 && end < text.length) {
            const md = currentInlineEngine();
            state ??= new (md.inline as unknown as { State: new (src: string, md: MarkdownIt, env: object, tokens: Token[]) => DelimiterScan }).State(text, md, {}, []);
            const read = state.scanDelims(run.index, false);
            inert = !read.can_open && !read.can_close;
        }
        escapes.push(...Array<boolean>(run[0].length).fill(!inert));
    }
    // Each `_` of `text` stands in `escaped` once, in order, with the library's backslash or without.
    let out = '';
    let k = 0;
    for (let i = 0; i < escaped.length; i++) {
        const ch = escaped[i];
        if (ch === '\\' && escaped[i + 1] === '_') {
            out += escapes[k++] ? '\\_' : '_';
            i++;
        } else if (ch === '\\' && i + 1 < escaped.length) {
            out += ch + escaped[++i];
        } else if (ch === '_') {
            out += escapes[k++] ? '\\_' : '_';
        } else {
            out += ch;
        }
    }
    return out;
}

/** markdown-it's inline state, as far as `underscoreRunsEscaped` asks it: whether a run of delimiters at `start` can open or close. */
interface DelimiterScan {
    scanDelims(start: number, canSplitWord: boolean): { can_open: boolean; can_close: boolean };
}

/** Whether the UTF-16 unit `code` is a hold marker (`HOLD_OPEN`, `HOLD_CLOSE`). */
function isHold(code: number): boolean {
    return code === HOLD_OPEN.charCodeAt(0) || code === HOLD_CLOSE.charCodeAt(0);
}

/** For each place of `out`, where it stands once the hold markers are removed. */
function readPlaces(out: string): Int32Array {
    const at = new Int32Array(out.length + 1);
    let read = 0;
    for (let i = 0; i < out.length; i++) {
        at[i] = read;
        const code = out.charCodeAt(i);
        read += isHold(code) ? 0 : 1;
    }
    at[out.length] = read;
    return at;
}

/** The links of `links` as the escape compares them: text and address, in order. */
function linksKey(links: readonly { text: string; href: string }[]): string {
    return links.map(l => `${l.text}\u0000${l.href}`).join('\n');
}

// ---------------------------------------------------------------------------
// Marks
// ---------------------------------------------------------------------------

type LinkForm = 'bare' | 'angle' | 'inline';

/** The range of sibling indices `[from, to)` a mark covers continuously around `index`. */
function markSpan(mark: Mark, parent: Node, index: number): [number, number] {
    let from = index;
    while (from > 0 && mark.isInSet(parent.child(from - 1).marks)) {
        from--;
    }
    let to = index + 1;
    while (to < parent.childCount && mark.isInSet(parent.child(to).marks)) {
        to++;
    }
    return [from, to];
}

/** Whether the run of `mark` around `index` stands against a letter or digit, before it or after it: a link inside a word (#237). */
function runInWord(mark: Mark, parent: Node, index: number): boolean {
    const [from, to] = markSpan(mark, parent, index);
    const before = from > 0 && parent.child(from - 1).isText ? [...(parent.child(from - 1).text ?? '')].pop() ?? '' : '';
    const after = to < parent.childCount && parent.child(to).isText ? [...(parent.child(to).text ?? '')][0] ?? '' : '';
    return ALPHANUMERIC.test(before) || ALPHANUMERIC.test(after);
}

/**
 * The delimiter the source wrote, `*`/`**` where it wrote none. The four are
 * four elements (`markdown-it-ib`: `<i>`, `<em>`, `<b>`, `<strong>`), which a
 * stylesheet draws as four colours, so the delimiter is content and is never
 * swapped for another (#226). A URL that would take a run's closer is
 * written `<…>` (`judged`). Where an edit glued a `_` run to a
 * letter, the parser no longer reads it as emphasis: the save's
 * comparison (`readsBackAsShown`, which tells the delimiters apart,
 * `readMarkKey`) finds the emphasis lost and the edit is refused, rather than
 * written as `*` in another colour.
 */
function emphasisDelimiter(mark: Mark, star: string): string {
    return String(mark.attrs.markup || star);
}

/** The destination as markdown-it read it, with non-ASCII percent escapes (which it added) decoded back to what the author wrote. */
function destination(href: string, part?: NotePart, noteMarker?: string, inTableCell = false): string {
    const decoded = href.replace(/(?:%[89A-Fa-f][0-9A-Fa-f])+/g, seq => {
        try {
            return decodeURIComponent(seq);
        } catch {
            return seq;
        }
    });
    // A space or control character ends a destination, `<` opens one of its
    // own, a backslash escapes what follows it and a character reference is
    // decoded: markdown-it never produces one raw, but a link the UI set can
    // hold one. Each is written as the engine reads it back to the address
    // the page shows (`normalizeLink`, `targetDiffers`) — percent-encoded,
    // which it would do itself, or a reference's `&` escaped — and white space
    // at the ends, which the engine drops, is dropped.
    const written = decoded.trim()
        .replace(/[\x00-\x20\x7f<>\\]/g, percent)
        .replace(CHARACTER_REFERENCE_START, '\\&')
        .replace(/[()]/g, '\\$&');
    // Inside a note part its terminator, and a run of the note's marker
    // character (`C++`), are percent-encoded: a URL takes no character reference.
    const terminator = part === undefined ? null : PART_TERMINATORS[part];
    const safe = terminator === null ? written : written.split(terminator.raw).join(percent(terminator.raw));
    // In a table cell a `|` is a cell boundary and a backtick opens code for
    // the table plugin's row scan, backslash or not; a URL takes neither raw.
    return breakMarkerRuns(inTableCell ? safe.replace(/[|`]/g, percent) : safe, noteMarker, percent);
}

/** A link's or image's `(destination "title")` content, as a note part and a table cell can hold it. */
function target(st: StateInternals, href: string, title: string | null): string {
    // A backtick in a title would open code for the table plugin's row scan; the title takes an escape.
    // In a table cell a `|` in a title is a boundary to the row scan, and it takes an escape.
    const written = titlePart(title);
    const inCell = st.inTableCell ? written.replace(/[`|]/g, '\\$&') : written;
    const titled = breakMarkerRuns(partText(st.notePart, inCell), st.noteMarker, ch => MARKER_REFERENCES[ch] ?? ch);
    return destination(href, st.notePart, st.noteMarker, st.inTableCell) + titled;
}

function percent(ch: string): string {
    return '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
}

/**
 * Text as a note part can hold it: its terminator as a character reference
 * (`PART_TERMINATORS`) — the backslash escape `esc` wrote for it, or the raw
 * character where nothing escaped it (a link title).
 */
function partText(part: NotePart | undefined, escaped: string): string {
    const terminator = part === undefined ? null : PART_TERMINATORS[part];
    return terminator === null ? escaped : escaped.replace(terminator.escaped, terminator.entity).split(terminator.raw).join(terminator.entity);
}

/**
 * A title as the engine reads it back to the text the page shows: a backslash
 * and a `"` escaped, a character reference's `&` escaped, and a line break as
 * a reference — a blank line would end the paragraph, and a line of its own
 * could open a block.
 */
function titlePart(title: string | null): string {
    if (!title) {
        return '';
    }
    const escaped = title
        .replace(/[\\"]/g, '\\$&')
        .replace(CHARACTER_REFERENCE_START, '\\&')
        .replace(/\r?\n|\r/g, ch => (ch === '\r' ? '&#13;' : ch === '\n' ? '&#10;' : '&#13;&#10;'));
    return ` "${escaped}"`;
}

/** The `&` of what markdown-it would read as a character reference (`&amp;`, `&#35;`, `&#x1F;`) — or a name it does not know, which an escape leaves as it is. */
const CHARACTER_REFERENCE_START = /&(?=#?[A-Za-z0-9]+;)/g;

/**
 * How a link is written: a bare URL stays bare and an `<…>` autolink stays one,
 * as long as the link is still one unmarked text node that can be written that
 * way — a bare one only where the page's engine reads the textblock as
 * written with that link where it stands (`OrderedInlineState.judged`), else
 * in `<…>`; otherwise `[text](destination)`.
 */
function linkForm(state: MarkdownSerializerState, mark: Mark, parent: Node, index: number): LinkForm {
    const node = parent.child(index);
    const markup = mark.attrs.markup as string | null;
    // Bare and angle forms are written unescaped.
    if (markup === null || !node.isText || mark.attrs.title || !standsRaw(internals(state), node.text ?? '')) {
        return 'inline';
    }
    if (node.marks[node.marks.length - 1] !== mark) {
        return 'inline';
    }
    if (index + 1 < parent.childCount && mark.isInSet(parent.child(index + 1).marks)) {
        return 'inline';
    }
    const text = node.text ?? '';
    const href = mark.attrs.href as string;
    // A bare address has no closing character a literal could follow: a link with one is written `[…](…){…}`.
    if (markup === 'linkify' && text !== '' && !/\s/.test(text) && markLiteralOf(mark) === null) {
        const form = internals(state).addressForms?.get(parent)?.get(String(index));
        return form === undefined || form === 'open' ? 'bare' : form as LinkForm;
    }
    return markup === 'autolink' && readsInAngles(text, href) ? 'angle' : 'inline';
}

/**
 * Whether the address `text` may stand unescaped where `st` writes: not in a
 * note's reference, which ends at the first `|` of the raw text, with one in it
 * (a sidebar's marker in an address ends none, `markdownItSidenote.ts`), nor in a
 * note whose marker it holds doubled, or at its edge, where it would be one
 * with the note's own (`++a+++`); nor in a table cell with a `|` or a backtick
 * in it. Whether it is read where it stands is the parser's to say (`judged`).
 */
function standsRaw({ notePart, noteMarker: marker, inTableCell }: StateInternals, text: string): boolean {
    return !(notePart === 'ref' && text.includes('|'))
        && !(marker !== undefined && (text.includes(marker + marker) || text.startsWith(marker) || text.endsWith(marker)))
        && !(inTableCell === true && /[|`]/.test(text));
}

/** Whether the parser reads `<text>` as the address `text` leading to `href`. */
function readsInAngles(text: string, href: string): boolean {
    if (!/^[^\s<>]+$/.test(text)) {
        return false;
    }
    const read = autoLinksRead(`<${text}>`);
    return read.length === 1 && !read[0].bare && read[0].text === text && read[0].href === href;
}

/**
 * How the address at `place` of `parent` is written where it does not read
 * back as it is now: `open` where it was written with the text `after` it
 * escaped, then `<…>`, else `last`.
 */
function formInstead(st: StateInternals, parent: Node, place: string, after: string, text: string, href: string, last: AddressForm): AddressForm {
    const open = st.addressForms?.get(parent)?.get(place) === undefined && unescapedRun(st, parent, after) > 0;
    return open ? 'open' : readsInAngles(text, href) ? 'angle' : last;
}

/**
 * How many characters `text`, which follows an address in `parent`, may begin
 * with unescaped: brackets, `!`s or `*`s, which linkify ends an address at,
 * while a backslash before them would belong to it. None in a note
 * they close, nor where `parent` holds an element they delimit, whose ends they could be read as; every other one
 * of them in its text is escaped.
 */
function unescapedRun(st: StateInternals, parent: Node, text: string): number {
    const run = /^(?:\[(?!\[)|[\]!*])+/.exec(text)?.[0] ?? '';
    if (run === '' || (st.noteMarker !== undefined && run.includes(st.noteMarker))) {
        return 0;
    }
    let taken = false;
    parent.descendants(node => {
        taken ||= (run.includes('!') && node.type.name === 'marginal_note') || node.marks.some(m => {
            const bracketed = m.type.name === 'attr_span' || m.type.name === 'kbd' || (m.type.name === 'link' && m.attrs.markup === null);
            return (bracketed && /[[\]]/.test(run)) || (run.includes('*') && String(m.attrs.markup).startsWith('*'));
        });
        return !taken;
    });
    return taken ? 0 : run.length;
}

/** The text right after child `index` of `parent` under the same marks but a link: what stands against it in the file. */
function textAfter(parent: Node, index: number): string {
    const node = parent.child(index);
    const next = index + 1 < parent.childCount ? parent.child(index + 1) : null;
    const marks = node.marks.filter(m => m.type.name !== 'link');
    return next !== null && next.isText && Mark.sameSet(next.marks, marks) ? next.text ?? '' : '';
}

/** Whether `parent` holds an address that may be written bare: a link read with linkify (`linkForm`), or one in its text (`typedAddresses`). */
function holdsBareCandidate(parent: Node): boolean {
    let found = false;
    parent.descendants(node => {
        found ||= node.isText && (node.marks.some(m => m.type.name === 'link' && m.attrs.markup === 'linkify') || typedAddresses(node, node.text ?? '').length > 0);
        return !found;
    });
    return found;
}

/** Characters the writer may put a backslash before: an address the core rule reads (`//…`, a mail address) that holds none is written the same as any text. */
const MAY_ESCAPE = /[\\`*~_[\]<&$^]|==|\+\+|!!/;

/**
 * The addresses in `text`, the text of `node` — typed or pasted, no link yet —
 * that are written as they stand: a backslash is a character of an address, so
 * none may be escaped (`https://x.de/a\_` is another one), and what is written
 * next to one must not be read into it (`judged`). None in a link's text, nor
 * in code, superscript and subscript, where the parser reads no address; and
 * none that holds a character its place cannot (`st`: a note's part, a table
 * cell), which is written as any text is.
 */
function typedAddresses(node: Node, text: string, st?: StateInternals): readonly TypedAddress[] {
    if (!ADDRESS_PRETEST.test(text) || node.marks.some(m => ADDRESS_FREE_MARKS.has(m.type.name))) {
        return [];
    }
    const found = remembered(typedCache, text, t => addressesIn(engine(), t)).filter(a => a.early || MAY_ESCAPE.test(text.slice(a.from, a.to)));
    return st === undefined ? found : found.filter(a => standsRaw(st, text.slice(a.from, a.to)));
}

/** The marks whose text the parser reads no address in. */
const ADDRESS_FREE_MARKS: ReadonlySet<string> = new Set(['link', 'code', 'sup', 'sub']);

/** A `scheme://` in text that is not written as an address. */
const HOLLOW_ADDRESS = /(?<![a-z0-9.+-])[a-z][a-z0-9.+-]*:\/\//gi;

/** Of each `scheme://` a trial wrote in text (`hollow`), those the engine read an address from (`read`) that is none of the `bare` ones written. */
function madeAddresses(read: readonly ReadAutoLink[], bare: readonly BareLink[], hollow: readonly HollowAddress[]): HollowAddress[] {
    if (hollow.length === 0) {
        return [];
    }
    const written = new Set(bare.map(b => linksKey([b])));
    const made = read.filter(l => l.bare && !written.has(linksKey([l])));
    // By the end of it: an escape before the scheme ends the text it is read from (`C\+\+http://…`).
    return hollow.filter(h => made.some(l => h.scheme.endsWith(l.text.slice(0, l.text.indexOf('//') + 2)) && l.text.includes('://')));
}

/**
 * `textblock` with each address link the file spells otherwise than it shows
 * (`AddressSource`) holding the address as written, so that every step of the
 * writing reads one text; itself where it holds none. One for one textblock:
 * what is planned for it is kept by it (`AddressForms`).
 */
function spelledOut(textblock: Node): Node {
    let known = spelledOutCache.get(textblock);
    if (known === undefined) {
        const children: Node[] = [];
        let differs = false;
        textblock.forEach(child => {
            const written = child.isText && addressMarkOf(child.marks) !== null ? textAsWritten(child) : null;
            differs ||= written !== null && written !== child.text;
            children.push(written === null || written === child.text ? child : withText(child, written));
        });
        known = differs ? textblock.copy(Fragment.fromArray(children)) : textblock;
        spelledOutCache.set(textblock, known);
    }
    return known;
}

const spelledOutCache = new WeakMap<Node, Node>();

/** How many links of a text whose place is not certain a judgement reads again one by one (`misreadBareLinks`); past them, such a link is written `[…](…)`. */
const BLANKED_READS = 8;

/**
 * The bare links of `bare` that `read`, the links the page's engine reads in
 * `text`, does not hold where they were written, with their text and
 * address. One whose text stands in `text` more often than such links were
 * read has no certain place (`readAutoLinks`): the text is read once more
 * with it blanked out, and it was read there if exactly one such link is
 * gone — for the first `BLANKED_READS` of them; the others count as misread,
 * so a textblock is read a bounded number of times.
 */
function misreadBareLinks(text: string, read: readonly ReadAutoLink[], bare: readonly BareLink[]): BareLink[] {
    const key = (l: { text: string; href: string }) => linksKey([l]);
    const placed = new Set(read.filter(l => l.start !== null).map(l => `${l.start}\u0000${key(l)}`));
    const unplaced = new Map<string, number>();
    for (const l of read) {
        unplaced.set(key(l), (unplaced.get(key(l)) ?? 0) + (l.start === null ? 1 : 0));
    }
    let budget = BLANKED_READS;
    return bare.filter(b => {
        if (placed.has(`${b.start}\u0000${key(b)}`)) {
            return false;
        }
        if (!unplaced.get(key(b)) || budget === 0) {
            return true;
        }
        budget--;
        const blanked = `${text.slice(0, b.start)}${' '.repeat(b.text.length)}${text.slice(b.start + b.text.length)}`;
        return read.filter(l => key(l) === key(b)).length - autoLinksRead(blanked).filter(l => key(l) === key(b)).length !== 1;
    });
}

/**
 * Where each text a trial wrote holding a shortcut (`texts`) takes a
 * backslash, by the links `read` of `text`, the textblock as written with
 * no shortcut escaped: one entry per text, in the order of the `esc` calls
 * that wrote them, each with the text and the places in it (`ShortcutPlan`);
 * `null` places where the text does not stand in `text` where it was
 * written. A link's place comes from the whole textblock, so a
 * node before a text that writes no delimiter is no edge (`FRS-1http://…`).
 * Where a link's place is not certain, every place its text or address
 * stands is taken for it (`shortcutEscapes`). A backslash at a link's edge
 * is kept only where the engine still reads the same links, text and
 * address, with it — all such backslashes read in one text, and only where
 * that fails, halves of them, until each is kept or dropped: linkify takes
 * one after a path into the URL (`http://x.com/p\<3`), and there the
 * shortcut stays as typed.
 */
function plannedEscapes(text: string, read: readonly ReadAutoLink[], texts: readonly EscapedText[]): { plan: ShortcutPlan['entries']; dropped: { start: number; end: number }[] } {
    const ranges: [number, number, boolean][] = read.filter(l => l.start !== null).map(l => [l.start, l.start + l.text.length, true]);
    const unplacedParts = new Set(read.filter(l => l.start === null).flatMap(l => [l.text, l.href]));
    for (const part of unplacedParts) {
        for (const at of placesOfText(text, part)) {
            ranges.push([at, at + part.length, false]);
        }
    }
    // A text that does not stand where it was written as given — a writer changed it after `esc`
    // (`partText`) or wrote before it (an image's `![`) — has no plan: the letter rule writes it.
    const known = texts.map(({ base, start }) => text.startsWith(base, start));
    const local = texts.map(({ base, start }, i) => {
        if (!known[i]) {
            return [];
        }
        const near = ranges.filter(([from, to]) => from <= start + base.length && to >= start).map(([from, to, placed]) => [from - start, to - start, placed] as const);
        return shortcutEscapes(base, near);
    });
    const edges = texts.flatMap(({ start }, i) => local[i].filter(e => e.edge).map(e => start + e.at)).sort((a, b) => a - b);
    const want = linksKey(read);
    const kept: number[] = [];
    const keep = (candidates: number[]) => {
        if (candidates.length === 0) {
            return;
        }
        if (linksKey(autoLinksRead(backslashedAt(text, [...kept, ...candidates].sort((a, b) => a - b)))) === want) {
            kept.push(...candidates);
        } else if (candidates.length > 1) {
            const half = Math.ceil(candidates.length / 2);
            keep(candidates.slice(0, half));
            keep(candidates.slice(half));
        }
    };
    keep(edges);
    const keptSet = new Set(kept);
    const plan: ShortcutPlan['entries'] = [];
    const dropped: { start: number; end: number }[] = [];
    texts.forEach(({ base, start }, i) => {
        plan.push({ base, at: known[i] ? local[i].filter(e => !e.edge || keptSet.has(start + e.at)).map(e => e.at) : null });
        dropped.push(...local[i].filter(e => e.edge && !keptSet.has(start + e.at)).map(e => ({ start: start + e.start, end: start + e.end })));
    });
    return { plan, dropped };
}

function backtickFence(text: string): { open: string; close: string } {
    let longest = 0;
    for (const run of text.match(/`+/g) ?? []) {
        longest = Math.max(longest, run.length);
    }
    const ticks = '`'.repeat(longest + 1);
    // CommonMark strips one space from each side when both are there; pad so
    // the content survives, and so a backtick at an edge is not read as fence.
    const pad = text.startsWith('`') || text.endsWith('`')
        || (text.startsWith(' ') && text.endsWith(' ') && text.trim() !== '') ? ' ' : '';
    return { open: ticks + pad, close: pad + ticks };
}

/**
 * The `{…}` literal a mark or an image carries (`literal`: an attribute
 * span's, emphasis', a link's, inline code's, an image's … — the holders of
 * `inlineLiterals.ts`), or `null` for none or a mark that has no such attribute.
 */
export function markLiteralOf(carrier: Mark | Node): string | null {
    const literal = (carrier.attrs as { literal?: unknown }).literal;
    return typeof literal === 'string' ? literal : null;
}

/** What follows a carrier's closing delimiter in the file: its literal, or nothing. */
function literalSuffix(carrier: Mark | Node): string {
    return markLiteralOf(carrier) ?? '';
}

/** The token markdown-it-attrs gives each mark's literal to, by the mark's name (`inlineLiterals.ts`). */
const MARK_LITERAL_TOKENS: Readonly<Record<string, string>> = Object.fromEntries(
    INLINE_LITERAL_HOLDERS.flatMap(h => ('mark' in h.carrier ? [[h.carrier.mark, h.token]] : [])),
);

/** The token markdown-it-attrs gives each node's literal to, by the node's name: an image's, a note's, a sidebar's (`inlineLiterals.ts`). One per node. */
const NODE_LITERAL_TOKENS: Readonly<Record<string, string>> = Object.fromEntries(
    INLINE_LITERAL_HOLDERS.flatMap(h => ('node' in h.carrier ? [[h.carrier.node, h.token]] : [])),
);

/** The tokens markdown-it-attrs gives the literal of an inline holder to (`inlineLiterals.ts`). */
const LITERAL_OPEN_TOKENS: ReadonlySet<string> = new Set(INLINE_LITERAL_HOLDERS.map(h => h.token));

/** What the mark or node `carrier` carrying a literal is called at the start of a refusal (`subject`). */
function literalSubject(carrier: Mark | Node): string {
    const holder = holderOfCarrier(carrier.type.name);
    return holder === undefined ? carrier.type.name : namesOf(holder, carrier.attrs.markup).subject;
}

/**
 * A closing delimiter with the mark's literal after it, when it has one
 * (`_x_{.a}`): markdown-it-attrs gives a `{…}` that starts the text right
 * after a closing tag to the element it closes, so that is where the literal
 * is written. The two are held (`HOLD_OPEN`), so no line break falls between
 * them nor inside the literal; without a literal the delimiter is written as
 * it always was.
 */
function withMarkLiteral(mark: Mark, delimiter: string): string {
    const literal = markLiteralOf(mark);
    return literal === null ? delimiter : HOLD_OPEN + delimiter + literal + HOLD_CLOSE;
}

const marks: ConstructorParameters<typeof MarkdownSerializer>[1] = {
    // The decoration is Req Explorer's wrapper; only the text it wraps is in the file.
    req_ref: { open: '', close: '', mixable: true },
    // `[text]{literal}`, the literal as it was read (`blocks.ts`). No line break
    // may fall between `]` and `{`, nor inside the literal: they are held.
    // Mixable, as a link is: a span in a link's text and a link in a span's are
    // written nested (`[see [term]{.x}](url)`), not as the one closed to open the other.
    attr_span: {
        // prosemirror-markdown escapes a `!` before a `[` only when no
        // backslash precedes it; an escaped backslash leaves the `!` bare.
        open(state) {
            escapeTrailingBang(internals(state));
            return '[';
        },
        close: (_state, mark) => HOLD_OPEN + ']' + (mark.attrs.literal as string) + HOLD_CLOSE,
        mixable: true,
    },
    em: {
        open: (_state, mark) => emphasisDelimiter(mark, '*'),
        close: (_state, mark) => withMarkLiteral(mark, emphasisDelimiter(mark, '*')),
        mixable: true,
        expelEnclosingWhitespace: true,
    },
    strong: {
        open: (_state, mark) => emphasisDelimiter(mark, '**'),
        close: (_state, mark) => withMarkLiteral(mark, emphasisDelimiter(mark, '**')),
        mixable: true,
        expelEnclosingWhitespace: true,
    },
    link: {
        open(state, mark, parent, index) {
            const form = linkForm(state, mark, parent, index);
            const st = internals(state);
            st.linkForm = form;
            if (form === 'inline') {
                // The whole link is one run: the corpus keeps a link on one line,
                // and one that cannot fit is no evidence of the paragraph's width
                // (`measureWrapWidth` holds it the same way). With the hold marker
                // first, prosemirror-markdown no longer sees the `[` after a `!`
                // that would make it an image, so that `!` is escaped here.
                escapeTrailingBang(st);
                return HOLD_OPEN + '[';
            }
            // Written unescaped: a backslash inside a URL is part of the URL.
            st.inAutolink = true;
            if (form === 'bare') {
                const text = parent.child(index).text ?? '';
                const href = mark.attrs.href as string;
                // A `www.…` another extension taught the host to link is text to the page's engine (`readAutoLinks`).
                const read = wwwIn(text).some(a => a.to - a.from === text.length) ? '' : href;
                st.bareLinks?.push({ parent, place: String(index), start: st.out.length, text, href: read, otherwise: formInstead(st, parent, String(index), textAfter(parent, index), text, href, 'inline') });
            }
            return form === 'angle' ? HOLD_OPEN + '<' : HOLD_OPEN;
        },
        close(state, mark) {
            const st = internals(state);
            const form = st.linkForm ?? 'inline';
            st.linkForm = undefined;
            st.inAutolink = undefined;
            // A literal follows the link's last character (`[x](u){.a}`, `<u>{.a}`), inside its hold.
            const literal = markLiteralOf(mark) ?? '';
            if (form === 'bare') {
                return HOLD_CLOSE;
            }
            if (form === 'angle') {
                return '>' + literal + HOLD_CLOSE;
            }
            return '](' + target(st, mark.attrs.href as string, mark.attrs.title as string | null) + ')' + literal + HOLD_CLOSE;
        },
        mixable: true,
    },
    // Delimiter runs like emphasis, with the same flanking rules, and a literal after the closing one as emphasis has.
    strike: { open: INLINE_MARKERS.strikethrough, close: (_state, mark) => withMarkLiteral(mark, INLINE_MARKERS.strikethrough), mixable: true, expelEnclosingWhitespace: true },
    mark: { open: INLINE_MARKERS.mark, close: (_state, mark) => withMarkLiteral(mark, INLINE_MARKERS.mark), mixable: true, expelEnclosingWhitespace: true },
    // No line break inside any of these three (the plugins refuse one), so
    // each is a held run the wrapper keeps on one line, as a code span is.
    // Mixable, so emphasis inside a key is written inside it (`[[a *b*]]`),
    // not as a second key inside the emphasis. A key may begin with emphasis
    // but not with a span or a link: the plugin reads the `[[` of `[[[` as a
    // nested key, so such a run is written as two keys (`[[[a]]]{.x}[[ b]]`),
    // as the page draws it (`CANNOT_LEAD`).
    // A key right after a `!` would be read as a wiki embed's `![[…]]`
    // where the engine reads embeds (`InlineEngineDefinition.wikiEmbeds`), so
    // there that `!` is escaped, as a link's is.
    // A literal follows the closing delimiter inside the held run (`` `x`{.a} ``, `^x^{.a}`, `[[x]]{.a}`).
    kbd: {
        open(state) {
            if (currentReadsWikiEmbeds()) {
                escapeTrailingBang(internals(state));
            }
            return HOLD_OPEN + KBD_MARKERS.open;
        },
        close: (_state, mark) => KBD_MARKERS.close + literalSuffix(mark) + HOLD_CLOSE,
        mixable: true,
    },
    sup: { open: HOLD_OPEN + INLINE_MARKERS.superscript, close: (_state, mark) => INLINE_MARKERS.superscript + literalSuffix(mark) + HOLD_CLOSE },
    sub: { open: HOLD_OPEN + INLINE_MARKERS.subscript, close: (_state, mark) => INLINE_MARKERS.subscript + literalSuffix(mark) + HOLD_CLOSE },
    code: {
        open: (_state, _mark, parent, index) => HOLD_OPEN + backtickFence(parent.child(index).text ?? '').open,
        close: (_state, mark, parent, index) => backtickFence(parent.child(index - 1).text ?? '').close + literalSuffix(mark) + HOLD_CLOSE,
        escape: false,
    },
};

/**
 * The marks a mark may not stand first inside, because the parser cannot read
 * the text that would make. markdown-it-kbd (2.2.2) counts every `[[` inside a
 * key as a nested key, so a key whose text begins with `[` has no closing:
 * `[[[a]{.x} b]]` reads as the text `[` and the key `a]{.x} b`, and
 * `[[[a](url) b]]` likewise. A key may begin with anything but a span or a
 * link; where its run begins with one, the key opens inside it (`openingOrder`).
 */
const CANNOT_LEAD: Readonly<Record<string, readonly string[]>> = { kbd: ['attr_span', 'link'] };

/**
 * The order the marks of the node at `index` are opened in: `marks` as
 * `renderInline` holds it, `marks.slice(0, keep)` already open, the ones up
 * to `len` about to open (past `len` is the `escape: false` mark, written
 * with the text). prosemirror-markdown opens them in schema order, a rank,
 * so where two open together and the one ranked first ends sooner, the other
 * is closed with it and opened again (`==[a]{.x} b==` written
 * `[==a==]{.x} ==b==`). Here the mixable ones open in the order their runs
 * end, the one that ends last outermost, ties in schema order, so each run is
 * one; then a mark `CANNOT_LEAD` names moves inside the mark it may not
 * stand first in, when that one would open right inside it. Marks that are
 * not mixable keep their places after them.
 *
 * With `linkOutside`, a link inside a word — its run against a letter or
 * digit (`runInWord`) — opens outside every mark whose run ends with its own
 * (`un[*glaub*](u)lich`, #237): a delimiter between a letter and the link's
 * bracket or parenthesis can neither open nor close, one inside the brackets
 * can. Every other link keeps its place (`*[Wort](u)*`). Only where neither
 * other order reads back (`orderFor`).
 */
function openingOrder(parent: Node, index: number, marks: readonly Mark[], keep: number, len: number,
    getMark: (name: string) => MarkSpec, linkOutside = false): readonly Mark[] {
    if (len - keep < 2) {
        return marks;
    }
    const opening = marks.slice(keep, len);
    let mixable = 0;
    while (mixable < opening.length && getMark(opening[mixable].type.name).mixable) {
        mixable++;
    }
    const ordered = opening.slice(0, mixable).map((mark, rank) => ({ mark, rank, end: markSpan(mark, parent, index)[1] }));
    const tie = (o: { mark: Mark; rank: number }) => (linkOutside && o.mark.type.name === 'link' && runInWord(o.mark, parent, index) ? -1 : o.rank);
    ordered.sort((a, b) => b.end - a.end || tie(a) - tie(b));
    // Only the mark opened right inside stands first in a mark's text.
    for (let moved = true; moved;) {
        moved = false;
        for (let k = 0; k + 1 < ordered.length; k++) {
            if ((CANNOT_LEAD[ordered[k].mark.type.name] ?? []).includes(ordered[k + 1].mark.type.name)) {
                ordered.splice(k + 1, 0, ...ordered.splice(k, 1));
                moved = true;
            }
        }
    }
    return [...marks.slice(0, keep), ...ordered.map(o => o.mark), ...opening.slice(mixable), ...marks.slice(len)];
}

/** The library's state class with the constructor its typings leave undeclared. */
const LibraryState = MarkdownSerializerState as unknown as new (nodes: unknown, marks: unknown, options: unknown) => MarkdownSerializerState;

/**
 * prosemirror-markdown's state, with marks that open on one node opened in
 * `openingOrder`, where the parser reads that back.
 *
 * `renderOrdered` is the library's `renderInline` from 1.13.8
 * (`dist/index.js`, the ESM build, lines 687–794), translated to this
 * repository's TypeScript (types, `===`, braces, the undeclared members read
 * through `internals`) with two changes, marked "Changed from the library":
 * the reorder of the marks already open, and one line after the `keep` loop.
 * On an upgrade, re-diff it against the library's and keep those two; the
 * guard in `serialize.test.ts` fails where the two write differently on
 * content whose order is not in question. Exported for that guard only.
 *
 * Which order a textblock is written in is judged by the parser, not by a
 * model of it (`readsBack`): the order of the runs only where its text reads
 * back as the textblock, else the library's — so the text is never worse than
 * the library's, whether or not that reads back. `readsBack` compares runs
 * exactly, so a space at a run's edge makes both orders fail it; the library's
 * is then kept. A delimiter's flanking is what decides it: in `~~*==a==*b~~`
 * the `*` between `=` and `b` cannot close, while the library's
 * `*~~==a==~~*~~b~~` reads as written.
 */
/**
 * Whether `next` may follow `prev` with no blank line and still read as its own
 * block: anything after a heading, which ends at its line; a heading, written
 * `#`, or a quote after anything; a list after a paragraph or a quote when it
 * may interrupt a paragraph — bullets, or numbers from 1, with a first item
 * that holds text (not spaces alone, which the save drops: `writesBlankLine`).
 */
function joinsStraight(prev: Node, next: Node): boolean {
    if (prev.type.name === 'heading' || next.type.name === 'heading' || next.type.name === 'blockquote') {
        return true;
    }
    if (prev.type.name !== 'paragraph' && prev.type.name !== 'blockquote') {
        return false;
    }
    const name = next.type.name;
    if (name !== 'bullet_list' && !(name === 'ordered_list' && next.attrs.order === 1)) {
        return false;
    }
    const first = next.firstChild?.firstChild;
    return first !== null && first !== undefined && first.type.name === 'paragraph' && !writesBlankLine(first);
}

/** Whether `node` is a list. */
function isList(node: Node): boolean {
    return node.type.name === 'bullet_list' || node.type.name === 'ordered_list';
}

/**
 * Whether markdown-it lets `list` interrupt the paragraph it is written
 * straight under (its `list` rule, the same in CommonMark): any list but one
 * numbered from other than 1 or whose first marker line is blank. Unlike
 * `joinsStraight`, an item opening with a quote, an admonition, a list
 * (`- 1. x`) or a literal alone (`- {.a}`) interrupts it too.
 */
function interruptsParagraph(list: Node): boolean {
    if (list.type.name === 'ordered_list' && list.attrs.order !== 1) {
        return false;
    }
    return list.firstChild === null || !opensWithBlankMarkerLine(list.firstChild);
}

/**
 * Whether a list item's marker line is written blank: its first block a
 * paragraph that writes no text — empty, or spaces and tabs alone, which the
 * save drops at the line's end (`writesBlankLine`) — with no literal after it
 * (`- {.a}` is a line with text).
 */
function opensWithBlankMarkerLine(item: Node): boolean {
    const first = item.firstChild;
    return item.type.name === 'list_item' && first !== null && writesBlankLine(first) && !(item.attrs.literal && itemTakesLiteral(item));
}

/**
 * Whether a paragraph is written as no text at all: empty, or holding spaces
 * and tabs alone that its inline Markdown keeps blank — a mark around them is
 * dropped, but code keeps its backticks (`` ` ` ``). A no-break space is text.
 */
function writesBlankLine(node: Node): boolean {
    if (isEmptyParagraph(node)) {
        return true;
    }
    return node.type.name === 'paragraph' && /^[ \t]+$/.test(node.textContent) && /^[ \t]*$/.test(paragraphMarkdown(node));
}

export class OrderedInlineState extends LibraryState {
    /**
     * The library's escape with `ESCAPE_EXTRA`, then a backslash before each
     * emoji shortcut the host could read in the text that leaves, as the
     * textblock being written plans it (`shortcutPlan`, `judged`): told by
     * the page's engine, reading the textblock as written, where a link
     * stands. Elsewhere — a trial that is not judging, a text the plan does
     * not hold — by the letter rule alone (`shortcutEscapes`). A trial that
     * judges writes the text with no shortcut escaped, and says where
     * (`escapedTexts`). A text holding no shortcut is written as escaped.
     */
    /**
     * A nested block the file wrote straight under the one before it (`joined`)
     * is written so again, where the pair reads back as the same two blocks
     * (`joinsStraight`); elsewhere the library's blank line stays. Two places
     * where the library's separator would not read back (#232):
     *
     * - The block after an item's empty first paragraph follows the marker
     *   line straight: the marker line is blank, and markdown-it ends an item
     *   that starts with a blank line at the next one (`-\n\n  x` is an empty
     *   item and a paragraph after the list; `-\n  x` the item holding `x`).
     *   The empty paragraph itself is no line at all, as everywhere.
     * - A list the library writes straight under a paragraph or a quote because
     *   it stands in a tight list (`renderList`) gets a blank line where it
     *   could not interrupt them (`interruptsParagraph`): an empty first item
     *   under a paragraph is a setext underline (`a\n-`) or a lazy line. The
     *   blank line makes the item holding them loose, which the parser then
     *   reads the outer list as — the one form that keeps the empty item where
     *   it stands.
     */
    render(node: Node, parent: Node, index: number): void {
        const st = internals(this);
        if (index > 0 && st.closed) {
            const prev = parent.child(index - 1);
            if (index === 1 && opensWithBlankMarkerLine(parent)) {
                st.flushClose(1);
            } else if (node.attrs.joined === true && joinsStraight(prev, node)) {
                st.flushClose(1);
            } else if (st.inTightList && isList(node) && (prev.type.name === 'paragraph' || prev.type.name === 'blockquote') && !interruptsParagraph(node)) {
                st.flushClose(2);
            }
        }
        super.render(node, parent, index);
    }

    esc(str: string, startOfLine = false): string {
        const library = super.esc(str, startOfLine);
        // Inside a right sidebar every `@` closes it, the glued ones `ESCAPE_EXTRA` leaves too.
        const closing = internals(this).notePart === 'right' ? library.replace(/(?<=[A-Za-z0-9])@/g, '\\@') : library;
        const escaped = underscoreRunsEscaped(str, closing);
        if (!SHORTCUT_PRETEST.test(escaped)) {
            return escaped;
        }
        const st = internals(this);
        if (st.escapedTexts !== undefined) {
            st.escapedTexts.push({ base: escaped, start: st.out.length });
            return escaped;
        }
        const plan = st.shortcutPlan;
        const entry = plan === undefined ? undefined : plan.entries[plan.next++];
        const planned = entry !== undefined && entry.base === escaped ? entry.at : null;
        return backslashedAt(escaped, planned ?? shortcutEscapes(escaped, []).map(e => e.at));
    }

    /**
     * `parent` written as `renderInline` writes it, judged first where it
     * holds an address or a shortcut (`judged`): which addresses are not
     * written bare, and where a shortcut takes a backslash. A textblock
     * written inside another — a note's part — is judged with it, in the
     * text of the textblock that holds it. A link whose text is its address
     * made readable is written as the file spells it (`spelledOut`).
     */
    renderInline(textblock: Node, fromBlockStart = true): void {
        const parent = spelledOut(textblock);
        const st = internals(this);
        const outerForms = st.addressForms;
        const outerPlan = st.shortcutPlan;
        const outermost = st.escapedTexts === undefined && st.shortcutPlan === undefined;
        if (outermost && (holdsBareCandidate(parent) || SHORTCUT_PRETEST.test(parent.textContent))) {
            const judged = this.judged(parent, fromBlockStart, outerForms);
            st.addressForms = judged.forms;
            st.shortcutPlan = { next: 0, entries: judged.escapes };
        }
        try {
            const order = this.orderFor(parent, fromBlockStart);
            if (order === 'library') {
                super.renderInline(parent, fromBlockStart);
            } else {
                this.renderOrdered(parent, fromBlockStart, order === 'linkOutside');
            }
        } finally {
            st.addressForms = outerForms;
            st.shortcutPlan = outerPlan;
        }
    }

    /**
     * How `parent` is written where addresses or shortcuts stand in it, read
     * by the parser rather than predicted: it is written on a state of its own
     * (`trial`), every address bare and with no shortcut escaped, and the
     * page's engine reads that text whole (`autoLinksRead`).
     *
     * An address the engine does not read where it was written, with its text
     * and address, is written with the character after it bare (`open`), else
     * `<…>`, or where that is none either as a link
     * `[…](…)` and in text as text (`addressForms`); again until every bare one
     * reads back. So the delimiters of the marks around an address and what
     * stands after it, whatever it is, are judged as written
     * (`==http://x.com/a==`, `http://x.com/p.*b*`, `http://x.com/a_` typed on). A
     * `scheme://` in text from which the engine reads an address with what is
     * written next (`==https://==`) is `split`. `outer`'s
     * addresses stay as they are.
     *
     * Then the shortcuts (`plannedEscapes`), by the links of that same text.
     */
    private judged(parent: Node, fromBlockStart: boolean, outer: AddressForms | undefined): { forms: AddressForms; escapes: ShortcutPlan['entries'] } {
        const st = internals(this);
        const forms: AddressForms = new Map([...(outer ?? [])].map(([holder, places]) => [holder, new Map(places)]));
        st.addressForms = forms;
        const write = (holder: Node, place: string, form: AddressForm) => {
            forms.set(holder, (forms.get(holder) ?? new Map<string, AddressForm>()).set(place, form));
        };
        for (;;) {
            const bare: BareLink[] = [];
            const texts: EscapedText[] = [];
            const hollow: HollowAddress[] = [];
            // The order depends on the links' forms, which change the text the orders write.
            const text = this.trial(parent, fromBlockStart, this.orderFor(parent, fromBlockStart), bare, texts, hollow);
            const read = autoLinksRead(text);
            const made = madeAddresses(read, bare, hollow);
            made.forEach(h => write(h.parent, h.place, 'split'));
            let misread = misreadBareLinks(text, read, bare);
            if (misread.length === 0 && made.length === 0) {
                // A shortcut whose backslash linkify would take into a bare address beside it (`/p\<3`): that
                // address is written `<…>`, which ends it, and the shortcut is escaped.
                const { plan, dropped } = plannedEscapes(text, read, texts);
                misread = bare.filter(b => dropped.some(d => d.start === b.start + b.text.length || d.end === b.start));
                if (misread.length === 0) {
                    return { forms, escapes: plan };
                }
            }
            // A closing delimiter one of them took leaves its run open for a `_` in an address read after the
            // inline rules (`//…`, `www.…`): those are judged once the others stand.
            const early = misread.filter(b => b.text.includes('://'));
            (early.length > 0 || made.length > 0 ? early : misread).forEach(b => write(b.parent, b.place, b.otherwise));
        }
    }

    /**
     * The order `parent` is written in. Where `openingOrder` keeps the schema
     * order at every node that holds two marks or more, there is no order to
     * choose: the library's, written once. Else the order of the runs where
     * its text reads back or is the library's, else the library's, whether or
     * not that reads back — and only where that does not read back either,
     * the links outside the marks their runs end with (`linkOutside`, #237),
     * if that does. The parser is asked only where two orders write
     * different text.
     */
    private orderFor(parent: Node, fromBlockStart: boolean): InlineOrder {
        const st = internals(this);
        let runs = false;
        let linkOutside = false;
        parent.forEach((child, _offset, index) => {
            if ((runs && linkOutside) || child.marks.length < 2) {
                return;
            }
            // The marks the library keeps open from the node before, as it holds them: in schema order.
            const before = index > 0 ? parent.child(index - 1).marks : [];
            let keep = 0;
            while (keep < before.length && keep < child.marks.length && child.marks[keep].eq(before[keep])) {
                keep++;
            }
            const last = child.marks[child.marks.length - 1];
            const len = child.marks.length - (st.getMark(last.type.name).escape === false ? 1 : 0);
            const order = openingOrder(parent, index, child.marks, keep, len, name => st.getMark(name));
            runs ||= order.some((mark, k) => mark !== child.marks[k]);
            const outside = openingOrder(parent, index, child.marks, keep, len, name => st.getMark(name), true);
            linkOutside ||= outside.some((mark, k) => mark !== order[k]);
        });
        if (!runs && !linkOutside) {
            return 'library';
        }
        const library = this.trial(parent, fromBlockStart, 'library');
        const ordered = runs ? this.trial(parent, fromBlockStart, 'runs') : library;
        const outside = linkOutside ? this.trial(parent, fromBlockStart, 'linkOutside') : ordered;
        const key = `${inlineModel(parent)}\u0000${ordered}\u0000${library}\u0000${outside}`;
        let verdict = orderVerdictCache.get(key);
        if (verdict === undefined) {
            // Where only a link's place is in question, the order of the runs is the library's.
            const runsRead = runs && ordered !== library && readsBack(ordered, parent);
            verdict = runs && (ordered === library || runsRead) ? 'runs' : 'library';
            if (outside !== ordered && outside !== library && !(runsRead || readsBack(verdict === 'runs' ? ordered : library, parent)) && readsBack(outside, parent)) {
                verdict = 'linkOutside';
            }
            if (orderVerdictCache.size >= UNIT_READ_CACHE_SIZE) {
                orderVerdictCache.delete(orderVerdictCache.keys().next().value as string);
            }
            orderVerdictCache.set(key, verdict);
        }
        return verdict;
    }

    /**
     * `parent` written on a state of its own, in the order of the runs or the
     * library's, hold markers removed. Given `bare` and `texts`, it is written
     * with no shortcut escaped, and says where in that text it wrote each
     * bare address and each text holding a shortcut, and in `hollow` what is
     * no address yet.
     */
    private trial(parent: Node, fromBlockStart: boolean, order: InlineOrder, bare?: BareLink[], texts?: EscapedText[], hollow?: HollowAddress[]): string {
        const st = internals(this);
        const state = new OrderedInlineState(st.nodes, st.marks, this.options);
        const into = internals(state);
        into.inAutolink = st.inAutolink;
        into.inTightList = st.inTightList;
        into.linkForm = st.linkForm;
        into.addressForms = st.addressForms;
        into.bareLinks = bare;
        into.hollowAddresses = hollow;
        into.escapedTexts = texts;
        into.notePart = st.notePart;
        into.noteMarker = st.noteMarker;
        into.inTableCell = st.inTableCell;
        // A trial's sidebars stand in its own output, not the one the seams are collected from.
        const seams = seamCollector;
        const atoms = atomCollector;
        seamCollector = null;
        atomCollector = null;
        try {
            if (order !== 'library') {
                state.renderOrdered(parent, fromBlockStart, order === 'linkOutside');
            } else {
                LibraryState.prototype.renderInline.call(state, parent, fromBlockStart);
            }
        } finally {
            seamCollector = seams;
            atomCollector = atoms;
        }
        if (bare !== undefined || texts !== undefined) {
            const places = readPlaces(into.out);
            for (const written of [...(bare ?? []), ...(texts ?? [])]) {
                written.start = places[written.start];
            }
        }
        return into.out.replace(HOLD_RE, '');
    }

    private renderOrdered(parent: Node, fromBlockStart: boolean, linkOutside = false): void {
        const st = internals(this);
        st.atBlockStart = fromBlockStart;
        const active: Mark[] = [];
        let trailing = '';
        const progress = (node: Node | null, _offset: number, index: number) => {
            let marks: readonly Mark[] = node ? node.marks : [];
            // Remove marks from `hard_break` that are the last node inside
            // that mark to prevent parser edge cases with new lines just
            // before closing marks.
            if (node && node.type.name === this.options.hardBreakNodeName) {
                marks = marks.filter(m => {
                    if (index + 1 === parent.childCount) {
                        return false;
                    }
                    const next = parent.child(index + 1);
                    return m.isInSet(next.marks) && (!next.isText || /\S/.test(next.text));
                });
            }
            const inner = marks.length ? marks[marks.length - 1] : null;
            const noEsc = inner && st.getMark(inner.type.name).escape === false;
            const len = marks.length - (noEsc ? 1 : 0);
            // Changed from the library (1 of 2): the mixable marks already
            // open come first, in the order they were opened, then the others
            // in theirs. The library moves each mark to its place in `active`
            // one at a time, which cannot rebuild every order `openingOrder`
            // puts there; one rule decides here instead.
            let mixEnd = 0;
            while (mixEnd < len && st.getMark(marks[mixEnd].type.name).mixable) {
                mixEnd++;
            }
            const mixed = marks.slice(0, mixEnd);
            const opened: Mark[] = [];
            for (const other of active) {
                if (!st.getMark(other.type.name).mixable) {
                    break;
                }
                if (other.isInSet(mixed)) {
                    opened.push(other);
                }
            }
            marks = [...opened, ...mixed.filter(m => !m.isInSet(opened)), ...marks.slice(mixEnd)];
            // Find the prefix of the mark set that didn't change
            let keep = 0;
            while (keep < Math.min(active.length, len) && marks[keep].eq(active[keep])) {
                ++keep;
            }
            // Changed from the library (2 of 2): the marks about to open, in the order their runs need.
            marks = openingOrder(parent, index, marks, keep, len, name => st.getMark(name), linkOutside);
            let leading = trailing;
            trailing = '';
            // If whitespace has to be expelled from the node, adjust
            // leading and trailing accordingly.
            if (node && node.isText && marks.some(mark => {
                const info = st.getMark(mark.type.name);
                return info && info.expelEnclosingWhitespace && !active.some((m, i) => i < keep && m.eq(mark));
            })) {
                const [, lead, rest] = /^(\s*)(.*)$/m.exec(node.text);
                if (lead) {
                    leading += lead;
                    node = rest ? withText(node, rest) : null;
                    if (!node) {
                        marks = active;
                    }
                }
            }
            if (node && node.isText && marks.some((mark, i) => {
                const info = st.getMark(mark.type.name);
                return info && info.expelEnclosingWhitespace && !st.isMarkAhead(parent, index + 1, marks.slice(0, i + 1));
            })) {
                const [, rest, trail] = /^(.*?)(\s*)$/m.exec(node.text);
                if (trail) {
                    trailing = trail;
                    node = rest ? withText(node, rest) : null;
                    if (!node) {
                        marks = active;
                    }
                }
            }
            // Close the marks that need to be closed
            if (node || index === parent.childCount) {
                while (keep < active.length) {
                    this.text(this.markString(active.pop(), false, parent, index), false);
                }
            }
            // Output any previously expelled trailing whitespace outside the marks
            if (leading) {
                this.text(leading);
            }
            // Open the marks that need to be opened
            if (node) {
                while (active.length < len) {
                    const add = marks[active.length];
                    active.push(add);
                    this.text(this.markString(add, true, parent, index), false);
                    st.atBlockStart = false;
                }
                // Render the node. Special case code marks, since their content
                // may not be escaped.
                if (noEsc && node.isText) {
                    this.text(this.markString(inner, true, parent, index) + node.text
                        + this.markString(inner, false, parent, index + 1), false);
                } else {
                    this.render(node, parent, index);
                }
                st.atBlockStart = false;
                // After the first non-empty text node is rendered, the end of output
                // is no longer at block start.
                //
                // FIXME: If a non-text node writes something to the output for this
                // block, the end of output is also no longer at block start. But how
                // can we detect that?
                if (node.isText && node.nodeSize > 0) {
                    st.atBlockStart = false;
                }
            }
        };
        parent.forEach(progress);
        progress(null, 0, parent.childCount);
        st.atBlockStart = false;
    }
}

/** A text node with other text and the same marks (prosemirror-model's `TextNode.withText`, undeclared on `Node`). */
function withText(node: Node, text: string): Node {
    return (node as Node & { withText(text: string): Node }).withText(text);
}

/**
 * What a mark is, as the parser must give it back: its type, and for emphasis
 * its delimiter — `*x*`, `_x_`, `**x**` and `__x__` are four elements a
 * stylesheet draws in four colours (`EMPHASIS_TAGS`), so `_x_` read back as
 * `*x*` is another mark, not the same one written otherwise (#226).
 */
function markKind(mark: Mark): string {
    const { name } = mark.type;
    return name === 'em' || name === 'strong' ? `${name}${String(mark.attrs.markup ?? '')}` : name;
}

/**
 * How a textblock's marks open (`orderFor`): `library`, in schema order;
 * `runs`, the one whose run ends last outermost (`openingOrder`);
 * `linkOutside`, that with a link outside the marks it ends with.
 */
type InlineOrder = 'library' | 'runs' | 'linkOutside';

/** The order to write a textblock in, by the model and its texts in each order (`orderFor`); the oldest is dropped first. */
const orderVerdictCache = new Map<string, InlineOrder>();

/**
 * The inline content of `parent` as the parser can give it back: each run of
 * text by its marks' kinds (`markKind`), adjacent text under the same marks one run, an
 * inline node by its type, marks and content. Req Explorer's decoration is
 * not written, a hard break's marks are dropped at a run's end, and an address
 * typed is a link only to the parser, so none of them counts.
 */
function inlineModel(parent: Node): string {
    const parts: string[] = [];
    let text = '';
    let marksOfText: string | null = null;
    const flush = () => {
        if (marksOfText !== null) {
            parts.push(`${marksOfText}${JSON.stringify(text)}`);
        }
        text = '';
        marksOfText = null;
    };
    parent.forEach(child => {
        const address = addressMarkOf(child.marks);
        const marks = `[${child.marks.filter(m => m.type.name !== 'req_ref' && m !== address).map(markKind).join(',')}]`;
        if (child.isText) {
            if (marks !== marksOfText) {
                flush();
                marksOfText = marks;
            }
            text += textAsWritten(child);
            return;
        }
        flush();
        if (child.type.name === 'emoji') {
            // An emoji by its spelling: the parse gives it back only as the emoji it read.
            parts.push(`${marks}emoji(${JSON.stringify(child.attrs.source)})`);
            return;
        }
        if (child.type.name === 'footnote_ref') {
            // A reference by its spelling: a label read back as another, or as text, is not this one.
            parts.push(`${marks}footnote_ref(${JSON.stringify(footnoteSpelling(child))})`);
            return;
        }
        parts.push(child.type.name === 'hard_break' ? 'hard_break' : `${marks}${child.type.name}(${inlineModel(child)})`);
    });
    flush();
    return parts.join(' ');
}

/** Whether `text`, read whole by the page's engine as `readUnit` reads a part, is one paragraph holding what `parent` holds. */
function readsBack(text: string, parent: Node): boolean {
    let doc: Node;
    try {
        // The comparison's own parse (`comparisonDoc`): the typographer's quotes are no other order.
        doc = comparisonDoc(text);
    } catch (error) {
        // No answer is the library's order, which needs none; the error is said, not swallowed.
        console.error('Markdown Extended: the editor could not read a paragraph back to choose how to write its marks', error);
        return false;
    }
    return doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph' && inlineModel(doc.firstChild) === inlineModel(parent);
}

/** prosemirror-markdown's serializer, writing through `OrderedInlineState` (the library's `serialize`, 1.13.8, with that state). */
class EditorMarkdownSerializer extends MarkdownSerializer {
    serialize(content: Node, options: { tightLists?: boolean } = {}): string {
        const state = new OrderedInlineState(this.nodes, this.marks, { ...this.options, ...options });
        state.renderContent(content);
        return internals(state).out;
    }
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

type NodeSerializers = ConstructorParameters<typeof MarkdownSerializer>[0];

/** A reference written as text: `[^label]`. */
const LITERAL_REFERENCE = /\[\^([^\]\s]+)\]/g;

/**
 * `text`, a text node's, cut where it holds `[^label]` with a label the
 * document being written does not define (`currentFootnoteLabels`, known only
 * inside `withFootnoteLabels`) — those
 * parts `literal`, written unescaped (Q2, Daniel 2026-10-28) — but one right
 * before `(`, `[` or `{`, or before more of the line than this text holds
 * (review 1 M1); none in code, superscript or subscript, whose text is written as it is anyway, and none
 * in a textblock holding another caret, which it would pair with as a
 * superscript. `[]` where it holds none. `after`: the character after `text`, where it is a part of the node's.
 */
function undefinedLiterals(text: string, node: Node, parent: Node, after = ''): { text: string; literal: boolean }[] {
    if (!footnoteLabelsKnown || !text.includes('[^') || node.marks.some(m => m.type.spec.code === true || m.type.name === 'sup' || m.type.name === 'sub')) {
        return [];
    }
    // Two carets unescaped in one textblock pair as a superscript (markdown-it-sup-alt): `[^a] … [^b]`. Escaped, as before Q2.
    if ((parent.textContent.match(/\^/g) ?? []).length > 1) {
        return [];
    }
    const parts: { text: string; literal: boolean }[] = [];
    let last = 0;
    for (const m of text.matchAll(LITERAL_REFERENCE)) {
        if (currentFootnoteLabels.includes(m[1])) {
            continue;
        }
        const at = m.index ?? 0;
        // Right before `(`, `[` or `{` it would read as a link, a reference link or attributes: escaped, as before Q2 —
        // so at a text's end too, unless the textblock ends there (review 1 M1, Daniel).
        const next = text.charAt(at + m[0].length) || after;
        if (next === '' ? parent.lastChild !== node : '([{'.includes(next)) {
            continue;
        }
        if (at > last) {
            parts.push({ text: text.slice(last, at), literal: false });
        }
        parts.push({ text: m[0], literal: true });
        last = at + m[0].length;
    }
    if (parts.length === 0) {
        return [];
    }
    if (last < text.length) {
        parts.push({ text: text.slice(last), literal: false });
    }
    return parts;
}

/**
 * Whether what is written next stands right after a footnote reference's
 * `[^label]` (child `index` of `parent` follows one, and no mark's delimiter
 * came between): a `(` there would make the two a link.
 */
function afterFootnoteLabel(st: StateInternals, parent: Node, index: number): boolean {
    const before = index > 0 ? parent.child(index - 1) : null;
    return before?.type.name === 'footnote_ref' && before.attrs.label !== null && st.out.endsWith(`]${HOLD_CLOSE}`);
}

/**
 * `text`, the text of `node` or a part of it, written escaped. `after`: the
 * character that follows it in the node, if any.
 */
function writePlainText(state: MarkdownSerializerState, text: string, node: Node, parent: Node, after: string): void {
    const st = internals(state);
    // A `[^x]` written as text whose label the document does not define stays as written (Q2): escaped,
    // a definition written later would no longer find it. Read back as the text it is (`readItems`).
    const literals = undefinedLiterals(text, node, parent, after);
    if (st.notePart === undefined) {
        if (literals.length === 0) {
            state.text(text);
            return;
        }
        for (const part of literals) {
            state.text(part.text, !part.literal);
        }
        return;
    }
    // Superscript and subscript in a sidebar keep the backslash escape:
    // their plugins read no character reference, the sidebar rule reads
    // an escaped marker as no end, and the plugins unescape it.
    const sidebarRaw = (st.notePart === 'left' || st.notePart === 'right') && node.marks.some(m => m.type.name === 'sup' || m.type.name === 'sub');
    const escaped = literals.length === 0 ? state.esc(text, false) : literals.map(part => (part.literal ? part.text : state.esc(part.text, false))).join('');
    // Never at a line start: the note's opening marker is before it.
    state.text(sidebarRaw ? escaped : partText(st.notePart, escaped), false);
}

/**
 * The address `a` of `text` as it is, bare or in `<…>`: held, so that no line
 * breaks at it and nothing escapes a character of it.
 */
function writeAddress(state: MarkdownSerializerState, text: string, a: TypedAddress, form: 'bare' | 'angle', parent: Node, place: string): void {
    const st = internals(state);
    const address = text.slice(a.from, a.to);
    state.write();
    if (form === 'bare') {
        st.bareLinks?.push({ parent, place, start: st.out.length, text: address, href: a.href, otherwise: formInstead(st, parent, place, text.slice(a.to), address, a.href, 'text') });
    }
    state.text(form === 'bare' ? HOLD_OPEN + address + HOLD_CLOSE : `${HOLD_OPEN}<${address}>${HOLD_CLOSE}`, false);
}

/**
 * `text`, child `index` of `parent`, with the addresses in it as they are
 * (`typedAddresses`) and the text between them escaped.
 */
function writeText(state: MarkdownSerializerState, text: string, node: Node, parent: Node, index: number): void {
    const st = internals(state);
    const forms = st.addressForms?.get(parent);
    const addressFree = node.marks.some(m => ADDRESS_FREE_MARKS.has(m.type.name));
    let last = 0;
    const raw = (to: number) => {
        state.text(text.slice(last, to), false);
        st.atBlockStart = false;
        last = to;
    };
    const escaped = (to: number) => {
        if (to > last) {
            writePlainText(state, text.slice(last, to), node, parent, text.charAt(to));
            // A line's first characters are written.
            st.atBlockStart = false;
        }
        last = to;
    };
    const plain = (to: number) => {
        const from = last;
        for (const hollow of addressFree ? [] : text.slice(from, to).matchAll(HOLLOW_ADDRESS)) {
            const slashes = from + hollow.index + hollow[0].length - 2;
            const place = `${index}:@${slashes}`;
            if (forms?.get(place) === 'split') {
                // `https:\//`: the inline rule finds no `://` there, and what follows is no address' start.
                escaped(slashes);
                state.text('\\/', false);
                last++;
            } else {
                st.hollowAddresses?.push({ parent, place, scheme: hollow[0] });
            }
        }
        escaped(to);
    };
    // After an address that ends at this character, and would take a backslash before it (`open`).
    const openRun = () => unescapedRun(st, parent, text.slice(last));
    if (index > 0 && forms?.get(String(index - 1)) === 'open') {
        raw(openRun());
    }
    const [opens, closes] = highlightEdges(st, text, node, parent, index);
    if (opens && last === 0) {
        state.text('\\=', false);
        last = 1;
    }
    typedAddresses(node, text, st).forEach((a, k) => {
        const place = `${index}:${k}`;
        const form = forms?.get(place) ?? 'bare';
        if (form !== 'text') {
            plain(a.from);
            writeAddress(state, text, a, form === 'angle' ? 'angle' : 'bare', parent, place);
            st.atBlockStart = false;
            last = a.to;
            if (form === 'open') {
                raw(last + openRun());
            }
        }
    });
    if (closes && last < text.length) {
        plain(text.length - 1);
        state.text('\\=', false);
        return;
    }
    plain(text.length);
}

/**
 * Whether `text`, about to be written, begins and ends with a single `=` right
 * inside a highlight's `==` (`==a===`): three in a row are read as another
 * `==`, so it is escaped (`==a\===`), while one elsewhere in a text stands for
 * itself. The highlight closes first where no mark that ends with it began after it.
 */
function highlightEdges(st: StateInternals, text: string, node: Node, parent: Node, index: number): [boolean, boolean] {
    const mark = node.marks.find(m => m.type.name === 'mark');
    const before = index > 0 ? parent.child(index - 1) : null;
    const opens = mark !== undefined && !(before !== null && mark.isInSet(before.marks)) && /^=(?!=)/.test(text) && st.out.endsWith(INLINE_MARKERS.mark);
    const highlight = text.length > 1 && /(?<!=)=$/.test(text) ? mark : undefined;
    const next = index + 1 < parent.childCount ? parent.child(index + 1) : null;
    if (highlight === undefined || (next !== null && highlight.isInSet(next.marks))) {
        return [opens, false];
    }
    const [from] = markSpan(highlight, parent, index);
    return [opens, !node.marks.some(m => !(next !== null && m.isInSet(next.marks)) && markSpan(m, parent, index)[0] > from)];
}

/** The inline node serializers, shared by the block serializer and the inline-only one. */
const inlineNodes: NodeSerializers = {
    text(state, node, parent, index) {
        const text = (node.text ?? '').replace(HOLD_RE, '');
        const st = internals(state);
        if (afterFootnoteLabel(st, parent, index) && text.startsWith('(')) {
            // `[^x](u)` is a link to the engine, whose link rule runs before the footnote's.
            state.write('\\');
        }
        if (st.inAutolink) {
            // An address, bare or in `<…>`: a backslash would be a character of it.
            state.text(text, false);
            return;
        }
        writeText(state, text, node, parent, index);
    },
    wiki_embed(state, node) {
        const st = internals(state);
        // A `!` before it would pair with the embed's own: escaped, or in a
        // marginal note (which finds `!!` in the raw source) a reference.
        if (st.noteMarker === '!') {
            referenceMarkerAt(st, st.out.length - 1, '!', 0);
        } else {
            escapeTrailingBang(st);
        }
        // Its source, as it was written, held on one line (`writtenAtom`).
        state.text(HOLD_OPEN + writtenAtom(plainWikiEmbed(node.attrs.source as string), st) + HOLD_CLOSE, false);
    },
    emoji(state, node) {
        // Its spelling as the host read it, held on one line and never escaped (`writtenAtom`): whether it
        // still reads as this emoji where it is written is the parser's to say (`unreadEmoji`), which
        // looks for it where it was written (`atomCollector`).
        state.write();
        atomCollector?.push({ node, at: internals(state).out.length + HOLD_OPEN.length });
        state.text(HOLD_OPEN + writtenAtom(node.attrs.source as string, internals(state)) + HOLD_CLOSE, false);
    },
    footnote_ref(state, node) {
        // Its spelling, held on one line and never escaped: `[^label]` reads as the reference while the
        // document defines the label (`readBackEnv`), `^[…]` as the inline footnote it was.
        state.text(HOLD_OPEN + footnoteSpelling(node) + HOLD_CLOSE, false);
    },
    image(state, node) {
        const { src, alt, title } = node.attrs as { src: string; alt: string | null; title: string | null };
        const st = internals(state);
        // A literal follows the `)` inside the hold, as after a link (`![a](s){.a}`).
        state.write(HOLD_OPEN + '![' + partText(st.notePart, state.esc(alt ?? '')) + '](' + target(st, src, title) + ')' + literalSuffix(node) + HOLD_CLOSE);
    },
    hard_break(state, node, parent, index) {
        // As prosemirror-markdown does: a trailing hard break has no line to break to.
        for (let i = index + 1; i < parent.childCount; i++) {
            if (parent.child(i).type !== node.type) {
                state.write('\\\n');
                return;
            }
        }
    },
    // The badge is Req Explorer's; the file holds nothing for it.
    inline_atom() { /* writes nothing */ },
    sidenote(state, node) {
        writeNote(state, node, NOTE_SYNTAX.sidenote.marker);
    },
    marginal_note(state, node) {
        writeNote(state, node, NOTE_SYNTAX.marginalNote.marker);
    },
    left_sidebar(state, node) {
        writeSidebar(state, node, NOTE_SYNTAX.leftSidebar.marker, 'left');
    },
    right_sidebar(state, node) {
        writeSidebar(state, node, NOTE_SYNTAX.rightSidebar.marker, 'right');
    },
};

// ---------------------------------------------------------------------------
// Notes and sidebars
// ---------------------------------------------------------------------------

/**
 * The character reference a note's marker character is written as where it
 * would touch the closing marker. The plugin finds that marker by searching
 * the raw source for the pair (`++`, `!!`), so a body ending in `+` closes the
 * note one character early — escaped with a backslash as much as without.
 */
const MARKER_REFERENCES: Readonly<Record<string, string>> = { '+': '&#43;', '!': '&#33;' };

/**
 * Written right after a marker. prosemirror-markdown escapes a `!` that ends
 * the output when a `[` follows (`![` would be an image), which turns the
 * second `!` of `!!` into `\!`; an empty held run ends the output instead,
 * and the wrapper strips it with the other hold markers.
 */
const MARKER_GUARD = HOLD_OPEN + HOLD_CLOSE;

/**
 * The marks whose text is written as it is: a code span unescaped, `^sup^` and
 * `~sub~` as plain text their plugins read with backslash escapes only (no
 * character references).
 */
export const RAW_TEXT_MARKS: ReadonlySet<string> = new Set(['code', 'sup', 'sub']);

/** The terminator a reference must not hold under a raw mark (`PART_TERMINATORS`): the plugin finds it in the raw source. */
const REFERENCE_TERMINATOR = PART_TERMINATORS.ref?.raw ?? '|';

/** The first mark of `marks` whose text is written as it is (`RAW_TEXT_MARKS`): what a refusal names. */
function rawMarkOf(marks: readonly Mark[]): Mark | undefined {
    return marks.find(m => RAW_TEXT_MARKS.has(m.type.name));
}

/** Why `note` cannot be written so that it reads back as itself, or `null`. */
function noteUnwritable(note: Node): Said | null {
    const around = rawMarkOf(note.marks);
    if (around !== undefined) {
        // X1
        const mark = markNoun(around);
        return `A note can't go inside ${mark} — it would be lost when saved. Put it outside the ${mark}.`;
    }
    const name = note.type.name;
    const noun = noteNoun(note);
    const marker = name === 'sidenote' ? NOTE_SYNTAX.sidenote.marker : name === 'marginal_note' ? NOTE_SYNTAX.marginalNote.marker : null;
    const parts: Node[] = [];
    note.forEach(child => {
        parts.push(child);
    });
    // X2: a literal holding a note marker.
    const literalReason = (lit: string): Said => said`Not applied: the attributes ${value(lit)} hold a note marker, which would end the ${noun} there. Remove it from the attributes.`;
    // A part holds no note or sidebar (`note_inline`), so its text is all there is to check.
    for (const part of marker === null ? [note] : parts) {
        // Only a reference's `|` is found in the raw source. A sidebar's end
        // is found by the inline parser, which skips a code span whole and
        // reads the backslash escape superscript and subscript keep there.
        const terminator = part.type.name === 'note_ref' ? REFERENCE_TERMINATOR : undefined;
        let reason: Said | null = null;
        part.forEach(child => {
            if (reason === null && holderOfCarrier(child.type.name) !== undefined && NOTE_SYNTAX_CHARS.test(markLiteralOf(child) ?? '')) {
                reason = literalReason(markLiteralOf(child) as string);
            }
            if (reason !== null || !child.isText) {
                return;
            }
            const text = child.text ?? '';
            const code = child.marks.some(m => m.type.name === 'code');
            const raw = rawMarkOf(child.marks);
            const span = child.marks.find(m => NOTE_SYNTAX_CHARS.test(markLiteralOf(m) ?? ''));
            if (span !== undefined) {
                reason = literalReason(markLiteralOf(span) as string);
            } else if (raw !== undefined && terminator !== undefined && text.includes(terminator)) {
                // C1: named by the one mark that holds it.
                const mark = markNoun(raw);
                reason = said`${value(terminator)} can't go in ${mark} in a ${noun} — it would end the note there. Type it outside the ${mark}.`;
            } else if (code && marker !== null && text.includes(marker)) {
                // C2
                reason = said`${value(marker)} can't go in inline code in a ${noun} — it would end the note there. Type it outside the code.`;
            }
        });
        if (reason !== null) {
            return reason;
        }
    }
    return null;
}

/**
 * Why a wiki embed between `from` and `to` cannot be written so that it reads
 * back as itself, or `null`: one under inline code, superscript or subscript
 * (`RAW_TEXT_MARKS`), whose text is read as it is, so the embed would be text
 * after a save. The editor refuses the edit that makes it (`webview/notes.ts`).
 */
export function unwritableEmbed(doc: Node, from = 0, to = doc.content.size): string | null {
    let reason: string | null = null;
    const start = Math.max(0, Math.min(from, to));
    const end = Math.min(doc.content.size, Math.max(from, to));
    doc.nodesBetween(start, end, node => {
        const raw = node.type.name === 'wiki_embed' ? rawMarkOf(node.marks) : undefined;
        if (reason === null && raw !== undefined) {
            reason = `A wiki embed can't be ${markNoun(raw)} — it would be saved as plain text. Format the text beside it instead.`;
        }
        return reason === null;
    });
    return reason;
}

/** Why an emoji is not made `markNoun` — inline code, superscript or subscript (`unwritableEmoji`, C5). */
export function emojiRawRefusal(markNoun: string): string {
    return `An emoji can't be ${markNoun} — it would be saved as plain text. Format the text beside it instead.`;
}
/**
 * Why an emoji atom between `from` and `to` cannot be written so that it
 * reads back as itself, where the read-back is not asked (`unreadEmoji`
 * asks it everywhere else): under inline code, superscript or subscript
 * (`RAW_TEXT_MARKS`), whose text is written as it is, so the block would be a
 * source block. The editor refuses the edit that makes one
 * (`webview/notes.ts`), as it does an embed under a raw mark
 * (`unwritableEmbed`).
 */
export function unwritableEmoji(doc: Node, from = 0, to = doc.content.size): string | null {
    let reason: string | null = null;
    const start = Math.max(0, Math.min(from, to));
    const end = Math.min(doc.content.size, Math.max(from, to));
    doc.nodesBetween(start, end, node => {
        const raw = node.type.name === 'emoji' ? rawMarkOf(node.marks) : undefined;
        if (reason === null && raw !== undefined) {
            reason = emojiRawRefusal(markNoun(raw));
        }
        return reason === null;
    });
    return reason;
}

/**
 * The first emoji atom of `blocks` (top-level blocks, each with its offset)
 * the judge cannot place (`unreadEmoji` is `null`), by its position, with its
 * spelling and — where the emoji of its kind read with no known place stands
 * in superscript — that one's spelling: whether it still reads as that emoji
 * cannot be told, so an edit that leaves it so is not applied
 * (`unplacedRefusal` in `webview/notes.ts`), and the page and the file still
 * agree. `null` where every atom is placed.
 */
export function unplacedEmoji(blocks: readonly { node: Node; offset: number }[]): { at: number; source: string; inSuperscript: string | null } | null {
    for (const { node, offset } of blocks) {
        const verdict = judgedEmoji(node);
        if ('unplaced' in verdict) {
            return { ...verdict.unplaced, at: offset + verdict.unplaced.at };
        }
    }
    return null;
}

/**
 * How many emoji the page's engine reads in `block` as the save writes it
 * beyond its atoms, part by part (`unitsOf`): typed text that reads as an
 * emoji though escaped, as a sidenote's does. What Convert to text is judged by:
 * an atom made text where that count grows would still be an emoji to the
 * preview (`EMOJI_TEXT_STILL_READ`).
 */
export function emojiBeyondAtoms(block: Node): number {
    let beyond = 0;
    for (const unit of unitsOf(block)) {
        const atoms = unit.textblocks.reduce((sum, { node }) => sum + atomsIn(node, 0).length, 0);
        beyond += Math.max(0, readUnit(unit.text, unit.key).emoji.length - atoms);
    }
    return beyond;
}

/**
 * Why a note or sidebar between `from` and `to` cannot be written so that it
 * reads back as itself, or `null` — the one thing the serializer cannot do,
 * so the editor refuses the edit that would make it (`webview/notes.ts`)
 * rather than save a document the next parse restructures: a raw mark over a
 * note, text under a raw mark that holds a reference's `|` or the note's
 * marker pair, or a block the save would write so that it does not read back
 * as it is shown (`unitRefusal`).
 *
 * Nothing about what the parser reads is modelled; the save's own text is
 * read. Each top-level block the save will write again — with the edit's
 * `origin` exactly those it then writes by rule (`rewritten`: a list, a quote
 * or a table is written whole, the items and cells the edit did not touch
 * included, and a block it keeps, a copy of one whose literal and ids it keeps
 * included, is written as it was read; `doc` is then the document as the save
 * writes it); without it every one the range touches — is written by the
 * save's own writer, wrap included, in the parts the parser reads apart
 * (`unitsOf`: a list's items, a table's rows, a quote's, a container's and an
 * admonition's blocks), and each part is parsed by the
 * page's engine, built from the host's definition (`setInlineEngine`), whole
 * — block rules, inline rules, markdown-it-attrs, VS Code's math as its
 * stand-in. What comes back must be what the page shows (`unitVerdict`):
 * every sidebar it holds, and every attribute literal — the block's, an
 * item's, a heading's, a span's — as the attributes it gives, and nothing
 * else read as either. So **a document the parser produced is always
 * writable** wherever the editor writes it as it was read; where the editor
 * writes it otherwise — a character reference written as its character, a
 * line the wrap breaks before a `{…}` — the parse sees the outcome, and the
 * edit is refused with its cause (`origin`, the edit's starting document).
 * Every refusal the editor asks — the notes filter, the toolbar's disabled
 * buttons, the object bar's verbs — goes through here with the transaction's
 * origin (`noteRefusal`).
 */
export function unwritableInNote(doc: Node, from = 0, to = doc.content.size, origin?: EditOrigin, causes = true): Said | null {
    return withFootnoteLabels(doc, () => unwritableInNoteOf(doc, from, to, origin, causes));
}

/** `unwritableInNote`, with the document's footnote labels set (`withFootnoteLabels`). */
function unwritableInNoteOf(doc: Node, from: number, to: number, origin: EditOrigin | undefined, causes: boolean): Said | null {
    let reason: Said | null = null;
    const start = Math.max(0, Math.min(from, to));
    const end = Math.min(doc.content.size, Math.max(from, to));
    doc.nodesBetween(start, end, node => {
        if (reason !== null) {
            return false;
        }
        if (NOTE_NODES.has(node.type.name)) {
            reason = noteUnwritable(node);
            return false;
        }
        return true;
    });
    if (reason !== null) {
        return reason;
    }
    // With the edit's origin, what is checked is exactly what the save writes again: every part of each
    // block it rewrites, the edit's neighbours too, and none of a block it keeps — a copy of a whole block
    // is the same node, written from its `src` as it was read unless its literal or id is stripped.
    const blocks: { node: Node; offset: number; copyOf?: number | null }[] = [];
    if (origin?.rewritten !== undefined) {
        blocks.push(...origin.rewritten);
    } else {
        doc.forEach((node, offset) => {
            if (offset + node.nodeSize > start && offset <= end) {
                blocks.push({ node, offset });
            }
        });
    }
    // Whether `[from, to)` lies outside the edit's range: only written again beside it.
    const outside = (from: number, to: number) => to <= start || from >= Math.max(end, start + 1);
    for (const block of blocks) {
        // The document's first block is read as it is written: with the bullet that keeps it out of front matter.
        const written = asWrittenIn(doc, block.node, block.offset);
        for (const [index, unit] of unitsOf(written).entries()) {
            if (origin?.rewritten === undefined && outside(block.offset + unit.from, block.offset + unit.to)) {
                continue;
            }
            const verdict = unitVerdict(unit);
            // Without `causes`, only what a literal or a sidebar names: the comparison's own finding
            // waits until the checks that name an atom's cause have spoken (`noteRefusal`).
            if (verdict !== null && (causes || verdict.mismatch !== null || verdict.lost?.cause === undefined)) {
                const failed = verdict.lost?.at ?? verdict.mismatch?.at;
                const textblock = unit.textblocks.find(t => t.node === failed);
                const beside = textblock === undefined
                    ? outside(block.offset + unit.from, block.offset + unit.to)
                    : outside(block.offset + textblock.pos, block.offset + textblock.pos + textblock.node.nodeSize);
                return unitRefusal(block, unit, index, verdict, beside, origin);
            }
        }
    }
    return null;
}

/** A part's inline content, written by the same rules as a paragraph's, with the part's own terminator (`PART_TERMINATORS`). */
function renderPart(state: MarkdownSerializerState, parent: Node, part: NotePart): void {
    const st = internals(state);
    const outer = st.notePart;
    st.notePart = part;
    try {
        state.renderInline(parent, false);
    } finally {
        st.notePart = outer;
    }
}

/** The plugin refuses a reference with no text (`++ |note++` is prose); an image or a wiki embed counts, as its source is not blank. */
function writableReference(ref: Node): boolean {
    let writable = ref.textContent.trim() !== '';
    ref.forEach(child => {
        writable = writable || child.type.name === 'image' || child.type.name === 'wiki_embed';
    });
    return writable;
}

/** Replace the marker character at `at` in the output — and the backslash escaping it, if one does — by its character reference. */
function referenceMarkerAt(st: StateInternals, at: number, ch: string, from: number): void {
    if (at < from || st.out.charAt(at) !== ch) {
        return;
    }
    let backslashes = 0;
    while (at - 1 - backslashes >= from && st.out.charAt(at - 1 - backslashes) === '\\') {
        backslashes++;
    }
    const start = at - (backslashes % 2);
    const reference = MARKER_REFERENCES[ch];
    st.out = st.out.slice(0, start) + reference + st.out.slice(at + 1);
    // The atoms noted after it stand that much further on (`atomCollector`).
    for (const atom of atomCollector ?? []) {
        if (atom.at > start) {
            atom.at += reference.length - (at + 1 - start);
        }
    }
}

/**
 * `++reference|note++` or `!!reference|note!!`. The reference and the body are
 * written by the paragraph's rules, each as a part (`renderPart`); a reference
 * with nothing the plugin would accept is written as `&nbsp;`, so the note
 * stays a note. A marker character right before the note, at the start of the
 * reference (where `!!!` could open an admonition) or at the end of the body
 * (where it would pair with the closing marker) is written as a character
 * reference.
 */
function writeNote(state: MarkdownSerializerState, node: Node, marker: string): void {
    const st = internals(state);
    const ch = marker.charAt(0);
    // Text ending in the marker character would open the note one character early (`Wow!!!a|b!!`).
    state.write();
    referenceMarkerAt(st, st.out.length - 1, ch, 0);
    state.text(marker + MARKER_GUARD, false);
    const refStart = st.out.length;
    const outerMarker = st.noteMarker;
    st.noteMarker = ch;
    try {
        if (writableReference(node.child(0))) {
            renderPart(state, node.child(0), 'ref');
        } else {
            state.text('&nbsp;', false);
        }
        referenceMarkerAt(st, refStart, ch, refStart);
        state.text(NOTE_SEPARATOR, false);
        const bodyStart = st.out.length;
        renderPart(state, node.child(1), 'body');
        referenceMarkerAt(st, st.out.length - 1, ch, bodyStart);
    } finally {
        st.noteMarker = outerMarker;
    }
    // The literal glued to the marker is the note's; held, so no line break falls between them — on the next line it
    // would be the paragraph's. The guard stays last: after the literal, as after the bare marker.
    const literal = markLiteralOf(node);
    state.text((literal === null ? marker : HOLD_OPEN + marker + literal + HOLD_CLOSE) + MARKER_GUARD, false);
}

/**
 * `$body$` or `@body@`: the body a part whose marker is a character reference
 * inside it. The spaces the corpus writes inside the markers (`$ … $`) are the
 * body's own text and are written as they are read, so `$x$` stays `$x$`.
 */
function writeSidebar(state: MarkdownSerializerState, node: Node, marker: string, part: NotePart): void {
    const st = internals(state);
    state.write();
    const open = st.out.length;
    state.text(marker, false);
    renderPart(state, node, part);
    const literal = markLiteralOf(node);
    // The closing marker and the literal glued to it are held together (`writeNote`); the seam
    // stays at the marker, which the read-back pairs, and the literal follows it.
    state.text(literal === null ? marker : HOLD_OPEN + marker, false);
    seamCollector?.push({ node, open, close: st.out.length });
    if (literal !== null) {
        state.text(literal + HOLD_CLOSE, false);
    }
}

/** Where a sidebar's markers stand in the output being written: before the opening one, after the closing one. */
interface SidebarSeam {
    node: Node;
    open: number;
    close: number;
}

/**
 * Where an edit started: the document a transaction was applied to and how it
 * moved positions (`Transaction.before`, `Transaction.mapping`), so that a
 * refusal can say whether the edit or the file's own spelling is the cause
 * (`unwritableInNote`).
 */
export interface EditOrigin {
    doc: Node;
    mapping: Mapping;
    /**
     * The top-level blocks of the edited document the save writes by rule,
     * with their offsets (`FidelityPlan.rewritten` in `fidelity.ts`, the plan
     * that clears their `src`): exactly their textblocks are checked, the ones
     * outside the edit's range included and none of a block the save keeps.
     * For a copy of a whole block, `copyOf` is that block's offset in `doc`,
     * whose textblocks the copy's were read as.
     */
    rewritten?: readonly { node: Node; offset: number; copyOf?: number | null }[];
    /**
     * The text the textblock at a position of `doc` was read from
     * (`textblockSource` in `positions.ts`), or `null` where it is no longer
     * known: whether that text spells a character as a reference decides
     * which cause a refusal names.
     */
    sourceOf?: (pos: number) => string | null;
}

/** Where each sidebar's markers stand while `writtenTextblock` writes a textblock. */
let seamCollector: SidebarSeam[] | null = null;

/** Where each emoji atom's spelling starts while `writtenTextblock` writes a textblock. */
let atomCollector: { node: Node; at: number }[] | null = null;

/** A textblock as the save writes it (`writtenTextblock`): its text, its sidebars, and where each emoji atom's spelling starts in the text. */
interface WrittenTextblock {
    text: string;
    sidebars: ReadSidebar[];
    /**
     * The textblock as the save writes it with every character the writer
     * adds that is no white space — a paragraph's line-start escapes
     * (`wrapInline`) and brace escapes (`escapedLiterals`), as they report
     * them; a heading's and a cell's are in `text` already — or `null` where
     * those reports do not line up with the wrapped text.
     */
    atomText: string | null;
    /** Where each emoji atom's spelling starts in `atomText`. */
    atoms: { node: Node; at: number }[];
}

/** Why a sidebar right after a letter or digit is not made. */
export const SIDEBAR_GLUED_BEFORE = 'Not applied: a sidebar right after a letter or digit wouldn\'t be read as one — put a space before it.';
/** Why a left sidebar right before a digit is not made. */
export const SIDEBAR_GLUED_AFTER = 'A left sidebar right before a digit would not be read as a sidebar: put a space after it.';
/** Why a sidebar right after a URL is not made. */
export const SIDEBAR_GLUED_URL = 'A sidebar right after a web address would be read as part of the address: put a space before it.';
/** Why an edit is refused in a line whose character reference, written as its character, changes what is a sidebar (X4). */
export const SIDEBAR_REWRITTEN_REFERENCE: Said = said`Not applied: this line spells a character as ${value('&#…;')}, which the editor saves as the character, and the sidebar would change. Change the line once with ${quotedVerb(VERB.showInTextEditor)}.`;
/** Why an edit is refused in a line the editor would write so that a sidebar does not read back, for another reason than a character reference (X5). */
export const SIDEBAR_REWRITTEN = `This line can't be changed here: its sidebar wouldn't be saved as shown. Change it once with ${quotedVerb(VERB.showInTextEditor)}.`;
/** Why a sidebar is not made that would not read back, for none of the reasons above (C14a). */
export const SIDEBAR_NOT_READ = 'Not applied: the sidebar here wouldn\'t be saved as a sidebar. Keep a space before and after it.';
/** Why an edit is refused after which text would read as a sidebar the editor does not show (C14b). */
export const SIDEBAR_MADE: Said = said`Not applied: text here would turn into a sidebar when saved (a ${value('$…$')} or ${value('@…@')} in a web address). Keep a space between the characters that would do it.`;
/** Why an edit is refused after which VS Code's math would read text here as a formula, which the editor does not show (C14c). */
export const MATH_MADE: Said = said`Not applied: VS Code's math would read text here as a formula (${value('$…$')}). Keep a space between the characters that would do it.`;
/** Why a left sidebar is not made, nor an edit applied that leaves one, that VS Code's math would read as math (`InlineEngineDefinition.math`, X6). */
export const SIDEBAR_LEFT_MATH: Said = said`Left sidebars don't work while VS Code's math is on — it reads ${value('$…$')}. Turn off Markdown › Math: Enabled to use them.`;

/** What a block is called in a refusal that names it. */
const BLOCK_NOUNS: Readonly<Record<string, string>> = {
    bullet_list: 'list',
    ordered_list: 'list',
    blockquote: 'quote',
    table: 'table',
    container: 'container',
    admonition: 'admonition',
};

/**
 * Why an edit is refused that makes the save write the whole `block` again
 * (a list, a quote, a table: `EditOrigin.rewritten`) while another of its
 * textblocks, `textblock`, written by the editor, would not read a sidebar
 * back as it is shown — the file's spelling of that one, which the edit does
 * not touch: with `reference`, a character reference the editor writes as
 * the character.
 */
export function sidebarRewrittenBeside(block: Node, textblock: Node, reference: boolean): Said {
    // X7: the part named so it can be found once the hint is gone (ux-critic #10, finding 4).
    const whole = BLOCK_NOUNS[block.type.name] ?? 'block';
    const part = partLabel(block, textblock);
    const cause = reference ? said` — it spells a character as ${value('&#…;')}` : [];
    return said`This ${whole} can't be changed here: ${part} of it wouldn't keep its sidebar${cause}. Fix ${part} once with ${quotedVerb(VERB.showInTextEditor)}.`;
}

/** The sidebars the engine read in a text, by the text: a textblock is parsed once however often it is asked about. */
const readCache = new Map<string, ReadSidebar[]>();
/** How many texts `readCache` keeps; the oldest is dropped first. */
const READ_CACHE_SIZE = 512;
/** The links the engine read by themselves in a text (`autoLinksRead`), by the text; as many as `readCache`. */
const autoLinkCache = new Map<string, ReadAutoLink[]>();
/** The addresses in a text as the engine's linkify-it finds them (`addressesIn`), by the text; as many as `readCache`. */
const typedCache = new Map<string, TypedAddress[]>();
/**
 * Read textblocks with the engine `definition` describes — the host's, posted
 * with each document (`inlineEngineDefinition`): its linkify and typographer
 * settings, the registry's plugins the page runs, whether VS Code's math
 * claims `$`, whether it reads wiki embeds and whether it reads attributes.
 * The literals the page writes are read back with it too (`attrs.ts`,
 * `readUnit`): the engine is one, `currentInlineEngine`, and `attrsEngineFor`
 * is it with markdown-it-attrs where the definition's `attrs` says the host
 * runs it, and it alone where not. The save and the check of an edit write by
 * it alike: whether a `!` before a key is escaped is its `wikiEmbeds`, read
 * where the key is written, and whether a `{…}` is escaped or a literal line
 * kept apart from the next block is its `attrs`.
 */
export function setInlineEngine(definition: InlineEngineDefinition): void {
    if (!setCurrentInlineDefinition(definition)) {
        return;
    }
    readCache.clear();
    autoLinkCache.clear();
    typedCache.clear();
    escapeCache.clear();
    cellCache = new WeakMap();
    writtenCache = new WeakMap();
    forgetReadBack();
}

function engine(): MarkdownIt {
    return currentInlineEngine();
}

/** What `read` gives for `text`, remembered in `cache` by the text, the most recently asked kept and the oldest dropped first beyond `READ_CACHE_SIZE`. */
function remembered<T>(cache: Map<string, T>, text: string, read: (text: string) => T): T {
    let value = cache.get(text);
    if (value === undefined) {
        value = read(text);
        if (cache.size >= READ_CACHE_SIZE) {
            cache.delete(cache.keys().next().value as string);
        }
    } else {
        cache.delete(text);
    }
    cache.set(text, value);
    return value;
}

/** The sidebars the page's engine reads in `text` (`readSidebars`), remembered by the text. */
function sidebarsRead(text: string): ReadSidebar[] {
    return remembered(readCache, text, t => readSidebars(engine(), t));
}

/**
 * The links the page's engine reads by themselves in `text` (`readAutoLinks`),
 * remembered by the text: where the host's linkify starts and ends a bare
 * link, asked of it, never computed here.
 */
function autoLinksRead(text: string): ReadAutoLink[] {
    return remembered(autoLinkCache, text, t => readAutoLinks(engine(), t));
}

/** The sidebars the page's engine reads in `text` with linkify off: whether a URL is what took one (`lostReason`). */
function sidebarsReadWithoutLinkify(text: string): ReadSidebar[] {
    const md = engine() as MarkdownIt & { set(options: { linkify: boolean }): void };
    md.set({ linkify: false });
    try {
        return readSidebars(md, text);
    } finally {
        md.set({ linkify: currentInlineDefinition().linkify });
    }
}

/** The inline rules of VS Code's math, as the page's engine runs them (`useMathStandIn`). */
const MATH_RULES = ['math_inline', 'math_inline_block'];

/** The sidebars the page's engine reads in `text` without VS Code's math: whether math is what took one (`lostReason`). */
function sidebarsReadWithoutMath(text: string): ReadSidebar[] {
    const md = engine();
    md.inline.ruler.disable(MATH_RULES);
    try {
        return readSidebars(md, text);
    } finally {
        md.inline.ruler.enable(MATH_RULES);
    }
}

/** The textblocks whose inline content the parser reads, where a sidebar can stand or be read. */
const INLINE_TEXTBLOCKS: ReadonlySet<string> = new Set(['paragraph', 'heading', 'table_cell', 'table_header']);

/**
 * A textblock's inline content as the save writes it, unwrapped and with the
 * wrapper's hold markers taken out, and where each sidebar it holds stands in
 * that text: its kind, its opening marker and its closing marker. A paragraph
 * is written in the line-start form, as `blockSerializer` writes it
 * (`paragraphMarkdown`); a heading and a table cell by the save's own writers,
 * `headingText` and `cellText`, which carry each marker's place through their
 * last touches (`Spelled`). What the read-back compares a sidebar's text by
 * (`sidebarVerdict`) and a refusal says what stands beside a marker by
 * (`lostReason`); what is parsed is the save's own text (`unitsOf`).
 */
function writtenTextblock(textblock: Node): WrittenTextblock {
    const seams: SidebarSeam[] = [];
    const atoms: { node: Node; at: number }[] = [];
    const name = textblock.type.name;
    let inline: string;
    seamCollector = seams;
    atomCollector = atoms;
    try {
        inline = name === 'heading' ? inlineMarkdown(textblock, false) : name === 'paragraph' ? paragraphMarkdown(textblock) : cellMarkdown(textblock);
    } finally {
        seamCollector = null;
        atomCollector = null;
    }
    const spelled: Spelled = { text: inline, at: [...seams.flatMap(seam => [seam.open, seam.close - 1]), ...atoms.map(atom => atom.at)] };
    let written: Spelled;
    if (name === 'heading') {
        written = headingText(textblock, spelled);
    } else if (name === 'paragraph') {
        written = respelled(spelled, HOLD_RE, () => '');
    } else {
        written = cellText(textblock, spelled);
    }
    const sidebars = seams.map((seam, i) => ({ kind: seam.node.type.name, open: written.at[2 * i], close: written.at[2 * i + 1] }));
    if (name !== 'paragraph') {
        return { text: written.text, sidebars, atomText: written.text, atoms: atoms.map((atom, i) => ({ node: atom.node, at: written.at[2 * seams.length + i] })) };
    }
    const asWritten = paragraphAsWritten(textblock, inline, atoms.map(atom => atom.at));
    return {
        text: written.text,
        sidebars,
        atomText: asWritten?.text ?? null,
        atoms: atoms.map((atom, i) => ({ node: atom.node, at: asWritten?.at[i] ?? -1 })),
    };
}

/**
 * A paragraph's inline Markdown (`inline`, hold markers in it) as the save
 * writes it, but for its white space, with the places `at` of `inline` moved
 * along: the backslash the wrap puts at a line start where it reports one
 * (`wrapInline`), the hold markers out, then each backslash the brace escape
 * puts in the wrapped text (`escapedLiterals`), placed by the characters that
 * are no white space, which the wrap writes as they were. `null` where those
 * do not line up. The wrap's width is the paragraph's own at the line start;
 * where it starts a line does not depend on it.
 */
function paragraphAsWritten(node: Node, inline: string, at: readonly number[]): Spelled | null {
    const limit = (node.attrs.wrapWidth as number | null) ?? Math.max(writeOptions.defaultWrap, (node.attrs.lineWidth as number | null) ?? 0);
    const inserted: number[] = [];
    const wrapped = wrapInline(inline, limit, limit, inserted).join('\n');
    // The line-start backslashes, before the characters the wrap reported, then the holds out.
    let lined: Spelled = { text: inline, at: [...at] };
    for (const place of [...inserted].sort((a, b) => b - a)) {
        lined = { text: `${lined.text.slice(0, place)}\\${lined.text.slice(place)}`, at: lined.at.map(p => (p >= place ? p + 1 : p)) };
    }
    const plain = respelled(lined, HOLD_RE, () => '');
    // The characters that are no white space stand in `wrapped` in the order they stand in `plain`.
    const braces = escapedLiterals(node, wrapped, 'paragraph').at;
    if (braces.length === 0) {
        return plain;
    }
    const ofWrapped = new Map<number, number>();
    let j = 0;
    for (let i = 0; i < wrapped.length; i++) {
        if (isBlank(wrapped[i])) {
            continue;
        }
        while (j < plain.text.length && isBlank(plain.text[j])) {
            j++;
        }
        if (plain.text[j] !== wrapped[i]) {
            return null;
        }
        ofWrapped.set(i, j++);
    }
    let text = plain.text;
    let places = plain.at;
    for (const brace of [...braces].sort((a, b) => b - a)) {
        const place = ofWrapped.get(brace);
        if (place === undefined) {
            return null;
        }
        text = `${text.slice(0, place)}\\${text.slice(place)}`;
        places = places.map(p => (p >= place ? p + 1 : p));
    }
    return { text, at: places };
}

/**
 * Text being written, and places in it that a check follows through the
 * writer's last touches (`respelled`): where each sidebar's markers stand, in
 * `writtenTextblock`; none when the save writes the same text.
 */
interface Spelled {
    text: string;
    at: number[];
}

/**
 * `spelled` with every match of the global `pattern` replaced, and each place
 * moved by what the replacements before it added or took away; a place inside
 * a match moves to where its replacement starts.
 */
function respelled(spelled: Spelled, pattern: RegExp, replace: (match: string) => string): Spelled {
    const moves: { start: number; end: number; before: number; after: number }[] = [];
    let text = '';
    let last = 0;
    let shift = 0;
    for (const match of spelled.text.matchAll(pattern)) {
        const start = match.index ?? 0;
        const replacement = replace(match[0]);
        text += spelled.text.slice(last, start) + replacement;
        last = start + match[0].length;
        moves.push({ start, end: last, before: shift, after: shift + replacement.length - match[0].length });
        shift += replacement.length - match[0].length;
    }
    text += spelled.text.slice(last);
    const at = spelled.at.map(place => {
        let moved = place;
        for (const move of moves) {
            if (place < move.start) {
                break;
            }
            moved = place < move.end ? move.start + move.before : place + move.after;
        }
        return moved;
    });
    return { text, at };
}

/** A `#` run ending a heading's text, which its line would read as a closing sequence. */
const CLOSING_HASHES = /#+$/g;

/**
 * A heading's text as its line writes it after the `#`s and the space: its
 * requirement id's prefix, then its inline content on one line — a hard break
 * a note inside it holds is a space — with a trailing `#` run escaped where no
 * suffix follows it, and a `{…}` the plugin would take off its text escaped
 * (`escapedLiterals`). The one spelling
 * the save (`blockSerializer`) and the check of an edit (`writtenTextblock`)
 * both write.
 */
function headingText(node: Node, inline: Spelled): Spelled {
    let text = respelled(respelled(respelled(inline, HOLD_RE, () => ''), /\\\n/g, () => ' '), /\s+$/g, () => '');
    if ((node.attrs.attrsSuffix as string | null) === null && /(^| )#+$/.test(text.text)) {
        text = respelled(text, CLOSING_HASHES, run => '\\' + run);
    }
    const prefix = (node.attrs.reqPrefix as string | null) ?? '';
    const escaped = escapedLiterals(node, prefix + text.text, 'heading');
    // A marker after an escaped brace moves by its backslash.
    return { text: escaped.text, at: text.at.map(place => place + prefix.length + escaped.at.filter(at => at <= place + prefix.length).length) };
}

function sameSidebar(a: ReadSidebar, b: ReadSidebar): boolean {
    return a.kind === b.kind && a.open === b.open && a.close === b.close;
}

/**
 * Where a part does not read back as the sidebars it holds (`sidebarVerdict`):
 * the textblock `at`, as the save writes it unwrapped (`written`, which the
 * reason reads what stands beside a marker in), and the sidebar of it not read
 * back (`lost`) — none when a sidebar is read that the page does not show.
 */
interface SidebarMismatch {
    written: WrittenTextblock;
    lost?: ReadSidebar;
    at: Node;
    /** Not a sidebar but a formula is read that the page does not show. */
    math?: boolean;
}

/** Each textblock as the save writes it (`writtenTextblock`), by the node; made anew with the engine. */
let writtenCache = new WeakMap<Node, WrittenTextblock>();

/** `writtenTextblock`, remembered by the node. */
function writtenOf(textblock: Node): WrittenTextblock {
    let written = writtenCache.get(textblock);
    if (written === undefined) {
        written = writtenTextblock(textblock);
        writtenCache.set(textblock, written);
    }
    return written;
}

/**
 * Why a sidebar the parser does not read back where it stands is lost, said
 * as what to do: for a left one, VS Code's math reading its `$…$` as math —
 * with a space beside each glued marker it comes back only without the math
 * rules, so no space helps —
 * else a letter or digit before its marker, a digit after a left one's closer
 * (`sidebarCanOpen`, `sidebarCanClose`), or a web address that reads it in —
 * the sidebar comes back with linkify off.
 */
function lostReason(text: string, lost: ReadSidebar): Said {
    const marker = text.charAt(lost.open);
    const gluedBefore = lost.open > 0 && !sidebarCanOpen(text.charAt(lost.open - 1), marker);
    const gluedAfter = lost.close + 1 < text.length && !sidebarCanClose(marker, text.charAt(lost.close + 1));
    if (lost.kind === 'left_sidebar' && currentInlineDefinition().math) {
        // First, as the spaces the glued hints ask for would not help: with them, math is what takes it.
        const shift = gluedBefore ? 1 : 0;
        const spaced = `${text.slice(0, lost.open)}${gluedBefore ? ' ' : ''}${text.slice(lost.open, lost.close + 1)}${gluedAfter ? ' ' : ''}${text.slice(lost.close + 1)}`;
        const moved: ReadSidebar = { kind: lost.kind, open: lost.open + shift, close: lost.close + shift };
        if (!sidebarsRead(spaced).some(r => sameSidebar(r, moved)) && sidebarsReadWithoutMath(spaced).some(r => sameSidebar(r, moved))) {
            return SIDEBAR_LEFT_MATH;
        }
    }
    if (gluedBefore) {
        return SIDEBAR_GLUED_BEFORE;
    }
    if (gluedAfter) {
        return SIDEBAR_GLUED_AFTER;
    }
    if (currentInlineDefinition().linkify && sidebarsReadWithoutLinkify(text).some(r => sameSidebar(r, lost))) {
        return SIDEBAR_GLUED_URL;
    }
    return SIDEBAR_NOT_READ;
}

/**
 * Why the save cannot write `unit`, the part `index` of the top-level `block`,
 * so that it reads back as it is shown, its `verdict` given: an
 * attribute literal it does not read back, or text it reads as one, named in
 * the reason; then a sidebar. When the same part of the document the edit
 * started from already read back otherwise (`origin`), the cause is how the
 * file spells it, which the editor rewrites — a character reference it writes
 * as the character (`h&#116;tp://e.com/$x$`, an address once written out,
 * takes the sidebar in), when the text that textblock was read from holds one
 * (`EditOrigin.sourceOf`), else unnamed; for a literal, that literal — and the
 * reason says so: it is edited in the text editor once. Nothing is let through
 * on that account, a literal's removal included: an edit applies exactly when
 * the save then reads back what the page shows. Where what fails is only
 * written again beside the edit (`beside`: a textblock outside its range), the
 * reason names the block the edit rewrites whole.
 */
function unitRefusal(block: { node: Node; offset: number; copyOf?: number | null }, unit: WrittenUnit, index: number, verdict: UnitVerdict, beside: boolean, origin?: EditOrigin): Said {
    const before = origin === undefined ? null : unitBefore(origin, block, unit, index);
    if (verdict.lost !== null) {
        if (before?.verdict.lost == null) {
            return literalLostReason(verdict.lost);
        }
        // The part named is the one the named literal stands on or in, in the document the edit started from.
        return beside ? literalRewrittenBeside(block.node, before.verdict.lost.at ?? verdict.lost.at ?? block.node, before.verdict.lost) : literalRewritten(before.verdict.lost);
    }
    const mismatch = verdict.mismatch as SidebarMismatch;
    const old = before?.verdict.mismatch ?? null;
    if (origin !== undefined && before !== null && old !== null) {
        const source = origin.sourceOf?.(before.positionOf(old.at)) ?? null;
        const reference = source !== null && CHARACTER_REFERENCE.test(source);
        if (beside) {
            return sidebarRewrittenBeside(block.node, mismatch.at, reference);
        }
        return reference ? SIDEBAR_REWRITTEN_REFERENCE : SIDEBAR_REWRITTEN;
    }
    return mismatch.lost !== undefined ? lostReason(mismatch.written.text, mismatch.lost) : mismatch.math ? MATH_MADE : SIDEBAR_MADE;
}

/**
 * The part of the document an edit started from that `unit` (part `index` of
 * `block` in the edited one) was made of, with its verdict and where a
 * textblock of it stands there: a copy's own part `index` of the block it
 * copies (`copyOf`), else the part holding the position the unit's start maps
 * back to. `null` where there is none.
 */
function unitBefore(origin: EditOrigin, block: { node: Node; offset: number; copyOf?: number | null }, unit: WrittenUnit, index: number): { verdict: UnitVerdict; positionOf: (node: Node) => number } | null {
    let oldBlock: Node | null;
    let oldOffset: number;
    let oldUnit: WrittenUnit | undefined;
    if (block.copyOf !== undefined && block.copyOf !== null) {
        oldOffset = block.copyOf;
        oldBlock = origin.doc.nodeAt(oldOffset);
        oldUnit = oldBlock === null ? undefined : unitsOf(asWrittenIn(origin.doc, oldBlock, oldOffset))[index];
    } else {
        const pos = Math.min(origin.mapping.invert().map(block.offset + unit.from + 1, -1), origin.doc.content.size);
        const $old = origin.doc.resolve(pos);
        if ($old.depth === 0 && pos >= origin.doc.content.size) {
            return null;
        }
        oldOffset = $old.depth === 0 ? pos : $old.before(1);
        oldBlock = origin.doc.nodeAt(oldOffset);
        oldUnit = oldBlock === null ? undefined : unitsOf(asWrittenIn(origin.doc, oldBlock, oldOffset)).find(u => u.from <= pos - oldOffset && pos - oldOffset < u.to);
    }
    const verdict = oldUnit === undefined ? null : unitVerdict(oldUnit);
    if (oldUnit === undefined || verdict === null) {
        return null;
    }
    const textblocks = oldUnit.textblocks;
    return { verdict, positionOf: node => oldOffset + (textblocks.find(t => t.node === node)?.pos ?? 0) };
}

/**
 * Why an edit is refused after which two runs of one element — inline code,
 * strong emphasis … — would stand side by side in the file, which the parser
 * reads as one: the two differ only in their `{…}`, and the first's would be lost.
 */
export function mergedReason(noun: string): string {
    // C12, as the critique words it.
    return `Not applied: the two ${noun} parts would join into one and lose their attributes. Give both the same attributes, or keep a character between them.`;
}

/**
 * Why an edit is refused after which the save would not read back as the page
 * shows it, by what the comparison found (`ReadCause`): the "Not applied:"
 * family (#10 C6–C12), its nouns the row's own (`markNoun`), a way out that
 * points at the text editor naming the verb that opens it.
 */
export function causeReason(cause: ReadCause): string {
    const editor = quotedVerb(VERB.showInTextEditor);
    switch (cause.kind) {
        case 'merged':
            return mergedReason(cause.noun);
        case 'lost':
            return `Not applied: this ${cause.noun} would lose its formatting when saved — it touches the text beside it. Add a space next to it.`;
        case 'made':
            return `Not applied: these characters would turn into ${cause.noun} when saved. Add a space between them.`;
        case 'text':
            return `Not applied: some of this text would be saved as formatting. Change it with ${editor}.`;
        case 'address':
            return `Not applied: the ${cause.noun === 'image' ? 'image\'s path' : 'link\'s address'} can't be saved as shown here. Change it, or use ${editor}.`;
        case 'title':
            return `Not applied: the ${cause.noun}'s title can't be saved as shown here. Change it, or use ${editor}.`;
        case 'block':
            return `Not applied: this would become ${cause.noun}, which this editor can't show. Write it via ${editor}.`;
        case 'moved':
            return `Not applied: when saved, this text would move to another place in the document — into or out of a list item, a quote or a box. Change it with ${editor}.`;
        case 'unread':
            return `Not applied: the editor couldn't check how this would be saved. Use ${editor}.`;
    }
}

/** Why an edit is refused after which text would be read as attributes no literal gives (X8). */
export const LITERAL_MADE: Said = said`Not applied: text here would turn into attributes when saved. Change the text around the ${value('{')}, or use ${quotedVerb(VERB.showInTextEditor)}.`;

/**
 * Why an edit is refused after which the literal `lost` names would not read
 * back where the save writes it — a `$` in it pairing with another as math or
 * a left sidebar, inline code or a link reaching into it, a line break the
 * wrap puts before it — or, `literal` `null`, text would be read as
 * attributes.
 */
export function literalLostReason(lost: LiteralLoss): Said {
    if (lost.cause !== undefined) {
        return causeReason(lost.cause);
    }
    if (lost.literal === null) {
        return LITERAL_MADE;
    }
    // X9
    return said`Not applied: ${value(lost.literal)} wouldn't stay attributes — something else in the block (a ${value('$')}, code, a line break) would take them. Change the block with ${quotedVerb(VERB.showInTextEditor)}.`;
}

/** Why an edit is refused in a line whose literal `lost` names already does not read back as it is shown, edited or not — or, `literal` `null`, which already reads text as attributes (X10). */
export function literalRewritten(lost: LiteralLoss): Said {
    const editor = quotedVerb(VERB.showInTextEditor);
    if (lost.cause?.kind === 'unread') {
        return causeReason(lost.cause);
    }
    if (lost.cause !== undefined) {
        return `This line can't be changed here: it wouldn't be saved as shown. Change it once with ${editor}.`;
    }
    if (lost.literal === null) {
        return `This line can't be changed here: text in it would turn into attributes. Change it once with ${editor}.`;
    }
    return said`This line can't be changed here: its attributes ${value(lost.literal)} wouldn't stay attributes. Remove them, or change the line once with ${editor}.`;
}

/**
 * `literalRewritten` for another part of a block the edit makes the save write
 * whole (`sidebarRewrittenBeside`): `textblock` the node the literal is written
 * on or in — a cell, a heading, a paragraph, an item — or the block itself
 * for its own literal (a list's, a table's, a quote's).
 */
export function literalRewrittenBeside(block: Node, textblock: Node, lost: LiteralLoss): Said {
    // C13: the part named (`partLabel`: "row 3", "item 2") so it can be found once the hint is gone, and the verb that opens the text editor.
    const whole = BLOCK_NOUNS[block.type.name] ?? 'block';
    const editor = quotedVerb(VERB.showInTextEditor);
    if (lost.cause?.kind === 'unread') {
        return causeReason(lost.cause);
    }
    if (lost.literal !== null && lost.cause === undefined && !textblock.isTextblock && textblock.type.name !== 'list_item') {
        return said`This ${whole} can't be changed here: its attributes ${value(lost.literal)} wouldn't stay attributes. Remove them, or fix them once with ${editor}.`;
    }
    const part = partLabel(block, textblock);
    if (lost.cause !== undefined) {
        return `This ${whole} can't be changed here: ${part} wouldn't be saved as shown. Fix ${part} once with ${editor}.`;
    }
    if (lost.literal === null) {
        return `This ${whole} can't be changed here: text in ${part} would turn into attributes. Fix ${part} once with ${editor}.`;
    }
    return said`This ${whole} can't be changed here: the attributes ${value(lost.literal)} in ${part} wouldn't stay attributes. Fix ${part} once with ${editor}.`;
}

/**
 * In a table cell a `|` in text is a cell boundary to the table plugin, so it
 * is escaped where every other character the engine would read as syntax is:
 * in the text, the alt text and a sidebar's text, as `\|`. What is written
 * verbatim — code, an attribute span's literal — gets no escape; a `|` there
 * has no spelling and is not made (`unwritableInTable`).
 */
const ESCAPE_IN_CELL = new RegExp(`${ESCAPE_EXTRA.source}|\\|`, ESCAPE_EXTRA.flags);

function inlineSerializer(fromBlockStart: boolean, inTableCell: boolean): MarkdownSerializer {
    return new EditorMarkdownSerializer({
        ...inlineNodes,
        paragraph(state, node) {
            internals(state).inTableCell = inTableCell;
            state.renderInline(node, fromBlockStart);
            state.closeBlock(node);
        },
    }, marks, { escapeExtraCharacters: inTableCell ? ESCAPE_IN_CELL : ESCAPE_EXTRA });
}

const inlineSerializers = new Map<string, MarkdownSerializer>();

/** The inline serializer for a line's start or its middle, or a table cell. */
function inlineFor(fromBlockStart: boolean, inTableCell: boolean): MarkdownSerializer {
    const key = `${fromBlockStart}/${inTableCell}`;
    let serializer = inlineSerializers.get(key);
    if (serializer === undefined) {
        serializer = inlineSerializer(fromBlockStart, inTableCell);
        inlineSerializers.set(key, serializer);
    }
    return serializer;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/*
 * A changed pipe table is written in **the tidy form**: the one the
 * extension's own **Format Table** writes (`src/services/table`), read from
 * there rather than stated twice, so a table the editor saved and a table the
 * text editor formatted are the same text:
 *
 * - one line per row — the header row, the delimiter row, the body rows — each
 *   `| cell | cell |`, outer pipes written, one space inside each pipe;
 * - a column is as wide as its widest cell, counted in monospace columns (a
 *   CJK character is two), and at least as wide as its delimiter needs — 1
 *   unaligned, 2 left or right, 3 centred; every cell is padded to it: an
 *   unaligned or left-aligned column's cells with spaces after the text, a
 *   right-aligned column's before it, a centred column's on both sides (the
 *   odd space after);
 * - the delimiter row carries the alignment: `---` none, `:--` left, `:-:`
 *   centre, `--:` right, as many dashes as the column is wide;
 * - a cell is its inline Markdown on one line, trimmed, as the plugin trims
 *   it: a `|` in its text is escaped as `\|` where the text is escaped
 *   (`ESCAPE_IN_CELL`); an empty cell is its padding, so never `||`, which
 *   the plugin reads as a colspan; a cell whose text reads as a delimiter cell
 *   (`---`, `:-:`) has its first character escaped, or a row of them would
 *   read as a delimiter row; `^^`, the plugin's rowspan, is escaped as every
 *   `^` is (`ESCAPE_EXTRA`).
 *
 * The plugin finds the cell boundaries in the raw line before any inline
 * parse: a `|` after a backslash is no boundary, one inside single-backtick
 * code is none either, one inside a longer fence is. So a cell also writes a
 * link's destination with `|` and a backtick percent-encoded, and a `|` or a
 * backtick in a link title escaped (a raw backtick opens code for the row scan); a bare or
 * angle link holding either is written inline; a backslash right before a code
 * span (text ending in `\`) is `&#92;`, because the row scan reads `\\` as
 * escaping the backtick after it and then takes the span's closing backtick
 * for an opening one. What has no spelling at all — code, or an attribute
 * span's literal, holding a `|` — is not made (`unwritableInTable`), and a
 * table the file holds such code in stays a source block (`blocks.ts`).
 *
 * An untouched table is its slice, as every block is, so a table written in
 * any other form stays in it until it is edited.
 */

/** A backslash pair — a text's escaped `\` — right before a code span opens (`` `…` ``), holds between. */
const BACKSLASH_BEFORE_CODE = new RegExp(`\\\\\\\\(?=[${HOLD_CLOSE}]*${HOLD_OPEN}\`)`, 'g');

/** A cell's text that the plugin would read as a delimiter cell (GFM's, or multimd's `=` and `+`). */
const READS_AS_DELIMITER = /^:?(?:-+|=+):?\+?$/;

/** One cell's inline content as its row writes it, hold markers included, before the tidy form's last touches (`tableCellMarkdown`). */
function cellMarkdown(cell: Node): string {
    const paragraph = editorSchema.nodes.paragraph.create(null, cell.content);
    return inlineFor(false, true).serialize(editorSchema.topNodeType.create(null, [paragraph]));
}

/** Each cell as `tableCellMarkdown` writes it, by the node: a table is written whole for every keystroke in it (`unitsOf`). Made anew with the engine, which decides its escapes (`setInlineEngine`). */
let cellCache = new WeakMap<Node, string>();

/** One cell's inline content as the tidy form writes it (see above), unpadded. Remembered by the node. */
export function tableCellMarkdown(cell: Node): string {
    let written = cellCache.get(cell);
    if (written === undefined) {
        written = cellText(cell, { text: cellMarkdown(cell), at: [] }).text;
        cellCache.set(cell, written);
    }
    return written;
}

/**
 * A cell's inline content, as its row wrote it (`cellMarkdown`), given the
 * tidy form's last touches, and a `{…}` in its text the plugin would take as
 * the cell's attributes, or anything's in it, escaped (`escapedLiterals`):
 * the one spelling the save (`tableCellMarkdown`) and the check of an edit
 * (`writtenTextblock`) both write. `cell` is the node it is written from.
 */
function cellText(cell: Node, inline: Spelled): Spelled {
    let written = respelled(inline, BACKSLASH_BEFORE_CODE, () => '&#92;');
    written = respelled(written, HOLD_RE, () => '');
    written = respelled(written, /\r?\n/g, () => ' ');
    written = respelled(written, /^\s+|\s+$/g, () => '');
    if (READS_AS_DELIMITER.test(written.text)) {
        written = { text: `\\${written.text}`, at: written.at.map(place => place + 1) };
    }
    const escaped = escapedLiterals(cell, written.text, 'cell');
    // A marker after an escaped brace moves by its backslash.
    return { text: escaped.text, at: written.at.map(place => place + escaped.at.filter(at => at <= place).length) };
}

/** The formatter's alignment for a column's. */
const FORMATTER_ALIGN: Readonly<Record<Exclude<TableAlign, null>, MDTableAlign>> = {
    left: MDTableAlign.Left,
    center: MDTableAlign.Center,
    right: MDTableAlign.Right,
};

/**
 * The lines of a table in the tidy form. The header row is the first row,
 * whatever its cells' type, and a column's alignment is its header cell's (the
 * page keeps the column's other cells equal to it). A cell spanning columns,
 * which a pipe table has no spelling for and the schema never parses, is
 * written as itself and empty cells after it, so the rows stay rectangular.
 */
export function tableLines(table: Node): string[] {
    const rows: { text: string; align: TableAlign }[][] = [];
    table.forEach(row => {
        const cells: { text: string; align: TableAlign }[] = [];
        row.forEach(cell => {
            cells.push({ text: tableCellMarkdown(cell), align: (cell.attrs.align as TableAlign | undefined) ?? null });
            for (let k = 1; k < ((cell.attrs.colspan as number | undefined) ?? 1); k++) {
                cells.push({ text: '', align: null });
            }
        });
        rows.push(cells);
    });
    const formatted = new MDTable(rows.map(r => r.map(c => c.text)), 1);
    formatted.aligns = Array.from({ length: formatted.columnCount }, (_, c) => {
        const align = rows[0]?.[c]?.align ?? null;
        return align === null ? MDTableAlign.Auto : FORMATTER_ALIGN[align];
    });
    return formatted.stringify().split('\n');
}

/** Why a cell holds no line break: said wherever a hard break is refused, by key (`webview/tables.ts`) or by any other edit. */
export const CELL_BREAK_REFUSAL = 'A table cell holds one line — no line break inside it. Tab moves to the next cell.';

/** Why inline code in a table cell holds no `|` (C3, as the critique words it). */
export const CELL_PIPE_REFUSAL: Said = said`${value('|')} can't go in inline code in a table cell — it would split the row. Type it outside the code.`;

/** Why a footnote in a table cell holds no `|` — its label or an inline footnote's text (review 1 H3), as `CELL_PIPE_REFUSAL` words it. */
export const FOOTNOTE_CELL_PIPE_REFUSAL: Said = said`${value('|')} can't go in a footnote in a table cell — it would split the row. Take it out of the footnote first.`;

/**
 * Why a table between `from` and `to` cannot be written so that it reads back
 * as itself, or `null` — what the tidy form above has no spelling for, which
 * the page refuses to make (`webview/tables.ts`), as it refuses an unwritable
 * note: a hard break in a cell (a sidebar can hold one), code holding a `|`,
 * a footnote whose label or text holds one, an attribute span, emphasis or a
 * link whose literal holds a `|` or a backtick.
 */
export function unwritableInTable(doc: Node, from = 0, to = doc.content.size): Said | null {
    let reason: Said | null = null;
    const start = Math.max(0, Math.min(from, to));
    const end = Math.min(doc.content.size, Math.max(from, to));
    doc.nodesBetween(start, end, node => {
        if (reason !== null) {
            return false;
        }
        if (node.type.name !== 'table') {
            return !node.isTextblock;
        }
        node.descendants(child => {
            if (reason !== null) {
                return false;
            }
            if (child.type.name === 'hard_break') {
                reason = CELL_BREAK_REFUSAL;
            } else if (child.isText && (child.text ?? '').includes('|') && child.marks.some(m => m.type.name === 'code')) {
                reason = CELL_PIPE_REFUSAL;
            } else if (child.type.name === 'footnote_ref' && footnoteSpelling(child).includes('|')) {
                // The row splits at it, escaped or not: the label is no label then, the inline footnote's text cut.
                reason = FOOTNOTE_CELL_PIPE_REFUSAL;
            } else {
                const span = [child, ...child.marks].find(c => holderOfCarrier(c.type.name) !== undefined && /[|`]/.test(markLiteralOf(c) ?? ''));
                if (span !== undefined) {
                    // X3
                    reason = said`Not applied: the attributes ${value(markLiteralOf(span) as string)} hold a ${value('|')} or a backtick, which would split the table row. Remove it from the attributes.`;
                }
            }
            return true;
        });
        return false;
    });
    return reason;
}

/** A textblock's inline content as one line of Markdown, hold markers included, hard breaks as `\` + newline. */
function inlineMarkdown(node: Node, fromBlockStart: boolean): string {
    const paragraph = editorSchema.nodes.paragraph.create(null, node.content);
    const doc = editorSchema.topNodeType.create(null, [paragraph]);
    return inlineFor(fromBlockStart, false).serialize(doc);
}

/**
 * A paragraph's inline content as the save writes it before wrapping it: in
 * the line-start form, as a paragraph starts a line. The one call both the
 * save (`blockSerializer`) and the check of an edit (`writtenTextblock`) make.
 */
function paragraphMarkdown(node: Node): string {
    return inlineMarkdown(node, true);
}

/**
 * Where the save writes `node`'s literal, as `attrsReadAt` knows it: the
 * node's name, a fenced code block's by the fence it is written with
 * (`fenceHolder`, `fenceOf`). What the Attributes field and a copy judge a
 * literal by (`literalPlaceOf`, `withoutId`).
 */
export function literalHolder(node: Node): string {
    return node.type.name === 'code_block' ? fenceHolder(fenceOf(node)) : node.type.name;
}

function blockSerializer(options: SerializeOptions): MarkdownSerializer {
    return new EditorMarkdownSerializer({
        ...inlineNodes,
        paragraph(state, node) {
            // Flush the pending block separator and write the line prefix first,
            // so the column the first line starts at is known.
            state.write();
            const st = internals(state);
            // An entry's first paragraph: its head is no part of the width (plan §3a, review 2 L-d), so a long label
            // does not widen the lines after it.
            const column = st.entryHead === true ? characterCount(st.delim) : characterCount(st.out.slice(st.out.lastIndexOf('\n') + 1));
            st.entryHead = undefined;
            const limit = (node.attrs.wrapWidth as number | null)
                ?? Math.max(options.defaultWrap, (node.attrs.lineWidth as number | null) ?? 0);
            const wrapped = wrapInline(paragraphMarkdown(node), limit - column, limit - characterCount(st.delim)).join('\n');
            const text = escapedLiterals(node, wrapped, 'paragraph').text;
            state.text((st.entryBreak === undefined ? text : withHardBreaks(text, st.entryBreak)) + keptTrailingSpace(node, options), false);
            state.closeBlock(node);
        },
        footnote_entry(state, node) {
            // `[^label]: ` and the first block on its line, that block's next lines prefixed as the file had
            // them (`continuation`: lazy, as Daniel writes them, or indented); every later block indented by
            // four. A hard break in it is written as the entry writes one (`breakStyle`, two spaces by default).
            const st = internals(state);
            const outer = st.entryBreak;
            st.entryBreak = (node.attrs.breakStyle as string | null) ?? ENTRY_BREAK;
            try {
                node.forEach((child, _offset, i) => {
                    if (i > 0) {
                        state.wrapBlock(ENTRY_INDENT, null, node, () => state.render(child, node, i));
                        return;
                    }
                    const paragraph = child.type.name === 'paragraph';
                    // An empty text is `[^label]:` alone: no space after it at a line's end.
                    const head = `[^${node.attrs.label as string}]:${paragraph && child.content.size === 0 ? '' : node.attrs.space as string}`;
                    const continuation = paragraph ? (node.attrs.continuation as string | null) ?? '' : ENTRY_INDENT;
                    st.entryHead = paragraph;
                    try {
                        state.wrapBlock(continuation, head, node, () => state.render(child, node, 0));
                    } finally {
                        st.entryHead = undefined;
                    }
                });
            } finally {
                st.entryBreak = outer;
            }
        },
        heading(state, node) {
            const suffix = node.attrs.attrsSuffix as string | null;
            // One line (`headingText`); a trailing ` #` run is an ATX closing sequence and is escaped there.
            const line = '#'.repeat(node.attrs.level as number) + ' ' + headingText(node, { text: inlineMarkdown(node, false), at: [] }).text;
            state.write(suffix === null ? line.replace(/\s+$/, '') + keptTrailingSpace(node, options) : line.replace(/\s+$/, '') + ' ' + suffix);
            state.closeBlock(node);
        },
        blockquote(state, node) {
            state.wrapBlock('> ', null, node, () => state.renderContent(node));
        },
        bullet_list(state, node) {
            const { indent, marker } = listMarkers(node);
            state.renderList(node, indent, marker);
        },
        ordered_list(state, node) {
            const { indent, marker } = listMarkers(node);
            state.renderList(node, indent, marker);
        },
        list_item(state, node) {
            const literal = node.attrs.literal as string | null;
            if (literal === null || !itemTakesLiteral(node)) {
                state.renderContent(node);
                return;
            }
            // `- text {.a}`: after a space at the end of the first paragraph's
            // last line, where markdown-it-attrs gives it to the item; not wrapped.
            node.forEach((child, _offset, i) => {
                state.render(child, node, i);
                if (i === 0) {
                    const st = internals(state);
                    st.out = `${st.out.replace(/[ \t]+$/, '')} ${literal}`;
                }
            });
        },
        code_block(state, node) {
            const content = node.textContent;
            if (isIndentedCode(node)) {
                // Indented, as written.
                state.text(content.split('\n').map(l => (l === '' ? '' : '    ' + l)).join('\n'), false);
                state.closeBlock(node);
                return;
            }
            // Lengthened past a closing line inside (`savedFence`); a fence's attribute literal stands on its opening line (`blocks.ts`).
            state.write(savedOpeningLine(node) + '\n');
            state.text(content, false);
            state.write('\n');
            state.write(savedFence(node));
            state.closeBlock(node);
        },
        horizontal_rule(state, node) {
            // On a line a list item's marker opened, a rule of the marker's own character is read as a
            // rule that ends the list (`* ***`, `- ---`): it is written with another character.
            state.write('');
            const st = internals(state);
            const line = st.out.slice(st.out.lastIndexOf('\n') + 1);
            const markup = String(node.attrs.markup || '---');
            state.write([markup, '***', '---', '___'].find(m => !line.includes(m[0])) ?? markup);
            state.closeBlock(node);
        },
        table(state, node) {
            // The tidy form (above); never wrapped, since a row is one line.
            state.text(tableLines(node).join('\n'), false);
            state.closeBlock(node);
        },
        container(state, node) {
            // `::: name info`, the body at the container's own indentation, and the fence again.
            // The body is written first with the fence as it was, and the fence
            // lengthened afterwards if a line of it would close the container.
            const st = internals(state);
            const markup = String(node.attrs.markup || ':::');
            const name = node.attrs.name as string;
            state.write();
            const openAt = st.out.length;
            state.write(markup + (name === '' ? '' : ` ${name}`) + (node.attrs.info as string));
            state.ensureNewLine();
            const bodyAt = st.out.length;
            if (!onlyEmptyParagraph(node)) {
                state.renderContent(node);
            }
            st.flushClose(1);
            const fence = containerFence(markup, st.out.slice(bodyAt), st.delim);
            if (fence !== markup) {
                st.out = st.out.slice(0, openAt) + fence + st.out.slice(openAt + markup.length);
            }
            state.write(fence);
            state.closeBlock(node);
        },
        admonition(state, node) {
            // `!!! type "Title"`, the body indented by four (the plugin's `blkIndent + 4`).
            state.write(admonitionHeader(node));
            if (onlyEmptyParagraph(node)) {
                // A body of one empty paragraph is no line at all, not a line of spaces.
                state.closeBlock(node);
                return;
            }
            state.ensureNewLine();
            state.wrapBlock(ADMONITION_INDENT, null, node, () => state.renderContent(node));
        },
    }, marks, { escapeExtraCharacters: ESCAPE_EXTRA });
}

/**
 * How a list writes its items (`renderList`): the indent of an item's
 * continuation lines and the marker of item `i` — `- ` (the list's bullet),
 * or the number right-aligned to the widest one, its delimiter and a space.
 * The one spelling the list writers and the read-back of an item
 * (`itemMarkdown`) use.
 */
function listMarkers(node: Node): { indent: string; marker: (i: number) => string } {
    if (node.type.name === 'bullet_list') {
        const bullet = String(node.attrs.bullet || '-');
        return { indent: '  ', marker: () => `${bullet} ` };
    }
    const start = Number(node.attrs.order ?? 1);
    const delimiter = String(node.attrs.delimiter || '.');
    const maxWidth = String(start + node.childCount - 1).length;
    return {
        indent: ' '.repeat(maxWidth + 2),
        marker: i => {
            const n = String(start + i);
            return ' '.repeat(maxWidth - n.length) + n + delimiter + ' ';
        },
    };
}

/** How far a footnote entry's blocks after its first are indented: markdown-it-footnote reads them at `blkIndent + 4`. */
const ENTRY_INDENT = '    ';

/** How a hard break in a footnote entry is written when the entry read none: as Daniel's files write them. */
const ENTRY_BREAK = '  ';

/**
 * `text`, a paragraph as the save writes it, with each hard break — a line
 * ending in an odd run of backslashes, the last one the break — written as
 * `style` instead (`'  '`, two spaces; `'\\'` leaves it as it is).
 */
function withHardBreaks(text: string, style: string): string {
    const lines = text.split('\n');
    return lines.map((line, i) => {
        const run = (/\\*$/.exec(line) as RegExpExecArray)[0].length;
        return i < lines.length - 1 && run % 2 === 1 ? line.slice(0, -1) + style : line;
    }).join('\n');
}

/** How far an admonition's body is indented: `markdownItAdmonition.ts` reads it at `blkIndent + 4`. */
export const ADMONITION_INDENT = '    ';

/** Whether a container's or an admonition's whole body is one empty paragraph, as a new one is. */
function onlyEmptyParagraph(node: Node): boolean {
    return node.childCount === 1 && node.child(0).type.name === 'paragraph' && node.child(0).content.size === 0;
}

/**
 * An admonition's opening line: as it was written while its type and title are
 * what the line says (`header`), else `!!! type "Title"` — the quoted form, which
 * the plugin reads for every title, a first word that is a type included — or
 * `!!! type` for none.
 */
export function admonitionHeader(node: Node): string {
    const header = node.attrs.header as string | null;
    if (header !== null) {
        return header;
    }
    const title = node.attrs.title as string;
    return `${String(node.attrs.markup || '!!!')} ${node.attrs.type as string}${title === '' ? '' : ` "${title}"`}`;
}

/**
 * The fence a container is written with: `markup`, as written, unless a line of
 * its written `body` would close it early — markdown-it-container ends a
 * container at the first line of colons at least as long as its fence, less
 * than four columns in, whatever block the line belongs to: a nested
 * container's fence, a line of colons in a code block, a paragraph's. Then one
 * colon longer than the longest such line. `delim` is the prefix every body
 * line carries from the blocks around the container (`> ` in a quote).
 */
export function containerFence(markup: string, body: string, delim = ''): string {
    const bare = delim.replace(/\s+$/, '');
    let longest = 0;
    for (const line of body.replace(HOLD_RE, '').split('\n')) {
        const own = line.startsWith(delim) ? line.slice(delim.length) : line.startsWith(bare) ? line.slice(bare.length) : line;
        const m = /^ {0,3}(:+)[ \t]*$/.exec(own);
        if (m) {
            longest = Math.max(longest, m[1].length);
        }
    }
    return longest >= markup.length ? ':'.repeat(longest + 1) : markup;
}

/** The list forms a `{…}` under the last line is read back for: every item's first paragraph a lazy line away from it, no nested list the plugin could give it to. */
function listTakesLineLiteral(list: Node): boolean {
    let nested = false;
    list.descendants(n => {
        nested = nested || n.type.name === 'bullet_list' || n.type.name === 'ordered_list';
        return !nested;
    });
    const last = list.lastChild;
    // An empty last item is no paragraph the `{…}` line could continue: it would be one of its own.
    return !nested && last !== null && last.childCount === 1 && last.child(0).type.name === 'paragraph' && last.child(0).content.size > 0;
}

/**
 * Where a textblock's text is written, as the parser meets it: a paragraph
 * alone, a heading after its `#`, a cell in a one-column table's header row.
 * The text stands between the two strings.
 */
const LITERAL_CONTEXTS: Readonly<Record<'paragraph' | 'heading' | 'cell', readonly [string, string]>> = {
    paragraph: ['', ''],
    heading: ['# ', ''],
    cell: ['| ', ' |\n| - |'],
};

/** Each text's escapes (`literalEscapes`), by where it is written and the text; the oldest is dropped first. */
const escapeCache = new Map<string, number[]>();
/** How many texts `escapeCache` keeps. */
const ESCAPE_CACHE_SIZE = 512;

/**
 * `written`, a paragraph's, a heading's or a cell's text as the save writes it
 * (`where`), with every `{…}` the page shows as text that markdown-it-attrs
 * would take as attributes written as text, `\{x\}`. Asked of the plugin, not
 * of the line: the text is parsed as the save writes it, wrap included, and
 * every `{…}` the plugin cut off a text token (`attrsCutsIn`) is one the page
 * shows as text — but a span's own literal, the first cut right after its
 * `]`, and a mark's (`_x_{.a}`, `[x](u){.a}`), the first cut right after its
 * closing tag where the plugin gave that mark the literal its run holds
 * (`literalCutsIn`). That covers each place the plugin takes one: off the end of the last
 * text, which it reaches past an escape (`b {x}\$` takes `{x}`) or emphasis —
 * the block's — the line the wrap left it alone on, and right after emphasis,
 * a link, inline code, an image or a span (`see *a*{.c}`, anywhere in the
 * line). A literal of the block, an item's or a heading's is written after
 * this text and is not in it, so a `{…}` it would take once that literal is
 * removed is escaped too. One the plugin takes in a note's text, which it
 * reads in a parse of its own, is not: the edit filter refuses it
 * (`unitVerdict`).
 *
 * The `{…}` escaped is where the cut text token stands in the written text —
 * the inline rules make every text token a verbatim run of it — and the parse
 * is asked again: an escape is kept when the plugin then takes one `{…}` less
 * and every span's literal still, so a copy of the same text elsewhere in the
 * line (`a {x}[{x}](u)`) is never the one escaped, and no mark loses the
 * literal it was given — a text `{b}` the plugin joined to a link's `{.x}` is
 * escaped, not the literal. Until it takes none.
 * Remembered by the text and the marks' literals.
 */
function escapedLiterals(node: Node, written: string, where: keyof typeof LITERAL_CONTEXTS): Spelled {
    if (!node.textContent.includes('}') || !written.includes('{')) {
        return { text: written, at: [] };
    }
    const owned = markLiteralsOf(node);
    const key = `${where}\u0000${written}\u0000${JSON.stringify([...owned])}`;
    let at = escapeCache.get(key);
    if (at === undefined) {
        at = literalEscapes(written, LITERAL_CONTEXTS[where], owned);
        if (escapeCache.size >= ESCAPE_CACHE_SIZE) {
            escapeCache.delete(escapeCache.keys().next().value as string);
        }
    } else {
        escapeCache.delete(key);
    }
    escapeCache.set(key, at);
    return { text: backslashedAt(written, at), at };
}

/**
 * The `{…}`s markdown-it-attrs cut off text in a parse: those an escape may
 * take back (`tryable`) — every one but a span's own, the ones no mark's
 * literal could be first — how many of them the page shows as text
 * (`excess`), how many span literals it read, and how many marks it gave
 * their own literal (`owned`).
 */
interface LiteralCuts {
    tryable: AttrsCut[];
    excess: number;
    spans: number;
    owned: number;
}

/**
 * Each run, by the opening token its mark is read back as (`em_open`,
 * `link_open`, …), of a mark that may carry a literal in a textblock's own
 * inline content — an attribute span's aside, whose first cut is always its
 * own, and a note's, whose text the plugin reads apart — in order: its
 * literal, `null` for none (`markInstancesIn`, without the notes).
 */
function markLiteralsOf(node: Node): Map<string, (string | null)[]> {
    const out = new Map<string, (string | null)[]>();
    const open = new Map<string, Mark>();
    node.forEach(child => {
        const own = NODE_LITERAL_TOKENS[child.type.name];
        if (own !== undefined) {
            out.set(own, [...(out.get(own) ?? []), markLiteralOf(child)]);
        }
        for (const [name, token] of Object.entries(MARK_LITERAL_TOKENS)) {
            const mark = child.marks.find(m => m.type.name === name);
            const before = open.get(name);
            if (mark !== undefined && name !== 'attr_span' && (before === undefined || !mark.eq(before))) {
                out.set(token, [...(out.get(token) ?? []), markLiteralOf(mark)]);
            }
            if (mark === undefined) {
                open.delete(name);
            } else {
                open.set(name, mark);
            }
        }
    });
    return out;
}

/**
 * How many marks of a parse were given their own literal: the tokens of each
 * kind in `expected` outside notes, held run by run to the runs the
 * textblock holds where the counts agree (`markLiteralsOf`), else matched by
 * their attributes in any order.
 */
function ownedLiterals(tokens: readonly Token[], expected: ReadonlyMap<string, readonly (string | null)[]>): number {
    const given = new Map<string, string[]>();
    for (const token of tokens) {
        let noteDepth = 0;
        for (const child of token.type === 'inline' ? token.children ?? [] : []) {
            // A note's own opener counts at the depth before it opens: its literal is the textblock's
            // (`markLiteralsOf`); a closer's depth is taken off before its test, as nothing is given to it.
            noteDepth -= NOTE_CLOSE_TOKENS.has(child.type) ? 1 : 0;
            if (noteDepth === 0 && expected.has(child.type)) {
                given.set(child.type, [...(given.get(child.type) ?? []), attrsKey(attrsGivenTo(child).map(([n, v]) => [n, v] as AttrPair))]);
            }
            noteDepth += NOTE_OPEN_TOKENS.has(child.type) ? 1 : 0;
        }
    }
    let owned = 0;
    for (const [type, literals] of expected) {
        const read = given.get(type) ?? [];
        const wanted = literals.map(literal => (literal === null ? null : attrsKey(literalPairs(literal))));
        if (read.length === wanted.length) {
            owned += wanted.filter((key, k) => key !== null && key === read[k]).length;
            continue;
        }
        const left = [...read];
        for (const key of wanted) {
            const at = key === null ? -1 : left.indexOf(key);
            if (at >= 0) {
                left.splice(at, 1);
                owned++;
            }
        }
    }
    return owned;
}

/**
 * The environment the page reads back what it writes in: footnote definitions
 * kept where they are written, as the host's parse keeps them, and the labels
 * the document defines (`currentFootnoteLabels`), so a part read on its own
 * reads `[^x]` as the reference it is in the document (`inPlaceEnv`).
 */
function readBackEnv(): Environment {
    return inPlaceEnv(undefined, currentFootnoteLabels);
}

/** The labels the document being judged or written defines (`withFootnoteLabels`); none outside such a call. */
let currentFootnoteLabels: readonly string[] = [];
/** `currentFootnoteLabels` as part of a cache key: a text reads otherwise under other labels. */
let footnoteLabelsKey = '';
/** Whether a document's labels are known (`withFootnoteLabels`): outside, every `[^x]` written as text is escaped, as before Q2. */
let footnoteLabelsKnown = false;

/** Under which labels the written texts the node-keyed caches hold were written (`writtenUnder`). */
let writtenLabels = '';

/** The node-keyed caches of what was written under one set of labels (`writtenUnder`). */
interface WrittenCaches {
    written: typeof writtenCache;
    cell: typeof cellCache;
    units: typeof unitsCache;
    item: typeof itemCache;
    wrapped: typeof wrappedCache;
    verdict: typeof verdictCache;
    start: typeof startCache;
    keptOut: typeof keptOut;
}

/**
 * The caches of the labels written under before the current ones, the last
 * few: every top-level `withFootnoteLabels` call leaves its labels for none
 * on its way out and the next comes back to them, so its caches come back
 * with them instead of being built again (review 1 L2). Forgotten with the
 * rest when the engine or the write options change (`forgetReadBack`).
 */
const keptCaches = new Map<string, WrittenCaches>();

/** How many label sets `keptCaches` keeps besides the current one. */
const KEPT_LABEL_SETS = 3;

/**
 * The written texts kept by node (a textblock's, a cell's, a part's) are
 * kept per set of labels they are written under: a `[^x]` written as text is
 * escaped or not by them (`undefinedLiterals`). Labels change rarely — a
 * footnote added, deleted, renamed — so the caches mostly stay; going from a
 * document's labels to none and back finds them again (`keptCaches`).
 */
function writtenUnder(labels: string): void {
    if (labels === writtenLabels) {
        return;
    }
    keptCaches.set(writtenLabels, { written: writtenCache, cell: cellCache, units: unitsCache, item: itemCache, wrapped: wrappedCache, verdict: verdictCache, start: startCache, keptOut });
    writtenLabels = labels;
    const kept = keptCaches.get(labels);
    keptCaches.delete(labels);
    writtenCache = kept?.written ?? new WeakMap();
    cellCache = kept?.cell ?? new WeakMap();
    unitsCache = kept?.units ?? new WeakMap();
    itemCache = kept?.item ?? new WeakMap();
    wrappedCache = kept?.wrapped ?? new WeakMap();
    verdictCache = kept?.verdict ?? new WeakMap();
    startCache = kept?.start ?? new WeakMap();
    keptOut = kept?.keptOut ?? new WeakMap();
    for (const key of keptCaches.keys()) {
        if (keptCaches.size <= KEPT_LABEL_SETS) {
            break;
        }
        keptCaches.delete(key);
    }
}

/** Each document's footnote labels (`footnoteLabelsOf`), sorted. */
const labelsCache = new WeakMap<Node, readonly string[]>();

/**
 * Every label `doc` defines, sorted: each footnote entry's and each a source
 * block defines (`raw_block.footnotes`). What a reference in it reads by.
 */
export function footnoteLabelsOf(doc: Node): readonly string[] {
    let labels = labelsCache.get(doc);
    if (labels === undefined) {
        const found = new Set<string>();
        doc.forEach(node => {
            if (node.type.name === 'footnote_entry') {
                found.add(node.attrs.label as string);
            }
            for (const label of (node.attrs.footnotes as { defines: string[] } | null | undefined)?.defines ?? []) {
                found.add(label);
            }
        });
        labels = [...found].sort();
        labelsCache.set(doc, labels);
    }
    return labels;
}

/**
 * `fn`, with the parts it reads back read with the footnote labels `doc`
 * defines (`readBackEnv`): what writes or judges a document's text — the save,
 * the edit filter, a literal's read-back — runs in one. The labels before are
 * put back after, so a nested call leaves its caller's.
 */
export function withFootnoteLabels<T>(doc: Node, fn: () => T): T {
    const before = { labels: currentFootnoteLabels, key: footnoteLabelsKey, known: footnoteLabelsKnown };
    currentFootnoteLabels = footnoteLabelsOf(doc);
    footnoteLabelsKey = currentFootnoteLabels.join('\u0000');
    footnoteLabelsKnown = true;
    writtenUnder(`\u0001${footnoteLabelsKey}`);
    try {
        return fn();
    } finally {
        currentFootnoteLabels = before.labels;
        footnoteLabelsKey = before.key;
        footnoteLabelsKnown = before.known;
        writtenUnder(before.known ? `\u0001${before.key}` : '');
    }
}

/**
 * What the page's engine with markdown-it-attrs cuts off text in `text`
 * (`LiteralCuts`), `expected` the literals of the textblock's marks
 * (`markLiteralsOf`): a cut that is the first after a mark's closing tag is
 * that mark's literal when the mark was given the one its run holds
 * (`ownedLiterals`), and text otherwise — which of them is told by escaping
 * one and reading again, as for every other cut.
 */
function literalCutsIn(text: string, expected: ReadonlyMap<string, readonly (string | null)[]> = new Map()): LiteralCuts {
    const found: LiteralCuts = { tryable: [], excess: 0, spans: 0, owned: 0 };
    const tokens = attrsEngineFor(currentInlineDefinition()).parse(text, readBackEnv());
    const candidates: AttrsCut[] = [];
    for (const token of tokens) {
        if (token.type !== 'inline') {
            continue;
        }
        for (const cut of attrsCutsIn(token)) {
            if (!cut.end && cut.first && cut.after === 'span_close') {
                found.spans++;
                continue;
            }
            if (!cut.end && cut.first && cut.after !== null && expected.has(cut.after.replace(/_close$/, '_open'))) {
                candidates.push(cut);
            } else {
                found.tryable.push(cut);
                found.excess++;
            }
        }
    }
    found.tryable.push(...candidates);
    found.owned = expected.size === 0 ? 0 : ownedLiterals(tokens, expected);
    found.excess += Math.max(0, candidates.length - found.owned);
    return found;
}

/**
 * Where `escapedLiterals` puts a backslash in `written`, in order: before the
 * `{` and the `}` of each `{…}` it escapes. `context` is what stands before
 * and after the text as the parser meets it (`LITERAL_CONTEXTS`); `owned` the
 * marks' literals, which are never escaped (`markLiteralsOf`).
 */
function literalEscapes(written: string, [before, after]: readonly [string, string], owned: ReadonlyMap<string, readonly (string | null)[]>): number[] {
    const at: number[] = [];
    let text = written;
    // Each UTF-16 unit's place in `written` (the strings are sliced by unit, so not `Array.from(written)`, which walks code points and comes up short by one per astral character); -1 for a backslash put in.
    let origin = Array.from({ length: written.length }, (_, i) => i);
    let cuts = literalCutsIn(before + text + after, owned);
    while (cuts.excess > 0) {
        let next: { text: string; origin: number[]; places: number[]; cuts: LiteralCuts } | null = null;
        for (const cut of cuts.tryable) {
            const literal = cut.text.slice(cut.from, cut.to);
            for (const place of placesOf(before + text + after, cut)) {
                const start = place - before.length;
                const end = start + literal.length - 1;
                if (start < 0 || end >= text.length || origin[start] < 0 || origin[end] < 0) {
                    continue;
                }
                const escaped = `${text.slice(0, start)}\\${text.slice(start, end)}\\${text.slice(end)}`;
                const again = literalCutsIn(before + escaped + after, owned);
                if (again.excess < cuts.excess && again.spans === cuts.spans && again.owned >= cuts.owned) {
                    next = { text: escaped, origin: [...origin.slice(0, start), -1, ...origin.slice(start, end), -1, ...origin.slice(end)], places: [origin[start], origin[end]], cuts: again };
                    break;
                }
            }
            if (next !== null) {
                break;
            }
        }
        if (next === null) {
            // None the escape would take back: the edit filter refuses what is left (`unitVerdict`).
            break;
        }
        text = next.text;
        origin = next.origin;
        at.push(...next.places);
        cuts = next.cuts;
    }
    // Every place is a unit of `written` (`origin` maps only kept units); were one not, no escapes: the edit filter refuses what is left (`unitVerdict`), as when none would take a cut back.
    if (at.some(place => !Number.isInteger(place) || place < 0 || place >= written.length)) {
        return [];
    }
    return at.sort((a, b) => a - b);
}

/**
 * Where the `{…}` of `cut` may stand in `text`, first where its whole text
 * token stands, then wherever the `{…}` alone does; in order.
 */
function placesOf(text: string, cut: AttrsCut): number[] {
    const literal = cut.text.slice(cut.from, cut.to);
    const places: number[] = [];
    for (let at = text.indexOf(cut.text); at >= 0; at = text.indexOf(cut.text, at + 1)) {
        places.push(at + cut.from);
    }
    for (let at = text.indexOf(literal); at >= 0; at = text.indexOf(literal, at + 1)) {
        if (!places.includes(at)) {
            places.push(at);
        }
    }
    return places;
}
/** Whether a node is a paragraph holding nothing: what `Enter` leaves, or text deleted to be typed again. */
function isEmptyParagraph(node: Node): boolean {
    return node.type.name === 'paragraph' && node.content.size === 0;
}

/**
 * The block a quote's `> {…}` line would follow: its last block that is not an
 * empty paragraph — an empty one writes a bare `>` line, which reads back as
 * nothing, so the literal is written before it — or `null` when there is none.
 */
export function quoteLiteralHost(quote: Node): Node | null {
    for (let i = quote.childCount - 1; i >= 0; i--) {
        if (!isEmptyParagraph(quote.child(i))) {
            return quote.child(i);
        }
    }
    return null;
}

/**
 * Whether a quote can carry a literal: markdown-it-attrs gives a `> {…}` line
 * to the quote only through the soft break of the paragraph it ends — after a
 * list, code or a nested quote the same line is that block's. The serializer
 * writes it only when that paragraph has text, and the page gives a literal
 * only to such a quote.
 */
export function quoteTakesLiteral(quote: Node): boolean {
    return quoteLiteralHost(quote)?.type.name === 'paragraph';
}

/**
 * Whether a quote has lost the place for its literal for good: it ends in a
 * block other than a paragraph. A quote holding only empty paragraphs keeps its
 * literal — its text was deleted to be typed again — though it is written only
 * once there is text again. The fidelity plugin drops a quote's literal on this.
 */
export function quoteLostLiteral(quote: Node): boolean {
    const host = quoteLiteralHost(quote);
    return host !== null && host.type.name !== 'paragraph';
}

/**
 * Whether a list item can carry a literal: it is written at the end of the
 * item's first paragraph (`- text {.a}`), so the item must start with one —
 * an empty one (`- {.a}`) or one ending in a hard break too, which the plugin
 * reads as the item's all the same. Read by the serializer, the fidelity
 * plugin and the page alike.
 */
export function itemTakesLiteral(item: Node): boolean {
    return item.firstChild?.type.name === 'paragraph';
}

/**
 * A changed top-level block's text with its attribute literal where it stood
 * (`attrsPlacement`, see `AttrsPlacement` in `blocks.ts`): after a space at the
 * end of its last line, on a line of its own under it, or — for a list — under a
 * blank line. A list whose last item the literal would no longer reach through
 * a lazy line (a second block in it, a nested list the plugin would hand the
 * literal to) takes the blank-line form, which the plugin always gives the
 * list. A quote's is `> {…}` under its last paragraph with text, inside it; a
 * table's is under it or under a blank line, as it stood. Whether the next
 * block's first line may follow a `{…}` line of its own straight is the
 * parser's to say, on the pair as written (`seamHolds` in `serializeLayout`).
 * A heading and a fence write theirs themselves; an empty paragraph is the
 * literal alone, which the plugin reads as the same empty paragraph.
 */
function withBlockSuffix(node: Node, text: string): string {
    const suffix = node.attrs.attrsSuffix as string | null | undefined;
    const name = node.type.name;
    if (!suffix || name === 'heading' || name === 'code_block') {
        return text;
    }
    if (text === '') {
        return suffix;
    }
    const placement = (node.attrs.attrsPlacement as string | null) ?? 'end';
    if (name === 'bullet_list' || name === 'ordered_list') {
        return text + (placement === 'line' && listTakesLineLiteral(node) ? '\n' : '\n\n') + suffix;
    }
    if (name === 'blockquote') {
        // Before the bare `>` lines trailing empty paragraphs write, which read back as nothing.
        return quoteTakesLiteral(node) ? `${text.replace(/(\n>[ \t]*)+$/, '')}\n> ${suffix}` : text;
    }
    if (name === 'table') {
        return `${text}${placement === 'line' ? '\n' : '\n\n'}${suffix}`;
    }
    return placement === 'end' ? `${text.replace(/[ \t]+$/, '')} ${suffix}` : `${text}\n${suffix}`;
}

/**
 * Every run of a mark that can carry a literal in `node`'s inline content
 * (`MARK_LITERAL_TOKENS`: an attribute span, emphasis, a link, inline code …)
 * and every image (`NODE_LITERAL_TOKENS`), notes' included, in document order
 * — with its literal, `null` for none, and the token it is read back as. One
 * per run of one mark and one per image, so the instances of one kind stand
 * in the order the parser opens their tokens in.
 */
function markInstancesIn(node: Node): { token: string; literal: string | null; carrier: Mark | Node }[] {
    const out: { token: string; literal: string | null; carrier: Mark | Node }[] = [];
    const walk = (parent: Node) => {
        const open = new Map<string, { mark: Mark; instance: (typeof out)[number] }>();
        parent.forEach(child => {
            const own = NODE_LITERAL_TOKENS[child.type.name];
            if (own !== undefined) {
                out.push({ token: own, literal: markLiteralOf(child), carrier: child });
            }
            for (const [name, token] of Object.entries(MARK_LITERAL_TOKENS)) {
                const mark = child.marks.find(m => m.type.name === name);
                const before = open.get(name);
                if (mark !== undefined && (before === undefined || !mark.eq(before.mark))) {
                    const instance = { token, literal: markLiteralOf(mark), carrier: mark };
                    out.push(instance);
                    open.set(name, { mark, instance });
                }
                if (mark === undefined) {
                    open.delete(name);
                }
            }
            if (!child.isLeaf) {
                walk(child);
            }
        });
    };
    walk(node);
    return out;
}

/** The attributes a literal gives, joined as the plugin joins them (`joinAttrs`); none for no literal. */
function literalPairs(literal: string | null | undefined): AttrPair[] {
    return joinAttrs((literal ? parseAttrsLiteral(literal) : null) ?? []);
}

/** An attribute list as a key that ignores its order. */
function attrsKey(list: readonly AttrPair[]): string {
    return JSON.stringify([...list].map(([n, v]) => [n, v]).sort());
}

// ---------------------------------------------------------------------------
// Reading back what the save writes
// ---------------------------------------------------------------------------

/**
 * The options the save writes with on this page (`setWriteOptions`): the
 * read-back writes each block as the save does, wrap included.
 */
let writeOptions: SerializeOptions = { defaultWrap: 90 };
/** `blockSerializer(writeOptions)`, made when first asked. */
let writer: MarkdownSerializer | null = null;

/**
 * Write with `options` from now on, as the page's save does (the host's
 * `defaultWrap`, posted with each document): what the edit filter reads back
 * is the text the save will write.
 */
export function setWriteOptions(options: SerializeOptions): void {
    if (options.defaultWrap === writeOptions.defaultWrap) {
        return;
    }
    writeOptions = { ...options };
    writer = null;
    forgetReadBack(false);
}

function currentWriter(): MarkdownSerializer {
    writer ??= blockSerializer(writeOptions);
    return writer;
}

/**
 * A state of the save's own writer (`EditorMarkdownSerializer.serialize`):
 * `OrderedInlineState`, whose separators — a `joined` block written straight
 * under the one before it, the marker line of an empty item, the blank line
 * before a list that could not interrupt a paragraph (#232) — and escapes the
 * library's state does not write. A part written on it (`itemMarkdown`,
 * `wrappedMarkdown`) is the very text the save writes for it, so the check
 * reads what is saved (#242).
 */
function writerState(): MarkdownSerializerState {
    const serializer = currentWriter();
    return new OrderedInlineState(serializer.nodes, serializer.marks, serializer.options);
}

/**
 * A part of a top-level block's save that the parser reads on its own as it
 * reads it in the whole (`unitsOf`): its text as the save writes it, the
 * literals the save writes in it, its textblocks, and where it stands.
 */
interface WrittenUnit {
    text: string;
    /**
     * What its reading depends on, by which it is remembered: its text, or for
     * a table's row the cells' texts — the padding the tidy form gives each
     * cell to its column's width, which the table rule trims off every cell,
     * changes all rows when one cell widens its column.
     */
    key: string;
    /** The node the unit is written from, by which its verdict is remembered with its text (`unitVerdict`). */
    anchor: Node;
    /** The literals written in it, in the order the parser meets the tokens markdown-it-attrs gives them to. */
    literals: { literal: string; token: string; node: Node }[];
    /** Its textblocks whose inline content the parser reads, in order, at their position from the top-level block's (`0` for the block itself). */
    textblocks: { node: Node; pos: number }[];
    /** How many of them, the first ones, are the cells of the table's header row, which every row is written under; absent for any other part. */
    headerCells?: number;
    /**
     * The blocks its text stands for, nested as the parser must read them
     * back (`shapeDiffers`): a list holding the item alone, a wrapper holding
     * the block alone, the block itself; absent for a table's row, which is
     * read by its cells.
     */
    model?: Node;
    /** Where it stands from the top-level block's position: `[from, to)`. */
    from: number;
    to: number;
}

/** The token markdown-it-attrs gives a node's literal to. */
const LITERAL_TOKENS: Readonly<Record<string, string>> = {
    paragraph: 'paragraph_open',
    heading: 'heading_open',
    bullet_list: 'bullet_list_open',
    ordered_list: 'ordered_list_open',
    list_item: 'list_item_open',
    blockquote: 'blockquote_open',
    table: 'table_open',
    code_block: 'fence',
    horizontal_rule: 'hr',
};

/**
 * The literals the save writes for `node` and what it holds, in document
 * order, as `blockSerializer` writes them: a top-level block's (`top`)
 * `attrsSuffix` (`withBlockSuffix`; a quote's only while it takes one,
 * `quoteTakesLiteral`; an indented code block's never), a heading's at any
 * depth, a list item's while it takes one (`itemTakesLiteral`).
 */
function writtenLiterals(node: Node, top: boolean, out: WrittenUnit['literals'] = []): WrittenUnit['literals'] {
    const name = node.type.name;
    const suffix = node.attrs.attrsSuffix as string | null | undefined;
    if (suffix && (top || name === 'heading') && !(name === 'blockquote' && !quoteTakesLiteral(node)) && !isIndentedCode(node)) {
        out.push({ literal: suffix, token: LITERAL_TOKENS[name] ?? `${name}_open`, node });
    }
    const literal = name === 'list_item' ? node.attrs.literal as string | null : null;
    if (literal && itemTakesLiteral(node)) {
        out.push({ literal, token: 'list_item_open', node });
    }
    if (!node.isTextblock) {
        node.forEach(child => {
            writtenLiterals(child, false, out);
        });
    }
    return out;
}

/** The textblocks in `node` (itself included) whose inline content the parser reads, at their position from `base`, as `node` stands at `base`. */
function inlineTextblocks(node: Node, base: number): WrittenUnit['textblocks'] {
    if (node.isTextblock) {
        return INLINE_TEXTBLOCKS.has(node.type.name) ? [{ node, pos: base }] : [];
    }
    const out: WrittenUnit['textblocks'] = [];
    node.descendants((child, rel) => {
        if (child.isTextblock && INLINE_TEXTBLOCKS.has(child.type.name)) {
            out.push({ node: child, pos: base + 1 + rel });
        }
        return !child.isTextblock;
    });
    return out;
}

/** The parts of each top-level block, by the node (`unitsOf`); made anew with the engine and the options. */
let unitsCache = new WeakMap<Node, WrittenUnit[]>();
/** An item's text as its list writes it (`itemMarkdown`), by the item and how its list writes it. */
let itemCache = new WeakMap<Node, { key: string; text: string }>();

/**
 * A list item as `renderList` writes it in its list — its marker, its
 * continuation lines' indent, the list's tightness — without the separator
 * before it: the very calls the list writer makes for it, on a state of its
 * own.
 */
function itemMarkdown(list: Node, item: Node, index: number, indent: string, marker: string): string {
    const tight = list.attrs.tight as boolean | undefined;
    const key = `${indent}\u0000${marker}\u0000${String(tight)}`;
    const known = itemCache.get(item);
    if (known !== undefined && known.key === key) {
        return known.text;
    }
    const state = writerState();
    const st = internals(state);
    st.inTightList = tight;
    state.wrapBlock(indent, marker, list, () => state.render(item, list, index));
    itemCache.set(item, { key, text: st.out });
    return st.out;
}

/**
 * The parts of the top-level `block` the save writes, each as the parser
 * reads it on its own exactly as it reads it in the block: a list's items,
 * each as `renderList` writes it (`itemMarkdown`) — markdown-it reads an item
 * by its own lines, which the writer indents — and the list's literal with
 * the last (`withBlockSuffix`); a table's rows, each under the table's header
 * and delimiter rows as `tableLines` writes them, the table's literal with
 * the last; a quote's, a container's and an admonition's blocks, each inside
 * the wrapper as it writes them (`wrapperUnits`); any other block whole
 * (`serializeNode`), and none of a block that is written as it was read
 * (`SOURCE_NODES`). A keystroke in a long list, table or wrapper so writes and
 * parses one part again, not all. Remembered by the node.
 */
function unitsOf(block: Node): WrittenUnit[] {
    const known = unitsCache.get(block);
    if (known !== undefined) {
        return known;
    }
    const name = block.type.name;
    // The block's own literal, given to the block itself (not the stand-in it is read from), so a refusal names it as the block's.
    const ownLiteral = () => writtenLiterals(block.type.create({ ...block.attrs }), true).map(literal => ({ ...literal, node: block }));
    let units: WrittenUnit[] = [];
    const wrapped = WRAPPERS.has(name) ? wrapperUnits(block) : null;
    if (SOURCE_NODES.has(name)) {
        // Written as it was read, always.
    } else if (wrapped !== null) {
        units = wrapped;
    } else if (name === 'bullet_list' || name === 'ordered_list') {
        const { indent, marker } = listMarkers(block);
        const listLiteral = ownLiteral();
        block.forEach((item, offset, i) => {
            const last = i === block.childCount - 1;
            const text = itemMarkdown(block, item, i, indent, marker(i));
            const written = last ? withBlockSuffix(block, text) : text;
            units.push({
                text: written,
                key: written,
                anchor: item,
                literals: [...(last ? listLiteral : []), ...writtenLiterals(item, false)],
                textblocks: inlineTextblocks(item, 1 + offset),
                model: block.copy(Fragment.from(item)),
                from: 1 + offset,
                to: 1 + offset + item.nodeSize,
            });
        });
    } else if (name === 'table') {
        const lines = tableLines(block);
        const head = block.firstChild;
        const headCells = head === null ? [] : inlineTextblocks(head, 1);
        const cells = (row: Node | null) => {
            const out: string[] = [];
            row?.forEach(cell => {
                out.push(tableCellMarkdown(cell));
            });
            return JSON.stringify(out);
        };
        const headKey = cells(head);
        block.forEach((row, offset, i) => {
            const last = i === block.childCount - 1;
            const text = i === 0 ? `${lines[0]}\n${lines[1]}` : `${lines[0]}\n${lines[1]}\n${lines[i + 1]}`;
            const suffix = last ? withBlockSuffix(block, '\u0000') : '';
            units.push({
                text: last ? withBlockSuffix(block, text) : text,
                key: `${headKey}\n${i === 0 ? '' : cells(row)}\n${suffix}`,
                anchor: row,
                literals: last ? ownLiteral() : [],
                textblocks: i === 0 ? headCells : [...headCells, ...inlineTextblocks(row, 1 + offset)],
                headerCells: headCells.length,
                from: 1 + offset,
                to: 1 + offset + row.nodeSize,
            });
        });
    } else {
        const text = serializeNode(block, writeOptions);
        units.push({
            text,
            key: text,
            anchor: block,
            literals: writtenLiterals(block, true),
            textblocks: inlineTextblocks(block, 0),
            model: block,
            from: 0,
            to: block.nodeSize,
        });
    }
    unitsCache.set(block, units);
    return units;
}

/** The blocks that write their blocks inside them by a prefix or a fence (`wrapperUnits`). */
const WRAPPERS: ReadonlySet<string> = new Set(['blockquote', 'container', 'admonition']);

/** A wrapper's block as its wrapper writes it (`wrappedMarkdown`), by the block and the wrapper's prefix. */
let wrappedCache = new WeakMap<Node, { key: string; text: string }>();

/**
 * A block of a quote or an admonition as its wrapper writes it, with the
 * wrapper's `prefix` on each line (`wrapBlock`, as `blockSerializer` writes
 * them), or of a container at its own indentation: the very calls the
 * wrapper's writer makes for it, on a state of its own, without the separator
 * before it.
 */
function wrappedMarkdown(wrapper: Node, child: Node, index: number, prefix: string | null): string {
    const key = prefix ?? '\u0000';
    const known = wrappedCache.get(child);
    if (known !== undefined && known.key === key) {
        return known.text;
    }
    const state = writerState();
    if (prefix === null) {
        state.render(child, wrapper, index);
    } else {
        state.wrapBlock(prefix, null, wrapper, () => state.render(child, wrapper, index));
    }
    const text = internals(state).out;
    wrappedCache.set(child, { key, text });
    return text;
}

/**
 * A quote's, a container's or an admonition's parts, as lists are read by
 * item: each block in it, written as the wrapper writes it
 * (`wrappedMarkdown`), inside the wrapper — after the `> ` it writes on each
 * line, between a container's fences (lengthened as its writer lengthens them
 * past a line of colons, `containerFence`), under an admonition's opening
 * line. markdown-it reads each of them inside the wrapper as it reads it among
 * the others: the wrapper writes a blank line between two. A quote's literal
 * is written as its `> {…}` line after the paragraph that takes it
 * (`quoteLiteralHost`, `withBlockSuffix`) and read with it. `null` — the
 * wrapper read whole — for a container's or an admonition's literal, which
 * the editor never writes but keeps.
 */
function wrapperUnits(block: Node): WrittenUnit[] | null {
    const name = block.type.name;
    const suffix = (block.attrs.attrsSuffix as string | null | undefined) ?? null;
    if (suffix !== null && name !== 'blockquote') {
        return null;
    }
    const host = suffix !== null && quoteTakesLiteral(block) ? quoteLiteralHost(block) : null;
    const units: WrittenUnit[] = [];
    block.forEach((child, offset, i) => {
        let text: string;
        if (name === 'blockquote') {
            text = wrappedMarkdown(block, child, i, '> ') + (child === host ? `\n> ${suffix}` : '');
        } else if (name === 'admonition') {
            text = `${admonitionHeader(block)}\n${wrappedMarkdown(block, child, i, ADMONITION_INDENT)}`;
        } else {
            const markup = String(block.attrs.markup || ':::');
            const container = block.attrs.name as string;
            const body = wrappedMarkdown(block, child, i, null);
            const fence = containerFence(markup, body);
            text = `${fence}${container === '' ? '' : ` ${container}`}${block.attrs.info as string}\n${body}\n${fence}`;
        }
        units.push({
            text,
            key: text,
            anchor: child,
            literals: [...(child === host ? [{ literal: suffix as string, token: 'blockquote_open', node: block }] : []), ...writtenLiterals(child, false)],
            textblocks: inlineTextblocks(child, 1 + offset),
            model: block.copy(Fragment.from(child)),
            from: 1 + offset,
            to: 1 + offset + child.nodeSize,
        });
    });
    return units;
}
/** What the page's engine reads in a part's text (`readUnit`). */
interface UnitRead {
    /** Each token of the stream markdown-it-attrs gave attributes, in order, with what it gave. */
    blocks: { type: string; given: AttrPair[] }[];
    /**
     * Each token of a mark that can carry a literal read (`LITERAL_OPEN_TOKENS`:
     * an attribute span's, emphasis', a link's …), in order, with what
     * markdown-it-attrs gave it — nothing, mostly — and the inline token it
     * stands in (`inlines`).
     */
    marks: { type: string; given: AttrPair[]; inline: number }[];
    /** Each sidebar read, in order, its kind, its text between the markers (`sidebarBody`) and the inline token it stands in. */
    sidebars: { kind: string; body: string; inline: number }[];
    /** How many inline tokens it holds, an admonition's title's aside: one per paragraph with text, heading and cell. */
    inlines: number;
    /** Whether markdown-it-attrs gave attributes to an inline token whose mark carries no literal: inline code, an image, superscript … */
    madeInline: boolean;
    /** Whether VS Code's math (its stand-in) read a formula: the page holds none in a block it edits. */
    math: boolean;
    /** Each emoji read, in order: its name, its spelling and its place in its inline token's text (`markdownItEmoji.ts`), and that inline token (`inlines`). */
    emoji: { name: string; source: string | null; at: number | null; inline: number; inSuperscript: boolean }[];
    /** Each inline token's text, the text its rules read, by its index (`inlines`). */
    texts: string[];
}

/** What each part's text reads as, by the text; the oldest is dropped first. */
const unitReadCache = new Map<string, UnitRead>();
/** How many texts `unitReadCache` keeps: more than a long list's items, so typing in one never parses the others again. */
const UNIT_READ_CACHE_SIZE = 4096;

/**
 * A sidebar's text between its markers as the read-back compares it: every run
 * of white space one space — the wrap breaks a line at a space — and no
 * backslash escape, which the wrap adds to a word it puts at a line start.
 */
function sidebarBody(text: string): string {
    return text.replace(/\\(?=[^\s\w])/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * `text`, a part as the save writes it, parsed whole by the page's engine with
 * markdown-it-attrs where the host runs it (`attrsEngineFor`), as the preview
 * reads it: what the plugin gave each token (`attrsGivenTo`) — nothing where
 * it does not run — every span and every sidebar. Remembered by the text.
 */
function readUnit(text: string, key = text): UnitRead {
    let read = unitReadCache.get(key);
    if (read !== undefined) {
        unitReadCache.delete(key);
        unitReadCache.set(key, read);
        return read;
    }
    const tokens = unitTokens(text);
    read = { blocks: [], marks: [], sidebars: [], inlines: 0, madeInline: false, math: false, emoji: [], texts: [] };
    const found = read;
    // Superscript's text is read apart (markdown-it-sup-alt): an emoji there may have no known place.
    let superscript = 0;
    const walk = (children: readonly Token[]) => {
        for (const child of children) {
            superscript += child.type === 'sup_open' ? 1 : child.type === 'sup_close' ? -1 : 0;
            const given = attrsGivenTo(child).map(([n, v]) => [n, v] as AttrPair);
            if (LITERAL_OPEN_TOKENS.has(child.type)) {
                found.marks.push({ type: child.type, given, inline: found.inlines });
            } else if (given.length > 0) {
                found.madeInline = true;
            }
            found.math ||= child.type.startsWith('math_');
            if (child.type === 'emoji') {
                const meta = child.meta as { source?: unknown; at?: unknown } | null;
                found.emoji.push({
                    name: child.markup,
                    source: typeof meta?.source === 'string' ? meta.source : null,
                    at: typeof meta?.at === 'number' ? meta.at : null,
                    inline: found.inlines,
                    inSuperscript: superscript > 0,
                });
            }
            walk(child.children ?? []);
        }
    };
    tokens.forEach((token, i) => {
        found.math ||= token.type.startsWith('math_');
        if (token.type !== 'inline') {
            const given = attrsGivenTo(token).map(([n, v]) => [n, v] as AttrPair);
            if (given.length > 0) {
                found.blocks.push({ type: token.type, given });
            }
            return;
        }
        // An admonition's title is its node's string, not a textblock: nothing in it is read back.
        if (tokens[i - 1]?.type === 'admonition_title_open') {
            return;
        }
        found.texts.push(token.content);
        walk(token.children ?? []);
        for (const sidebar of sidebarsIn([token])) {
            found.sidebars.push({ kind: sidebar.kind, body: sidebarBody(token.content.slice(sidebar.open + 1, sidebar.close)), inline: found.inlines });
        }
        found.inlines++;
    });
    if (unitReadCache.size >= UNIT_READ_CACHE_SIZE) {
        unitReadCache.delete(unitReadCache.keys().next().value as string);
    }
    unitReadCache.set(key, read);
    return read;
}

/**
 * What a run of tokens reads as, for comparing the leader's reading in a pair
 * with its reading alone: every token's kind, text and attributes, its inline
 * children's too — not its `map`, which takes in the blank lines after it.
 */
function readingOf(tokens: readonly Token[]): string {
    const one = (token: Token): unknown[] => [token.type, token.tag, token.nesting, token.content, token.markup, token.info, token.attrs, (token.children ?? []).map(one)];
    return JSON.stringify(tokens.map(one));
}

/**
 * Whether a seam holds (`seamHolds`), by a digest of the leader, the separator
 * and the follower (`textKey`) — not the texts, which for a long list beside a
 * paragraph being typed in would keep a copy of the list per keystroke; the
 * oldest is dropped first.
 */
const seamCache = new Map<string, boolean>();
/** How many seams `seamCache` keeps: a document's seams several times over. */
const SEAM_CACHE_SIZE = 1024;

/** A 53-bit digest of `text` (cyrb53) and its length, for a cache key that does not hold the text. */
function textKey(text: string): string {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${text.length}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
}

/**
 * Whether the page's engine with markdown-it-attrs (`attrsEngineFor`, the one
 * `readUnit` reads with) reads `leader + separator + follower` as two blocks
 * meeting where they were written: no top-level token's `map` crosses the
 * follower's first line, and either a top-level token opens on that line or
 * — a follower that yields no token, a reference definition — the leader's
 * tokens are what the leader alone reads as. Without the second half a
 * follower the leader swallowed would hold: a `{.a}` paragraph under a table
 * yields no token because markdown-it-attrs gave its class to the table. A
 * top-level block starts with the parser's block state fresh, so the pair
 * reads as it reads in the document. Remembered by a digest of the three texts.
 */
export function seamHolds(leader: string, separator: string, follower: string): boolean {
    const key = `${textKey(leader)}|${JSON.stringify(separator)}|${textKey(follower)}|${textKey(footnoteLabelsKey)}`;
    const known = seamCache.get(key);
    if (known !== undefined) {
        seamCache.delete(key);
        seamCache.set(key, known);
        return known;
    }
    // markdown-it reads `\r\n` as one line break, so counting `\n` counts its lines.
    const line = ((leader + separator).match(/\n/g) ?? []).length;
    const md = attrsEngineFor(currentInlineDefinition());
    const tokens = md.parse(leader + separator + follower, readBackEnv());
    const mapOf = (token: Token) => token.map as number[] | null;
    let holds = !tokens.some(token => {
        const map = mapOf(token);
        return token.level === 0 && map !== null && map[0] < line && line < map[1];
    });
    if (holds && !tokens.some(token => token.level === 0 && mapOf(token)?.[0] === line)) {
        const next = tokens.findIndex(token => token.level === 0 && (mapOf(token)?.[0] ?? -1) >= line);
        holds = readingOf(next < 0 ? tokens : tokens.slice(0, next)) === readingOf(md.parse(leader, readBackEnv()));
    }
    if (seamCache.size >= SEAM_CACHE_SIZE) {
        seamCache.delete(seamCache.keys().next().value as string);
    }
    seamCache.set(key, holds);
    return holds;
}

/**
 * What a seam's repair made of a block's text, by what was asked and a digest of the
 * text (`textKey`): the block after a list being typed in stays the same at every
 * key, and it may be hundreds of items long. The oldest is dropped first.
 */
const mendCache = new Map<string, unknown>();
/** How many answers `mendCache` keeps: few, since some are texts as long as the block. */
const MEND_CACHE_SIZE = 64;

/** `make(text)`, remembered under `asked` with the text and the footnote labels it is read under. */
function madeOnce<T>(asked: string, text: string, make: (text: string) => T): T {
    const key = `${asked}|${textKey(text)}|${textKey(footnoteLabelsKey)}`;
    const known = mendCache.has(key);
    const made = known ? mendCache.get(key) as T : make(text);
    mendCache.delete(key);
    mendCache.set(key, made);
    if (mendCache.size > MEND_CACHE_SIZE) {
        mendCache.delete(mendCache.keys().next().value as string);
    }
    return made;
}

/**
 * `text` up to its second item where it is a list of its own from the first
 * line on, else all of it: what says whether the list starts there. The filter asks a
 * seam with it (`unheldSeams`): the block rules decide at the first line.
 */
function headOf(text: string): string {
    return madeOnce('head', text, () => {
        const tokens = attrsEngineFor(currentInlineDefinition()).parse(text, readBackEnv());
        if (!/^(?:bullet|ordered)_list_open$/.test(tokens[0]?.type ?? '')) {
            return text;
        }
        const close = tokens.findIndex(token => token.level === 0 && token.nesting === -1);
        const second = tokens.slice(0, close).filter(token => token.type === 'list_item_open' && token.level === 1)[1];
        return second === undefined ? text : text.split('\n').slice(0, (second.map as number[])[0]).join('\n') + '\n';
    });
}

/** The kind and marker (`-`, `*`, `+`, or the delimiter `.`, `)`) of the top-level list `text` opens with, or with `last` ends with; `null` where it does not. */
function listMarkerOf(text: string, last: boolean): { kind: string; marker: string } | null {
    const top = attrsEngineFor(currentInlineDefinition()).parse(text, readBackEnv()).filter(token => token.level === 0);
    const token = last ? top[top.length - 1] : top[0];
    const kind = /^(bullet|ordered)_list_(?:open|close)$/.exec(token?.type ?? '');
    return kind === null ? null : { kind: kind[1], marker: token.markup };
}

/**
 * `follower`, which opens with a list of the kind `leader` ends with, written
 * with each other marker for that list — CommonMark starts a new list at a
 * changed bullet or delimiter, which no number of blank lines does — in order
 * of preference: a marker the list after it (`next`) opens with comes last, so
 * the new list does not join that one. Only the list's own items change, at the
 * line and column their `list_item_open` token gives; every other character of
 * the follower, its `src` included, is kept. None where the pair is no such pair
 * or an item's marker is not where its token says.
 */
function remarkedList(leader: string, follower: string, next: () => string | null): string[] {
    const ends = listMarkerOf(leader, true);
    const opens = madeOnce('opens', follower, text => listMarkerOf(text, false));
    if (ends === null || opens === null || ends.kind !== opens.kind) {
        return [];
    }
    const after = madeOnce('opens', next() ?? '', text => listMarkerOf(text, false));
    const markers = (opens.kind === 'bullet' ? ['-', '*', '+'] : ['.', ')']).filter(m => m !== ends.marker);
    markers.sort((a, b) => Number(a === after?.marker) - Number(b === after?.marker));
    return markers.map(marker => madeOnce(`marker ${marker}`, follower, text => remarkedWith(text, opens.kind, marker))).filter(text => text !== null);
}

/** `follower`, a list of `kind`, with its own items' marker written as `marker`, or `null` (`remarkedList`). */
function remarkedWith(follower: string, kind: string, marker: string): string | null {
    const tokens = attrsEngineFor(currentInlineDefinition()).parse(follower, readBackEnv());
    const close = tokens.findIndex(token => token.level === 0 && token.nesting === -1);
    const items = tokens.slice(0, close).filter(token => token.type === 'list_item_open' && token.level === 1);
    const lines = follower.split('\n');
    for (const item of items) {
        const line = (item.map as number[])[0];
        if (lines[line] === undefined) {
            return null;
        }
        // The marker after the item's indent and, for an ordered item, its number.
        const at = (/^[ \t]*\d*/.exec(lines[line]) as RegExpExecArray)[0].length;
        if (lines[line][at] !== item.markup) {
            return null;
        }
        lines[line] = lines[line].slice(0, at) + marker + lines[line].slice(at + 1);
    }
    // Still the same list, read by the parser: `- ***` re-marked is `* ***`, a thematic break.
    const text = lines.join('\n');
    const again = attrsEngineFor(currentInlineDefinition()).parse(text, readBackEnv());
    const end = again.findIndex(token => token.level === 0 && token.nesting === -1);
    const count = again.slice(0, end).filter(token => token.type === 'list_item_open' && token.level === 1).length;
    return again[0]?.type === `${kind}_list_open` && again[0].markup === marker && count === items.length ? text : null;
}

/** What `text` reads as, with a paragraph's raw content (its lines' indentation, which the inline rules drop) and an HTML block's first indentation left out. */
function readingWithoutIndent(text: string): string {
    const one = (token: Token): unknown[] => [
        token.type, token.tag, token.nesting, token.markup, token.info, token.attrs,
        token.type === 'inline' ? null : token.type === 'html_block' ? token.content.replace(/^[ \t]+/, '') : token.content,
        (token.children ?? []).map(one),
    ];
    return JSON.stringify(attrsEngineFor(currentInlineDefinition()).parse(text, readBackEnv()).map(one));
}

/**
 * `follower` without the one to three spaces its first line is indented by,
 * which say nothing at top level but, under a list written narrower than the
 * file had it (`*   a` as `* a`), would reach the item's text and put the block
 * into the item (#244): every line outdented by as much, so the block keeps
 * its shape, else a list's markers alone, its texts left where they are
 * (`outdentedMarkers`), else the first line alone — each only where the parser reads the
 * same block from it (a code span or a formula over several lines holds its
 * lines' indentation). None for a block indented by four or more, or a tab: that
 * is code, and the indentation is what says so.
 */
function outdented(follower: string): string[] {
    const indent = (/^ {1,3}(?![ \t])/.exec(follower)?.[0] ?? '').length;
    if (indent === 0) {
        return [];
    }
    const lines = follower.split('\n').map(line => {
        const lead = (/^[ \t]*/.exec(line) as RegExpExecArray)[0];
        if (!lead.slice(0, indent).includes('\t')) {
            return line.slice(Math.min(indent, lead.length));
        }
        // A tab among the columns taken away: the line's indentation is written in spaces, since a tab after them would stop elsewhere.
        let columns = 0;
        for (const ch of lead) {
            columns += ch === '\t' ? 4 - columns % 4 : 1;
        }
        return ' '.repeat(columns - indent) + line.slice(lead.length);
    });
    const reading = readingWithoutIndent(follower);
    return [...new Set([lines.join('\n'), ...outdentedMarkers(follower), follower.slice(indent)])].filter(text => readingWithoutIndent(text) === reading);
}

/**
 * A list with its own items' markers moved left and their texts kept in their
 * column (`  -  b` as `-    b`), so that a block after it which stood left of
 * the texts — indented code, say — still does. A marker takes four spaces after it
 * at most, or its text is code; what is over stays before it. None for a text that
 * opens with no list, or an item whose marker is not followed by spaces and text.
 */
function outdentedMarkers(follower: string): string[] {
    const tokens = attrsEngineFor(currentInlineDefinition()).parse(follower, readBackEnv());
    if (!/^(?:bullet|ordered)_list_open$/.test(tokens[0]?.type ?? '')) {
        return [];
    }
    const lines = follower.split('\n');
    const close = tokens.findIndex(token => token.level === 0 && token.nesting === -1);
    for (const item of tokens.slice(0, close).filter(token => token.type === 'list_item_open' && token.level === 1)) {
        const line = (item.map as number[])[0];
        const parts = /^( {0,3})([-*+]|\d+[.)])( {1,4})(?=\S)/.exec(lines[line] ?? '');
        if (parts === null) {
            return [];
        }
        const [whole, lead, marker, space] = parts;
        const moved = Math.min(lead.length, 4 - space.length);
        lines[line] = lead.slice(moved) + marker + space + lead.slice(0, moved) + lines[line].slice(whole.length);
    }
    return [lines.join('\n')];
}

/**
 * A literal that does not read back as written, or — `literal` `null` — text
 * the parser reads as attributes no literal gives; `at`, the node it is
 * written on or in, where it is known.
 */
export interface LiteralLoss {
    literal: string | null;
    at?: Node;
    /**
     * Set where the parse of the written text, compared with the model character by
     * character (`readsBackAsShown`), gives other text or other formatting: two runs of one
     * element read as one (`merged`), an element not read back (`lost`), text read as one
     * the page does not show (`made`), other characters (`text`), a link's address or
     * an image's path (`address`) or their title (`title`) read otherwise, or the
     * textblocks themselves (`block`), or the same textblocks nested otherwise (`moved`,
     * `shapeDiffers`) — and what that element is called (`inline code`,
     * `bold text`; `link` or `image`; for a block, what is read instead: `a code block`).
     */
    cause?: ReadCause;
}

/** What differs between the model and the parse of the written text (`LiteralLoss.cause`). */
export interface ReadCause {
    kind: 'merged' | 'lost' | 'made' | 'text' | 'address' | 'title' | 'block' | 'moved' | 'unread';
    noun: string;
}

/** Where a part does not read back as it is shown (`unitVerdict`): the first literal, else the first sidebar. */
interface UnitVerdict {
    lost: LiteralLoss | null;
    mismatch: SidebarMismatch | null;
    /** The literals' own verdict, before the comparison's finding is folded into `lost`: what a copy's literal is asked (`literalNotReadBack`). */
    literalLost?: LiteralLoss | null;
}

/**
 * Each item of `wanted` matched, in order, to the next item of `found` that is
 * the same (`same`): the first wanted one that is not there, and the first
 * found one no wanted one took.
 */
function matchInOrder<W, F>(wanted: readonly W[], found: readonly F[], same: (w: W, f: F) => boolean): { missing?: W; extra?: F } {
    const taken = new Set<number>();
    let from = 0;
    let missing: W | undefined;
    for (const w of wanted) {
        let i = from;
        while (i < found.length && !same(w, found[i])) {
            i++;
        }
        if (i < found.length) {
            taken.add(i);
            from = i + 1;
        } else {
            missing ??= w;
        }
    }
    const extra = found.find((_, i) => !taken.has(i));
    return { missing, extra };
}

/**
 * One thing the parser reads in a textblock, as the comparison sees it
 * (`readItems`): a character that is not white space, or an inline atom, with
 * where it stands (inside which note) and the marks it carries.
 */
interface ReadItem {
    key: string;
    marks: readonly Mark[];
    /** An image's path and title, compared apart from its key so that a difference is named as one (`targetDiffers`). */
    target?: ReadTarget;
}

/** A link's address or an image's path, and its title, as the comparison holds them. */
interface ReadTarget {
    href: string;
    title: string | null;
}

/**
 * A mark as the comparison tells it from another: its kind (`markKind`) and
 * its literal, by the attributes it gives. Not a link's address and title,
 * which are compared apart (`targetDiffers`).
 */
function readMarkKey(mark: Mark): string {
    const literal = typeof mark.attrs.literal === 'string' ? attrsKey(literalPairs(mark.attrs.literal)) : '';
    return `${markKind(mark)}${literal}`;
}

/**
 * The marks the comparison weighs: not Req Explorer's decoration, which is not
 * written, and not a bare address linkify reads, which is the parser's to find
 * — where the model holds one or the parse makes one, the text is the same.
 */
function weighedMarks(marks: readonly Mark[]): Mark[] {
    return marks.filter(m => m.type.name !== 'req_ref');
}

/**
 * `marks` without a bare address linkify reads, where `other` holds no link there: a link is the parser's to find, and
 * the writer's to write `[url](url)`. Of the marks `read` back, also without an address in `<…>`: the writer puts a typed
 * one so where it would not read back bare (`judged`), and any other `<` of the text is escaped.
 */
function withoutLinkify(marks: readonly Mark[], other: readonly Mark[], read = false): readonly Mark[] {
    return other.some(m => m.type.name === 'link') ? marks
        : marks.filter(m => !(m.type.name === 'link' && (m.attrs.markup === 'linkify' || (read && m.attrs.markup === 'autolink'))));
}

/**
 * What a textblock holds as the comparison reads it, in order (`ReadItem`):
 * each character that is not white space, a heading's requirement prefix
 * first (written, though the model holds it apart), and each inline atom by
 * what is written for it. White space is not compared — the writer moves it
 * out of a run, and the parser trims a line — nor a hard break, whose marks
 * the writer drops; injected content is not written at all.
 */
function readItems(textblock: Node): ReadItem[] {
    const out: ReadItem[] = [];
    const prefix = textblock.type.name === 'heading' ? (textblock.attrs.reqPrefix as string | null) ?? '' : '';
    for (const ch of prefix) {
        if (/\S/.test(ch)) {
            out.push({ key: `|${ch}`, marks: [] });
        }
    }
    const walk = (parent: Node, path: string) => {
        parent.forEach(child => {
            const marks = weighedMarks(child.marks);
            if (child.isText) {
                // An address as the file spells it: what the save writes, and what was typed (#231).
                for (const ch of textAsWritten(child)) {
                    if (/\S/.test(ch)) {
                        out.push({ key: `${path}|${ch}`, marks });
                    }
                }
                return;
            }
            const name = child.type.name;
            if (name === 'hard_break' || name === 'inline_atom') {
                return;
            }
            if (name === 'image') {
                // Its alt text and its literal; its path and its title apart (`targetDiffers`).
                const { alt, literal, src, title } = child.attrs as { alt: string | null; literal: string | null; src: string; title: string | null };
                out.push({ key: `${path}|image(${alt ?? ''},${attrsKey(literalPairs(literal))})`, marks, target: { href: src, title } });
            } else if (name === 'wiki_embed') {
                // By the name it reads as: the writer encodes what its place needs (`&#96;`, `\|`).
                out.push({ key: `${path}|${name}(${plainWikiEmbed(String(child.attrs.source))})`, marks });
            } else if (name === 'footnote_ref') {
                // By its spelling: `[^x]` read as text, or as `[^y]`, is not the reference shown.
                out.push({ key: `${path}|${name}(${footnoteSpelling(child)})`, marks });
            } else if (child.isLeaf) {
                out.push({ key: `${path}|${name}(${String(child.attrs.source ?? '')})`, marks });
            } else {
                out.push({ key: `${path}|<${name}>`, marks });
                walk(child, `${path}/${name}`);
            }
        });
    };
    walk(textblock, '');
    return out;
}


/**
 * Whether `unit`, as the save writes it, reads back as the page shows it, by
 * the parser itself (the project's oracle): the written text parsed whole by
 * the page's engine (`parseDocument`), and each of its textblocks compared
 * with the model's, item by item (`readItems`) — the same characters, the same
 * atoms, each with the same marks and literals. `null` when they are
 * the same; else what differs at the first item that does (`ReadCause`): one
 * element where the model holds another of its kind (two runs read as one),
 * an element missing, one the model does not hold, or other text. Before
 * that, the textblocks themselves (`blockDiffers`): where the parse holds
 * another number or kind of them — a paragraph read as a code block, a rule,
 * a heading, two paragraphs — the written text is no longer the same block.
 */
function readsBackAsShown(unit: WrittenUnit): { cause: ReadCause; at: Node } | null {
    if (unit.textblocks.length === 0) {
        return null;
    }
    // A parse that throws is the whole verdict's to answer (`unitVerdict`): `unread`.
    const doc = comparisonDoc(unit.text);
    // A paragraph the save writes nothing for — emptied, or holding only what is not written — the parser never
    // reads; nor is the empty one the parse gives an empty item a textblock read.
    const shown = unit.textblocks.map(t => t.node).filter(holdsWhatIsRead);
    const block = blockDiffers(shown, doc, unit.textblocks[0].node, unit.headerCells);
    if (block === null) {
        return null;
    }
    if ('cause' in block) {
        return block;
    }
    return pairingsDiffer(block.pairings) ?? shapeDiffers(unit, doc);
}

/** A source block's shape the parse reads where the page shows an editable one (`blockShape`). */
const RAW_SHAPE = 'raw_block';

/**
 * Where the parse of `unit` (`doc`) holds its textblocks as the page does but
 * nests its blocks otherwise (`blockShape`), that it does (#242): the block
 * after an item's blank marker line read after the list (`-\n\n  x`), an
 * item read as text under the one before (`a\n-`) — the same text, another
 * place — or reads a source block where the page shows editable ones, a
 * setext heading (`a\n-`): the part is never one (`unitsOf`). `null` where
 * the shapes agree, or the parse holds a block the emoji judge made source or
 * another source block (front matter, an include), which their own checks
 * name (`noteRefusal`).
 */
function shapeDiffers(unit: WrittenUnit, doc: Node): { cause: ReadCause; at: Node } | null {
    if (unit.model === undefined) {
        return null;
    }
    const shown = blockShape(unit.model);
    const read: (string | null)[] = [];
    doc.forEach(child => {
        read.push(blockShape(child));
    });
    if (shown === null || read.includes(null) || shown === read.filter(r => r !== '').join(' ')) {
        return null;
    }
    const cause: ReadCause = read.includes(RAW_SHAPE) ? { kind: 'block', noun: 'another kind of block' } : { kind: 'moved', noun: '' };
    return { cause, at: unit.textblocks[0]?.node ?? unit.anchor };
}

/**
 * The blocks `node` holds, nested as it holds them: a container by its type
 * and what it holds, a textblock by its kind (`blockKind`), any other block by
 * its type — not a list's tightness, a marker or an attribute, and no
 * paragraph the comparison reads nothing in (`holdsWhatIsRead`): an empty one
 * is no line in Markdown (`''`). A source block the parse makes of a
 * construct the editor does not edit is `RAW_SHAPE`; `null` for one it makes
 * of an emoji it cannot place (`HAS_AN_EMOJI`) and any other source block, or
 * one holding either.
 */
function blockShape(node: Node): string | null {
    if (node.type.name === 'raw_block' && node.attrs.construct !== HAS_AN_EMOJI) {
        return RAW_SHAPE;
    }
    if (SOURCE_NODES.has(node.type.name)) {
        return null;
    }
    if (node.isTextblock) {
        return holdsWhatIsRead(node) ? blockKind(node) : '';
    }
    if (node.isLeaf) {
        return node.type.name;
    }
    const inner: string[] = [];
    let source = false;
    node.forEach(child => {
        const shape = blockShape(child);
        source ||= shape === null;
        if (shape !== null && shape !== '') {
            inner.push(shape);
        }
    });
    return source ? null : `${node.type.name}[${inner.join(' ')}]`;
}

/**
 * What differs under `pairings` (`blockDiffers`): `null` where the part reads
 * back under any of them — a source block makes more than one hold, and which
 * one is meant cannot be told — else what the first finds.
 */
export function pairingsDiffer(pairings: readonly (readonly [Node, Node][])[]): { cause: ReadCause; at: Node } | null {
    let first: { cause: ReadCause; at: Node } | null = null;
    for (const pairs of pairings) {
        const found = pairsDiffer(pairs);
        if (found === null) {
            return null;
        }
        first ??= found;
    }
    return first;
}

/** What differs first between each shown textblock and the one the parse reads for it (`readsBackAsShown`), item by item; `null` where nothing does. */
function pairsDiffer(pairs: readonly [Node, Node][]): { cause: ReadCause; at: Node } | null {
    for (const [shownBlock, parsedBlock] of pairs) {
        const want = readItems(shownBlock);
        const got = readItems(parsedBlock);
        const at = shownBlock;
        for (let i = 0; i < Math.max(want.length, got.length); i++) {
            const w = want[i];
            const g = got[i];
            if (w === undefined || g === undefined || w.key !== g.key) {
                const left = markLeftAsText(want, got, i);
                return { cause: left === undefined ? { kind: 'text', noun: '' } : { kind: 'lost', noun: markNoun(left) }, at };
            }
            const wantMarks = withoutLinkify(w.marks, g.marks);
            const gotMarks = withoutLinkify(g.marks, w.marks, true);
            const wantKeys = wantMarks.map(m => readMarkKey(m)).sort();
            const gotKeys = gotMarks.map(m => readMarkKey(m)).sort();
            if (wantKeys.join('+') === gotKeys.join('+')) {
                const target = targetDiffers(w, g, wantMarks, gotMarks);
                if (target !== null) {
                    return { cause: target, at };
                }
                continue;
            }
            // The first mark that differs, by type: two runs read as one, missing, or made.
            const differs = wantMarks.find(m => !gotKeys.includes(readMarkKey(m)));
            if (differs !== undefined) {
                return { cause: { kind: readAsOne(want, got, i, differs) ? 'merged' : 'lost', noun: markNoun(differs) }, at };
            }
            const made = gotMarks.find(m => !wantKeys.includes(readMarkKey(m))) as Mark;
            return { cause: { kind: 'made', noun: markNoun(made) }, at };
        }
    }
    return null;
}

/** An item of a parse that is a delimiter character the parser left as text: emphasis', strikethrough's, a highlight's, a superscript's. */
const DELIMITER_ITEM = /\|[*_~=^]$/;

/**
 * The first mark of `want` that the parse (`got`) did not read, where from item
 * `from` on `got` holds `want`'s items in order with only delimiter characters
 * between them (`DELIMITER_ITEM`): the delimiters were left as text, so the
 * mark is lost, not other text made — `X_check_` is the letters of `check`
 * with a `_` before and after, and no emphasis (#226). `undefined` where other
 * text differs.
 */
function markLeftAsText(want: readonly ReadItem[], got: readonly ReadItem[], from: number): Mark | undefined {
    let lost: Mark | undefined;
    let j = from;
    for (let i = from; i < want.length; i++) {
        while (j < got.length && got[j].key !== want[i].key && DELIMITER_ITEM.test(got[j].key)) {
            j++;
        }
        if (j >= got.length || got[j].key !== want[i].key) {
            return undefined;
        }
        const read = got[j].marks.map(m => readMarkKey(m));
        lost ??= want[i].marks.find(m => !read.includes(readMarkKey(m)));
        j++;
    }
    return got.slice(j).every(g => DELIMITER_ITEM.test(g.key)) ? lost : undefined;
}

/** What a block the parse reads instead of a textblock the page shows is called in a reason (`blockDiffers`). */
const READ_BLOCK_NOUNS: Readonly<Record<string, string>> = {
    paragraph: 'a paragraph',
    heading: 'a heading',
    table_cell: 'a table',
    table_header: 'a table',
    code_block: 'a code block',
    horizontal_rule: 'a rule',
};

/**
 * A block the parse of a part reads, in order (`readBlocks`): a textblock
 * whose inline content it reads (`text`), a block the editor shows as its
 * source (`source`: an emoji it cannot place, a construct it does not edit),
 * or another holding no inline text (`other`: a code block, a rule).
 */
interface ReadBlock {
    node: Node;
    kind: 'text' | 'source' | 'other';
}

/** The blocks `doc`, a part's parse, reads (`ReadBlock`), but the empty paragraph the parse gives an empty item. */
function readBlocks(doc: Node): ReadBlock[] {
    const out: ReadBlock[] = [];
    doc.descendants(node => {
        if (node.isTextblock && INLINE_TEXTBLOCKS.has(node.type.name)) {
            if (holdsWhatIsRead(node)) {
                out.push({ node, kind: 'text' });
            }
            return false;
        }
        if (SOURCE_NODES.has(node.type.name)) {
            out.push({ node, kind: 'source' });
            return false;
        }
        if (node.isTextblock || node.isLeaf) {
            out.push({ node, kind: 'other' });
            return false;
        }
        return true;
    });
    return out;
}

/** How many distinct pairings `blockDiffers` gives to be compared before it leaves a part to the atoms' own checks. */
const PAIRINGS_COMPARED = 8;

/** A textblock's kind as `blockDiffers` compares it: its type, and a heading's level. */
function blockKind(node: Node): string {
    return node.type.name === 'heading' ? `heading${String(node.attrs.level)}` : node.type.name;
}

/**
 * The textblocks the page shows (`shown`) paired with those the parse of the
 * part (`doc`) reads, in order and of one kind each (a heading's level
 * counts); a block the editor shows as its source stands for as many of the
 * shown ones as it must, none of them compared — only that block is left to
 * the atoms' own checks, which name what made it (`noteRefusal`), the rest of
 * the part is compared. Where more than one distinct pairing holds (two
 * source blocks with a paragraph between them), each is given
 * (`pairings`), and the part reads back if it does under any; where more than
 * `PAIRINGS_COMPARED` do, which shown one a source block took cannot be
 * told: `null`, nothing compared, the atoms' own checks speak. Where none
 * holds, the cause (`block`) at the furthest point a pairing reaches, named
 * by what is read there instead and anchored at the shown textblock there,
 * else at `fallback` — but for a table's row, whose cells, one more or less
 * or a header among them, the table writer pads and the tables plugin
 * repairs in the same dispatch: the cells both hold are compared, in order
 * (a deletion from one row into the next leaves a row a cell short, #233), the
 * header's (the first `headerCells` of `shown`) with the header's and the
 * row's with the row's, as either may be the short one.
 */
export function blockDiffers(shown: readonly Node[], doc: Node, fallback: Node, headerCells = 0): { pairings: [Node, Node][][] } | { cause: ReadCause; at: Node } | null {
    const blocks = readBlocks(doc);
    // A run of source blocks side by side takes what it takes as one: one read, so each way through is one pairing.
    const reads = blocks.filter(b => b.kind !== 'other').filter((b, k, all) => b.kind !== 'source' || all[k - 1]?.kind !== 'source');
    // Whether a pairing of shown[i..] with reads[j..] holds (1, else 0, two or more paths counted as 2): a source block takes none of them or one more.
    const memo = new Map<number, number>();
    const ways = (i: number, j: number): number => {
        if (j === reads.length) {
            return i === shown.length ? 1 : 0;
        }
        const key = i * (reads.length + 1) + j;
        let known = memo.get(key);
        if (known === undefined) {
            const read = reads[j];
            known = read.kind === 'source'
                ? Math.min(2, ways(i, j + 1) + (i < shown.length ? ways(i + 1, j) : 0))
                : i < shown.length && blockKind(shown[i]) === blockKind(read.node) ? ways(i + 1, j + 1) : 0;
            memo.set(key, known);
        }
        return known;
    };
    if (ways(0, 0) > 0) {
        // Every pairing — which shown textblock each read one pairs with — up to a few: with the runs of
        // source blocks made one, each way through is a pairing of its own.
        const pairings: [Node, Node][][] = [];
        const collect = (i: number, j: number, pairs: readonly [number, number][]): void => {
            if (pairings.length > PAIRINGS_COMPARED || ways(i, j) === 0) {
                return;
            }
            if (j === reads.length) {
                pairings.push(pairs.map(([a, b]): [Node, Node] => [shown[a], reads[b].node]));
                return;
            }
            if (reads[j].kind === 'source') {
                collect(i, j + 1, pairs);
                if (i < shown.length) {
                    collect(i + 1, j, pairs);
                }
            } else {
                collect(i + 1, j + 1, [...pairs, [i, j]]);
            }
        };
        collect(0, 0, []);
        // Too many to tell apart: nothing compared, the atoms' own checks speak.
        return pairings.length > PAIRINGS_COMPARED ? null : { pairings };
    }
    const cell = (node: Node) => node.type.name === 'table_cell' || node.type.name === 'table_header';
    const texts = blocks.filter(b => b.kind === 'text');
    if (shown.length > 0 && texts.length > 0 && shown.every(cell) && texts.every(b => cell(b.node))) {
        const headerRead = doc.firstChild?.firstChild?.childCount ?? 0;
        const pairs = (cells: readonly Node[], read: readonly ReadBlock[]) => read.slice(0, cells.length).map((b, i): [Node, Node] => [cells[i], b.node]);
        return reads.length === texts.length
            ? { pairings: [[...pairs(shown.slice(0, headerCells), texts.slice(0, headerRead)), ...pairs(shown.slice(headerCells), texts.slice(headerRead))]] }
            : null;
    }
    // The furthest point a pairing reaches, the most shown textblocks paired first.
    let far = { i: 0, j: 0 };
    const seen = new Set<number>();
    const walk = [far];
    while (walk.length > 0) {
        const at = walk.pop() as { i: number; j: number };
        const key = at.i * (reads.length + 1) + at.j;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        if (at.i > far.i || (at.i === far.i && at.j > far.j)) {
            far = at;
        }
        const read = reads[at.j] as ReadBlock | undefined;
        if (read?.kind === 'source') {
            walk.push({ i: at.i, j: at.j + 1 });
            if (at.i < shown.length) {
                walk.push({ i: at.i + 1, j: at.j });
            }
        } else if (read !== undefined && at.i < shown.length && blockKind(shown[at.i]) === blockKind(read.node)) {
            walk.push({ i: at.i + 1, j: at.j + 1 });
        }
    }
    const want = shown[far.i] as Node | undefined;
    const got = reads.slice(far.j).find(b => b.kind === 'text');
    const anchor = want ?? shown[shown.length - 1] ?? fallback;
    if (got !== undefined && want === undefined && blockKind(got.node) === 'paragraph') {
        return { cause: { kind: 'block', noun: 'more than one block' }, at: anchor };
    }
    // What is read where the shown one would be: the textblock there, else the block that took its place.
    const after = far.j === 0 ? 0 : blocks.indexOf(reads[far.j - 1]) + 1;
    const instead = got?.node ?? blocks.slice(after).find(b => b.kind !== 'text')?.node;
    const noun = (instead === undefined ? undefined : READ_BLOCK_NOUNS[instead.type.name]) ?? 'another kind of block';
    return { cause: { kind: 'block', noun }, at: anchor };
}

/** Whether a textblock holds anything the comparison reads (`readItems`): a paragraph the save writes nothing for — emptied, or holding only what is not written — and the empty one the parse gives an empty item hold none. One test for the page's side and the parse's. */
function holdsWhatIsRead(node: Node): boolean {
    return node.type.name !== 'paragraph' || readItems(node).length > 0;
}

/**
 * Where the model's item `w` and the parse's `g` are the same element but the
 * address (a link's, an image's path) or the title differs, which it is
 * (`address`, `title`) and of what; else `null`. An address is compared as the
 * engine reads a destination (`normalizeLink`), so a spelling the writer chose
 * for its place — `%20` for a space, `\(` — is the same address; a title by its
 * text, white space as one space, as everywhere in the comparison.
 */
function targetDiffers(w: ReadItem, g: ReadItem, wantMarks: readonly Mark[], gotMarks: readonly Mark[]): ReadCause | null {
    const linkTarget = (marks: readonly Mark[]): ReadTarget | undefined => {
        const link = marks.find(m => m.type.name === 'link');
        return link === undefined ? undefined : { href: String(link.attrs.href ?? ''), title: (link.attrs.title as string | null) ?? null };
    };
    const pairs: [ReadTarget | undefined, ReadTarget | undefined, string][] = [[w.target, g.target, 'image'], [linkTarget(wantMarks), linkTarget(gotMarks), 'link']];
    const md = attrsEngineFor(comparisonDefinition());
    const title = (t: string | null) => (t ?? '').replace(/\s+/g, ' ');
    for (const [want, got, noun] of pairs) {
        if (want === undefined || got === undefined) {
            continue;
        }
        if (md.normalizeLink(want.href) !== md.normalizeLink(got.href)) {
            return { kind: 'address', noun };
        }
        if (title(want.title) !== title(got.title)) {
            return { kind: 'title', noun };
        }
    }
    return null;
}

/**
 * Whether the parse reads, at item `i`, one element of `differs`' type over
 * items the model holds in two runs of it — two runs side by side read as one,
 * one of them losing its `{…}` — rather than one run otherwise written. Only
 * items the model gives the mark count as a run: one it does not, which the
 * parse's element reaches over, is no second run but text the element took.
 */
export function readAsOne(want: readonly ReadItem[], got: readonly ReadItem[], i: number, differs: Mark): boolean {
    const read = got[i].marks.find(m => m.type === differs.type);
    if (read === undefined) {
        return false;
    }
    const runs = new Set<string>();
    for (const step of [-1, 1]) {
        for (let k = step < 0 ? i : i + 1; k >= 0 && k < Math.min(want.length, got.length) && got[k].marks.some(m => m.eq(read)); k += step) {
            const model = want[k].marks.find(m => m.type === differs.type);
            if (model !== undefined) {
                runs.add(readMarkKey(model));
            }
        }
    }
    return runs.size > 1;
}

/**
 * The definition the comparison parses with: the page's, without the
 * typographer — which only rewrites the text of the tokens once the inline
 * rules have read them (quotes, dashes, `(c)`), so it changes no mark, no
 * literal and no element, while the model holds the text as typed.
 */
function comparisonDefinition(): InlineEngineDefinition {
    const definition = currentInlineDefinition();
    if (!definition.typographer) {
        return definition;
    }
    if (plainDefinition?.from !== definition) {
        plainDefinition = { from: definition, plain: { ...definition, typographer: false } };
    }
    return plainDefinition.plain;
}

let plainDefinition: { from: InlineEngineDefinition; plain: InlineEngineDefinition } | null = null;

/**
 * `text` parsed whole by the comparison's engine (`comparisonDefinition`), as
 * a document, remembered by the text; the oldest dropped first. The one parse
 * both oracles read: the save's verdict (`readsBackAsShown`) and the writer's
 * choice of mark order (`readsBack`).
 */
function comparisonDoc(text: string): Node {
    // Under other footnote labels a text reads otherwise (`readBackEnv`).
    const key = `${footnoteLabelsKey}\u0001${text}`;
    const known = comparisonCache.get(key);
    if (known !== undefined) {
        comparisonCache.delete(key);
        comparisonCache.set(key, known);
        return known;
    }
    const definition = comparisonDefinition();
    // Without the typographer the comparison reads with the page's own engine: the tokens `readUnit` read are these.
    const tokens = definition === currentInlineDefinition() ? unitTokens(text) : undefined;
    const doc = parseDocument(attrsEngineFor(definition), `${text}\n`, readBackEnv(), definition, tokens).doc;
    if (comparisonCache.size >= UNIT_READ_CACHE_SIZE) {
        comparisonCache.delete(comparisonCache.keys().next().value as string);
    }
    comparisonCache.set(key, doc);
    return doc;
}

/** What `comparisonDoc` read, by the footnote labels and the text. */
const comparisonCache = new Map<string, Node>();

/** The last text `unitTokens` parsed, under which footnote labels, and its tokens: a part's literals and its comparison ask one after the other. */
let lastTokens: { text: string; labels: string; tokens: Token[] } | null = null;

/**
 * `text` with a line end, as `comparisonDoc` parses it, parsed by the page's
 * engine with markdown-it-attrs: the one token stream the reads of a part
 * share (`readUnit`, `comparisonDoc` without the typographer), so text that
 * holds a `{` is parsed once, not once per read.
 */
function unitTokens(text: string): Token[] {
    if (lastTokens?.text !== text || lastTokens.labels !== footnoteLabelsKey) {
        lastTokens = { text, labels: footnoteLabelsKey, tokens: attrsEngineFor(currentInlineDefinition()).parse(`${text}\n`, readBackEnv()) };
    }
    return lastTokens.tokens;
}

/** The verdict of each part, by the node it is written from, with the text it was given for. */
let verdictCache = new WeakMap<Node, { key: string; verdict: UnitVerdict | null }>();

/**
 * How `unit`, as the save writes it, reads back, if not as the page shows it
 * (`readUnit`): the first literal the page shows that does not come back on
 * the token markdown-it-attrs gives it to — a block's, an item's, a heading's,
 * a span's — or the first attributes read that no literal gives (`lost`);
 * then the first sidebar not read back, or read that the page does not show
 * (`mismatch`). `null` when it reads back as shown — at once, without a parse,
 * when its text holds neither a `{` nor a sidebar's marker. Remembered by the
 * node with the text.
 */
function unitVerdict(unit: WrittenUnit): UnitVerdict | null {
    // Under other footnote labels the part reads otherwise (`readBackEnv`).
    const key = `${unit.key}\u0001${footnoteLabelsKey}`;
    const known = verdictCache.get(unit.anchor);
    if (known !== undefined && known.key === key) {
        return known.verdict;
    }
    let verdict: UnitVerdict | null;
    try {
        verdict = judgedUnit(unit);
    } catch (error) {
        // A read that throws is no answer: the edit is refused (`unread`), never a keystroke broken —
        // and the error is said, so a fault in the editor is seen, not only refused.
        console.error('Markdown Extended: the editor could not read a part of the document back', error);
        verdict = { lost: { literal: null, at: unit.textblocks[0]?.node ?? unit.anchor, cause: { kind: 'unread', noun: '' } }, mismatch: null };
    }
    verdictCache.set(unit.anchor, { key, verdict });
    return verdict;
}

/** `unitVerdict`'s answer, read anew: the reads that may throw. */
function judgedUnit(unit: WrittenUnit): UnitVerdict | null {
    let verdict: UnitVerdict | null = null;
    // The literals and the sidebars are asked of a parse only where the text can hold one: a
    // literal is read from a `{`, a sidebar from its marker — and a literal the model holds
    // that the text has no `{` for is lost unread (`A **x**{#a} y.` with `x` a space).
    if (/[{$@]/.test(unit.text) || unit.literals.length > 0 || unit.textblocks.some(({ node }) => markInstancesIn(node).some(i => i.literal !== null))) {
        const read = readUnit(unit.text, unit.key);
        verdict = { lost: literalVerdict(unit, read), mismatch: sidebarVerdict(unit, read) };
    }
    // What the parse of the written text holds, compared with the model, always: where it
    // differs, that is the cause — before a literal's or a sidebar's, which it explains, unless
    // one of those names it better (a sidebar the parse reads elsewhere).
    const literalLost = verdict?.lost ?? null;
    const found = readsBackAsShown(unit);
    if (found !== null && (verdict === null || found.cause.kind === 'merged' || (verdict.lost === null && verdict.mismatch === null))) {
        verdict = { lost: { literal: null, at: found.at, cause: found.cause }, mismatch: found.cause.kind === 'merged' ? null : verdict?.mismatch ?? null, literalLost };
    } else if (found !== null && verdict !== null && verdict.lost !== null && verdict.lost.literal === null && verdict.lost.cause === undefined) {
        // Text read as attributes no literal gives is what the comparison found, said as what it found.
        verdict = { ...verdict, lost: { ...verdict.lost, cause: found.cause }, literalLost };
    }
    if (verdict !== null && verdict.lost === null && verdict.mismatch === null) {
        verdict = null;
    }
    return verdict;
}

/**
 * The textblock of `unit` that the inline token `index` of its parse
 * (`UnitRead.inlines`) stands for: the parser makes one of each paragraph
 * with text, heading and cell, in order — when the counts agree; else, as
 * for a block-level token (`index` undefined), the unit's first.
 */
function textblockOfInline(unit: WrittenUnit, read: UnitRead, index?: number): Node {
    const shown = unit.textblocks.filter(({ node }) => node.type.name !== 'paragraph' || writtenOf(node).text.trim() !== '');
    return (index !== undefined && shown.length === read.inlines ? shown[index]?.node : undefined) ?? unit.textblocks[0]?.node ?? unit.anchor;
}

/**
 * The marks' literals of `unit` matched to what `read` gives their tokens,
 * kind by kind (`MARK_LITERAL_TOKENS`): the first literal not given back, and
 * the first token given attributes no literal gives. Where the parser opens
 * as many tokens of a kind as the textblocks hold runs of that mark, each run
 * is held to its own token, the runs without a literal to none — so a literal
 * read on the emphasis before its own is lost, not found; where the counts
 * differ (a run the save writes in two, a bare address the parser links),
 * the literals are matched in order to the tokens given attributes.
 */
function markLiteralVerdict(unit: WrittenUnit, read: UnitRead): { missing?: { literal: string; at: Node }; extra?: { inline: number } } {
    const instances = unit.textblocks.flatMap(({ node }) => markInstancesIn(node).map(instance => ({ ...instance, key: attrsKey(literalPairs(instance.literal)), at: node })));
    let missing: { literal: string; at: Node } | undefined;
    let extra: { inline: number } | undefined;
    for (const token of LITERAL_OPEN_TOKENS) {
        const wanted = instances.filter(w => w.token === token);
        const found = read.marks.filter(f => f.type === token);
        if (wanted.length === found.length) {
            wanted.forEach((w, k) => {
                if (w.key === attrsKey(found[k].given)) {
                    return;
                }
                if (w.literal !== null) {
                    missing ??= { literal: w.literal, at: w.at };
                } else {
                    extra ??= found[k];
                }
            });
            continue;
        }
        const match = matchInOrder(wanted.filter(w => w.literal !== null), found.filter(f => f.given.length > 0 || token === 'span_open'), (w, f) => w.key === attrsKey(f.given));
        if (match.missing !== undefined) {
            missing ??= { literal: match.missing.literal as string, at: match.missing.at };
        }
        extra ??= match.extra;
    }
    return { missing, extra };
}

/** The first literal of `unit` that `read` does not give back, its marks' first, or attributes it reads that none gives. */
function literalVerdict(unit: WrittenUnit, read: UnitRead): LiteralLoss | null {
    const markMatch = markLiteralVerdict(unit, read);
    if (markMatch.missing !== undefined) {
        return { literal: markMatch.missing.literal, at: markMatch.missing.at };
    }
    const blockMatch = matchInOrder(unit.literals, read.blocks, (w, f) => w.token === f.type && sameAttrs(f.given, literalPairs(w.literal)));
    if (blockMatch.missing !== undefined) {
        return { literal: blockMatch.missing.literal, at: blockMatch.missing.node };
    }
    if (markMatch.extra !== undefined || blockMatch.extra !== undefined || read.madeInline) {
        return { literal: null, at: textblockOfInline(unit, read, markMatch.extra?.inline) };
    }
    return null;
}

/**
 * The first sidebar of `unit` that `read` does not read back, else the first
 * it reads that `unit` does not hold, else a formula VS Code's math reads in
 * it (a `$…$` the page holds as text, which a web address held until the
 * edit, say); `null` when they are the same.
 */
function sidebarVerdict(unit: WrittenUnit, read: UnitRead): SidebarMismatch | null {
    const held = unit.textblocks.flatMap(({ node }) => {
        const written = writtenOf(node);
        return written.sidebars.map(sidebar => ({ sidebar, written, at: node, body: sidebarBody(written.text.slice(sidebar.open + 1, sidebar.close)) }));
    });
    const match = matchInOrder(held, read.sidebars, (w, f) => w.sidebar.kind === f.kind && w.body === f.body);
    if (match.missing !== undefined) {
        return { written: match.missing.written, lost: match.missing.sidebar, at: match.missing.at };
    }
    if (match.extra !== undefined || read.math) {
        const at = textblockOfInline(unit, read, match.extra?.inline);
        return { written: writtenOf(at), at, math: match.extra === undefined };
    }
    return null;
}

/**
 * Forget every part and verdict, and with `reads` every read: the engine they
 * were made with changed. A change of the write options changes what a part
 * writes, not what a text reads as, so the reads by text stay (`reads` false).
 */
function forgetReadBack(reads = true): void {
    keptCaches.clear();
    unitsCache = new WeakMap();
    itemCache = new WeakMap();
    wrappedCache = new WeakMap();
    verdictCache = new WeakMap();
    startCache = new WeakMap();
    keptOut = new WeakMap();
    if (!reads) {
        return;
    }
    unitReadCache.clear();
    lastTokens = null;
    frontMatterCache.clear();
    seamCache.clear();
    mendCache.clear();
    comparisonCache.clear();
    orderVerdictCache.clear();
}

/**
 * The first literal the top-level `block` holds that does not read back as it
 * is, or text it would read as attributes, once the save writes it — read as
 * the edit filter reads it (`unitVerdict`) — or `null`: the one question
 * `attrsReadAt` cannot answer, the literal alone. A literal is judged where it
 * is written with everything the preview reads with it — `A [x]{title="a $b"}
 * c. {title="d$ e"}` is math under VS Code's math and a left sidebar without
 * it, either literal alone is neither.
 */
export function literalNotReadBack(block: Node, causes = true): LiteralLoss | null {
    let units: WrittenUnit[];
    try {
        units = unitsOf(block);
    } catch (error) {
        // Writing the block threw: no answer, so nothing is let through on it (`unread`), and the error is said.
        console.error('Markdown Extended: the editor could not write a block to check it', error);
        return { literal: null, at: block, cause: { kind: 'unread', noun: '' } };
    }
    for (const unit of units) {
        const verdict = unitVerdict(unit);
        // Without `causes`, the literals alone: what the comparison finds elsewhere in the block is no reason to drop one.
        const lost = (causes || verdict?.literalLost === undefined ? verdict?.lost : verdict.literalLost) ?? null;
        if (lost !== null) {
            return lost;
        }
    }
    return null;
}

/**
 * Whether every literal the top-level `block` holds reads back as it is
 * (`literalNotReadBack`). Asked by the Attributes field and a span's
 * (`literalsReadBackRefusal`) and of a copy's literal (`fidelity.ts`).
 */
export function literalsReadBack(block: Node, causes = true): boolean {
    return literalNotReadBack(block, causes) === null;
}

/** The emoji atoms `node` holds, in document order, each at its position from `base` (a node at `base` holds its content from `base + 1`). */
function atomsIn(node: Node, base: number): { atom: Node; at: number }[] {
    const out: { atom: Node; at: number }[] = [];
    node.descendants((child, rel) => {
        if (child.type.name === 'emoji') {
            out.push({ atom: child, at: base + 1 + rel });
        }
    });
    return out;
}

/** Whether `node` holds an emoji atom. */
function holdsEmoji(node: Node): boolean {
    let holds = false;
    node.descendants(child => {
        holds ||= child.type.name === 'emoji';
        return !holds;
    });
    return holds;
}

/**
 * The emoji atoms of the top-level `block` that do not read back as
 * themselves where they were written, once the save writes it — or `null`
 * where an atom cannot be placed, so whether it reads cannot be told. Each
 * part as the save writes it (`unitsOf`) is parsed by the page's engine
 * (`readUnit`), which runs the registry's emoji plugin where the host does,
 * and each atom is paired with the emoji read at the place its spelling was
 * written: the textblock's inline token (one per paragraph with text, heading
 * and cell, in order), and in that token's text the offset the writer wrote it
 * at (`WrittenTextblock.atoms`) — the textblock as written, every character
 * the writer adds as it reports it, its runs of white space read as the
 * parser's (the wrap breaks lines at spaces), the literal
 * the save writes after it (`WrittenUnit.literals`) read off the end — against
 * the offset the plugin's own match gives the emoji (`markdownItEmoji.ts`).
 *
 * An atom no emoji of its name and spelling stands at is returned, by its
 * position from the block's start, in order — an emoji read elsewhere (a typed
 * one the escape could not break, in superscript or a note, an equal atom
 * beside it) keeps no atom. Where an emoji of its name and spelling was read
 * in its inline token with no known place, or where the part's textblocks
 * cannot be lined up with what was read (the edit made it read as other
 * blocks), only an atom of which no emoji of its name and spelling was read
 * anywhere in the part is returned; one of which some was read cannot be
 * placed, and the answer is `null`: the edit that made it so is refused
 * (`unplacedEmoji`), never an atom made text that may still read.
 * Nothing about where an emoji reads is modelled: a neighbour glued to it, a
 * `>` that opens a quote at a line start, a table's or a note's encoding of a
 * `|` are all found by the parse.
 */
export function unreadEmoji(block: Node): number[] | null {
    const verdict = judgedEmoji(block);
    return 'unread' in verdict ? verdict.unread : null;
}

/**
 * `unreadEmoji`'s judgement: the atoms that do not read back, or the first one
 * that cannot be placed, by its position from the block's start, its spelling,
 * and the spelling of the emoji of its kind read in superscript with no known
 * place that made it so, if one did.
 */
function judgedEmoji(block: Node): { unread: number[] } | { unplaced: { at: number; source: string; inSuperscript: string | null } } {
    if (!holdsEmoji(block)) {
        return { unread: [] };
    }
    const unread: number[] = [];
    for (const unit of unitsOf(block)) {
        const atoms = unit.textblocks.flatMap(({ node, pos }) => atomsIn(node, pos).map((found, index) => ({ ...found, textblock: node, index })));
        if (atoms.length === 0) {
            continue;
        }
        const read = readUnit(unit.text, unit.key);
        const inPlace = atomsReadInPlace(unit, read);
        const readAnywhere = (atom: Node) => read.emoji.some(e => e.name === atom.attrs.name && e.source === atom.attrs.source);
        for (const { atom, at, textblock, index } of atoms) {
            const verdict = inPlace !== null ? (inPlace.get(textblock) as (boolean | null)[])[index] : readAnywhere(atom) ? null : false;
            if (verdict === null) {
                const source = atom.attrs.source as string;
                const cause = read.emoji.find(e => e.at === null && e.inSuperscript && e.name === atom.attrs.name && e.source === source);
                return { unplaced: { at, source, inSuperscript: cause?.source ?? null } };
            }
            if (!verdict) {
                unread.push(at);
            }
        }
    }
    // A table's header is read with every row: its atoms are judged once per row, alike.
    return { unread: [...new Set(unread)].sort((a, b) => a - b) };
}

/**
 * For each textblock of `unit` holding atoms, whether each of them, in order,
 * is read at the place it was written (`unreadEmoji`): `true`, `false`, or
 * `null` where an emoji of its name and spelling was read in its inline token
 * with no known place; `null` for the whole where the textblocks cannot be
 * lined up with what was read: another count of inline tokens, a textblock's
 * text that is not its inline token's, or atoms the writer did not write as
 * many as the textblock holds.
 */
function atomsReadInPlace(unit: WrittenUnit, read: UnitRead): Map<Node, (boolean | null)[]> | null {
    const shown = unit.textblocks.filter(({ node }) => node.type.name !== 'paragraph' || writtenOf(node).text.trim() !== '');
    if (shown.length !== read.inlines) {
        return null;
    }
    const found = new Map<Node, (boolean | null)[]>();
    for (const [i, { node }] of shown.entries()) {
        const count = atomsIn(node, 0).length;
        if (count === 0) {
            continue;
        }
        const written = writtenOf(node);
        const places = written.atoms.length === count && written.atomText !== null ? placesInRead(written.atomText, read.texts[i] ?? '', unit.literals.map(l => l.literal)) : null;
        if (places === null) {
            return null;
        }
        const here = read.emoji.filter(e => e.inline === i);
        found.set(node, written.atoms.map(({ node: atom, at: written }) => {
            const same = here.filter(e => e.name === atom.attrs.name && e.source === atom.attrs.source);
            const at = places[written];
            return same.some(e => e.at === at) ? true : same.some(e => e.at === null) ? null : false;
        }));
    }
    return found;
}

/**
 * Where each place of `written` stands in `read`, the inline token's text
 * (`placesIn`): as it is, or — a paragraph's or a heading's with the literal
 * the save writes after it, which the parser's text still holds at its end and
 * markdown-it-attrs took — with one of `literals` read off that end.
 */
function placesInRead(written: string, read: string, literals: readonly string[]): Int32Array | null {
    const places = placesIn(written, read);
    if (places !== null) {
        return places;
    }
    const text = read.trimEnd();
    for (const literal of literals) {
        if (literal !== '' && text.endsWith(literal)) {
            const before = placesIn(written, text.slice(0, text.length - literal.length).trimEnd());
            if (before !== null) {
                return before;
            }
        }
    }
    return null;
}

/** Whether `ch` is white space the wrap may write as a line break, or the parser trims. */
function isBlank(ch: string): boolean {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Where each place of `written`, a textblock as the save writes it unwrapped,
 * stands in `read`, the text of the inline token the parser made of it: the
 * same characters, but runs of white space (the wrap writes a line break for a
 * space, a run of spaces as one; the parser trims the ends). Every other
 * character the writer adds is in `written` already, as the writer reported
 * it (`WrittenTextblock.atomText`). `null` where they differ otherwise.
 */
function placesIn(written: string, read: string): Int32Array | null {
    const places = new Int32Array(written.length + 1).fill(-1);
    let i = 0;
    let j = 0;
    while (j < read.length && isBlank(read[j])) {
        j++;
    }
    while (i < written.length) {
        if (isBlank(written[i])) {
            const run = j;
            while (j < read.length && isBlank(read[j])) {
                j++;
            }
            while (i < written.length && isBlank(written[i])) {
                places[i++] = run;
            }
            continue;
        }
        if (j < read.length && written[i] === read[j]) {
            places[i++] = j++;
            continue;
        }
        return null;
    }
    places[written.length] = j;
    return j === read.length ? places : null;
}

/**
 * Every emoji atom of the top-level blocks at `offsets` (in the document `tr`
 * started from) that would not read back as itself (`unreadEmoji`), made its
 * spelling as text with its marks, on `tr` — again until every atom left
 * reads back, as a conversion changes the text its neighbours are read in.
 * What each became, in document order: its spelling, and the text as it then
 * stands around it (`shown`: the character before and after it, where one
 * stands that is no white space — the `5` of `5:)`, the `Z` of `:)Z`).
 * One conversion for the page, right after the edit (`emojiPlugin`), for
 * the check of that edit (`writtenEdit`), and for the save (`withReadEmoji`).
 */
export function unreadEmojiAsText(tr: Transform, offsets: readonly number[]): { source: string; shown: string }[] {
    const made: { source: string; from: number; to: number; step: number }[] = [];
    // Bounded: each round makes one atom text at least, and a block holds finitely many.
    for (let changed = true; changed;) {
        changed = false;
        for (const offset of offsets) {
            const start = tr.mapping.map(offset);
            const block = tr.doc.nodeAt(start);
            if (block === null) {
                continue;
            }
            // A block whose atoms cannot be placed is left as it is: the check of the edit refuses it.
            for (const rel of (unreadEmoji(block) ?? []).reverse()) {
                const at = start + rel;
                const atom = tr.doc.nodeAt(at);
                if (atom === null || atom.type.name !== 'emoji') {
                    continue;
                }
                const source = atom.attrs.source as string;
                tr.replaceWith(at, at + 1, tr.doc.type.schema.text(source, atom.marks));
                made.push({ source, from: at, to: at + source.length, step: tr.steps.length });
                changed = true;
            }
        }
    }
    const doc = tr.doc;
    return made.map(m => {
        const later = tr.mapping.slice(m.step);
        return { source: m.source, from: later.map(m.from, 1), to: later.map(m.to, -1) };
    }).sort((a, b) => a.from - b.from).map(({ source, from, to }) => {
        const $from = doc.resolve(from);
        const before = Array.from(doc.textBetween($from.start(), from, '', '')).pop() ?? '';
        const after = Array.from(doc.textBetween(to, $from.end(), '', ''))[0] ?? '';
        const edge = (ch: string) => (/^\s?$/u.test(ch) ? '' : ch);
        return { source, shown: edge(before) + doc.textBetween(from, to, '', '') + edge(after) };
    });
}

/**
 * `block` with every emoji atom that would not read back as itself its
 * spelling as text (`unreadEmojiAsText`): what the save writes. The page has
 * already made such an atom text, at the edit that made it unreadable
 * (`emojiPlugin`), so one found here is a mismatch the page should have
 * caught, and is reported. A block whose atoms cannot be placed, which the
 * page refuses to make, is written as it is.
 */
function withReadEmoji(block: Node): Node {
    // Nothing to write otherwise, or nothing that can be told: written as it is.
    if ((unreadEmoji(block) ?? []).length === 0) {
        return block;
    }
    const tr = new Transform(block.type.schema.topNodeType.create(null, [block]));
    const made = unreadEmojiAsText(tr, [0]);
    reportUnreadEmoji(made.map(m => m.source));
    return tr.doc.firstChild as Node;
}

/** What the save reports when it writes an emoji atom as text: the page should have made it text already. */
export const UNREAD_EMOJI_SAVED = 'Markdown Extended: the save wrote emoji that would not read back as text:';

const warnUnreadEmoji = (sources: readonly string[]) => console.warn(`${UNREAD_EMOJI_SAVED} ${sources.join(' ')}`);

/** Where the save reports the atoms it wrote as text (`withReadEmoji`): the page's console. */
let reportUnreadEmoji: (sources: readonly string[]) => void = warnUnreadEmoji;

/** Report the atoms the save wrote as text to `report` from now on, or to the console again with `null`. */
export function onUnreadEmojiSaved(report: ((sources: readonly string[]) => void) | null): void {
    reportUnreadEmoji = report ?? warnUnreadEmoji;
}

/**
 * One inline node written on its own, as in the middle of a line — a note's
 * `++reference|note++`, say — by the same rules a paragraph holding it is
 * written with, the node's own marks included. Hold markers are stripped; a
 * hard break inside is `\` + newline.
 */
export function serializeInline(node: Node): string {
    return inlineMarkdown(editorSchema.nodes.paragraph.create(null, node), false).replace(HOLD_RE, '');
}

/** One editable node written by rule, with `\n` line breaks and no trailing newline. */
export function serializeNode(node: Node, options: SerializeOptions): string {
    const doc = editorSchema.topNodeType.create(null, [node]);
    return withBlockSuffix(node, blockSerializer(options).serialize(doc));
}

/**
 * Write the document back to text.
 *
 * Each top-level node contributes its `gap` and then its body: its `src` when it
 * has one, its serialization when it is an editable node whose `src` was
 * cleared, nothing when it is an injected atom (or an editable node left empty).
 * A `gap` of `null` — a node the UI inserted — is one blank line, or what the
 * parser needs to read the pair as two (`serializeLayout`). Then the
 * `tail`. A changed block is written with the document's `eol` and ends with
 * one, so a changed last line of a file that had no final newline gains one.
 * What the engine reads as syntax is escaped by the engine the page reads
 * with (`setInlineEngine`), whether it reads wiki embeds among it.
 */
export function serializeDocument(parsed: { doc: Node; eol: '\n' | '\r\n'; tail: string }, options: SerializeOptions): string {
    return serializeLayout(parsed, options).text;
}

/** Where one top-level node's text stands in the text `serializeLayout` writes. */
export interface BlockSpan {
    /** The offset of the node's body in the text: after its gap and any separator. */
    start: number;
    /**
     * The body as written — its `src`, or its serialization with the document's
     * `eol` and a final one — and `''` for a node that writes nothing (an
     * injected atom, an editable node left empty), whose `start` is where it
     * would have stood.
     */
    body: string;
}

/** The document's text and, for every top-level node in order, where its body stands in it. */
export interface SerializedLayout {
    text: string;
    blocks: BlockSpan[];
    /**
     * The seams no rung mends (`mended`), as the two nodes that meet there: the file would
     * read the second into the first (indented code under a list). One an emptied block
     * leaves is not among them: it is empty only until something is typed.
     */
    unheld: { leader: Node; follower: Node }[];
}

/**
 * `serializeDocument`, with the place of every top-level node's body in the
 * result: the one loop that decides the text, so the position mapping
 * (`positions.ts`) reads the offsets from where they are made rather than
 * counting them a second time. With `save` the save's own last resort applies:
 * an emoji atom that would not read back is written as text and reported
 * (`withReadEmoji`); the position map asks without it, for the page as it is.
 */
export function serializeLayout(parsed: { doc: Node; eol: '\n' | '\r\n'; tail: string }, options: SerializeOptions, save = true): SerializedLayout {
    return withFootnoteLabels(parsed.doc, () => layoutOf(parsed, options, save));
}

/** `serializeLayout`, with the document's footnote labels set (`withFootnoteLabels`); `holds` says whether a seam holds. */
function layoutOf(parsed: { doc: Node; eol: '\n' | '\r\n'; tail: string }, options: SerializeOptions, save: boolean, holds = seamHolds): SerializedLayout {
    const { doc, eol, tail } = parsed;
    const serializer = blockSerializer(options);
    const blocks: BlockSpan[] = [];
    const unheld: SerializedLayout['unheld'] = [];
    let out = '';
    // The last node that wrote a body: the leader of the next seam. A node that writes nothing makes no seam of its own.
    // `remarked`: its text is not the one it was read or would be written as (another marker, outdented), so the seam after it is new too.
    let prev: { node: Node; body: string; remarked: boolean } | null = null;
    const endsLine = (text: string) => text.endsWith('\n') || text.endsWith('\r');
    const lines = (text: string) => (text.match(/\n/g) ?? []).length;
    const byRule = writtenByRule;
    /** A node's text: its `src`, or its serialization with the document's `eol` and a final one. */
    // Each block as written, its unreadable emoji as text (`withReadEmoji`), made once per node.
    const asWritten = new Map<Node, Node>();
    // Each body written once: the start (`writtenStart`) and the loop ask for the same ones.
    const bodies = new Map<Node, string>();
    const bodyOf = (node: Node): string => {
        if (!byRule(node)) {
            return (node.attrs.src as string | null | undefined) ?? '';
        }
        const known = bodies.get(node);
        if (known !== undefined) {
            return known;
        }
        let written = asWritten.get(node);
        if (written === undefined) {
            written = save ? withReadEmoji(node) : node;
            asWritten.set(node, written);
        }
        const text = withBlockSuffix(written, serializer.serialize(editorSchema.topNodeType.create(null, [written])));
        const body = text === '' ? '' : text.replace(/\r?\n/g, eol) + eol;
        bodies.set(node, body);
        return body;
    };
    // The block that opens the file, and what it is written as: the one answer the verdict reads too.
    const start = writtenStart(doc, bodyOf);
    /**
     * A seam the parser does not read as two blocks, mended by the first rung
     * it does: one blank line, two, then (a list after a list of its kind) the
     * follower's own text with its items' marker changed (`remarkedList`). A
     * rung never narrows the separator. `next` is the text of the block after
     * the follower, whose list a new marker should not join. `null` where none holds.
     */
    const rung = (leader: string, lead: string, sep: string, body: string, next: () => string | null): { sep: string; body: string } | null => {
        const blank = lead + eol;
        for (const wider of [blank, blank + eol]) {
            if (lines(wider) > lines(sep) && holds(leader, wider, body)) {
                return { sep: wider, body };
            }
        }
        const otherSep = lines(sep) >= lines(blank) ? sep : blank;
        for (const remarked of remarkedList(leader, body, next)) {
            if (holds(leader, otherSep, remarked)) {
                return { sep: otherSep, body: remarked };
            }
        }
        return null;
    };
    /**
     * `rung` with the follower as it is, and only where none holds with it
     * outdented (`outdented`): the seam as it was first, then the rungs again.
     * Of the outdented forms, the first that leaves the block after it apart too
     * (`keepsNext`), else the first. `null` where nothing holds (an indented code
     * block under a list).
     */
    const mended = (leader: string, lead: string, sep: string, body: string, next: () => string | null, keepsNext: (body: string) => boolean): { sep: string; body: string } | null => {
        const asIs = rung(leader, lead, sep, body, next);
        if (asIs !== null) {
            return asIs;
        }
        let first: { sep: string; body: string } | null = null;
        for (const text of madeOnce('outdented', body, outdented)) {
            const held = holds(leader, sep, text) ? { sep, body: text } : rung(leader, lead, sep, text, next);
            if (held !== null && keepsNext(held.body)) {
                return held;
            }
            first ??= held;
        }
        return first;
    };
    /** The first node after `index` that writes a body, or `null`. */
    const nodeAfter = (index: number): Node | null => {
        for (let j = index + 1; j < doc.childCount; j++) {
            if (bodyOf(doc.child(j)) !== '') {
                return doc.child(j);
            }
        }
        return null;
    };
    /** Its body, or `null`. */
    const bodyAfter = (index: number): string | null => {
        const node = nodeAfter(index);
        return node === null ? null : bodyOf(node);
    };
    /** Whether the block at `index`, written as `body`, leaves indented code after it apart: what cannot be outdented in its turn. */
    const keepsCodeAfter = (index: number, body: string): boolean => {
        const node = nodeAfter(index);
        const text = node === null ? '' : bodyOf(node);
        return node === null || !/^(?: {4}| {0,3}\t)/.test(text)
            || holds(body, (endsLine(body) ? '' : eol) + ((node.attrs.gap as string | null | undefined) ?? eol), text);
    };
    // Whether a node between `prev` and the next body wrote nothing: the two meet where the file never had them meet.
    let skipped = false;
    doc.forEach((node, _offset, index) => {
        let body = bodyOf(node);
        if (body === '') {
            blocks.push({ start: out.length, body: '' });
            // Only a block emptied by an edit: a source node that writes nothing (an injected block) never stood in the file.
            skipped = skipped || (prev !== null && byRule(node));
            return;
        }
        let sep = '';
        let remarked = false;
        if (prev !== null) {
            const lead = endsLine(prev.body) ? '' : eol;
            const gap = node.attrs.gap as string | null | undefined;
            sep = lead + (gap === null || gap === undefined ? eol : gap);
            // A seam this write makes new is read back; one the file holds (both from their slices, the gap kept, nothing between) is not.
            const isNew = gap === null || gap === undefined || skipped || prev.remarked || byRule(prev.node) || byRule(node);
            if (isNew && !holds(prev.body, sep, body)) {
                const held = mended(prev.body, lead, sep, body, () => bodyAfter(index), written => keepsCodeAfter(index, written));
                if (held !== null) {
                    remarked = body !== held.body;
                    ({ sep, body } = held);
                } else if (!skipped) {
                    // Written as it would have been; the edit filter refuses the edit that makes it (`swallowedBlock`).
                    unheld.push({ leader: prev.node, follower: node });
                }
            }
        } else {
            sep = (node.attrs.gap as string | null | undefined) ?? '';
            if (start !== null && start.index === index && start.node !== node) {
                remarked = true;
                body = bodyOf(start.node);
            }
        }
        out += sep;
        blocks.push({ start: out.length, body });
        out += body;
        prev = { node, body, remarked };
        skipped = false;
    });
    if (tail !== '' && out !== '' && !endsLine(out)) {
        out += eol;
    }
    return { text: out + tail, blocks, unheld };
}

/**
 * Whether the host's front-matter rule, which the page's engine does not run,
 * takes the file whose text begins with `text` for one with front matter. The
 * rule decides on the file's first line alone — its `-` at the file's start,
 * then a run of them on that line, in a list item too — and closes what it
 * opens at the end of the file if nothing else does, so only that line is
 * read. The last few answers are kept, until the engine changes.
 */
function readsFrontMatter(text: string): boolean {
    // The rule reads nothing unless the file's first character is its `-` (markdown-it-front-matter's own first test).
    if (!text.startsWith('-')) {
        return false;
    }
    const line = text.split(/\r?\n/, 1)[0];
    const known = frontMatterCache.get(line);
    if (known !== undefined) {
        return known;
    }
    const reads = frontMatterEngineFor(currentInlineDefinition()).parse(line, {}).some(token => token.type === 'front_matter');
    if (frontMatterCache.size >= 16) {
        frontMatterCache.delete(frontMatterCache.keys().next().value as string);
    }
    frontMatterCache.set(line, reads);
    return reads;
}

/** What `readsFrontMatter` answered, by the first line. */
const frontMatterCache = new Map<string, boolean>();

/** Whether `node` is written by rule: an editable node an edit cleared the `src` of; else as the file spells it. */
function writtenByRule(node: Node): boolean {
    const src = node.attrs.src as string | null | undefined;
    return node.type.name !== 'front_matter' && !SOURCE_NODES.has(node.type.name) && (src === null || src === undefined);
}

/**
 * How the save starts a document (`writtenStart`): the index of its first
 * top-level block that writes a body, the node that block is written from —
 * itself, or the spelling that keeps it out of the host's front matter — and
 * whether the host would still read front matter there.
 */
interface WrittenStart {
    index: number;
    node: Node;
    frontMatter: boolean;
}

/**
 * How the save starts `doc`, a block written as `bodyOf` writes it (the
 * save's writer, or the verdict's: the same rules): the one place the save
 * (`serializeLayout`) and its verdict (`unwritableInNote`, `unitBefore`,
 * `frontMatterTakeover`) learn which block opens the file and what it is
 * written as. `null` for a document that opens with its front matter, or
 * writes nothing.
 *
 * The host's front-matter rule, which only the host's engine runs, decides on
 * the file's first line and runs inside a list item at that line too: a `-`
 * list whose first item's text has `---` after its first character
 * (`- x---`), or a `---` rule, would open front matter that runs to the end of
 * the file. Only such a block, written by rule, or one kept as the file
 * spells it whose text opens with `-`, can put the rule's `-` first; a list is
 * judged by its first item alone, as the rule is. A list or rule that would be
 * read so is written with another bullet — one the list after it does not
 * open with, so the seam after it holds — or the rule with `***`, `___`, each
 * only where the engine reads the block so written back as the same block
 * (`readsAsBlock`); where none does, as it is, and the edit filter refuses
 * the edit (`frontMatterTakeover`).
 */
function writtenStart(doc: Node, bodyOf: (node: Node) => string): WrittenStart | null {
    for (let index = 0; index < doc.childCount; index++) {
        const node = doc.child(index);
        if (node.type.name === 'front_matter') {
            return null;
        }
        // Only a paragraph, or a block kept as spelled, can write nothing: an emptied one, an injected block.
        if ((node.type.name === 'paragraph' || !writtenByRule(node)) && bodyOf(node) === '') {
            continue;
        }
        const lead = (node.attrs.gap as string | null | undefined) ?? '';
        if (!writtenByRule(node)) {
            return { index, node, frontMatter: readsFrontMatter(lead + bodyOf(node)) };
        }
        const list = node.type.name === 'bullet_list';
        if (!list && node.type.name !== 'horizontal_rule') {
            return { index, node, frontMatter: false };
        }
        const firstLine = (n: Node) => bodyOf(list && n.childCount > 1 ? n.copy(n.content.cut(0, (n.firstChild as Node).nodeSize)) : n);
        if (!readsFrontMatter(lead + firstLine(node))) {
            return { index, node, frontMatter: false };
        }
        let variants: Node[];
        if (list) {
            let after: string | undefined;
            for (let j = index + 1; j < doc.childCount && after === undefined; j++) {
                const body = bodyOf(doc.child(j));
                after = body === '' ? undefined : listMarkerOf(body, false)?.marker ?? '';
            }
            const bullets = ['*', '+'].sort((a, b) => Number(a === after) - Number(b === after));
            variants = bullets.map(bullet => respelledBlock(node, 'bullet', bullet));
        } else {
            variants = ['***', '___'].map(markup => respelledBlock(node, 'markup', markup));
        }
        // Remembered by the respelled node (`respelledBlock`): a list the edit left alone is not written whole again to ask.
        const holds = (variant: Node): boolean => {
            let known = keptOut.get(variant);
            if (known === undefined) {
                known = !readsFrontMatter(lead + firstLine(variant)) && readsAsBlock(variant, bodyOf(variant));
                keptOut.set(variant, known);
            }
            return known;
        };
        const kept = variants.find(holds);
        return kept === undefined ? { index, node, frontMatter: true } : { index, node: kept, frontMatter: false };
    }
    return null;
}

/**
 * `node` with its attribute `name` set to `value` — another bullet, another
 * rule — made once per node and spelling, so a block an edit left alone is
 * the same respelled node from one transaction to the next, its parts and its
 * read remembered (`unitsOf`, `readsAsBlock`).
 */
function respelledBlock(node: Node, name: 'bullet' | 'markup', value: string): Node {
    let made = respellings.get(node);
    if (made === undefined) {
        made = new Map();
        respellings.set(node, made);
    }
    const key = `${name}=${value}`;
    let variant = made.get(key);
    if (variant === undefined) {
        variant = node.type.create({ ...node.attrs, [name]: value }, node.content, node.marks);
        made.set(key, variant);
    }
    return variant;
}

/** Whether a respelled opening block keeps out of front matter and reads back as the same block (`writtenStart`), by the respelled node; forgotten with the parts. */
let keptOut = new WeakMap<Node, boolean>();

/** What `respelledBlock` made, by the node. */
const respellings = new WeakMap<Node, Map<string, Node>>();

/**
 * Whether the engine reads `body`, `node` as written, as one block of the same
 * shape: its type, and every block in it by type, in order — a list's items
 * and what each holds, a rule among them too. What a respelled first block is
 * held to (`writtenStart`): `* ***` is a rule, not an item.
 */
function readsAsBlock(node: Node, body: string): boolean {
    // An empty paragraph is written as nothing and read as nothing, as everywhere in the comparison (`holdsWhatIsRead`).
    const shape = (n: Node): string => {
        if (n.isTextblock || n.isLeaf) {
            return n.type.name;
        }
        const children: string[] = [];
        n.forEach(child => {
            if (!child.isTextblock || holdsWhatIsRead(child)) {
                children.push(shape(child));
            }
        });
        return `${n.type.name}(${children.join(',')})`;
    };
    const read = comparisonDoc(body.replace(/\r?\n$/, ''));
    return read.childCount === 1 && shape(read.child(0)) === shape(node);
}

/** A block as the verdict writes it, as the save does but for the document's line ending: its `src`, or its serialization and a final line end. */
function verdictBody(node: Node): string {
    if (!writtenByRule(node)) {
        return (node.attrs.src as string | null | undefined) ?? '';
    }
    const text = withBlockSuffix(node, currentWriter().serialize(editorSchema.topNodeType.create(null, [node])));
    return text === '' ? '' : `${text.replace(/\r\n?/g, '\n')}\n`;
}

/** What `writtenStart` answered for a document, with the verdict's writer. */
let startCache = new WeakMap<Node, WrittenStart | null>();

/** `writtenStart` of `doc` with the verdict's writer, remembered by the document. */
function verdictStart(doc: Node): WrittenStart | null {
    let start = startCache.get(doc);
    if (start === undefined) {
        start = writtenStart(doc, verdictBody);
        startCache.set(doc, start);
    }
    return start;
}

/**
 * The node the save writes `node`, the top-level block of `doc` at `offset`,
 * from (`writtenStart`): what the verdict reads. Told by where it stands, not
 * by which object it is — a block the edit filter writes may be a copy — and,
 * where the opening block is respelled, `node` is given the same spelling.
 */
function asWrittenIn(doc: Node, node: Node, offset: number): Node {
    if (doc.firstChild === null || doc.firstChild.type.name === 'front_matter' || offset >= doc.content.size) {
        return node;
    }
    const start = verdictStart(doc);
    if (start === null || doc.resolve(offset).index(0) !== start.index || start.node === doc.child(start.index)) {
        return node;
    }
    // The respelled node itself where `node` is the very block it was made from, so its parts are remembered (`unitsOf`).
    if (node === doc.child(start.index)) {
        return start.node;
    }
    if (node.type !== start.node.type) {
        return node;
    }
    let copy = respelledCopies.get(node);
    if (copy?.of !== start.node) {
        copy = { of: start.node, node: node.type.create({ ...node.attrs, bullet: start.node.attrs.bullet, markup: start.node.attrs.markup }, node.content, node.marks) };
        respelledCopies.set(node, copy);
    }
    return copy.node;
}

/** A copy of a block the edit filter writes, given the respelling of the opening block it stands for (`asWrittenIn`), by the block. */
const respelledCopies = new WeakMap<Node, { of: Node; node: Node }>();

/**
 * Why an edit is refused after which the host would read the start of the
 * file as front matter the page does not show — a source block the edit left
 * at the file's start, say a rule's `---` after the front matter above it was
 * deleted, or a first block no other spelling keeps out of it
 * (`writtenStart`) — or `null`. With `before`, the document the edit
 * started from, asked only where the blocks up to the one that opened it are
 * not the very ones they were: an edit that left them reads as it did.
 */
export function frontMatterTakeover(doc: Node, before?: Node): string | null {
    const was = before === undefined ? undefined : verdictStart(before);
    // A document that wrote nothing has no opening block to keep: any of its blocks may open the file now.
    if (before !== undefined && was !== undefined && (was !== null || before.firstChild?.type.name === 'front_matter')) {
        const keep = was === null ? 1 : was.index + 1;
        let same = 0;
        while (same < keep && same < doc.childCount && same < before.childCount && doc.child(same) === before.child(same)) {
            same++;
        }
        if (same === keep) {
            return null;
        }
    }
    return verdictStart(doc)?.frontMatter === true ? causeReason({ kind: 'block', noun: 'front matter' }) : null;
}

/** The blocks that take what follows them, indented far enough, into themselves: a list, a box, a footnote entry, or source text that may be one. */
const TAKES_INDENTED: ReadonlySet<string> = new Set(['bullet_list', 'ordered_list', 'admonition', 'footnote_entry', 'raw_block']);

/** The blocks written whole by rule with the blocks they hold, each of which the read-back reads on its own (`wrapperUnits`). */
const WRITTEN_WHOLE: ReadonlySet<string> = new Set(['blockquote', 'footnote_entry', ...WRAPPER_NODES]);

/** Whether `node` is code by its indentation alone, as `code_block` writes it. */
function isIndentedCode(node: Node): boolean {
    return node.type.name === 'code_block' && String(node.attrs.markup ?? DEFAULT_FENCE) === '' && node.textContent.trim() !== '';
}

/**
 * `node`, a list written by rule, with its last item alone, numbered as it is:
 * what a block after the list can be read into, without writing and
 * reading the hundreds of items before it at every key. Any other block as it is.
 */
function lastItemAlone(node: Node): Node {
    if (!isList(node) || !writtenByRule(node) || node.childCount < 2) {
        return node;
    }
    const attrs = node.type.name === 'ordered_list' ? { ...node.attrs, order: Number(node.attrs.order ?? 1) + node.childCount - 1 } : node.attrs;
    return node.type.create(attrs, node.child(node.childCount - 1), node.marks);
}

/** Whether a top-level block's text begins with an indentation: the file's, or indented code's. */
function writesIndented(node: Node): boolean {
    return writtenByRule(node) ? isIndentedCode(node) : /^[ \t]/.test((node.attrs.src as string | null | undefined) ?? '');
}

/**
 * The seams of `doc` that nothing mends (`SerializedLayout.unheld`), read from
 * the runs of blocks they depend on alone: a block and the indented ones after
 * it, each of which may be outdented and so reach the next. Only runs
 * with a pair `concerns` names are read.
 */
function unheldSeams(doc: Node, concerns: (leader: Node, follower: Node) => boolean): SerializedLayout['unheld'] {
    const runs: Node[][] = [];
    doc.forEach(node => {
        // A node of the file that writes nothing (an injected block) stands between no two others.
        if (!writtenByRule(node) && (node.attrs.src ?? '') === '') {
            return;
        }
        if (runs.length > 0 && writesIndented(node)) {
            runs[runs.length - 1].push(node);
        } else {
            runs.push([node]);
        }
    });
    const unheld: SerializedLayout['unheld'] = [];
    for (const run of runs) {
        if (!run.some((node, i) => i > 0 && TAKES_INDENTED.has(run[i - 1].type.name) && concerns(run[i - 1], node))) {
            continue;
        }
        const leader = lastItemAlone(run[0]);
        const part = doc.type.create(null, [leader, ...run.slice(1)]);
        const found = withFootnoteLabels(doc, () => layoutOf({ doc: part, eol: '\n', tail: '' }, writeOptions, false, (before, separator, text) => seamHolds(before, separator, headOf(text)))).unheld;
        unheld.push(...found.filter(seam => TAKES_INDENTED.has(seam.leader.type.name)).map(seam => (seam.leader === leader ? { ...seam, leader: run[0] } : seam)));
    }
    return unheld;
}

/**
 * Why an edit is refused after which the save would put a block into the one
 * before it, whose text its indentation reaches, with no way to write the two
 * apart (`unheldSeams`) — or `null`: indented code after a list whose markers
 * the save writes narrower than the file had them (`*    a` as `* a`, #244), or
 * after one it had to outdent, which no part's own read sees. In a quote, a
 * container or an admonition, written whole by rule, the list and the code
 * are read as a pair. A seam that did not hold in `before`, the document the edit
 * started from, is not the edit's.
 */
export function swallowedBlock(doc: Node, before: Node): Said | null {
    // Each block of the document before with the one it stood after: the pairs this edit did not make.
    const stood = new Map<Node, Node | null>();
    before.forEach((node, _offset, index) => stood.set(node, index === 0 ? null : before.child(index - 1)));
    let swallowed = false;
    doc.forEach(node => {
        if (!WRITTEN_WHOLE.has(node.type.name) || !writtenByRule(node) || stood.has(node)) {
            return;
        }
        node.forEach((child, _offset, k) => {
            swallowed ||= k > 0 && isIndentedCode(child) && isList(node.child(k - 1))
                && !withFootnoteLabels(doc, () => seamHolds(verdictBody(lastItemAlone(node.child(k - 1))), '\n', verdictBody(child)));
        });
    });
    if (!swallowed) {
        const unheld = unheldSeams(doc, (leader, follower) => stood.get(follower) !== leader);
        if (unheld.length > 0) {
            const had = unheldSeams(before, () => true);
            swallowed = unheld.some(seam => !had.some(h => h.leader === seam.leader && h.follower === seam.follower));
        }
    }
    return swallowed ? causeReason({ kind: 'moved', noun: '' }) : null;
}
