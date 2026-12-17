import { Mark, Node } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';
import { ReplaceStep } from 'prosemirror-transform';
import type { Transform } from 'prosemirror-transform';
import { MarkdownIt, StateBase, Token } from '../@types/markdown-it';
import { UrlMatcher, bareUrlAt } from '../syntax/linkify';
import { ruleOf } from './footnoteEngine';

/**
 * A web address as the file spells it (#231).
 *
 * The parser shows the links it reads by itself — a bare `https://…`, an
 * `<…>` — with their address made readable (`normalizeLinkText`:
 * `https://x.de/a%20b` is the text `https://x.de/a b`), and gives neither that
 * text nor the `href` as the source wrote it. The editor's engines record it
 * (`useAddressSources`), the link mark carries it where it is not the text
 * (`AddressSource`, the mark's `source`), and what the save writes and what
 * the check of an edit compares is the address as written.
 */

/** What an address link shows and what the file writes for it, where the two differ. It holds while the link's text is `shown`. */
export interface AddressSource {
    shown: string;
    written: string;
}

/** Between an address made readable and the address as written, while a rule holds the two as one text. A source never holds it: markdown-it reads it as U+FFFD. */
const AS_WRITTEN = '\u0000';

/** The schemes markdown-it reads an address with that its text leaves out: a mail address', a `www.…`'s where an extension has linkify read one. */
const READ_WITH = ['mailto:', 'http://'];

/** Each of `tokens` with its text made readable alone again, and for an address what the source wrote, where that differs, in the `meta` of its link. */
function takeSources(tokens: readonly Token[], from = 0): void {
    for (let i = from; i < tokens.length; i++) {
        const text = tokens[i];
        const at = text.content.indexOf(AS_WRITTEN);
        if (at < 0) {
            continue;
        }
        const shown = text.content.slice(0, at);
        const raw = text.content.slice(at + 1);
        text.content = shown;
        const without = READ_WITH.find(scheme => raw.toLowerCase().startsWith(scheme) && !shown.toLowerCase().startsWith(scheme)) ?? '';
        const written = raw.slice(without.length);
        const open = tokens[i - 1] as Token | undefined;
        if (written !== shown && open?.type === 'link_open' && open.info === 'auto') {
            open.meta = { ...(open.meta as object | null), address: { shown, written } satisfies AddressSource };
        }
    }
}

/**
 * Make `md` record how the source spells each address it reads as a link by
 * itself, where that is not the text it shows (`meta.address` of the
 * `link_open`, `addressSourceOf`). Its rules pass each such address through
 * `normalizeLinkText`; while one of them runs, and only then — another
 * extension's rule may call it too — the address goes along with the text
 * there, and is taken off it as the rule ends. Installed last on both of the
 * editor's engines.
 */
export function useAddressSources(md: MarkdownIt): void {
    const withSources = <A extends unknown[]>(rule: (...args: A) => unknown) => (...args: A): unknown => {
        const readable = md.normalizeLinkText;
        md.normalizeLinkText = url => {
            const shown = readable.call(md, url);
            return shown === url ? shown : shown + AS_WRITTEN + url;
        };
        try {
            return rule(...args);
        } finally {
            md.normalizeLinkText = readable;
        }
    };
    for (const name of ['linkify', 'autolink']) {
        const rule = ruleOf(md.inline.ruler, name);
        if (rule !== undefined) {
            const recorded = withSources(rule);
            md.inline.ruler.at(name, ((state: StateBase, silent: boolean) => {
                const first = state.tokens.length;
                const found = recorded(state, silent) === true;
                takeSources(state.tokens, first);
                return found;
            }) as never);
        }
    }
    const rule = ruleOf(md.core.ruler, 'linkify');
    if (rule !== undefined) {
        const recorded = withSources(rule);
        md.core.ruler.at('linkify', (state: StateBase) => {
            recorded(state);
            state.tokens.forEach(token => takeSources(token.type === 'inline' ? token.children ?? [] : []));
        });
    }
}

/** How the source writes the address of `open`, a `link_open`, where it is not the text shown (`useAddressSources`). */
export function addressSourceOf(open: Token): AddressSource | null {
    return (open.meta as { address?: AddressSource } | null)?.address ?? null;
}

/** The mark of an address the parser reads as a link by itself, bare (`linkify`) or in `<…>` (`autolink`), if `marks` hold one. */
export function addressMarkOf(marks: readonly Mark[]): Mark | null {
    return marks.find(m => m.type.name === 'link' && m.attrs.markup !== null) ?? null;
}

