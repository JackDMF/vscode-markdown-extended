/**
 * Formatting of text pasted or dropped from outside, inside a word (#234).
 *
 * HTML says `<em>` and `<strong>`, no delimiter: the paste reads them as `_x_`
 * and `__x__`, whose elements they are in the preview. The parser reads
 * neither against a letter or digit, so `<strong>A</strong>PI` could not be
 * saved and the whole paste was refused (#226). No delimiter was chosen there,
 * so what the parser does not read where it stands is given a form it does
 * read, the least change first, each asked of the parser (`fixesIn`):
 *
 * 1. a `_` or `__` run the delimiter `*` or `**` (`un*glaub*lich`); every other
 *    run of the paste keeps its own;
 * 2. punctuation at a run's edge, against a letter outside it, taken out of
 *    the run (`<strong>Name:</strong>Text` is `__Name__:Text`): its delimiter
 *    then stands against punctuation, which it may;
 * 3. else a run goes in without its formatting — emphasis, a highlight, a
 *    strikethrough the part of a word cannot be saved with, and only where
 *    that does not do, its code or its link — and a hint says so. Text is never left out, and no delimiter is swapped
 *    for another colour.
 *
 * A run may come to stand inside a word only by where it is put, so what is
 * judged is the document the paste makes, not the clipboard. Only where the
 * formatting is nobody's: in HTML without a trace of this editor's own copy
 * (`OWN_COPY`). A copy from a Visual Editor, text dragged in one and Markdown
 * as text carry the delimiters somebody chose, which are never changed, nor
 * is one of the document the paste stands against: there the filter refuses
 * as before.
 *
 * The filter lets the paste through where its document stands with those
 * changes (`mends`), and they are made in the same dispatch and the same step
 * of the history.
 */
import { Mark, Node } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, Transaction } from 'prosemirror-state';
import { Transform } from 'prosemirror-transform';
import { ALPHANUMERIC } from '../../syntax/markers';
import { asRepair } from '../fidelity';
import { editorSchema } from '../schema';
import { literalNotReadBack } from '../serialize';
import { showChangeHint } from './hint';
import { changedRanges, keptOffWords } from './markSpace';
import { noteRefusal } from './notes';
import { OWN_COPY, PastedNode } from './wikiEmbeds';

/** A run of one mark as the paste put it in: its range in the document, and its mark. */
export interface PastedRun {
    from: number;
    to: number;
    mark: Mark;
}

/**
 * A change to a run (`fixesIn`): `star`, its `_` or `__` made `*` or `**`;
 * `out`, its mark taken off `[from, to)` — punctuation at its edge, or the whole
 * run (`stripped`).
 */
export interface PasteFix extends PastedRun {
    kind: 'star' | 'out';
    stripped?: boolean;
}

/** As much of the text beside a run as it is judged with: what decides is the character against it. */
const TEXT_BESIDE = 40;

/** How many changes of a group are tried one by one for the fewest; past it all of them are made. */
const CHANGES_TRIED = 24;

/** The marks whose delimiters stand at a run's edges, from which punctuation may be taken out. */
const DELIMITED: ReadonlySet<string> = new Set(['em', 'strong', 'strike', 'mark']);

/** `mark` written with the delimiter of its type the parser reads inside a word. */
function insideWords(mark: Mark): Mark {
    return mark.type.create({ ...mark.attrs, markup: mark.type === editorSchema.marks.em ? '*' : '**' });
}

/** `tr` with `fixes` made, positions taken `offset` back: the delimiters first, then what is taken out. */
function withFixes<T extends Transform>(tr: T, fixes: readonly PasteFix[], offset = 0): T {
    for (const { from, to, mark } of fixes.filter(fix => fix.kind === 'star')) {
        tr.addMark(from - offset, to - offset, insideWords(mark));
    }
    for (const { from, to, mark } of fixes.filter(fix => fix.kind === 'out')) {
        tr.removeMark(from - offset, to - offset, mark.type);
    }
    return tr;
}

/** The runs of each mark `tr` put in, in document order: of a run joined to one of the document, the part put in. */
function runsPutIn(tr: Transaction): PastedRun[] {
    const runs: PastedRun[] = [];
    /** Those that reach to where the walk is. */
    let open: PastedRun[] = [];
    for (const range of changedRanges(tr)) {
        tr.doc.nodesBetween(range.from, range.to, (node, pos) => {
            if (!node.isInline) {
                return;
            }
            const from = Math.max(pos, range.from);
            const to = Math.min(pos + node.nodeSize, range.to);
            const reaching = open.filter(run => run.to === from);
            open = (from < to ? node.marks : []).map(mark => {
                const run = reaching.find(r => r.mark.eq(mark));
                if (run === undefined) {
                    const begun = { from, to, mark };
                    runs.push(begun);
                    return begun;
                }
                run.to = to;
                return run;
            });
        });
    }
    return runs.sort((a, b) => a.from - b.from);
}

