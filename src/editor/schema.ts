import { DOMOutputSpec, DOMParser, Fragment, Mark, Node, NodeSpec, Schema, TagParseRule } from 'prosemirror-model';
import { tableNodes } from 'prosemirror-tables';
import { ADMONITION_TYPES, NOTE_SYNTAX, plainWikiEmbed } from '../syntax/markers';
import { withoutTextBraceEnd } from '../syntax/attrsLiteral';
import type { AddressSource } from './addresses';
import { domAttrsOf } from './attrs';
import { languageOf } from './fences';
import { deleteKeyName, isMacPlatform } from './keys';
import { EMBED_WAY_BACK, VERB } from './verbs';

/**
 * The rich editor's document model, shared by the extension host (which parses
 * and serializes) and the webview (which edits), so it must not need a DOM to
 * load.
 *
 * Two families of top-level node:
 *
 * - **Editable** (`paragraph`, `heading`, the lists, `blockquote`, `code_block`,
 *   `horizontal_rule`, `container`, `admonition`): the editable core. Each top-level one carries
 *   `src`, the exact slice of the file it was parsed from, and `gap`, the text
 *   between the previous block and itself. `src` stays set while the node is
 *   untouched and the serializer emits it verbatim; `fidelityPlugin` clears it
 *   when the node changes, and the serializer then writes the node by rule. A
 *   node inserted by the UI has `src: null` and `gap: null`. Nested nodes carry
 *   `null` in both: fidelity is a property of top-level blocks.
 * - **Source** (`front_matter`, `raw_block`, `injected_block`): atoms whose
 *   `src` is emitted unconditionally. Only the UI changes it, and only by setting
 *   the attribute explicitly.
 *
 * `toDOM` renders placeholders for the atoms: their HTML comes from the host
 * and is attached by a node view, not by the schema.
 *
 * Inline, a textblock holds text under the marks at the end of this file —
 * CommonMark's and this extension's own (`==`, `^`, `~`, `~~`, `[[…]]`), and an
 * attribute span (`[text]{…}`) — images, hard breaks, Req Explorer's badges,
 * footnote references, and the note family (sidenotes, marginal notes,
 * sidebars), each drawn as the element the engine renders.
 *
 * Footnotes (wave 4 #5b): a reference, `[^label]` or an inline `^[…]`, is an
 * inline atom (`footnote_ref`) wherever text may stand — a paragraph at any
 * depth, a heading, a table cell, a note's reference or body. Its number is
 * the page's to count, never an attribute (`webview/footnotes.ts`). A
 * definition, `[^label]: …`, is a `footnote_entry` where the file writes it,
 * at the top level, holding blocks as a list item does; an unused one and a
 * repeated label are entries too, which the page marks.
 *
 * Two editable nodes hold blocks of their own and mirror their plugin's DOM:
 * `container` (`::: name info` … `:::`, a `div` with the info's classes) and
 * `admonition` (`!!! type "Title"`, `div.admonition.<type>`, its title drawn by
 * the page as the plugin's `p.admonition-title`, see `admonitionTitleSpec`).
 *
 * A `{…}` attribute literal is kept verbatim wherever the editor edits it — the
 * span mark's `literal`, emphasis' and a link's `literal` (`_x_{.a}`), a
 * top-level block's `attrsSuffix` — and the element is
 * drawn with the attributes the literal gives (`domAttrsOf`), so the page's
 * stylesheets style it as they style the preview.
 *
 * A pipe table is `table` > `table_row` > `table_header` | `table_cell`, the
 * nodes `prosemirror-tables` works on (see *Tables* below).
 */

/** The top-level editable node types, whose `src` the fidelity plugin clears on change. */
export const EDITABLE_TOP_NODES: ReadonlySet<string> = new Set([
    'paragraph', 'heading', 'bullet_list', 'ordered_list', 'blockquote', 'code_block', 'horizontal_rule',
    'container', 'admonition', 'table', 'footnote_entry',
]);

/** The nodes that hold blocks and are written around them: a container and an admonition. */
export const WRAPPER_NODES: ReadonlySet<string> = new Set(['container', 'admonition']);

/** The nodes that carry a block attribute literal (`attrsSuffix`); a heading carries one too, with its anchor. */
export const SUFFIX_NODES: ReadonlySet<string> = new Set([
    'paragraph', 'heading', 'bullet_list', 'ordered_list', 'code_block', 'horizontal_rule', 'blockquote', 'table',
]);

/**
 * A top-level block's `{…}` literal, verbatim, and where it stood
 * (`AttrsPlacement` in `blocks.ts`: `end`, `glued`, `line`, `blank`). Both `null` on a
 * block that has none; a nested block never carries one (`fidelity.ts`).
 */
const suffixAttrs = {
    attrsSuffix: { default: null as string | null },
    attrsPlacement: { default: null as string | null },
};

/** The attributes the block's literal gives, merged under the ones the node draws itself. */
function withSuffix(node: Node, own: Record<string, string | null> = {}): Record<string, string | null> {
    return { ...domAttrsOf(node.attrs.attrsSuffix as string | null), ...own };
}

/**
 * The class a container is drawn with: `markdownItContainer.ts` puts the whole
 * info, trimmed, in its `class`, less a brace of the text's own it ends with
 * (`withoutTextBraceEnd`: `::: note {a = b}` is `class="note"`).
 */
export function containerClass(name: string, info: string): string {
    return withoutTextBraceEnd(`${name}${info}`);
}

/**
 * An admonition's title bar as `markdownItAdmonition.ts` renders it:
 * `p.admonition-title`, the first child of `div.admonition`. A content hole
 * must be the only child of its element, so the schema cannot draw it beside
 * the body; the page puts it there as a widget (`webview/wrappers.ts`) and a
 * test puts it there the same way when comparing with the engine.
 */
export function admonitionTitleSpec(title: string): DOMOutputSpec {
    return ['p', { class: 'admonition-title', contenteditable: 'false', 'data-mep-admonition-title': '' }, title];
}

/** The type an admonition's classes name: the first known one, else `note`, as the plugin decides. */
/**
 * A pasted list: the editor's own copy says so with data-tight; a loose list's
 * items hold paragraphs, a tight one's (as markdown-it renders it) hold text.
 */
function listDomIsTight(dom: HTMLElement): boolean {
    if (dom.hasAttribute('data-tight')) {
        return true;
    }
    return !Array.from(dom.children).some(li => Array.from(li.children).some(c => c.tagName === 'P'));
}