/** The text of `node` as the file writes it: an address as it is spelled there (`AddressSource`), any other text as it is. */
export function textAsWritten(node: Node): string {
    const text = node.text ?? '';
    const source = (addressMarkOf(node.marks)?.attrs.source ?? null) as AddressSource | null;
    return source !== null && source.shown === text ? source.written : text;
}

/**
 * An address in a text as it is typed: where it stands, what the parser gives
 * as its `href` (`''` for a `www.…`, which it reads as text), and whether it is
 * read while the inline rules run (`http://…`) or after them (`//…`, a mail
 * address, `www.…`), when emphasis has taken its delimiters.
 */
export interface TypedAddress {
    from: number;
    to: number;
    href: string;
    early: boolean;
}

/** What every text holding an address holds. */
export const ADDRESS_PRETEST = /\/\/|@|www\./i;

/** A `www.…`: up to white space or `<`, `>`, without the punctuation at its end. */
const WWW = /(?<![^\s([{"'>])www\.[^\s<>]*[^\s<>.,;:!?'")\]}*_~=]/gi;

/** The `www.…` addresses in `text`: text to the parser, in which a delimiter still must not be read. */
export function wwwIn(text: string): TypedAddress[] {
    return [...text.matchAll(WWW)].map(m => ({ from: m.index, to: m.index + m[0].length, href: '', early: false }));
}

/** linkify-it, as far as an address is asked of it. */
interface Linkifier extends UrlMatcher {
    match(text: string): { index: number; lastIndex: number; url: string; schema: string }[] | null;
}

/**
 * The addresses in `text` as `md` would read them if no other syntax took a
 * character of them: linkify-it's own answer, for a `scheme://` from where
 * markdown-it's inline rule starts it (`bareUrlAt`), for the others from its
 * core rule; and each `www.…`, no link with the preview's settings (`WWW`).
 * Whether the parser reads one so where it is written is asked of it there.
 */
export function addressesIn(md: MarkdownIt, text: string): TypedAddress[] {
    if (!md.options.linkify || !ADDRESS_PRETEST.test(text)) {
        return [];
    }
    const linkify = md.linkify as unknown as Linkifier;
    const found: TypedAddress[] = [];
    const free = (from: number, to: number) => !found.some(a => a.from < to && a.to > from);
    const add = (from: number, to: number, url: string, early: boolean) => {
        const href = md.normalizeLink(url);
        if (md.validateLink(href) && free(from, to)) {
            found.push({ from, to, href, early });
        }
    };
    for (let colon = text.indexOf('://'); colon >= 0; colon = text.indexOf('://', colon + 3)) {
        const before = found[found.length - 1] as TypedAddress | undefined;
        if (before !== undefined && before.to > colon) {
            continue;
        }
        const read = bareUrlAt(linkify, text, colon, 0, text.length, url => md.validateLink(md.normalizeLink(url)));
        if (read !== null) {
            add(read[0], read[1], text.slice(read[0], read[1]), true);
        }
    }
    // A text of `scheme://` addresses alone holds nothing for the core rule.
    for (const link of /@|(?<!:)\/\//.test(text) ? linkify.match(text) ?? [] : []) {
        if (link.schema === '' || link.schema === '//' || link.schema === 'mailto:') {
            add(link.index, link.lastIndex, link.url, false);
        }
    }
    found.push(...wwwIn(text).filter(a => free(a.from, a.to)));
    return found.sort((a, b) => a.from - b.from);
}

/** How an address is spelled in the file and shown on the page, piece by piece: the two texts of each, in order. */
type Pieces = [written: string, shown: string][];

/** markdown-it's URL library, which the project's declaration leaves out. */
interface UrlLibrary {
    mdurl: { decode: { (text: string, keep?: string): string; defaultChars: string } };
}

/**
 * `source` in pieces that say which part of what is written each part of what
 * is shown stands for: the host as one (it may be spelled in punycode), an
 * escaped character (`%C3%A4`) as one, every other character by itself.
 * `null` where the two do not go together so.
 */
function piecesOf(md: MarkdownIt, { written, shown }: AddressSource): Pieces | null {
    const { decode } = (md.utils as unknown as { lib: UrlLibrary }).lib.mdurl;
    const host = /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*/i;
    const heads = [host.exec(written)?.[0] ?? '', host.exec(shown)?.[0] ?? ''];
    const pieces: Pieces = heads[0] === '' ? [] : [[heads[0], heads[1]]];
    let [i, j] = heads.map(h => h.length);
    while (i < written.length) {
        const first = /^%([0-9a-f])[0-9a-f]/i.exec(written.slice(i, i + 3));
        const lead = first === null ? 0 : parseInt(first[1], 16);
        const bytes = lead < 0xc ? 1 : lead < 0xe ? 2 : lead === 0xe ? 3 : 4;
        const escaped = written.slice(i, i + 3 * bytes);
        const readable = first === null ? '' : decode(escaped, `${decode.defaultChars}%`);
        // Shown as it is written too: an escape the engine leaves (`%25`), or one typed since.
        const piece: [string, string] = readable !== '' && shown.startsWith(readable, j) ? [escaped, readable] : [written[i], written[i]];
        if (!shown.startsWith(piece[1], j)) {
            return null;
        }
        pieces.push(piece);
        i += piece[0].length;
        j += piece[1].length;
    }
    return j === shown.length ? pieces : null;
}

/**
 * The pieces of `shown`, what an edit made of the text of the address `source`:
 * what is left of it at its start and its end is written as it was, what the
 * edit put in as it was typed.
 */
function piecesAfterEdit(md: MarkdownIt, source: AddressSource | null, shown: string): Pieces {
    const typed = (text: string): Pieces => [...text].map(ch => [ch, ch]);
    const old = source === null ? null : piecesOf(md, source);
    if (old === null) {
        return typed(shown);
    }
    const head: Pieces = [];
    let from = 0;
    while (head.length < old.length && shown.startsWith(old[head.length][1], from)) {
        from += old[head.length][1].length;
        head.push(old[head.length]);
    }
    const tail: Pieces = [];
    let to = shown.length;
    while (tail.length < old.length - head.length) {
        const piece = old[old.length - 1 - tail.length];
        if (to - piece[1].length < from || !shown.slice(0, to).endsWith(piece[1])) {
            break;
        }
        to -= piece[1].length;
        tail.unshift(piece);
    }
    return [...head, ...typed(shown.slice(from, to)), ...tail];
}

/**
 * Where the address that starts `text` ends, by linkify-it: what the parser
 * would read there bare; 0 where none starts it. `angled`: an address in
 * `<…>`, which may be one linkify knows nothing of — another scheme
 * (`vscode://…`, `tel:…`), a mail address at any host; what it cannot answer
 * ends before the punctuation at its end.
 */
function addressEnd(md: MarkdownIt, text: string, angled: boolean): number {
    const linkify = md.linkify as unknown as Linkifier;
    const read = (prefix: string, from: number) => Math.max(0, (linkify.matchAtStart(prefix + text.slice(from))?.url.length ?? 0) - prefix.length + from);
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text)?.[1];
    const mail = scheme === undefined && /^[^\s<>:/]*@/.test(text);
    const first = scheme === undefined ? linkify.match(text)?.[0] : undefined;
    const end = scheme !== undefined ? read('', 0) : first?.index === 0 ? first.lastIndex : 0;
    if (end > 0 || !angled) {
        return end;
    }
    const other = mail ? read('mailto:', 0) : scheme !== undefined ? read('http', scheme.length) : 0;
    return other > 0 || mail ? other : /^[a-z][a-z0-9+.-]{1,31}:[^\s<>]*[^\s<>.,;:!?)\]]/i.exec(text)?.[0].length ?? 0;
}

