import markdownIt from 'markdown-it';
import { Fragment, Mark, Node, Slice } from 'prosemirror-model';
import { EditorState, TextSelection, Transaction } from 'prosemirror-state';
import { MarkdownIt } from '../../../src/@types/markdown-it';
import { fidelityPlugin, parseDocument, serializeDocument } from '../../../src/editor';
import { textTyped } from '../../../src/editor/addresses';
import { attrsEngineFor, currentInlineDefinition } from '../../../src/editor/inlineEngine';
import { addressPlugin } from '../../../src/editor/webview/addresses';
import { emojiAsTextTransaction } from '../../../src/editor/webview/emoji';
import { noteRefusal, notePasteTransaction, unwrapNote } from '../../../src/editor/webview/notes';
import { embedAsTextTransaction } from '../../../src/editor/webview/wikiEmbeds';
import { hostEngine } from './helpers';

/**
 * Web addresses typed character by character and pasted in one go (#231): each
 * of `ADDRESSES` in plain text and in each of the six marks, at the start, in
 * the middle and at the end of the run, followed by text, punctuation or
 * nothing. Every keystroke must be taken, and what the save writes must hold
 * the address as typed and read back as the page shows it, by the host's
 * engine. The full sweep is `test/sweep/addresses.ts`; the unit suite runs a
 * fixed subset (`addresses.test.ts`).
 */

export const ADDRESSES: readonly string[] = [
    'https://x.de', 'https://x.de/', 'https://x.de/a', 'https://x.de/a_c', 'https://x.de/a_', 'https://x.de/__init__.py', 'https://x.de/_a_/b',
    'https://x.de/a%20b', 'https://x.de/%C3%A4', 'https://x.de/a%2', 'https://x.de/%25', 'https://x.de/größe', 'https://müller.de/straße?ä=ö',
    'https://xn--mller-kva.de/a%20b', 'https://x.de/~user', 'https://x.de/a~~b', 'https://x.de/a~~b~~c', 'https://x.de/a*b', 'https://x.de/a*', 'https://x.de/**b**', 'https://x.de/*/c',
    'https://x.de/a==b', 'https://x.de/a==', 'https://de.example.org/wiki/Foo_(Bar)', 'https://de.example.org/wiki/Foo_(Bar)_Baz', 'https://x.de/(a', 'https://x.de/a)b',
    'https://x.de/a[b]', 'https://x.de/a[b', 'https://x.de/a]b', 'https://x.de/{a}', 'https://x.de/a{b', 'https://x.de/a{.b}',
    'https://x.de/?q=a&b=c_d%20e#f-g_h', 'https://x.de/?a[]=1&b[]=2', 'https://x.de/&copy;a', 'https://x.de/a&b;c', 'https://x.de/#/a_b',
    'https://x.de/@user/1', 'https://x.de/$a$b', 'https://x.de/a++b++', 'https://x.de/a!!b!!', 'https://x.de/a+b_c', 'https://x.de/a!b_c', 'https://x.de/a^b^', 'https://x.de/a|b', 'https://x.de/a`b`c', 'https://x.de/a\\b', 'https://x.de/a\\_b',
    'https://x.de/a\'b"c', 'https://x.de/"a"', 'https://x.de/a,b;c:d', 'https://x.de/a...b', 'https://x.de/a.', 'https://x.de/a--b---c', 'https://x.de/:)', 'https://x.de/<3', 'https://x.de/:smile:',
    'https://u:p_w@x.de/a', 'http://x.de:8080/a_b/', 'ftp://x.de/a_b', 'HTTPS://X.de/A_b', 'http://localhost/a_(b)',
    '//x.de/a_c', '//x.de/a%20b', '//x.de/Foo_(Bar)', 'www.x.de/a_c', 'www.x.de/a%20b', 'www.x.de/Foo_(Bar)', 'a_b@x.de', 'a_@x.de', '_a@x.de', 'mailto:a_b@x.de', 'mailto:a_b@x.de?subject=a%20b',
    'vscode://file/a_b(c)', 'tel:+49_1', 'https://', 'https://-',
];

/** The run an address is typed in: the delimiter written round it, or `''` for plain text. */
export const RUNS: readonly string[] = ['', '*', '_', '__', '**', '~~', '=='];

/** Where in the run: `x` is the run's own text; `before` and `after` stand outside it, glued to its delimiter. */
export const PLACES = ['start', 'middle', 'end', 'alone', 'before', 'after'] as const;

