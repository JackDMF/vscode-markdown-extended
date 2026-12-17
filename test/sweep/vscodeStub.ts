/** The editor's modules outside VS Code, for the sweeps run by hand: `vscode` is a stub (nothing swept reads it). Imported before them. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require('module') as { _load: (request: string, ...rest: unknown[]) => unknown };

const vscodeStub = {
    Disposable: class { static from() { return new this(); } dispose() { /* nothing */ } },
    workspace: {
        workspaceFolders: undefined,
        onDidChangeConfiguration: () => ({ dispose() { /* nothing */ } }),
        getConfiguration: () => ({ get: (_k: string, d: unknown) => d, inspect: () => ({}), has: () => false }),
        getWorkspaceFolder: () => undefined,
    },
    Uri: { file: (f: string) => ({ fsPath: f }) }, window: {}, commands: {}, languages: {}, env: {},
};
const load = Module._load;
Module._load = function (request: string, ...rest: unknown[]) {
    return request === 'vscode' ? vscodeStub : load.call(this, request, ...rest);
};

export {};