interface Range {
    from: number;
    to: number;
}

/** A link on the page: where its text stands, its mark, that text, and what follows it under the same marks up to white space. */
interface PageLink extends Range {
    mark: Mark;
    text: string;
    after: string;
}

/**
 * The links of `textblock`, whose content starts at `start`. Two parts of one
 * address with text between them that an edit (`changed`) put there without the
 * link — a paste into its middle — are one.
 */
function linksIn(md: MarkdownIt, textblock: Node, start: number, changed: readonly Range[]): PageLink[] {
    const found: PageLink[] = [];
    // The link being read on, the marks beside it, and the text since its end.
    let last: { link: PageLink; beside: readonly Mark[]; gap: string } | null = null;
    textblock.forEach((child, offset) => {
        const from = start + offset;
        const to = from + child.nodeSize;
        const mark = child.isText ? child.marks.find(m => m.type.name === 'link') ?? null : null;
        const text = child.text ?? '';
        if (mark === null) {
            if (last !== null && child.isText && last.gap === '' && Mark.sameSet(child.marks, last.beside)) {
                last.link.after = /^\S*/.exec(text)?.[0] ?? '';
                last = changed.some(c => c.from <= from && c.to >= to) ? { ...last, gap: text } : null;
            } else {
                last = null;
            }
            return;
        }
        if (last !== null && mark.eq(last.link.mark) && (last.gap === '' || (!showsItsAddress(md, mark, last.link.text) && !showsItsAddress(md, mark, text)))) {
            Object.assign(last.link, { to, text: last.link.text + last.gap + text, after: '' });
            last = { link: last.link, beside: child.marks.filter(m => m !== mark), gap: '' };
            return;
        }
        const link = { from, to, mark, text, after: '' };
        found.push(link);
        last = { link, beside: child.marks.filter(m => m !== mark), gap: '' };
    });
    return found;
}

