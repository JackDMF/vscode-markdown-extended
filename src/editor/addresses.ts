import { Mark, Node } from 'prosemirror-model';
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