/** `runs` in groups that overlap or stand against each other: one's delimiters decide how the next's are read. */
function groupsOf(runs: readonly PastedRun[]): PastedRun[][] {
    const groups: PastedRun[][] = [];
    let end = -1;
    for (const run of runs) {
        if (run.from <= end) {
            groups[groups.length - 1].push(run);
        } else {
            groups.push([run]);
        }
        end = Math.max(end, run.to);
    }
    return groups;
}

/** The punctuation at the edges of `run` that stands against a letter or digit outside it, as changes that take it out. */
function edgePunctuation(doc: Node, run: PastedRun): PasteFix[] {
    if (!DELIMITED.has(run.mark.type.name)) {
        return [];
    }
    const text = doc.textBetween(run.from, run.to, undefined, '￼');
    const $from = doc.resolve(run.from);
    const charAt = (pos: number) => (pos < $from.start() || pos >= $from.end() ? '' : doc.textBetween(pos, pos + 1, undefined, '￼'));
    const lead = /^\p{P}+/u.exec(text)?.[0].length ?? 0;
    const trail = /\p{P}+$/u.exec(text)?.[0].length ?? 0;
    if (lead + trail >= text.length) {
        return [];
    }
    const fixes: PasteFix[] = [];
    if (lead > 0 && ALPHANUMERIC.test(charAt(run.from - 1))) {
        fixes.push({ ...run, to: run.from + lead, kind: 'out' });
    }
    if (trail > 0 && ALPHANUMERIC.test(charAt(run.to))) {
        fixes.push({ ...run, from: run.to - trail, kind: 'out' });
    }
    return fixes;
}

/**
 * What `group` needs to be read as shown, judged as a paragraph of its own
 * with the text beside it: the first of nothing, other delimiters, punctuation
 * taken out (with other delimiters where still needed), and runs without their
 * formatting that reads, and of it the fewest changes, the formatting kept
 * wherever it can be.
 */
function fixesIn(doc: Node, group: readonly PastedRun[]): PasteFix[] {
    const start = group[0].from;
    const end = Math.max(...group.map(run => run.to));
    const $start = doc.resolve(start);
    const $end = doc.resolve(end);
    const size = (node: Node | null) => (node === null ? 0 : node.isText ? Math.min(TEXT_BESIDE, node.nodeSize) : node.nodeSize);
    const from = start - size($start.nodeBefore);
    const inline = $start.parent.content.cut(from - $start.start(), end + size($end.nodeAfter) - $start.start());
    const alone = editorSchema.nodes.doc.create(null, editorSchema.nodes.paragraph.create(null, inline));
    const reads = (fixes: readonly PasteFix[]) => literalNotReadBack(withFixes(new Transform(alone), fixes, from - 1).doc.child(0)) === null;
    /** All of `tried` where that reads, then without each one that is not needed, in their order; `null` where all do not read. */
    const fewest = (tried: readonly PasteFix[]): PasteFix[] | null => {
        if (!reads(tried)) {
            return null;
        }
        let kept = [...tried];
        for (const fix of tried.length > CHANGES_TRIED ? [] : tried) {
            const without = kept.filter(other => other !== fix);
            kept = reads(without) ? without : kept;
        }
        return kept;
    };
    if (reads([])) {
        return [];
    }
    const stars: PasteFix[] = group.filter(run => keptOffWords(run.mark)).map(run => ({ ...run, kind: 'star' }));
    const moves = group.flatMap(run => edgePunctuation(doc, run));
    // A link's address and code's are kept before a colour: they are tried back first.
    const strips: PasteFix[] = [...group].sort((a, b) => Number(DELIMITED.has(a.mark.type.name)) - Number(DELIMITED.has(b.mark.type.name)))
        .map(run => ({ ...run, kind: 'out', stripped: true }));
    // Tried in this order for the fewest: what loses formatting is the first to be left out again.
    return fewest(stars) ?? fewest([...moves, ...stars]) ?? fewest([...strips, ...moves, ...stars]) ?? strips;
}

