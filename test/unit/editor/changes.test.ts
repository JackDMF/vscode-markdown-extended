import * as assert from 'assert';
import * as path from 'path';
import { Node } from 'prosemirror-model';
import { ATTRIBUTE_CLASSES, Change, Changes, MARK_CLASSES, PAIR_KEPT, PairMeasure, REWRITE_KEPT, REWRITE_RUNS, changeTitle, diffDocs, markName } from '../../../src/editor/changes';
import { parseDocument } from '../../../src/editor/parse';
import { editorSchema } from '../../../src/editor/schema';
import { hostEngine, readText, repoRoot, toCrlf } from './helpers';

const md = hostEngine();
const docOf = (text: string): Node => parseDocument(md, text, {}).doc;

/** A leaf's name where the text of a range is read: `[image]`, `[footnote_ref]`. */
const leafName = (node: Node) => `[${node.type.name}]`;

/** What a range of `doc` shows, blocks apart by `¶`. */
function shown(doc: Node, from: number, to: number): string {
    return doc.textBetween(from, to, '¶', leafName);
}

/**
 * Each change as one line, in order: its kind (and what it is about), the
 * current text it covers, and the removed text — `added "die"`,
 * `replaced "war" was "ist"`, `removed block was "B weg."`.
 */
function described(base: Node, current: Node, changes: Changes): string[] {
    return changes.list.map(c => {
        const kind = c.what === undefined ? c.kind : `${c.kind}/${c.what}`;
        const block = c.block === true || c.removed?.block === true ? ' block' : '';
        const now = c.from < c.to ? ` "${shown(current, c.from, c.to)}"` : '';
        const was = c.removed ? ` was "${shown(base, c.removed.from, c.removed.to)}"` : '';
        const sides = c.was !== undefined ? ` (${c.was} → ${c.now})` : '';
        return `${kind}${block}${now}${was}${sides}`;
    });
}

/** The changes from `before` to `after`, both parsed by the editor's engine, and the two documents. */
function compare(before: string, after: string): { base: Node; current: Node; changes: Changes; lines: string[] } {
    const base = docOf(before);
    const current = docOf(after);
    const changes = diffDocs(base, current, before, after);
    return { base, current, changes, lines: described(base, current, changes) };
}

const lines = (before: string, after: string) => compare(before, after).lines;

/**
 * The changes of a document against an earlier version (roadmap 3, 1B,
 * `changes.ts`): blocks, then words; what is only spacing is no change.
 */
