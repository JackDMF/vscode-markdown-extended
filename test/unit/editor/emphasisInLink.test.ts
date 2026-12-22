import * as assert from 'assert';
import { Mark, Node } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { fidelityPlugin, parseDocument, serializeDocument } from '../../../src/editor';
import { attrsEngineFor, currentInlineDefinition } from '../../../src/editor/inlineEngine';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { editorSchema as S } from '../../../src/editor/schema';
import { literalNotReadBack } from '../../../src/editor/serialize';
import { hostEngine, topChildren, touched } from './helpers';

/**
 * A linked part of a word under one mark, its run and the link's alike (#237):
 * the writer puts the link outermost where the order of the runs and the
 * library's (the mark around the link, `un*[glaub](u)*lich`) do not read back,
 * and the parser reads that order (`un[*glaub*](u)lich`). Everywhere else the
 * order stays as it was; what reads in no order stays refused.
 */

interface Kind {
    delimiter: string;
    mark: () => Mark;
}

const SIX: readonly Kind[] = [
    { delimiter: '*', mark: () => S.marks.em.create({ markup: '*' }) },
    { delimiter: '_', mark: () => S.marks.em.create({ markup: '_' }) },
    { delimiter: '**', mark: () => S.marks.strong.create({ markup: '**' }) },
    { delimiter: '__', mark: () => S.marks.strong.create({ markup: '__' }) },
    { delimiter: '~~', mark: () => S.marks.strike.create() },
    { delimiter: '==', mark: () => S.marks.mark.create() },
];

const link = () => S.marks.link.create({ href: 'u' });
const t = (text: string, ...marks: Mark[]) => S.text(text, marks);

/** A paragraph holding `content`, as an edit leaves it: written by rule, no source slice. */
const paragraph = (...content: Node[]) => touched(S.nodes.paragraph.create(null, content));
const writeParagraph = (p: Node) => serializeDocument({ doc: S.nodes.doc.create(null, [p]), eol: '\n', tail: '' }, { defaultWrap: 400 });

/** Each character that is not white space with its marks: emphasis by its delimiter, a link by its address. */
function kinds(node: Node): string {
    const out: string[] = [];
    node.descendants(child => {
        if (child.isText) {
            const key = child.marks.map(m => m.type.name + String(m.attrs.markup ?? '') + String(m.attrs.href ?? '')).sort().join('+');
            for (const ch of child.text ?? '') {
                if (/\S/.test(ch)) {
                    out.push(`${ch}[${key}]`);
                }
            }
        }
    });
    return out.join(' ');
}

const readBack = (text: string) => topChildren(parseDocument(hostEngine(), text, {}).doc)[0];

/** `p` written, not refused, and read back with every mark where it was. */
function roundTrip(p: Node): string {
    const written = writeParagraph(p);
    const verdict = literalNotReadBack(p);
    assert.strictEqual(verdict?.cause ?? verdict?.literal ?? null, null, `refused: ${written}`);
    assert.strictEqual(kinds(readBack(written)), kinds(p), written);
    return written;
}

