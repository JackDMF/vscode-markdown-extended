import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { PM_FOCUS_MS } from '../../../src/editor/webview/plugins';

/**
 * `domSelectionFirst` reads a click before ProseMirror's focus timer writes the
 * old caret back (#238): its own timer has to be as long as ProseMirror's, set
 * just before it. An update of `prosemirror-view` that changes the length shows here.
 */
suite('ProseMirror\'s focus timer', () => {
    test('is as long as the page takes it to be', () => {
        const dist = path.join(path.dirname(require.resolve('prosemirror-view')), 'index.js');
        const source = fs.readFileSync(dist, 'utf8');
        const handler = /handlers\.focus = [\s\S]*?\n\};/.exec(source)?.[0];
        assert.ok(handler, 'prosemirror-view has its focus handler');
        const timer = /setTimeout\([\s\S]*?\},\s*(\d+)\)/.exec(handler);
        assert.ok(timer, `the focus handler sets a timer:\n${handler}`);
        assert.strictEqual(Number(timer[1]), PM_FOCUS_MS);
    });
});
