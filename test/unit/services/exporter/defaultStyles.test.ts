import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_STYLES_LAYER, layerDefaultAndUserStyles } from '../../../../src/services/exporter/shared';
import { readContributeFile } from '../../../../src/services/contributes/tools';
import { DefaultStylesMode } from '../../../../src/services/common/config';

/**
 * The built-in export stylesheet and the user's `markdown.styles`:
 * `markdownExtended.export.defaultStyles` is `true` (auto: only without user
 * styles), `false` (never) or `"always"` (built-in first, user styles after it).
 */
suite('Export styles: the built-in stylesheet and markdown.styles', () => {
    const BUILT_IN = '<link built-in/>';
    const USER = '<link user/>';

    function layer(mode: DefaultStylesMode, user: string): string {
        return layerDefaultAndUserStyles(mode, user, () => BUILT_IN).join('\n');
    }

    const has = (page: string, what: string) => page.includes(what);

    test('auto (true, the default): the built-in stylesheet only without user styles', () => {
        const without = layer('auto', '');
        assert.ok(has(without, BUILT_IN), 'built-in applied without markdown.styles');
        assert.ok(!has(without, 'user styles'), 'no user block without user styles');

        const withUser = layer('auto', USER);
        assert.ok(!has(withUser, BUILT_IN), 'built-in skipped when markdown.styles is set');
        assert.ok(has(withUser, USER), 'user styles kept');
    });

    test('never (false): no built-in stylesheet, with or without user styles', () => {
        const without = layer('never', '');
        assert.ok(!has(without, BUILT_IN), 'built-in skipped without markdown.styles');
        assert.strictEqual(without, '', 'nothing at all without user styles');

        const withUser = layer('never', USER);
        assert.ok(!has(withUser, BUILT_IN), 'built-in skipped with markdown.styles');
        assert.ok(has(withUser, USER), 'user styles kept');
    });

    test('always: the built-in stylesheet with or without user styles', () => {
        const without = layer('always', '');
        assert.ok(has(without, BUILT_IN), 'built-in applied without markdown.styles');
        assert.ok(!has(without, 'user styles'), 'no user block without user styles');

        const withUser = layer('always', USER);
        assert.ok(has(withUser, BUILT_IN), 'built-in applied with markdown.styles');
        assert.ok(has(withUser, USER), 'user styles kept');
    });

    test('always: the built-in stylesheet comes before the user styles', () => {
        const page = layer('always', USER);
        const builtIn = page.indexOf(BUILT_IN);
        const user = page.indexOf(USER);
        assert.ok(builtIn >= 0 && user >= 0, 'both present');
        assert.ok(builtIn < user, 'built-in first, user styles after it');
        assert.ok(page.indexOf('default styles end') < page.indexOf('user styles start'),
            'the built-in block closes before the user block opens');
    });

    test('the built-in file is read only when it is applied', () => {
        const reads: string[] = [];
        const read = () => { reads.push('read'); return BUILT_IN; };
        layerDefaultAndUserStyles('never', '', read);
        layerDefaultAndUserStyles('never', USER, read);
        layerDefaultAndUserStyles('auto', USER, read);
        assert.strictEqual(reads.length, 0, 'not read when skipped');
        layerDefaultAndUserStyles('auto', '', read);
        layerDefaultAndUserStyles('always', USER, read);
        assert.strictEqual(reads.length, 2, 'read when applied');
    });

    test('a missing built-in file leaves no empty block behind', () => {
        const page = layerDefaultAndUserStyles('always', USER, () => '').join('\n');
        assert.ok(!has(page, 'default styles'), 'no default block');
        assert.ok(has(page, USER), 'user styles kept');
    });

    test('always asks for the sheet in a cascade layer; auto and never never do', () => {
        const asked: Array<string | undefined> = [];
        const read = (layerName?: string) => { asked.push(layerName); return BUILT_IN; };
        layerDefaultAndUserStyles('auto', '', read);
        layerDefaultAndUserStyles('always', '', read);
        layerDefaultAndUserStyles('always', USER, read);
        layerDefaultAndUserStyles('never', USER, read);
        assert.deepStrictEqual(asked, [undefined, DEFAULT_STYLES_LAYER, DEFAULT_STYLES_LAYER],
            'a layer only for always; auto keeps the plain sheet, never reads nothing');
    });
});

