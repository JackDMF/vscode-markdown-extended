/**
 * The full sweep of typed and pasted web addresses
 * (`test/unit/editor/addressSweep.ts`, #231): every address in every run,
 * place and surrounding, judged by the host's engine. Not part of the suite —
 * it takes a while — and run by hand after `npm run compile-tests`:
 *
 *     node out/test/sweep/addresses.js [--steps] [--list]
 *
 * `--steps` reads the file back after every keystroke; `--list` prints every
 * case that fails. Exits non-zero when a keystroke is refused, or a file does
 * not read back as the page shows it.
 */
import './vscodeStub';
import { addressCases, sweepAddresses } from '../unit/editor/addressSweep';

const started = Date.now();
const tally = sweepAddresses(addressCases(), 1, 0, process.argv.includes('--steps'));
if (process.argv.includes('--list')) {
    for (const [kind, names] of [['REFUSED', tally.refused], ['READS OTHERWISE', tally.wrong], ['NEEDLESS <>', tally.needless], ['ESCAPED', tally.respelled]] as const) {
        for (const name of names) {
            console.log(`${kind}  ${name}`);
        }
    }
}
console.log(`${tally.cases} cases: ${tally.refused.length} with a keystroke or paste refused, ${tally.wrong.length} reading otherwise, ${tally.angle} written <…> (${tally.needless.length} needlessly), ${tally.respelled.length} with an escape in the address, ${Date.now() - started} ms`);
process.exitCode = tally.refused.length + tally.wrong.length > 0 ? 1 : 0;