export const FOLLOWING: readonly string[] = ['', ' hier', '.', ', so', ')', ') hier', '!', '?', ':', ' '];

export interface AddressCase {
    address: string;
    run: string;
    place: typeof PLACES[number];
    following: string;
    pasted: boolean;
    /** The line it is typed in, the run and what follows it at `§`; a paragraph unless given. */
    line?: string;
}

/** The places that end at a character of their own, or hold a marker of one: a note's parts, the sidebars, a table's cell. */
export const HOLDERS: readonly string[] = [
    'Ein ++ref|§++ da.', 'Ein ++§|note++ da.', 'Ein !!ref|§!! da.', 'Ein !!§|note!! da.', 'Ein $§$ da.', 'Ein @§@ da.', '| a |\n| --- |\n| § |', '- § \n- b', '> §', '## §',
];

/** Every address in every holder, in plain text, a highlight and a `_` run there. */
export function* holderCases(): Generator<AddressCase> {
    for (const address of ADDRESSES) {
        for (const line of HOLDERS) {
            for (const run of ['', '==', '_']) {
                for (const place of ['start', 'middle', 'end', 'alone'] as const) {
                    for (const following of ['', ' hier', '.', ')']) {
                        for (const pasted of [false, true]) {
                            yield { address, run, place, following, pasted, line };
                        }
                    }
                }
            }
        }
    }
}

export function* addressCases(): Generator<AddressCase> {
    for (const address of ADDRESSES) {
        for (const run of RUNS) {
            for (const place of PLACES) {
                // Plain text has no run to stand outside of; `_` outside is the space's (`markSpace.ts`).
                if ((run === '' || run === '_' || run === '__') && (place === 'before' || place === 'after')) {
                    continue;
                }
                for (const following of FOLLOWING) {
                    for (const pasted of [false, true]) {
                        yield { address, run, place, following, pasted };
                    }
                }
            }
        }
    }
}

/**
 * Whether a key of the case makes a smiley in a note, which reads one however
 * it is written, after an address or not, so that the key is refused: `<3`, and
 * the `:)` the colon of a port or a password makes for one key with a `)`
 * after it. The one limit known here, left out of the sweeps' verdict.
 */
export function smilesInNote(c: AddressCase): boolean {
    const closed = c.run === '' && (c.place === 'end' || c.place === 'alone') && c.following.startsWith(')');
    return /\+\+|!!/.test(c.line ?? '') && (c.address.includes('<3') || (!c.pasted && closed && /:\/\/[^/]*:/.test(c.address)));
}

/** What came of a case: the characters refused, what the save wrote, and why that is not what was typed, if so. */
export interface AddressOutcome {
    refused: string;
    written: string;
    /** `null` where the file holds and reads back what the page shows. */
    wrong: string | null;
    /** Whether `<…>` was written where the bare address would have read back as well. */
    needless: boolean;
}

let host: MarkdownIt | null = null;

const engine = (): MarkdownIt => (host ??= hostEngine());

/** markdown-it's own way of making an address readable, on an instance the editor does not change. */
const readable = markdownIt();

/** Text with each address in it as the parser shows one: what both sides are compared as. */
function shown(text: string): string {
    return text.replace(/(?:[a-z][a-z0-9+.-]*:|\/\/)\S+/gi, url => readable.normalizeLinkText(url));
}

/** A block's text by its runs, each in one textblock or note's part: each run's marks but a link's (emphasis by its delimiter, its colour), and its text, white space dropped. */
function signature(p: Node): string {
    const runs: { key: string; text: string; parent: Node | null }[] = [];
    p.descendants((child, _pos, parent) => {
        const key = child.marks.filter(m => m.type.name !== 'link').map(m => `${m.type.name}${String(m.attrs.markup ?? '')}`).sort().join('+');
        const text = child.isText ? (child.text ?? '') : child.isLeaf ? `<${child.type.name}>` : '';
        const last = runs[runs.length - 1] as { key: string; text: string; parent: Node | null } | undefined;
        if (last?.key === key && last.parent === parent) {
            last.text += text;
        } else if (text.trim() !== '') {
            runs.push({ key, text, parent });
        }
    });
    return runs.map(r => `[${r.key}]${shown(r.text).replace(/\s+/g, '')}`).filter(r => !r.endsWith(']')).join(' ');
}

const read = (text: string) => parseDocument(engine(), text, {}).doc;

