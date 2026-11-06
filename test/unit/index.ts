import * as path from 'path';
import Mocha from 'mocha';
import { glob } from 'glob';

export function run(): Promise<void> {
    // Create the mocha test
    const mocha = new Mocha({
        ui: 'tdd',
        color: true,
        timeout: 5000,
        // `MOCHA_GREP=…` runs only the suites and tests whose titles hold that
        // text, as written: `(e2e)` is the parentheses, not a regex group.
        ...(process.env.MOCHA_GREP ? { grep: new RegExp(process.env.MOCHA_GREP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) } : {}),
    });

    const testsRoot = path.resolve(__dirname);

    return new Promise((resolve, reject) => {
        // Find all test files
        glob('**/**.test.js', { cwd: testsRoot }).then((files) => {
            // Add files to the test suite
            files.forEach(f => mocha.addFile(path.resolve(testsRoot, f)));

            try {
                // Run the mocha test
                const runner = mocha.run(failures => {
                    if (process.env.MOCHA_GREP && failures === 0 && runner.total === 0) {
                        // A title that matches nothing is a mistyped title, not a green run.
                        reject(new Error(`MOCHA_GREP="${process.env.MOCHA_GREP}" matched no test: nothing ran`));
                    } else if (process.env.MOCHA_GREP && failures === 0 && runner.stats?.passes === 0) {
                        // Matched, but every one skipped itself (no browser, a missing setting): green would say nothing was checked.
                        reject(new Error(`MOCHA_GREP="${process.env.MOCHA_GREP}" matched ${runner.total} tests, all skipped (no browser, or a setting such as MEP_SHOTS_DIR unset?)`));
                    } else if (failures > 0) {
                        reject(new Error(`${failures} tests failed.`));
                    } else {
                        resolve();
                    }
                });
            } catch (err) {
                console.error(err);
                reject(err);
            }
        }).catch(err => {
            reject(err);
        });
    });
}
