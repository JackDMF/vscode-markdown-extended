/**
 * The full sweep of typed and pasted web addresses
 * (`test/unit/editor/addressSweep.ts`, #231): every address in every run,
 * place and surrounding, in text and in notes, sidebars and cells, judged by
 * the host's engine; then every address a file holds, with a letter typed
 * elsewhere in its block. Not part of the suite — it takes a while — and run by
 * hand after `npm run compile-tests`:
 *
 *     node out/test/sweep/addresses.js [--steps] [--list]
 *
 * `--steps` reads the file back after every keystroke; `--list` prints every
 * case that fails. Exits non-zero when a keystroke is refused, a file does not
 * read back as the page shows it, or a held address is written otherwise.
 */
import './vscodeStub';
import { addressCases, holderCases, sweepAddresses, sweepHeld } from '../unit/editor/addressSweep';

const list = process.argv.includes('--list');
let failed = false;
for (const [where, cases] of [['text', addressCases], ['notes, sidebars, cells, blocks', holderCases]] as const) {
    const started = Date.now();
    const tally = sweepAddresses(cases(), 1, 0, process.argv.includes('--steps'));
    for (const [kind, names] of [['REFUSED', tally.refused], ['READS OTHERWISE', tally.wrong], ['NEEDLESS <>', tally.needless], ['ESCAPED', tally.respelled]] as const) {
        (list ? names : []).forEach(name => console.log(`${kind}  ${name}`));
    }
    console.log(`${where}: ${tally.cases} cases: ${tally.refused.length} with a keystroke or paste refused, ${tally.wrong.length} reading otherwise, ${tally.angle} written <…> (${tally.needless.length} needlessly), ${tally.respelled.length} with an escape in the address, ${Date.now() - started} ms`);
    failed ||= tally.refused.length + tally.wrong.length > 0;
}
const held = sweepHeld();
(list ? held.changed : []).forEach(name => console.log(`HELD  ${name}`));
console.log(`in the file: ${held.cases} cases: ${held.changed.length} written otherwise, or the edit refused`);
process.exitCode = failed || held.changed.length > 0 ? 1 : 0;
