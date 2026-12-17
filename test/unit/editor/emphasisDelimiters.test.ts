import * as assert from 'assert';
import { Mark, Node } from 'prosemirror-model';
import { EditorState, Transaction } from 'prosemirror-state';
import { fidelityPlugin, parseDocument, serializeDocument } from '../../../src/editor';
import { attrsEngineFor, currentInlineDefinition } from '../../../src/editor/inlineEngine';
import { editorSchema as S } from '../../../src/editor/schema';
import { causeReason, literalNotReadBack } from '../../../src/editor/serialize';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { hostEngine, topChildren, touched } from './helpers';

/**
 * #226: the six delimiters are six marks a stylesheet draws in six colours —
 * `*x*` `<i>`, `_x_` `<em>`, `**x**` `<b>`, `__x__` `<strong>`, `~~x~~` `<s>`,
 * `==x==` `<mark>` — so the save never writes one for another. Where an edit
 * leaves a `_` or `__` run against a letter, which CommonMark cannot read as
 * emphasis there, the save keeps the delimiter and the edit is refused (the
 * mark would be lost), rather than written `*x*` in another colour. Text typed
 * there gets a space instead (`markSpace.test.ts`); these are the edits themselves,
 * as a paste makes them.
 */

interface Kind {
    delimiter: string;
    mark: () => Mark;
    /** Whether the parser reads the delimiter next to a letter (CommonMark: `*` yes, `_` no). */
    insideWords: boolean;
    /** What a refusal calls the mark (`markNoun`). */
    noun: string;
}

const SIX: readonly Kind[] = [
    { delimiter: '*', mark: () => S.marks.em.create({ markup: '*' }), insideWords: true, noun: 'italic text' },
    { delimiter: '_', mark: () => S.marks.em.create({ markup: '_' }), insideWords: false, noun: 'emphasis' },
    { delimiter: '**', mark: () => S.marks.strong.create({ markup: '**' }), insideWords: true, noun: 'bold text' },
    { delimiter: '__', mark: () => S.marks.strong.create({ markup: '__' }), insideWords: false, noun: 'strong emphasis' },
    { delimiter: '~~', mark: () => S.marks.strike.create(), insideWords: true, noun: 'strikethrough' },
    { delimiter: '==', mark: () => S.marks.mark.create(), insideWords: true, noun: 'highlight' },
];

const t = (text: string, ...marks: Mark[]) => S.text(text, marks);

/** A paragraph holding `content`, as an edit leaves it: written by rule, no source slice. */
const paragraph = (...content: Node[]) => touched(S.nodes.paragraph.create(null, content));

const write = (doc: Node) => serializeDocument({ doc, eol: '\n', tail: '' }, { defaultWrap: 90 });
const writeParagraph = (p: Node) => write(S.nodes.doc.create(null, [p]));

/** Each character that is not white space with its marks' kinds — emphasis by its delimiter: the colour the page draws. */
function kinds(node: Node): string {
    const out: string[] = [];
    node.descendants(child => {
        if (child.isText) {
            const key = child.marks.map(m => (m.type.name === 'em' || m.type.name === 'strong' ? `${m.type.name}${String(m.attrs.markup)}` : m.type.name)).sort().join('+');
            for (const ch of child.text ?? '') {
                if (/\S/.test(ch)) {
                    out.push(`${ch}[${key}]`);
                }
            }
        }
    });
    return out.join(' ');
}

/** `text` read by the host's engine: its first block. */
const readBack = (text: string) => topChildren(parseDocument(hostEngine(), text, {}).doc)[0];

/** The page's state for `text`, with the fidelity plugin the save's check reads. */
function stateOf(text: string): EditorState {
    const definition = currentInlineDefinition();
    return EditorState.create({ doc: parseDocument(attrsEngineFor(definition), text, {}, definition).doc, plugins: [fidelityPlugin()] });
}

/** The position before the first `needle` in `doc`'s text. */
function posOf(doc: Node, needle: string): number {
    let found = -1;
    doc.descendants((node, pos) => {
        if (found < 0 && node.isText && (node.text ?? '').includes(needle)) {
            found = pos + (node.text ?? '').indexOf(needle);
        }
        return found < 0;
    });
    assert.ok(found >= 0, `no ${needle}`);
    return found;
}

/** `tr` let through and applied: what the save writes. */
function saved(state: EditorState, tr: Transaction): string {
    assert.strictEqual(noteRefusal(tr), null);
    return write(state.apply(tr).doc);
}

const lost = (noun: string) => causeReason({ kind: 'lost', noun });

