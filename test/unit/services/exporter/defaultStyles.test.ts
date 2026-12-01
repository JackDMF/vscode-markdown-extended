import * as assert from 'assert';
import { layerDefaultAndUserStyles } from '../../../../src/services/exporter/shared';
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

    test('always: the built-in stylesheet comes before the user styles, so the user rules win', () => {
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
});
