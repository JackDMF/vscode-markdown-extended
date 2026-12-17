import * as assert from 'assert';
import { Node } from 'prosemirror-model';
import { EditorState, Transaction } from 'prosemirror-state';
import { fidelityPlugin, parseDocument, serializeDocument } from '../../../src/editor';
import { DEFAULT_INLINE_ENGINE, attrsEngineFor, currentInlineDefinition } from '../../../src/editor/inlineEngine';
import { setInlineEngine } from '../../../src/editor/serialize';
import { addressPlugin } from '../../../src/editor/webview/addresses';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { editorPlugins } from '../../../src/editor/webview/plugins';
import { VERBS, addressCases, holderCases, smilesInNote, sweepAddresses, sweepHeld, sweepVerbs, verbOnAddress } from './addressSweep';
import { hostEngine, touched, typeText } from './helpers';

/**
 * #231: a web address typed in the Visual Editor lost characters — the save
 * escaped a `_` in it, which the parser reads as a character of the address, or
 * the parser read a closing `==` into it, and the keystroke was refused. An
 * address is written as it stands, in `<…>` only where the parser needs that,
 * and one the file holds keeps its bytes.
 */

/** The page's state for `text`, with the plugin that keeps a link's target in step. */
function stateOf(text: string): EditorState {
    const definition = currentInlineDefinition();
    return EditorState.create({ doc: parseDocument(attrsEngineFor(definition), `${text}\n`, {}, definition).doc, plugins: [addressPlugin(), fidelityPlugin()] });
}

const write = (doc: Node) => serializeDocument({ doc, eol: '\n', tail: '' }, { defaultWrap: 200 }).trim();

/** The position `offset` characters after the start of the first `needle` in `doc`'s text. */
function posOf(doc: Node, needle: string, offset: number): number {
    let found = -1;
    doc.descendants((node, pos) => {
        const at = found < 0 && node.isText ? (node.text ?? '').indexOf(needle) : -1;
        if (at >= 0) {
            found = pos + at + offset;
        }
        return found < 0;
    });
    assert.ok(found >= 0, `no ${needle}`);
    return found;
}

/** The text of each link and where it leads. */
function links(doc: Node): string[] {
    const out: string[] = [];
    doc.descendants(node => {
        const link = node.marks.find(m => m.type.name === 'link');
        if (link !== undefined) {
            out.push(`${node.text ?? ''} -> ${String(link.attrs.href)}`);
        }
    });
    return out;
}

/** `pieces` put in one after the other right after the first `after` in `source`, each taken: the state then. `null`: the character before the caret deleted. */
function typed(source: string, after: string, pieces: Iterable<string | null>): EditorState {
    let state = stateOf(source);
    let at = posOf(state.doc, after, after.length);
    for (const piece of pieces) {
        const tr = piece === null ? state.tr.delete(at - 1, at) : typeText(state, piece, at);
        assert.strictEqual(noteRefusal(tr), null, `${JSON.stringify(piece)} in ${write(state.doc)}`);
        state = state.applyTransaction(tr).state;
        at += piece === null ? -1 : piece.length;
    }
    return state;
}

