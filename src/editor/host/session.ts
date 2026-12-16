import * as vscode from 'vscode';
import { Environment, MarkdownIt } from '../../@types/markdown-it';
import { exportUri } from '../../commands/exportUri';
import { Config } from '../../services/common/config';
import { ErrorHandler, ErrorSeverity } from '../../services/common/errorHandler';
import { ExportFormat, formatNamed } from '../../services/exporter/formats';
import { escapeHtml } from '../../services/exporter/shared';
import { inlineEngineDefinition } from '../inlineEngine';
import { ParsedDocument, blockLineRanges, parseDocument, parsedDocumentToJSON } from '../parse';
import { MappedPagePosition, SourcePosition, SourceSelection, validPosition, validRange } from '../positions';
import { HistoryCause, HistoryKind, HostMessage, InsertRefusal, InsertedBlocks, WebviewMessage } from '../protocol';
import type { InsertBlockOptions, InsertBlockRefusal, InsertBlockResult } from './activeEditor';
import { CodeActionController } from './codeActions';
import { engineEnvironment } from './engineHost';
import { message } from './errors';
import { IncludeController, IncludePicker, IncludeProvider, collectIncludeProviders } from './includes';
import { LanguageFeatures } from './language';
import { LensController, SessionPort } from './lenses';
import { FileLister } from './linkChoices';
import { LinksAndImages } from './linksImages';
import { fragmentHeading, fragmentLine, headingAnchors, resolveLinkTarget } from './links';
import { minimalReplacement } from '../minimalEdit';
import { InsertionVerdict, judgeInsertion, textWithout } from './insertCheck';
import { VISUAL_EDITOR_VIEW_TYPE, visualEditorColumns } from './viewType';
import { inPlaceEnv } from '../footnoteEngine';
import { ReadOnly } from '../readOnly';
import { READ_ONLY_SETTINGS, readOnlyOf, readOnlyOfScheme, workingFileOf } from './readOnly';

/** What a session needs from the extension, injected so a test can drive one without a webview. */
export interface SessionHost {
    /** The engine shared by every open editor (`EditorEngineHost.get`). */
    engine(): Promise<MarkdownIt>;
    /** Fires when the engine was rebuilt and every document must be parsed again. */
    onDidChangeEngine: vscode.Event<void>;
    log(line: string): void;
    /**
     * The extensions that offer includes (`collectIncludeProviders`, the
     * default); a test passes its own, since no provider is installed in the
     * test host.
     */
    includeProviders?(): Promise<IncludeProvider[]>;
    /** VS Code's QuickPick and information message (the default); a test answers for the person. */
    includePicker?: IncludePicker;
    /** The files a link's field completes with (`workspaceFiles`, the default); a test lists its own. */
    linkFiles?: FileLister;
    /** VS Code's open dialog (the default) for **Insert → Image…**; a test answers for the person. */
    openDialog?(options: vscode.OpenDialogOptions): Thenable<vscode.Uri[] | undefined>;
    /** How long `toSource`/`toPage` wait for the page's answer, and `insertBlock` before it is withdrawn (`MAP_TIMEOUT_MS`, the default). */
    mapTimeoutMs?: number;
    /** How long `insertBlock` waits for the page's word at all before it says `unconfirmed` (`INSERT_UNCONFIRMED_MS`, the default). */
    insertUnconfirmedMs?: number;
    /**
     * `vscode.commands.executeCommand` (the default), through which completion,
     * hover, quick fixes and code actions ask VS Code; a test answers for it.
     */
    executeCommand?<T>(command: string, ...args: unknown[]): Thenable<T>;
    /** `vscode.languages.getDiagnostics` for one document (the default); a test answers for it. */
    diagnostics?(uri: vscode.Uri): readonly vscode.Diagnostic[];
    /** `vscode.languages.onDidChangeDiagnostics` (the default). */
    onDidChangeDiagnostics?: vscode.Event<vscode.DiagnosticChangeEvent>;
    /** The extension's export of a document in a format chosen already (`exportUri`, the default); a test records what it was asked. */
    exportDocument?(uri: vscode.Uri, format: ExportFormat): Thenable<unknown>;
    /** Bring the page's panel to the front with the keyboard (`WebviewPanel.reveal`), for `insertBlock` with `focus`; nothing without it. */
    reveal?(): void;
    /** The editor group the page's panel is in (`WebviewPanel.viewColumn`); `undefined` without a panel. */
    viewColumn?(): vscode.ViewColumn | undefined;
    /**
     * Whether the page's panel is the active editor (`WebviewPanel.active`):
     * VS Code's undo and redo act on the active editor, so the page's
     * `history` runs them only then. Without it (a test), always.
     */
    active?(): boolean;
    /** VS Code's clipboard (`vscode.env.clipboard`, the default), for the page's `copyText`; a test keeps its own, not the machine's. */
    clipboard?: { writeText(text: string): Thenable<void> };
    /** Whether VS Code can write the document (`readOnlyOf`, the default); a test answers for it. */
    readOnlyOf?(document: vscode.TextDocument): Promise<ReadOnly | undefined>;
}

/** The part of a `vscode.Webview` a session talks to. */
export interface SessionWebview {
    postMessage(message: HostMessage): Thenable<boolean>;
    onDidReceiveMessage: vscode.Event<WebviewMessage>;
    /** The address the page loads a local file from; without it, no image `src` is resolved. */
    asWebviewUri?(uri: vscode.Uri): vscode.Uri;
}

/** How long a burst of changes from another writer (typing in the text editor) is left to settle before re-parsing. */
const RESYNC_DELAY_MS = 100;

/**
 * How long a run of VS Code's undo or redo for the page (`history`) waits for
 * the document to change after the command returned, before it counts the
 * step as nothing to undo: the change reaches the extension as a message of
 * its own, which may come after the command's answer.
 */
export const HISTORY_SETTLE_MS = 300;

/** The most VS Code steps one `history` message runs: a page's step is a few edits at most. */
const MAX_HISTORY_STEPS = 50;

/**
 * How long after the page asked for a write of another's — a completion, a
 * code action, a lens's command — a change counts as that write (`requested`),
 * not another writer's: the page says nothing of a change it asked for.
 */
export const REQUESTED_WRITE_MS = 5000;

/** How many of the page's own changes the session remembers, to tell an undo of one from another writer's (`ownChanges`). */
const OWN_CHANGES_KEPT = 200;

/** How many versions superseded by echoes only the session keeps taking the page's messages against (`heldBases`). */
const HELD_BASES_KEPT = 32;

/**
 * A short fingerprint of a text: its length and a 32-bit FNV-1a hash of its
 * UTF-16 code units. Two texts with one fingerprint are taken as one — for a
 * hint's words only (`ownChanges`), never for what is written.
 */
export function textPrint(text: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `${text.length.toString(36)}.${(hash >>> 0).toString(36)}`;
}

/**
 * Why the document changed since the session last posted it (`post`): VS
 * Code's undo or redo, a write the page asked for, another writer — or a mix,
 * which counts as another writer's.
 */
type ChangeCause = HistoryKind | 'requested' | 'outside';

/** How long a `map` request waits for the page's answer before it answers `undefined`; and an `insertBlock` before it is withdrawn. */
export const MAP_TIMEOUT_MS = 2000;

/**
 * How long an `insertBlock` waits for the page's word at all: past it the
 * extension is told `unconfirmed` — the block may or may not be in the
 * document. A page that does not answer a withdrawal within this is hung.
 */
export const INSERT_UNCONFIRMED_MS = 30000;

/**
 * How long a document waits for the answer whether VS Code can write it
 * (`readOnlyOf`, #190): a stat on a share gone offline may never return, and
 * the page would stay blank. Past it the last answer holds — at first what
 * the scheme alone says (`readOnlyOfScheme`, known at once: a read-only
 * provider such as git's, or a scheme with no file system, is read-only from
 * the start); only a writable scheme (`file:`, Remote) counts as writable
 * then, as a fact that cannot be read counts (`host/readOnly.ts`) — and an
 * answer that comes later is shown with a document of its own.
 */
export const READ_ONLY_WAIT_MS = 1500;

type MappedMessage = Extract<WebviewMessage, { type: 'mapped' }>;

/** A fragment to bring into view in a page: see the `revealAnchor` message. */
export interface Reveal {
    anchor: string;
    line: number | null;
}

/** Where a link's fragment lands in the file it names: a `Reveal`, and whether a heading carries the fragment. */
interface Landing extends Reveal {
    heading: boolean;
}

/** An `insertBlock` waiting for the page's `blockInserted` (`VisualEditorSession.pendingInserts`). */
interface PendingInsert {
    settle(result: InsertBlockResult): void;
    /** The page has answered; it is settled in the queue, behind the edit before the answer. */
    answered: boolean;
    stopTimers(): void;
}

/**
 * What a text diff's button asks of the Visual Editor over its right side
 * (1B, `review.ts`): show the changes against `baseText`, called `label` — or
 * say that the earlier version could not be read.
 */
export type ReviewRequest = { baseText: string; label: string } | { failed: 'unreadable' };

/**
 * The context key of the step keys and the palette's entries (`package.json`):
 * the active Visual Editor shows changes. Meant only beside
 * `activeCustomEditorId`: it keeps its value while no Visual Editor is active.
 */
export const REVIEW_CONTEXT = 'markdownExtended.visualEditor.reviewing';
/** The value VS Code was last given for it: one key for every session, set only when it changes. */
let reviewContext = false;
/** The session the key speaks of: the one whose panel was active last, of all files. */
let contextSession: VisualEditorSession | undefined;

/** From here on the key speaks of `session`; `undefined`: of none. */
function setContextSession(session: VisualEditorSession | undefined): void {
    contextSession = session;
}

/**
 * The open sessions by document uri, so a link followed from one page can land
 * in another. VS Code gives a custom text editor as many panels over one file
 * as are asked for — a split, the open file as a diff's side — each with a
 * page and a session of its own (#22): the one active last comes first
 * (`activated`), and a request by uri goes to it.
 */
const sessions = new Map<string, VisualEditorSession[]>();
/** A reveal for a document whose page is opening: taken by its session when it is made. */
const pendingReveals = new Map<string, Reveal>();
/** A review for a document whose page is opening, the same way. */
const pendingReviews = new Map<string, ReviewRequest>();

/**
 * The session a request by uri goes to (a reveal, Sort Footnotes,
 * `insertBlock`): of the Visual Editors open over it, the one active — else
 * the one active last; `undefined` when none is open over it.
 */