/** Whether `text` is the address the link `mark` leads to, as the file spells it or as the parser shows it. */
function showsItsAddress(md: MarkdownIt, mark: Mark, text: string): boolean {
    const { href, source } = mark.attrs as { href: string; source: AddressSource | null };
    return source !== null ? source.shown === text : ['', 'mailto:', 'http://'].some(scheme => md.normalizeLink(scheme + text) === href);
}

/**
 * An edit as the addresses are asked about it: the ranges it changed, in the
 * document after it, the document before it with the way back there, and the
 * text typed last (`typedOn`), right after an address where it starts there.
 */
export interface AddressEdit {
    changed: readonly Range[];
    before: Node;
    back: (pos: number) => number;
    typed: Range | null;
}

/** Whether the link at `link` was one whose text is its address before `edit`. */
function wasAddress(md: MarkdownIt, link: PageLink, { before, back }: AddressEdit): boolean {
    return [link.from, link.to].some(pos => {
        const $pos = before.resolve(Math.max(0, Math.min(before.content.size, back(pos))));
        return $pos.parent.inlineContent
            && linksIn(md, $pos.parent, $pos.start(), []).some(l => l.mark.eq(link.mark) && l.from <= $pos.pos && l.to >= $pos.pos && showsItsAddress(md, l.mark, l.text));
    });
}

