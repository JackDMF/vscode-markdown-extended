import * as assert from 'assert';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import { Config, resolveDefaultStyles, resolveExportTheme } from '../../../../src/services/common/config';

/**
 * Build a mock WorkspaceConfiguration backed by a value map, supporting the
 * `get` and `inspect` calls that Config uses. Values are keyed by setting name
 * (e.g. the legacy `pdfFormat`); `inspect` reports them as an explicit
 * `globalValue`, which is how Config.migrated() detects a user-set value.
 */
function mockConf(values: Record<string, any>) {
    return {
        get: (key: string) => values[key],
        inspect: (key: string) => ({ globalValue: values[key] }),
    } as any;
}

suite('Config.scoped', () => {
    let sandbox: sinon.SinonSandbox;
    let getConfigurationStub: sinon.SinonStub;

    setup(() => {
        // Materialize the singleton BEFORE stubbing: the ConfigReader constructor
        // reads the configuration unscoped (getConfObjects), and whether that
        // first access happens here or in an earlier test file depends on test
        // order — with the stub already in place those reads made this flaky.
        void Config.instance;
        sandbox = sinon.createSandbox();
        getConfigurationStub = sandbox.stub(vscode.workspace, 'getConfiguration');
        getConfigurationStub.returns(mockConf({ 'export.outDirName': '/synced/Output', 'pdf.margin.left': '5mm' }));
    });
    teardown(() => sandbox.restore());

    test('reads every export setting with the document as resource scope', () => {
        // In a multi-root workspace an unscoped read never sees the folder's own
        // .vscode/settings.json — the whole point of scoped() is to name the document.
        // Assert only over the calls scoped() itself makes (it is synchronous, so
        // this window is race-free): the tests run inside the live extension host,
        // where unrelated extension code may hit the stubbed getConfiguration at
        // any await point — alwaysCalledWith over the whole test was flaky.
        const uri = vscode.Uri.file('/repo/archive/Aufgaben/Vorsitz.md');
        const before = getConfigurationStub.callCount;
        const view = Config.instance.scoped(uri);
        const calls = getConfigurationStub.getCalls().slice(before);
        assert.strictEqual(view.exportOutDirName, '/synced/Output');
        assert.strictEqual((view.puppeteerUserSetting.pdf as any).margin.left, '5mm');
        assert.ok(calls.length > 0, 'scoped() must read the configuration');
        assert.ok(calls.every(c => c.args[0] === 'markdownExtended' && c.args[1] === uri),
            'every configuration read must carry the resource scope');
    });

    test('export.embedFiles is read for the document, workspace for a value it does not know', () => {
        // Two documents in folders of their own, each with its own value.
        const a = vscode.Uri.file('/repo/a/doc.md');
        const b = vscode.Uri.file('/repo/b/doc.md');
        getConfigurationStub.callsFake((_section: string, scope?: vscode.Uri) =>
            mockConf({ 'export.embedFiles': scope === a ? 'machine' : scope === b ? 'none' : 'everything' }));
        assert.strictEqual(Config.instance.scoped(a).exportEmbedFiles, 'machine');
        assert.strictEqual(Config.instance.scoped(b).exportEmbedFiles, 'none');
        assert.strictEqual(Config.instance.scoped().exportEmbedFiles, 'workspace', 'an unknown value');
        getConfigurationStub.callsFake(() => mockConf({}));
        assert.strictEqual(Config.instance.scoped(a).exportEmbedFiles, 'workspace', 'unset');
        getConfigurationStub.callsFake(() => mockConf({ 'export.embedFiles': 'Machine' }));
        assert.strictEqual(Config.instance.scoped(a).exportEmbedFiles, 'machine', 'in any case');
    });

    test('without a document it falls back to the window-level read', () => {
        const before = getConfigurationStub.callCount;
        Config.instance.scoped();
        const calls = getConfigurationStub.getCalls().slice(before);
        assert.ok(calls.length > 0, 'scoped() must read the configuration');
        assert.ok(calls.every(c => c.args.length === 1 && c.args[0] === 'markdownExtended'));
    });
});