function admonitionTypeOf(dom: HTMLElement): string {
    return Array.from(dom.classList).find(c => c !== 'admonition' && ADMONITION_TYPES.includes(c)) ?? 'note';
}

/** A footnote reference's spelling, as the file holds it: `[^label]`, or `^[source]` for an inline footnote. */
export function footnoteSpelling(node: Node): string {
    const label = node.attrs.label as string | null;
    return label !== null ? `[^${label}]` : `^[${node.attrs.source as string}]`;
}

/** The top-level node types emitted from `src` whatever happens to them. */
export const SOURCE_NODES: ReadonlySet<string> = new Set(['front_matter', 'raw_block', 'injected_block']);

/**
 * `src` and `gap`, on every node that can stand at top level; and `joined`, on a
 * nested one the file wrote straight under the block before it, with no blank
 * line (`#### Video` then `- …` in a quote) — a top-level block's `gap` says that.
 */
const sourceAttrs = {
    src: { default: null as string | null },
    gap: { default: null as string | null },
    joined: { default: false },
};

function headingDOM(node: Node): DOMOutputSpec {
    const level = node.attrs.level as number;
    const anchor = node.attrs.anchor as string | null;
    const prefix = node.attrs.reqPrefix as string | null;
    // Everything the suffix gives (`{#id .unnumbered}`), the anchor as the id.
    const attrs: Record<string, string> = domAttrsOf(node.attrs.attrsSuffix as string | null);
    if (anchor) {
        attrs.id = anchor;
    }
    if (prefix) {
        // The requirement id is read-only (the anchor migration owns it), so it
        // sits outside the content hole where no keystroke reaches it.
        return ['h' + level, attrs,
            ['span', { class: 'mep-req-prefix', contenteditable: 'false' }, prefix],
            ['span', { class: 'mep-heading-text' }, 0]];
    }
    return ['h' + level, attrs, 0];
}

/**
 * The element each emphasis delimiter renders as in the preview. `markdown-it-ib`,
 * in this extension's registry, turns `*` into `<i>` and `**` into `<b>`; `_` and
 * `__` keep CommonMark's `<em>` and `<strong>`. A stylesheet can style the four
 * apart, so the editor draws each as the preview does — drawing all of them as
 * `<em>`/`<strong>` showed `*x*` differently from the preview. The engine is the
 * authority; `test/unit/editor/emphasis.test.ts` holds this table to it.
 */
export const EMPHASIS_TAGS: Readonly<Record<string, string>> = { '*': 'i', '_': 'em', '**': 'b', '__': 'strong' };

function emphasisDOM(mark: Mark): DOMOutputSpec {
    const tag = EMPHASIS_TAGS[mark.attrs.markup as string] ?? (mark.type.name === 'em' ? 'i' : 'b');
    return mark.attrs.literal ? [tag, literalDOM(mark)] : [tag];
}

/** Each delimiter's element read back as that delimiter, so a copied `<em>` pastes as `_`, not `*`; with the literal it was drawn with. */
function emphasisParseRules(markups: readonly string[]): (TagParseRule & { attrs: { markup: string } })[] {
    return markups.map(markup => ({ tag: EMPHASIS_TAGS[markup], attrs: { markup }, getAttrs: (dom: HTMLElement) => ({ markup, literal: literalOfDOM(dom) }) }));
}

/**
 * A mark's `{…}` literal written after its closing delimiter — emphasis',
 * strikethrough's, a highlight's, a link's, inline code's, superscript's,
 * subscript's, a key's (`_x_{.a}`, `[x](u){.a}`, `` `x`{.a} ``): kept
 * verbatim, `null` for none, and written back after that delimiter
 * (`inlineLiterals.ts`). An image carries one the same way.
 */
const markLiteral = { literal: { default: null as string | null } };

/**
 * The attributes a mark or an image with a literal is drawn with: what the literal gives
 * (`domAttrsOf`), as the engine renders them on the element, and the literal
 * itself in `data-mep-attrs`, by which a copy of it in the page pastes with
 * it — as an attribute span's is (`attr_span`).
 */
export function literalDOM(carrier: Mark | Node): Record<string, string> {
    const literal = carrier.attrs.literal as string;
    return { ...domAttrsOf(literal), 'data-mep-attrs': literal };
}

/**
 * On an attribute span's element (`attr_span`): the editor's own copy of
 * `[x]{.left-sidebar}` or `[x]{.sn-ref}` pastes as the span, not as the note
 * or sidebar its class names, whose rules read before it (#15 review 2).
 */
const SPAN_ATTR = 'data-mep-span';

/** The literal an element of the page was drawn with (`literalDOM`), or `null`: HTML from elsewhere carries none. */
function literalOfDOM(dom: HTMLElement): string | null {
    return dom.getAttribute('data-mep-attrs') || null;
}

// ---------------------------------------------------------------------------
// The note family: sidenotes, marginal notes, sidebars
// ---------------------------------------------------------------------------

/*
 * `markdownItSidenote.ts` renders a note as its reference with the note nested
 * inside it — `<span class="sn-ref"><span class="sn-anchor">reference</span><span class="sidenote">note</span></span>`
 * — and a sidebar as one span. The editor draws exactly that DOM, so every
 * stylesheet written for the preview (the margin layout, a reader's own
 * `.sidenote` rules) applies to the note being edited, unchanged:
 *
 * - `sidenote` is the `span.sn-ref`, holding two inline nodes: `note_ref`, the
 *   reference, and `sidenote_body`, the `span.sidenote`. `note_ref` is the
 *   plugin's anchor, `span.sn-anchor`, plus `data-mep-note-ref`, which no
 *   stylesheet of the preview names and by which a copy made here is known.
 * - `marginal_note` likewise: `span.mn-ref` > `note_ref` (`span.mn-anchor`) +
 *   `marginal_note_body` (`span.mnote`). The two bodies are two types because
 *   their class is part of what they are; the reference is one type in both,
 *   its anchor class an attribute (`noteRef` sets it).
 * - `left_sidebar` and `right_sidebar` are one span each with the content in it.
 * - The four carry a `literal`: the `{…}` glued to the closing marker, which
 *   the plugin gives the outer span (`span.mn-ref.tipp`), drawn on it after
 *   the plugin's class (`withClass`). A reference and a body carry none.
 *
 * What a note may hold is the plugin's answer. It parses a reference and a
 * body with the full inline parser, so every mark may be inside. It cannot
 * hold a note of its own kind — the first closing marker ends the outer one —
 * but it can hold one of another kind (`++a|see !!b|c!!++`), and a sidebar the
 * other sidebar. The editor keeps the family out of note content altogether
 * (`note_inline` has no note in it): one level is what the corpus writes, and
 * a content expression cannot say "any note but my own kind, at any depth".
 * A paragraph whose file nests notes stays a source block (`blocks.ts`).
 */

