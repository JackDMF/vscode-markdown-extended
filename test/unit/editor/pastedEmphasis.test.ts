import * as assert from 'assert';
import { Fragment, Mark, Node, Slice } from 'prosemirror-model';
import { EditorState, TextSelection, Transaction } from 'prosemirror-state';
import { fidelityPlugin, parseDocument, serializeDocument } from '../../../src/editor';
import { attrsEngineFor, currentInlineDefinition } from '../../../src/editor/inlineEngine';
import { editorSchema as S } from '../../../src/editor/schema';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { pasteFixes, strippedNotice } from '../../../src/editor/webview/pastedEmphasis';
import { hostEngine } from './helpers';

/**
 * The delimiter of emphasis pasted from outside (`pastedEmphasis.ts`, #234): `*`
 * and `**` for the runs the parser does not read as `_x_` and `__x__` where
 * they stand, and for no other. The slices are what the page reads of pasted
 * HTML, `<em>` as `_`, `<strong>` as `__`; the clipboard itself is tested in the
 * page (`emphasisJoins.e2e.test.ts`).
 */

const write = (doc: Node) => serializeDocument({ doc, eol: '\n', tail: '' }, { defaultWrap: 400 });

const em = S.marks.em.create({ markup: '_' });
const strong = S.marks.strong.create({ markup: '__' });
const yellow = S.marks.em.create({ markup: '*' });
const violet = S.marks.strong.create({ markup: '**' });
const link = S.marks.link.create({ href: 'u' });
const t = (text: string, ...marks: Mark[]) => S.text(text, marks);
const line = (...content: Node[]) => new Slice(Fragment.from(S.nodes.paragraph.create(null, content)), 1, 1);

/** The page's state for `source`, the caret after `skip` characters of `word`, `over` more selected. */
function at(source: string, word: string, skip = 0, over = 0): EditorState {
    const definition = currentInlineDefinition();
    const state = EditorState.create({ doc: parseDocument(attrsEngineFor(definition), source, {}, definition).doc, plugins: [fidelityPlugin()] });
    let pos = -1;
    state.doc.descendants((node, start) => {
        if (pos < 0 && node.isText && (node.text ?? '').includes(word)) {
            pos = start + (node.text ?? '').indexOf(word) + skip;
        }
        return pos < 0;
    });
    assert.ok(pos >= 0, `no ${word} in ${source}`);
    return state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos, pos + over)));
}

/** What is saved after `slice` is pasted from outside; `null` where it is refused. */
function pasted(state: EditorState, slice: Slice): string | null {
    const tr: Transaction = state.tr.replaceSelection(slice);
    const fixes = noteRefusal(tr) === null ? [] : pasteFixes(tr);
    if (fixes === null) {
        return null;
    }
    fixes.filter(fix => fix.kind === 'star').forEach(({ from, to, mark }) => tr.addMark(from, to, mark.type === S.marks.em ? yellow : violet));
    fixes.filter(fix => fix.kind === 'out').forEach(({ from, to, mark }) => tr.removeMark(from, to, mark.type));
    return write(state.apply(tr).doc);
}

const SOURCE = 'Ein Wort _check_ hier.\n';