/** A host or a mail address alone: a `-` typed after it starts a word beside it (`https://example.com-Seite`), not another host. */
const HOST_ALONE = /^(?:(?:[a-z][a-z0-9+.-]*:)?\/\/)?[^/?#]*$/i;

/**
 * The text of a link whose text is its address is that address, so an edit of
 * the one is an edit of the other (#231): where `edit` changed it, the link
 * leads to what its text now says; one cut by a space ends there, and a link
 * the parser read by itself whose text is no address any more is none. And an
 * address typed on at its end grows as it would have when typed, by the text
 * typed there alone (`edit.typed`: a full stop stays outside until more is
 * typed after it, `.html`) — never by text that stood after it before, which a
 * deletion, a join or a paste brought against it or which is typed on itself
 * (`<https://example.com>-Seite`). A `[text](address)` whose text was its
 * address is one of them as long as it stays one. The steps are added to
 * `tr`; they set marks and move no position. Whether there was one to change.
 */
export function followAddresses(md: MarkdownIt, tr: Transform, edit: AddressEdit): boolean {
    const { changed, typed } = edit;
    const blocks = new Map<number, Node>();
    const size = tr.doc.content.size;
    for (const { from, to } of changed) {
        tr.doc.nodesBetween(Math.max(0, from), Math.min(size, to), (node, pos) => {
            if (node.inlineContent) {
                blocks.set(pos + 1, node);
            }
            return true;
        });
    }
    const before = tr.steps.length;
    blocks.forEach((block, start) => {
        for (const link of linksIn(md, block, start, changed)) {
            const { from, to, mark, text, after } = link;
            const whole = showsItsAddress(md, mark, text);
            const explicit = mark.attrs.markup === null;
            const tail = typed?.from === to ? after.slice(0, typed.to - to) : '';
            if (whole ? tail === '' || (tail.startsWith('-') && HOST_ALONE.test(text))
                : !changed.some(c => c.from <= to && c.to >= from) || (explicit && !wasAddress(md, link, edit))) {
                continue;
            }
            const pieces = piecesAfterEdit(md, mark.attrs.source as AddressSource | null, text);
            const spelled = pieces.map(([written]) => written).join('');
            const angled = mark.attrs.markup !== 'linkify';
            let end = addressEnd(md, spelled + tail, angled);
            if (whole && end === 0 && !/[\p{L}\p{N}]/u.test(tail)) {
                // Punctuation alone: more of the address may be typed after it (`https://example.com_`).
                continue;
            }
            if (angled && end > 0) {
                // An address in `<…>` or `[…](…)` may hold at its end what linkify would leave out.
                end = Math.max(end, whole ? spelled.length : /^[^\s<>]*/.exec(spelled)?.[0].length ?? 0);
            }
            if (explicit && end < spelled.length) {
                // A text of its own: `[…](…)` stays the link it was.
                continue;
            }
            let written = '';
            let shown = '';
            for (const piece of [...pieces, ...[...tail].map((ch): [string, string] => [ch, ch])]) {
                if (written.length + piece[0].length > end) {
                    break;
                }
                written += piece[0];
                shown += piece[1];
            }
            if (whole && shown === text) {
                continue;
            }
            tr.removeMark(from, to, mark);
            const href = md.normalizeLink(/^[a-z][a-z0-9+.-]*:|^\/\//i.test(written) ? written : `mailto:${written}`);
            if (written !== '' && md.validateLink(href)) {
                tr.addMark(from, from + shown.length, mark.type.create({ ...mark.attrs, href, source: written === shown ? null : { shown, written } satisfies AddressSource }));
            }
        }
    });
    return tr.steps.length > before;
}

/**
 * For the page's document, the text typed last, character after character with
 * no other edit between, that is in no link yet: right after an address, what
 * its next character may take in with it (`.h`). By the document, so that the check of an edit, which is given a transaction
 * alone, reads what the page's plugin will.
 */
const typedOn = new WeakMap<Node, Range>();

/** The text typed last in `doc`, the page's after an edit, as the next edit finds it. */
export function keepTypedOn(doc: Node, typed: Range | null): void {
    const $from = typed === null ? null : doc.resolve(typed.from);
    const text = typed === null ? '' : doc.textBetween(typed.from, typed.to, '\n', '￼');
    if (typed === null || $from === null || text === '' || /\s/.test(text)) {
        return;
    }
    // What the link has grown by is its own now.
    let { from } = typed;
    while (from < typed.to && doc.rangeHasMark(from, from + 1, doc.type.schema.marks.link)) {
        from++;
    }
    if (from < typed.to) {
        typedOn.set(doc, { from, to: typed.to });
    }
}

/** What the keyboard is about to put into a document, by the document: the range it replaces and the text. */
const textInput = new WeakMap<Node, Range & { text: string }>();

/**
 * Say that `text` is typed over `[from, to)` of `doc`, before the edit that
 * puts it in: the page's text input does (`typedTextPlugin`, the notes' own
 * `beforeinput`), and nothing else. An edit is typing only where this was
 * said, or by an input method — so whatever else puts plain text in, a verb, a
 * paste, one still to be written, never makes an address longer.
 */
export function textTyped(doc: Node, from: number, to: number, text: string): void {
    textInput.set(doc, { from, to, text });
}

/** The one step of `tr` that types or takes text out, in one textblock: the range it replaced, and how much text it put in. */
function typingStep(tr: Transaction): (Range & { length: number }) | null {
    const step = tr.steps[0];
    if (tr.steps.length !== 1 || !(step instanceof ReplaceStep) || step.slice.openStart > 0 || step.slice.openEnd > 0) {
        return null;
    }
    const { from, to, slice: { content } } = step;
    if (content.size === 0) {
        return { from, to, length: 0 };
    }
    const input = textInput.get(tr.before);
    const typed = input !== undefined && input.from === from && input.to === to && input.text === content.textBetween(0, content.size) && input.text.length === content.size;
    return typed || tr.getMeta('composition') !== undefined ? { from, to, length: content.size } : null;
}

/**
 * The text typed last once `transactions` are applied, one after the other, the
 * first to `typedOn`'s document: what was, with what is typed into it or
 * deleted from it, or what is typed elsewhere now (`textTyped`). Any other edit ends it;
 * `repair` says which transactions are no edit.
 */
export function typedAfter(transactions: readonly Transaction[], repair: (tr: Transaction) => boolean): Range | null {
    let typed = typedOn.get(transactions[0].before) ?? null;
    for (const tr of transactions) {
        if (!tr.docChanged) {
            continue;
        }
        const step = repair(tr) ? null : typingStep(tr);
        if (repair(tr)) {
            typed = typed && { from: tr.mapping.map(typed.from, -1), to: tr.mapping.map(typed.to, 1) };
        } else if (step !== null && typed !== null && step.from >= typed.from && step.to <= typed.to) {
            typed = { from: typed.from, to: typed.to + step.length - (step.to - step.from) };
        } else {
            typed = step !== null && step.length > 0 ? { from: step.from, to: step.from + step.length } : null;
        }
    }
    return typed;
}
