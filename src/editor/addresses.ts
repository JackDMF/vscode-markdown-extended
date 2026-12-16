import { Mark, Node } from 'prosemirror-model';
import type { Transform } from 'prosemirror-transform';
import { MarkdownIt, StateBase, Token } from '../@types/markdown-it';
import { UrlMatcher, bareUrlAt } from '../syntax/linkify';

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

/** Between an address made readable and the address as written, while the engine's rules hold the two as one text. A source never holds it: markdown-it reads it as U+FFFD. */
const AS_WRITTEN = '\u0000';

/** Each address link of `tokens` with its text made readable alone again, and what the source wrote in its `meta` where that differs. */
function takeSources(tokens: readonly Token[]): void {
    tokens.forEach((token, i) => {
        const text = token.type === 'link_open' && token.info === 'auto' ? tokens[i + 1] as Token | undefined : undefined;
        const at = text?.type === 'text' ? text.content.indexOf(AS_WRITTEN) : -1;
        if (text !== undefined && at >= 0) {
            const shown = text.content.slice(0, at);
            const raw = text.content.slice(at + 1);
            // A mail address is handed over with the scheme linkify reads it with.
            const written = /^mailto:/i.test(raw) && !/^mailto:/i.test(shown) ? raw.slice('mailto:'.length) : raw;
            text.content = shown;
            if (written !== shown) {
                token.meta = { ...(token.meta as object | null), address: { shown, written } satisfies AddressSource };
            }
        }
    });
}

/**
 * Make `md` record how the source spells each address it reads as a link by
 * itself, where that is not the text it shows (`meta.address` of the
 * `link_open`, `addressSourceOf`). Its rules pass each such address through
 * `normalizeLinkText` and nothing else does, so the address goes along with the
 * text there and is taken off it right after the inline rules, and after the
 * core rule that reads mail addresses and `//…`. Installed last on both of the
 * editor's engines, so that no rule sees a text with the address in it.
 */
export function useAddressSources(md: MarkdownIt): void {
    const readable = md.normalizeLinkText.bind(md);
    md.normalizeLinkText = url => {
        const shown = readable(url);
        return shown === url ? shown : shown + AS_WRITTEN + url;
    };
    md.inline.ruler2.before('balance_pairs', 'mep_address_source', ((state: StateBase) => {
        takeSources(state.tokens);
    }) as never);
    md.core.ruler.after('linkify', 'mep_address_source', (state: StateBase) => {
        for (const token of state.tokens) {
            takeSources(token.type === 'inline' ? token.children ?? [] : []);
        }
    });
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

/** A link the parser read by itself, on the page: where its text stands, its mark, the marks beside it, and the text it stands right against. */
interface AddressLink {
    from: number;
    to: number;
    mark: Mark;
    text: string;
    /** What follows it up to white space, under the same marks. */
    after: string;
}

/** The address links of `textblock`, whose content starts at `start`. */
function addressLinksIn(textblock: Node, start: number): AddressLink[] {
    const found: AddressLink[] = [];
    let last: { link: AddressLink; beside: readonly Mark[] } | null = null;
    textblock.forEach((child, offset) => {
        const mark = addressMarkOf(child.marks);
        const beside = child.marks.filter(m => m !== mark);
        if (last !== null && mark !== null && child.isText && mark.eq(last.link.mark)) {
            last.link.to += child.nodeSize;
            last.link.text += child.text ?? '';
            last.beside = beside;
            return;
        }
        if (last !== null && last.link.to === start + offset && last.link.after === '' && child.isText && mark === null && Mark.sameSet(child.marks, last.beside)) {
            last.link.after = /^\S*/.exec(child.text ?? '')?.[0] ?? '';
        }
        last = null;
        if (mark !== null && child.isText) {
            const link = { from: start + offset, to: start + offset + child.nodeSize, mark, text: child.text ?? '', after: '' };
            found.push(link);
            last = { link, beside };
        }
    });
    return found;
}

/** Whether `text` is the address `mark` leads to, as the file spells it or as the parser shows it. */
function showsItsAddress(md: MarkdownIt, mark: Mark, text: string): boolean {
    const { href, source } = mark.attrs as { href: string; source: AddressSource | null };
    return source !== null ? source.shown === text : md.normalizeLink(text) === href || md.normalizeLink(`mailto:${text}`) === href;
}

/**
 * The text of an address link is its address, so an edit of the one is an edit
 * of the other (#231): where an edit changed the text of a link the parser read
 * by itself, or put text right against its end (`changed`, the ranges of
 * `tr.doc` it touched), the link leads to what its text now says — an address
 * typed on at its end grows as it would have when typed (a full stop stays
 * outside until more of the address follows it, `.html`), one cut by a space ends
 * there, and text that is no address any more is no link. The steps are added
 * to `tr`; they set marks and move no position. A link an edit does not touch,
 * and every `[text](href)`, stays as it is. Whether there was one to change.
 */
export function followAddresses(md: MarkdownIt, tr: Transform, changed: readonly { from: number; to: number }[]): boolean {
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
        for (const link of addressLinksIn(block, start)) {
            const { from, to, mark, text, after } = link;
            const whole = showsItsAddress(md, mark, text);
            const touched = (start: number, end: number) => changed.some(c => c.from <= end && c.to >= start);
            if (whole ? after === '' || !touched(to, to + after.length) : !touched(from, to)) {
                continue;
            }
            const pieces = piecesAfterEdit(md, mark.attrs.source as AddressSource | null, text);
            const spelled = pieces.map(([written]) => written).join('');
            const angled = mark.attrs.markup === 'autolink';
            let end = addressEnd(md, spelled + after, angled);
            if (whole && end === 0 && !/[\p{L}\p{N}]/u.test(after)) {
                // Punctuation alone: more of the address may follow it (`https://x.de-` typed on).
                continue;
            }
            if (angled && end > 0) {
                // An address in `<…>` may hold at its end what linkify would leave out.
                end = Math.max(end, whole ? spelled.length : /^[^\s<>]*/.exec(spelled)?.[0].length ?? 0);
            }
            let written = '';
            let shown = '';
            for (const piece of [...pieces, ...[...after].map((ch): [string, string] => [ch, ch])]) {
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