suite('Editor pasted emphasis: from outside, inside a word (#234)', () => {
    for (const [name, slice, saved] of [
        ['<strong>A</strong>PI', line(t('Viel Text. '), t('A', strong), t('PI und mehr. ')), 'Ein Wort _check_ Viel Text. **A**PI und mehr. hier.\n'],
        ['un<em>glaub</em>lich', line(t('un'), t('glaub', em), t('lich ')), 'Ein Wort _check_ un*glaub*lich hier.\n'],
        ['only the part in a word: the rest keeps _ and __', line(t('eins', em), t(' un'), t('glaub', em), t('lich '), t('zwei', strong), t(' ')), 'Ein Wort _check_ _eins_ un*glaub*lich __zwei__ hier.\n'],
        ['a digit', line(t('H'), t('2', em), t('O ')), 'Ein Wort _check_ H*2*O hier.\n'],
        ['both marks on one word: both, as one alone would not be read', line(t('x', em, strong), t('y ')), 'Ein Wort _check_ ***x***y hier.\n'],
        ['two words against each other: one of them', line(t('foo', strong), t('abc', em), t(' ')), 'Ein Wort _check_ __foo__*abc* hier.\n'],
        ['letters between', line(t('a'), t('b', em), t('c'), t('d', em), t('e ')), 'Ein Wort _check_ a*b*c*d*e hier.\n'],
        ['a space inside the mark', line(t('un'), t('glaub ', em), t('lich ')), 'Ein Wort _check_ un*glaub* lich hier.\n'],
        ['two paragraphs, the last against the word it is put before', new Slice(Fragment.from([S.nodes.paragraph.create(null, [t('a '), t('A', strong), t('PI')]), S.nodes.paragraph.create(null, [t('x', em)])]), 1, 1), 'Ein Wort _check_ a **A**PI\n\n*x*hier.\n'],
        ['no word beside it: as ever', line(t('x', em), t(' ')), 'Ein Wort _check_ _x_ hier.\n'],
        // Punctuation at the edge, against a letter: out of the run, the delimiter kept.
        ['a colon inside the mark, a letter after it', line(t('Name:', strong), t('Text ')), 'Ein Wort _check_ __Name__:Text hier.\n'],
        ['the same in bold', line(t('Name:', violet), t('Text ')), 'Ein Wort _check_ **Name**:Text hier.\n'],
        ['a highlight and a strikethrough', line(t('Name:', S.marks.mark.create()), t('Text, '), t('Name:', S.marks.strike.create()), t('Text ')), 'Ein Wort _check_ ==Name==:Text, ~~Name~~:Text hier.\n'],
        ['punctuation at the start, a letter before it', line(t('Text'), t(':Name', strong), t(' ')), 'Ein Wort _check_ Text:__Name__ hier.\n'],
        ['brackets around a part of a word', line(t('a'), t('(b)', em), t('c ')), 'Ein Wort _check_ a(_b_)c hier.\n'],
        ['a quote mark only where a letter is against it', line(t('„Wort“', strong), t('s ')), 'Ein Wort _check_ __„Wort__“s hier.\n'],
        // Where nothing else reads, the formatting is left out; a link and code are kept before a colour.
        ['a linked part of a word, emphasised: the emphasis inside the link (#237)', line(t('glaub', em, link), t('lich ')), 'Ein Wort _check_ [_glaub_](u)lich hier.\n'],
        ['the same in the middle of a word, bold', line(t('un'), t('glaub', strong, link), t('lich ')), 'Ein Wort _check_ un[__glaub__](u)lich hier.\n'],
        ['emphasis across the link\'s edge: the link kept, the emphasis left out', line(t('un'), t('gl', em), t('aub', em, link), t('lich ')), 'Ein Wort _check_ ungl[aub](u)lich hier.\n'],
        ['code, emphasised', line(t('un'), t('glaub', em, S.marks.code.create()), t('lich ')), 'Ein Wort _check_ un`glaub`lich hier.\n'],
        ['emphasised and highlighted', line(t('un'), t('glaub', em, S.marks.mark.create()), t('lich ')), 'Ein Wort _check_ un*glaub*lich hier.\n'],
        ['punctuation alone', line(t('a'), t(':', strong), t('c ')), 'Ein Wort _check_ a:c hier.\n'],
    ] as const) {
        test(`${name}: ${saved === null ? 'refused' : saved.trim().replace(/\n+/g, ' ¶ ')}`, () => {
            assert.strictEqual(pasted(at(SOURCE, 'hier'), slice), saved);
        });
    }

    test('the hint names the words left without formatting, not punctuation or spaces alone', () => {
        const said = 'Pasted without the formatting Markdown can\'t save inside a word';
        assert.strictEqual(strippedNotice(['glaub', '-', ' ', 'glaub', 'Link ']), `${said}: “glaub”, “Link”`);
        assert.strictEqual(strippedNotice(['-', ' ', '…', '“”']), `${said}.`);
        assert.strictEqual(strippedNotice(['7', 'B2B']), `${said}: “7”, “B2B”`);
    });

    test('a whole word pasted against a letter of the document, before, after and inside a word', () => {
        assert.strictEqual(pasted(at(SOURCE, 'Wort', 4), line(t('x', em))), 'Ein Wort*x* _check_ hier.\n');
        assert.strictEqual(pasted(at(SOURCE, 'hier'), line(t('x', strong))), 'Ein Wort _check_ **x**hier.\n');
        assert.strictEqual(pasted(at(SOURCE, 'hier', 2), line(t('x', em))), 'Ein Wort _check_ hi*x*er.\n');
        assert.strictEqual(pasted(at(SOURCE, 'Wort', 4, 1), line(t('x', em))), 'Ein Wort*x*_check_ hier.\n', 'over the space before a green word');
    });

    test('beside and in a green word of the document, that word keeps its _', () => {
        assert.strictEqual(pasted(at(SOURCE, 'check', 5), line(t('x', em))), 'Ein Wort _checkx_ hier.\n', 'one run');
        assert.strictEqual(pasted(at(SOURCE, 'check', 5), line(t('x', em), t('YZ'))), 'Ein Wort _check_*x*YZ hier.\n', 'the part put in alone');
        assert.strictEqual(pasted(at(SOURCE, 'check', 2), line(t('x', strong))), 'Ein Wort _ch_**x**_eck_ hier.\n');
        // Where the document's own run would have to change: refused.
        assert.strictEqual(pasted(at(SOURCE, 'check', 2), line(t('un'), t('x', em))), null);
        assert.strictEqual(pasted(at(SOURCE, 'check'), line(t('neu'))), null);
    });

    test('three runs side by side, every set of formatting, letters and spaces around: all goes in, read back as shown, no colour swapped, changed only where it must', () => {
        const sets: Mark[][] = [[], [em], [strong], [em, strong], [S.marks.strike.create()], [em, S.marks.mark.create()], [S.marks.code.create()], [strong, link]];
        const host = hostEngine();
        /** Each character but white space, and its marks: emphasis by its delimiter. */
        const chars = (doc: Node) => {
            const out: { ch: string; marks: string[] }[] = [];
            doc.descendants(node => {
                const marks = node.marks.map(m => m.type.name + String(m.attrs.markup ?? '') + String(m.attrs.href ?? ''));
                out.push(...[...(node.text ?? '')].filter(ch => /\S/.test(ch)).map(ch => ({ ch, marks })));
            });
            return out;
        };
        const key = (doc: Node) => chars(doc).map(c => `${c.ch}[${[...c.marks].sort().join('+')}]`).join(' ');
        const tally = { asToday: 0, starred: 0, stripped: 0, refused: 0 };
        for (const a of sets) {
            for (const b of sets) {
                for (const c of sets) {
                    for (const [before, after] of [['Da ', ' da.'], ['Da', ' da.'], ['Da ', 'da.'], ['Da', 'da.']]) {
                        const state = at(`${before}|${after}\n`, '|', 0, 1);
                        const slice = line(t('un', ...a), t('glaub', ...b), t('lich', ...c));
                        const plain = state.tr.replaceSelection(slice);
                        const today = noteRefusal(plain) === null;
                        const saved = pasted(state, slice);
                        if (saved === null) {
                            tally.refused++;
                            continue;
                        }
                        const read = parseDocument(host, saved, {}).doc;
                        const got = chars(read);
                        const want = chars(plain.doc);
                        assert.strictEqual(got.map(g => g.ch).join(''), want.map(w => w.ch).join(''), `no text lost: ${saved}`);
                        // Each mark kept as pasted, or `_` as `*`, `__` as `**`; none another.
                        got.forEach((g, i) => g.marks.forEach(m => assert.ok(want[i].marks.includes(m) || want[i].marks.includes(m.replace(/\*\*$/, '__').replace(/em\*$/, 'em_')), `${m} in ${saved}`)));
                        if (today) {
                            assert.strictEqual(key(read), key(plain.doc), `as today: ${saved}`);
                            tally.asToday++;
                        } else {
                            tally[got.some((g, i) => g.marks.length < want[i].marks.length) ? 'stripped' : 'starred']++;
                        }
                    }
                }
            }
        }
        assert.deepStrictEqual(tally, { asToday: 710, starred: 808, stripped: 530, refused: 0 });
    });
});