suite('Editor changes: blocks and words (1B)', () => {
    test('a word added, removed, replaced: one change each, the removed words from the earlier version', () => {
        assert.deepStrictEqual(lines('Der Tee ist heiß.\n', 'Der Tee ist sehr heiß.\n'), ['added "sehr"']);
        assert.deepStrictEqual(lines('Der Tee ist sehr heiß.\n', 'Der Tee ist heiß.\n'), ['removed was "sehr"']);
        assert.deepStrictEqual(lines('Der Tee ist heiß.\n', 'Der Tee war heiß.\n'), ['replaced "war" was "ist"']);
        // Two places, two changes; the underline is trimmed to the words, never under a space.
        assert.deepStrictEqual(lines('Er sah den Hund.\n', 'Er sah den großen Hund nicht.\n'), ['added "großen"', 'added "nicht"']);
    });

    test('a removed word is drawn before the next word that stayed; at the end of a block, after its last', () => {
        const { current, changes } = compare('Der Tee ist sehr heiß.\n', 'Der Tee ist heiß.\n');
        const removal = changes.list[0];
        assert.strictEqual(removal.from, removal.to);
        assert.strictEqual(current.textBetween(removal.from, current.content.size), 'heiß.');
        const end = compare('Der Tee ist heiß heute\n', 'Der Tee ist heiß\n');
        assert.strictEqual(end.current.textBetween(0, end.changes.list[0].from), 'Der Tee ist heiß');
        assert.strictEqual(end.changes.list[0].barAt, 0, 'the bar is the paragraph\'s');
    });

    test('a deleted paragraph is a removed block, drawn where it stood; a new one an added block', () => {
        const gone = compare('A.\n\nB weg.\n\nC.\n', 'A.\n\nC.\n');
        assert.deepStrictEqual(gone.lines, ['removed block was "B weg."']);
        const removal = gone.changes.list[0];
        assert.strictEqual(gone.current.resolve(removal.from).depth, 0, 'between two top-level blocks');
        assert.strictEqual(gone.current.childAfter(removal.from).node?.textContent, 'C.');
        assert.strictEqual(removal.barAt, removal.from);
        const came = compare('A.\n\nC.\n', 'A.\n\nNeu hier.\n\nC.\n');
        assert.deepStrictEqual(came.lines, ['added block "Neu hier."']);
        assert.strictEqual(came.changes.list[0].barAt, came.changes.list[0].from);
    });

    test('spacing is never a change: a blank line, a rewrapped line, CRLF against LF, a double space, trailing spaces in code — "No visible changes"', () => {
        const invisible = (before: string, after: string) => {
            const { changes } = compare(before, after);
            assert.deepStrictEqual(changes.list, [], `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
            assert.strictEqual(changes.invisibleOnly, true);
            assert.strictEqual(changes.identical, false);
        };
        invisible('A.\n\nB.\n', 'A.\n\n\nB.\n');
        invisible('Ein langer Satz über zwei Zeilen.\n', 'Ein langer Satz\nüber zwei Zeilen.\n');
        invisible('# Kapitel\n\nA.\n\nB.\n', toCrlf('# Kapitel\n\nA.\n\nB.\n'));
        invisible('A b  c.\n', 'A b c.\n');
        invisible('- a\n- b\n', '- a\n\n- b\n');
        invisible('```\ncode  \n```\n', '```\ncode\n```\n');
        // A soft hyphen is no visible change either (the archive's titles carry them).
        invisible('Gartenhaustür\n', 'Garten\u00ADhaustür\n');
    });

    test('the same text on both sides: identical, no changes', () => {
        const { changes } = compare('# A\n\nText.\n', '# A\n\nText.\n');
        assert.deepStrictEqual(changes, { list: [], invisibleOnly: false, identical: true });
        // Without the texts, the documents decide.
        assert.strictEqual(diffDocs(docOf('A.\n'), docOf('A.\n')).identical, true);
    });

    test('a heading\'s level, a paragraph turned heading: the block type changed, the words the same', () => {
        assert.deepStrictEqual(lines('# Titel\n', '## Titel\n'), ['formatting/block-type "Titel" (Heading 1 → Heading 2)']);
        assert.deepStrictEqual(lines('Titel\n', '# Titel\n'), ['formatting/block-type "Titel" (Paragraph → Heading 1)']);
        assert.deepStrictEqual(lines('## Titel\n', 'Neuer Titel\n'), ['formatting/block-type "Neuer Titel" (Heading 2 → Paragraph)', 'added "Neuer"']);
    });

    test('a list item removed is a removed block between the items that stayed', () => {
        const { current, changes, lines: found } = compare('- a\n- b\n- c\n', '- a\n- c\n');
        assert.deepStrictEqual(found, ['removed block was "b"']);
        const at = current.resolve(changes.list[0].from);
        assert.strictEqual(at.parent.type.name, 'bullet_list');
        assert.strictEqual(current.nodeAt(changes.list[0].from)?.textContent, 'c');
    });

    test('a word changed in a list item or a quote: the innermost paragraph\'s bar', () => {
        const { current, changes, lines: found } = compare('> ## Titel\n> Zitat eins.\n', '> ## Titel\n> Zitat zwei.\n');
        assert.deepStrictEqual(found, ['replaced "zwei" was "eins"']);
        assert.strictEqual(current.nodeAt(changes.list[0].barAt)?.type.name, 'paragraph');
    });

    test('an admonition\'s kind, a list\'s kind: the block\'s attributes changed', () => {
        assert.deepStrictEqual(lines('!!! note "T"\n    Text\n', '!!! tip "T"\n    Text\n'), ['attributes/attributes "Text" (!!! note "T" → !!! tip "T")']);
        assert.deepStrictEqual(lines('1. a\n2. b\n', '- a\n- b\n'), ['attributes/attributes "a¶b" (1. → -)']);
        // The bullet character is how the file writes the list, not what it shows.
        assert.deepStrictEqual(compare('- a\n- b\n', '* a\n* b\n').changes.invisibleOnly, true);
    });

    test('a word in a table cell is a word; a row added changes the table\'s shape, framed as a whole', () => {
        const table = '| a | b |\n|---|---|\n| c | d |\n';
        const cell = compare(table, '| a | b |\n|---|---|\n| c | e |\n');
        assert.deepStrictEqual(cell.lines, ['replaced "e" was "d"']);
        assert.strictEqual(cell.current.nodeAt(cell.changes.list[0].barAt)?.type.name, 'table_cell');
        const row = compare(table, `${table}| e | f |\n`);
        assert.deepStrictEqual(row.lines, ['source "a¶b¶c¶d¶e¶f"']);
        assert.strictEqual(row.current.nodeAt(row.changes.list[0].from)?.type.name, 'table');
    });

    test('a code block is compared whole: a changed line frames it', () => {
        const { current, changes, lines: found } = compare('```js\nconst a = 1;\nconst b = 2;\n```\n', '```js\nconst a = 1;\nconst b = 3;\n```\n');
        assert.deepStrictEqual(found, ['source "const a = 1;\nconst b = 3;"']);
        assert.strictEqual(current.nodeAt(changes.list[0].from)?.type.name, 'code_block');
    });

    test('a source block: whitespace only is no change, a changed word frames it', () => {
        const html = '<div class="box">\nEin Text  hier\n</div>\n';
        assert.strictEqual(compare(html, '<div class="box">\nEin Text hier\n</div>\n').changes.invisibleOnly, true);
        assert.strictEqual(compare(html, '<div class="box">\nEin Text\nhier\n</div>\n').changes.invisibleOnly, true);
        const changed = compare(html, '<div class="box">\nEin Wort hier\n</div>\n');
        assert.deepStrictEqual(changed.changes.list.map(c => c.kind), ['source']);
        assert.strictEqual(changed.current.nodeAt(changed.changes.list[0].from)?.type.name, 'raw_block');
    });

    test('front matter changed: framed', () => {
        assert.deepStrictEqual(compare('---\ntitel: A\nthemen: [x, y]\n---\n\nText.\n', '---\ntitel: B\nthemen: [x, y]\n---\n\nText.\n').changes.list.map(c => c.kind), ['source']);
    });

    test('a sidenote added around a word: the note is one change, the word inside it with it', () => {
        assert.deepStrictEqual(lines('Anna trinkt Tee.\n', 'Anna trinkt ++Tee|schwarzen Tee++.\n'), ['replaced "Teeschwarzen Tee" was "Tee"']);
        // A note added after a word: the word stays, the note comes.
        assert.deepStrictEqual(lines('Anna trinkt Tee.\n', 'Anna trinkt Tee ++Rezept 3|mit Zitrone++.\n'), ['added "Rezept 3mit Zitrone"']);
    });

    test('a footnote reference added: the reference, and its text as a block of its own', () => {
        assert.deepStrictEqual(lines('Anna trinkt Tee.\n', 'Anna trinkt Tee.[^1]\n\n[^1]: Ein Hinweis.\n'), ['added "[footnote_ref]"', 'added block "Ein Hinweis."']);
    });

    test('a question that gained a long note stays one paragraph, compared word by word, however long the note', () => {
        const { lines: found, changes } = compare(
            'Wie kocht man Tee?\n',
            'Wie kocht man Tee? (++Rezept 13:34, 35|Wasser aufkochen, die Blätter drei Minuten ziehen lassen und dann den Beutel herausnehmen++)\n',
        );
        assert.strictEqual(found.length, 1);
        assert.strictEqual(changes.list[0].kind, 'added');
        assert.ok(changes.list[0].block === undefined);
    });

    test('a paragraph rewritten — less than half stayed, three places or more — is the old one and the new one', () => {
        const { lines: found, changes } = compare(
            'Anna kennt ihre Arbeit und ihren Fleiß.\n',
            '^19^ ‚Ich kenne deine Wege, deine Arbeit, deinen Fleiß, deine Geduld und dein Durchhalten.\n',
        );
        assert.deepStrictEqual(found, ['replaced block "19 ‚Ich kenne deine Wege, deine Arbeit, deinen Fleiß, deine Geduld und dein Durchhalten." was "Anna kennt ihre Arbeit und ihren Fleiß."']);
        assert.strictEqual(changes.list[0].removed?.block, true);
    });

    test('changes come in the current document\'s order', () => {
        const { changes } = compare('A eins.\n\nB zwei.\n\nC drei.\n', 'A vier.\n\nC drei.\n\nD fünf.\n');
        const froms = changes.list.map((c: Change) => c.from);
        assert.deepStrictEqual(froms, [...froms].sort((x, y) => x - y));
    });
});

/**
 * Formatting and attributes (1B, Q4: `*` → `_` is a change): inside words
 * that stayed, the marks are compared character by character, and the hover
 * names them as the formatting row does.
 */
suite('Editor changes: formatting and attributes (1B)', () => {
    test('one highlight turned into another: Italic (*) → Emphasis (_), a word or a run of words as one change', () => {
        assert.deepStrictEqual(lines('Er ist *Tee*.\n', 'Er ist _Tee_.\n'), ['formatting/formatting "Tee" (Italic (*) → Emphasis (_))']);
        assert.deepStrictEqual(lines('*Der Tee ist heiß*\n', '_Der Tee ist heiß_\n'), ['formatting/formatting "Der Tee ist heiß" (Italic (*) → Emphasis (_))']);
        // Apart where a word between kept its formatting.
        assert.deepStrictEqual(lines('*Tee* ist *heiß*\n', '_Tee_ ist _heiß_\n'), [
            'formatting/formatting "Tee" (Italic (*) → Emphasis (_))',
            'formatting/formatting "heiß" (Italic (*) → Emphasis (_))',
        ]);
    });

    test('a highlight added, a highlight removed: was plain, now plain', () => {
        assert.deepStrictEqual(lines('Er ist Tee.\n', 'Er ist **Tee**.\n'), ['formatting/formatting "Tee" (plain → Bold (**))']);
        assert.deepStrictEqual(lines('Er ist ==Tee==.\n', 'Er ist Tee.\n'), ['formatting/formatting "Tee" (Highlight (==) → plain)']);
        assert.deepStrictEqual(lines('Er ist Tee.\n', 'Er ist ~~Tee~~.\n'), ['formatting/formatting "Tee" (plain → Strikethrough (~~))']);
    });

    test('half a word marked: only the marked letters', () => {
        assert.deepStrictEqual(lines('Gebrauch von Wassers Kraft.\n', 'Gebrauch von Wass*ers* Kraft.\n'), ['formatting/formatting "ers" (plain → Italic (*))']);
    });

    test('a word replaced next to a highlight changed: two changes, never one', () => {
        assert.deepStrictEqual(lines('Er ist *Tee*.\n', 'Er war _Tee_.\n'), ['replaced "war" was "ist"', 'formatting/formatting "Tee" (Italic (*) → Emphasis (_))']);
    });

    test('a link\'s target: Link target changed; its text the same', () => {
        assert.deepStrictEqual(lines('Lies [hier](a.md).\n', 'Lies [hier](b.md).\n'), ['attributes/link "hier" (a.md → b.md)']);
        // A bare address and an autolink draw the same link.
        assert.strictEqual(compare('Siehe https://jw.org heute.\n', 'Siehe <https://jw.org> heute.\n').changes.invisibleOnly, true);
    });

    test('an attribute span\'s, a heading\'s and a mark\'s {…}: Attributes changed, was and now as written', () => {
        assert.deepStrictEqual(lines('Lies [hier]{.a}.\n', 'Lies [hier]{.b}.\n'), ['attributes/attributes "hier" ({.a} → {.b})']);
        assert.deepStrictEqual(lines('# Titel\n', '# Titel {.x}\n'), ['attributes/attributes "Titel" (none → {.x})']);
        assert.deepStrictEqual(lines('Text _a_{.x} hier.\n', 'Text _a_{.y} hier.\n'), ['attributes/attributes "a" ({.x} → {.y})']);
        assert.deepStrictEqual(lines('- a {.x}\n- b\n', '- a {.y}\n- b\n'), ['attributes/attributes "a" ({.x} → {.y})']);
        // A note's {…}: the whole note.
        assert.deepStrictEqual(lines('Anna ++trinkt|Rezept 3++ Tee.\n', 'Anna ++trinkt|Rezept 3++{.x} Tee.\n'), ['attributes/attributes "trinktRezept 3" (none → {.x})']);
    });

    test('a {…} spelled otherwise that renders the same is no change: {class=sq} is {.sq}', () => {
        assert.strictEqual(compare('Frage?\n{class=sq}\n', 'Frage?\n{.sq}\n').changes.invisibleOnly, true);
        // A paragraph turned heading, its {…} written another way: the block type only.
        assert.deepStrictEqual(lines('Frage?\n{class=sq}\n', '## Frage? {.sq}\n'), ['formatting/block-type "Frage?" (Paragraph → Heading 2)']);
        assert.deepStrictEqual(lines('Frage?\n{.sq}\n', '## Frage? {.x}\n'), [
            'formatting/block-type "Frage?" (Paragraph → Heading 2)',
            'attributes/attributes "Frage?" ({.sq} → {.x})',
        ]);
    });

    test('an image\'s source: Image source changed', () => {
        assert.deepStrictEqual(lines('Bild ![Karte](a.png) hier.\n', 'Bild ![Karte](b.png) hier.\n'), ['attributes/image "[image]" (a.png → b.png)']);
    });

    test('markName: the six highlights by the row\'s names and their delimiters, the others by their label', () => {
        const marked = (text: string) => {
            const names: string[] = [];
            docOf(text).descendants(node => {
                node.marks.forEach(m => names.push(markName(m)));
            });
            return [...new Set(names)];
        };
        assert.deepStrictEqual(marked('*a* _b_ **c** __d__ ~~e~~ ==f==\n'), ['Italic (*)', 'Emphasis (_)', 'Bold (**)', 'Strong (__)', 'Strikethrough (~~)', 'Highlight (==)']);
        assert.deepStrictEqual(marked('`a` [b](u) [c]{.x} _d_{.y}\n'), ['Code', 'Link', 'Span {.x}', 'Emphasis (_) {.y}']);
    });

    test('changeTitle: the hover\'s words (plan §5.6)', () => {
        const title = (change: Partial<Change>, at: 'inserted' | 'removed' = 'inserted') => changeTitle({ from: 0, to: 0, barAt: 0, kind: 'added', ...change }, at);
        assert.strictEqual(title({ kind: 'added' }), 'Added');
        assert.strictEqual(title({ kind: 'removed' }), 'Removed');
        assert.strictEqual(title({ kind: 'replaced' }), 'Added');
        assert.strictEqual(title({ kind: 'replaced' }, 'removed'), 'Removed');
        assert.strictEqual(title({ kind: 'formatting', what: 'formatting', was: 'Italic (*)', now: 'Emphasis (_)' }), 'Formatting changed — was Italic (*), now Emphasis (_)');
        assert.strictEqual(title({ kind: 'formatting', what: 'formatting', was: 'plain', now: 'Bold (**)' }), 'Formatting changed — was plain, now Bold (**)');
        assert.strictEqual(title({ kind: 'formatting', what: 'formatting', was: 'Italic (*)', now: 'plain' }), 'Formatting changed — was Italic (*), now plain');
        assert.strictEqual(title({ kind: 'formatting', what: 'block-type', was: 'Paragraph', now: 'Heading 2' }), 'Formatting changed — was Paragraph, now Heading 2');
        assert.strictEqual(title({ kind: 'attributes', what: 'attributes', was: '{.x}', now: '{.y}' }), 'Attributes changed — was {.x}, now {.y}');
        assert.strictEqual(title({ kind: 'attributes', what: 'link', was: 'a.md', now: 'b.md' }), 'Link target changed — was a.md, now b.md');
        assert.strictEqual(title({ kind: 'attributes', what: 'image', was: 'a.png', now: 'b.png' }), 'Image source changed — was a.png, now b.png');
        assert.strictEqual(title({ kind: 'source' }), 'Changed — this block is shown as source; the text diff shows the lines');
        // The words of real changes.
        const { changes } = compare('Er ist *Tee*.\n', 'Er ist _Tee_.\n');
        assert.strictEqual(changeTitle(changes.list[0], 'inserted'), 'Formatting changed — was Italic (*), now Emphasis (_)');
    });

    test('the schema guard: every node attribute and every mark is classified visible, meta or ignored — and nothing else is named', () => {
        const unnamed: string[] = [];
        const stale: string[] = [];
        editorSchema.spec.nodes.forEach((name, spec) => {
            const classes = ATTRIBUTE_CLASSES[name];
            if (classes === undefined) {
                unnamed.push(`node ${name}`);
                return;
            }
            const attrs = Object.keys(spec.attrs ?? {});
            attrs.filter(a => classes[a] === undefined).forEach(a => unnamed.push(`${name}.${a}`));
            Object.keys(classes).filter(a => !attrs.includes(a)).forEach(a => stale.push(`${name}.${a}`));
        });
        editorSchema.spec.marks.forEach((name, spec) => {
            const classes = MARK_CLASSES[name];
            if (classes === undefined) {
                unnamed.push(`mark ${name}`);
                return;
            }
            if (classes === 'ignored') {
                return;
            }
            const attrs = Object.keys(spec.attrs ?? {});
            attrs.filter(a => classes[a] === undefined).forEach(a => unnamed.push(`${name}.${a}`));
            Object.keys(classes).filter(a => !attrs.includes(a)).forEach(a => stale.push(`${name}.${a}`));
        });
        Object.keys(ATTRIBUTE_CLASSES).filter(n => editorSchema.spec.nodes.get(n) === undefined).forEach(n => stale.push(`node ${n}`));
        Object.keys(MARK_CLASSES).filter(n => editorSchema.spec.marks.get(n) === undefined).forEach(n => stale.push(`mark ${n}`));
        assert.deepStrictEqual(unnamed, [], 'classify each in changes.ts (ATTRIBUTE_CLASSES, MARK_CLASSES): visible, meta or ignored');
        assert.deepStrictEqual(stale, [], 'no longer in the schema');
    });
});

/** `ä` as one code point (NFC) or as `a` and a combining diaeresis (NFD): one character either way. */
suite('Editor changes: one character, however it is encoded (1B)', () => {
    const nfc = 'L\u00E4cheln';
    const nfd = 'La\u0308cheln';

    test('a word in NFC against the same word in NFD: no change', () => {
        const { changes } = compare(`Ein ${nfc}.\n`, `Ein ${nfd}.\n`);
        assert.deepStrictEqual([changes.list.length, changes.invisibleOnly], [0, true]);
    });

    test('a word in NFD formatted, or no longer: its formatting, over the whole word', () => {
        assert.deepStrictEqual(lines(`Ein ${nfd}.\n`, `Ein *${nfc}*.\n`), [`formatting/formatting "${nfc}" (plain → Italic (*))`]);
        assert.deepStrictEqual(lines(`Ein *${nfd}*.\n`, `Ein ${nfc}.\n`), [`formatting/formatting "${nfc}" (Italic (*) → plain)`]);
        assert.deepStrictEqual(lines(`Ein _${nfc}_.\n`, `Ein *${nfd}*.\n`), [`formatting/formatting "${nfd}" (Emphasis (_) → Italic (*))`]);
    });
});

/** Each pair of textblocks compared word by word, as `diffDocs` measured it. */
function measured(before: string, after: string): PairMeasure[] {
    const out: PairMeasure[] = [];
    diffDocs(docOf(before), docOf(after), before, after, m => out.push(m));
    return out;
}

/**
 * The line between word by word and rewritten (plan §3.2, Daniel
 * 2026-12-10): less than half kept, three places or more, and words both
 * went and came. Twenty one-letter words, so `kept` is exact.
 */
suite('Editor changes: the rewrite line (1B)', () => {
    const letters = 'a b c d e f g h i j k l m n o p q r s t\n';

    test('0.45 kept in three places, words gone and come: the old paragraph and the new one', () => {
        const after = 'a B C D E f g H I J K l m n O P Q r s t\n';
        const [m] = measured(letters, after);
        assert.deepStrictEqual([m.kept, m.runs, m.rewritten], [0.45, 3, true]);
        assert.deepStrictEqual(lines(letters, after), ['replaced block "a B C D E f g H I J K l m n O P Q r s t" was "a b c d e f g h i j k l m n o p q r s t"']);
    });

    test('0.55 kept in three places: word by word', () => {
        const after = 'a B C D e f g H I J k l m n O P Q r s t\n';
        const [m] = measured(letters, after);
        assert.deepStrictEqual([m.kept, m.runs, m.rewritten], [0.55, 3, false]);
        assert.deepStrictEqual(lines(letters, after), ['replaced "B C D" was "b c d"', 'replaced "H I J" was "h i j"', 'replaced "O P Q" was "o p q"']);
    });

    test('0.45 kept in three places, words only gone or only come: word by word all the same', () => {
        const fewer = 'a f g l m n r s t\n';
        const gone = measured(letters, fewer)[0];
        assert.deepStrictEqual([gone.kept, gone.runs, gone.added, gone.rewritten], [0.45, 3, 0, false]);
        assert.deepStrictEqual(lines(letters, fewer), ['removed was "b c d e"', 'removed was "h i j k"', 'removed was "o p q"']);
        const came = measured(fewer, letters)[0];
        assert.deepStrictEqual([came.kept, came.runs, came.removed, came.rewritten], [0.45, 3, 0, false]);
        assert.deepStrictEqual(lines(fewer, letters), ['added "b c d e"', 'added "h i j k"', 'added "o p q"']);
    });

    test('a paragraph that kept less than PAIR_KEPT of the longer side but most of the shorter one is still paired', () => {
        const before = 'Frage und Antwort.\n';
        const after = 'Frage, Gegenfrage und Antwort? (++Kap. 1|eine sehr lange Antwort mit vielen Wörtern, die weit mehr als das Doppelte der Frage ausmacht und noch weiter geht++)\n';
        const [m] = measured(before, after);
        assert.ok(m.kept < PAIR_KEPT && m.kept < REWRITE_KEPT && m.runs >= REWRITE_RUNS, `kept ${m.kept}, runs ${m.runs}`);
        assert.strictEqual(m.rewritten, false);
        assert.ok(lines(before, after).every(l => !l.includes(' block')), 'no block removed or added');
    });

    test('pairing does not depend on the shortcut: one long word kept, the short ones aligned instead, is removed and added', () => {
        // The weighted table (pairing) keeps the long word, 34 of 96 characters; Myers (the comparison) keeps the three short ones, 3.
        const before = 'Donaudampfschifffahrtsgesellschaft a b c eins zwei drei vier fünf sechs sieben acht neun zehn elf zwölf\n';
        const after = 'a b c Donaudampfschifffahrtsgesellschaft Montag Dienstag Mittwoch Donnerstag Freitag Samstag Sonntag Januar\n';
        assert.deepStrictEqual(lines(before, after), [
            `removed block was "${before.trim()}"`,
            `added block "${after.trim()}"`,
        ]);
        assert.deepStrictEqual(measured(before, after), []);
    });

    test('only a no-break space for a space: no change, also beside a word that changed', () => {
        const { changes } = compare('ein Haus am See\n', 'ein Haus\u00A0am See\n');
        assert.deepStrictEqual([changes.list.length, changes.invisibleOnly], [0, true]);
        // The paragraph is compared word by word here: the no-break space is no word, no change of its own.
        assert.deepStrictEqual(lines('ein Haus am See.\n', 'ein Haus\u00A0am Meer.\n'), ['replaced "Meer" was "See"']);
    });
});

/** What no lesson does, and the page must still survive: long runs of siblings, a paragraph of 200 000 words. */
suite('Editor changes: large documents (1B)', () => {
    test('thirty paragraphs of 499 words for thirty others: paired within one budget, well under 50 ms', () => {
        // One vocabulary of 60 words: every candidate passes the bag bound, so the budget is what holds.
        let seed = 7;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const words = Array.from({ length: 60 }, (_, i) => `w${i.toString(36)}`);
        const paragraph = () => Array.from({ length: 499 }, () => words[Math.floor(random() * words.length)]).join(' ');
        const paragraphs = (n: number) => Array.from({ length: n }, paragraph);
        const before = paragraphs(30);
        const cases = {
            // Each paragraph edited in place: every seventh word another.
            similar: before.map(p => p.split(' ').map((w, i) => (i % 7 === 0 ? 'neu' : w)).join(' ')),
            // Thirty others altogether.
            unrelated: paragraphs(30),
        };
        for (const [name, after] of Object.entries(cases)) {
            const [a, b] = [before.join('\n\n') + '\n', after.join('\n\n') + '\n'];
            const run = () => {
                const [base, current] = [docOf(a), docOf(b)];
                const start = performance.now();
                const changes = diffDocs(base, current, a, b);
                return { ms: performance.now() - start, changes };
            };
            const { changes } = run();
            if (name === 'similar') {
                assert.ok(changes.list.every(c => c.block === undefined && c.removed?.block !== true), 'each paragraph paired with its edit');
            }
            const times = Array.from({ length: 5 }, () => run().ms).sort((x, y) => x - y);
            assert.ok(times[2] < 50, `${name}: ${times[2].toFixed(1)} ms`);
        }
    });

    test('a long list edited all through, too long to align when pairing: compared item by item, not removed and added whole', () => {
        const items = Array.from({ length: 300 }, (_, i) => `Punkt ${i} hat die Wörter eins zwei drei vier fünf sechs`);
        const before = items.map(t => `- ${t}`).join('\n') + '\n';
        const after = items.map(t => `- ${t.replace('zwei drei vier', 'neu anders hier')}`).join('\n') + '\n';
        const { changes } = compare(before, after);
        assert.strictEqual(changes.list.length, 300);
        assert.ok(changes.list.every(c => c.kind === 'replaced' && c.block === undefined && c.removed?.block === false));
    });

    test('a long list, quote or admonition replaced by another on a similar subject: the old one removed and the new one added, whole', () => {
        // Two hundred sentences each, one stock of small words, other nouns: they share words, not items (N1).
        let seed = 11;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const small = ['der', 'die', 'das', 'und', 'ist', 'in', 'zu', 'mit', 'auf', 'für', 'nicht', 'ein', 'eine', 'wir', 'auch'];
        const sentences = (nouns: string[]) => Array.from({ length: 200 }, () =>
            Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? small : nouns)[Math.floor(random() * (i % 2 === 0 ? small : nouns).length)]).join(' ') + '.');
        const garden = sentences(['Garten', 'Baum', 'Beet', 'Blume', 'Wasser', 'Erde', 'Sonne', 'Regen', 'Zaun', 'Weg']);
        const kitchen = sentences(['Küche', 'Topf', 'Teller', 'Brot', 'Suppe', 'Ofen', 'Messer', 'Tisch', 'Salz', 'Löffel']);
        const shapes: [string, (items: string[]) => string][] = [
            ['list', items => items.map(t => `- ${t}`).join('\n')],
            ['quote', items => items.map(t => `> ${t}`).join('\n>\n')],
            ['admonition', items => '!!! note\n' + items.map(t => `    ${t}`).join('\n\n')],
        ];
        for (const [name, shape] of shapes) {
            const changes = compare(`Davor.\n\n${shape(garden)}\n\nDanach.\n`, `Davor.\n\n${shape(kitchen)}\n\nDanach.\n`).changes.list;
            assert.deepStrictEqual(changes.map(c => [c.kind, c.block ?? c.removed?.block]), [['removed', true], ['added', true]], name);
            // The same one edited all through — three words of ten in every sentence — is compared sentence by sentence.
            const edited = garden.map(t => t.split(' ').map((w, i) => (i % 3 === 1 ? 'neu' : w)).join(' '));
            const through = compare(`Davor.\n\n${shape(garden)}\n\nDanach.\n`, `Davor.\n\n${shape(edited)}\n\nDanach.\n`).changes.list;
            assert.ok(through.length > 100 && through.every(c => c.block === undefined && c.removed?.block !== true), `${name} edited: ${through.length} changes`);
        }
    });

    test('200 000 words added to a paragraph, removed from one, or added in a quote: one change each, no stack overflow', () => {
        const words = Array.from({ length: 200_000 }, (_, i) => `w${i % 1000}`).join(' ');
        assert.deepStrictEqual(compare('Anfang.\n', `Anfang. ${words}\n`).changes.list.map(c => c.kind), ['added']);
        assert.deepStrictEqual(compare(`Anfang. ${words}\n`, 'Anfang.\n').changes.list.map(c => c.kind), ['removed']);
        const quote = compare('> Anfang.\n', `> Anfang.\n>\n> ${words}\n`).changes.list;
        assert.deepStrictEqual(quote.map(c => [c.kind, c.block]), [['added', true]]);
    });
});

/** A pair of `test/fixtures/changes/`: the excerpt before and after. */
function fixture(name: string): { before: string; after: string } {
    const dir = path.join(repoRoot, 'test', 'fixtures', 'changes');
    return { before: readText(path.join(dir, `${name}.before.md`)), after: readText(path.join(dir, `${name}.after.md`)) };
}

/**
 * The rewrite threshold on lessons (plan §3.2, Daniel 2026-12-10): six
 * changes shaped like those of a lesson history, in neutral words — a
 * question that gained notes stays word by word, a summary replaced by the
 * passage it summarised is the old paragraph and the new one, a recolouring
 * is formatting only. Every count checked by hand.
 */
suite('Editor changes: lesson-shaped edits (1B)', () => {
    test('a question that gained two sidenotes — one addition, word by word', () => {
        const { before, after } = fixture('appended-notes');
        assert.deepStrictEqual(lines(before, after), ['added "(Kap. 9:4Früh am Morgen gießen, solange es kühl ist!; Kap. 17:4Der Gärtner mulcht die Beete, damit die Erde feucht bleibt und nichts austrocknet)"']);
    });

    test('a question that gained a sidenote many times its length — one addition, word by word', () => {
        const { before, after } = fixture('appended-note');
        assert.deepStrictEqual(lines(before, after), ['added "(Handbuch 12:14, 17-21Gießt ihn regelmäßig; schneidet nicht zu früh zurück; schützt die Rinde; düngt nicht im Winter; stützt ihn bei Sturm mit einem Pfahl)"']);
    });

    test('a summary replaced by the passage — the heading\'s word, and the paragraph old and new', () => {
        const { before, after } = fixture('summary-to-quote');
        assert.deepStrictEqual(lines(before, after), [
            'replaced "Kapitel" was "Kap."',
            'replaced block "20 Wir warten geduldigOder „Wir lassen uns Zeit". auf den Frühling. Der Gärtner ist sorgsam und bleibt geduldig." was "Der Gärtner ist geduldig und sorgsam"',
        ]);
    });

    test('a reference that became a sidenote, and a summary replaced by the passage', () => {
        const { before, after } = fixture('reference-to-note');
        assert.deepStrictEqual(lines(before, after), [
            'replaced "Handbuch 27:17Wasser am Morgen, Schatten am Mittag" was "Handbuch 27:17"',
            'replaced block "17 Wie Wasser am Morgen die Pflanzen stärkt, so schützt am Mittag ein kühler SchattenWtl. „das Dach der Blätter".." was "Wasser am Morgen, Schatten am Mittag"',
        ]);
    });

    test('a passage recoloured — formatting only, two changes, the words untouched', () => {
        const { before, after } = fixture('recoloured');
        assert.deepStrictEqual(lines(before, after), [
            'formatting/formatting "wie ein gedeckter Tisch" (plain → Italic (*))',
            'formatting/formatting "wie das Festmahl am Abend" (plain → Emphasis (_))',
        ]);
    });

    test('notes added, a passage completed and recoloured — words and formatting apart', () => {
        const { before, after } = fixture('mixed');
        assert.deepStrictEqual(lines(before, after), [
            'added "(Hb 41:11alles unter dem Dach gehört dazu Kap. 24:1Der Garten braucht Wasser und Licht im Sommer)"',
            'replaced "Hb" was "Handbuch"',
            'replaced "Wer hat zuerst die Beete angelegt, die jetzt so reich tragen? Alles" was "alles"',
            'formatting/formatting "unter dem Dach gehört dazu" (plain → Italic (*))',
            'added "."',
            'formatting/formatting "Der Garten braucht Wasser und Licht im Sommer" (plain → Italic (*))',
            'added ", das gute Wetter und seine Pflege."',
        ]);
    });
});
