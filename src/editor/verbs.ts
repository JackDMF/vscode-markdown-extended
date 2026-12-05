/**
 * What every object bar reads (`webview/objectToolbar.ts`): the slots its verbs
 * stand in, their order, where a divider goes, which verb `Alt+Enter` focuses,
 * how a verb is worded and what its undo hint says, and how the bar is named.
 * One model, so a bar cannot order, word or divide its verbs its own way
 * (Daniel's decisions #7 and #14, 2026-10-15/16):
 *
 * - **Slots, in this order:** Open (Show in text editor fills it too) · Edit… ·
 *   the object's type verbs (Language…, Row/Column/Align, Convert…, Type) ·
 *   Attributes… · Edit source · other extensions' actions (lenses, code
 *   actions) · divider · Remove/Delete — the verb that destroys stands last.
 * - **Remove keeps, Delete destroys** (VS Code's convention): "Remove …" says
 *   what stays (", keep text"); "Delete …" is where the content goes.
 * - **First focus** is the first verb that opens something in place (a field,
 *   a choice, a menu, a source box) and is not refused — never Open, never a
 *   verb that acts at once, never another extension's — else the bar itself.
 * - **Undo hints** read "<Object> <past participle> — <undo key>"
 *   (`hint.ts` `undoHint`): the participle is the verb's, said here.
 * - **Overflow:** where the bar's title names the object, a verb may drop the
 *   noun ("Delete", "Edit…") before the title truncates; verbs never truncate.
 *   Where even the hidden title leaves no room, verbs move into the bar's "…"
 *   in `overflowOrder`.
 *
 * No ProseMirror and no DOM here: the host side (`schema.ts`) and the objects'
 * refusals (`webview/objects.ts`) quote the verbs' names from `VERB`.
 */
import type { Said } from './tips';
import { innerOf } from './attributeLiteral';

/** Where a verb stands on its bar. */
export type Slot = 'open' | 'edit' | 'type' | 'attributes' | 'source' | 'actions' | 'destroy';

/** The slots in the order a bar draws them. */
export const SLOT_ORDER: readonly Slot[] = ['open', 'edit', 'type', 'attributes', 'source', 'actions', 'destroy'];

/** What the model needs of a verb. */
export interface Slotted {
    slot: Slot;
    /** Why it cannot be chosen here (words, or parts naming a value: `tips.ts` `Said`); `null` or absent when it can. */
    refusal?: Said | null;
    /** Drawn after a divider. */
    separated?: boolean;
    /** It opens something in place — a field, a choice, a menu, a source box — rather than acting at once or elsewhere. */
    opensInPlace: boolean;
    /**
     * On a two-part bar (#8), it acts on the outer part, not the current one
     * the caret is in: an admonition's Type▾ and Edit title… on a bar whose
     * current part is the heading inside it. Never the first focus.
     */
    outer?: true;
    /**
     * One of a reversible jump pair — a footnote's "Go to footnote text" and
     * "Back to reference" (#5b): it moves the caret, and the other half brings
     * it back. The one recorded exception to "changes nothing and stays put"
     * (#14): such a verb takes the first focus when it is not refused.
     */
    jump?: true;
}

/**
 * The verbs in slot order, stable within a slot, with the dividers the rule
 * gives: before the first other extension's verb when a verb of the object's
 * own precedes it, and before the verb that destroys when any verb precedes
 * it. A divider the presentation set itself (a table's, before Attributes…)
 * stays; every other is the rule's. On a two-part bar (#8 review 1, Daniel)
 * the verbs acting on the outer part (`outer`) stand after the current part's
 * own, in slot order among themselves, before other extensions' and the one
 * that destroys: "Attributes of Heading… · Edit title… · Type▾ · Remove▾".
 */
export function arrange<V extends Pick<Slotted, 'slot' | 'separated' | 'outer'>>(verbs: readonly V[]): V[] {
    // An outer verb ranks between the object's last own slot (`source`) and other extensions' (`actions`).
    const source = SLOT_ORDER.indexOf('source');
    const rank = (v: V) => {
        const at = SLOT_ORDER.indexOf(v.slot);
        return v.outer && at <= source ? source + 0.5 + at / (2 * SLOT_ORDER.length) : at;
    };
    const sorted = verbs.map((v, k) => ({ v, k })).sort((a, b) => rank(a.v) - rank(b.v) || a.k - b.k).map(x => x.v);
    const firstAction = sorted.findIndex(v => v.slot === 'actions');
    const firstDestroy = sorted.findIndex(v => v.slot === 'destroy');
    return sorted.map((v, k) => {
        const separated = (k === firstAction && k > 0) || (k === firstDestroy && k > 0) || (v.separated === true && v.slot !== 'actions' && v.slot !== 'destroy');
        return v.separated === separated || (!separated && v.separated === undefined) ? v : { ...v, separated };
    });
}