suite('Editor emphasis in a link inside a word (#237)', () => {
    test('un[*glaub*](u)lich reads back and is written so', () => {
        const p = paragraph(t('Ein un'), t('glaub', S.marks.em.create({ markup: '*' }), link()), t('lich hier.'));
        assert.strictEqual(roundTrip(p), 'Ein un[*glaub*](u)lich hier.\n');
    });

    for (const kind of SIX) {
        const d = kind.delimiter;
        for (const [where, before, after] of [
            ['in the middle of a word', 'Ein un', 'lich hier.'],
            ['at the start of a word', 'Ein ', 'lich hier.'],
            ['at the end of a word', 'Ein un', ' hier.'],
            ['a word on its own, at the start of the line', '', 'lich hier.'],
        ] as const) {
            test(`${d} and a link on one part, ${where}: the mark inside the link`, () => {
                const p = paragraph(...(before === '' ? [] : [t(before)]), t('glaub', kind.mark(), link()), t(after));
                assert.strictEqual(roundTrip(p), `${before}[${d}glaub${d}](u)${after}\n`);
            });
        }

        test(`${d} and a link, a word on its own: written as before, the mark around the link`, () => {
            const p = paragraph(t('Ein '), t('glaub', kind.mark(), link()), t(' hier.'));
            assert.strictEqual(roundTrip(p), `Ein ${d}[glaub](u)${d} hier.\n`);
        });

        test(`${d} across the link's edge, inside a word: never saved with a mark lost`, () => {
            for (const content of [
                [t('Ein un'), t('gl', kind.mark()), t('aub', kind.mark(), link()), t('lich hier.')],
                [t('Ein un'), t('gl', kind.mark(), link()), t('aub', kind.mark()), t('lich hier.')],
                [t('Ein un'), t('gl', link()), t('aub', kind.mark(), link()), t('li', kind.mark()), t('ch hier.')],
            ]) {
                const p = paragraph(...content);
                const written = writeParagraph(p);
                const verdict = literalNotReadBack(p);
                if (verdict === null) {
                    assert.strictEqual(kinds(readBack(written)), kinds(p), `saved, so read back: ${written}`);
                }
            }
        });
    }

    test('two marks on the linked part, in the middle of a word', () => {
        const p = paragraph(t('Ein un'), t('glaub', S.marks.em.create({ markup: '*' }), S.marks.strong.create({ markup: '**' }), link()), t('lich hier.'));
        const written = roundTrip(p);
        assert.ok(/^Ein un\[.*glaub.*\]\(u\)lich hier\.\n$/.test(written), written);
    });

    test('in a paragraph with a part of a word in a link and a whole linked word, only the part moves inside', () => {
        const yellow = () => S.marks.em.create({ markup: '*' });
        const violet = () => S.marks.strong.create({ markup: '**' });
        const p = paragraph(t('Ein '), t('Wort', yellow(), link()), t(', '), t('Satz', violet(), S.marks.link.create({ href: 'v' })), t(' und un'), t('glaub', yellow(), link()), t('lich.'));
        assert.strictEqual(roundTrip(p), 'Ein *[Wort](u)*, **[Satz](v)** und un[*glaub*](u)lich.\n');
    });

    test('an emphasised bare address in the same paragraph stays bare and emphasised', () => {
        const address = S.marks.link.create({ href: 'http://x.com', markup: 'linkify' });
        const p = paragraph(t('Siehe '), t('http://x.com', S.marks.em.create({ markup: '*' }), address), t(' und un'), t('glaub', S.marks.em.create({ markup: '*' }), link()), t('lich.'));
        assert.strictEqual(roundTrip(p), 'Siehe *http://x.com* und un[*glaub*](u)lich.\n');
    });

    test('a letter outside the BMP before the link counts as a letter', () => {
        const p = paragraph(t('Ein x\u{1D400}'), t('glaub', S.marks.em.create({ markup: '*' }), link()), t(' hier.'));
        assert.strictEqual(roundTrip(p), 'Ein x\u{1D400}[*glaub*](u) hier.\n');
    });

    test('a key in an emphasised link inside a word', () => {
        const p = paragraph(t('Ein un'), t('glaub', S.marks.em.create({ markup: '*' }), link(), S.marks.kbd.create()), t('lich.'));
        roundTrip(p);
    });

    test('a link that ends after the mark keeps the order of the runs', () => {
        const p = paragraph(t('Ein un'), t('glaub', S.marks.em.create({ markup: '*' }), link()), t('li', link()), t('ch hier.'));
        assert.strictEqual(roundTrip(p), 'Ein un[*glaub*li](u)ch hier.\n');
    });

    test('a mark put on a linked part of a word in the editor: let through and saved inside the link', () => {
        const definition = currentInlineDefinition();
        for (const kind of SIX) {
            const state = EditorState.create({ doc: parseDocument(attrsEngineFor(definition), 'Ein un[glaub](u)lich hier.\n', {}, definition).doc, plugins: [fidelityPlugin()] });
            let from = -1;
            state.doc.descendants((node, pos) => {
                if (from < 0 && node.isText && node.text === 'glaub') {
                    from = pos;
                }
                return from < 0;
            });
            assert.ok(from > 0);
            const tr = state.tr.addMark(from, from + 'glaub'.length, kind.mark());
            assert.strictEqual(noteRefusal(tr), null, kind.delimiter);
            const doc = state.apply(tr).doc;
            assert.strictEqual(serializeDocument({ doc, eol: '\n', tail: '' }, { defaultWrap: 400 }), `Ein un[${kind.delimiter}glaub${kind.delimiter}](u)lich hier.\n`);
        }
    });
});
