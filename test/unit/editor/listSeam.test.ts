import * as assert from 'assert';
import { Node } from 'prosemirror-model';
import { history, undo } from 'prosemirror-history';
import { EditorState, TextSelection, Transaction } from 'prosemirror-state';
import { splitListItem } from 'prosemirror-schema-list';
import { ParsedDocument, editorSchema, fidelityPlugin, parseDocument, serializeDocument } from '../../../src/editor';
import { DEFAULT_INLINE_ENGINE, attrsEngineFor, currentInlineDefinition, inlineEngineDefinition } from '../../../src/editor/inlineEngine';
import { createPositionMap } from '../../../src/editor/positions';
import { OrderedInlineState, causeReason, setInlineEngine } from '../../../src/editor/serialize';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { saidText } from '../../../src/editor/tips';
import { constructsFixture, hostEngine, readText, toCrlf, typeText } from './helpers';

/**
 * A list the file spells with wide markers (`*   a`, its text at column 4) is
 * written narrow (`* a`, at column 2) once it is edited; a block after it that
 * the file indents by less than the old column but not less than the new one
 * must not be read into the list's last item (#244). It is written without that
 * indentation, which said nothing; where the indentation says something —
 * indented code — the edit is refused.
 */
suite('Editor list seam: an indented block after a list with wide markers stays after it (#244)', () => {
    const md = hostEngine();
    const options = { defaultWrap: 90 };
    const MOVED = causeReason({ kind: 'moved', noun: '' });

    suiteSetup(() => setInlineEngine(inlineEngineDefinition(md)));
    suiteTeardown(() => setInlineEngine(DEFAULT_INLINE_ENGINE));

    /** The blocks as nested, with their text; a source block by its text without its lines' indentation and a marker's further spaces. */
    function nesting(node: Node): string {
        if (node.isTextblock) {
            return `${node.type.name}(${JSON.stringify(node.textContent)})`;
        }
        if (node.isLeaf) {
            return `${node.type.name}(${JSON.stringify(((node.attrs.src as string | null) ?? '').replace(/^[ \t]+/gm, '').replace(/^([-*+]) +/gm, '$1 '))})`;
        }
        const children: string[] = [];
        node.forEach(child => {
            children.push(nesting(child));
        });
        return `${node.type.name}[${children.join(' ')}]`;
    }

    interface Edit { parsed: ParsedDocument; state: EditorState; tr: Transaction }

    /** The state of `source`, and the end of the first textblock reading `needle`. */
    function open(source: string, needle: string): { parsed: ParsedDocument; state: EditorState; at: number } {
        const parsed = parseDocument(md, source);
        const state = EditorState.create({ doc: parsed.doc, plugins: [fidelityPlugin()] });
        let at = -1;
        state.doc.descendants((n, pos) => {
            if (at < 0 && n.isTextblock && n.textContent === needle) {
                at = pos + 1 + n.content.size;
            }
            return at < 0;
        });
        assert.ok(at >= 0, `${needle} in ${JSON.stringify(source)}`);
        return { parsed, state, at };
    }

    function type(source: string, needle: string, typed = 'z'): Edit {
        const { parsed, state, at } = open(source, needle);
        return { parsed, state, tr: typeText(state, typed, at) };
    }

    function refusal(tr: Transaction): string | null {
        const said = noteRefusal(tr);
        return said === null ? null : typeof said === 'string' ? said : saidText(said);
    }

    /** What the edit saves, checked: allowed, read back as the page shows it, and written the same once more from there. */
    function saved({ parsed, state, tr }: Edit): string {
        const doc = state.apply(tr).doc;
        const out = serializeDocument({ ...parsed, doc }, options);
        const again = parseDocument(md, out);
        assert.strictEqual(nesting(again.doc), nesting(doc), `reads back: ${JSON.stringify(out)}`);
        assert.strictEqual(refusal(tr), null, out);
        assert.strictEqual(serializeDocument(again, options), out);
        return out;
    }

    /** Each follower as the file has it, indented by two, and as it is saved after the list. */
    const followers: readonly (readonly [string, string, string])[] = [
        ['quote', '  > q\n  > r\n', '> q\n> r\n'],
        ['quote, its second line not indented', '  > q\n> r\n', '> q\n> r\n'],
        ['paragraph', '  text\n  more\n', 'text\nmore\n'],
        ['paragraph with a lazy line and a hard break', '  text  \n more\n', 'text  \nmore\n'],
        ['heading', '  ## Head\n', '## Head\n'],
        ['fence', '  ```js\n  x\n    y\n\n  ```\n', '```js\nx\n  y\n\n```\n'],
        ['fence, a line of it indented by a tab', '  ```\n\tx\n  ```\n', '```\n  x\n```\n'],
        ['bullet list, nested', '  - b\n    - c\n', '- b\n  - c\n'],
        ['numbered list', '  1. b\n     more\n', '1. b\n   more\n'],
        ['admonition', '  !!! note\n      body\n', '!!! note\n    body\n'],
        ['container', '  ::: box\n  body\n  :::\n', '::: box\nbody\n:::\n'],
        ['table', '  a | b\n  - | -\n  1 | 2\n', 'a | b\n- | -\n1 | 2\n'],
        ['rule', '  ---\n', '---\n'],
        ['task list, a source block', '  - [ ] t\n', '- [ ] t\n'],
        ['reference definition', '  [r]: http://x\n', '[r]: http://x\n'],
        // Where a line's indentation is in what is shown, only the first line's goes.
        ['HTML', '  <div>\n    <p>x</p>\n  </div>\n', '<div>\n    <p>x</p>\n  </div>\n'],
        ['code span over two lines', '  `a\n  b`\n', '`a\n  b`\n'],
        // The table rule reads no row that opens with an indented `|`: outdented whole, this text would become a table.
        ['a table\'s lines, which are text while indented', '  | a | b |\n  | - | - |\n', '| a | b |\n  | - | - |\n'],
    ];

    /** Each list as the file has it, and what it is saved as with `z` typed at the end of `a`; its text column is above 2 and then 2 or 3. */
    const lists: readonly (readonly [string, string])[] = [
        ['*   a\n', '* az\n'],
        ['-   a\n', '- az\n'],
        ['+   a\n', '+ az\n'],
        ['*\ta\n', '* az\n'],
        ['*   o\n*   a\n', '* o\n* az\n'],
        ['*   o\n\n*   a\n', '* o\n\n* az\n'],
        ['*   a\n\n    in\n', '* az\n\n  in\n'],
        ['*   a\n    -   in\n', '* az\n  - in\n'],
        ['  *   a\n', '* az\n'],
    ];

    test('each kind of block after each kind of list, one blank line apart', () => {
        for (const [source, list] of lists) {
            for (const [name, block, out] of followers) {
                if (block.startsWith('  - ') && source.startsWith('-')) {
                    continue; // One list with it in the file.
                }
                assert.strictEqual(saved(type(`${source}\n${block}\nEnd.\n`, 'a')), `${list}\n${out}\nEnd.\n`, `${name} after ${JSON.stringify(source)}`);
            }
        }
    });

    test('numbered lists: `1.` reaches a block indented by three, `10.` one that is not outdented at two', () => {
        for (const [source, expected] of [
            ['1.  a\n\n   > q\n', '1. az\n\n> q\n'],
            ['1)  a\n\n   text\n', '1) az\n\ntext\n'],
            // Two columns do not reach `1. `'s text at three: untouched, as is everything `10. ` at four does not reach.
            ['1.  a\n\n  > q\n', '1. az\n\n  > q\n'],
            ['10.  a\n\n   > q\n', '10. az\n\n   > q\n'],
        ] as const) {
            assert.strictEqual(saved(type(source, 'a')), expected);
        }
    });

    test('no blank line between them: the seam stays tight', () => {
        for (const [block, out] of [['  > q\n', '> q\n'], ['  # h\n', '# h\n'], ['  ```\n  x\n  ```\n', '```\nx\n```\n'], ['  - b\n', '- b\n']] as const) {
            assert.strictEqual(saved(type(`*   a\n${block}`, 'a')), `* az\n${out}`);
        }
    });

    test('what the list does not reach is written as the file has it: one space, or no indentation, or a list not edited', () => {
        assert.strictEqual(saved(type('*   a\n\n > q\n > r\n', 'a')), '* az\n\n > q\n > r\n');
        assert.strictEqual(saved(type('* a\n\n > q\n', 'a')), '* az\n\n > q\n');
        assert.strictEqual(saved(type('*   a\n\n  > q\n\nEnd.\n', 'End.')), '*   a\n\n  > q\n\nEnd.z\n');
        for (const [, block] of followers) {
            const source = `*   a\n\n${block}\nEnd.\n`;
            assert.strictEqual(serializeDocument(parseDocument(md, source), options), source);
        }
    });

    test('an outdented list does not take the block after it in turn', () => {
        assert.strictEqual(saved(type('*   a\n\n  - b\n\n  text\n\n  > q\n', 'a')), '* az\n\n- b\n\ntext\n\n  > q\n');
    });

    test('an outdented list with indented code after it keeps its text\'s column, so the code stays after it: only the marker moves', () => {
        for (const [source, expected] of [
            ['*   Punkt\n\n  -  Unterpunkt\n\n    code\n\nEnde.\n', '* Punktz\n\n-    Unterpunkt\n\n    code\n\nEnde.\n'],
            ['*   Punkt\n\n   - b\n\n    code\n', '* Punktz\n\n-    b\n\n    code\n'],
            // Four spaces after the marker at most: one stays before it, which `* `'s text does not reach.
            ['*   Punkt\n\n   -  b\n\n    code\n', '* Punktz\n\n -    b\n\n    code\n'],
            ['1.  Punkt\n\n   - b\n\n    code\n', '1. Punktz\n\n-    b\n\n    code\n'],
            ['*   Punkt\n\n  -  b\n\n\tcode\n', '* Punktz\n\n-    b\n\n\tcode\n'],
            ['*   Punkt\n\n  -  [ ] t\n\n    code\n', '* Punktz\n\n-    [ ] t\n\n    code\n'],
            ['*   Punkt\n\n  -  b\n     more\n  -  c\n\n    code\n', '* Punktz\n\n-    b\n     more\n-    c\n\n    code\n'],
            ['*   Punkt\n\n  2. b\n\n    code\n', '* Punktz\n\n2.   b\n\n    code\n'],
        ] as const) {
            assert.strictEqual(saved(type(source, 'Punkt')), expected);
            assert.strictEqual(saved(type(toCrlf(source), 'Punkt')), toCrlf(expected));
        }
    });

    test('where the outdented block cannot keep the code after it apart, the edit is refused; the next edit elsewhere is not', () => {
        // A tab after the marker, which stops elsewhere once the marker moves.
        for (const source of ['*   Punkt\n\n  1.\tb\n\n    code\n\nEnde.\n', '*   Punkt\n\n  - o\n  1.\tb\n\n    code\n\nEnde.\n']) {
            const { parsed, state, tr } = type(source, 'Punkt');
            const doc = state.apply(tr).doc;
            assert.notStrictEqual(nesting(parseDocument(md, serializeDocument({ ...parsed, doc }, options)).doc), nesting(doc), `would move: ${source}`);
            assert.strictEqual(refusal(tr), MOVED, source);
            assert.strictEqual(refusal(type(source, 'Ende.').tr), null);
        }
    });

    test('a long list is asked by its last item alone: typing in it before an indented block writes and reads no other', () => {
        for (const block of ['  > q\n', ' > q\n', '    code\n']) {
            for (const [marker, wide] of [['*', '*    '], ['1.', '1.   ']] as const) {
                const items = Array.from({ length: 600 }, (_, i) => `${marker === '*' ? wide : `${i + 1}.   `}item ${i}\n`).join('');
                const { state, at } = open(`${items}\n${block}`, 'item 0');
                const written = OrderedInlineState.prototype.renderInline;
                let count = 0;
                let said: string | null = null;
                // The edit's own item is written by the other checks once they know the rest.
                noteRefusal(typeText(state, 'y', at));
                OrderedInlineState.prototype.renderInline = function (this: OrderedInlineState, ...args) {
                    count++;
                    return written.apply(this, args);
                };
                try {
                    said = refusal(typeText(state, 'z', at));
                } finally {
                    OrderedInlineState.prototype.renderInline = written;
                }
                assert.strictEqual(said, block === '    code\n' && marker === '*' ? MOVED : null, `${marker} ${block}`);
                assert.ok(count < 20, `${count} texts written`);
            }
        }
    });

    test('a long list after the one typed in is read at the first key only, and again once the engine changed', () => {
        const items = Array.from({ length: 300 }, (_, i) => `  - item ${i}\n`).join('');
        const { state, at } = open(`*   a\n\n${items}`, 'a');
        const definition = inlineEngineDefinition(md);
        /** How many characters the engine that reads the seams parses while `z`s are typed. */
        const parsed = (typed: string): number => {
            const engine = attrsEngineFor(currentInlineDefinition());
            const parse = engine.parse;
            let length = 0;
            engine.parse = function (this: typeof engine, text: string, env: object) {
                length += text.length;
                return parse.call(this, text, env);
            } as typeof parse;
            try {
                assert.strictEqual(refusal(typeText(state, typed, at)), null);
            } finally {
                engine.parse = parse;
            }
            return length;
        };
        // An engine that reads otherwise: without attributes. The one the tests set is the default's equal.
        const other = { ...definition, attrs: false };
        setInlineEngine(other);
        setInlineEngine(definition);
        assert.ok(parsed('z') > items.length, 'the first key reads it');
        assert.ok(parsed('zz') < 1000, 'the next one does not');
        setInlineEngine(other);
        assert.ok(parsed('zzz') > items.length, 'another engine may read it otherwise');
        setInlineEngine(definition);
        assert.ok(parsed('zzzz') > items.length);
    });

    test('a list of the same kind left right after it is outdented and given another marker', () => {
        const { parsed, state } = open('* a\n\nMiddle.\n\n  * b\n', 'a');
        const middle = state.doc.child(0).nodeSize;
        const tr = state.tr.delete(middle, middle + state.doc.child(1).nodeSize);
        assert.strictEqual(saved({ parsed, state, tr }), '* a\n\n- b\n');
    });

    test('a block inside the item stays in it', () => {
        for (const [source, expected] of [
            ['*   a\n\n    > q\n', '* az\n\n  > q\n'],
            ['*   a\n    > q\n', '* az\n  > q\n'],
            ['*   a\n\n    text\n\n  > q\n', '* az\n\n  text\n\n> q\n'],
            ['1.  a\n\n    - b\n', '1. az\n\n   - b\n'],
            ['*   a\n\n    ```\n    x\n    ```\n', '* az\n\n  ```\n  x\n  ```\n'],
            ['*   a\n\n        code\n', '* az\n\n      code\n'],
        ] as const) {
            const out = saved(type(source, 'a'));
            assert.strictEqual(out, expected);
        }
    });

    test('inside a quote, an admonition, a container and an item, whose blocks are all written again', () => {
        const wrap = (text: string, prefix: string) => text.replace(/^(?=.)/gm, prefix);
        for (const [open, prefix, close] of [['', '> ', ''], ['!!! note\n', '    ', ''], ['::: box\n', '', ':::\n'], ['- o\n\n', '  ', '']] as const) {
            for (const block of ['  > q\n', '  text\n', '  # h\n', '  ```\n  x\n  ```\n', '  - b\n', '  1. b\n']) {
                saved(type(`${open}${wrap(`*   a\n${prefix === '> ' ? '' : '\n'}${block === '  text\n' && prefix === '> ' ? '\n' : ''}${block}`, prefix).replace(/^$(?=\n.)/gm, prefix.trimEnd())}${close}`, 'a'));
            }
        }
    });

    test('Enter in the list, CRLF, and the place of the outdented block\'s text in the file', () => {
        const source = '*   ab\n\n  > q\n';
        const { parsed, state, at } = open(source, 'ab');
        const placed = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at - 1)));
        let split: Transaction | null = null;
        assert.ok(splitListItem(editorSchema.nodes.list_item)(placed, t => { split = t; }));
        const doc = placed.apply(split as unknown as Transaction).doc;
        assert.strictEqual(refusal(split as unknown as Transaction), null);
        const out = serializeDocument({ ...parsed, doc }, options);
        assert.strictEqual(out, '* a\n* b\n\n> q\n');
        assert.strictEqual(nesting(parseDocument(md, out).doc), nesting(doc));

        assert.strictEqual(saved(type(toCrlf('*   a\n\n  > q\n  > r\n'), 'a')), toCrlf('* az\n\n> q\n> r\n'));

        const edit = type(source, 'ab');
        const after = edit.state.apply(edit.tr).doc;
        const map = createPositionMap({ ...edit.parsed, doc: after }, options);
        // The start of `q`: into the quote and its paragraph.
        assert.deepStrictEqual(map.sourcePositionOf(after.child(0).nodeSize + 2), { line: 2, character: 2, approximate: false });
    });

    test('Ctrl+Z gives the file back as it was', () => {
        const source = '*   a\n\n  > q\n';
        const { parsed, at } = open(source, 'a');
        const page = EditorState.create({ doc: parsed.doc, plugins: [history(), fidelityPlugin()] });
        const typed = page.apply(typeText(page, 'z', at));
        assert.strictEqual(serializeDocument({ ...parsed, doc: typed.doc }, options), '* az\n\n> q\n');
        let back = typed;
        assert.ok(undo(typed, tr => { back = typed.apply(tr); }));
        assert.strictEqual(serializeDocument({ ...parsed, doc: back.doc }, options), source);
    });

    test('indented code, whose indentation says what it is: the edit that would put it into the item is refused, at top level and inside a block', () => {
        for (const source of [
            '*    a\n\n    code\n',
            '*    a\n\n\tcode\n',
            '10.  a\n\n    code\n',
            '> *    a\n>\n>     code\n',
            '!!! note\n    *    a\n\n        code\n',
            '::: box\n*    a\n\n    code\n:::\n',
        ]) {
            const { parsed, state, tr } = type(source, 'a');
            const doc = state.apply(tr).doc;
            const out = serializeDocument({ ...parsed, doc }, options);
            assert.notStrictEqual(nesting(parseDocument(md, out).doc), nesting(doc), `would move: ${source}`);
            assert.strictEqual(refusal(tr), MOVED, source);
        }
        // In an item, which is read as a whole, that read says it (#242).
        assert.notStrictEqual(refusal(type('- o\n\n  *    a\n\n      code\n', 'a').tr), null);
        // Deleting what kept the two apart is the same.
        const { state } = open('- a\n\nMiddle.\n\n    code\n', 'a');
        const middle = state.doc.child(0).nodeSize;
        assert.strictEqual(refusal(state.tr.delete(middle, middle + state.doc.child(1).nodeSize)), MOVED);
    });

    test('and only that edit: the code itself, a block elsewhere, and a list whose text the code does not reach', () => {
        const source = 'Start.\n\n*    a\n\n    code\n\nEnd.\n';
        assert.strictEqual(saved(type(source, 'code')), 'Start.\n\n*    a\n\n    codez\n\nEnd.\n');
        assert.strictEqual(saved(type(source, 'End.')), 'Start.\n\n*    a\n\n    code\n\nEnd.z\n');
        assert.strictEqual(saved(type(source, 'Start.')), 'Start.z\n\n*    a\n\n    code\n\nEnd.\n');
        assert.strictEqual(saved(type('100.  a\n\n    code\n', 'a')), '100. az\n\n    code\n');
        // Emptying the paragraph between them is a step of typing it anew, not the end of it.
        const { state } = open('- a\n\nx\n\n    code\n', 'x');
        const x = state.doc.child(0).nodeSize + 1;
        assert.strictEqual(refusal(state.tr.delete(x, x + 1)), null);
    });

    test('no block of the constructs fixture is refused for its seam when it is typed in', () => {
        const parsed = parseDocument(md, readText(constructsFixture));
        const state = EditorState.create({ doc: parsed.doc, plugins: [fidelityPlugin()] });
        let typed = 0;
        state.doc.descendants((n, pos) => {
            if (n.type.name === 'paragraph') {
                typed++;
                assert.notStrictEqual(refusal(typeText(state, 'z', pos + 1 + n.content.size)), MOVED, n.textContent);
            }
            return true;
        });
        assert.ok(typed > 20);
    });
});