suite('Editor addresses: typed and pasted whole (#231)', () => {
    for (const [source, text, wanted] of [
        ['Ein x hier.', ' https://x.de/a_c', 'Ein x https://x.de/a_c hier.'],
        ['Ein x hier.', ' https://x.de/a%20b', 'Ein x https://x.de/a%20b hier.'],
        ['Ein x hier.', ' https://x.de/%C3%A4', 'Ein x https://x.de/%C3%A4 hier.'],
        ['Ein x hier.', ' https://x.de/~user/a*b', 'Ein x https://x.de/~user/a*b hier.'],
        ['Ein x hier.', ' https://x.de/Foo_(Bar)', 'Ein x https://x.de/Foo_(Bar) hier.'],
        ['Ein x hier.', ' https://x.de/größe?q=a_b&c=d%20#e_(f)', 'Ein x https://x.de/größe?q=a_b&c=d%20#e_(f) hier.'],
        ['Ein x', ' https://x.de/a_', 'Ein x https://x.de/a_'],
        ['Ein x hier.', ' www.x.de/Foo_(Bar)', 'Ein x www.x.de/Foo_(Bar) hier.'],
        ['Ein x hier.', ' //x.de/Foo_(Bar)%20', 'Ein x //x.de/Foo_(Bar)%20 hier.'],
        ['Ein x hier.', ' a_@x.de', 'Ein x a_@x.de hier.'],
        // The brackets round an address are the text's: no backslash, which would belong to the address.
        ['Ein x hier.', ' [siehe https://x.de/a]', 'Ein x \\[siehe https://x.de/a] hier.'],
        ['Ein x hier.', ' https://x.de/a*', 'Ein x https://x.de/a* hier.'],
        ['Ein x hier.', ' https://x.de/a!!', 'Ein x https://x.de/a!! hier.'],
        // At a run's end: `<…>` where the closing delimiter would be read into the address, and only there.
        ['Ein ==x== hier.', ' https://x.de/a_c', 'Ein ==x <https://x.de/a_c>== hier.'],
        ['Ein ==x== hier.', ' https://x.de/a%20b.', 'Ein ==x <https://x.de/a%20b>.== hier.'],
        ['Ein ~~x~~ hier.', ' https://x.de/a~b', 'Ein ~~x <https://x.de/a~b>~~ hier.'],
        ['Ein _x_ hier.', ' https://x.de/Foo_(Bar)', 'Ein _x <https://x.de/Foo_(Bar)>_ hier.'],
        ['Ein __x__ hier.', ' https://x.de/a', 'Ein __x <https://x.de/a>__ hier.'],
        ['Ein *x* hier.', ' https://x.de/a_c', 'Ein *x https://x.de/a_c* hier.'],
        ['Ein **x** hier.', ' https://x.de/a_c', 'Ein **x https://x.de/a_c** hier.'],
        ['Ein ==x== hier.', ' https://x.de/a_c b', 'Ein ==x https://x.de/a_c b== hier.'],
        ['Ein ==x== hier.', ' (https://x.de/a)', 'Ein ==x (https://x.de/a)== hier.'],
        // No address yet, but one with the closing `==` read into it.
        ['Ein ==x== hier.', ' https://', 'Ein ==x https:\\//== hier.'],
        // A single `=` at a highlight's end, in an address the parser reads no link in and in any text.
        ['Ein ==x== hier.', ' www.x.de/?a=b', 'Ein ==x www.x.de/?a=b== hier.'],
        ['Ein ==x== hier.', ' a=', 'Ein ==x a\\=== hier.'],
    ] as const) {
        test(`${source} + ${JSON.stringify(text)}: ${wanted}`, () => {
            for (const pieces of [text, [text]]) {
                const state = typed(source, 'x', pieces);
                assert.strictEqual(state.doc.textContent, source.replace(/[*_~=]/g, '').replace('x', `x${text}`), 'on the page');
                assert.strictEqual(write(state.doc), wanted);
            }
        });
    }

    test('in a sidenote, a sidebar, a list, a heading and a table cell', () => {
        for (const [source, wanted] of [
            ['A ++r|nx++ b', 'A ++r|nx https://x.de/a_(b)%20++ b'],
            ['A $nx$ b', 'A $nx https://x.de/a_(b)%20$ b'],
            ['- nx', '- nx https://x.de/a_(b)%20'],
            ['## nx', '## nx https://x.de/a_(b)%20'],
        ] as const) {
            assert.strictEqual(write(typed(source, 'nx', ' https://x.de/a_(b)%20').doc), wanted);
        }
        assert.match(write(typed('| a |\n|---|\n| nx |', 'nx', ' https://x.de/a_(b)%20').doc), /\| nx https:\/\/x\.de\/a_\(b\)%20 \|$/);
    });

    test('with the preview\'s linkify off an address is text, escaped as any text', () => {
        setInlineEngine({ ...DEFAULT_INLINE_ENGINE, linkify: false });
        try {
            assert.strictEqual(write(typed('Ein ==x== hier.', 'x', ' https://x.de/a_(b)%20').doc), 'Ein ==x https://x.de/a\\_(b)%20== hier.');
        } finally {
            setInlineEngine(DEFAULT_INLINE_ENGINE);
        }
    });

    test('a subset of the sweep, every keystroke read back: none refused, none read otherwise, no `<…>` where the bare address reads back', function () {
        this.timeout(120000);
        const tally = sweepAddresses(addressCases(), 37, 5, true);
        assert.ok(tally.cases > 1400, `${tally.cases} cases`);
        assert.deepStrictEqual({ refused: tally.refused, wrong: tally.wrong, needless: tally.needless }, { refused: [], wrong: [], needless: [] });
    });

    test('a subset in notes, sidebars, cells, lists, quotes and headings', function () {
        this.timeout(120000);
        const tally = sweepAddresses([...holderCases()].filter(c => !smilesInNote(c)), 41, 7, true);
        assert.ok(tally.cases > 1700, `${tally.cases} cases`);
        assert.deepStrictEqual({ refused: tally.refused, wrong: tally.wrong, needless: tally.needless }, { refused: [], wrong: [], needless: [] });
    });

    test('a note\'s marker in an address: one is the address\', two or one at its edge the note\'s', () => {
        for (const [source, text, wanted] of [
            ['A ++r|nx++ b', ' https://x.de/a+b_c', 'A ++r|nx https://x.de/a+b_c++ b'],
            ['A !!r|nx!! b', ' https://x.de/a!b_c', 'A !!r|nx https://x.de/a!b_c!! b'],
            ['A ++nx|r++ b', ' https://x.de/a+b_c', 'A ++nx https://x.de/a+b_c|r++ b'],
            ['A ++r|nx++ b', ' https://x.de/a++b', 'A ++r|nx https:\\//x.de/a\\+\\+b++ b'],
            ['A !!r|nx!! b', ' https://x.de/a!!', 'A !!r|nx <https://x.de/a>\\!&#33;!! b'],
        ] as const) {
            assert.strictEqual(write(typed(source, 'nx', text).doc), wanted);
        }
    });

    test('a single `=` is escaped right inside a highlight alone, not after one', () => {
        for (const [source, wanted] of [['Ein ==a=== b', 'EinX ==a=== b'], ['Ein ==a== = b', 'EinX ==a== = b'], ['Ein ===a== b', 'EinX ===a== b'], ['Ein ==\\=a\\=== b', 'EinX ==\\=a\\=== b']] as const) {
            assert.strictEqual(write(typed(source, 'Ein', 'X').doc), wanted);
        }
    });
});