/** The note and sidebar nodes, the ones the toolbar wraps a selection in. */
export const NOTE_NODES: ReadonlySet<string> = new Set(['sidenote', 'marginal_note', 'left_sidebar', 'right_sidebar']);

/** The nodes that hold a note's text: a reference, a body, or a sidebar (which is its own body). */
export const NOTE_PART_NODES: ReadonlySet<string> = new Set(['note_ref', 'sidenote_body', 'marginal_note_body', 'left_sidebar', 'right_sidebar']);

const NOTE_REF_ATTR = 'data-mep-note-ref';

/** Where a link's own title is kept in the editor's DOM, its `title` showing the href instead. */
const LINK_TITLE_ATTR = 'data-mep-title';

/** On an address the parser read as a link by itself, in the editor's DOM: the mark's `markup`, and what the file writes where that is not the text (`AddressSource`). */
const LINK_MARKUP_ATTR = 'data-mep-markup';
const LINK_WRITTEN_ATTR = 'data-mep-written';

/**
 * What a pasted link is: an address — its text is the one it leads to, as a
 * copy from the editor says it wrote it, bare otherwise — is written as one
 * again; any other link, half an address's text among them, is `[text](href)`.
 */
function pastedAddress(dom: HTMLElement): { markup: string | null; source: AddressSource | null } {
    const shown = dom.textContent ?? '';
    const href = dom.getAttribute('href') ?? '';
    const written = dom.getAttribute(LINK_WRITTEN_ATTR);
    const reads = (address: string) => {
        try {
            return address === shown || decodeURI(address) === shown;
        } catch {
            return false;
        }
    };
    // The address itself has no space; what it shows may (`a b` for `a%20b`).
    const isAddress = written !== null ? reads(written) : !/\s/.test(href) && (reads(href) || href === `mailto:${shown}`);
    if (!isAddress || !/^(?:[a-z][a-z0-9+.-]*:|\/\/)\S/i.test(href)) {
        return { markup: null, source: null };
    }
    const markup = dom.getAttribute(LINK_MARKUP_ATTR) === 'autolink' ? 'autolink' : 'linkify';
    // An address shown readable (`a b` for `a%20b`) is written as it leads, as a copy from the editor says it.
    const spelled = written ?? (href !== shown && href !== `mailto:${shown}` ? href : null);
    return { markup, source: spelled === null ? null : { shown, written: spelled } };
}

/** A wiki embed's tooltip: what it is, and the two ways to its text and the one way back. */
function wikiEmbedTitle(): string {
    return `Wiki embed — kept as written. ${deleteKeyName('Backspace', isMacPlatform())} right after typing, or ${VERB.convertToText}, makes it text; ${EMBED_WAY_BACK}`;
}

/**
 * A pasted note (the preview's HTML, or the editor's own copy): its `.sidenote`
 * or `.mnote` child is the body, everything else the reference — unwrapped
 * from the editor's own reference span when the copy came from here.
 */
function noteContent(bodyType: string, bodyClass: string, anchorClass: string) {
    return (dom: globalThis.Node, schema: Schema): Fragment => {
        const element = dom as HTMLElement;
        const doc = element.ownerDocument;
        const refHolder = doc.createElement('span');
        const bodyHolder = doc.createElement('span');
        for (const child of Array.from(element.childNodes)) {
            const el = child.nodeType === 1 ? child as HTMLElement : null;
            if (el?.classList.contains(bodyClass)) {
                bodyHolder.append(...Array.from(el.cloneNode(true).childNodes));
            } else if (el?.hasAttribute(NOTE_REF_ATTR) || el?.classList.contains(anchorClass)) {
                // The editor's own reference span, or the preview's anchor: its text is the reference.
                refHolder.append(...Array.from(el.cloneNode(true).childNodes));
            } else {
                refHolder.append(child.cloneNode(true));
            }
        }
        const parser = DOMParser.fromSchema(schema);
        return Fragment.from([
            parser.parse(refHolder, { topNode: schema.nodes.note_ref.create({ anchor: anchorClass }) }),
            parser.parse(bodyHolder, { topNode: schema.nodes[bodyType].create() }),
        ]);
    };
}

/**
 * The attributes of a note's or a sidebar's outer span: the plugin's class
 * first, as the engine renders it (`mn-ref tipp`), then what its `{…}`
 * literal gives (`literalDOM`) — a literal's `class` adds to the plugin's,
 * never replaces it.
 */
function withClass(cls: string, literal: string | null): Record<string, string> {
    if (literal === null) {
        return { class: cls };
    }
    const given = domAttrsOf(literal);
    return { ...given, class: [cls, given.class].filter(Boolean).join(' '), 'data-mep-attrs': literal };
}

/** A note's or a sidebar's `{…}` literal (`inlineLiterals.ts`), written right after its closing marker. */
const noteLiteral = { literal: { default: null as string | null } };

/** Inline nodes that hold inline content and must not be crossed by joining or lifting. */
function notePart(className: string | null, extra: Partial<NodeSpec> = {}): NodeSpec {
    return {
        inline: true,
        content: 'note_inline*',
        isolating: true,
        ...extra,
        toDOM(node): DOMOutputSpec {
            // A sidebar is its own part and carries a literal; a reference and a body carry none.
            return ['span', className === null ? { class: node.attrs.anchor, [NOTE_REF_ATTR]: '' } : withClass(className, (node.attrs.literal as string | null | undefined) ?? null), 0];
        },
    };
}

/** A sidebar: one part carrying its literal. */
function sidebarNode(className: string): NodeSpec {
    return notePart(className, {
        group: 'inline',
        attrs: noteLiteral,
        // Before the attribute span's `span[data-mep-attrs]` (a mark's rule, read first at equal priority): a copy of a sidebar with a literal pastes as the sidebar.
        // The editor's own copy of a span carrying the class (`[x]{.left-sidebar}`) is the span (`SPAN_ATTR`, #15 review 2).
        parseDOM: [{ tag: `span.${className}`, priority: 60, getAttrs: (dom: HTMLElement) => (dom.hasAttribute(SPAN_ATTR) ? false : { literal: literalOfDOM(dom) }) }],
    });
}

