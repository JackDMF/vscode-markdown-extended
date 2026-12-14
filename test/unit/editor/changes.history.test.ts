import * as assert from 'assert';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Node } from 'prosemirror-model';
import { PairMeasure, REWRITE_KEPT, REWRITE_RUNS, diffDocs } from '../../../src/editor/changes';
import { parseDocument } from '../../../src/editor/parse';
import { hostEngine } from './helpers';

/**
 * The rewrite threshold against a whole history (roadmap 3, 1B, plan §3.2
 * and step 1.5): `MEP_CHANGE_HISTORY=<repo>` runs `diffDocs` over every
 * modified `*.md` of every commit of that repository — read only, through
 * `git show` — and writes the kept × runs grid of the paragraphs compared word
 * by word, and 30 samples next to the line, to `MEP_SHOTS_DIR` (else the
 * console): what the MR shows for the lesson repositories. Also times the largest
 * file against its first version (< 50 ms).
 *
 * Skipped without `MEP_CHANGE_HISTORY`, so it never runs in the container
 * (`npm run test:linux`): the repositories are on the desktop.
 */
const repo = process.env.MEP_CHANGE_HISTORY;
/** Which files, as git's pathspec (`MEP_CHANGE_HISTORY_FILES`, default every Markdown file). */
const files = (process.env.MEP_CHANGE_HISTORY_FILES ?? '*.md').split(',');

function git(...args: string[]): string {
    return childProcess.execFileSync('git', ['-C', repo as string, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
}

/** Every (commit, file) where the file was modified, newest first. */
function modifications(): [string, string][] {
    const out: [string, string][] = [];
    let commit = '';
    for (const line of git('log', '--format=@%H', '--name-only', '--diff-filter=M', '--', ...files).split('\n')) {
        if (line.startsWith('@')) {
            commit = line.slice(1);
        } else if (line.trim() !== '') {
            out.push([commit, line]);
        }
    }
    return out;
}

const RUN_COLUMNS = ['1', '2', '3', '4+'];

suite('Editor changes: the threshold against a repository\'s history (1B, MEP_CHANGE_HISTORY)', function () {
    this.timeout(30 * 60 * 1000);
    const md = hostEngine();
    const docOf = (text: string): Node => parseDocument(md, text, {}).doc;

    test('the kept × runs grid of every paragraph compared word by word, and samples next to the line', function () {
        if (!repo) {
            this.skip();
        }
        const grid = new Map<string, Map<string, number>>();
        const near: (PairMeasure & { at: string })[] = [];
        let pairs = 0;
        let rewritten = 0;
        // Under the line but only gained or only lost words: word by word all the same (B1).
        let oneSided = 0;
        let changed = 0;
        let unreadable = 0;
        for (const [commit, file] of modifications()) {
            let before: string;
            let after: string;
            try {
                before = git('show', `${commit}^:${file}`);
                after = git('show', `${commit}:${file}`);
            } catch {
                continue;
            }
            let base: Node;
            let current: Node;
            try {
                base = docOf(before);
                current = docOf(after);
            } catch {
                unreadable++;
                continue;
            }
            changed++;
            diffDocs(base, current, before, after, m => {
                if (m.runs === 0) {
                    return;
                }
                pairs++;
                rewritten += m.rewritten ? 1 : 0;
                oneSided += !m.rewritten && m.kept < REWRITE_KEPT && m.runs >= REWRITE_RUNS ? 1 : 0;
                const row = (Math.min(9, Math.floor(m.kept * 10)) / 10).toFixed(1);
                const column = m.runs >= 4 ? '4+' : String(m.runs);
                const cells = grid.get(row) ?? new Map<string, number>();
                cells.set(column, (cells.get(column) ?? 0) + 1);
                grid.set(row, cells);
                if (m.kept >= REWRITE_KEPT - 0.15 && m.kept < REWRITE_KEPT + 0.15 && Math.abs(m.runs - REWRITE_RUNS) <= 1) {
                    near.push({ ...m, at: `${commit.slice(0, 8)} ${file}` });
                }
            });
        }
        const rows = [...grid.keys()].sort();
        const table = [
            `| kept \\ runs | ${RUN_COLUMNS.join(' | ')} |`,
            `|---|${RUN_COLUMNS.map(() => '---').join('|')}|`,
            ...rows.map(r => `| ${r}–${(Number(r) + 0.1).toFixed(1)} | ${RUN_COLUMNS.map(c => grid.get(r)?.get(c) ?? 0).join(' | ')} |`),
        ];
        // 30 samples next to the line, half each side, spread over the history.
        const side = (rw: boolean) => near.filter(m => m.rewritten === rw);
        const spread = <T>(xs: T[], n: number) => xs.filter((_, i) => i % Math.max(1, Math.floor(xs.length / n)) === 0).slice(0, n);
        const samples = [...spread(side(true), 15), ...spread(side(false), 15)].map(m =>
            `- ${m.rewritten ? 'rewritten' : 'word by word'} · kept ${m.kept.toFixed(2)} · runs ${m.runs} · ${m.at}\n  - was: ${m.base.textContent.slice(0, 200)}\n  - now: ${m.current.textContent.slice(0, 200)}`);
        const report = [
            `# Changes: the rewrite threshold on ${path.basename(repo as string)}`,
            '',
            `${changed} modified files (${unreadable} not readable by the editor); ${pairs} paragraphs compared word by word with a change; ${rewritten} (${(100 * rewritten / Math.max(1, pairs)).toFixed(1)} %) shown as rewritten (kept < ${REWRITE_KEPT}, runs ≥ ${REWRITE_RUNS}, something removed); ${oneSided} more under the line that only gained or only lost words, compared word by word.`,
            '',
            ...table,
            '',
            '## Next to the line',
            '',
            ...samples,
            '',
        ].join('\n');
        const dir = process.env.MEP_SHOTS_DIR;
        if (dir) {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, `changes-history-${path.basename(repo as string)}.md`), report);
        } else {
            console.log(report);
        }
        assert.ok(pairs > 0, 'the history holds changed paragraphs');
    });

    test('the largest file against its first version: diffDocs under 50 ms', function () {
        if (!repo) {
            this.skip();
        }
        const tracked = git('ls-files', '--', ...files).split('\n').filter(f => f !== '');
        const [largest] = tracked.map(f => ({ f, size: fs.statSync(path.join(repo as string, f)).size })).sort((a, b) => b.size - a.size);
        const first = git('log', '--diff-filter=A', '--format=%H', '--', largest.f).trim().split('\n').pop() as string;
        const before = git('show', `${first}:${largest.f}`);
        const after = fs.readFileSync(path.join(repo as string, largest.f), 'utf8');
        // Warm, as the page is after its first document; each time fresh documents, so no signature is cached.
        diffDocs(docOf(before), docOf(after), before, after);
        const times: number[] = [];
        for (let i = 0; i < 5; i++) {
            const base = docOf(before);
            const current = docOf(after);
            const start = performance.now();
            diffDocs(base, current, before, after);
            times.push(performance.now() - start);
        }
        const median = times.sort((a, b) => a - b)[2];
        console.log(`changes: ${largest.f} (${largest.size} bytes) against ${first.slice(0, 8)}: ${median.toFixed(1)} ms`);
        assert.ok(median < 50, `${median.toFixed(1)} ms`);
    });
});