/**
 * Why the layer: the built-in sheet's selectors (`body.markdown-body`,
 * `body.vscode-light a`, `body.vscode-light table tr:nth-child(2n)`) outrank a
 * user's plain `body {}` or `a {}`, so source order alone would let the built-in
 * sheet win. An unlayered rule beats every rule of a cascade layer whatever its
 * specificity (CSS Cascade 5), so under `always` the sheet goes into a layer. A
 * string-level check is what this suite can do; the cascade itself is the
 * browser's.
 */
suite('Export styles: the built-in stylesheet as a cascade layer', () => {
    const CSS = 'body.markdown-body { color: red; }\n';
    let dir: string;
    let file: string;

    suiteSetup(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mep-default-styles-'));
        file = path.join(dir, 'sheet.css');
        fs.writeFileSync(file, CSS);
    });
    suiteTeardown(() => fs.rmSync(dir, { recursive: true, force: true }));

    const dataUri = () => `data:text/css;base64,${Buffer.from(CSS).toString('base64')}`;
    const COMMENT = '<!-- sheet.css -->\n';

    test('without a layer the sheet is the plain link, byte for byte as before', () => {
        assert.strictEqual(readContributeFile(file, true),
            COMMENT + `<link rel="stylesheet" type="text/css" href="${dataUri()}"/>`);
    });

    test('with a layer the sheet is imported into it, whole', () => {
        const out = readContributeFile(file, true, DEFAULT_STYLES_LAYER);
        assert.strictEqual(out,
            COMMENT + `<style>@import url("${dataUri()}") layer(${DEFAULT_STYLES_LAYER});</style>`);
        assert.ok(!out.includes('<link'), 'no unlayered link beside it');
    });

    test('a layer is ignored for a script', () => {
        assert.strictEqual(readContributeFile(file, false, DEFAULT_STYLES_LAYER), readContributeFile(file, false));
    });

    test('always: the sheet is in the layer and the user styles stay outside it', () => {
        const page = layerDefaultAndUserStyles('always', '<link user/>',
            layerName => readContributeFile(file, true, layerName)).join('\n');
        assert.ok(page.includes(`layer(${DEFAULT_STYLES_LAYER})`), 'built-in sheet layered');
        const userPart = page.slice(page.indexOf('user styles start'));
        assert.ok(!userPart.includes('layer('), 'user styles unlayered');
    });

    test('auto: the plain link, no layer anywhere', () => {
        const page = layerDefaultAndUserStyles('auto', '',
            layerName => readContributeFile(file, true, layerName)).join('\n');
        assert.ok(page.includes('<link rel="stylesheet"'), 'plain link');
        assert.ok(!page.includes('layer('), 'no layer');
        assert.ok(!page.includes('@import'), 'no import');
    });

    test('the built-in sheet holds nothing a layer cannot carry', () => {
        // The repository root, found from wherever the tests run (source or out/).
        let root = __dirname;
        while (!fs.existsSync(path.join(root, 'styles', 'markdown-extended-default.css'))) {
            const parent = path.dirname(root);
            assert.notStrictEqual(parent, root, 'styles/markdown-extended-default.css not found');
            root = parent;
        }
        const sheet = fs.readFileSync(path.join(root, 'styles', 'markdown-extended-default.css'), 'utf8');
        // It is imported into the layer: an @import or @charset in it would be
        // dropped or misplaced. @media and @font-face are fine in one.
        assert.ok(!/^\s*@(import|charset|layer|namespace)\b/m.test(sheet),
            'no @import, @charset, @layer or @namespace in the sheet');
    });
});