function noteNode(refClass: string, bodyType: string, bodyClass: string, anchorClass: string): NodeSpec {
    return {
        inline: true,
        group: 'inline',
        content: `note_ref ${bodyType}`,
        isolating: true,
        attrs: noteLiteral,
        // Before the attribute span's rule, as a sidebar's (`sidebarNode`): `span.mn-ref.tipp[data-mep-attrs]` is the note.
        parseDOM: [{ tag: `span.${refClass}`, priority: 60, getAttrs: (dom: HTMLElement) => (dom.hasAttribute(SPAN_ATTR) ? false : { literal: literalOfDOM(dom) }), getContent: noteContent(bodyType, bodyClass, anchorClass) }],
        toDOM(node): DOMOutputSpec { return ['span', withClass(refClass, node.attrs.literal as string | null), 0]; },
    };
}

/**
 * A note's reference, carrying the anchor class of its kind: the one way a
 * `note_ref` is made. The attribute cannot be required: ProseMirror refuses a
 * node it cannot generate in a required position (`note_ref sidenote_body`),
 * so it defaults to `null` — a reference drawn without its anchor — and the
 * tests hold every place that makes one to a parse of what it writes.
 */
export function noteRef(kind: 'sidenote' | 'marginal_note', content?: Fragment | Node | Node[] | null): Node {
    const anchor = (kind === 'sidenote' ? NOTE_SYNTAX.sidenote : NOTE_SYNTAX.marginalNote).anchorClass;
    return editorSchema.nodes.note_ref.create({ anchor }, content);
}

const SN = NOTE_SYNTAX.sidenote;
const MN = NOTE_SYNTAX.marginalNote;
const LS = NOTE_SYNTAX.leftSidebar;
const RS = NOTE_SYNTAX.rightSidebar;

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/*
 * A pipe table — the GFM subset of what markdown-it-multimd-table reads (a
 * header row, the delimiter row, body rows, one line each, inline content in
 * the cells; `blocks.ts` leaves every multimd extension a source block) — is
 * the four nodes `prosemirror-tables` works on, made by its `tableNodes`:
 * `table` > `table_row` > `table_header` | `table_cell`.
 *
 * **A cell is a textblock** (`cellContent` a set of inline nodes), not the
 * library's default of a cell holding blocks. A pipe table's cell is one line
 * of inline content and nothing else: a cell of paragraphs would let `Enter`
 * make a second block in it, which has no Markdown, and would need a node and
 * a serializer rule that write a paragraph without its blank line. The
 * library's commands work on either: they fill a new cell with `createAndFill`
 * and select a cell's content with `TextSelection.between`. What a textblock
 * cell costs is `Enter`: ProseMirror's `splitBlock` would split the cell into
 * two cells of one row, so the page takes it (`webview/tables.ts`).
 *
 * **What a cell holds** is the paragraph's inline set without two things: a
 * hard break — a row is one line, `\` at its end continues the row
 * (markdown-it-multimd-table's multi-line row) and `<br>` is raw HTML — and the
 * two notes with a reference, whose `|` separator is a cell boundary; escaped
 * as `\|`, the notes plugin still ends the reference there, backslash and all
 * (`++ref\|note++` renders the reference `ref\`). The sidebars hold no `|` and
 * stay. A table holding a note is a source block (`blocks.ts`).
 *
 * **The column's alignment is an attribute of every cell of it** (`align`,
 * `left` | `center` | `right` | `null`), drawn as the plugin draws it,
 * `style="text-align:…"`, and written back into the delimiter row from the
 * header cell's (`serialize.ts`); the page keeps a column's cells equal to its
 * header's (`webview/tables.ts`). Spans are not Markdown here: a pasted
 * `colspan` or `rowspan` reads as 1, and the library's `fixTables` fills the
 * holes that leaves. Column widths are not either: `columnResizing` is not
 * installed and `colwidth` is never set.
 *
 * **The DOM is the library's, not the plugin's.** The engine renders
 * `<table><thead><tr><th>…</th></tr></thead><tbody>…</tbody></table>`; one node
 * has one content hole, so the editor draws every row inside one `<tbody>`, the
 * header row's cells `<th>`. A rule keyed on `thead` (`thead th`) does not reach
 * the header row here, and `tr:nth-child(2n)` counts the header row, so striping
 * falls on the other rows. `table` is in its own group, `top_block`, so a table
 * stands at the top level only, where `blocks.ts` reads one.
 */

/** A column's alignment, as the delimiter row writes it: `:--`, `:-:`, `--:`, or `---` for `null`. */
export type TableAlign = 'left' | 'center' | 'right' | null;

/** The alignment an engine-rendered or pasted cell carries: its `style`'s `text-align`, else its `align`. */
export function alignOfStyle(style: string | null | undefined): TableAlign {
    const m = /text-align\s*:\s*(left|center|right)/i.exec(style ?? '');
    return m ? (m[1].toLowerCase() as TableAlign) : null;
}

/** The inline content of a table cell: the paragraph's, without hard breaks and the notes with a reference. */
export const TABLE_CELL_CONTENT = '(text | image | inline_atom | wiki_embed | emoji | footnote_ref | left_sidebar | right_sidebar)*';

const tableSpecs = tableNodes({
    tableGroup: 'top_block',
    cellContent: TABLE_CELL_CONTENT,
    cellAttributes: {
        align: {
            default: null,
            getFromDOM: dom => alignOfStyle(dom.getAttribute('style')) ?? alignOfStyle(`text-align:${dom.getAttribute('align') ?? ''}`),
            setDOMAttr: (value, attrs) => {
                if (value) {
                    attrs.style = `text-align:${value as string}`;
                }
            },
        },
    },
});

/** A cell's parse rule with spans read as 1: a pipe table has none. */
function spanless(spec: NodeSpec): NodeSpec {
    const rules = (spec.parseDOM ?? []).map((rule): TagParseRule => {
        const getAttrs = rule.getAttrs;
        return {
            ...rule,
            getAttrs: (dom: HTMLElement) => {
                const attrs = typeof getAttrs === 'function' ? getAttrs(dom) : {};
                return attrs === false ? false : { ...(attrs ?? {}), colspan: 1, rowspan: 1, colwidth: null };
            },
        };
    });
    return { ...spec, parseDOM: rules };
}

