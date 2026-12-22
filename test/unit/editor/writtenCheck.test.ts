import * as assert from 'assert';
import { MarkdownSerializerState } from 'prosemirror-markdown';
import { Node } from 'prosemirror-model';
import { EditorState, TextSelection, Transaction } from 'prosemirror-state';
import { splitListItem } from 'prosemirror-schema-list';
import { ParsedDocument, editorSchema, fidelityPlugin, parseDocument, serializeDocument } from '../../../src/editor';
import { DEFAULT_INLINE_ENGINE, inlineEngineDefinition } from '../../../src/editor/inlineEngine';
import { OrderedInlineState, causeReason, setInlineEngine, unwritableInNote } from '../../../src/editor/serialize';
import { noteRefusal } from '../../../src/editor/webview/notes';
import { saidText } from '../../../src/editor/tips';
import { constructsFixture, hostEngine, readText, typeText } from './helpers';

/**
 * The edit filter's check (`noteRefusal`, `unwritableInNote`) writes each part
 * of a block — a list's item, a wrapper's block (`itemMarkdown`,
 * `wrappedMarkdown`) — with the save's own writer (`OrderedInlineState`): its
 * separators (`joined`, the marker line of an empty item, the blank line
 * before a list that could not interrupt a paragraph, #232) included. And it
 * compares how the parse nests the blocks, not only their text (#242): a block
 * read after its list, or a list read as source text, is no longer the page.
 */