/** What the host's engine reads in `text`: its blocks, their text by its marks, and where each link leads. */
function contents(text: string): string {
    const out: string[] = [];
    read(text).forEach(block => out.push(block.type.name, signature(block)));
    read(text).descendants(node => {
        out.push(...node.marks.filter(m => m.type.name === 'link').map(m => `${node.text ?? ''} -> ${String(m.attrs.href)}`));
    });
    return out.join('\n');
}

/** What the save writes for `state`, on one line. */
const write = (state: EditorState) => serializeDocument({ doc: state.doc, eol: '\n', tail: '' }, { defaultWrap: 1000 });

function wrongOf(state: EditorState, written: string): string | null {
    const back = read(written);
    const want = state.doc.firstChild as Node;
    if (back.childCount !== 1 || back.firstChild?.type !== want.type) {
        return 'another block';
    }
    const [a, b] = [signature(want), signature(back.firstChild)];
    return a === b ? null : `reads ${b}`;
}

function stateOf(text: string): EditorState {
    const definition = currentInlineDefinition();
    return EditorState.create({ doc: parseDocument(attrsEngineFor(definition), text, {}, definition).doc, plugins: [addressPlugin(), fidelityPlugin()] });
}

/** `c` typed or pasted; with `steps`, what the save writes is read back after every keystroke, not only the last. */
export function outcomeOf(c: AddressCase, steps = false): AddressOutcome {
    const { run, place, following, address, pasted } = c;
    const inner = place === 'middle' ? 'x y' : place === 'alone' ? 'q' : 'x';
    const line = (c.line ?? 'Ein §').replace('§', () => `${run}${inner}${run}${following === ' ' ? ' z' : following}`);
    let state = stateOf(`${line}\n`);
    let at = -1;
    state.doc.descendants((node, offset) => {
        const found = at < 0 && node.isText ? (node.text ?? '').search(new RegExp(`\\b${inner}(?![a-z])`)) : -1;
        at = found >= 0 ? offset + found : at;
        return at < 0;
    });
    const marks: readonly Mark[] = place === 'before' || place === 'after' ? [] : state.doc.nodeAt(at)?.marks ?? [];
    let pos = place === 'before' || place === 'start' ? at : place === 'alone' ? at + 1 : place === 'middle' ? at + 2 : at + inner.length;
    const insert = `${place === 'end' ? ' ' : ''}${address}${place === 'start' || place === 'middle' ? ' ' : ''}`;
    let refused = '';
    let wrong: string | null = null;
    const apply = (piece: string) => {
        if (!pasted) {
            textTyped(state.doc, pos, pos, piece);
        }
        const tr = state.tr.insert(pos, state.schema.text(piece, marks));
        if (noteRefusal(tr) !== null) {
            refused += piece;
            return;
        }
        state = state.apply(tr);
        pos += piece.length;
        if (steps && wrong === null) {
            const now = write(state);
            const found = wrongOf(state, now);
            wrong = found === null ? null : `after ${JSON.stringify(piece)}: ${now.trim()} ${found}`;
        }
    };
    if (place === 'alone') {
        // The run's own text gone, the address in its place: the run holds nothing else.
        const first = pasted ? insert : insert[0];
        if (!pasted) {
            textTyped(state.doc, at, at + 1, first);
        }
        const tr = state.tr.replaceWith(at, at + 1, state.schema.text(first, marks));
        if (noteRefusal(tr) === null) {
            state = state.apply(tr);
            pos = at + first.length;
            for (const ch of pasted ? '' : insert.slice(1)) {
                apply(ch);
            }
        } else {
            refused += insert;
        }
    } else if (pasted) {
        apply(insert);
    } else {
        for (const ch of insert) {
            apply(ch);
        }
    }
    const written = write(state);
    wrong ??= wrongOf(state, written);
    // Whether the same file without its `<…>` holds the same text, marks and links.
    const bare = written.replace(/<((?:[a-z][a-z0-9+.-]*:|\/\/)[^\s<>]*)>/gi, '$1');
    const needless = refused === '' && bare !== written && contents(bare) === contents(written);
    if (wrong === null && refused === '' && written.includes('](')) {
        wrong = '[text](address)';
    }
    return { refused, written: written.trim(), wrong, needless };
}