suite('Editor emphasis delimiters: a mark keeps its delimiter, its colour (#226)', () => {
    for (const kind of SIX) {
        const d = kind.delimiter;
        for (const [glue, before, after] of [['no letter', 'Ein ', ' hier.'], ['a letter before', 'Ein X', ' hier.'], ['a letter after', 'Ein ', 'Y hier.'], ['letters on both sides', 'Ein X', 'Y hier.']] as const) {
            const glued = glue !== 'no letter';
            const readable = !glued || kind.insideWords;
            test(`${d}check${d} with ${glue}: written with ${d}, ${readable ? 'and read back as the same mark' : 'and refused: the parser would read text'}`, () => {
                const p = paragraph(t(before), t('check', kind.mark()), t(after));
                const written = writeParagraph(p);
                assert.strictEqual(written, `${before}${d}check${d}${after}\n`);
                const verdict = literalNotReadBack(p);
                if (readable) {
                    assert.strictEqual(verdict?.cause ?? verdict?.literal ?? null, null, written);
                    assert.strictEqual(kinds(readBack(written)), kinds(p), written);
                } else {
                    assert.deepStrictEqual(verdict?.cause, { kind: 'lost', noun: kind.noun }, written);
                    // The refusal is the parser's: the text it would save holds no such mark.
                    assert.notStrictEqual(kinds(readBack(written)), kinds(p), written);
                }
            });
        }
    }

    test('nested marks keep both delimiters; a `_` run against a letter is refused, never written as `*`', () => {
        const green = () => S.marks.em.create({ markup: '_' });
        const violet = () => S.marks.strong.create({ markup: '**' });
        const blue = () => S.marks.strong.create({ markup: '__' });
        const yellow = () => S.marks.em.create({ markup: '*' });
        for (const [content, wanted, refused] of [
            // Green around violet, a letter before: the `_` cannot open there. Violet around green, the
            // same: whichever order the writer takes, a `_` or the `**` before it stands against the letter.
            [[t('Ein X'), t('check', green(), violet()), t(' hier.')], 'Ein X_**check**_ hier.\n', 'emphasis'],
            [[t('Ein X'), t('che', green(), violet()), t('ck', violet()), t(' hier.')], 'Ein X_**che**_**ck** hier.\n', 'emphasis'],
            // Inside the word, flanked by spaces: both read back.
            [[t('Ein '), t('che', green()), t('ck', green(), violet()), t(' hier.')], 'Ein _che**ck**_ hier.\n', null],
            [[t('Ein '), t('che', blue()), t('ck', blue(), yellow()), t(' hier.')], 'Ein __che*ck*__ hier.\n', null],
            // A delimiter beside another is beside punctuation, not a letter: these read back.
            [[t('Ein '), t('foo', yellow()), t('abc', green()), t(' hier.')], 'Ein *foo*_abc_ hier.\n', null],
            [[t('Ein '), t('foo', green()), t('abc', violet()), t(' hier.')], 'Ein _foo_**abc** hier.\n', null],
            // Blue then green: `___` between two letters neither opens nor closes — refused, not `**foo***abc*`.
            [[t('Ein '), t('foo', blue()), t('abc', green()), t(' hier.')], 'Ein __foo___abc_ hier.\n', 'strong emphasis'],
            // The space the writer moves out of a run stands between it and the letter before: still `__`, not `**`.
            [[t('Ein '), t('foo', yellow()), t(' abc', yellow(), blue()), t(' hier.')], 'Ein *foo __abc__* hier.\n', null],
        ] as const) {
            const p = paragraph(...content);
            const written = writeParagraph(p);
            assert.strictEqual(written, wanted);
            const verdict = literalNotReadBack(p);
            if (refused === null) {
                assert.strictEqual(verdict?.cause ?? verdict?.literal ?? null, null, written);
                assert.strictEqual(kinds(readBack(written)), kinds(p), written);
            } else {
                assert.deepStrictEqual(verdict?.cause, { kind: 'lost', noun: refused }, written);
            }
        }
    });

    for (const [name, content, wanted] of [
        ['green', [t('dort https://example.com/a', S.marks.em.create({ markup: '_' })), t(' hier.')], '_dort <https://example.com/a>_ hier.'],
        ['blue, a full stop after it', [t('dort https://example.com/a', S.marks.strong.create({ markup: '__' })), t('.')], '__dort <https://example.com/a>__.'],
        ['blue in yellow', [t('dort https://example.com/a', S.marks.em.create({ markup: '*' }), S.marks.strong.create({ markup: '__' })), t(' hier.')], '*__dort <https://example.com/a>__* hier.'],
        ['with a `_` in the address', [t('dort https://example.com/a_b', S.marks.em.create({ markup: '_' })), t(' hier.')], '_dort <https://example.com/a_b>_ hier.'],
        // Not where the engine ends the address itself, nor where another delimiter or a word follows.
        ['in brackets', [t('(https://example.com/a)', S.marks.em.create({ markup: '_' })), t(' hier.')], '_(https://example.com/a)_ hier.'],
        ['a host alone', [t('dort https://example.com', S.marks.em.create({ markup: '_' })), t(' hier.')], '_dort https://example.com_ hier.'],
        ['a word after it', [t('dort https://example.com/a hier', S.marks.em.create({ markup: '_' })), t('.')], '_dort https://example.com/a hier_.'],
        ['yellow', [t('dort https://example.com/a', S.marks.em.create({ markup: '*' })), t(' hier.')], '*dort https://example.com/a* hier.'],
        ['no mark', [t('dort https://example.com/a hier.')], 'dort https://example.com/a hier.'],
    ] as const) {
        test(`a URL at a run's end (${name}): ${wanted}, read back as shown`, () => {
            const p = paragraph(t('Siehe '), ...content);
            const written = writeParagraph(p);
            assert.strictEqual(written, `Siehe ${wanted}\n`);
            assert.ok(literalNotReadBack(p) === null, written);
            assert.strictEqual(kinds(readBack(written)).replace(/\+link|link\+?/g, ''), kinds(p), written);
            // Read from the file, then changed elsewhere in the paragraph, its address is written as it was.
            const state = stateOf(written);
            assert.strictEqual(saved(state, state.tr.insertText('X', 1)), `X${written}`);
        });
    }

    test('an address typed at the end of a green or blue word: every character is taken', () => {
        for (const d of ['_', '__']) {
            let state = stateOf(`Ein ${d}check${d} hier.\n`);
            let at = posOf(state.doc, 'check') + 5;
            const lines: string[] = [];
            for (const ch of ' https://x.de/a b') {
                const tr = state.tr.insertText(ch, at++);
                assert.strictEqual(noteRefusal(tr), null, ch);
                state = state.apply(tr);
                lines.push(write(state.doc));
            }
            assert.deepStrictEqual(lines.slice(-3), [`Ein ${d}check <https://x.de/a>${d} hier.\n`, `Ein ${d}check <https://x.de/a>${d} hier.\n`, `Ein ${d}check https://x.de/a b${d} hier.\n`]);
        }
    });

    test('a URL a place takes in no other form is written as text, its `_` kept', () => {
        const p = S.nodes.table_cell.create(null, [t('dort https://example.com/a|b', S.marks.em.create({ markup: '_' }))]);
        const table = touched(S.nodes.table.create(null, [S.nodes.table_row.create(null, [S.nodes.table_header.create(null, [t('a')])]), S.nodes.table_row.create(null, [p])]));
        assert.ok(write(S.nodes.doc.create(null, [table])).includes('_dort https:\\//example.com/a\\|b_'), write(S.nodes.doc.create(null, [table])));
        assert.strictEqual(literalNotReadBack(table), null);
    });

    for (const kind of SIX) {
        const d = kind.delimiter;
        test(`a letter put in next to ${d}check${d}: before it ${kind.insideWords ? 'is saved' : 'is refused'}, at its end joins it, after it with no mark ${kind.insideWords ? 'is saved' : 'is refused'}`, () => {
            const state = stateOf(`Ein ${d}check${d} hier.\n`);
            const at = posOf(state.doc, 'check');
            // Before: the space before gives the letter its marks, none.
            const typedBefore = state.tr.insertText('X', at);
            if (kind.insideWords) {
                const out = saved(state, typedBefore);
                assert.strictEqual(out, `Ein X${d}check${d} hier.\n`);
                assert.strictEqual(kinds(readBack(out)), kinds(state.apply(typedBefore).doc.child(0)));
            } else {
                assert.strictEqual(noteRefusal(typedBefore), lost(kind.noun));
            }
            // At its end: the mark is inclusive, the letter is in it.
            assert.strictEqual(saved(state, state.tr.insertText('Y', at + 5)), `Ein ${d}checkY${d} hier.\n`);
            // After it with no mark (as where the formatting is turned off).
            const typedAfter = state.tr.insert(at + 5, t('Y'));
            if (kind.insideWords) {
                assert.strictEqual(saved(state, typedAfter), `Ein ${d}check${d}Y hier.\n`);
            } else {
                assert.strictEqual(noteRefusal(typedAfter), lost(kind.noun));
            }
            // The space before it deleted: the word before glues to it.
            const joined = state.tr.delete(at - 1, at);
            if (kind.insideWords) {
                assert.strictEqual(saved(state, joined), `Ein${d}check${d} hier.\n`);
            } else {
                assert.strictEqual(noteRefusal(joined), lost(kind.noun));
            }
        });
    }

    test('a letter at the start of a paragraph before _check_ takes its mark: saved green', () => {
        for (const d of ['_', '__']) {
            const state = stateOf(`${d}check${d} hier.\n`);
            assert.strictEqual(saved(state, state.tr.insertText('X', posOf(state.doc, 'check'))), `${d}Xcheck${d} hier.\n`);
        }
    });

    test('an edit in one paragraph leaves the others byte for byte, all six delimiters as written', () => {
        const first = 'Erster  Absatz mit _grün_ und *gelb*.';
        const third = 'Dritter __blau__  und **violett**, ~~rot~~ und ==orange==.';
        const state = stateOf(`${first}\n\nZweiter Absatz _check_ hier.\n\n${third}\n`);
        const at = posOf(state.doc, 'check');
        assert.strictEqual(saved(state, state.tr.insertText('Y', at + 5)), `${first}\n\nZweiter Absatz _checkY_ hier.\n\n${third}\n`);
        // The refused edit is not applied: nothing is written for it.
        assert.strictEqual(noteRefusal(state.tr.insertText('X', at)), lost('emphasis'));
    });
});
