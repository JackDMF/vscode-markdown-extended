import * as assert from 'assert';
import { Fragment, Mark, Node, Slice } from 'prosemirror-model';
import { EditorState, TextSelection, Transaction } from 'prosemirror-state';
import { fidelityPlugin, parseDocument, serializeDocument } from '../../../src/editor';
import { attrsEngineFor, currentInlineDefinition } from '../../../src/editor/inlineEngine';
import { editorSchema as S } from '../../../src/editor/schema';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { runsToChange } from '../../../src/editor/webview/pastedEmphasis';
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
    const runs = noteRefusal(tr) === null ? [] : runsToChange(tr);
    if (runs === null) {
        return null;
    }
    runs.forEach(({ from, to, mark }) => tr.addMark(from, to, mark.type === S.marks.em ? yellow : violet));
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
        // `*` reads no better there: refused, as `<i>` and `<b>` are.
        ['a colon inside the mark, a letter after it', line(t('Name:', strong), t('Text ')), null],
        ['a linked part of a word', line(t('glaub', em, link), t('lich ')), null],
    ] as const) {
        test(`${name}: ${saved === null ? 'refused' : saved.trim().replace(/\n+/g, ' ¶ ')}`, () => {
            assert.strictEqual(pasted(at(SOURCE, 'hier'), slice), saved);
        });
    }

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

    test('three runs side by side, every set of emphasis, letters and spaces around: what goes in is read back as shown, only `_` made `*`, only where it must', () => {
        const sets: Mark[][] = [[], [em], [strong], [em, strong], [S.marks.strike.create()], [em, S.marks.mark.create()]];
        const host = hostEngine();
        /** Each character but white space with its marks; `anyDelimiter`: emphasis by its type alone. */
        const shown = (doc: Node, anyDelimiter = false) => {
            const out: string[] = [];
            doc.descendants(node => {
                const marks = node.marks.map(m => m.type.name + (anyDelimiter ? '' : String(m.attrs.markup ?? ''))).sort().join('+');
                out.push(...[...(node.text ?? '')].filter(ch => /\S/.test(ch)).map(ch => `${ch}[${marks}]`));
            });
            return out.join(' ');
        };
        const tally = { asToday: 0, changed: 0, refused: 0 };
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
                            assert.ok(!today);
                            tally.refused++;
                            continue;
                        }
                        const read = parseDocument(host, saved, {}).doc;
                        assert.strictEqual(shown(read, true), shown(plain.doc, true), saved);
                        assert.strictEqual(shown(read) === shown(plain.doc), today, saved);
                        tally[today ? 'asToday' : 'changed']++;
                    }
                }
            }
        }
        // Refused, as with `*` for both: mostly a highlight on the whole part, whose `==` then stands between the delimiter and its word.
        assert.deepStrictEqual(tally, { asToday: 146, changed: 505, refused: 213 });
    });
});