export interface AddressTally {
    cases: number;
    /** Cases in which a keystroke, or the paste, was refused. */
    refused: string[];
    /** Cases whose file does not read back as the page shows it. */
    wrong: string[];
    /** Cases written `<…>` though the bare address reads back. */
    needless: string[];
    /** Cases in which the address does not stand in the file as typed (an escape in it). */
    respelled: string[];
    angle: number;
}

/** Every `every`-th case of `cases`, from the `offset`-th. */
export function sweepAddresses(cases: Iterable<AddressCase>, every = 1, offset = 0, steps = false): AddressTally {
    const tally: AddressTally = { cases: 0, refused: [], wrong: [], needless: [], respelled: [], angle: 0 };
    let k = 0;
    for (const c of cases) {
        if ((k++ - offset) % every !== 0) {
            continue;
        }
        tally.cases++;
        const o = outcomeOf(c, steps);
        const name = `${c.pasted ? 'pasted' : 'typed'} ${c.address} ${c.run || 'plain'} ${c.place} ${JSON.stringify(c.following)}${c.line === undefined ? '' : ` in ${JSON.stringify(c.line)}`} -> ${o.written}`;
        if (o.refused !== '') {
            tally.refused.push(`${name} (refused ${JSON.stringify(o.refused)})`);
        } else if (o.wrong !== null) {
            tally.wrong.push(`${name} (${o.wrong})`);
        } else if (!o.written.includes(c.address)) {
            tally.respelled.push(name);
        }
        if (o.needless) {
            tally.needless.push(name);
        }
        tally.angle += o.refused === '' && /<[^\s<>]*[:/][^\s<>]*>/.test(o.written) ? 1 : 0;
    }
    return tally;
}

/** Lines the file holds an address in, at `§`: bare and in `<…>`, in text, marks and every holder. */
const HELD: readonly string[] = [
    'Ein § hier.', 'Ein (§) hier.', 'Ein \\[siehe §] hier.', 'Ein §.', 'Ein §', 'Ein "§" hier.', 'Ein §, § und §', ...RUNS.slice(1).flatMap(d => [`Ein ${d}§ y${d} hier.`, `Ein ${d}x <§>${d} hier.`]),
    'Ein <§> hier.', 'Ein <§>-Wort hier.', ...HOLDERS.flatMap(h => [`${h} `, h.replace('§', 'z § y'), h.replace('§', '<§>')]),
];

/**
 * Each address the host's engine reads whole as a link in each of `HELD`, the
 * file's bytes after a letter typed elsewhere in its block: the lines in which
 * the link is not written as it stood, or the letter is refused.
 */
export function sweepHeld(): { cases: number; changed: string[] } {
    const tally = { cases: 0, changed: [] as string[] };
    for (const address of ADDRESSES) {
        for (const line of HELD) {
            const source = line.trimEnd().replace(/§/g, () => address);
            const state = stateOf(source);
            let whole = 0;
            state.doc.descendants(node => {
                const link = node.marks.find(m => m.type.name === 'link' && m.attrs.markup !== null);
                whole += link !== undefined && shown(node.text ?? '') === shown(address) ? 1 : 0;
            });
            const first = state.doc.firstChild as Node;
            if (whole < (line.match(/§/g) ?? []).length || first.attrs.src === undefined) {
                continue;
            }
            tally.cases++;
            // At the start of the block's first text, or where that is the address, at its end.
            let at = -1;
            state.doc.descendants((node, offset) => {
                if (at < 0 && node.isText && !node.marks.some(m => m.type.name === 'link')) {
                    at = offset;
                }
            });
            const tr = at < 0 ? state.tr.insertText(' X', first.content.size + 1) : state.tr.insertText('X', at);
            const held = (text: string) => (text.match(new RegExp(`<?${address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}>?`, 'g')) ?? []).join(' ');
            const written = noteRefusal(tr) === null ? write(state.applyTransaction(tr).state) : 'refused';
            if (held(written) !== held(source) || written.includes('](')) {
                tally.changed.push(`${source} -> ${written.trim()}`);
            }
        }
    }
    return tally;
}

/** The position of the first node of type `name` in `doc`. */
function nodeAt(doc: Node, name: string): number {
    let at = -1;
    doc.descendants((node, pos) => {
        at = at < 0 && node.type.name === name ? pos : at;
        return at < 0;
    });
    return at;
}