function sessionFor(uri: vscode.Uri): VisualEditorSession | undefined {
    return sessions.get(uri.toString())?.[0];
}

/** The session over `uri` in the editor group `column`, else the one `sessionFor` names. */
function sessionIn(uri: vscode.Uri, column: vscode.ViewColumn | undefined): VisualEditorSession | undefined {
    const inColumn = column === undefined ? undefined : sessions.get(uri.toString())?.find(s => s.viewColumn === column);
    return inColumn ?? sessionFor(uri);
}

/**
 * Bring `reveal` into view in the Visual Editor over `uri`: now, if a session
 * is open for it, else as soon as one is (the page a `vscode.open` just
 * opened may not have made its session yet). The session posts it once its
 * page has the document. `column`: the editor group the tab that shows it is
 * in — with the file open in the Visual Editor twice, the one there, though
 * VS Code may not have said yet that it is active (review 1, N3); else the
 * one active last.
 */
export function revealInVisualEditor(uri: vscode.Uri, reveal: Reveal, column?: vscode.ViewColumn): void {
    const session = sessionIn(uri, column);
    if (session) {
        session.reveal(reveal);
    } else {
        pendingReveals.set(uri.toString(), reveal);
    }
}

/** The editor group of the Visual Editor over `uri` that was active last; `undefined` when none is open over it. */
export function lastActiveColumn(uri: vscode.Uri): vscode.ViewColumn | undefined {
    return sessionFor(uri)?.viewColumn;
}

/** Show changes in the Visual Editor over `uri` in group `column`, as `revealInVisualEditor` brings a place into view there. */
export function reviewInVisualEditor(uri: vscode.Uri, request: ReviewRequest, column?: vscode.ViewColumn): void {
    const session = sessionIn(uri, column);
    if (session) {
        session.startReview(request);
    } else {
        pendingReviews.set(uri.toString(), request);
    }
}

/** The session over `uri` whose page shows changes — the one active last, as every request by uri goes to; `undefined` when that one shows none. */
export function reviewingSession(uri: vscode.Uri): VisualEditorSession | undefined {
    const session = sessionFor(uri);
    return session?.reviewing === true ? session : undefined;
}

/** The palette's "Sort Footnotes" for the Visual Editor over `uri`: its page sorts them (`sortFootnotes`). Whether one is open. */
export function sortFootnotesIn(uri: vscode.Uri): boolean {
    const session = sessionFor(uri);
    session?.sortFootnotes();
    return session !== undefined;
}

/**
 * The last `insertBlock` asked for each document, by uri: the next one is
 * posted only once it is settled, so it is written into the page's parse of
 * it — per file, not per editor, since two Visual Editors over one file
 * write the same document (review 1, N1).
 */
const insertChains = new Map<string, Promise<unknown>>();

/**
 * `visualEditor.insertBlock` for another extension: `markdown` inserted by the
 * Visual Editor over `uri` (`VisualEditorSession.insertBlock`), or `no-editor`
 * when none is open for it. With the file open in the Visual Editor twice, the
 * one active, else the one active last, inserts (`sessionFor`); requests for
 * one file are taken one after the other, whichever editor takes each.
 */
export function insertBlockIn(uri: vscode.Uri, markdown: string, options?: InsertBlockOptions): Promise<InsertBlockResult> {
    const session = sessionFor(uri);
    return session === undefined ? Promise.resolve({ inserted: false, reason: 'no-editor' }) : session.insertBlock(markdown, options);
}

/**
 * One rich editor over one `TextDocument`: the host half of the protocol in
 * `../protocol.ts`.
 *
 * The document is the only state that matters. The session remembers the text
 * it believes the webview holds (`webviewText`) — the text it last posted or
 * last applied for it — and uses it for two decisions: a change to the document
 * that leaves it equal to that text is the webview's own edit coming back and
 * is not posted again; and an edit from the webview is written only while the
 * document still equals it, because an edit computed against text the document
 * no longer holds would undo whatever changed it (Req Explorer's mutation
 * engine, the text editor beside). In that case the webview is re-synced and
 * the edit is dropped; merging is not attempted in stage 1.
 */
export class VisualEditorSession implements vscode.Disposable {
    private webviewText: string | undefined;
    private postedVersion = -1;
    /** The document could not be parsed without loss; nothing is written until it can. */
    private broken = false;
    /** The snippet files the current document's expansions name; `openSnippet` opens only these. */
    private snippetPaths = new Set<string>();
    private queue: Promise<void> = Promise.resolve();
    /** The last save the page asked for; it runs after the queue, not in it. */
    private saving: Promise<void> = Promise.resolve();
    private resyncTimer: ReturnType<typeof setTimeout> | undefined;
    /** Other extensions' code lenses, asked of VS Code after every post and every applied edit. */
    private readonly lenses: LensController;
    /** Other extensions' code actions on a block, asked of VS Code when the page's object toolbar opens for it. */
    private readonly codeActions: CodeActionController;
    /** Include insertion: the choices other extensions offer, picked in VS Code's QuickPick. */
    private readonly includes: IncludeController;
    /** Links and images: completion, the open dialog, dropped and pasted files, where an image loads from. */
    private readonly linksAndImages: LinksAndImages;
    /** Completion at the caret, the document's diagnostics, hovers: other extensions' providers, asked of VS Code. */
    private readonly language: LanguageFeatures;
    private readonly subscriptions: vscode.Disposable[];
    /** A fragment to bring into view once the page has the document (`reveal`). */
    private pendingReveal: Reveal | undefined;
    /** The page's caret in the document's text, as it last reported it (`caret`). */
    private caretPosition: vscode.Position | undefined;
    /** The page's non-empty selection, reported with the caret, which is its active end; forgotten with it. */
    private caretSelection: vscode.Selection | undefined;
    private readonly caretChanged = new vscode.EventEmitter<vscode.Position | undefined>();
    /** Fires when the caret the page reported changes, or stops being known, or the selection with it does. */
    readonly onDidChangeCaret = this.caretChanged.event;
    /** The `map` requests waiting for the page's `mapped`, by id. */
    private readonly pendingMaps = new Map<number, (answer: MappedMessage | undefined) => void>();
    private mapSeq = 0;
    /** `vscode.commands.executeCommand`, or the test's stand-in for it (`SessionHost.executeCommand`). */
    private readonly execute: <T>(command: string, ...args: unknown[]) => Thenable<T>;
    /** The format of an export the page asked for that is running, from its request until `exportDone`; another is dropped meanwhile. */
    private exporting: ExportFormat | null = null;
    /**
     * The `insertBlock` requests waiting for the page's `blockInserted`, by
     * id: how to answer the extension, whether the page's answer has come (it
     * is then settled in the queue, behind the edit it follows), and the
     * timers that withdraw the request and, much later, give up on it.
     */
    private readonly pendingInserts = new Map<number, PendingInsert>();
    private insertSeq = 0;
    /** Whether the last edit the page sent was written to the document — read for the `blockInserted` behind it. */
    private lastEditLanded = false;
    /**
     * The `insertBlock` requests whose blocks the host did not write, by id,
     * and why (`judgeInsertion`): read for the page's `blockInserted`, which
     * says only that the page put them in its edit.
     */
    private readonly refusedInserts = new Map<number, InsertBlockRefusal>();
    /**
     * The parse of an edit's text the insertion check made (`judge`), which
     * `post` takes instead of parsing the same text again with the same engine.
     */
    private parsedAhead: { md: MarkdownIt; text: string; parsed: ParsedDocument } | undefined;
    /**
     * Why VS Code cannot write the document, `undefined` while it can (#190):
     * the page is told with each document and writes nothing, and the session
     * writes nothing for it either. Read when the session starts, when the page
     * loads and when a setting that decides it changes (`readOnlyRead`).
     */
    private readOnly: ReadOnly | undefined;
    /** The last reading of `readOnly`, which a document waits for before it is posted — at most `READ_ONLY_WAIT_MS`. */
    private readOnlyRead: Promise<void> = Promise.resolve();
    /** The `readOnly` the page was last posted with, to tell whether a new reading changes what it shows. */
    private postedReadOnly = 'null';
    /** The waits of `readReadOnly` still running, each with its end: cleared and ended when the session goes, so nothing waits on. */
    private readonly readOnlyWaits = new Map<ReturnType<typeof setTimeout>, () => void>();
    private disposed = false;
    /** Why the document changed since it was last posted (`documentChanged`), told to the page with the next document; `null`: no change seen. */
    private changeCause: ChangeCause | null = null;
    /** Until when a change counts as a write the page asked for (`REQUESTED_WRITE_MS`). */
    private requestedUntil = 0;
    /** An edit of the page's was dropped since the document was last posted: the page is told with the next one. */
    private editDropped = false;
    /** VS Code's undo or redo runs for the page (`history`): the changes it makes are its own to post, not another writer's. */
    private historyRunning = false;
    /** Which of the two runs while `historyRunning`: a change of another reason meanwhile is another writer's. */
    private historyKind: HistoryKind = 'undo';
    /** Another writer changed the document while VS Code's undo or redo ran for the page (`runHistory`). */
    private historyForeign = false;
    /**
     * Versions the page may still press Ctrl+Z or the redo key against: each
     * document posted as the answer to one of its presses adds the version
     * that press was made on and the one it replaced, and keeps those added
     * before — each document whose only successors are answers to presses. A
     * key held down, or pressed twice quickly, sends the next press before
     * the answers arrive — it means "the latest change" as in a text editor,
     * and runs. Any other document clears them.
     */
    private readonly pressBases = new Set<number>();
    /**
     * The text the page holds by its own last word: the text of the last edit
     * it sent, or of its own step taken back or brought again (`history` with
     * text), else of the document last posted. Only a message the host took
     * counts: one dropped as stale was sent from a text the page leaves for
     * the document on its way. A document of this very text is
     * the page's own text parsed again (`echo`): a reparse it asked for, an
     * engine changed, its lock read again.
     */
    private pageSaid: string | undefined;
    /**
     * The versions the page's messages may be based on (`edit`, `history`,
     * `caret`, `mapped`, `quickFixesFor`): the one last posted and those it
     * superseded with an echo only (`pageSaid`), the last `HELD_BASES_KEPT`.
     * An echo changes no text the page holds, so what the page computed
     * against the version before it — typing it sent while the parse was on
     * its way — is computed against the text the document still holds, and is
     * written, not dropped as stale. Any other document starts the set anew.
     */
    private heldBases = new Set<number>();
    /**
     * The same for the documents themselves, by `seq` (`postSeq`): a document
     * that shows the page another text without a new version — an insertion
     * refused with nothing written, a refused edit — leaves the version held,
     * and only the `seq` an edit or a press of the page's own was based on
     * tells whether it was made before that document or after it.
     */
    private heldSeqs = new Set<number>();
    /** How many documents the session has posted: each one's `seq`. */
    private postSeq = 0;
    /**
     * The page's own changes — its edits, the writes it asked for — as
     * fingerprints of the text before and after (`textPrint`), the last
     * `OWN_CHANGES_KEPT`: an undo or redo that took back or brought again one
     * of them is the page's, any other is another writer's (`HistoryCause.outside`).
     */
    private readonly ownChanges: string[] = [];
    /**
     * The review this editor shows or is to show (`startReview`), until the
     * page leaves it: kept to be posted again to a page that lost it — loaded
     * anew, or back from the error state — and parsed again when the engine
     * changes, so both sides always come from one engine.
     */
    private review: ReviewRequest | undefined;
    /** `review` has not been posted to the page as it is now: it goes behind the next document. */
    private reviewDue = false;
    /**
     * The page shows the changes and is locked, by its own word
     * (`reviewStarted` … `reviewEnded`): what it sends meanwhile writes nothing.
     * Not from the moment the review is asked for: the page sends its last
     * typing as it enters, and that is written.
     */
    private reviewShown = false;
    /**
     * The step keys are the page's: from the moment `review` is posted — a key
     * pressed before `reviewStarted` came back steps behind it — until the
     * page shows no changes.
     */
    private reviewKeys = false;