/**
 * Where `Alt+Enter` puts the focus: a jump verb that is not refused (`jump`),
 * else the index of the first verb that opens in
 * place and is not refused — never Open, never another extension's, never one
 * that acts at once, and on a two-part bar never one acting on the outer part
 * (#8: the first in-place verb acting on the current part) — or `-1`, the bar
 * itself.
 */
export function firstFocus(verbs: readonly Slotted[]): number {
    // #5b: a reversible jump pair (Go to footnote text / Back to reference) may take first focus.
    const jump = verbs.findIndex(v => v.jump === true && !v.refusal);
    if (jump >= 0) {
        return jump;
    }
    return verbs.findIndex(v => v.opensInPlace && !v.refusal && !v.outer && v.slot !== 'open' && v.slot !== 'actions' && v.slot !== 'destroy');
}

/**
 * The order verbs leave a bar for its "…" when it is too narrow (Daniel,
 * 2026-10-19): the verbs that destroy first, in their order; then other
 * extensions' actions, from the right; then the rest from the right — never
 * the verb `Alt+Enter` focuses (`firstFocus`). Indices into `verbs` as the bar
 * draws them.
 */
export function overflowOrder(verbs: readonly Slotted[]): number[] {
    const focus = firstFocus(verbs);
    const indices = verbs.map((_, k) => k).filter(k => k !== focus);
    const fromRight = [...indices].reverse();
    return [
        ...indices.filter(k => verbs[k].slot === 'destroy'),
        ...fromRight.filter(k => verbs[k].slot === 'actions'),
        ...fromRight.filter(k => verbs[k].slot !== 'destroy' && verbs[k].slot !== 'actions'),
    ];
}

/** A verb built from its verb word and its noun. */
export interface Wording {
    verb: 'Open' | 'Edit' | 'Change' | 'Delete' | 'Remove' | 'Convert to text';
    /** The object it acts on: `link`, `image`, `note`, `attributes` …; `''` for Open alone and Convert to text. */
    noun: string;
    /** Remove only: what stays — `, keep text`, `, keep content`, `, keep formatting`. */
    keeps?: string;
    /** It opens a field or a choice: the label ends in `…`. */
    opens?: boolean;
    /**
     * Whether the bar's title names the noun (default), so the short form may
     * drop it; `false`: the short form is the label (a span's "Remove
     * attributes, keep text" — its title says Span, not attributes).
     */
    titled?: boolean;
}

/** What a hint says a verb did: its participle, or none for a verb that leaves something to see. */
const PARTICIPLE: Readonly<Partial<Record<Wording['verb'], string>>> = {
    Delete: 'deleted',
    Remove: 'removed',
    'Convert to text': 'converted to text',
};

/**
 * A verb's label, its short form without the noun the title already names,
 * and the sentence its undo hint says (`done`, without the key; `null` for a
 * verb that leaves something to see): `Delete image` → `Delete`,
 * `Image deleted`; `Remove link, keep text` → `Remove, keep text`,
 * `Link removed`; `Edit link…` → `Edit…`, `null`.
 */
export function wording(w: Wording & { verb: 'Delete' | 'Remove' | 'Convert to text' }): { label: string; short: string; done: string };
export function wording(w: Wording): { label: string; short: string; done: string | null };
export function wording(w: Wording): { label: string; short: string; done: string | null } {
    const dots = w.opens ? '…' : '';
    const keeps = w.keeps ?? '';
    const word = w.verb === 'Convert to text' || w.noun === '' ? w.verb : `${w.verb} ${w.noun}`;
    const label = `${word}${keeps}${dots}`;
    const short = w.titled === false ? label : `${w.verb}${keeps}${dots}`;
    const participle = PARTICIPLE[w.verb];
    const done = participle === undefined ? null : `${w.noun.charAt(0).toUpperCase()}${w.noun.slice(1)} ${participle}`;
    return { label, short, done };
}