suite('Edit filter: each part is checked as the save writes it, and by its block structure (#242)', () => {
    const md = hostEngine();
    const options = { defaultWrap: 90 };

    suiteSetup(() => setInlineEngine(inlineEngineDefinition(md)));
    suiteTeardown(() => setInlineEngine(DEFAULT_INLINE_ENGINE));

    /** Enter at `offset` in the first textblock reading `text` (`splitListItem`), as a transaction on the page with the fidelity plugin, and, typed after it, `typed`. */
    function enter(source: string, text: string, offset: number, typed = ''): { parsed: ParsedDocument; state: EditorState; tr: Transaction } {
        const parsed = parseDocument(md, source);
        let state = EditorState.create({ doc: parsed.doc, plugins: [fidelityPlugin()] });
        let at = -1;
        state.doc.descendants((n, pos) => {
            if (at < 0 && n.isTextblock && n.textContent === text) {
                at = pos + 1 + offset;
            }
            return at < 0;
        });
        assert.ok(at >= 0, `${JSON.stringify(text)} in ${JSON.stringify(source)}`);
        state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, at)));
        let split: Transaction | null = null;
        assert.ok(splitListItem(editorSchema.nodes.list_item)(state, t => { split = t; }), 'Enter splits the item');
        if (typed === '') {
            return { parsed, state, tr: split as unknown as Transaction };
        }
        const after = state.apply(split as unknown as Transaction);
        return { parsed, state: after, tr: typeText(after, typed, after.selection.from) };
    }

    /** A refusal as its text, or `null`. */
    const refusal = (tr: Transaction): string | null => {
        const said = noteRefusal(tr);
        return said === null ? null : typeof said === 'string' ? said : saidText(said);
    };

    /** The blocks as nested, each textblock's text without what the save drops: an empty or blank paragraph is no line, a list's tightness no block. */
    function nesting(node: Node): string {
        if (node.isTextblock) {
            const text = node.textContent.trim();
            return node.type.name === 'paragraph' && text === '' ? '' : `${node.type.name}:${text}`;
        }
        const children: string[] = [];
        node.forEach(child => {
            const inner = nesting(child);
            if (inner !== '') {
                children.push(inner);
            }
        });
        return `${node.type.name}[${children.join(' ')}]`;
    }

    /** Whether the save of `doc` reads back as the blocks it holds (`nesting`). */
    function readsBack(parsed: ParsedDocument, doc: Node): boolean {
        const out = serializeDocument({ ...parsed, doc }, options);
        return nesting(parseDocument(md, out).doc) === nesting(doc);
    }

    /** The #232 cases: Enter, and a space or a tab typed into the empty item it leaves, where the save writes a separator of its own. */
    const enters: readonly (readonly [string, string, number])[] = [
        ['- a\n  - b\n', 'b', 0],
        ['* a\n  * b\n', 'b', 0],
        ['1. a\n   1. b\n', 'b', 0],
        ['- a\n  1. b\n', 'b', 0],
        ['> - a\n>   - b\n', 'b', 0],
        ['- a\n  > q\n  - b\n', 'b', 0],
        ['- a\n\n  x\n- b\n', 'a', 1],
        ['> * a\n>   * b\n', 'b', 0],
        ['> 1. a\n>    1. b\n', 'b', 0],
        ['!!! note\n    * a\n      * b\n', 'b', 0],
        ['::: c\n* a\n  * b\n:::\n', 'b', 0],
    ];

    test('Enter in a nested list is applied where the save reads back: the check writes the separators the save writes', () => {
        for (const typed of ['', ' ', '\t']) {
            for (const [source, text, offset] of enters) {
                const { parsed, state, tr } = enter(source, text, offset, typed);
                const where = `${JSON.stringify(typed)} after Enter in ${JSON.stringify(source)}`;
                assert.ok(readsBack(parsed, state.apply(tr).doc), `the save reads back: ${where}`);
                assert.strictEqual(refusal(tr), null, where);
            }
        }
    });

    test('with the writer of before #232, the check refuses what would not read back: a block after its list, a list read as source text', () => {
        const render = OrderedInlineState.prototype.render;
        // The library's separators alone: no `joined`, no marker line written straight, no blank line before a list that could not interrupt.
        OrderedInlineState.prototype.render = MarkdownSerializerState.prototype.render as typeof render;
        try {
            for (const typed of ['', ' ']) {
                for (const [source, text, offset] of enters) {
                    const { parsed, state, tr } = enter(source, text, offset, typed);
                    const where = `${JSON.stringify(typed)} after Enter in ${JSON.stringify(source)}`;
                    if (source === '- a\n  > q\n  - b\n') {
                        // A quote's lines end at the blank line: the old writer's list after it reads back too.
                        assert.ok(readsBack(parsed, state.apply(tr).doc), where);
                        continue;
                    }
                    assert.ok(!readsBack(parsed, state.apply(tr).doc), `the old save does not read back: ${where}`);
                    assert.notStrictEqual(refusal(tr), null, where);
                }
            }
            // Named by what the parse holds instead: the text, the same, in another place …
            assert.strictEqual(refusal(enter('- a\n\n  x\n- b\n', 'a', 1).tr), causeReason({ kind: 'moved', noun: '' }));
            // … or a setext heading the editor shows as source.
            assert.strictEqual(refusal(enter('- a\n  - b\n', 'b', 0).tr), causeReason({ kind: 'block', noun: 'another kind of block' }));
        } finally {
            OrderedInlineState.prototype.render = render;
            // What the old writer wrote is forgotten: another definition and back again clears every cache (`forgetReadBack`).
            setInlineEngine(DEFAULT_INLINE_ENGINE);
            setInlineEngine(inlineEngineDefinition(md));
        }
    });

    test('a document the parser produced is never refused for its structure: every block of the constructs fixture', () => {
        const doc = parseDocument(md, readText(constructsFixture)).doc;
        const structural = [causeReason({ kind: 'moved', noun: '' }), causeReason({ kind: 'block', noun: 'another kind of block' })];
        doc.forEach((node, offset) => {
            const said = unwritableInNote(doc, offset, offset + node.nodeSize);
            const reason = said === null ? null : typeof said === 'string' ? said : saidText(said);
            assert.ok(reason === null || !structural.includes(reason), `${node.type.name} at ${offset}: ${reason}`);
        });
    });

    test('edits that keep the structure are applied: typing in an item, a nested list joined under its text, a quote\'s list', () => {
        for (const [source, text] of [
            ['- a\n  - b\n', 'a'],
            ['- a\n  - b\n', 'b'],
            ['1. a\n   1. b\n', 'b'],
            ['- a\n\n  x\n- b\n', 'x'],
            ['> - a\n>   - b\n', 'b'],
            ['> a\n> - b\n', 'a'],
            ['- a\n  > q\n', 'q'],
            ['!!! note\n    - a\n      - b\n', 'b'],
            ['- \n  x\n', 'x'],
        ] as const) {
            const parsed = parseDocument(md, source);
            const state = EditorState.create({ doc: parsed.doc, plugins: [fidelityPlugin()] });
            let at = -1;
            state.doc.descendants((n, pos) => {
                if (at < 0 && n.isTextblock && n.textContent === text) {
                    at = pos + 1 + n.content.size;
                }
                return at < 0;
            });
            assert.ok(at >= 0, `${text} in ${JSON.stringify(source)}`);
            const tr = typeText(state, 'z', at);
            assert.ok(readsBack(parsed, state.apply(tr).doc), source);
            assert.strictEqual(refusal(tr), null, source);
        }
    });
});