export const editorSchema = new Schema({
    nodes: {
        doc: {
            // No `block+`: a document holding only front matter must stay one,
            // and a filler paragraph would be written into the file.
            content: 'front_matter? (block | source | top_block)*',
        },
        // Listed first among block nodes so it is the one ProseMirror uses to fill.
        paragraph: {
            content: 'inline*',
            group: 'block',
            attrs: {
                ...sourceAttrs,
                /** The column a changed paragraph is wrapped at, read off its original lines (`measureWrapWidth`); `null` when they gave none. */
                wrapWidth: { default: null as number | null },
                /** For a paragraph that was one line: that line's width. Wrapped at the larger of it and the default (`measureLineWidth`). */
                lineWidth: { default: null as number | null },
                ...suffixAttrs,
            },
            // An admonition's title bar is its node's attribute, never a paragraph of its body.
            parseDOM: [{ tag: 'p.admonition-title', ignore: true }, { tag: 'p' }],
            toDOM(node): DOMOutputSpec { return ['p', withSuffix(node), 0]; },
        },
        heading: {
            // A note is written inside the heading's one line; a hard break is not.
            content: '(text | image | inline_atom | wiki_embed | emoji | footnote_ref | sidenote | marginal_note | left_sidebar | right_sidebar)*',
            group: 'block',
            defining: true,
            attrs: {
                level: { default: 1 },
                ...sourceAttrs,
                /** A requirement heading's `ID: ` prefix, lifted out of the editable text and written back verbatim. */
                reqPrefix: { default: null as string | null },
                /** The `id` attribute `markdown-it-attrs` read from the suffix. */
                anchor: { default: null as string | null },
                /** The literal `{…}` suffix of the source line, written back verbatim after the text. */
                attrsSuffix: { default: null as string | null },
            },
            parseDOM: [1, 2, 3, 4, 5, 6].map(level => ({ tag: 'h' + level, attrs: { level } })),
            toDOM: headingDOM,
        },
        blockquote: {
            content: 'block+',
            group: 'block',
            defining: true,
            attrs: { ...sourceAttrs, ...suffixAttrs },
            parseDOM: [{ tag: 'blockquote' }],
            toDOM(node): DOMOutputSpec { return ['blockquote', withSuffix(node), 0]; },
        },
        container: {
            content: 'block+',
            group: 'block',
            defining: true,
            attrs: {
                ...sourceAttrs,
                /** The first word of the opening line's info: `warning` in `::: warning big`. */
                name: { default: '' },
                /** The rest of the info after the name, verbatim (` big`, its leading space included). */
                info: { default: '' },
                /** The fence as written, `:::` or longer; the serializer lengthens it around a nested one. */
                markup: { default: ':::' },
            },
            parseDOM: [{
                tag: 'div[data-mep-container]',
                getAttrs: (dom: HTMLElement) => ({ name: dom.getAttribute('data-mep-container') ?? '', info: dom.getAttribute('data-mep-info') ?? '' }),
            }],
            toDOM(node): DOMOutputSpec {
                const name = node.attrs.name as string;
                const info = node.attrs.info as string;
                return ['div', { class: containerClass(name, info), 'data-mep-container': name, 'data-mep-info': info }, 0];
            },
        },
        admonition: {
            content: 'block+',
            group: 'block',
            defining: true,
            attrs: {
                ...sourceAttrs,
                /** One of `ADMONITION_TYPES`: the second class of `div.admonition`. */
                type: { default: 'note' },
                /** The title bar's text, as written between the quotes; `''` for none (no title bar). */
                title: { default: '' },
                /** The marker as written, `!!!` or longer. */
                markup: { default: '!!!' },
                /**
                 * The opening line as written, while type and title are what it says:
                 * a changed body keeps `!!! note Some title` instead of rewriting it
                 * as `!!! note "Some title"`. The verbs that change either clear it.
                 */
                header: { default: null as string | null },
            },
            parseDOM: [{
                tag: 'div.admonition',
                getAttrs: (dom: HTMLElement) => ({
                    type: admonitionTypeOf(dom),
                    title: dom.getAttribute('data-mep-title') ?? dom.querySelector(':scope > .admonition-title')?.textContent?.trim() ?? '',
                }),
            }],
            toDOM(node): DOMOutputSpec {
                return ['div', { class: `admonition ${node.attrs.type as string}`, 'data-mep-title': node.attrs.title as string }, 0];
            },
        },
        bullet_list: {
            content: 'list_item+',
            group: 'block',
            attrs: {
                ...sourceAttrs,
                /** The bullet character the list was written with. */
                bullet: { default: '-' },
                /** A list made in the editor is tight, as a Markdown author writes one. */
                tight: { default: true },
                ...suffixAttrs,
            },
            parseDOM: [{ tag: 'ul', getAttrs: (dom: HTMLElement) => ({ tight: listDomIsTight(dom) }) }],
            toDOM(node): DOMOutputSpec { return ['ul', withSuffix(node, { 'data-tight': node.attrs.tight ? 'true' : null }), 0]; },
        },
        ordered_list: {
            content: 'list_item+',
            group: 'block',
            attrs: {
                ...sourceAttrs,
                order: { default: 1 },
                /** `.` or `)`, as written. */
                delimiter: { default: '.' },
                tight: { default: true },
                ...suffixAttrs,
            },
            parseDOM: [{
                tag: 'ol',
                getAttrs: (dom: HTMLElement) => ({
                    order: dom.hasAttribute('start') ? Number(dom.getAttribute('start')) : 1,
                    tight: listDomIsTight(dom),
                }),
            }],
            toDOM(node): DOMOutputSpec {
                return ['ol', withSuffix(node, {
                    start: node.attrs.order === 1 ? null : String(node.attrs.order),
                    'data-tight': node.attrs.tight ? 'true' : null,
                }), 0];
            },
        },
        list_item: {
            content: 'block+',
            defining: true,
            attrs: {
                /**
                 * The item's `{…}`, verbatim, written at the end of its first
                 * paragraph (`- text {.a}`) at any depth; `null` for none. Not an
                 * `attrsSuffix`: that is a top-level block's, which a nested one loses.
                 */
                literal: { default: null as string | null },
            },
            parseDOM: [{ tag: 'li' }],
            toDOM(node): DOMOutputSpec { return ['li', domAttrsOf(node.attrs.literal as string | null), 0]; },
        },
        code_block: {
            content: 'text*',
            group: 'block',
            code: true,
            defining: true,
            marks: '',
            attrs: {
                ...sourceAttrs,
                /** The fence's info string. */
                params: { default: '' },
                /** The fence as written (```` ``` ````, `~~~~`, …), or `''` for an indented code block. */
                markup: { default: '```' },
                ...suffixAttrs,
            },
            parseDOM: [{
                tag: 'pre',
                preserveWhitespace: 'full' as const,
                getAttrs: (dom: HTMLElement) => ({ params: dom.getAttribute('data-params') || '' }),
            }],
            toDOM(node): DOMOutputSpec {
                // The fence's attributes are on its `<code>`, as the engine renders them. `data-lang`
                // is the editor's corner tag (`editor.css`, `pre[data-lang]::before`): chrome, no node of its own.
                const params = node.attrs.params as string;
                const language = languageOf(params);
                return ['pre', { ...(params ? { 'data-params': params } : {}), ...(language ? { 'data-lang': language } : {}) }, ['code', withSuffix(node), 0]];
            },
        },
        horizontal_rule: {
            group: 'block',
            attrs: {
                ...sourceAttrs,
                /** The rule as markdown-it normalized it (`---`, `***`, `___`), without an attribute suffix. */
                markup: { default: '---' },
                ...suffixAttrs,
            },
            parseDOM: [{ tag: 'hr' }],
            toDOM(node): DOMOutputSpec { return ['div', ['hr', withSuffix(node)]]; },
        },
        table: {
            ...tableSpecs.table,
            attrs: { ...sourceAttrs, ...suffixAttrs },
            toDOM(node): DOMOutputSpec { return ['table', withSuffix(node), ['tbody', 0]]; },
        },
        // A footnote's text where the file writes it, `[^label]: …` (wave 4 #5b): a
        // top-level block holding blocks, the first written on the definition's
        // line, the others indented by four. Drawn as an item of the rendered
        // list is drawn; its number is the page's (`webview/footnotes.ts`).
        // Top level only (`top_block`): a definition inside another block stays source.
        footnote_entry: {
            group: 'top_block',
            content: 'block+',
            defining: true,
            isolating: true,
            attrs: {
                /** The label of `[^label]:`. */
                label: {},
                ...sourceAttrs,
                /** What stands between `]:` and the text, as written. */
                space: { default: ' ' },
                /** The first paragraph's continuation lines' prefix as written: `''` (lazy), `'  '`, `'    '`; `null` for one not read. */
                continuation: { default: null as string | null },
                /** How a hard break in it is written: `'  '` (two spaces) or `'\\'`; `null` for none read. */
                breakStyle: { default: null as string | null },
            },
            parseDOM: [{
                tag: 'div[data-mep-fn-entry]',
                contentElement: 'div.mep-fn-body',
                getAttrs: (dom: HTMLElement) => ({ label: dom.getAttribute('data-mep-fn-entry') ?? '' }),
            }],
            toDOM(node): DOMOutputSpec {
                return ['div', { class: 'mep-fn-entry', 'data-mep-fn-entry': node.attrs.label as string }, ['div', { class: 'mep-fn-body' }, 0]];
            },
        },
        table_row: tableSpecs.table_row,
        table_header: spanless(tableSpecs.table_header),
        table_cell: spanless(tableSpecs.table_cell),
        front_matter: {
            atom: true,
            selectable: true,
            attrs: { src: { default: '' } },
            toDOM(node): DOMOutputSpec {
                return ['pre', { class: 'mep-front-matter', 'data-mep-front-matter': '' }, node.attrs.src as string];
            },
        },
        raw_block: {
            group: 'source',
            atom: true,
            selectable: true,
            attrs: {
                src: { default: '' },
                gap: { default: null as string | null },
                /** The block rendered by the host's engine, for the node view to show. */
                html: { default: '' },
                /**
                 * What the block is when its bar can say more than "source": `multimd table` for
                 * a table using markdown-it-multimd-table's extensions, `table` for a pipe table
                 * holding what a cell cannot hold here; else the classifier's reason in words
                 * (`has a footnote`, `definition list`, `footnote text`, … `sourceReason.ts`), set at
                 * parse; `null` when no word says more (a block the page inserted, before its parse).
                 */
                construct: { default: null as string | null },
                /**
                 * The footnotes the block holds, which the page cannot read from its HTML: each
                 * reference in order (its label, `null` for an inline footnote) and each label it
                 * defines (`SourceBlock.footnotes`), so the numbers count it; `null` for none.
                 */
                footnotes: { default: null as { refs: (string | null)[]; defines: string[] } | null },
            },
            parseDOM: [{
                tag: 'div[data-mep-raw]',
                getAttrs: (dom: HTMLElement) => ({ src: dom.getAttribute('data-src') ?? '', gap: null, html: '' }),
            }],
            toDOM(node): DOMOutputSpec {
                return ['div', { class: 'mep-raw-block', 'data-mep-raw': '', 'data-src': node.attrs.src as string }];
            },
        },
        injected_block: {
            group: 'source',
            atom: true,
            selectable: true,
            attrs: {
                /** `atom`, `expansion` or `generated` (see `InjectedKind`). */
                kind: { default: 'atom' },
                /** Req Explorer's injection mark (`token.meta.reqExplorer`), or `null` for generated content. */
                mark: { default: null as unknown },
                html: { default: '' },
                /** An expansion's directive line; `null` for content that stands for no line and writes nothing. */
                src: { default: null as string | null },
                gap: { default: null as string | null },
            },
            parseDOM: [{
                tag: 'div[data-mep-injected]',
                getAttrs: (dom: HTMLElement) => {
                    const src = dom.getAttribute('data-src');
                    return { kind: dom.getAttribute('data-mep-injected') || 'atom', src: src === null ? null : src, gap: null };
                },
            }],
            toDOM(node): DOMOutputSpec {
                const attrs: Record<string, string> = {
                    class: 'mep-injected-block',
                    'data-mep-injected': node.attrs.kind as string,
                };
                if (node.attrs.src !== null) {
                    attrs['data-src'] = node.attrs.src as string;
                }
                return ['div', attrs];
            },
        },
        text: {
            group: 'inline note_inline',
        },
        image: {
            inline: true,
            group: 'inline note_inline',
            draggable: true,
            attrs: {
                src: {},
                alt: { default: null as string | null },
                title: { default: null as string | null },
                /** The `{…}` written after its `)` (`![a](s){.a}`), as an emphasis' is; `null` for none. */
                literal: { default: null as string | null },
            },
            parseDOM: [{
                tag: 'img[src]',
                getAttrs: (dom: HTMLElement) => ({
                    src: dom.getAttribute('src'),
                    title: dom.getAttribute('title'),
                    alt: dom.getAttribute('alt'),
                    literal: literalOfDOM(dom),
                }),
            }],
            toDOM(node): DOMOutputSpec {
                const { src, alt, title } = node.attrs as { src: string; alt: string | null; title: string | null };
                // A literal's attributes follow the image's own, as the engine renders them, and none
                // overrides them: a src, an alt or a title is no literal's (`READ_BACK`), as a link's href.
                const own = { src, alt, title };
                return ['img', node.attrs.literal ? { ...own, ...literalDOM(node), ...own } : own];
            },
        },
        hard_break: {
            inline: true,
            group: 'inline note_inline',
            selectable: false,
            parseDOM: [{ tag: 'br' }],
            toDOM(): DOMOutputSpec { return ['br']; },
        },
        inline_atom: {
            inline: true,
            group: 'inline note_inline',
            atom: true,
            selectable: true,
            attrs: {
                /** The injected inline HTML (the status badge), for the node view to show. */
                html: { default: '' },
                mark: { default: null as unknown },
            },
            toDOM(): DOMOutputSpec {
                return ['span', { class: 'mep-inline-atom', 'data-mep-inline-atom': '' }];
            },
        },
        // A wiki embed, `![[path/to/img.png]]` (`markdownItWikiEmbed.ts`): one
        // unit, drawn as the text the preview shows and written back as `source`,
        // exactly as it was written, never escaped.
        wiki_embed: {
            inline: true,
            group: 'inline note_inline',
            atom: true,
            selectable: true,
            draggable: true,
            attrs: {
                source: {},
            },
            // Its text, where ProseMirror reads text (a copy, an emptiness check): the source, plain (`plainWikiEmbed`).
            leafText: node => plainWikiEmbed(node.attrs.source as string),
            parseDOM: [{
                tag: 'span[data-mep-wiki-embed]',
                getAttrs: (dom: HTMLElement) => ({ source: dom.getAttribute('data-mep-wiki-embed') || dom.textContent || '' }),
            }],
            toDOM(node): DOMOutputSpec {
                const source = node.attrs.source as string;
                // Shown plain: a place's encoding of a character (`&#124;` in a note) is how it is written, not its name.
                return ['span', { class: 'mep-wiki-embed', 'data-mep-wiki-embed': source, title: wikiEmbedTitle() }, plainWikiEmbed(source)];
            },
        },
        // An emoji the file holds (`markdownItEmoji.ts`): one unit, drawn as its
        // glyph and written back as `source`, its spelling as the host read it,
        // never escaped. Its text, where ProseMirror reads text (a plain-text
        // copy, an emptiness check), is the glyph; the editor's own copy keeps the
        // atom by its `data-mep-emoji`.
        emoji: {
            inline: true,
            group: 'inline note_inline',
            atom: true,
            selectable: true,
            draggable: true,
            attrs: {
                source: {},
                name: {},
                glyph: {},
            },
            leafText: node => node.attrs.glyph as string,
            parseDOM: [{
                tag: 'span[data-mep-emoji]',
                // No spelling, no atom: the span is read as its text.
                getAttrs: (dom: HTMLElement) => (dom.getAttribute('data-mep-emoji') ?? '') === '' ? false : {
                    source: dom.getAttribute('data-mep-emoji'),
                    name: dom.getAttribute('data-mep-emoji-name') ?? '',
                    glyph: dom.textContent ?? '',
                },
            }],
            toDOM(node): DOMOutputSpec {
                const source = node.attrs.source as string;
                return ['span', { class: 'mep-emoji', 'data-mep-emoji': source, 'data-mep-emoji-name': node.attrs.name as string, title: `Emoji ${source} — kept as written` }, node.attrs.glyph as string];
            },
        },
        // A footnote reference: `[^label]`, or an inline footnote `^[source]`
        // (markdown-it-footnote). One unit, written back as its spelling, never
        // escaped. Its number is no attribute: the page counts it as the engine
        // does (`webview/footnotes.ts`), so renumbering is never a change of the
        // document. Its text, where ProseMirror reads text, is its spelling; the
        // editor's own copy keeps the atom by its `data-mep-fn`.
        footnote_ref: {
            inline: true,
            group: 'inline note_inline',
            atom: true,
            selectable: true,
            draggable: true,
            attrs: {
                /** The label of `[^label]`; `null` for an inline footnote. */
                label: { default: null as string | null },
                /** An inline footnote's text, verbatim between `^[` and `]`; `null` for a reference. */
                source: { default: null as string | null },
            },
            leafText: node => footnoteSpelling(node),
            // Only the editor's own copy: the preview's `sup.footnote-ref` does not say its label.
            parseDOM: [{
                tag: 'sup[data-mep-fn]',
                priority: 60,
                getAttrs: (dom: HTMLElement) => ({ label: dom.getAttribute('data-mep-fn-label'), source: dom.getAttribute('data-mep-fn-source') }),
            }],
            toDOM(node): DOMOutputSpec {
                const label = node.attrs.label as string | null;
                const spelled = label !== null ? { 'data-mep-fn-label': label } : { 'data-mep-fn-source': node.attrs.source as string };
                return ['sup', { class: 'footnote-ref mep-fn-ref', 'data-mep-fn': '', ...spelled }, footnoteSpelling(node)];
            },
        },
        sidenote: noteNode(SN.refClass, 'sidenote_body', SN.noteClass, SN.anchorClass),
        marginal_note: noteNode(MN.refClass, 'marginal_note_body', MN.noteClass, MN.anchorClass),
        note_ref: notePart(null, { attrs: { anchor: { default: null } } }),
        sidenote_body: notePart(SN.noteClass),
        marginal_note_body: notePart(MN.noteClass),
        left_sidebar: sidebarNode(LS.cssClass),
        right_sidebar: sidebarNode(RS.cssClass),
    },
    marks: {
        // Req Explorer's decoration, written as nothing. It opens by its run as
        // any mark does (`openingOrder` in `serialize.ts`), so one that ends
        // inside another mark's run does not split it; its rank only breaks
        // ties. Not inclusive, so typing after an id is prose.
        req_ref: {
            inclusive: false,
            attrs: {
                /** The tooltip the injected wrapper carries. */
                title: { default: null as string | null },
                mark: { default: null as unknown },
            },
            toDOM(mark: Mark): DOMOutputSpec {
                const title = mark.attrs.title as string | null;
                return ['span', title ? { class: 'req-ref', title } : { class: 'req-ref' }, ['code', 0]];
            },
        },
        // `[text]{…}` (markdown-it-bracketed-spans with markdown-it-attrs): a
        // `<span>` with exactly the attributes the engine renders from the
        // literal, which is kept verbatim and written back as it was. Its rank
        // here is no nesting fact: the parser reads `==[a]{.x} b==` and
        // `[==a== b]{.x}` alike. It breaks ties when marks open together and
        // is the order the page draws in; which mark encloses which in the
        // file is decided per run by the serializer (`openingOrder`). Not
        // inclusive, so typing after a span is prose.
        attr_span: {
            inclusive: false,
            attrs: {
                /** The `{…}` as written (`{.a}`, `{class="a b"}`, `{#x .a style="color:red"}`). */
                literal: {},
            },
            parseDOM: [{ tag: 'span[data-mep-attrs]', getAttrs: (dom: HTMLElement) => ({ literal: dom.getAttribute('data-mep-attrs') }) }],
            toDOM(mark: Mark): DOMOutputSpec {
                const literal = mark.attrs.literal as string;
                return ['span', { ...domAttrsOf(literal), 'data-mep-attrs': literal, [SPAN_ATTR]: '' }, 0];
            },
        },
        // A literal after the closing delimiter (`_x_{.a}`) is the mark's
        // `literal`, drawn on its element (`literalDOM`); two runs with
        // different literals are two marks, written each with its own.
        em: {
            attrs: {
                /** `*` or `_`, as written. `markdown-it-ib` renders `*` as `<i>` and `_` as `<em>`, so the choice is visible. */
                markup: { default: '*' },
                ...markLiteral,
            },
            parseDOM: emphasisParseRules(['*', '_']),
            toDOM: emphasisDOM,
        },
        strong: {
            attrs: {
                /** `**` or `__`, as written; `markdown-it-ib` renders them as `<b>` and `<strong>`. */
                markup: { default: '**' },
                ...markLiteral,
            },
            parseDOM: emphasisParseRules(['**', '__']),
            toDOM: emphasisDOM,
        },
        // `~~x~~` and `==x==` are delimiter runs like emphasis: any mark may be
        // inside them, and they may span a line break.
        strike: {
            attrs: markLiteral,
            parseDOM: ['s', 'del', 'strike'].map(tag => ({ tag, getAttrs: (dom: HTMLElement) => ({ literal: literalOfDOM(dom) }) })),
            toDOM(mark: Mark): DOMOutputSpec { return mark.attrs.literal ? ['s', literalDOM(mark)] : ['s']; },
        },
        mark: {
            attrs: markLiteral,
            parseDOM: [{ tag: 'mark', getAttrs: (dom: HTMLElement) => ({ literal: literalOfDOM(dom) }) }],
            toDOM(mark: Mark): DOMOutputSpec { return mark.attrs.literal ? ['mark', literalDOM(mark)] : ['mark']; },
        },
        link: {
            inclusive: false,
            attrs: {
                href: {},
                title: { default: null as string | null },
                /** `linkify` for a bare URL, `autolink` for `<…>`, `null` for `[text](href)`. */
                markup: { default: null as string | null },
                /** What the file writes for the address a `linkify` or `autolink` link shows, where the two differ (`addresses.ts`). */
                source: { default: null as AddressSource | null },
                ...markLiteral,
            },
            parseDOM: [{
                tag: 'a[href]',
                // The editor's own `title` shows the href (see `toDOM`); the
                // link's title, if it has one, travels in `data-mep-title`.
                getAttrs: (dom: HTMLElement) => ({
                    href: dom.getAttribute('href'),
                    title: dom.hasAttribute(LINK_TITLE_ATTR) ? dom.getAttribute(LINK_TITLE_ATTR) || null : dom.getAttribute('title'),
                    ...pastedAddress(dom),
                    literal: literalOfDOM(dom),
                }),
            }],
            toDOM(mark: Mark): DOMOutputSpec {
                const href = mark.attrs.href as string;
                const title = mark.attrs.title as string | null;
                // Hovering says where a Ctrl+click goes (README, "Links"). A
                // literal's attributes follow the href, as the engine renders
                // them; none of them is an href or a title (`READ_BACK`).
                const { markup, source } = mark.attrs as { markup: string | null; source: AddressSource | null };
                const own = {
                    href, title: title ? `${title}\n${href}` : href, [LINK_TITLE_ATTR]: title ?? '',
                    ...(markup === null ? {} : { [LINK_MARKUP_ATTR]: markup }), ...(source === null ? {} : { [LINK_WRITTEN_ATTR]: source.written }),
                };
                return ['a', mark.attrs.literal ? { ...own, ...literalDOM(mark), ...own } : own];
            },
        },
        // Inside a link, not around one: `[[[x]]](url)` is a link holding a
        // key, while a key holding a link does not parse. No line break inside.
        kbd: {
            attrs: markLiteral,
            parseDOM: [{ tag: 'kbd', getAttrs: (dom: HTMLElement) => ({ literal: literalOfDOM(dom) }) }],
            toDOM(mark: Mark): DOMOutputSpec { return mark.attrs.literal ? ['kbd', literalDOM(mark)] : ['kbd']; },
        },
        // `markdown-it-sup-alt` and `-sub-alt` read their content as plain text,
        // so they sit innermost but for code, and exclude code and each other:
        // `^`x`^` is the text `` `x` `` raised, not code.
        sup: {
            attrs: markLiteral,
            excludes: 'sup sub code',
            parseDOM: [{ tag: 'sup', getAttrs: (dom: HTMLElement) => ({ literal: literalOfDOM(dom) }) }],
            toDOM(mark: Mark): DOMOutputSpec { return mark.attrs.literal ? ['sup', literalDOM(mark)] : ['sup']; },
        },
        sub: {
            attrs: markLiteral,
            excludes: 'sub sup code',
            parseDOM: [{ tag: 'sub', getAttrs: (dom: HTMLElement) => ({ literal: literalOfDOM(dom) }) }],
            toDOM(mark: Mark): DOMOutputSpec { return mark.attrs.literal ? ['sub', literalDOM(mark)] : ['sub']; },
        },
        // Last, so it is the innermost mark: the serializer writes code spans unescaped.
        code: {
            code: true,
            attrs: markLiteral,
            parseDOM: [{ tag: 'code', getAttrs: (dom: HTMLElement) => ({ literal: literalOfDOM(dom) }) }],
            toDOM(mark: Mark): DOMOutputSpec { return mark.attrs.literal ? ['code', literalDOM(mark)] : ['code']; },
        },
    },
});

export type EditorSchema = typeof editorSchema;
