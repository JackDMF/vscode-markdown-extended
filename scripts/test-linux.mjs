#!/usr/bin/env node
/**
 * The test suite in a Linux container, under a virtual screen (xvfb).
 *
 * Exists because a run on the desktop opens VS Code's test window and, suite
 * by suite, headless Chromium, which take the focus from whatever one is
 * working in for the twenty minutes the suite runs. In the container nothing
 * shows; the same suite runs as `npm test` does, against Linux's Chromium and
 * fonts, which is a platform of its own the suite holds to as it does macOS
 * and Windows.
 *
 * Usage:
 *   npm run test:linux                          the whole suite
 *   npm run test:linux -- "Editor caret (e2e)"  the suites and tests whose titles hold that text (MOCHA_GREP)
 *   node scripts/test-linux.mjs --src <checkout> ["title text"]
 *                                               another checkout or worktree, this one's container
 *
 * Needs Docker (Docker Desktop, or colima on macOS, which is started when it
 * is there and Docker is not answering). The image is built from
 * docker/Dockerfile on first use and tagged by that file's hash. The checkout
 * is copied read-only into the container: nothing is written into it. Kept
 * between runs in Docker volumes: `node_modules` per package-lock.json
 * (`mep-nm-<hash>`, filled by `npm ci` once) and the downloaded VS Code
 * (`mep-vscode-test`). Two runs side by side are fine: each has its own copy,
 * its own screen and its own VS Code profile; the installs into the volumes
 * wait for each other (flock).
 *
 * Nothing here ships in the .vsix.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const here = resolve(import.meta.dirname, '..');
const dockerDir = resolve(here, 'docker');

const args = process.argv.slice(2);
let src = here;
const srcAt = args.indexOf('--src');
if (srcAt >= 0) {
    if (!args[srcAt + 1]) {
        fail('--src needs a checkout');
    }
    src = resolve(args[srcAt + 1]);
    args.splice(srcAt, 2);
}
// `npm run test:linux -- "title"` may arrive with its `--`: it is no part of the title.
if (args[0] === '--') {
    args.shift();
}
const grep = args.join(' ');

if (!existsSync(resolve(src, 'package.json')) || !existsSync(resolve(src, 'package-lock.json'))) {
    fail(`no package.json and package-lock.json in ${src}`);
}

const hash = (file) => createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 12);

ensureDocker();
const image = `mep-test:${hash(resolve(dockerDir, 'Dockerfile'))}`;
if (!run('docker', ['image', 'inspect', image], { quiet: true })) {
    console.log(`▶ building ${image} from docker/Dockerfile`);
    if (!run('docker', ['build', '-t', image, dockerDir])) {
        fail('the image did not build');
    }
}

const lockHash = hash(resolve(src, 'package-lock.json'));
// In the container: the checkout copied in without what the build makes, node_modules
// installed when the lockfile changed, then the suite as `npm test` runs it, on a screen of its own.
const inner = `
set -e
rsync -a --delete --exclude node_modules --exclude .vscode-test --exclude out --exclude dist --exclude .git --exclude "*.vsix" /src/ /work/
[ -f /src/package.json ] || { echo "test-linux: /src is empty in the container: the checkout is not under a folder Docker shares (colima shares only \$HOME)" >&2; exit 2; }
# One run at a time installs into the shared volume, and one at a time downloads VS Code into the other
# (flock on the volume's mount point); a run that waited finds the work done.
# The lock is the volume's mount point itself: npm ci empties it but cannot remove it, so every run locks the same inode.
(
  flock 9
  if [ "$(cat node_modules/.lock-hash 2>/dev/null)" != "$LOCK_HASH" ]; then
    echo "▶ npm ci (lockfile changed)"
    npm ci --no-audit --no-fund
    echo "$LOCK_HASH" > node_modules/.lock-hash
  fi
) 9<node_modules
(
  flock 9
  node -e "require('@vscode/test-electron').downloadAndUnzipVSCode().then(p => console.log('VS Code:', p))"
) 9>.vscode-test/.download.lock
[ -n "$MOCHA_GREP" ] || unset MOCHA_GREP
xvfb-run -a -s "-screen 0 1920x1080x24" npm test
`;
const ok = run('docker', [
    'run', '--rm', '--init', '--shm-size=1g',
    '-v', `${src}:/src:ro`,
    '-v', `mep-nm-${lockHash}:/work/node_modules`,
    '-v', 'mep-vscode-test:/work/.vscode-test',
    '-e', `MOCHA_GREP=${grep}`,
    '-e', `LOCK_HASH=${lockHash}`,
    image, 'bash', '-c', inner,
]);
process.exit(ok ? 0 : 1);

/** Docker answering; on macOS with colima, colima started first when it is not. */
function ensureDocker() {
    if (run('docker', ['info'], { quiet: true })) {
        return;
    }
    if (run('colima', ['version'], { quiet: true })) {
        console.log('▶ starting colima');
        if (run('colima', ['start']) && run('docker', ['info'], { quiet: true })) {
            return;
        }
    }
    fail('Docker is not answering: start Docker Desktop (or colima on macOS)');
}

/** Run `command`, its output to this terminal unless `quiet`; whether it exited with 0. */
function run(command, commandArgs, { quiet = false } = {}) {
    const result = spawnSync(command, commandArgs, { stdio: quiet ? 'ignore' : 'inherit' });
    return result.status === 0;
}

function fail(message) {
    console.error(`test-linux: ${message}`);
    process.exit(2);
}