    constructor(
        private readonly document: vscode.TextDocument,
        private readonly webview: SessionWebview,
        private readonly host: SessionHost,
    ) {
        const port: SessionPort = {
            document,
            pageHolds: text => !this.broken && text === this.webviewText,
            lineRanges: async text => blockLineRanges(await this.host.engine(), text, this.env()),
            post: msg => this.webview.postMessage(msg),
            log: line => this.host.log(line),
        };
        this.lenses = new LensController(port);
        const execute = <T>(command: string, ...args: unknown[]): Thenable<T> => (host.executeCommand
            ? host.executeCommand<T>(command, ...args)
            : vscode.commands.executeCommand<T>(command, ...args));
        this.execute = execute;
        this.codeActions = new CodeActionController(port, execute);
        this.language = new LanguageFeatures({
            port,
            postedVersion: () => this.postedVersion,
            enqueue: work => this.enqueue(work),
            repost: () => this.post(),
            execute,
            diagnostics: uri => (host.diagnostics ? host.diagnostics(uri) : vscode.languages.getDiagnostics(uri)),
            onDidChangeDiagnostics: host.onDidChangeDiagnostics ?? vscode.languages.onDidChangeDiagnostics,
            send: msg => this.postQuietly(msg),
        });
        const includeProviders = host.includeProviders?.bind(host) ?? (() => collectIncludeProviders(undefined, line => this.host.log(line)));
        this.includes = new IncludeController(port, includeProviders, host.includePicker);
        this.linksAndImages = new LinksAndImages({
            port,
            engine: () => this.host.engine(),
            enqueue: work => this.enqueue(work),
            asWebviewUri: webview.asWebviewUri?.bind(webview),
            linkFiles: host.linkFiles,
            openDialog: host.openDialog?.bind(host),
        });
        this.subscriptions = [
            this.lenses,
            this.codeActions,
            this.language,
            this.caretChanged,
            webview.onDidReceiveMessage(msg => this.received(msg)),
            vscode.workspace.onDidChangeTextDocument(e => {
                // Not an event that only says the dirty state changed (an undo back to the saved text sends one after
                // the change): it changes no text, and has no reason of its own.
                if (e.document.uri.toString() === this.document.uri.toString() && e.contentChanges.length > 0) {
                    this.documentChanged(e.reason);
                }
            }),
            // A save started elsewhere (the File menu, auto-save, Save All)
            // waits for the edits already received to be applied. It cannot
            // wait for one the page has not sent yet; Ctrl+S in the page does
            // not come through here at all but as an edit with `save`.
            vscode.workspace.onWillSaveTextDocument(e => {
                if (e.document.uri.toString() === this.document.uri.toString()) {
                    e.waitUntil(this.queue);
                }
            }),
            host.onDidChangeEngine(() => this.enqueue(() => {
                this.reviewDue = true;
                return this.post();
            })),
            vscode.workspace.onDidChangeConfiguration(e => {
                if (READ_ONLY_SETTINGS.some(setting => e.affectsConfiguration(setting, this.document.uri))) {
                    this.readReadOnly(true);
                }
            }),
        ];
        this.readReadOnly(false);
        const key = document.uri.toString();
        // Behind any other Visual Editor over the file: the provider says when this one is active (`activated`).
        sessions.set(key, [...sessions.get(key) ?? [], this]);
        this.pendingReveal = pendingReveals.get(key);
        pendingReveals.delete(key);
        const review = pendingReviews.get(key);
        pendingReviews.delete(key);
        if (review !== undefined) {
            this.startReview(review);
        }
    }

    /**
     * Bring a link's fragment into view in this page: posted behind whatever
     * the queue holds, once the page has a document — at once when it has,
     * else right after the first document is posted (`post`).
     */
    /** Ask the page to sort its footnotes: behind whatever the queue holds, so it sorts the document it has. */
    sortFootnotes(): void {
        this.enqueue(() => this.postQuietly({ type: 'sortFootnotes' }));
    }

    reveal(reveal: Reveal): void {
        this.pendingReveal = reveal;
        this.enqueue(async () => {
            if (this.postedVersion >= 0 && !this.broken) {
                await this.postReveal();
            }
        });
    }

    private async postReveal(): Promise<void> {
        const reveal = this.pendingReveal;
        this.pendingReveal = undefined;
        if (reveal) {
            await this.webview.postMessage({ type: 'revealAnchor', anchor: reveal.anchor, line: reveal.line });
        }
    }

    /**
     * Show the page's changes against an earlier version (1B), or say that it
     * could not be read: posted behind the page's document, at once where it
     * has one. A second request replaces the first.
     */
    startReview(request: ReviewRequest): void {
        this.enqueue(async () => {
            this.review = request;
            this.reviewDue = true;
            if (this.postedVersion >= 0 && !this.broken) {
                await this.postReview();
            }
        });
    }

    /** Leave the review as the page's **Hide changes** does; the page answers `reviewEnded`. */
    endReview(): void {
        this.enqueue(() => this.postQuietly({ type: 'reviewEnd' }));
    }

    /** Step to the next (`1`) or previous (`-1`) change. */
    stepReview(direction: 1 | -1): void {
        this.enqueue(() => this.postQuietly({ type: 'reviewStep', direction }));
    }

    /** Whether the page shows changes, or is about to. */
    get reviewing(): boolean {
        return this.reviewShown || this.review !== undefined;
    }

    /** Post the review that is due, the earlier version parsed as the document is; one that cannot be is said to the page, and over. */
    private async postReview(): Promise<void> {
        const review = this.review;
        if (review === undefined || !this.reviewDue) {
            return;
        }
        this.reviewDue = false;
        if (!('failed' in review)) {
            try {
                const md = await this.host.engine();
                const base = parsedDocumentToJSON(parseDocument(md, review.baseText, this.env(), inlineEngineDefinition(md)));
                // Waited for: once the page shows "Change 1 of …", VS Code knows the keys are the page's.
                await this.setReviewKeys(true);
                await this.webview.postMessage({ type: 'review', base, label: review.label });
                return;
            } catch (error) {
                this.host.log(`[INFO] Visual Editor: the changes of ${this.document.uri.toString()} are not shown: the earlier version could not be parsed: ${message(error)}`);
            }
        }
        this.reviewOver();
        await this.postQuietly({ type: 'reviewFailed', reason: 'unreadable' });
    }

    /** The page shows no changes any more: it writes again, and the context key says so. */
    private reviewOver(): void {
        this.review = undefined;
        this.setReviewShown(false);
    }

    /** By the page's own word, or because it was lost: shown, the keys are the page's too (it may start behind an end it crossed). */
    private setReviewShown(shown: boolean): void {
        this.reviewShown = shown;
        void this.setReviewKeys(shown);
    }

    private async setReviewKeys(on: boolean): Promise<void> {
        this.reviewKeys = on;
        if (contextSession === this) {
            await this.tellReviewContext(on);
        }
    }

    /** Never rejects: without the key the row's buttons still step. */
    private async tellReviewContext(reviewing: boolean): Promise<void> {
        if (reviewing === reviewContext) {
            return;
        }
        reviewContext = reviewing;
        try {
            await this.execute('setContext', REVIEW_CONTEXT, reviewing);
        } catch (error) {
            this.host.log(`[WARN] Visual Editor: the context key ${REVIEW_CONTEXT} could not be set: ${message(error)}`);
        }
    }

    /**
     * This editor's panel became the active editor: a request by uri for its
     * document comes here now, and after it loses the focus, until another
     * Visual Editor over the file is active. The review's keys follow it.
     */
    activated(): void {
        if (!this.disposed) {
            setContextSession(this);
            void this.tellReviewContext(this.reviewKeys);
        }
        const key = this.document.uri.toString();
        const open = sessions.get(key);
        if (!this.disposed && open !== undefined && open[0] !== this) {
            sessions.set(key, [this, ...open.filter(s => s !== this)]);
        }
    }

    /** The editor group this editor's panel is in, as VS Code last said; `undefined` without a panel. */
    get viewColumn(): vscode.ViewColumn | undefined {
        return this.host.viewColumn?.();
    }

    /** The document this editor shows. */
    get uri(): vscode.Uri {
        return this.document.uri;
    }

    /**
     * Where the page's caret is in the document's text: a 0-based line and
     * UTF-16 character. `undefined` when the page has reported none — a
     * selected atom, a gap cursor, a mapping that is only approximate — and
     * whenever the document holds a text the page has not got yet (another
     * writer's change on its way, the error state): a caret that may be wrong
     * is not handed out.
     */
    get caret(): vscode.Position | undefined {
        return this.caretPosition;
    }