/** The transaction the verb `unwrapNote(name)` dispatches with the caret in the note. */
function textKept(state: EditorState, name: Parameters<typeof unwrapNote>[0], inside: number): Transaction {
    let tr = state.tr;
    const within = state.apply(state.tr.setSelection(TextSelection.create(state.doc, nodeAt(state.doc, name) + inside)));
    unwrapNote(name)(within, made => {
        tr = made;
    });
    return tr;
}

/** What puts plain text right after an address without its being typed: the line it is in, `§` the address, and the edit. */
export const VERBS: readonly { name: string; line: string; edit: (state: EditorState) => Transaction }[] = [
    { name: 'Remove sidebar, keep text ($)', line: 'See <§>$3$ now.', edit: s => textKept(s, 'left_sidebar', 1) },
    { name: 'Remove sidebar, keep text (@)', line: 'See <§>@3@ now.', edit: s => textKept(s, 'right_sidebar', 1) },
    { name: 'Remove sidenote, keep text', line: 'See <§>++3|note++ now.', edit: s => textKept(s, 'sidenote', 2) },
    { name: 'Remove marginal note, keep text', line: 'See <§>!!3|note!! now.', edit: s => textKept(s, 'marginal_note', 2) },
    { name: 'Emoji, Convert to text', line: 'See <§>:D now.', edit: s => emojiAsTextTransaction(s, nodeAt(s.doc, 'emoji'), nodeAt(s.doc, 'emoji') + 1) as Transaction },
    { name: 'Wiki embed, Convert to text', line: 'See <§>![[n]] now.', edit: s => embedAsTextTransaction(s, nodeAt(s.doc, 'wiki_embed'), nodeAt(s.doc, 'wiki_embed') + 1) as Transaction },
    ...['$x <§>$ now.', '@x <§>@ now.', '++r|x <§>++ now.', '!!r|x <§>!! now.'].map(line => ({
        name: `a paste in ${line}`, line: `See ${line}`, edit: (s: EditorState) => {
            const end = addressLink(s.doc).to;
            const at = s.apply(s.tr.setSelection(TextSelection.create(s.doc, end)));
            return notePasteTransaction(at, new Slice(Fragment.from(s.schema.text('9')), 0, 0));
        },
    })),
];

/** The first link in `doc`: where its text ends. */
function addressLink(doc: Node): { to: number } {
    let to = -1;
    doc.descendants((node, pos) => {
        to = to < 0 && node.marks.some(m => m.type.name === 'link') ? pos + node.nodeSize : to;
        return to < 0;
    });
    return { to };
}

/** Each link of `doc`: its text and where it leads. */
function linksOf(doc: Node): string[] {
    const out: string[] = [];
    doc.descendants(node => {
        out.push(...node.marks.filter(m => m.type.name === 'link').map(m => `${node.text ?? ''} -> ${String(m.attrs.href)}`));
    });
    return out;
}

/** The verb `name` of `VERBS` run on `address`: the links before and after it, the file, and whether the filter refuses it. */
export function verbOnAddress(address: string, name: string): { refused: boolean; before: string[]; after: string[]; written: string } {
    const { line, edit } = VERBS.find(v => v.name === name) as typeof VERBS[number];
    const state = stateOf(line.replace('§', () => address));
    const before = linksOf(state.doc);
    const tr = edit(state);
    if (noteRefusal(tr) !== null) {
        return { refused: true, before, after: [], written: write(state).trim() };
    }
    const next = state.applyTransaction(tr).state;
    return { refused: false, before, after: linksOf(next.doc), written: write(next).trim() };
}

/** Every verb of `VERBS` on every address `<…>` holds whole: the cases whose link is another after it, on the page or in the file. */
export function sweepVerbs(): { cases: number; refused: number; changed: string[] } {
    const tally = { cases: 0, refused: 0, changed: [] as string[] };
    for (const address of ADDRESSES) {
        const alone = stateOf(`See <${address}> now.`).doc;
        const whole = linksOf(alone);
        for (const { name, line } of VERBS) {
            const held = linksOf(stateOf(line.replace('§', () => address)).doc);
            if (whole.length !== 1 || alone.textContent.includes('<') || held.join() !== whole.join()) {
                continue;
            }
            tally.cases++;
            const { refused, before, after, written } = verbOnAddress(address, name);
            tally.refused += refused ? 1 : 0;
            if (!refused && (after.join() !== before.join() || linksOf(read(`${written}\n`)).join() !== before.join())) {
                tally.changed.push(`${name}: ${line.replace('§', () => address)} -> ${written}`);
            }
        }
    }
    return tally;
}