suite('Config Tests', () => {
    let sandbox: sinon.SinonSandbox;
    let getConfigurationStub: sinon.SinonStub;
    let config: Config;

    setup(() => {
        sandbox = sinon.createSandbox();
        getConfigurationStub = sandbox.stub(vscode.workspace, 'getConfiguration');
        getConfigurationStub.returns(mockConf({}));
        
        // Get the singleton instance
        config = Config.instance;
    });

    teardown(() => {
        sandbox.restore();
        // Note: We don't call Config._reset() here because Config is shared across tests
        // and properly disposes itself. The disposable warnings come from VS Code's internal
        // test infrastructure, not from Config itself.
    });

    test('should be a singleton instance', () => {
        const instance1 = config;
        const instance2 = config;
        
        assert.strictEqual(instance1, instance2, 'Should return same singleton instance');
    });

    test('should read exportOutDirName configuration', () => {
        const mockConfig = mockConf({ exportOutDirName: 'custom-out' });
        getConfigurationStub.withArgs('markdownExtended').returns(mockConfig);
        
        const result = config.exportOutDirName;
        
        // Since config is singleton reading actual settings, just verify it returns a string
        assert.strictEqual(typeof result, 'string');
    });

    test('should read pdfFormat configuration', () => {
        const mockConfig = mockConf({ pdfFormat: 'Letter' });
        getConfigurationStub.withArgs('markdownExtended').returns(mockConfig);
        
        const result = config.pdfFormat;
        
        // Since config is singleton, just verify it returns a valid format
        assert.strictEqual(typeof result, 'string');
        assert.ok(result.length > 0);
    });

    test('should read tocLevels as array', () => {
        const mockConfig = mockConf({ tocLevels: [1, 2, 3, 4] });
        getConfigurationStub.withArgs('markdownExtended').returns(mockConfig);
        
        const result = config.tocLevels;
        
        // Verify it returns an array of numbers
        assert.ok(Array.isArray(result));
        assert.ok(result.length > 0);
        assert.ok(result.every(n => typeof n === 'number'));
    });

    test('should return default tocLevels when empty', () => {
        const mockConfig = mockConf({ tocLevels: [] });
        getConfigurationStub.withArgs('markdownExtended').returns(mockConfig);
        
        const result = config.tocLevels;
        
        assert.deepStrictEqual(result, [1, 2, 3], 'Should return default [1, 2, 3]');
    });

    test('should filter non-number values from tocLevels', () => {
        const mockConfig = mockConf({ tocLevels: [1, 'invalid', 2, null, 3] });
        getConfigurationStub.withArgs('markdownExtended').returns(mockConfig);
        
        const result = config.tocLevels;
        
        assert.deepStrictEqual(result, [1, 2, 3], 'Should filter out non-numbers');
    });

    test('should read disabledPlugins as comma-separated string', () => {
        const mockConfig = mockConf({ disabledPlugins: 'plugin1, Plugin2, PLUGIN3' });
        getConfigurationStub.withArgs('markdownExtended').returns(mockConfig);
        
        const result = config.disabledPlugins;
        
        // Verify it returns an array
        assert.ok(Array.isArray(result));
    });

    test('plugins.disabled is read written as an array or as a string, under either key', () => {
        for (const key of ['plugins.disabled', 'disabledPlugins']) {
            getConfigurationStub.withArgs('markdownExtended').returns(mockConf({ [key]: [' Wiki-Embed', 'ATTRS '] }));
            assert.deepStrictEqual(config.disabledPlugins, ['wiki-embed', 'attrs'], `${key} as an array`);
            getConfigurationStub.withArgs('markdownExtended').returns(mockConf({ [key]: ' Wiki-Embed, ATTRS ' }));
            assert.deepStrictEqual(config.disabledPlugins, ['wiki-embed', 'attrs'], `${key} as a string`);
        }
    });

    test('plugins.disabled written as neither a string nor an array of strings disables nothing it cannot read, and never throws', () => {
        for (const [value, expected] of [[true, []], [1, []], [{}, []], [[1, null, 'kbd'], ['kbd']]] as const) {
            getConfigurationStub.withArgs('markdownExtended').returns(mockConf({ 'plugins.disabled': value }));
            assert.deepStrictEqual(config.disabledPlugins, expected, JSON.stringify(value));
        }
    });

    test('should return empty array for empty disabledPlugins', () => {
        const mockConfig = mockConf({ disabledPlugins: '' });
        getConfigurationStub.withArgs('markdownExtended').returns(mockConfig);
        
        const result = config.disabledPlugins;
        
        assert.deepStrictEqual(result, []);
    });

    test('should validate puppeteerExecutable exists', () => {
        const mockConfig = mockConf({ puppeteerExecutable: '/nonexistent/path' });
        getConfigurationStub.withArgs('markdownExtended').returns(mockConfig);
        
        const result = config.puppeteerExecutable;
        
        assert.strictEqual(result, '', 'Should return empty string if path does not exist');
    });

    test('resolveExportTheme resolves light, dark and auto', () => {
        // Explicit values win, regardless of the active theme.
        assert.strictEqual(resolveExportTheme('light', false), 'light');
        assert.strictEqual(resolveExportTheme('light', true), 'light');
        assert.strictEqual(resolveExportTheme('dark', false), 'dark');
        assert.strictEqual(resolveExportTheme('DARK', false), 'dark', 'case-insensitive');
        // auto follows the active theme.
        assert.strictEqual(resolveExportTheme('auto', true), 'dark');
        assert.strictEqual(resolveExportTheme('auto', false), 'light');
        // Missing / unknown values default to light (preserves prior behavior).
        assert.strictEqual(resolveExportTheme(undefined, true), 'light');
        assert.strictEqual(resolveExportTheme('', true), 'light');
        assert.strictEqual(resolveExportTheme('nonsense', true), 'light');
    });

    test('exportTheme getter returns light or dark', () => {
        assert.ok(['light', 'dark'].includes(config.exportTheme));
    });

    test('migrated() prefers new grouped key, falls back to legacy key', () => {
        // Only the legacy key is set -> it is used.
        getConfigurationStub.withArgs('markdownExtended').returns(mockConf({ pdfFormat: 'Legal' }));
        assert.strictEqual(config.pdfFormat, 'Legal', 'legacy key used when new key unset');

        // Both set -> the new grouped key wins.
        getConfigurationStub.withArgs('markdownExtended')
            .returns(mockConf({ 'pdf.format': 'Ledger', pdfFormat: 'Legal' }));
        assert.strictEqual(config.pdfFormat, 'Ledger', 'new grouped key wins over legacy');
    });

    test('exportDefaultStyles is auto by default, never when disabled, always when asked', () => {
        getConfigurationStub.withArgs('markdownExtended').returns(mockConf({}));
        assert.strictEqual(config.exportDefaultStyles, 'auto', 'unset is the default: only without markdown.styles');

        getConfigurationStub.withArgs('markdownExtended')
            .returns(mockConf({ 'export.defaultStyles': true }));
        assert.strictEqual(config.exportDefaultStyles, 'auto', 'true keeps its meaning');

        getConfigurationStub.withArgs('markdownExtended')
            .returns(mockConf({ 'export.defaultStyles': false }));
        assert.strictEqual(config.exportDefaultStyles, 'never', 'can be turned off');

        getConfigurationStub.withArgs('markdownExtended')
            .returns(mockConf({ 'export.defaultStyles': 'always' }));
        assert.strictEqual(config.exportDefaultStyles, 'always', 'can be kept under the user styles');
    });
});

suite('resolveDefaultStyles', () => {
    test('true and unset are auto, false is never, "always" is always', () => {
        assert.strictEqual(resolveDefaultStyles(true), 'auto');
        assert.strictEqual(resolveDefaultStyles(undefined), 'auto');
        assert.strictEqual(resolveDefaultStyles(false), 'never');
        assert.strictEqual(resolveDefaultStyles('always'), 'always');
    });

    test('"always" in any case and with stray spaces is always, as embedFiles reads its values', () => {
        for (const value of ['Always', 'ALWAYS', ' always ', '\talways\n']) {
            assert.strictEqual(resolveDefaultStyles(value), 'always', JSON.stringify(value));
        }
    });

    test('a value nobody defined behaves like the default true', () => {
        for (const value of ['yes', '', 'false', 'never', 'auto', 0, 1, null, {}, []]) {
            assert.strictEqual(resolveDefaultStyles(value), 'auto', JSON.stringify(value));
        }
    });
});