/** What a bar shows as its title: the object's name and, after it, its spelling (`Emoji :rocket:`). */
export function barName(label: string, code?: string): string {
    return code === undefined ? label : `${label} ${code}`;
}

/** A breadcrumb part as its names read it: what it is called and its literal, braces included (`null`: none). */
export interface NamedPart {
    name: string;
    literal: string | null;
}

/**
 * A two-part bar's accessible name (#8): the current part, then the outer one
 * — `List item .lead in List .steps` — each literal without its braces, which
 * a screen reader would read out; a part without one is its name alone.
 */
export function crumbName(current: NamedPart, outer: NamedPart | null): string {
    const one = (p: NamedPart) => (p.literal === null ? p.name : `${p.name} ${innerOf(p.literal).trim()}`);
    return outer === null ? one(current) : `${one(current)} in ${one(outer)}`;
}

/** A breadcrumb part's accessible name (#8): `Attributes of List, .steps`, or `…, none` without a literal. */
export function crumbPartName(part: NamedPart): string {
    return `Attributes of ${part.name}, ${part.literal === null ? 'none' : innerOf(part.literal).trim()}`;
}

/**
 * A bar's accessible name: the object, how many of its verbs can be chosen — a
 * refused one is still drawn, but is no action to choose — and the keys
 * (`Emoji :rocket:, 2 actions, arrow keys to choose`; `…, no actions available`).
 */
export function barDescription(name: string, enabled: number): string {
    return enabled === 0 ? `${name}, no actions available` : `${name}, ${enabled} ${enabled === 1 ? 'action' : 'actions'}, arrow keys to choose`;
}

/** The tooltip of a Delete whose file stays: an image's, an embed's, a snippet directive's. */
export const FILE_STAYS = 'Delete from this document — the file stays';

/** The way back from an embed made text, one sentence: Convert to text's tooltip and the embed chip's both say it. */
export const EMBED_WAY_BACK = 'to make it an embed again, delete the last ] and type it again.';

/** The way back from an emoji made text, `undo` the key that undoes (`undoKey`): Convert to text's tooltip says it. */
export function emojiWayBack(undo: string): string {
    return `it is saved as text; ${undo} restores the emoji.`;
}

/** Verb names other surfaces quote: the wiki embed's tooltip, the emoji's and the notes' ways out, the objects' refusals. */
export const VERB = {
    convertToText: 'Convert to text',
    editClasses: 'Edit classes…',
    type: 'Type',
    editSource: 'Edit source',
    showInTextEditor: 'Show in text editor',
    attributes: 'Attributes…',
    /** A code block's type verb: its indented tooltip and the nested block's refusal name it. */
    language: 'Language…',
    /** As the emoji's bar words it (`wording`): the notes' and the emoji's refusals name it as a way out. */
    deleteEmoji: wording({ verb: 'Delete', noun: 'emoji' }).label,
} as const;

/** A verb's label as a message names it, in quotes, so it reads as the button it is: `"Show in text editor"` (#10 build critique). */
export function quotedVerb(label: string): string {
    return `"${label}"`;
}

/**
 * What `Alt+Enter` says where there is nothing to act on: the key is taken,
 * the caret stays. Written out — no registry lists the objects, and building
 * it from the node kinds and the mark kinds would be a second list.
 */
export const NO_TARGET_HINT = 'No actions here — Alt+Enter acts on objects such as links, images, tables and code blocks';

/**
 * The verbs a bar keeps on a read-only page (#190, sketch §3.4): those that
 * change nothing — Open, Show in text editor, the footnote's jump pair — and
 * other extensions' lenses (`lens:…`, and the **Actions** choice holding the
 * ones that did not fit), which VS Code shows on a read-only text editor too.
 * Code actions are edits, and go; so does every verb of the object's own that
 * edits.
 */
const READ_ONLY_VERBS = new Set(['open-link', 'open-image', 'open-snippet', 'show-in-text-editor', 'go-to-footnote', 'back-to-reference', 'lens-overflow']);

/** Whether the verb `id` changes nothing, and so stays on a read-only page's bar. */
export function keptReadOnly(verb: { id: string }): boolean {
    return READ_ONLY_VERBS.has(verb.id) || verb.id.startsWith('lens:');
}