suite('Editor addresses: another extension in the engine (#231)', () => {
    test('a rule of its own that makes an address readable gets the text alone', () => {
        const md = hostEngine([engine => {
            engine.inline.ruler.before('text', 'theirs', ((state: { src: string; pos: number; push(type: string, tag: string, nesting: number): { content: string } }, silent: boolean) => {
                if (!state.src.startsWith('%%%', state.pos)) {
                    return false;
                }
                if (!silent) {
                    state.push('text', '', 0).content = engine.normalizeLinkText('https://x.de/a%20b');
                }
                state.pos += 3;
                return true;
            }) as never);
            return engine;
        }]);
        const read = parseDocument(md, 'Ein %%% und https://x.de/c%20d.\n', {}).doc;
        assert.strictEqual(read.textContent, 'Ein https://x.de/a b und https://x.de/c d.');
        assert.strictEqual(md.normalizeLinkText('https://x.de/a%20b'), 'https://x.de/a b');
    });

    test('a www address it has linkify read keeps its bytes', () => {
        const md = hostEngine([engine => {
            (engine.linkify as unknown as { set(options: object): void }).set({ fuzzyLink: true });
            return engine;
        }]);
        for (const source of ['Ein www.example.com/ä%20b hier.', 'Ein ==x www.example.com/ä== hier.']) {
            const paragraph = parseDocument(md, `${source}\n`, {}).doc.firstChild as Node;
            assert.strictEqual(links(paragraph).length, 1);
            assert.strictEqual(write(paragraph.type.schema.nodes.doc.create(null, [touched(paragraph)])), source);
        }
    });
});