    /**
     * The page's selection in the document's text when it is a non-empty text
     * selection whose ends both map exactly, `active` the caret; `undefined`
     * for an empty one, and wherever `caret` is.
     */
    get selection(): vscode.Selection | undefined {
        return this.caretSelection;
    }

    /**
     * Where page position `pos` stands in the document's text, and whether that
     * is only the nearest place — asked of the page, which owns the mapping
     * (`positions.ts`, over its own document). `undefined` for a position
     * outside the page's document, and whenever the answer could be for
     * another text: the page shows no document, a change the page has not
     * seen is on its way, the answer was for an older document, or none came.
     */
    async toSource(pos: number): Promise<{ position: vscode.Position; approximate: boolean } | undefined> {
        const mapped = (await this.askPage({ toSource: [pos] }))?.toSource[0];
        return mapped ? { position: new vscode.Position(mapped.line, mapped.character), approximate: mapped.approximate } : undefined;
    }

    /** The page position a position of the document's text stands at, or the nearest one — asked of the page; `undefined` as for `toSource`. */
    async toPage(position: vscode.Position): Promise<MappedPagePosition | undefined> {
        const mapped = (await this.askPage({ toPage: [{ line: position.line, character: position.character }] }))?.toPage[0];
        return mapped ?? undefined;
    }

    /** Post a `map` request; its answer, or `undefined` when the page shows none, drops it or does not answer in time. */
    private askPage(request: { toSource?: number[]; toPage?: SourcePosition[] }): Promise<MappedMessage | undefined> {
        if (this.broken || this.postedVersion < 0) {
            return Promise.resolve(undefined);
        }
        const id = ++this.mapSeq;
        return new Promise(resolve => {
            const timer = setTimeout(() => settle(undefined), this.host.mapTimeoutMs ?? MAP_TIMEOUT_MS);
            const settle = (answer: MappedMessage | undefined) => {
                clearTimeout(timer);
                this.pendingMaps.delete(id);
                resolve(answer);
            };
            this.pendingMaps.set(id, settle);
            Promise.resolve(this.webview.postMessage({ type: 'map', id, ...request })).then(
                delivered => {
                    if (!delivered) {
                        settle(undefined);
                    }
                },
                () => settle(undefined),
            );
        });
    }

    /**
     * The page's answer to `map`, in the queue behind the edit the page sent
     * before it, and taken only for the document the host last posted while
     * the document holds the page's text; any other resolves as `undefined`.
     */
    private takeMapped(answer: MappedMessage): void {
        const settle = this.pendingMaps.get(answer.id);
        if (settle === undefined) {
            return;
        }
        const current = !this.broken && this.holdsBase(answer.baseVersion, answer.baseSeq) && this.document.getText() === this.webviewText;
        const complete = Array.isArray(answer.toSource) && Array.isArray(answer.toPage);
        settle(current && complete ? answer : undefined);
    }

    /** Resolves when every message received so far has been handled. For tests. */
    settled(): Promise<void> {
        return Promise.all([this.queue, this.saving]).then(() => undefined);
    }

    dispose(): void {
        this.disposed = true;
        this.reviewOver();
        if (contextSession === this) {
            setContextSession(undefined);
        }
        if (this.resyncTimer !== undefined) {
            clearTimeout(this.resyncTimer);
        }
        this.readOnlyWaits.forEach((end, timer) => {
            clearTimeout(timer);
            end();
        });
        this.readOnlyWaits.clear();
        // Only those the page has not answered: an answered one is settled in the queue once its edit
        // is applied — which it still is — and says what the document holds.
        [...this.pendingInserts.values()].filter(pending => !pending.answered).forEach(pending => pending.settle({ inserted: false, reason: 'closed' }));
        const key = this.document.uri.toString();
        const left = (sessions.get(key) ?? []).filter(s => s !== this);
        if (left.length > 0) {
            sessions.set(key, left);
        } else {
            sessions.delete(key);
        }
        [...this.pendingMaps.values()].forEach(settle => settle(undefined));
        this.subscriptions.forEach(d => d.dispose());
    }

    private enqueue(work: () => Promise<void>): void {
        this.queue = this.queue.then(work).catch(error => {
            this.host.log(`[ERROR] Visual Editor: ${message(error)}`);
        });
    }

    /** The render environment (`engineEnvironment`). */
    private env(): Environment {
        return engineEnvironment(this.document.uri);
    }

    /** Every message from the page, handed to the session and to each controller that answers its own. */
    private received(msg: WebviewMessage): void {
        // Judged by what the page showed as it sent it, here and not in the queue: what came before `reviewStarted` is written.
        if ((this.readOnly !== undefined || this.reviewShown) && this.answeredLocked(msg)) {
            return;
        }
        if (msg.type === 'applyCompletion' || msg.type === 'runAction' || msg.type === 'runLens' || msg.type === 'runHoverCommand') {
            // The write it may make is the page's own: no word of a change from outside for it.
            this.requestedUntil = Date.now() + REQUESTED_WRITE_MS;
        }
        this.receive(msg);
        this.linksAndImages.receive(msg);
        this.language.receive(msg);
    }

    /**
     * Read again whether VS Code can write the document (`readOnly`). With
     * `repost`, a changed answer is shown to a page that has a document: a
     * setting made the open file read-only, or writable again.
     */
    private readReadOnly(repost: boolean): void {
        // What the scheme says holds at once — an edit or an insertion before the whole answer is refused on a
        // read-only provider — and stays the answer should that never come (`READ_ONLY_WAIT_MS`).
        if (this.readOnly === undefined) {
            this.readOnly = readOnlyOfScheme(this.document.uri);
        }
        let late = false;
        const answer = (this.host.readOnlyOf ? this.host.readOnlyOf(this.document) : readOnlyOf(this.document)).then(
            readOnly => {
                this.readOnly = readOnly;
            },
            error => {
                this.host.log(`[WARN] Visual Editor: whether ${this.document.uri.toString()} can be written could not be read: ${message(error)}`);
            },
        );
        const waited = new Promise<void>(resolve => {
            const timer = setTimeout(() => {
                this.readOnlyWaits.delete(timer);
                late = true;
                this.host.log(`[WARN] Visual Editor: no answer within ${READ_ONLY_WAIT_MS} ms whether ${this.document.uri.toString()} can be written; the last answer holds until it comes.`);
                resolve();
            }, READ_ONLY_WAIT_MS);
            this.readOnlyWaits.set(timer, resolve);
            void answer.then(() => {
                clearTimeout(timer);
                this.readOnlyWaits.delete(timer);
                resolve();
            });
        });
        this.readOnlyRead = waited;
        // A changed answer to a page that has a document: a setting changed, or an answer came late.
        const showIfChanged = () => this.enqueue(async () => {
            if (this.disposed || this.postedVersion < 0 || this.broken || JSON.stringify(this.readOnly ?? null) === this.postedReadOnly) {
                return;
            }
            await this.post();
        });
        if (repost) {
            void waited.then(showIfChanged);
        }
        void answer.then(() => {
            if (late) {
                showIfChanged();
            }
        });
    }

    /**
     * A request that would write, asked while the page is locked — the
     * document read-only (#190), or its changes shown (1B): the page offers
     * none of them then, so one that comes anyway — a page a moment behind the
     * host's word — is answered with nothing, as a request with no result is,
     * and nothing is written: no code action or quick fix, no completion, no
     * include, no file linked or saved beside the document. True when it was
     * answered here.
     *
     * While changes are shown, also no command of another extension's lens or
     * hover: nobody can tell one that writes the file from one that only goes
     * somewhere. On a read-only document without them they run, as VS Code
     * refuses what they would write. The page's own text — `edit`,
     * `history` — is refused where it would be written (`applyEdit`,
     * `runHistory`), which shows the page the document again.
     */
    private answeredLocked(msg: WebviewMessage): boolean {
        switch (msg.type) {
            case 'runLens':
            case 'runHoverCommand':
                if (!this.reviewShown) {
                    return false;
                }
                this.host.log('[INFO] Visual Editor: another extension\'s command was not run: the changes are shown.');
                return true;
            case 'actionsFor':
                void this.postQuietly({ type: 'actions', requestId: msg.requestId, blockIndex: msg.blockIndex, items: [] });
                return true;
            case 'quickFixesFor':
                void this.postQuietly({ type: 'quickFixes', requestId: msg.requestId, items: [] });
                return true;
            case 'complete':
                void this.postQuietly({ type: 'completions', requestId: msg.requestId, version: msg.baseVersion, items: [], incomplete: false });
                return true;
            case 'applyCompletion':
                void this.postQuietly({ type: 'completionApplied', requestId: msg.requestId, version: this.postedVersion, caret: null });
                return true;
            case 'pickInclude':
                void this.postQuietly({ type: 'includeChosen', requestId: msg.requestId });
                return true;
            case 'pickImage':
            case 'insertFiles':
            case 'saveImage':
                void this.postQuietly({ type: 'filesChosen', requestId: msg.requestId, files: [] });
                return true;
            case 'runAction':
                this.host.log('[INFO] Visual Editor: a code action was not run: the page is read-only.');
                return true;
            default:
                return false;
        }
    }

    /**
     * **Open file** (#190): the file the version from git belongs to, in the
     * Visual Editor — where a Visual Editor tab of it is open, that one comes
     * to the front in its group; else it opens in this editor's group, the
     * version's tab staying. A file gone since the page was told is not
     * opened: the page is shown the document again, without the button.
     */
    private async openWorkingFile(): Promise<void> {
        const file = workingFileOf(this.document.uri);
        const exists = file !== undefined && await Promise.resolve(vscode.workspace.fs.stat(file)).then(() => true, () => false);
        if (file === undefined || !exists) {
            this.readReadOnly(true);
            return;
        }
        const column = visualEditorColumns(file)[0] ?? this.host.viewColumn?.() ?? vscode.ViewColumn.Active;
        await this.execute('vscode.openWith', file, VISUAL_EDITOR_VIEW_TYPE, { viewColumn: column, preview: false });
    }

