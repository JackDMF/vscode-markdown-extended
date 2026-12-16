import { promises as fsp } from 'fs';
import * as vscode from 'vscode';
import { ReadOnly, readOnlyReason, schemeReadOnly } from '../readOnly';

/**
 * The host's half of the read-only rule (`../readOnly.ts`): the facts VS Code
 * gives an extension about whether it can write a document.
 *
 * - The file system behind the scheme: `workspace.fs.isWritableFileSystem` —
 *   `false` for a read-only provider (git's `git:`, the Timeline's local
 *   history), `undefined` where there is none (`untitled:`, another
 *   extension's content provider).
 * - The one file: `FileStat.permissions` carrying `FilePermission.Readonly`.
 * - The person's settings, as VS Code's own `FilesConfigurationService` reads
 *   them: where `files.readonlyInclude` matches, `files.readonlyExclude` alone
 *   decides — against the path relative to the document's workspace folder,
 *   or the absolute path outside one or for an absolute pattern —; elsewhere
 *   `files.readonlyFromPermissions` on a file without its owner's write bit.
 *
 * What an extension cannot learn: a file made read-only for the session
 * (**File: Set Active Editor Read-only in Session** and its toggles) — VS Code
 * keeps that override to itself, and it also wins over the settings there.
 */

/** The settings `readOnlyOf` reads: a change to one of them may make an open document read-only or writable. */
export const READ_ONLY_SETTINGS = ['files.readonlyInclude', 'files.readonlyExclude', 'files.readonlyFromPermissions'] as const;

/** What `readOnlyOf` asks of VS Code; a test answers for it. */
export interface ReadOnlyProbe {
    isWritableFileSystem(scheme: string): boolean | undefined;
    stat(uri: vscode.Uri): Thenable<vscode.FileStat>;
}

const VSCODE_PROBE: ReadOnlyProbe = {
    isWritableFileSystem: scheme => vscode.workspace.fs.isWritableFileSystem(scheme),
    stat: uri => vscode.workspace.fs.stat(uri),
};

/**
 * Whether VS Code can write `document`, and if not why (`ReadOnly`);
 * `undefined` when it can. For a version from git, whether the file it is a
 * version of exists (`workingFileOf`), for **Open file**. Never rejects: a
 * fact that cannot be read counts as not read-only.
 */
export async function readOnlyOf(document: vscode.TextDocument, probe: ReadOnlyProbe = VSCODE_PROBE): Promise<ReadOnly | undefined> {
    const uri = document.uri;
    const writable = probe.isWritableFileSystem(uri.scheme);
    // Only a writable file system is asked about the one file: a read-only one has decided already (a stat of a
    // `git:` uri runs git), and a scheme without one has nothing to ask.
    const reachable = uri.scheme !== 'untitled' && writable === true;
    const stat = reachable ? await Promise.resolve(probe.stat(uri)).then(s => s, () => undefined) : undefined;
    const fileReadonly = stat?.permissions !== undefined && (stat.permissions & vscode.FilePermission.Readonly) !== 0;
    const bySetting = writable === true && await readOnlyBySettings(document);
    const reason = readOnlyReason({ scheme: uri.scheme, writable, fileReadonly, bySetting });
    if (reason === null) {
        return undefined;
    }
    const file = reason === 'git' ? workingFileOf(uri) : undefined;
    const openFile = file !== undefined && await Promise.resolve(probe.stat(file)).then(s => (s.type & vscode.FileType.File) !== 0, () => false);
    return { reason, openFile };
}

/**
 * What the scheme alone says, at once, with no file read (`schemeReadOnly`):
 * what a session holds while `readOnlyOf` is still on its way.
 */
export function readOnlyOfScheme(uri: vscode.Uri, probe: ReadOnlyProbe = VSCODE_PROBE): ReadOnly | undefined {
    return schemeReadOnly(uri.scheme, probe.isWritableFileSystem(uri.scheme));
}

/**
 * The file a `git:` uri is a version of: the path the git extension wrote into
 * its query (`toGitUri`: `{ path, ref }`), else the uri's own path as a file.
 * `undefined` for any other scheme.
 */
export function workingFileOf(uri: vscode.Uri): vscode.Uri | undefined {
    if (uri.scheme !== 'git') {
        return undefined;
    }
    try {
        const params = JSON.parse(uri.query) as { path?: unknown };
        if (typeof params?.path === 'string' && params.path !== '') {
            return vscode.Uri.file(params.path);
        }
    } catch {
        // Not the git extension's query: the path is the file's.
    }
    return uri.with({ scheme: 'file', query: '', fragment: '' });
}

/**
 * The uri whose place in the workspace `uri`'s styles and images are looked
 * up from: the file a version from git belongs to — a `git:` uri is in no
 * workspace folder for VS Code, and a path joined to it loses the ref its
 * query holds —, else `uri` itself.
 */
export function placeOf(uri: vscode.Uri): vscode.Uri {
    return workingFileOf(uri) ?? uri;
}

/**
 * The person's settings make `document` read-only, decided as VS Code's
 * `FilesConfigurationService` does: where `files.readonlyInclude` matches,
 * `files.readonlyExclude` alone decides — a file included and excluded is
 * writable, locked or not; elsewhere `files.readonlyFromPermissions` on a file
 * without its owner's write bit.
 */
async function readOnlyBySettings(document: vscode.TextDocument): Promise<boolean> {
    const files = vscode.workspace.getConfiguration('files', document.uri);
    if (matchesAny(document, files.get<Record<string, unknown>>('readonlyInclude'))) {
        return !matchesAny(document, files.get<Record<string, unknown>>('readonlyExclude'));
    }
    return lockedByPermissions(document.uri);
}

/**
 * Whether a pattern of `expression` set to `true` matches `document`, by
 * VS Code's own glob (`languages.match`): inside a workspace folder against
 * the path relative to it — and an absolute pattern against the absolute path
 * too —, outside one against the absolute path.
 */
function matchesAny(document: vscode.TextDocument, expression: Record<string, unknown> | undefined): boolean {
    if (expression === null || typeof expression !== 'object') {
        return false;
    }
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    return Object.entries(expression).some(([pattern, on]) => {
        if (on !== true || pattern === '') {
            return false;
        }
        const absolute = /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(pattern);
        const relative = folder !== undefined && vscode.languages.match({ pattern: new vscode.RelativePattern(folder, pattern) }, document) > 0;
        // An absolute pattern's drive letter in lower case, as VS Code writes a path's on Windows (`C:/x` matches `c:\x`).
        const whole = absolute ? pattern.replace(/^([A-Za-z]):/, (_m, drive: string) => `${drive.toLowerCase()}:`) : pattern;
        return relative || ((folder === undefined || absolute) && vscode.languages.match({ pattern: whole }, document) > 0);
    });
}

/** `files.readonlyFromPermissions` is on and the file lacks its owner's write bit, as VS Code's disk provider calls a file locked. */
async function lockedByPermissions(uri: vscode.Uri): Promise<boolean> {
    if (uri.scheme !== 'file' || vscode.workspace.getConfiguration('files', uri).get<boolean>('readonlyFromPermissions') !== true) {
        return false;
    }
    try {
        return ((await fsp.stat(uri.fsPath)).mode & 0o200) === 0;
    } catch {
        return false;
    }
}
