/**
 * What was removed, drawn in the review mode (1B, plan §5.5): the earlier
 * version's own nodes, by the page's schema, so a removed paragraph reads as
 * the paragraph it was — its highlights keep their colours (`i`, `em`, `b`,
 * `strong`, `s`, `mark`, Daniel 2026-12-06) — muted around them.
 *
 * Drawn as a widget, never part of the document: the file, copy, find and
 * export never see it. Where the page's own drawing would mislead, the
 * schema's is replaced:
 *
 * - a sidenote, a margin note or a sidebar stands inline, muted, as
 *   `reference (note text)` — never in the margin, where it would collide with
 *   the live notes (Daniel, 2026-12-10, Q4);
 * - a source block, injected content and an inline atom show their rendering;
 * - an image is drawn where the page has its address already, else as
 *   `[image: alt]`;
 * - a line break among removed words is drawn as `↵` (`mep-chg-br`), where the
 *   page's `<br>` would leave a bracket with nothing in it or break its line
 *   (a removed block keeps its breaks);
 * - a link is no link (nothing to follow in what is gone), and no element
 *   keeps an `id`: an anchor would be found twice.
 */

import { DOMOutputSpec, DOMSerializer, Fragment, Mark, Node } from 'prosemirror-model';
import { editorSchema } from '../schema';

/** The page's address for an image's written `src`, where it knows one already (`ImageSources.display`). */
export type ImageAddress = (src: string) => string | undefined;

/** The removed text's own class: muted, in its drawn brackets (`editor.css`). */
export const REMOVED_WORDS_CLASS = 'mep-chg-del';
/** A removed block's class, with the chip `removed` (`editor.css`). */
export const REMOVED_BLOCK_CLASS = 'mep-chg-removed';
/** A removed line break: the sign `↵`, muted as the words around it. */
export const REMOVED_BREAK_CLASS = 'mep-chg-br';

/** A note inside removed text: inline, muted, `reference (note text)`. */
export const REMOVED_NOTE_CLASS = 'mep-chg-note';

function html(className: string, inline: boolean, markup: string): HTMLElement {
    const el = document.createElement(inline ? 'span' : 'div');
    el.className = className;
    el.innerHTML = markup;
    el.querySelectorAll('script').forEach(s => s.remove());
    return el;
}

/** The serializer of removed content: the schema's, with the overrides of the module comment. */
function serializerFor(image: ImageAddress): DOMSerializer {
    const base = DOMSerializer.fromSchema(editorSchema);
    const nodes: Record<string, (node: Node) => DOMOutputSpec> = { ...base.nodes };
    const note = (node: Node): DOMOutputSpec => {
        const span = document.createElement('span');
        span.className = REMOVED_NOTE_CLASS;
        const parts: Node[] = [];
        node.forEach(child => parts.push(child));
        const ref = parts.length === 2 && parts[0].type.name === 'note_ref' ? parts[0] : null;
        const body = ref === null ? null : parts[1];
        const fragment = (content: Fragment) => serializer.serializeFragment(content);
        if (ref !== null && body !== null) {
            span.append(fragment(ref.content), ' (', fragment(body.content), ')');
        } else {
            // A sidebar is its own body.
            span.append('(', fragment(node.content), ')');
        }
        return span;
    };
    for (const name of ['sidenote', 'marginal_note', 'left_sidebar', 'right_sidebar']) {
        nodes[name] = note;
    }
    nodes.raw_block = node => html('mep-raw-block', false, (node.attrs.html as string) || escapeText(node.attrs.src as string));
    nodes.injected_block = node => html('mep-injected-block', false, node.attrs.html as string);
    nodes.inline_atom = node => html('mep-inline-atom', true, node.attrs.html as string);
    nodes.image = node => {
        const src = node.attrs.src as string;
        const address = image(src);
        if (address !== undefined) {
            const img = document.createElement('img');
            img.src = address;
            img.alt = (node.attrs.alt as string | null) ?? '';
            return img;
        }
        return ['span', {}, `[image: ${(node.attrs.alt as string | null) || src}]`];
    };
    const marks: Record<string, (mark: Mark, inline: boolean) => DOMOutputSpec> = { ...base.marks };
    marks.link = () => ['a', 0];
    const serializer = new DOMSerializer(nodes, marks);
    return serializer;
}

function escapeText(text: string): string {
    const el = document.createElement('pre');
    el.textContent = text;
    return el.outerHTML;
}

const serializers = new WeakMap<ImageAddress, DOMSerializer>();

function serializerOf(image: ImageAddress): DOMSerializer {
    let serializer = serializers.get(image);
    if (serializer === undefined) {
        serializer = serializerFor(image);
        serializers.set(image, serializer);
    }
    return serializer;
}

function withoutIds(el: HTMLElement): HTMLElement {
    el.removeAttribute('id');
    el.querySelectorAll('[id]').forEach(e => e.removeAttribute('id'));
    return el;
}

/**
 * The inline content of `base` between `from` and `to` (words removed from a
 * paragraph), in a span of `REMOVED_WORDS_CLASS`. A range across a note's
 * edge (never made by `diffDocs`, which takes a note whole) is drawn as its
 * text alone.
 */
export function removedInline(base: Node, from: number, to: number, image: ImageAddress): HTMLElement {
    const span = document.createElement('span');
    span.className = REMOVED_WORDS_CLASS;
    const $from = base.resolve(from);
    const $to = base.resolve(to);
    if ($from.sameParent($to) && $from.parent.inlineContent) {
        span.append(serializerOf(image).serializeFragment($from.parent.content.cut($from.parentOffset, $to.parentOffset)));
    } else {
        span.textContent = base.textBetween(from, to, ' ', leaf => `[${leaf.type.name}]`);
    }
    span.querySelectorAll('br').forEach(br => {
        const sign = document.createElement('span');
        sign.className = REMOVED_BREAK_CLASS;
        sign.textContent = '\u21B5';
        br.replaceWith(sign);
    });
    return withoutIds(span);
}

/**
 * The block `node` of the earlier version, removed: drawn whole, muted, with
 * the chip `removed` at its right (`editor.css`), as the `source` chip of a
 * source block. A list item stays a list item (inside its list); any other
 * block stands in a `div` with the chip.
 */
export function removedBlock(node: Node, image: ImageAddress): HTMLElement {
    const drawn = serializerOf(image).serializeNode(node) as HTMLElement;
    const rail = document.createElement('span');
    rail.className = 'mep-raw-rail';
    const chip = document.createElement('span');
    chip.className = 'mep-raw-chip mep-chg-chip';
    rail.append(chip);
    let holder: HTMLElement;
    if (node.type.name === 'list_item') {
        holder = drawn;
        holder.prepend(rail);
    } else {
        holder = document.createElement('div');
        holder.append(rail, drawn);
    }
    holder.classList.add('mep-chg-block', REMOVED_BLOCK_CLASS);
    return withoutIds(holder);
}