suite('Editor addresses: those the file holds (#231)', () => {
    for (const source of [
        'Ein https://x.de/a%20b hier.', 'Ein <https://x.de/a%20b> hier.', 'Ein https://x.de/%C3%A4 und https://x.de/ä hier.', 'Ein <https://x.de/ä> hier.',
        'Ein https://xn--mller-kva.de/a hier.', 'Ein //x.de/a%20b hier.', 'Ein ==x <https://x.de/a>== hier.', 'Ein _x <https://x.de/a%20b>_ hier.', 'Ein ==https://x.de/a%20b y== hier.',
        'Ein <https://x.de/a>b hier.', 'Ein (https://x.de/a) hier.', 'Ein \\[siehe https://x.de/a%20b] hier.', 'Ein https://x.de/a!! Ja.', 'Ein https://x.de/a* hier.', 'Ein www.x.de/Foo_(Bar) hier.',
        'Ein a_b@x.de und <a_b@x.de> hier.', 'Ein ++r|https://x.de/a%20b++ hier.', 'Ein [https://x.de/a b](https://x.de/a%20b) hier.', 'Ein <vscode://x/a%20b> hier.',
        'Ein https://x.de/a%20b, https://x.de/a%20b und https://x.de/a%20bc.',
    ]) {
        test(`${source}: kept when something else in the paragraph changes`, () => {
            assert.strictEqual(write(typed(source, 'Ein', 'X').doc), source.replace('Ein', 'EinX'));
        });
    }

    test('a highlight put on one that stood bare: <…>, not [text](address)', () => {
        const state = stateOf('Ein https://x.de/a%20b hier.');
        const from = posOf(state.doc, 'https', 0);
        const tr = state.tr.addMark(from, from + 'https://x.de/a b'.length, state.schema.marks.mark.create());
        assert.strictEqual(noteRefusal(tr), null);
        assert.strictEqual(write(state.applyTransaction(tr).state.doc), 'Ein ==<https://x.de/a%20b>== hier.');
    });

    for (const [source, after, pieces, wanted, link] of [
        ['Ein <https://x.de/a> hier.', 'x.de/a', 'b_c', 'Ein <https://x.de/ab_c> hier.', 'https://x.de/ab_c -> https://x.de/ab_c'],
        ['Ein https://x.de/a hier.', 'x.de/a', 'b_c', 'Ein https://x.de/ab_c hier.', 'https://x.de/ab_c -> https://x.de/ab_c'],
        ['Ein ==x <https://x.de/a>== hier.', 'x.de/a', 'b', 'Ein ==x <https://x.de/ab>== hier.', 'https://x.de/ab -> https://x.de/ab'],
        // A full stop ends the sentence, until more of the address follows it.
        ['Ein <https://x.de/a> hier.', 'x.de/a', '.', 'Ein <https://x.de/a>. hier.', 'https://x.de/a -> https://x.de/a'],
        ['Ein <https://x.de/a> hier.', 'x.de/a', '.html', 'Ein <https://x.de/a.html> hier.', 'https://x.de/a.html -> https://x.de/a.html'],
        ['Ein https://x.de/a hier.', 'x.de/a', ' b', 'Ein https://x.de/a b hier.', 'https://x.de/a -> https://x.de/a'],
        // In its middle, and at its end taken away.
        ['Ein https://x.de/ac hier.', 'x.de/a', 'b', 'Ein https://x.de/abc hier.', 'https://x.de/abc -> https://x.de/abc'],
        ['Ein https://x.de/ac hier.', 'x.de/ac', [null], 'Ein https://x.de/a hier.', 'https://x.de/a -> https://x.de/a'],
        ['Ein https://x.de/a%20c hier.', 'a c', 'd%20e', 'Ein https://x.de/a%20cd%20e hier.', 'https://x.de/a cd%20e -> https://x.de/a%20cd%20e'],
        ['Ein https://x.de/a%20c hier.', 'x.de/a', 'b', 'Ein https://x.de/ab%20c hier.', 'https://x.de/ab c -> https://x.de/ab%20c'],
        ['Ein https://x.de/ac hier.', 'x.de/a', ' ', 'Ein https://x.de/a c hier.', 'https://x.de/a -> https://x.de/a'],
        ['Ein <a@x.de> hier.', 'a@x.de', '.at', 'Ein <a@x.de.at> hier.', 'a@x.de.at -> mailto:a@x.de.at'],
        ['Ein <vscode://x/a> hier.', 'x/a', 'b', 'Ein <vscode://x/ab> hier.', 'vscode://x/ab -> vscode://x/ab'],
        // A link with a text of its own is no address: what is typed after it stays outside.
        ['Ein [Seite](https://x.de/a) hier.', 'Seite', 'n', 'Ein [Seite](https://x.de/a)n hier.', 'Seite -> https://x.de/a'],
    ] as const) {
        test(`${source} + ${JSON.stringify(pieces)} after ${after}: ${wanted}`, () => {
            const state = typed(source, after, pieces);
            assert.deepStrictEqual([write(state.doc), links(state.doc)], [wanted, [link]]);
            // Read again, it is the same link.
            assert.deepStrictEqual(links(stateOf(wanted).doc).map(l => l.split(' -> ')[1]), [link.split(' -> ')[1]]);
        });
    }

    test('text that is no address any more is no link', () => {
        const state = typed('Ein https://x.de/a hier.', 'https:/', [null]);
        assert.deepStrictEqual([write(state.doc), links(state.doc)], ['Ein https:/x.de/a hier.', []]);
    });

    test('in every place a file holds one, its bytes stay', () => {
        // But a backtick in an address in a cell, which the table's own reading takes for code.
        const { cases, changed } = sweepHeld();
        assert.ok(cases > 3000, `${cases} cases`);
        assert.deepStrictEqual(changed.filter(c => !c.includes('`')), []);
    });

    for (const [name, source, edit, wanted] of [
        ['typed on in the word beside it', 'The <https://example.com>-Page is.', s => typeText(s, 's', posOf(s.doc, 'Page', 4)), 'The <https://example.com>-Pages is.'],
        ['a letter of that word deleted', 'The <https://example.com>-Page is.', s => s.tr.delete(posOf(s.doc, 'Page', 1), posOf(s.doc, 'Page', 2)), 'The <https://example.com>-Pge is.'],
        ['that word typed over', 'The <https://example.com>-Page is.', s => typeText(s, 'H', posOf(s.doc, 'Page', 0), posOf(s.doc, 'Page', 4)), 'The <https://example.com>-H is.'],
        ['the paragraph made a heading', 'The <https://example.com>-Page', s => s.tr.setBlockType(1, 1, s.schema.nodes.heading, { level: 2 }), '## The <https://example.com>-Page'],
        ['its content pasted elsewhere', 'The <https://example.com>-Page is.\n\nEnd', s => s.tr.replaceWith(posOf(s.doc, 'End', 3), posOf(s.doc, 'End', 3), (s.doc.firstChild as Node).content), 'The <https://example.com>-Page is.\n\nEndThe <https://example.com>-Page is.'],
        ['text pasted at its end', 'The <https://example.com> is.', s => s.tr.insertText('/a', posOf(s.doc, '.com', 4)).setMeta('paste', true).setMeta('uiEvent', 'paste'), 'The <https://example.com>/a is.'],
        ['the word beside a mail address', '<info@example.com>-Page is.', s => typeText(s, 's', posOf(s.doc, 'Page', 4)), '<info@example.com>-Pages is.'],
        ['the next paragraph joined to it', 'See <https://example.com>\n\nWord here', s => s.tr.join((s.doc.firstChild as Node).nodeSize), 'See <https://example.com>Word here'],
        ['the space after it deleted', 'See <https://example.com> Word', s => s.tr.delete(posOf(s.doc, ' Word', 0), posOf(s.doc, ' Word', 1)), 'See <https://example.com>Word'],
        ['the space after a bare one deleted', 'See https://example.com Word', s => s.tr.delete(posOf(s.doc, ' Word', 0), posOf(s.doc, ' Word', 1)), 'See <https://example.com>Word'],
    ] as [string, string, (state: EditorState) => Transaction, string][]) {
        test(`text that stood after an address stays outside its link: ${name}`, () => {
            const state = stateOf(source);
            const tr = edit(state);
            assert.strictEqual(noteRefusal(tr), null);
            const next = state.applyTransaction(tr).state;
            assert.deepStrictEqual([write(next.doc), links(next.doc).every(l => /^(?:https:\/\/example\.com|info@example\.com) -> /.test(l))], [wanted, true]);
        });
    }

    for (const { name } of VERBS) {
        test(`text a verb or a paste puts right after an address stays outside its link: ${name}`, () => {
            const { refused, before, after, written } = verbOnAddress('https://example.com/a', name);
            assert.strictEqual(refused, false, written);
            assert.deepStrictEqual(before, ['https://example.com/a -> https://example.com/a']);
            assert.deepStrictEqual(after, before, written);
        });
    }

    test('the same for every address', () => {
        const { cases, changed } = sweepVerbs();
        assert.ok(cases > 400, `${cases} cases`);
        assert.deepStrictEqual(changed, []);
    });

    test('typed at its end, only what is typed is taken in, not the text after it', () => {
        for (const [source, text, wanted] of [
            ['The <https://example.com/a>-Page is.', 'bc', 'The <https://example.com/abc>-Page is.'],
            ['The <https://example.com/a>-Page is.', '.html', 'The <https://example.com/a.html>-Page is.'],
            ['The <https://example.com/a> is.', '_(b)', 'The <https://example.com/a_(b)> is.'],
            // A word joined to a host with a hyphen is no other host.
            ['The <https://example.com/a> is.', '-b', 'The <https://example.com/a-b> is.'],
        ] as const) {
            assert.strictEqual(write(typed(source, '/a', text).doc), wanted);
        }
        assert.strictEqual(write(typed('The <https://example.com> is.', '.com', '-Page').doc), 'The <https://example.com>-Page is.');
        // Typed, then something else edited: what stands there now stood there before.
        let state = typed('The <https://example.com/a> is.', '/a', '.');
        state = state.applyTransaction(typeText(state, 'X', 1)).state;
        state = state.applyTransaction(typeText(state, 'Y', posOf(state.doc, '. is', 1))).state;
        assert.strictEqual(write(state.doc), 'XThe <https://example.com/a>.Y is.');
    });

    test('text pasted into the middle of an address is the address\', its end is not cut off', () => {
        const state = stateOf('See https://x.de/ac here.');
        const at = posOf(state.doc, '/a', 2);
        const tr = state.tr.replaceWith(at, at, state.schema.text('/b%20')).setMeta('paste', true).setMeta('uiEvent', 'paste');
        const next = state.applyTransaction(tr).state;
        assert.deepStrictEqual([write(next.doc), links(next.doc)], ['See https://x.de/a/b%20c here.', ['https://x.de/a/b%20c -> https://x.de/a/b%20c']]);
    });

    for (const [source, after, pieces, wanted] of [
        ['Ein [https://x.de/abc](https://x.de/abc) hier.', '/ab', 'x', 'Ein [https://x.de/abxc](https://x.de/abxc) hier.'],
        ['Ein [https://x.de/abc](https://x.de/abc) hier.', '/abc', '_d', 'Ein [https://x.de/abc_d](https://x.de/abc_d) hier.'],
        ['Ein [https://x.de/abc](https://x.de/abc "T") hier.', '/abc', [null], 'Ein [https://x.de/ab](https://x.de/ab "T") hier.'],
        // A text of its own, or one that becomes it, keeps the address.
        ['Ein [https://x.de/abc](https://x.de/abc) hier.', '/ab', ' ', 'Ein [https://x.de/ab c](https://x.de/abc) hier.'],
        ['Ein [https://x.de](https://x.de/abc) hier.', 'x.d', 'x', 'Ein [https://x.dxe](https://x.de/abc) hier.'],
        ['Ein [Seite](https://x.de/abc) hier.', 'Sei', 'x', 'Ein [Seixte](https://x.de/abc) hier.'],
    ] as const) {
        test(`${source} + ${JSON.stringify(pieces)} after ${after}: ${wanted}`, () => {
            assert.strictEqual(write(typed(source, after, pieces).doc), wanted);
        });
    }

    test('an emoji beside an address an edit changes is judged with the link followed: the page shows what the file reads', () => {
        const definition = currentInlineDefinition();
        const parsed = (text: string) => parseDocument(attrsEngineFor(definition), `${text}\n`, {}, definition).doc;
        const emoji = (doc: Node) => {
            let count = 0;
            doc.descendants(node => {
                count += node.type.name === 'emoji' ? 1 : 0;
            });
            return count;
        };
        for (const [source, after, piece] of [['Sa_b@x.de:) z', 'Sa', '"'], ['https://x.de:) z', 'x.d', ' '], ['a@x.de:) z', 'x.d', 'q']]) {
            const before = EditorState.create({ doc: parsed(source), plugins: editorPlugins() });
            const tr = typeText(before, piece, posOf(before.doc, after, after.length));
            assert.strictEqual(noteRefusal(tr), null, source);
            const next = before.applyTransaction(tr).state;
            assert.strictEqual(emoji(next.doc), emoji(parsed(write(next.doc))), write(next.doc));
        }
    });
});
