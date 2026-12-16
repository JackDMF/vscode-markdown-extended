/**
 * Emphasis of text pasted or dropped from outside, inside a word (#234).
 *
 * HTML says `<em>` and `<strong>`, no delimiter: the paste reads them as `_x_`
 * and `__x__`, whose elements they are in the preview. The parser reads
 * neither against a letter or digit, so `<strong>A</strong>PI` could not be
 * saved and the whole paste was refused (#226). No delimiter was chosen there,
 * so the runs the parser does not read where they stand are given the one it
 * does, `*` or `**`; every other run of the paste keeps its own. A run may come
 * to stand inside a word only by where it is put, so what is judged is the
 * document the paste makes, not the clipboard.
 *
 * Only where the delimiter is nobody's: in HTML without a trace of this
 * editor's own copy (`OWN_COPY`). A copy from a Visual Editor, text dragged in
 * one and Markdown as text carry the delimiters somebody chose, which are
 * never swapped, nor is one of the document the paste stands against: there
 * the filter refuses as before.
 *
 * The filter lets the paste through where its document stands with those runs
 * changed (`mends`), and they are changed in the same dispatch and the same
 * step of the history.
 */
import { Mark, Node } from 'prosemirror-model';
import { EditorState, Plugin, Transaction } from 'prosemirror-state';
import { Transform } from 'prosemirror-transform';
import { asRepair } from '../fidelity';
import { editorSchema } from '../schema';
import { literalNotReadBack } from '../serialize';
import { changedRanges, keptOffWords } from './markSpace';
import { noteRefusal } from './notes';
import { OWN_COPY, PastedNode } from './wikiEmbeds';

/** A `_` or `__` run as the paste put it in: its range in the document, and its mark. */
export interface PastedRun {
    from: number;
    to: number;
    mark: Mark;
}

/** As much of the text beside a run as it is judged with: what decides is the character against it. */
const TEXT_BESIDE = 40;

/** How many runs against each other are tried one by one for the fewest to change; past it all of them are. */
const RUNS_TRIED = 24;

/** `mark` written with the delimiter of its type the parser reads inside a word. */
function insideWords(mark: Mark): Mark {
    return mark.type.create({ ...mark.attrs, markup: mark.type === editorSchema.marks.em ? '*' : '**' });
}

/** `tr` with each of `runs` given the delimiter the parser reads inside a word. */
function withRunsChanged<T extends Transform>(tr: T, runs: readonly PastedRun[], offset = 0): T {
    for (const { from, to, mark } of runs) {
        tr.addMark(from - offset, to - offset, insideWords(mark));
    }
    return tr;
}

/** The `_` and `__` runs `tr` put in, in document order: of a run joined to one of the document, the part put in. */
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
            open = (from < to ? node.marks.filter(keptOffWords) : []).map(mark => {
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

/** The runs of `group` the parser reads only with another delimiter, judged as a paragraph of their own with the text beside them. */
function unreadIn(doc: Node, group: readonly PastedRun[]): PastedRun[] {
    const start = group[0].from;
    const end = Math.max(...group.map(run => run.to));
    const $start = doc.resolve(start);
    const $end = doc.resolve(end);
    const size = (node: Node | null) => (node === null ? 0 : node.isText ? Math.min(TEXT_BESIDE, node.nodeSize) : node.nodeSize);
    const from = start - size($start.nodeBefore);
    const inline = $start.parent.content.cut(from - $start.start(), end + size($end.nodeAfter) - $start.start());
    const alone = editorSchema.nodes.doc.create(null, editorSchema.nodes.paragraph.create(null, inline));
    const reads = (changed: readonly PastedRun[]) => literalNotReadBack(withRunsChanged(new Transform(alone), changed, from - 1).doc.child(0)) === null;
    if (reads([])) {
        return [];
    }
    let changed = [...group];
    for (const run of group.length > RUNS_TRIED ? [] : group) {
        const without = changed.filter(other => other !== run);
        changed = reads(without) ? without : changed;
    }
    return changed;
}

/**
 * The runs `tr`, a paste the filter refuses, must have another delimiter for
 * to be saved as shown; `null` where that does not help.
 */
export function runsToChange(tr: Transaction): PastedRun[] | null {
    const runs = groupsOf(runsPutIn(tr)).flatMap(group => unreadIn(tr.doc, group));
    if (runs.length === 0) {
        return null;
    }
    const probe = EditorState.create({ doc: tr.before }).tr;
    tr.steps.forEach(step => probe.step(step));
    return noteRefusal(withRunsChanged(probe, runs)) === null ? runs : null;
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
    /** Whether the document `tr` makes stands once this plugin has changed the runs it must. */
    mends(tr: Transaction): boolean;
}

export function pastedEmphasis(): PastedEmphasis {
    /** The clipboard's last parse held no copy of ours; what was parsed is asked for next (`transformPasted`). */
    let parsedOutside = false;
    /** HTML from outside is being pasted or dropped: until the event's handling is over. */
    let outside = false;
    const mending = new WeakMap<Transaction, PastedRun[] | null>();
    const runsOf = (tr: Transaction): PastedRun[] | null => {
        let runs = mending.get(tr);
        if (runs === undefined) {
            runs = outside && tr.docChanged ? runsToChange(tr) : null;
            mending.set(tr, runs);
        }
        return runs;
    };
    return {
        parses(dom) {
            parsedOutside = !holdsOwnCopy(dom);
        },
        mends: tr => runsOf(tr) !== null,
        plugin: new Plugin({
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
                transactions.forEach((pasted, i) => {
                    const runs = mending.get(pasted) ?? [];
                    const later = transactions.slice(i + 1);
                    const now = (pos: number, assoc: number) => later.reduce((at, t) => t.mapping.map(at, assoc), pos);
                    withRunsChanged(tr, runs.map(run => ({ ...run, from: now(run.from, 1), to: now(run.to, -1) })));
                });
                return tr.docChanged ? asRepair(tr) : null;
            },
        }),
    };
}
