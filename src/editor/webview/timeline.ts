/**
 * One timeline (3A, Daniel 2026-12-04, Q9): Ctrl+Z in the Visual Editor does
 * what Ctrl+Z in a text editor of the same file would do — it takes back the
 * latest change, whoever made it — and Ctrl+Y (Ctrl+Shift+Z, Cmd+Shift+Z)
 * brings it back.
 *
 * VS Code's undo stack of the document is that timeline: it holds every edit
 * the page sent and every other writer's change, in order. The page's own
 * history (prosemirror-history) is the better hand for the steps on top of it
 * that the page made since anything else touched the file: it groups typing
 * as it always has and puts the caret and the selection back. So the page
 * keeps, for each of its history's steps above the last change it did not
 * make itself (the *barrier*), how many edits that step reached the host as.
 *
 * - Undo with such a step on top: the page takes it back itself and asks the
 *   host to run VS Code's undo as many times, so VS Code's stack moves with
 *   the page's (`history` with the page's text).
 * - Undo with none: the step is VS Code's — another writer's change, or one
 *   of the page's below it, whose page step the re-sync may have replaced —
 *   and the host runs VS Code's undo once (`history` without text).
 * - Redo mirrors both.
 *
 * Every change the page did not make moves the barrier up: a document from
 * the host with another text than the page sent (another writer, VS Code's
 * own undo, a write the page asked for), and a change that came and went
 * (`reportCaret`). Below it the page's steps are VS Code's to take, one edit
 * at a time, as in a text editor.
 *
 * No DOM here, and of ProseMirror only its history's depth: `main.ts` tells
 * this what happened.
 */

import { isHistoryTransaction, undoDepth } from 'prosemirror-history';
import type { EditorState, Transaction } from 'prosemirror-state';

/**
 * Who takes an undo or redo: the page, its top step having reached the host
 * as `steps` edits — `target` the text the host held on the other side of
 * that step, where known — or VS Code.
 */
export type HistoryPlan = { by: 'page'; steps: number; target?: string } | { by: 'host' };

/** One of the page's steps above the barrier: its edits, and the host's text before and after it, where known. */
interface Step {
    edits: number;
    before?: string;
    after?: string;
}

/**
 * Whether `tr`, taking `before` to `after`, started a step of the page's
 * history: a change of the page's own, in the history, after which the
 * history's depth differs — one more, or fewer where prosemirror-history cut
 * its oldest steps at the same moment (depth 120 to 100 at the 121st step).
 */
export function startsHistoryStep(before: EditorState, after: EditorState, tr: Transaction): boolean {
    return tr.docChanged && !isHistoryTransaction(tr) && tr.getMeta('addToHistory') !== false && undoDepth(after) !== undoDepth(before);
}

export class Timeline {
    /** The page's history steps above the barrier, oldest first. */
    private done: Step[] = [];
    /** The steps the page took back above the barrier, latest last. */
    private undone: Step[] = [];

    /**
     * A change of the page's started a step of its history, `depth` deep now:
     * it is on top, and nothing is left to redo (VS Code drops its redo with
     * the edit that will carry it, too). `before`: the host's text as the step
     * starts. A history that dropped its oldest steps (`depth` below what is
     * kept) drops them here as well.
     */
    stepStarted(depth: number, before?: string): void {
        this.done.push(before === undefined ? { edits: 0 } : { edits: 0, before });
        this.undone = [];
        this.kept(depth);
    }

    /** The page's history holds `depth` steps: any older ones it cut, this drops too. */
    kept(depth: number): void {
        if (this.done.length > depth) {
            this.done.splice(0, this.done.length - depth);
        }
    }

    /**
     * An edit that changed the host's text went out: VS Code holds one more
     * step, counted with the page's top step. Counting one too many is safe —
     * the host stops undoing once its document holds the page's text — and a
     * change the page made outside its history (an insertion taken into it
     * later) is counted so.
     */
    sent(): void {
        const top = this.done[this.done.length - 1];
        if (top !== undefined) {
            top.edits++;
        }
    }

    /** The page's top step reached the host as `edits` edits, whatever was counted: an insertion's own edit, taken into the history after it went. */
    topSent(edits: number): void {
        const top = this.done[this.done.length - 1];
        if (top !== undefined) {
            top.edits = edits;
            delete top.before;
        }
    }

    /** A change the page did not make: its steps so far are VS Code's to take from now on. */
    barrier(): void {
        this.done = [];
        this.undone = [];
    }

    /** Who takes an undo, the page's history holding `depth` steps. */
    undoPlan(depth: number): HistoryPlan {
        const top = this.done[this.done.length - 1];
        return top !== undefined && depth > 0 ? plan(top.edits, top.before) : { by: 'host' };
    }

    /** Who takes a redo, the page's history holding `depth` steps to redo. */
    redoPlan(depth: number): HistoryPlan {
        const top = this.undone[this.undone.length - 1];
        return top !== undefined && depth > 0 ? plan(top.edits, top.after) : { by: 'host' };
    }

    /** The page took its top step back, the host having held `after` with it. */
    undid(after?: string): void {
        const step = this.done.pop();
        if (step !== undefined) {
            if (after !== undefined) {
                step.after = after;
            }
            this.undone.push(step);
        }
    }

    /** The page brought its last step back. */
    redid(): void {
        const step = this.undone.pop();
        if (step !== undefined) {
            this.done.push(step);
        }
    }

    /** The page's step on top for `kind` no longer applies (its block was replaced): its history dropped it, and so does this. */
    dropped(kind: 'undo' | 'redo'): void {
        (kind === 'undo' ? this.done : this.undone).pop();
    }
}

function plan(steps: number, target: string | undefined): HistoryPlan {
    return target === undefined ? { by: 'page', steps } : { by: 'page', steps, target };
}
