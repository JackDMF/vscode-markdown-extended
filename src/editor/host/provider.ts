import * as vscode from 'vscode';
import { Command } from '../../commands/command';
import { ActiveVisualEditorTracker, TrackedEditor, TrackedPanel } from './activeEditor';
import { EditorEngineHost } from './engineHost';
import { editorPage, localResourceRoots } from './html';
import { collectIncludeProviders } from './includes';
import { CommandHideChanges, CommandShowChanges, CommandStepChange } from './review';
import { VisualEditorSession, sortFootnotesIn } from './session';

import { VISUAL_EDITOR_VIEW_TYPE } from './viewType';

export { VISUAL_EDITOR_VIEW_TYPE };

/**
 * The rich editor as a `CustomTextEditorProvider` over the file's own
 * `TextDocument`.
 *
 * Not a `CustomEditorProvider` with a document model of its own, because Req
 * Explorer's commands (and the text editor, and every other extension) write to
 * the `TextDocument` through `WorkspaceEdit`s; a private model would have to be
 * told about each of them, and the first one it was not told about would be
 * saved over. Over the shared document, VS Code keeps dirty state, save and the
 * document's undo stack, and the editor is one more view of the file.
 */
export class VisualEditorProvider implements vscode.CustomTextEditorProvider {
    constructor(
        private readonly extensionUri: vscode.Uri,
        private readonly engines: EditorEngineHost,
        private readonly log: (line: string) => void,
        private readonly selfId?: string,
        /** Told about every panel, so other extensions can ask which editor is active (`activeEditor.ts`). */
        private readonly tracker?: ActiveVisualEditorTracker,
    ) { }

    resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
        const webview = panel.webview;
        webview.options = {
            enableScripts: true,
            localResourceRoots: localResourceRoots(this.extensionUri, document.uri),
        };
        webview.html = editorPage(webview, this.extensionUri, document.uri);
        // A folder added to or removed from the workspace changes what the page
        // may load (its images). VS Code rebuilds the page for new options, so
        // they are set only when the roots differ; the page asks for the
        // document again, its undo history starting afresh.
        const roots = (list: readonly vscode.Uri[]) => list.map(r => r.toString()).join('\n');
        const folders = vscode.workspace.onDidChangeWorkspaceFolders(() => {
            const next = localResourceRoots(this.extensionUri, document.uri);
            if (roots(next) !== roots(webview.options.localResourceRoots ?? [])) {
                webview.options = { ...webview.options, localResourceRoots: next };
            }
        });
        const session = new VisualEditorSession(document, webview, {
            engine: () => this.engines.get(),
            onDidChangeEngine: this.engines.onDidChange,
            log: this.log,
            includeProviders: () => collectIncludeProviders(this.selfId, this.log),
            // `insertBlock` with `focus`: the panel in its own column, the keyboard in it. The column is named:
            // without it VS Code shows the editor in the active group — for a custom text editor a second
            // Visual Editor over the file there, the text editor that was active pushed aside.
            reveal: () => panel.reveal(panel.viewColumn, false),
            viewColumn: () => panel.viewColumn,
            active: () => panel.active,
        });
        const following = followPanel(panel, session, this.tracker);
        panel.onDidDispose(() => {
            folders.dispose();
            following.dispose();
            session.dispose();
        });
    }
}

/**
 * Follow a Visual Editor's panel as it becomes active and stops being so: the
 * session first — the file may be open in the Visual Editor twice, and a
 * request by uri goes to the panel active last (`activated`) — then the
 * tracker, whose `onDidChangeActive` a reader may answer with `insertBlock` at
 * once: by then the request reaches this editor (review 1, N2). Dispose it
 * when the panel closes.
 */
export function followPanel(
    panel: TrackedPanel, session: TrackedEditor & { activated(): void }, tracker?: ActiveVisualEditorTracker,
): vscode.Disposable {
    const viewState = panel.onDidChangeViewState(() => {
        if (panel.active) {
            session.activated();
        }
    });
    if (panel.active) {
        session.activated();
    }
    const tracking = tracker?.track(panel, session);
    return {
        dispose: () => {
            viewState.dispose();
            tracking?.dispose();
        },
    };
}

/**
 * `markdownExtended.openVisualEditor`: open a Markdown file in the rich editor —
 * the file the explorer or editor context menu passed, else the active one.
 */
export class CommandOpenVisualEditor extends Command {
    constructor() {
        super('markdownExtended.openVisualEditor');
    }

    async execute(target?: unknown): Promise<void> {
        const uri = target instanceof vscode.Uri
            ? target
            : vscode.window.activeTextEditor?.document.languageId === 'markdown'
                ? vscode.window.activeTextEditor.document.uri
                : undefined;
        if (uri === undefined) {
            vscode.window.showInformationMessage('Open a Markdown file first, then run "Open in Visual Editor".');
            return;
        }
        await vscode.commands.executeCommand('vscode.openWith', uri, VISUAL_EDITOR_VIEW_TYPE);
    }
}

/**
 * `markdownExtended.sortFootnotes`: the active Visual Editor's footnote texts
 * in number order (wave 4 #5b). Offered in the palette only while one is active.
 */
export class CommandSortFootnotes extends Command {
    constructor(private readonly tracker: ActiveVisualEditorTracker | undefined) {
        super('markdownExtended.sortFootnotes');
    }

    execute(): void {
        const active = this.tracker?.active();
        if (active === undefined || !sortFootnotesIn(active.uri)) {
            vscode.window.showInformationMessage('Open a Markdown file in the Visual Editor first, then run "Sort Footnotes".');
        }
    }
}

/**
 * Register the rich editor and its commands.
 *
 * `engines` is the extension's one engine host, which `activate` owns: the
 * text editor's toggles read documents with the same engine.
 * `retainContextWhenHidden` keeps the webview alive in a background tab: the
 * ProseMirror state holds the undo history and an edit still inside its
 * debounce, and both would be lost if VS Code tore the page down on every tab
 * switch. `tracker` follows which editor has the focus, for the API `activate`
 * exports.
 */
export function registerVisualEditor(
    context: vscode.ExtensionContext, log: (line: string) => void, engines: EditorEngineHost, tracker?: ActiveVisualEditorTracker,
): vscode.Disposable {
    const provider = new VisualEditorProvider(context.extensionUri, engines, log, context.extension.id, tracker);
    return vscode.Disposable.from(
        vscode.window.registerCustomEditorProvider(VISUAL_EDITOR_VIEW_TYPE, provider, {
            webviewOptions: { retainContextWhenHidden: true },
        }),
        new CommandOpenVisualEditor(),
        new CommandSortFootnotes(tracker),
        new CommandShowChanges(),
        new CommandHideChanges(tracker),
        new CommandStepChange(tracker, 1),
        new CommandStepChange(tracker, -1),
    );
}