    private receive(msg: WebviewMessage): void {
        // The page showed its changes as it sent this: read here, not in the queue (`received`).
        const locked = this.reviewShown;
        switch (msg.type) {
            case 'ready':
                // A page loaded anew shows no changes: they go behind its document again.
                this.setReviewShown(false);
                this.reviewDue = true;
                // Read again for a page loaded anew: the file a version from git belongs to may be gone, or back.
                this.readReadOnly(false);
                this.enqueue(() => {
                    // A page loaded anew holds nothing yet: its first document is no echo.
                    this.pageSaid = undefined;
                    return this.post();
                });
                break;
            case 'edit':
                this.enqueue(() => this.applyEdit(msg.text, msg.baseVersion, msg.reparse === true, msg.insert, msg.baseSeq, locked));
                if (msg.save) {
                    // After the edit, but outside the queue: the save runs the
                    // will-save listener, which waits on the queue, and a save
                    // queued behind itself would wait for itself.
                    this.saving = this.queue.then(() => this.save()).catch(error => {
                        this.host.log(`[ERROR] Visual Editor: saving failed: ${message(error)}`);
                    });
                }
                break;
            case 'history':
                // Behind the edit the page flushed before it asked.
                this.enqueue(() => this.runHistory(msg.kind, msg.steps, msg.baseVersion, msg.text, msg.until, msg.baseSeq, locked));
                break;
            case 'render':
                void this.render(msg.requestId, msg.src);
                break;
            case 'openSnippet':
                void this.openSnippet(msg.path);
                break;
            case 'openSource':
                void this.openSource(msg.line);
                break;
            case 'openFile':
                void this.openWorkingFile().catch(error => {
                    this.host.log(`[WARN] Visual Editor: the file could not be opened: ${message(error)}`);
                });
                break;
            case 'openLink':
                // Behind the edit the page flushed before it posted the link.
                this.enqueue(() => this.openLink(msg.href));
                break;
            case 'refreshLenses':
                this.lenses.schedule();
                break;
            case 'runLens':
                // Behind the edit the page flushed before the click: a lens
                // whose command edits the file must not write over keystrokes
                // on their way. Started there, not waited for — a command
                // that saves would wait for the queue it is in.
                this.enqueue(async () => {
                    void this.lenses.run(msg.id);
                });
                break;
            case 'actionsFor':
                // In the queue, behind the edit the page sent before asking, so
                // the block is looked up in the text the page holds; the answer
                // itself is not waited for there, or a slow provider would hold
                // up the edits behind it.
                this.enqueue(async () => {
                    void this.codeActions.answer(msg.requestId, msg.blockIndex, msg.blocks);
                });
                break;
            case 'runAction':
                // In the queue, behind the edit the page flushed before the
                // click; `run` waits only for the action's own edit.
                this.enqueue(() => this.codeActions.run(msg.id));
                break;
            case 'caret':
                // In the queue, behind the edit the page sent before it: the
                // position is in the text that edit leaves.
                this.enqueue(async () => this.takeCaret(msg.baseVersion, msg.position, msg.selection, msg.baseSeq));
                break;
            case 'mapped':
                // Behind the edit the page flushed before answering, likewise.
                this.enqueue(async () => this.takeMapped(msg));
                break;
            case 'blockInserted': {
                const pending = this.pendingInserts.get(msg.requestId);
                if (pending === undefined || pending.answered) {
                    // Given up on (`unconfirmed`), or never asked.
                    break;
                }
                // The page's word: the timers stop here, not in the queue — the
                // edit before it may take a while to apply there.
                pending.answered = true;
                pending.stopTimers();
                // Answered in the queue, behind the edit that carries the block:
                // the extension hears of it once the edit is applied.
                this.enqueue(async () => pending.settle(this.insertedResult(msg.requestId, msg.inserted, msg.reason)));
                break;
            }
            case 'quickFixesFor':
                // In the queue, behind the edit the page flushed before asking,
                // so the range is read in the text the page holds; a page on
                // another document is answered with nothing.
                this.enqueue(async () => {
                    const r = msg.range;
                    const range = this.holdsBase(msg.baseVersion, msg.baseSeq) && !this.broken && validRange(r)
                        ? new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character)
                        : null;
                    void this.codeActions.quickFixes(msg.requestId, range);
                });
                break;
            case 'pickInclude':
                // In the queue, behind the edit the page flushed before asking,
                // so a provider that reads the document reads the page's text;
                // the pick is not waited for there, or the person choosing
                // would hold up every edit behind it.
                this.enqueue(async () => {
                    void this.includes.answer(msg.requestId, msg.replace !== undefined);
                });
                break;
            case 'export': {
                // One at a time: the page shows the running one until its
                // `exportDone`, and a request meanwhile is answered `busy` —
                // the page keeps showing the one that runs.
                if (this.exporting !== null) {
                    this.host.log('[INFO] Visual Editor: an export is running; the request for another was dropped.');
                    void this.postQuietly({ type: 'exportDone', outcome: 'busy', format: this.exporting });
                    break;
                }
                // A message names anything: only a format of the table (`formats.ts`) is run.
                const format = formatNamed(msg.format);
                if (format === undefined) {
                    void this.postQuietly({ type: 'exportDone', outcome: 'refused' });
                    break;
                }
                this.exporting = format;
                // In the queue, behind the edit the page flushed before asking,
                // so the export reads at least the text the page showed at the
                // press — unless that edit was dropped (the file changed
                // outside the editor at the same moment): then it exports the
                // file's text, as the command palette's export does. Started
                // there, not waited for: it asks for an exporter where two
                // could make the format and launches a browser, and the edits
                // behind it must not wait for either.
                this.enqueue(async () => {
                    void this.exportAs(format).finally(() => this.exportFinished());
                });
                break;
            }
            case 'copyText':
                if (typeof msg.text === 'string') {
                    void Promise.resolve((this.host.clipboard ?? vscode.env.clipboard).writeText(msg.text)).catch(error => {
                        this.host.log(`[WARN] Visual Editor: the clipboard could not be written: ${message(error)}`);
                    });
                }
                break;
            case 'exportSettings':
                void Promise.resolve(this.execute('workbench.action.openSettings', 'markdownExtended.export')).catch(error => {
                    this.host.log(`[WARN] Visual Editor: the export settings could not be shown: ${message(error)}`);
                });
                break;
            case 'reviewStarted':
                this.setReviewShown(true);
                break;
            case 'reviewEnded':
                // Left — or never entered (`refused`), said on the page.
                this.reviewOver();
                break;
        }
    }

    /**
     * `visualEditor.insertBlock` (`host/activeEditor.ts`): the page inserts
     * `markdown` after the block its selection ends in, as one step of its
     * history, in one edit with typing still in its delay, and the host parses
     * it with every plugin (`reparse`). One at a time per file (`insertChains`):
     * a request is posted once the one before is settled — in this editor or
     * another over the same file — so it lands in the page's parse of that
     * one; a page that has not been shown the document as it now stands is
     * shown it first. Asked in the queue, behind the edits received before,
     * and not waited for there: the page's edit and its `blockInserted` come
     * in behind it.
     *
     * Only the page's word settles it — no clock is compared. Resolves once
     * the edit is applied, or with why nothing was written: `empty`,
     * `error-state` (the document cannot be shown, the page shows none, or
     * would not take the block), `closed` (the panel closed before the page
     * answered), `timeout` (no answer within `MAP_TIMEOUT_MS`: the request was
     * withdrawn — `insertBlockCancel` — and the page confirmed it wrote
     * nothing), `changed` (the file changed elsewhere as the edit arrived,
     * and the edit was dropped), `source-open` (a source box on the page
     * holds text not yet applied), or `not-separate` (the blocks would not
     * stand alone in the parse: the edit was written without them,
     * `judgeInsertion`). `unconfirmed` is not one of them: the page
     * said nothing at all within `INSERT_UNCONFIRMED_MS`, and the block may be
     * in the document or not. With `focus`, the panel comes to the front
     * first, and the page takes the keyboard.
     */
    insertBlock(markdown: string, options: InsertBlockOptions = {}): Promise<InsertBlockResult> {
        if (typeof markdown !== 'string' || markdown.trim() === '') {
            return Promise.resolve({ inserted: false, reason: 'empty' });
        }
        const focus = options.focus === true;
        if (focus && !this.disposed) {
            this.host.reveal?.();
        }
        const key = this.document.uri.toString();
        const result = (insertChains.get(key) ?? Promise.resolve()).then(() => this.askToInsert(markdown, focus));
        insertChains.set(key, result);
        void result.then(() => {
            if (insertChains.get(key) === result) {
                insertChains.delete(key);
            }
        });
        return result;
    }

    /** One `insertBlock`, asked in the queue; never rejects. */
    private askToInsert(markdown: string, focus: boolean): Promise<InsertBlockResult> {
        return new Promise(resolve => {
            this.enqueue(async () => {
                if (this.disposed) {
                    resolve({ inserted: false, reason: 'closed' });
                    return;
                }
                // A document VS Code cannot write takes no block, whatever the page shows; the caller says so (#190).
                // Nor does one whose changes are shown, or about to be: the page is read-only then (1B).
                await this.readOnlyRead;
                // Closed during the wait, which the close ends.
                if (this.disposed) {
                    resolve({ inserted: false, reason: 'closed' });
                    return;
                }
                if (this.readOnly !== undefined || this.reviewing) {
                    resolve({ inserted: false, reason: 'read-only' });
                    return;
                }
                if (this.broken || this.postedVersion < 0) {
                    resolve({ inserted: false, reason: 'error-state' });
                    return;
                }
                // A change the page has not been shown yet — another editor's insertion over the same
                // file, still in the re-sync's delay — goes first: the page inserts into the text the file holds.
                if (this.document.getText() !== this.webviewText) {
                    await this.post();
                    if (this.broken) {
                        resolve({ inserted: false, reason: 'error-state' });
                        return;
                    }
                }
                const requestId = ++this.insertSeq;
                const settle = (answer: InsertBlockResult) => {
                    pending.stopTimers();
                    this.pendingInserts.delete(requestId);
                    this.refusedInserts.delete(requestId);
                    resolve(answer);
                };
                // Unanswered in time: withdrawn, and the page's answer to that decides.
                const withdraw = setTimeout(() => {
                    void this.postQuietly({ type: 'insertBlockCancel', requestId });
                }, this.host.mapTimeoutMs ?? MAP_TIMEOUT_MS);
                // No word at all: the page is hung, and nobody can say what the document holds.
                const giveUp = setTimeout(() => settle({ inserted: false, reason: 'unconfirmed' }), this.host.insertUnconfirmedMs ?? INSERT_UNCONFIRMED_MS);
                const pending: PendingInsert = {
                    settle,
                    answered: false,
                    stopTimers: () => {
                        clearTimeout(withdraw);
                        clearTimeout(giveUp);
                    },
                };
                this.pendingInserts.set(requestId, pending);
                Promise.resolve(this.webview.postMessage({ type: 'insertBlock', requestId, src: markdown, focus })).then(
                    delivered => {
                        if (!delivered && !pending.answered) {
                            settle({ inserted: false, reason: 'closed' });
                        }
                    },
                    () => {
                        if (!pending.answered) {
                            settle({ inserted: false, reason: 'closed' });
                        }
                    },
                );
            });
        });
    }

    /**
     * What the extension is told for the page's `blockInserted`, read behind
     * the edit that carried the block: the host's refusal of the blocks
     * (`refusedInserts`) before the page's word that it inserted them.
     */
    private insertedResult(requestId: number, inserted: boolean, refusal: InsertRefusal | undefined): InsertBlockResult {
        if (!inserted) {
            return { inserted: false, reason: refusal === 'cancelled' ? 'timeout' : refusal === 'source-open' ? 'source-open' : 'error-state' };
        }
        const refused = this.refusedInserts.get(requestId);
        if (refused !== undefined) {
            return { inserted: false, reason: refused };
        }
        return this.lastEditLanded ? { inserted: true } : { inserted: false, reason: 'changed' };
    }

    /**
     * This document exported in `format` (`exportUri`), as `markdownExtended.export`
     * exports it once the format is chosen — a failure reported as the command reports one.
     */
    private async exportAs(format: ExportFormat): Promise<void> {
        try {
            await (this.host.exportDocument ? this.host.exportDocument(this.document.uri, format) : exportUri(this.document.uri, format));
        } catch (error) {
            ErrorHandler.handle(error, {
                operation: 'Command: markdownExtended.export',
                details: { commandId: 'markdownExtended.export', format },
            }, ErrorSeverity.Error);
        }
    }

    /** The export the page asked for settled — exported, cancelled, failed: the page may ask again. */
    private exportFinished(): void {
        this.exporting = null;
        void this.postQuietly({ type: 'exportDone', outcome: 'settled' });
    }

    /**
     * A caret the page reported, taken only for the document it last posted
     * and while the document holds the page's text; any other is stale and
     * dropped, and the page reports again after the document it is sent.
     */
    private takeCaret(baseVersion: number, position: SourcePosition | null, selection?: SourceSelection, baseSeq?: number): void {
        if (this.broken || !this.holdsBase(baseVersion, baseSeq) || this.document.getText() !== this.webviewText) {
            return;
        }
        if (!validPosition(position)) {
            this.setCaret(undefined);
            return;
        }
        const caret = new vscode.Position(position.line, position.character);
        // A selection is taken only as the page means it: its active end the caret, its anchor elsewhere.
        const anchor = selection !== null && typeof selection === 'object' && validPosition(selection.anchor) && validPosition(selection.active)
            && caret.isEqual(new vscode.Position(selection.active.line, selection.active.character))
            ? new vscode.Position(selection.anchor.line, selection.anchor.character)
            : undefined;
        this.setCaret(caret, anchor === undefined || anchor.isEqual(caret) ? undefined : new vscode.Selection(anchor, caret));
    }

    private setCaret(caret: vscode.Position | undefined, selection?: vscode.Selection): void {
        const sameCaret = caret === undefined ? this.caretPosition === undefined : this.caretPosition?.isEqual(caret) === true;
        const sameSelection = selection === undefined ? this.caretSelection === undefined : this.caretSelection?.isEqual(selection) === true;
        if (sameCaret && sameSelection) {
            return;
        }
        this.caretPosition = caret;
        this.caretSelection = caret === undefined ? undefined : selection;
        this.caretChanged.fire(caret);
    }

    /**
     * A followed link: resolved against this document, opened by VS Code or
     * the system. Run in the queue, behind the edit the page flushed before
     * it posted the link, so a fragment of this document is resolved against
     * the text the page holds; the opening itself is started, not waited for.
     */
    private async openLink(href: string): Promise<void> {
        try {
            // Inside the try: a strict parse throws on an href such as
            // `http:////x`, which a raw HTML block can carry.
            const folder = vscode.workspace.getWorkspaceFolder(this.document.uri)?.uri;
            const target = resolveLinkTarget(href, this.document.uri, folder);
            if (target.kind === 'external') {
                void vscode.env.openExternal(target.uri);
            } else if (target.kind === 'open') {
                const landing = await this.landingOf(target.uri);
                void this.openAt(target.uri, landing).catch(error => {
                    this.host.log(`[WARN] Visual Editor: opening ${href} failed: ${message(error)}`);
                });
            } else {
                this.host.log(`[WARN] Visual Editor: did not follow ${href}: ${target.reason}.`);
            }
        } catch (error) {
            this.host.log(`[WARN] Visual Editor: opening ${href} failed: ${message(error)}`);
        }
    }

    /**
     * Where a link's `#fragment` lands in the file it names: the heading it
     * names (`fragmentHeading`), else a line fragment's line, else nothing.
     * `anchor` is the id the page looks for in the block at `line`: the
     * heading's explicit id when it has one, else the fragment.
     */
    private async landingOf(uri: vscode.Uri): Promise<Landing> {
        const fragment = uri.fragment;
        const file = uri.with({ fragment: '' });
        if (fragment === '') {
            return { anchor: '', line: null, heading: false };
        }
        try {
            const document = file.toString() === this.document.uri.toString() ? this.document : await vscode.workspace.openTextDocument(file);
            const anchors = document.languageId === 'markdown'
                ? headingAnchors(await this.host.engine(), document.getText(), engineEnvironment(document.uri))
                : [];
            const heading = fragmentHeading(anchors, fragment);
            const line = heading ? heading.line : fragmentLine([], fragment);
            return {
                anchor: heading?.explicit ? heading.id : fragment,
                line: line === null ? null : Math.min(line, document.lineCount - 1),
                heading: heading !== null,
            };
        } catch {
            // Not a text file (an image, a folder): there is nothing to land on.
            return { anchor: fragment, line: null, heading: false };
        }
    }

    /**
     * Open a file at the element its `#fragment` names, as the text editor's
     * own link handling lands on the heading, at the `landing` resolved in the
     * file's text; the file opens with `vscode.open`, in whichever editor
     * VS Code chooses for it. In the text editor the line is revealed at the
     * top; in the Visual Editor its page is sent `revealAnchor`. A link to
     * this very document scrolls this page, and opens nothing: its page asks
     * here for every fragment, and one no heading carries (a footnote's) it
     * looks for among its own elements. A fragment the file does not have
     * opens it at the top — not an error, the link may be older than the
     * heading it named — and is logged; a heading without a source line that
     * carries it opens the file at the top unlogged, since its preview has it.
     */
    private async openAt(uri: vscode.Uri, landing: Landing): Promise<void> {
        const fragment = uri.fragment;
        const file = uri.with({ fragment: '' });
        if (fragment === '') {
            await vscode.commands.executeCommand('vscode.open', uri);
            return;
        }
        const { line } = landing;
        if (file.toString() === this.document.uri.toString()) {
            if (line === null && !landing.heading && !(await this.rendersId(fragment))) {
                this.host.log(`[INFO] Visual Editor: this document has no #${fragment}.`);
            }
            this.reveal({ anchor: landing.anchor, line });
            return;
        }
        if (line === null) {
            if (!landing.heading) {
                this.host.log(`[INFO] Visual Editor: ${file.fsPath} has no #${fragment}; opened at the top.`);
            }
            await vscode.commands.executeCommand('vscode.open', file);
            return;
        }
        const at = new vscode.Range(line, 0, line, 0);
        await vscode.commands.executeCommand('vscode.open', file, { selection: at });
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
        if (tab instanceof vscode.TabInputCustom && tab.viewType === VISUAL_EDITOR_VIEW_TYPE && tab.uri.toString() === file.toString()) {
            revealInVisualEditor(file, { anchor: landing.anchor, line }, vscode.window.tabGroups.activeTabGroup.viewColumn);
            return;
        }
        // The editor `vscode.open` showed; the active one may not be it yet when the call returns.
        const editor = [vscode.window.activeTextEditor, ...vscode.window.visibleTextEditors]
            .find(e => e !== undefined && e.document.uri.toString() === file.toString());
        if (editor) {
            editor.selection = new vscode.Selection(at.start, at.start);
            editor.revealRange(at, vscode.TextEditorRevealType.AtTop);
        }
    }

    /** Whether this document, rendered by the editor's engine, has an element with the id `id` (a footnote's). */
    private async rendersId(id: string): Promise<boolean> {
        const md = await this.host.engine();
        return md.render(this.document.getText(), this.env()).includes(`id="${md.utils.escapeHtml(id)}"`);
    }

    /** Parse the document as it is now and hand it to the webview, or say why it cannot be shown. */
    private async post(): Promise<void> {
        this.pressBases.clear();
        let md: MarkdownIt;
        try {
            md = await this.host.engine();
        } catch (error) {
            this.fail(`The Markdown engine could not be built: ${message(error)}`);
            return;
        }
        // Before the text is read: nothing may be awaited between reading it and posting its parse.
        const includes = await this.includes.offered();
        await this.readOnlyRead;
        const readOnly = this.readOnly;
        // Read after the await, and parse synchronously, so the text posted is
        // the text of the version posted.
        const text = this.document.getText();
        const version = this.document.version;
        // What the page held, and why the text changed since: told with the document.
        const shown = this.webviewText;
        const cause = this.changeCause;
        this.changeCause = null;
        const dropped = this.editDropped;
        this.editDropped = false;
        let json;
        let inline;
        try {
            // Read off the engine that parsed it: a changed setting builds a new engine and posts the document again.
            // Read before any state is set, so an engine that cannot say fails the document as a parse error does.
            inline = inlineEngineDefinition(md);
            // Its literals are judged with that definition, as the page judges them with the one posted.
            const ahead = this.parsedAhead;
            this.parsedAhead = undefined;
            const parsed = ahead !== undefined && ahead.md === md && ahead.text === text ? ahead.parsed : parseDocument(md, text, this.env(), inline);
            json = parsedDocumentToJSON(parsed);
            this.snippetPaths = collectSnippetPaths(json.doc);
        } catch (error) {
            this.fail(message(error));
            return;
        }
        this.broken = false;
        this.webviewText = text;
        this.postedVersion = version;
        // A caret reported for the text before is stale; the page reports it again for this one.
        this.setCaret(undefined);
        const why = this.causeOf(shown, text, cause);
        // The page's own text again, nothing else changed: what it sent after that text still applies.
        const echo = this.pageSaid !== undefined && text === this.pageSaid && why.history === undefined && why.requested === undefined && !dropped;
        const seq = ++this.postSeq;
        this.holdBase(version, seq, echo);
        this.pageSaid = text;
        await this.webview.postMessage({
            type: 'document',
            json,
            version,
            seq,
            defaultWrap: Config.instance.editorWrapColumn(this.document.uri),
            includes,
            inline,
            // A page loaded again while an export runs shows it running, by its format, until its `exportDone`.
            ...(this.exporting === null ? {} : { exporting: this.exporting }),
            ...(readOnly === undefined ? {} : { readOnly }),
            ...why,
            ...(dropped ? { editDropped: true as const } : {}),
            ...(echo ? { echo: true as const } : {}),
        });
        this.postedReadOnly = JSON.stringify(readOnly ?? null);
        // A link followed here before the page had the document lands now.
        await this.postReveal();
        await this.postReview();
        this.lenses.schedule();
        this.language.documentPosted();
    }

    /** Post a message whose loss only costs a stale answer; a disposed webview is logged, not thrown. */
    private async postQuietly(msg: HostMessage): Promise<void> {
        try {
            await this.webview.postMessage(msg);
        } catch (error) {
            this.host.log(`[WARN] Visual Editor: could not post ${msg.type}: ${message(error)}`);
        }
    }

    /** Document `seq` of `version` is posted: with `echo`, those held so far still are too (`heldBases`, `heldSeqs`); else it alone is. */
    private holdBase(version: number, seq: number, echo: boolean): void {
        if (!echo) {
            this.heldBases = new Set([version]);
            this.heldSeqs = new Set([seq]);
            return;
        }
        for (const [held, value] of [[this.heldBases, version], [this.heldSeqs, seq]] as const) {
            held.add(value);
            for (const old of held) {
                if (held.size <= HELD_BASES_KEPT) {
                    break;
                }
                held.delete(old);
            }
        }
    }

    /**
     * Whether what the page wrote against document `baseVersion` (`baseSeq`) is
     * written against the text the document holds: that document, or one only
     * echoes superseded. A message without `baseSeq` is judged by its version.
     */
    private holdsBase(baseVersion: number, baseSeq?: number): boolean {
        return this.heldBases.has(baseVersion) && (typeof baseSeq !== 'number' || this.heldSeqs.has(baseSeq));
    }

    private fail(reason: string): void {
        this.broken = true;
        // The page's error state drops its changes with its document: shown again once the document can be.
        this.setReviewShown(false);
        this.reviewDue = true;
        this.webviewText = undefined;
        this.setCaret(undefined);
        this.host.log(`[WARN] Visual Editor: ${this.document.uri.toString()} stays in the text editor: ${reason}`);
        void this.webview.postMessage({ type: 'error', message: reason });
    }

    /**
     * Write an edit from the page. With `reparse` the page asked to see its own
     * text parsed again — it inserted a construct it can only show once the host
     * has classified and rendered it — so the document is posted after the edit
     * lands, although it equals what the page holds. A stale edit is dropped with
     * or without it: the document on its way is parsed afresh anyway.
     *
     * With `insert`, the edit carries blocks another extension inserted: they
     * are written only where they stand alone in the parse (`judgeInsertion`,
     * whose parse `post` then takes); else the text without them is, and once
     * it is written the page is told (`insertBlockRefused`) and shown the
     * parse, which takes them out, and the extension hears `not-separate`. An
     * edit dropped for another writer's change is `changed`, blocks or not.
     *
     * `locked`: the page showed its changes as it sent the edit — it sends none
     * then, so this is the second gate, as for a read-only document.
     */
    private async applyEdit(text: string, baseVersion: number, reparse = false, insert?: InsertedBlocks, baseSeq?: number, locked = false): Promise<void> {
        this.lastEditLanded = false;
        if (this.broken || !this.holdsBase(baseVersion, baseSeq)) {
            // Broken: never write. Stale base: a newer document is on its way,
            // and the webview rebuilds from it. A base only echoes of the
            // page's own text superseded is not stale (`heldBases`). Nor is
            // the text the page's word (`pageSaid`): the page takes that newer
            // document in, and another writer's text equal to the dropped one
            // is no echo of it.
            return;
        }
        // What the page holds now, written or not (read-only, a refused insertion).
        this.pageSaid = text;
        if (this.readOnly !== undefined || locked) {
            // VS Code cannot write it (#190), or the page showed its changes (1B): nothing is, and a page that holds another text is shown the document's.
            if (text !== this.webviewText || reparse) {
                this.host.log(`[WARN] Visual Editor: an edit to the read-only ${this.document.uri.toString()} was not written.`);
                await this.post();
            }
            return;
        }
        // The host's word on inserted blocks, said to the page and the extension once the edit is written.
        let refused: InsertBlockRefusal | undefined;
        if (insert !== undefined) {
            const verdict = await this.judge(text, insert);
            // Asked again after the wait: a newer document may have been posted meanwhile, which drops the edit.
            if (this.broken || !this.holdsBase(baseVersion, baseSeq)) {
                return;
            }
            if (verdict.text === undefined) {
                // The blocks cannot be told apart from the rest (`without` does not fit): writing the text unchecked
                // could be the very insertion the check is for, so nothing is written, and the page is shown the
                // document as it stands. Only a page's mistake gets here.
                await this.refuseInsert(insert.requestId, 'error-state');
                await this.post();
                return;
            }
            refused = verdict.refused;
            if (refused !== undefined) {
                text = verdict.text;
                reparse = true;
            } else if (verdict.parsed !== undefined && verdict.md !== undefined) {
                this.parsedAhead = { md: verdict.md, text, parsed: verdict.parsed };
            }
        }
        const current = this.document.getText();
        if (current !== this.webviewText) {
            // Another writer's change: the edit is dropped, blocks and all (`changed`); the page says its typing was not kept.
            this.parsedAhead = undefined;
            if (text !== this.webviewText) {
                this.editDropped = true;
            }
            await this.post();
            return;
        }
        const replacement = minimalReplacement(current, text);
        if (replacement === null) {
            // The document holds the page's text already.
            this.lastEditLanded = true;
            if (refused !== undefined) {
                await this.refuseInsert((insert as InsertedBlocks).requestId, refused);
            }
            if (reparse) {
                await this.post();
            }
            return;
        }
        // Set before applying: the change event fires while the edit applies,
        // and must see its own text.
        this.webviewText = text;
        // And the caret is forgotten before it: it was a position in the text
        // before the edit, which a listener to the change must not be handed.
        // The page reports it again right after the edit (`editSent`).
        this.setCaret(undefined);
        const edit = new vscode.WorkspaceEdit();
        edit.replace(
            this.document.uri,
            new vscode.Range(this.document.positionAt(replacement.start), this.document.positionAt(replacement.end)),
            replacement.text,
        );
        const applied = await vscode.workspace.applyEdit(edit);
        this.lastEditLanded = applied;
        if (applied) {
            this.rememberOwn(current, this.document.getText());
        }
        if (applied && refused !== undefined) {
            // Written without the blocks: now the refusal stands (without the edit written, it is `changed`).
            await this.refuseInsert((insert as InsertedBlocks).requestId, refused);
        }
        if (!applied || this.document.getText() !== text || reparse) {
            // Refused, or VS Code normalized the inserted line endings: show the
            // person what the document now holds. Or the page asked to see it.
            await this.post();
            return;
        }
        this.parsedAhead = undefined;
        // The lenses of the text the page now holds: a provider's lines moved with the edit.
        this.lenses.schedule();
        // And its code actions: those of a block the edit did not touch are
        // registered for the previous version, and may no longer be offered.
        this.codeActions.invalidate();
    }

    /**
     * The host's word on an edit carrying inserted blocks (`judgeInsertion`):
     * the text to write — the edit's, or the edit's without the blocks — and
     * why not the edit's; `text: undefined` when nothing can be written. With
     * the edit's text, its parse and the engine that made it.
     */
    private async judge(text: string, insert: InsertedBlocks): Promise<InsertionVerdict & { md?: MarkdownIt }> {
        try {
            const md = await this.host.engine();
            return { ...judgeInsertion(md, text, insert, this.env(), inlineEngineDefinition(md)), md };
        } catch (error) {
            // Not checked: the blocks are not written, the typing with them is, where it can be told apart.
            this.host.log(`[WARN] Visual Editor: inserted blocks not checked: ${message(error)}`);
            return { text: textWithout(text, insert.without), refused: 'error-state' };
        }
    }

    /**
     * The blocks `insertBlock` `requestId` inserted were not written, for
     * `reason`: remembered for the page's `blockInserted` — unless the request
     * was settled already (`unconfirmed`) — and said to the page, before the
     * document it is shown next, so it leaves its caret where it was.
     */
    private async refuseInsert(requestId: number, reason: InsertBlockRefusal): Promise<void> {
        if (this.pendingInserts.has(requestId)) {
            this.refusedInserts.set(requestId, reason);
        }
        await this.postQuietly({ type: 'insertBlockRefused', requestId, reason: reason === 'not-separate' ? 'not-separate' : 'error-state' });
    }

    /**
     * The save the person asked for with Ctrl+S in the page, after the edit it
     * came with. A stale edit was dropped, and the document is saved as it
     * stands — which is what Ctrl+S in the text editor would have saved.
     */
    private async save(): Promise<void> {
        if (!this.document.isDirty) {
            return;
        }
        const saved = await this.document.save();
        if (!saved) {
            this.host.log(`[WARN] Visual Editor: saving ${this.document.uri.toString()} did not complete.`);
        }
    }

    private documentChanged(reason?: vscode.TextDocumentChangeReason): void {
        if (this.document.getText() === this.webviewText) {
            return;
        }
        // Another writer's change: the caret was a position in the text before it.
        this.setCaret(undefined);
        if (this.historyRunning) {
            // VS Code's undo for the page: `runHistory` posts what it made. A change of another reason meanwhile is
            // another writer's: `runHistory` stops, writes nothing over it and posts the document as it is.
            const own = this.historyKind === 'undo' ? vscode.TextDocumentChangeReason.Undo : vscode.TextDocumentChangeReason.Redo;
            if (reason !== own) {
                this.historyForeign = true;
            }
            return;
        }
        const cause: ChangeCause = reason === vscode.TextDocumentChangeReason.Undo ? 'undo'
            : reason === vscode.TextDocumentChangeReason.Redo ? 'redo'
                : Date.now() < this.requestedUntil ? 'requested' : 'outside';
        // Changes of more than one kind before the page is shown them count as another writer's.
        this.changeCause = this.changeCause === null || this.changeCause === cause ? cause : 'outside';
        if (this.resyncTimer !== undefined) {
            clearTimeout(this.resyncTimer);
        }
        this.resyncTimer = setTimeout(() => {
            this.resyncTimer = undefined;
            this.enqueue(async () => {
                if (this.document.getText() !== this.webviewText) {
                    await this.post();
                } else if (!this.broken) {
                    // Also when the page reported its caret meanwhile: the change is in VS Code's history, above the
                    // page's steps, and the page must hear of it (3A). The caret it reports again is the same one.
                    this.changeCause = null;
                    // The change came and went: no document is posted, and the
                    // page, whose caret did not move, would not report it again.
                    await this.postQuietly({ type: 'reportCaret' });
                }
            });
        }, RESYNC_DELAY_MS);
    }

    /**
     * What the page is told with a document of `text` about why it changed
     * from `shown`, the text it held: VS Code's undo or redo (`history`), and
     * whether the step was another writer's; a write it asked for
     * (`requested`), which counts as its own from then on; else nothing —
     * another writer's change, or no change.
     */
    private causeOf(shown: string | undefined, text: string, cause: ChangeCause | null): { history?: HistoryCause; requested?: true } {
        if (shown === undefined || shown === text || cause === null || cause === 'outside') {
            return {};
        }
        if (cause === 'requested') {
            this.rememberOwn(shown, text);
            return { requested: true };
        }
        // An undo takes a change back: from its after to its before; a redo brings it again.
        const step = cause === 'undo' ? `${textPrint(text)}>${textPrint(shown)}` : `${textPrint(shown)}>${textPrint(text)}`;
        return { history: { kind: cause, outside: !this.ownChanges.includes(step) } };
    }

    /** Remember a change the page made or asked for, from `before` to `after` (`ownChanges`). */
    private rememberOwn(before: string, after: string): void {
        if (before === after) {
            return;
        }
        this.ownChanges.push(`${textPrint(before)}>${textPrint(after)}`);
        if (this.ownChanges.length > OWN_CHANGES_KEPT) {
            this.ownChanges.splice(0, this.ownChanges.length - OWN_CHANGES_KEPT);
        }
    }

    /**
     * The page's `history` (3A): Ctrl+Z or Ctrl+Y in it does what it would do
     * in a text editor of the file — the latest change, whoever made it.
     *
     * With `text`, the page took back (or brought again) a step of its own,
     * which reached the document as `steps` edits: VS Code's undo (redo) is
     * run until the document holds `text`, `steps` times at most, so that VS
     * Code's history moves with the page's and a later undo there — the page's
     * when its own steps are used up, the text editor's, the Edit menu's —
     * goes on from the right place. Where it does not end on `text` (the page's
     * step and VS Code's did not match), `text` is written as an edit, as
     * before 3A: the document always ends as the page shows it.
     *
     * Without `text`, the step is VS Code's: another writer's change, or one of
     * the page's its history no longer holds. Its undo (redo) is run `steps`
     * times and the result posted with `history` — nothing when there was
     * nothing to undo, silently, as in a text editor.
     *
     * Only for the document the page was last posted while it holds the page's
     * text (else a newer document is on its way, and the step is dropped as a
     * stale edit is), and only while the page's panel is the active editor:
     * VS Code's commands act on the active one. A read-only document has no
     * history to run, nor has a page that shows its changes (`locked`).
     */
    private async runHistory(kind: HistoryKind, steps: number, baseVersion: number, text?: string, until?: string, baseSeq?: number, locked = false): Promise<void> {
        // A press made before the answer to the one before it arrived (`pressBases`) is VS Code's step, never the page's own.
        const onShown = this.holdsBase(baseVersion, baseSeq) || (typeof text !== 'string' && this.pressBases.has(baseVersion));
        if (this.broken || !onShown || (kind !== 'undo' && kind !== 'redo')) {
            return;
        }
        if (typeof text === 'string') {
            // The page shows that text now.
            this.pageSaid = text;
        }
        if (this.readOnly !== undefined || locked) {
            // Nothing is undone in a read-only document, nor while its changes are shown. A page that took a step of its own back already is shown
            // the text again, as a refused edit is.
            if (typeof text === 'string') {
                await this.post();
            }
            return;
        }
        if (this.document.getText() !== this.webviewText) {
            // Another writer's change, not shown yet: the page is shown it first, and its step is dropped.
            await this.post();
            return;
        }
        const count = Math.max(0, Math.min(MAX_HISTORY_STEPS, Math.floor(Number(steps) || 0)));
        const active = this.host.active?.() ?? true;
        if (typeof text !== 'string') {
            if (!active || count === 0) {
                return;
            }
            this.startHistory(kind);
            try {
                // `until`: the text the page's step started from — no step of VS Code's past it.
                for (let i = 0; i < count && !this.historyForeign && this.document.getText() !== until && await this.runCommand(kind); i++) {
                    // one of VS Code's steps
                }
            } finally {
                this.historyRunning = false;
            }
            const made = this.document.getText();
            if (made !== this.webviewText) {
                const foreign = this.historyForeign;
                this.changeCause = foreign ? 'outside' : kind;
                // Still open once this answer is posted: the document it replaces, and those pressed on before it.
                const pressable = [...this.pressBases, this.postedVersion, baseVersion];
                await this.post();
                // Only an answer that is the press's alone: one holding another writer's change, come while it was
                // posted, is not, and a press made before it must not take that change back.
                if (!foreign && this.webviewText === made) {
                    // The answer to this press: one pressed on top of any of them, before it arrives, goes on from here.
                    for (const version of pressable) {
                        this.pressBases.add(version);
                    }
                }
            }
            return;
        }
        // The page shows `text` already: a change to it is the page's own coming back.
        this.webviewText = text;
        this.setCaret(undefined);
        this.startHistory(kind);
        try {
            for (let i = 0; i < count && active && !this.historyForeign && this.document.getText() !== text && await this.runCommand(kind); i++) {
                // one of VS Code's steps
            }
        } finally {
            this.historyRunning = false;
        }
        const current = this.document.getText();
        if (this.historyForeign && current !== text) {
            // Another writer changed the file meanwhile: never written over. The page is shown the file as it is —
            // a change it did not make, so its barrier and its hint — and Ctrl+Z goes on from there.
            this.changeCause = 'outside';
            await this.post();
            return;
        }
        if (current !== text) {
            // VS Code's steps were not the page's: the page's text is written, as any edit of its own.
            const replacement = minimalReplacement(current, text);
            if (replacement !== null) {
                this.host.log(`[INFO] Visual Editor: VS Code's ${kind} did not match the page's; its text was written instead.`);
                const edit = new vscode.WorkspaceEdit();
                edit.replace(this.document.uri, new vscode.Range(this.document.positionAt(replacement.start), this.document.positionAt(replacement.end)), replacement.text);
                if (!(await vscode.workspace.applyEdit(edit)) || this.document.getText() !== text) {
                    await this.post();
                    return;
                }
                this.rememberOwn(current, text);
            }
        }
        this.lenses.schedule();
        this.codeActions.invalidate();
    }

    /** VS Code's `kind` starts to run for the page: its own changes from here on are not posted, another writer's are watched for. */
    private startHistory(kind: HistoryKind): void {
        this.historyRunning = true;
        this.historyKind = kind;
        this.historyForeign = false;
    }

    /**
     * VS Code's `undo` or `redo` on the active editor, and whether it changed
     * the document — waited for up to `HISTORY_SETTLE_MS` after the command
     * returned, since the change comes as a message of its own.
     */
    private async runCommand(kind: HistoryKind): Promise<boolean> {
        const version = this.document.version;
        let listener: vscode.Disposable | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const changed = new Promise<void>(resolve => {
            listener = vscode.workspace.onDidChangeTextDocument(e => {
                if (e.document.uri.toString() === this.document.uri.toString()) {
                    resolve();
                }
            });
        });
        try {
            await this.execute(kind);
            if (this.document.version === version) {
                await Promise.race([changed, new Promise<void>(resolve => {
                    timer = setTimeout(resolve, HISTORY_SETTLE_MS);
                })]);
            }
        } catch (error) {
            this.host.log(`[WARN] Visual Editor: VS Code's ${kind} failed: ${message(error)}`);
        } finally {
            listener?.dispose();
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
        return this.document.version !== version;
    }

    private async render(requestId: number, src: string): Promise<void> {
        let html: string;
        try {
            const md = await this.host.engine();
            // As the parse drew it: a definition where it is written, no list of footnotes after it.
            html = md.render(src, inPlaceEnv(this.env()));
        } catch (error) {
            this.host.log(`[ERROR] Visual Editor: rendering a raw block failed: ${message(error)}`);
            html = `<pre>${escapeHtml(src)}</pre>`;
        }
        await this.webview.postMessage({ type: 'rendered', requestId, html });
    }

    private async openSnippet(path: string): Promise<void> {
        // The path comes back from the webview; open only one this document's
        // own expansions named, never an arbitrary file a page asked for.
        if (!this.snippetPaths.has(path)) {
            this.host.log(`[WARN] Visual Editor: refused to open ${path}, which no expansion in this document names.`);
            return;
        }
        await vscode.window.showTextDocument(vscode.Uri.file(path), { viewColumn: vscode.ViewColumn.Beside, preview: false });
    }

    private async openSource(line: number): Promise<void> {
        const target = Math.max(0, Math.min(Math.floor(line), this.document.lineCount - 1));
        const position = new vscode.Position(target, 0);
        const editor = await vscode.window.showTextDocument(this.document, {
            viewColumn: vscode.ViewColumn.Beside,
            preview: false,
            selection: new vscode.Range(position, position),
        });
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    }
}

/** The `path` of every resolved include expansion in a document's JSON. */
export function collectSnippetPaths(doc: Record<string, unknown>): Set<string> {
    const paths = new Set<string>();
    const content = (doc.content ?? []) as { type?: string; attrs?: { kind?: string; mark?: { path?: unknown } | null } }[];
    for (const node of content) {
        const path = node.attrs?.mark?.path;
        if (node.type === 'injected_block' && node.attrs?.kind === 'expansion' && typeof path === 'string') {
            paths.add(path);
        }
    }
    return paths;
}
