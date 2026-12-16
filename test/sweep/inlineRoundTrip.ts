/**
 * The full brute-force sweep of inline formatting round trips
 * (`test/unit/editor/roundTripSweep.ts`): every two-run and three-run case,
 * judged against the real engine. Not part of the suite — it takes a while —
 * and run by hand after `npm run compile-tests`:
 *
 *     node out/test/sweep/inlineRoundTrip.js [two|three]
 *
 * It prints the tallies and every distinct written text the save lets through
 * though it reads back otherwise, or refuses though it reads back, and exits
 * non-zero when there is any.
 */
import './vscodeStub';
import * as sweeps from '../unit/editor/roundTripSweep';

let failed = false;
for (const [name, cases, typographer] of [
    ['two', sweeps.twoRunCases, false], ['three', sweeps.threeRunCases, false], ['two', sweeps.twoRunCases, true], ['three', sweeps.threeRunCases, true],
] as const) {
    if (process.argv[2] !== undefined && process.argv[2] !== name) {
        continue;
    }
    const started = Date.now();
    const tally = sweeps.sweep(cases(), 1, 0, typographer);
    const corrupt = [...new Set(tally.corrupt)];
    const over = [...new Set(tally.overRefused)];
    for (const w of corrupt) {
        console.log(`LET THROUGH, READS OTHERWISE  ${JSON.stringify(w)}`);
    }
    for (const w of over) {
        console.log(`REFUSED, READS BACK           ${JSON.stringify(w)}`);
    }
    console.log(`${name}-run, typographer ${typographer ? 'on' : 'off'}: ${tally.cases} cases, ${tally.refused} refused, ${tally.corrupt.length} let through reading otherwise (${corrupt.length} distinct), ${tally.overRefused.length} refused reading back (${over.length} distinct), ${Date.now() - started} ms`);
    failed ||= corrupt.length + over.length > 0;
}
process.exitCode = failed ? 1 : 0;