/**
 * The changes `tr`, a paste the filter refuses, needs to be saved as shown;
 * `null` where they do not help.
 */
export function pasteFixes(tr: Transaction): PasteFix[] | null {
    const fixes = groupsOf(runsPutIn(tr)).flatMap(group => fixesIn(tr.doc, group));
    if (fixes.length === 0) {
        return null;
    }
    const probe = EditorState.create({ doc: tr.before }).tr;
    tr.steps.forEach(step => probe.step(step));
    return noteRefusal(withFixes(probe, fixes)) === null ? fixes : null;
}

/** The hint for runs pasted without their formatting: the text of each, as it now stands, but punctuation and spaces alone, which name no word. */
export function strippedNotice(texts: readonly string[]): string {
    const said = 'Pasted without the formatting Markdown can\'t save inside a word';
    const words = [...new Set(texts.map(text => text.trim()))].filter(text => /[^\p{P}\p{S}\s]/u.test(text));
    return words.length === 0 ? `${said}.` : `${said}: ${words.map(text => `“${text}”`).join(', ')}`;
}

/** Whether pasted HTML, as the browser parsed it, holds anything copied in a Visual Editor: its delimiters are somebody's. */
function holdsOwnCopy(dom: PastedNode): boolean {
    return dom.getAttribute?.(OWN_COPY) != null || (dom as unknown as Partial<ParentNode>).querySelector?.(`[${OWN_COPY}]`) != null;
}

/** What the page's other plugins ask of this one. */
export interface PastedEmphasis {
    plugin: Plugin;
    /** Told what each parse of the clipboard is given (`wikiEmbedPastePlugin`). */
    parses(dom: PastedNode): void;
    /** Whether the document `tr` makes stands once this plugin has made the changes it must. */
    mends(tr: Transaction): boolean;
}

const strippedKey = new PluginKey<{ notice: string } | null>('mepPastedStripped');

/** After the hint's plugin: its view shows the hint for the very dispatch that made it. */
export function pastedEmphasis(): PastedEmphasis {
    /** The clipboard's last parse held no copy of ours; what was parsed is asked for next (`transformPasted`). */
    let parsedOutside = false;
    /** HTML from outside is being pasted or dropped: until the event's handling is over. */
    let outside = false;
    const mending = new WeakMap<Transaction, PasteFix[] | null>();
    const fixesOf = (tr: Transaction): PasteFix[] | null => {
        let fixes = mending.get(tr);
        if (fixes === undefined) {
            fixes = outside && tr.docChanged ? pasteFixes(tr) : null;
            mending.set(tr, fixes);
        }
        return fixes;
    };
    return {
        parses(dom) {
            parsedOutside = !holdsOwnCopy(dom);
        },
        mends: tr => fixesOf(tr) !== null,
        plugin: new Plugin({
            key: strippedKey,
            state: {
                init: () => null,
                apply: (tr, notice) => {
                    const meta = tr.getMeta(strippedKey) as string | undefined;
                    return meta !== undefined ? { notice: meta } : tr.getMeta('appendedTransaction') !== undefined ? notice : null;
                },
            },
            props: {
                // After every parse, and for a slice dragged in this page, which none is made for.
                transformPasted(slice, _view, asText) {
                    outside = parsedOutside && !asText;
                    parsedOutside = false;
                    queueMicrotask(() => {
                        outside = false;
                    });
                    return slice;
                },
            },
            appendTransaction(transactions, _oldState, state) {
                const tr = state.tr;
                const stripped: string[] = [];
                transactions.forEach((pasted, i) => {
                    const later = transactions.slice(i + 1);
                    const now = (pos: number, assoc: number) => later.reduce((at, t) => t.mapping.map(at, assoc), pos);
                    const fixes = (mending.get(pasted) ?? []).map(fix => ({ ...fix, from: now(fix.from, 1), to: now(fix.to, -1) }));
                    withFixes(tr, fixes);
                    stripped.push(...fixes.filter(fix => fix.stripped === true).map(fix => state.doc.textBetween(fix.from, fix.to, undefined, '￼')));
                });
                if (!tr.docChanged) {
                    return null;
                }
                return stripped.length > 0 ? asRepair(tr).setMeta(strippedKey, strippedNotice(stripped)) : asRepair(tr);
            },
            view: () => ({
                update(view, prevState) {
                    const now = strippedKey.getState(view.state);
                    if (now != null && now !== strippedKey.getState(prevState)) {
                        showChangeHint(view, now.notice);
                    }
                },
            }),
        }),
    };
}
