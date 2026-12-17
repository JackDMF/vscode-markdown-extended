/**
 * The rich editor's page: a ProseMirror view over the document the host parsed.
 *
 * It imports the schema, the fidelity plugin and the serializer directly, never
 * `../index.ts`: the barrel re-exports the parser and the engine, which would
 * bring the host's markdown-it composition — this extension's plugins and
 * everything they import — into the browser for nothing.
 *
 * markdown-it itself is in the page, with the registry's inline plugins and
 * the block plugins whose blocks the editor writes (`../inlineEngine.ts`):
 * the check of an edit reads what the save writes as the host's engine
 * would, to refuse one after which a sidebar or an attribute literal would
 * not read back as it is shown.
 */
import { Node } from 'prosemirror-model';
import { closeHistory, isHistoryTransaction, redo, redoDepth, undo, undoDepth } from 'prosemirror-history';
import { EditorState, NodeSelection, Selection, SelectionBookmark, TextSelection, Transaction } from 'prosemirror-state';
import type { Mappable } from 'prosemirror-transform';
import { EditorView, NodeViewConstructor } from 'prosemirror-view';
import type { ParsedDocumentJSON } from '../parse';
import { PositionMap, SourcePosition, caretOf, createPositionMap, selectionOf } from '../positions';
import type { SeedMode } from '../find';
import type { AcceptOnEnter, CodeActionItem, ExportFormatName, HistoryCause, HistoryKind, HostMessage, InsertRefusal, InsertedBlocks, LensRow, LinkChoice, LinkedFile, WebviewMessage } from '../protocol';
import { minimalReplacement } from '../minimalEdit';
import { PRESERVE_SOURCE_META } from '../fidelity';
import { editorSchema } from '../schema';
import { insertionStandsAlone, sameContent } from '../sharedEnds';
import type { InlineEngineDefinition } from '../inlineEngine';
import { setInlineEngine, setWriteOptions } from '../serialize';
import { CaretReporter } from './caret';
import { completionBeforeDocument, completionBeforeSave, completionDocumentShown, completionHeld, completionMessage, completionPlugin, completionSettingsChanged } from './completion';
import { keepingLine, touchesNote } from './lane';
import { diagnosticsPlugin, setDiagnosticsTransaction } from './diagnostics';
import { findPlugin } from './find';
import { focusPlace } from './focusPlace';
import { announceHint, applyKey, dismissRefusal, hintsDrawn, redoKey, showChangeHint, showHint, showRefusal, undoKey } from './hint';
import { hoverDocumentShown, hoverMessage, hoverPlugin } from './hover';
import { SOURCE_VERB_META } from './sourceBlock';
import { FileGesture, ImageSources, ImageView, fileDropPlugin, readBase64, showImagesIn } from './images';
import { DROP_LOCK, IMAGE_LOCK, IMAGE_PLACE_REFUSAL, insertFilesTransaction, insertLockReason } from './objects';
import { pendingRangePlugin } from './pendingRange';
import { BoxText, EditorPort, HeadingView, InjectedBlockView, InlineAtomView, RawBlockView, SourceChangedOutside, SourceEditor, SourceParsed, reopenRawSourceAt } from './nodeViews';
import { PropertiesView } from './properties';
import { lensPlugin, lensVerbsAt, setLensesTransaction } from './lenses';
import { linkClickPlugin } from './links';
import { settledPage } from './settled';
import { objectToolbarPlugin } from './objectToolbar';
import { HistoryCommands, editorPlugins } from './plugins';
import { sortFootnotesCommand } from './footnotes';
import { ChangedRange, changedRanges, nearestRange, resyncTransaction } from './resync';
import { Timeline, startsHistoryStep } from './timeline';
import { changeIncludeTransaction, insertBlockTransaction, insertLineTransaction } from './toolbar/commands';
import { refreshToolbar, toolbarPlugin, toolbarStatusSlot } from './toolbar/toolbar';
import { readUnreadClick } from './unreadClick';
import { PageLock, ReadOnly, lockKey, lockOf } from '../readOnly';
import { REVIEW_UNREADABLE, reviewSourceOpen } from '../review';
import { isMacPlatform } from '../keys';
import { readOnlyPlugin, readOnlyRefuses, refuseEdit } from './readOnly';
import { reviewKey, reviewPlugin, reviewSummary, stepReview } from './review';

interface VsCodeApi {
    postMessage(message: WebviewMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

/** How long typing is left to settle before the document is sent back. */
const EDIT_DELAY_MS = 250;

const vscodeApi = acquireVsCodeApi();
const mount = document.getElementById('mep-editor') as HTMLElement;

/** What the current document knows beyond its tree. */
interface Current {
    eol: '\n' | '\r\n';
    tail: string;
    version: number;
    /** The document's `seq`, sent back with what the page writes (`baseSeq`). */
    seq?: number;
    defaultWrap: number;
}

let view: EditorView | undefined;
let current: Current | undefined;
/** The text the host holds for this page: the one it sent, or the last one sent to it. */
let hostText: string | undefined;
let editTimer: ReturnType<typeof setTimeout> | undefined;
let renderSeq = 0;
const pendingRenders = new Map<number, string>();
/** A raw block's source was committed: the next edit asks the host to parse the document again. */
let reparseWanted = false;
/** The text of the last edit that asked for the host's parse (`reparse`), until a document is taken in: its parse is on its way. */
let askedParseOf: string | undefined;
/** A save is committing the open source boxes; its own edit goes right after. */
let committingForSave = false;
/** The raw blocks whose source is open in a textarea, and not yet in the document. */
const openSourceEditors = new Set<SourceEditor>();
/** A document from the host with another text than the page's is being taken in (`showDocument`, `EditorPort.takingHostDocument`). */
let takingHostDocument = false;
/** The page begins to show changes and locks itself (`startReview`, `EditorPort.enteringReview`). */
let enteringReview = false;
/** The source boxes that document closed unapplied (`EditorPort.sourceChangedOutside`), said once it is shown. */
const closedByChange: SourceChangedOutside[] = [];
/** The host's parse of the page's own text is being taken in (`showDocument`, `EditorPort.takingOwnParse`). */
let takingOwnParse = false;
/**
 * The `readOnly` of the document shown (#190): set by each `document` — a
 * document VS Code cannot write comes with it — and one source of the page's
 * lock (`currentLock`).
 */
let readOnlyNow: ReadOnly | undefined;
/** The key of the lock the page was last drawn for (`refreshLock`), to tell a new lock from the same again. */
let lockDrawn = '';
/** The source boxes that parse closed, their text written (`EditorPort.sourceParsed`), settled once it is shown. */
const closedByParse: SourceParsed[] = [];
/** Who takes Ctrl+Z and Ctrl+Y — the page's history or VS Code's — and how many edits each of the page's steps reached the host as (3A). */
const timeline = new Timeline();
/** The change waiting in the delay holds a change of the page's history: a step started now sends it first, as an edit of its own. */
let pendingInStep = false;

function post(message: WebviewMessage): void {
    vscodeApi.postMessage(message);
}

/**
 * The position map of each document the page has held (`positions.ts`), made
 * once per document and the facts it was shown with: the caret report, the
 * host's `map` requests and every serialization read the same one, so a block
 * edited since the host's parse is serialized once per state, not per question.
 */
const pageMaps = new WeakMap<Node, { meta: Current; held: Node | null; map: PositionMap }>();

/**
 * The map of `doc`, and the text it writes. The editor's own document writes
 * the closing spaces of the textblock the completion list holds
 * (`completionHeld`), so the host sees a space typed at a paragraph's end
 * while the list is asked for or open; every other document — the host's,
 * just parsed — writes as the save does.
 */
function pageMap(doc: Node): PositionMap {
    const meta = current as Current;
    const held = view !== undefined && doc === view.state.doc ? completionHeld(view) : null;
    const known = pageMaps.get(doc);
    if (known && known.meta === meta && known.held === held) {
        return known.map;
    }
    const map = createPositionMap({ doc, eol: meta.eol, tail: meta.tail }, { defaultWrap: meta.defaultWrap, keepTrailingSpace: held });
    pageMaps.set(doc, { meta, held, map });
    return map;
}

function serialize(doc: Node): string {
    return pageMap(doc).text;
}

/**
 * The text of the page as it is written: with the spaces beside emphasised
 * words it still owes and the addresses it has typed into followed, as while
 * a composition runs (`settledPage`).
 */
function pageText(shown: EditorView): string {
    return serialize(settledPage(shown.state).doc);
}

/**
 * The caret, reported to the host as a source position (`caret.ts`): behind
 * the pending edit, so the host reads it against the text it holds.
 */
const caretReporter = new CaretReporter({
    version: () => current?.version,
    seq: () => current?.seq,
    editPending: () => editTimer !== undefined || committingForSave,
    hostText: () => hostText,
    measure: () => {
        if (!view || !current) {
            return undefined;
        }
        const { doc, selection } = settledPage(view.state);
        const map = pageMap(doc);
        // A source box or a property's field is not a place in the text: no caret while one has the focus.
        if (inControl()) {
            return { text: map.text, caret: null };
        }
        return { text: map.text, caret: caretOf(selection, map), selection: selectionOf(selection, map) };
    },
    post,
});

/** Whether a node view's control has the focus — an open source box, the properties panel (`focusPlace.ts`) — which is no source caret. */
function inControl(): boolean {
    return view !== undefined && focusPlace(view).kind === 'control';
}

/** The document's uri, as the host wrote it on the page (`html.ts`): what the panel remembers its open state under. */
const documentKey = mount.dataset.documentUri ?? '';

/**
 * Send the document back now, if it differs from what the host holds — or, for
 * a save, always: the host saves once it has applied the edit, so the file on
 * disk holds the last keystroke (see `onSaveKeydown`). With `reparse` the host
 * posts the document back parsed afresh: the toolbar wrote a construct as
 * source, which only the host can classify and render. With `insert` (and
 * `reparse`), the edit carries another extension's blocks, which the host
 * checks before it writes them (`insertBlock`).
 */
function flush(save = false, reparse = false, insert?: InsertedBlocks): boolean {
    if (editTimer !== undefined) {
        clearTimeout(editTimer);
        editTimer = undefined;
    }
    pendingInStep = false;
    if (!view || !current) {
        return false;
    }
    reparse = reparse || reparseWanted;
    const text = pageText(view);
    const changes = text !== hostText;
    const posted = changes || save || reparse;
    if (changes) {
        // One more step in VS Code's history: the page's top step's (3A).
        timeline.sent();
    }
    if (posted) {
        reparseWanted = false;
        if (reparse) {
            askedParseOf = text;
        }
        hostText = text;
        post({
            type: 'edit',
            text,
            baseVersion: current.version,
            ...baseSeq(),
            ...(save ? { save: true as const } : {}),
            ...(reparse ? { reparse: true as const } : {}),
            ...(insert ? { insert } : {}),
        });
    }
    // Behind the edit, so the host looks the blocks up in this text.
    sendDeferredActions();
    // And the caret, which the host reads against it too.
    caretReporter.editSent(posted);
    return changes;
}

/**
 * The host's `map` request, answered from the page's own document: the page
 * owns the mapping, since only it holds the nodes the positions are in. The
 * pending edit goes first, so the answer is in the text the host holds by the
 * time it reads it, and carries the version the host checks it against.
 */
function answerMap(id: number, toSource: readonly number[] = [], toPage: readonly SourcePosition[] = []): void {
    if (!view || !current) {
        post({ type: 'mapped', id, baseVersion: -1, toSource: toSource.map(() => null), toPage: toPage.map(() => null) });
        return;
    }
    flush();
    const map = pageMap(view.state.doc);
    post({
        type: 'mapped',
        id,
        baseVersion: current.version,
        ...baseSeq(),
        toSource: toSource.map(pos => map.sourcePositionOf(pos)),
        toPage: toPage.map(position => map.pagePositionOf(position)),
    });
}

/** The `seq` of the document the page holds, for what it writes or reports against it (`edit`, `history`, `mapped`, `caret`, `quickFixesFor`). */
function baseSeq(): { baseSeq?: number } {
    return current?.seq === undefined ? {} : { baseSeq: current.seq };
}

function scheduleFlush(): void {
    if (editTimer !== undefined) {
        clearTimeout(editTimer);
    }
    editTimer = setTimeout(flush, EDIT_DELAY_MS);
}

/**
 * The 0-based line the top-level node holding `pos` starts on, in the text the
 * page would write (`pageMap`): read from the layout that places it, so a seam
 * the layout widened moves it as it moves the text.
 */
function lineAt(pos: number): number {
    if (!view || !current) {
        return 0;
    }
    const doc = view.state.doc;
    return pageMap(doc).blockLine(doc.resolve(Math.min(pos, doc.content.size)).index(0));
}

/** Where each image's `src` is loaded from, as the host resolves it (`images.ts`). */
const imageSources = new ImageSources(
    (requestId, srcs) => post({ type: 'resolveImages', requestId, srcs }),
    () => mount,
);

const port: EditorPort = {
    showImages: container => showImagesIn(container, imageSources),
    // A fragment of this document goes to the host too, which names a heading
    // by the preview's rule (`fragmentLine`) and answers with `revealAnchor`;
    // behind the pending edit, so the host reads the text the page holds.
    openLink: href => {
        flush();
        post({ type: 'openLink', href });
    },
    requestRender: src => {
        const requestId = ++renderSeq;
        pendingRenders.set(requestId, src);
        post({ type: 'render', requestId, src });
    },
    eol: () => current?.eol ?? '\n',
    commitRawSource: (pos, src) => {
        if (!view) {
            return;
        }
        const node = view.state.doc.nodeAt(pos);
        if (!node || node.type !== editorSchema.nodes.raw_block) {
            return;
        }
        // Edit source is the way to change a source block: not refused (`sourceBlock.ts`).
        if (src === '') {
            view.dispatch(view.state.tr.delete(pos, pos + node.nodeSize).setMeta(SOURCE_VERB_META, true));
            return;
        }
        // The old rendering stays until the host's arrives, so the block does
        // not flash empty; `html` is not written to the file.
        view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, src }).setMeta(SOURCE_VERB_META, true));
        port.requestRender(src);
        // What the source now says may not be a source block any more — the
        // markers of a sidenote deleted, a paragraph is left — and only the
        // host's parse can tell. The edit asks for it (`reparse`), and the
        // re-sync puts in whatever the block now is. Sent at once, unless a
        // save is committing: its own edit then carries the request.
        reparseWanted = true;
        if (!committingForSave) {
            flush();
        }
    },
    trackSourceEditor: editor => {
        openSourceEditors.add(editor);
        return () => {
            openSourceEditors.delete(editor);
        };
    },
    takingHostDocument: () => takingHostDocument,
    enteringReview: () => enteringReview,
    sourceChangedOutside: change => {
        closedByChange.push(change);
    },
    takingOwnParse: () => takingOwnParse,
    sourceParsed: change => {
        closedByParse.push(change);
    },
    commitFrontMatter: (pos, src, reparse) => {
        if (!view) {
            return;
        }
        // A field left for the text commits on a timer, after the click that left it.
        readUnreadClick(view);
        const node = view.state.doc.nodeAt(pos);
        if (!node || node.type !== editorSchema.nodes.front_matter || node.attrs.src === src) {
            return;
        }
        // One step, one undo — its own, never merged with an edit made just
        // before it (`closeHistory`), so "Removed key — Ctrl+Z" undoes exactly
        // the removal. The serializer writes `src` as it stands, so the host
        // receives exactly the lines the panel changed.
        view.dispatch(closeHistory(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, src })));
        // The YAML box wrote a line that ends the front matter (#54): only the host's parse shows what follows
        // as the blocks it is, and closes a box a save left open over the shortened YAML before anything else
        // comes. Asked as a source block's commit asks it: at once, or in the save's edit. Only then: each
        // parse is a round trip, and typing made right after leaving the box waits for it (`keepGoneOn`).
        if (reparse) {
            reparseWanted = true;
            if (!committingForSave) {
                flush();
            }
        }
    },
    history: kind => (view ? historyCommands[kind](view.state, view.dispatch, view) : false),
    hint: (text, near) => {
        if (view) {
            showHint(view, text, 'neutral', near);
        }
    },
    changeHint: (text, near) => {
        if (view) {
            showChangeHint(view, text, near);
        }
    },
    documentKey: () => documentKey,
    readOnly: () => currentLock() !== null,
    refuseReadOnly: near => {
        const lock = currentLock();
        if (lock === null || !view) {
            return false;
        }
        refuseEdit(view, lock, near);
        return true;
    },
    leaveFrontMatter: () => {
        if (!view) {
            return;
        }
        const doc = view.state.doc;
        const first = doc.firstChild;
        const after = first && first.type === editorSchema.nodes.front_matter ? first.nodeSize : 0;
        view.focus();
        view.dispatch(view.state.tr.setSelection(Selection.near(doc.resolve(Math.min(after, doc.content.size)))).scrollIntoView());
    },
};

/**
 * Other extensions' code actions per top-level block, as the host last answered
 * for it. Keyed by the node: an edit to the block makes a new node, which is
 * asked about afresh. An answer is good for one `epoch` — until the next
 * document or lens refresh from the host, after which a diagnostic behind a
 * quick fix may have come or gone — and is shown while it is asked again.
 */
interface KnownActions {
    items: readonly CodeActionItem[];
    epoch: number;
    asking: boolean;
}

const knownActions = new WeakMap<Node, KnownActions>();
const pendingActions = new Map<number, { node: Node; epoch: number }>();
/** Blocks whose actions are asked once the page's pending edit has gone (`flush`). */
const deferredActions = new Set<Node>();
let actionSeq = 0;
let actionEpoch = 0;

/**
 * Ask the host for the actions of the top-level `node`, by its index now. The
 * host maps the index to lines in the text it holds, so while the page holds
 * another — an edit waiting in the delay, a change this very transaction made,
 * a save committing its source boxes — the question waits for the edit that
 * carries it. Not sent from here by flushing: this runs while the toolbar
 * redraws, inside a transaction a save may be in the middle of.
 */
function askActions(node: Node): void {
    if (!view || !current) {
        return;
    }
    if (editTimer !== undefined || committingForSave || pageText(view) !== hostText) {
        deferredActions.add(node);
        return;
    }
    sendActionsFor(node);
}

function sendActionsFor(node: Node): void {
    if (!view) {
        return;
    }
    const doc = view.state.doc;
    let blockIndex = -1;
    doc.forEach((child, _offset, i) => {
        if (child === node) {
            blockIndex = i;
        }
    });
    if (blockIndex < 0) {
        // Edited or gone since: the node now there is asked about when its bar shows.
        return;
    }
    const requestId = ++actionSeq;
    pendingActions.set(requestId, { node, epoch: actionEpoch });
    post({ type: 'actionsFor', requestId, blockIndex, blocks: doc.childCount });
}

function sendDeferredActions(): void {
    const nodes = [...deferredActions];
    deferredActions.clear();
    nodes.forEach(sendActionsFor);
}

/** A meta that only makes the plugin views look again: the object toolbar redraws with the answer. */
const ACTIONS_ARRIVED_META = 'mepActionsArrived';

function codeActionsAt(pos: number): readonly CodeActionItem[] {
    if (!view) {
        return [];
    }
    const doc = view.state.doc;
    if (pos < 0 || pos >= doc.content.size || doc.resolve(pos).depth !== 0) {
        return [];
    }
    const node = doc.child(doc.resolve(pos).index(0));
    const known = knownActions.get(node);
    if (!known || (known.epoch !== actionEpoch && !known.asking)) {
        knownActions.set(node, { items: known?.items ?? [], epoch: actionEpoch, asking: true });
        askActions(node);
    }
    return known?.items ?? [];
}

/**
 * Run another extension's lens or code action, after the edit still waiting in
 * the delay: the host queues the run behind it. Posted at once, the run could
 * write to the document before the typed text arrived, and the host would then
 * refuse that text as computed against a document that has moved on.
 *
 * Refused while the changes are shown, with the lock's words, under the lens
 * pressed: nobody can tell a command that writes the file from one that only
 * goes somewhere. A document that is read-only anyway keeps them (#190): VS
 * Code refuses what they would write there.
 */
function runBehindEdit(message: Extract<WebviewMessage, { type: 'runLens' | 'runAction' | 'runHoverCommand' }>): void {
    const lock = currentLock();
    if (view && lock !== null && reviewKey.getState(view.state)) {
        const lens = message.type === 'runLens' ? view.dom.querySelector(`[data-lens="${CSS.escape(message.id)}"]`) : null;
        refuseEdit(view, lock, lens ?? undefined);
        return;
    }
    flush();
    post(message);
}

/**
 * Every answer the page holds may be out of date: asked again when its bar
 * shows, the bar shown now redrawn so it asks. With `refused`, a chosen action
 * was not applied because the text changed since it was offered.
 */
function invalidateActions(refused: string | undefined): void {
    actionEpoch++;
    if (!view) {
        return;
    }
    view.dispatch(view.state.tr.setMeta(ACTIONS_ARRIVED_META, true).setMeta('addToHistory', false));
    if (refused !== undefined) {
        showHint(view, `Not applied: "${refused}" — the text changed after it was offered. Choose it again.`, 'refusal');
    }
}

function applyActions(requestId: number, items: CodeActionItem[]): void {
    const asked = pendingActions.get(requestId);
    pendingActions.delete(requestId);
    if (!asked || !view) {
        return;
    }
    knownActions.set(asked.node, { items, epoch: asked.epoch, asking: false });
    view.dispatch(view.state.tr.setMeta(ACTIONS_ARRIVED_META, true).setMeta('addToHistory', false));
}

/** Whether any extension offers includes for the document shown: the `document` message's `includes`. */
let includesOffered = false;
let includeSeq = 0;
/** The include picks asked of the host: for each, the expansion whose directive the line replaces, `null` for a new one. */
const pendingIncludes = new Map<number, Node | null>();

/**
 * Ask the host for an include line: VS Code's QuickPick, filled with what the
 * extensions that resolve includes offer, takes the choice, so the page draws
 * nothing of its own. With `replaceAt`, the line is for the expansion there
 * (**Change snippet…**), remembered by its node: a document from the host
 * meanwhile keeps an untouched block's node, and one it changed is not
 * replaced by a line chosen for what it was. The pending edit goes first, as
 * before a lens runs, so the host asks the providers about the page's text.
 */
function pickInclude(replaceAt: number | null): void {
    if (!view) {
        return;
    }
    let target: Node | null = null;
    let blockIndex: number | undefined;
    if (replaceAt !== null) {
        const doc = view.state.doc;
        target = replaceAt >= 0 && replaceAt < doc.content.size ? doc.nodeAt(replaceAt) : null;
        if (target === null || target.type !== editorSchema.nodes.injected_block || doc.resolve(replaceAt).depth !== 0) {
            return;
        }
        blockIndex = doc.resolve(replaceAt).index(0);
    }
    flush();
    const requestId = ++includeSeq;
    pendingIncludes.set(requestId, target);
    post({ type: 'pickInclude', requestId, ...(blockIndex !== undefined ? { replace: { blockIndex } } : {}) });
}

/**
 * The host's answer to `pickInclude`: the chosen line inserted after the
 * block the selection is in, or put in place of the expansion's directive,
 * and sent with `reparse` — only the host's parser, which has the providing
 * extension's plugin, can tell what the line expands to. Nothing happens for
 * a dismissed pick but the focus coming back.
 */
function applyInclude(requestId: number, insert: string | undefined): void {
    if (!pendingIncludes.has(requestId)) {
        return;
    }
    const target = pendingIncludes.get(requestId) ?? null;
    pendingIncludes.delete(requestId);
    if (!view || !current) {
        return;
    }
    view.focus();
    if (insert === undefined) {
        return;
    }
    if (target === null) {
        view.dispatch(insertLineTransaction(view.state, insert, current.eol).tr);
    } else {
        let pos = -1;
        view.state.doc.forEach((child, offset) => {
            if (child === target) {
                pos = offset;
            }
        });
        const tr = pos < 0 ? null : changeIncludeTransaction(view.state, pos, insert);
        if (tr === null) {
            showHint(view, 'Snippet not changed — the block changed meanwhile. Choose again.', 'refusal');
            return;
        }
        view.dispatch(tr);
    }
    flush(false, true);
}

/**
 * A block another extension inserted (`insertBlock` `requestId`) whose parse
 * the host has not shown yet: where its source block starts and ends and the
 * selection before the insertion, mapped through every change the page makes
 * meanwhile, and whether the page takes the keyboard once it shows. The
 * source block is not in the page's history: the host may still refuse it
 * (`takeIntoHistory`). `around`: the blocks on either side as they stood
 * before the insertion, which changed their `src` or `gap`.
 */
let insertedBlock: {
    requestId: number;
    start: number;
    end: number;
    around: Around;
    selectionBefore: SelectionBookmark;
    focus: boolean;
    /** The text the insertion's edit carried. */
    sent: string;
} | undefined;

/**
 * The top-level blocks before and after an insertion's place; `null` where
 * there is none. `before` and `after` as they stood before it, whose `src`
 * and `gap` an undo gives back; `seenBefore` and `seenAfter` as the insertion
 * left them — a last block's `src` with the line ending it gained — which the
 * host's parse of them must match for the insertion to become a history step.
 */
interface Around {
    before: Node | null;
    after: Node | null;
    seenBefore: Node | null;
    seenAfter: Node | null;
}

/**
 * The selection from before blocks the host refused (`insertBlockRefused`),
 * put back once its parse without them is shown: the caret stays where it
 * was, and for `not-separate` the page says why there.
 */
let selectionBeforeRefused: RefusedInsertion | undefined;

/** An insertion the host refused, until its parse without the blocks is shown: see `selectionBeforeRefused`; `sent`, the text the insertion's edit carried. */
interface RefusedInsertion {
    bookmark: SelectionBookmark;
    say: boolean;
    sent: string;
}

/** Why the page took no block another extension inserted, where the host's parse would have read it into what is around it. */
const NOT_SEPARATE_HINT = 'Block not inserted — it would not stand on its own here (for example, an open code fence would take it in).';

/** Typing made while a block another extension inserted was on its way, and the host refused the block: neither reached the file (Daniel 2026-12-07). */
const TYPING_LOST_WITH_REFUSED = 'Your last typing wasn\'t kept — a block another extension inserted was refused at the same moment.';

/**
 * The `insertBlock` requests this page has answered, or that the host withdrew
 * before the page saw them (`insertBlockCancel`), by id: each is answered once,
 * and a withdrawn one is never written.
 */
const answeredInserts = new Set<number>();

/**
 * The host's `insertBlock`: the open source boxes committed first (their
 * text is a history step before the block's, as a save commits them), the
 * blocks written after the block the selection ends in
 * (`insertBlockTransaction`, one history step) and sent at once with
 * `reparse` — in one edit with whatever typing still waits in the delay, so
 * no keystroke is lost to it — then `blockInserted`, which the host takes
 * behind that edit. The edit says where the blocks are and what the text is
 * without them (`InsertedBlocks`): the host writes them only where they stand
 * alone in its parse, else the text without them (`insertBlockRefused`).
 * Answered without the block when the page shows no document, a raw block's
 * source box holds text not yet applied (`source-open`: nothing is
 * committed, the box stays as it is), or the block was not taken; a request
 * the host withdrew already is not written and not answered again. The caret
 * is put after the blocks once the host's parse shows them (`showDocument`).
 */
function insertBlock(msg: Extract<HostMessage, { type: 'insertBlock' }>): void {
    if (answeredInserts.has(msg.requestId)) {
        return;
    }
    answeredInserts.add(msg.requestId);
    const refuse = (reason: InsertRefusal) => post({ type: 'blockInserted', requestId: msg.requestId, inserted: false, reason });
    if (!view || !current) {
        refuse('no-document');
        return;
    }
    // Typed in a box and not applied: committed from outside, the text might leave a code fence open that takes
    // the block in, and the box would stay open over what the host's parse made of it. The person applies it first.
    const typedIn = [...openSourceEditors].find(editor => editor.holdsUnapplied?.() === true);
    if (typedIn !== undefined) {
        // Said under the box's block, never over the box or its Apply and Cancel.
        const pos = typedIn.position?.();
        const near = pos === undefined ? null : view.nodeDOM(pos);
        showRefusal(view, `Block not inserted — this source has changes not applied. Apply them (${applyKey()}) or cancel (Esc), then insert again.`,
            { at: 'caret', near: near instanceof Element ? near : undefined });
        refuse('source-open');
        return;
    }
    // A box open meanwhile — nothing typed in it, or the properties' — is committed now, in the edit below: the
    // focus leaving it would commit it after the block.
    commitForSending();
    const before = view.state.doc;
    const selectionBefore = view.state.selection.getBookmark();
    // The text without the blocks, as the edit below would carry it: what the host writes should they not stand alone.
    const withoutBlocks = pageText(view);
    const inserted = insertBlockTransaction(view.state, msg.src, current.eol);
    if (inserted !== null) {
        // Out of the history until the host's parse shows the blocks standing alone (`takeIntoHistory`): a refused
        // insertion leaves no step behind for Ctrl+Z.
        view.dispatch(inserted.tr.setMeta('addToHistory', false));
    }
    const withBlocks = pageText(view);
    const without = minimalReplacement(withBlocks, withoutBlocks);
    if (inserted === null || view.state.doc === before || without === null) {
        flush();
        refuse('refused');
        return;
    }
    const at = before.resolve(inserted.pos).index(0);
    // As written, and so as the host's parse will have it.
    const now = settledPage(view.state).doc;
    insertedBlock = {
        requestId: msg.requestId,
        start: inserted.pos,
        end: inserted.end,
        around: {
            before: at > 0 ? before.child(at - 1) : null,
            after: at < before.childCount ? before.child(at) : null,
            seenBefore: at > 0 ? now.child(at - 1) : null,
            seenAfter: at + 1 < now.childCount ? now.child(at + 1) : null,
        },
        selectionBefore: selectionBefore.map(inserted.tr.mapping),
        focus: msg.focus,
        sent: withBlocks,
    };
    flush(false, true, {
        requestId: msg.requestId,
        page: now.toJSON() as Record<string, unknown>,
        index: view.state.doc.resolve(inserted.pos).index(0),
        without,
    });
    post({ type: 'blockInserted', requestId: msg.requestId, inserted: true });
}

/**
 * The host did not write the blocks `insertBlock` `requestId` inserted: they
 * do not stand alone in its parse. Its parse of the text without them comes
 * right behind and takes the source block out; the selection from before the
 * insertion is put back then, and the page does not take the keyboard.
 */
function insertRefused(requestId: number, reason: 'not-separate' | 'error-state'): void {
    if (insertedBlock?.requestId === requestId) {
        selectionBeforeRefused = { bookmark: insertedBlock.selectionBefore, say: reason === 'not-separate', sent: insertedBlock.sent };
        insertedBlock = undefined;
    }
}

/**
 * The host withdrew `insertBlock` `requestId` after waiting for it. Answered
 * already: nothing — that answer is on its way and counts. Not seen yet (a
 * page loaded again since): answered `cancelled`, and never written.
 */
function cancelInsert(requestId: number): void {
    if (answeredInserts.has(requestId)) {
        return;
    }
    answeredInserts.add(requestId);
    post({ type: 'blockInserted', requestId, inserted: false, reason: 'cancelled' });
}

/**
 * The blocks another extension inserted — top-level blocks `index` to
 * `index + count` of the page, now that the host's parse of them is shown —
 * made a step of the history: taken out outside it, the blocks `around` them
 * given back the `src` and `gap` they had before the insertion, and all of it
 * done again as one step of its own. Ctrl+Z takes that step: the blocks out,
 * the file's bytes as they were (no blank line left before a block that stood
 * tight, no line break after a last line that had none), and Ctrl+Y puts it
 * back. Their source block went in outside the history, as the host might have
 * refused it. Also when they are all the document holds (an empty file): taken
 * out, it is empty for a moment, as the schema lets a document be. Not done —
 * the insertion left out of the history — when a block around them is no
 * longer the one the insertion left there (`Around.seenBefore`,
 * `seenAfter`).
 */
function takeIntoHistory(target: EditorView, index: number, count: number, around: Around): void {
    const doc = target.state.doc;
    const prev = index > 0 ? doc.child(index - 1) : null;
    const next = index + count < doc.childCount ? doc.child(index + count) : null;
    const same = (was: Node | null, now: Node | null) => (was === null ? now === null : now !== null && sameContent(was, now));
    // Against the blocks as the insertion left them, not as they stood before it: it gave a last block its line
    // ending, and a source block's `src` is what it holds (`sameContent`).
    if (count < 1 || index + count > doc.childCount || !same(around.seenBefore, prev) || !same(around.seenAfter, next)) {
        return;
    }
    let from = 0;
    for (let i = 0; i < index; i++) {
        from += doc.child(i).nodeSize;
    }
    let to = from;
    for (let i = index; i < index + count; i++) {
        to += doc.child(i).nodeSize;
    }
    const blocks = doc.slice(from, to).content;
    const markup = (tr: Transaction, pos: number, node: Node | null) => {
        const there = tr.doc.nodeAt(pos);
        if (node !== null && there !== null && !there.sameMarkup(node)) {
            tr.setNodeMarkup(pos, node.type, node.attrs, node.marks);
        }
        return tr;
    };
    const prevAt = prev === null ? -1 : from - prev.nodeSize;
    const out = target.state.tr;
    markup(out, to, around.after);
    if (prev !== null) {
        markup(out, prevAt, around.before);
    }
    target.dispatch(out.delete(from, to).setMeta('addToHistory', false).setMeta(PRESERVE_SOURCE_META, true));
    const back = target.state.tr.insert(from, blocks);
    markup(back, to, next);
    if (prev !== null) {
        markup(back, prevAt, prev);
    }
    target.dispatch(closeHistory(back).setMeta(PRESERVE_SOURCE_META, true));
    // Its edit went before it was a step (`insertBlock`): VS Code holds it as one.
    timeline.topSent(1);
}

/**
 * Where the host's parse put the blocks another extension inserted as the
 * source block `[start, end)` of `page`, in `shown` (that parse, re-synced):
 * when the re-sync replaced that source block and nothing else
 * (`insertionStandsAlone`), the run of `shown`'s top-level blocks in its
 * place, from `index`; else `null`.
 */
function parsedBlocks(page: Node, start: number, end: number, shown: Node): { index: number; count: number } | null {
    const $start = page.resolve(Math.min(start, page.content.size));
    const index = $start.index(0);
    if ($start.depth !== 0 || index >= page.childCount || start + page.child(index).nodeSize !== end
        || !insertionStandsAlone(page, index, shown)) {
        return null;
    }
    return { index, count: shown.childCount - page.childCount + 1 };
}

/**
 * The caret right after the blocks another extension inserted, now that the
 * host's parse of them is shown — `end`, mapped through that re-sync — and
 * brought into view; with `focus`, the page takes the keyboard. Not a step of
 * the history, and it closes the insertion's: typing next is undone on its own.
 */
function placeAfterInserted(target: EditorView, end: number, focus: boolean): void {
    const doc = target.state.doc;
    const tr = target.state.tr.setSelection(Selection.near(doc.resolve(Math.min(end, doc.content.size)), 1));
    target.dispatch(closeHistory(tr).setMeta('addToHistory', false).scrollIntoView());
    if (focus) {
        target.focus();
    }
}

// ---------------------------------------------------------------------------
// Links and images: the host completes, chooses, relativizes and saves
// ---------------------------------------------------------------------------

let linkSeq = 0;
/** The completions asked of the host, by request: an answer to none of them is dropped. */
const pendingLinkChoices = new Map<number, (items: LinkChoice[]) => void>();
let fileSeq = 0;
/** The files asked of the host (the open dialog, a drop, a pasted bitmap), by request, with what to do with the answer. */
const pendingFiles = new Map<number, (files: LinkedFile[]) => void>();

/**
 * Completions for a link's field. A `#` query names this document's headings,
 * which the host reads from its text: the pending edit goes first, so a
 * heading typed a moment ago is among them.
 */
function linkChoices(query: string, images: boolean): Promise<LinkChoice[]> {
    if (!view) {
        return Promise.resolve([]);
    }
    if (query.includes('#')) {
        flush();
    }
    const requestId = ++linkSeq;
    return new Promise(resolve => {
        pendingLinkChoices.set(requestId, resolve);
        post({ type: 'linkChoices', requestId, query, ...(images ? { images: true as const } : {}) });
    });
}

function applyLinkChoices(requestId: number, items: LinkChoice[]): void {
    const resolve = pendingLinkChoices.get(requestId);
    pendingLinkChoices.delete(requestId);
    resolve?.(items);
}

/** Ask the host for files (`pickImage`, `insertFiles`); `chosen` gets the answer while the page still shows a document. */
function askFiles(message: { type: 'pickImage' } | { type: 'insertFiles'; uris: string[] }, chosen: (files: LinkedFile[]) => void): void {
    if (!view) {
        return;
    }
    const requestId = ++fileSeq;
    pendingFiles.set(requestId, chosen);
    post({ ...message, requestId });
}

function applyFiles(requestId: number, files: LinkedFile[]): void {
    const chosen = pendingFiles.get(requestId);
    pendingFiles.delete(requestId);
    if (chosen && view) {
        chosen(files);
    }
}

/**
 * Dropped or pasted files, as the host linked or saved them, at the selection
 * as it is when the answer comes; a refusal is said in the gesture's terms.
 */
function insertLinkedFiles(files: readonly LinkedFile[], gesture: FileGesture): void {
    if (!view || files.length === 0) {
        return;
    }
    const tr = insertFilesTransaction(view.state, files);
    if (tr === null) {
        showHint(view, insertLockReason(view.state, gesture === 'drop' ? DROP_LOCK : IMAGE_LOCK) ?? IMAGE_PLACE_REFUSAL, 'refusal');
        return;
    }
    // A single image is selected by the transaction, for **Insert → Image…**'s alt field; here the caret goes after it.
    view.dispatch(tr.setSelection(TextSelection.create(tr.doc, tr.selection.to)));
    view.focus();
}

/** A pasted or dropped bitmap: the host saves a copy beside the document and answers with it as the page inserts it. */
function saveBitmap(file: File, gesture: FileGesture): void {
    if (!view) {
        return;
    }
    const requestId = ++fileSeq;
    pendingFiles.set(requestId, files => insertLinkedFiles(files, gesture));
    readBase64(file).then(bytes => {
        if (pendingFiles.has(requestId)) {
            post({ type: 'saveImage', requestId, bytes, suggestedName: file.name || 'image.png' });
        }
    }, () => {
        pendingFiles.delete(requestId);
        if (view) {
            showHint(view, 'Couldn\'t read this image — try the file itself (drag it from the Explorer view).', 'refusal');
        }
    });
}

/** Put the caret where a file was dropped, so the answer goes in there. */
function placeDrop(target: EditorView, event: DragEvent): void {
    const at = target.posAtCoords({ left: event.clientX, top: event.clientY });
    if (at) {
        target.dispatch(target.state.tr.setSelection(Selection.near(target.state.doc.resolve(at.pos))).setMeta('addToHistory', false));
    }
}

/** The element of the document, or of `within`, with the id `id` — decoded already, as the host sends it. */
function elementWithId(id: string, within: Element = mount): HTMLElement | null {
    const target = id === '' ? null : within.querySelector(`[id="${CSS.escape(id)}"]`);
    return target instanceof HTMLElement ? target : null;
}

/**
 * Bring the element a followed link's fragment names into view and put the
 * caret there (`revealAnchor`): the top-level block the host's line starts
 * in. The host resolved the fragment against the document's text by the
 * preview's rule (`fragmentLine`), the one place that rule lives, so the page
 * does not look for a heading's `anchor` of its own: the first heading the
 * browser finds may be one that carries a slug. Without a line (a fragment no
 * heading carries) the page's element with that id, such as a footnote's, is
 * scrolled to. Blocks' start lines only grow, so the block is found by
 * bisection over `lineAt`, which reads each block's start from the layout.
 *
 * A heading inside a block (a blockquote, an admonition, a `:::` container)
 * comes with its own line, but the page knows the lines of top-level blocks
 * only, so that line names the block. The host sends the heading's explicit
 * id as `anchor`, so the element with that id inside the block is brought
 * into view and the caret put in it; a nested heading without one lands on
 * the block's start.
 */
function revealAnchor(anchor: string, line: number | null): void {
    if (!view) {
        return;
    }
    if (line === null) {
        elementWithId(anchor)?.scrollIntoView({ block: 'start' });
        return;
    }
    const doc = view.state.doc;
    const offsets: number[] = [];
    doc.forEach((_child, offset) => offsets.push(offset));
    let index = -1;
    if (offsets.length > 0) {
        let low = 0;
        let high = offsets.length - 1;
        while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            if (lineAt(offsets[mid]) <= line) {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        index = low;
    }
    if (index < 0) {
        return;
    }
    const node = doc.child(index);
    const offset = offsets[index];
    const dom = view.nodeDOM(offset);
    const nested = dom instanceof HTMLElement && !node.isTextblock ? elementWithId(anchor, dom) : null;
    let selection = node.isTextblock
        ? TextSelection.create(doc, offset + 1)
        : node.isAtom ? NodeSelection.create(doc, offset) : Selection.near(doc.resolve(offset + 1));
    if (nested && !node.isAtom) {
        // A rendered block is one atom; inside an editable one the caret goes into the heading.
        selection = Selection.near(doc.resolve(view.posAtDOM(nested, 0)));
    }
    view.focus();
    view.dispatch(view.state.tr.setSelection(selection).setMeta('addToHistory', false));
    const target = nested ?? dom;
    if (target instanceof HTMLElement) {
        target.scrollIntoView({ block: 'start' });
    }
}

/** Put every open raw-source textarea's text into the document, so the next flush carries it. */
function commitOpenSources(): void {
    for (const editor of [...openSourceEditors]) {
        editor.commitSource();
    }
}

/**
 * Commit the open source boxes as a save does (`onSaveKeydown`): their text
 * goes into the document, and the edit that carries it is the one the caller
 * sends next, not one of their own.
 */
function commitForSending(): void {
    committingForSave = true;
    try {
        commitOpenSources();
    } finally {
        committingForSave = false;
    }
}

/** The format of an export the page asked for that runs: from the press until the host's `exportDone`. One at a time. */
let exporting: ExportFormatName | null = null;

/**
 * **Export** in the toolbar: what the open boxes hold committed and the
 * pending edit sent, as before a save, then the request — which the host
 * starts behind that edit, so the export holds at least what the page showed
 * at the press (the `export` message says what more it may hold). Export is
 * busy until the host's `exportDone`.
 */
function exportDocument(format: ExportFormatName): void {
    if (!view || exporting !== null) {
        return;
    }
    commitForSending();
    flush();
    post({ type: 'export', format });
    setExporting(format);
}

/**
 * The host's `exportDone`. `busy`: another export runs, and Export keeps
 * showing it. Otherwise Export is offered again; with `refused` nothing was
 * exported — the host knows no such format — and the page says so where the
 * caret is.
 */
function exportFinished(msg: Extract<HostMessage, { type: 'exportDone' }>): void {
    if (msg.outcome === 'busy') {
        // Export shows the format that runs, which the host names — not the one the page asked for meanwhile.
        setExporting(msg.format);
        return;
    }
    setExporting(null);
    if (msg.outcome === 'refused' && view) {
        showHint(view, 'Not exported — this format isn\'t available. Choose one from Export.', 'refusal');
    }
}

/** Which export runs, if any, and the toolbar's Export face drawn for it. */
function setExporting(running: ExportFormatName | null): void {
    exporting = running;
    if (view) {
        refreshToolbar(view);
    }
}

/** Put a rendering on every raw block that still has the source it was made from. */
function applyRendered(requestId: number, html: string): void {
    const src = pendingRenders.get(requestId);
    pendingRenders.delete(requestId);
    if (src === undefined || !view) {
        return;
    }
    const tr = view.state.tr;
    view.state.doc.forEach((child, offset) => {
        if (child.type === editorSchema.nodes.raw_block && child.attrs.src === src && child.attrs.html !== html) {
            tr.setNodeMarkup(offset, undefined, { ...child.attrs, html });
        }
    });
    if (tr.docChanged) {
        // A rendering is not a step the person took, so undo skips it.
        view.dispatch(tr.setMeta('addToHistory', false));
    }
}

/* eslint-disable @typescript-eslint/naming-convention -- keyed by the schema's node names, which ProseMirror spells in snake_case */
const nodeViews: Record<string, NodeViewConstructor> = {
    raw_block: (node, _view, getPos) => new RawBlockView(node, getPos, port),
    injected_block: node => new InjectedBlockView(node, port),
    inline_atom: node => new InlineAtomView(node, port),
    front_matter: (node, _view, getPos) => new PropertiesView(node, getPos, port),
    heading: node => new HeadingView(node),
    image: node => new ImageView(node, imageSources),
};
/* eslint-enable @typescript-eslint/naming-convention */

const sourceContext = () => ({
    eol: current?.eol ?? '\n',
    defaultWrap: current?.defaultWrap ?? 90,
    documentText: view ? pageText(view) : '',
});

/** VS Code's `editor.acceptSuggestionOnEnter` for Markdown, as the host last posted it (`completionSettings`); its default until then. */
let acceptOnEnter: AcceptOnEnter = 'on';

/** VS Code's `editor.find.seedSearchStringFromSelection`, as the host last posted it (`findSettings`); its default until then. */
let findSeed: SeedMode = 'always';

/** The rendered text of a source block or injected content, by its HTML: what the find bar searches in it (`find.ts`). */
const atomTexts = new Map<string, string>();

function atomText(node: Node): string {
    const html = typeof node.attrs.html === 'string' ? node.attrs.html : '';
    // A source block with no rendering shows its source (`RawBlockView`): that is what is read.
    if (html === '' && node.type === editorSchema.nodes.raw_block) {
        return typeof node.attrs.src === 'string' ? node.attrs.src : '';
    }
    let text = atomTexts.get(html);
    if (text === undefined) {
        const holder = document.createElement('template');
        holder.innerHTML = html;
        holder.content.querySelectorAll('script, style, template').forEach(el => el.remove());
        text = holder.content.textContent ?? '';
        if (atomTexts.size >= 500) {
            atomTexts.clear();
        }
        atomTexts.set(html, text);
    }
    return text;
}

/**
 * What completion and the pointer's card need from the page: the version of
 * the document shown, the pending edit sent first — every question they ask is
 * in the text the host holds — and the one position map of the state.
 */
const languagePort = {
    version: () => current?.version,
    seq: () => current?.seq,
    flush: () => flush(),
    map: () => (view && current ? pageMap(view.state.doc) : undefined),
    post,
    acceptOnEnter: () => acceptOnEnter,
    textChanged: () => flush(),
    textOf: (doc: Node) => serialize(doc),
};

/**
 * The document's diagnostics, drawn while the page holds the text the host
 * read them against: its own text, no edit waiting. A page ahead of the host
 * keeps its marks, mapped through its edits; the host sends afresh once the
 * edit has landed.
 */
function showDiagnostics(version: number, items: Extract<HostMessage, { type: 'diagnostics' }>['items']): void {
    if (!view || !current || version !== current.version) {
        return;
    }
    if (editTimer !== undefined || committingForSave || pageText(view) !== hostText) {
        return;
    }
    view.dispatch(setDiagnosticsTransaction(view.state, pageMap(view.state.doc), items));
}

/**
 * Ctrl+Z (`undo`) or Ctrl+Y (`redo`) in the page, one timeline with VS Code's
 * (3A, `timeline.ts`): the latest change, whoever made it.
 *
 * The change waiting in the delay goes first — it is part of the page's top
 * step, and counted with it. Then, with a step of the page's own on top, the
 * page takes it back as it always has (the caret and the selection where they
 * were, typing grouped), and the host runs VS Code's undo as often as that
 * step reached it in edits (`history` with the page's text); a step that
 * never reached it is sent as an edit, or nothing. A step whose change the
 * re-sync replaced no longer applies: the page's history drops it, and VS
 * Code takes it. Otherwise the step is VS Code's — another writer's change,
 * or one of the page's below one — and the host runs it; its result comes as
 * a document (`showDocument`, `history`). Always handled, so the key never
 * reaches VS Code, whose forwarded key goes to the webview, not the document.
 * A read-only page has nothing to undo.
 */
function takeHistory(kind: HistoryKind): boolean {
    if (!view || !current || currentLock() !== null) {
        return true;
    }
    flush();
    const shown = view;
    const command = kind === 'undo' ? undo : redo;
    // A dead step takes the next one, as far as the page's history goes.
    for (let left = 100; left > 0; left--) {
        const plan = kind === 'undo' ? timeline.undoPlan(undoDepth(shown.state)) : timeline.redoPlan(redoDepth(shown.state));
        if (plan.by === 'host') {
            break;
        }
        let tr: Transaction | undefined;
        command(shown.state, t => {
            tr = t;
        });
        if (tr === undefined) {
            break;
        }
        if (!tr.docChanged) {
            // Its block was replaced since (the host's parse of the page's own text): dropped, the caret left where it is.
            shown.dispatch(tr.setSelection(shown.state.selection));
            timeline.dropped(kind);
            if (plan.steps > 0) {
                // VS Code's then, as many of its steps as the page's reached it in — no further than the text the
                // host held on the other side of it, should the count run high.
                post({ type: 'history', kind, steps: plan.steps, baseVersion: current.version, ...baseSeq(), ...(plan.target === undefined ? {} : { until: plan.target }) });
                return true;
            }
            continue;
        }
        // The host's text with the step, for a redo of it that may have to be VS Code's alone.
        const withStep = hostText;
        shown.dispatch(tr);
        if (kind === 'undo') {
            timeline.undid(withStep);
        } else {
            timeline.redid();
        }
        if (plan.steps === 0) {
            // VS Code never had it: sent as an edit, if it changes the host's text — and then it has.
            if (flush() && kind === 'redo') {
                timeline.topSent(1);
            }
            return true;
        }
        const text = pageText(shown);
        hostText = text;
        post({ type: 'history', kind, steps: plan.steps, baseVersion: current.version, ...baseSeq(), text });
        caretReporter.editSent(true);
        return true;
    }
    post({ type: 'history', kind, steps: 1, baseVersion: current.version, ...baseSeq() });
    return true;
}

/**
 * What undoes and redoes in the page — the keys, the browser's own undo
 * (`beforeinput`), the properties panel: one place for all of them.
 */
const historyCommands: HistoryCommands = {
    undo: (_state, dispatch) => (dispatch ? takeHistory('undo') : true),
    redo: (_state, dispatch) => (dispatch ? takeHistory('redo') : true),
};

const plugins = [
    // First of all: on a read-only page typing, paste, drop and cut are refused before anything else sees them.
    readOnlyPlugin(currentLock),
    // First, before the editor's keymaps: while its list is open, Enter, Tab and the arrows are the list's.
    completionPlugin(languagePort),
    ...editorPlugins(undefined, historyCommands, () => currentLock() !== null),
    pendingRangePlugin(),
    linkClickPlugin(href => port.openLink(href)),
    toolbarPlugin({
        sourceContext,
        flushReparse: () => flush(false, true),
        requestRender: src => port.requestRender(src),
        includesOffered: () => includesOffered,
        pickInclude: () => pickInclude(null),
        linkChoices,
        pickImage: chosen => askFiles({ type: 'pickImage' }, chosen),
        exportDocument,
        exportSettings: () => post({ type: 'exportSettings' }),
        exporting: () => exporting,
        pageLock: currentLock,
        lockAction: id => {
            if (id === 'open-file') {
                post({ type: 'openFile' });
            } else if (id === 'hide-changes') {
                endReview();
            } else if (view) {
                stepReview(view, id === 'next-change' ? 1 : -1);
            }
        },
    }),
    objectToolbarPlugin({
        openSourceAt: pos => post({ type: 'openSource', line: lineAt(pos) }),
        openSnippet: path => post({ type: 'openSnippet', path }),
        openLink: href => port.openLink(href),
        sourceContext,
        flushReparse: () => flush(false, true),
        requestRender: src => port.requestRender(src),
        codeActionsAt,
        runCodeAction: id => runBehindEdit({ type: 'runAction', id }),
        lensesAt: pos => (view ? lensVerbsAt(view.state, pos) : []),
        runLens: id => runBehindEdit({ type: 'runLens', id }),
        includesOffered: () => includesOffered,
        pickInclude: pos => pickInclude(pos),
        linkChoices,
        readOnly: () => currentLock() !== null,
    }),
    lensPlugin(id => runBehindEdit({ type: 'runLens', id })),
    // After the toolbar, whose row holds the count.
    diagnosticsPlugin({
        statusSlot: toolbarStatusSlot,
        showProblems: () => post({ type: 'showProblems' }),
    }),
    hoverPlugin({
        ...languagePort,
        openLink: href => port.openLink(href),
        runAction: id => runBehindEdit({ type: 'runAction', id }),
        runCommand: id => runBehindEdit({ type: 'runHoverCommand', id }),
    }),
    fileDropPlugin({
        insertFiles: (uris, gesture) => askFiles({ type: 'insertFiles', uris }, files => insertLinkedFiles(files, gesture)),
        saveImage: saveBitmap,
    }, placeDrop),
    // The review's marks and bars (1B); before find, whose frames are drawn over them.
    reviewPlugin({ textOf: doc => serialize(doc), imageAddress: src => imageSources.display(src) }),
    // Last: its bar goes under the row, and Esc in the text closes it only when nothing inside the text took the key.
    findPlugin({ atomText, seedMode: () => findSeed }),
];

/** Room above the caret for the formatting row fixed at the top when ProseMirror scrolls the selection into view. */
const SCROLL_MARGIN = {
    top: 64,
    bottom: 8,
    left: 8,
    right: 8,
};

function dispatchTransaction(this: EditorView, tr: Transaction): void {
    // A read-only page takes no change of the document, from whatever made it; it says why at the caret.
    if (readOnlyRefuses(this, currentLock(), tr)) {
        return;
    }
    const next = this.state.apply(tr);
    const reviewWas = reviewKey.getState(this.state);
    // A change of the page's own that starts a step of its history (3A): the step before goes first, as an edit
    // of its own, so each edit is one step's and an undo of the step can be VS Code's too. An undo or redo is none.
    const own = tr.docChanged && !isHistoryTransaction(tr);
    const startsStep = startsHistoryStep(this.state, next, tr);
    if (startsStep && pendingInStep) {
        flush();
    }
    const apply = () => this.updateState(next);
    // Only a change to a note or a sidebar can open or close the margin lane: typing elsewhere is not measured.
    if (tr.docChanged && touchesNote(tr)) {
        keepingLine(this, this.state.selection.head, tr.mapping, apply);
    } else {
        apply();
    }
    if (tr.docChanged) {
        if (insertedBlock !== undefined) {
            insertedBlock.start = tr.mapping.map(insertedBlock.start, 1);
            insertedBlock.end = tr.mapping.map(insertedBlock.end, -1);
            insertedBlock.selectionBefore = insertedBlock.selectionBefore.map(tr.mapping);
        }
        if (selectionBeforeRefused !== undefined) {
            selectionBeforeRefused.bookmark = selectionBeforeRefused.bookmark.map(tr.mapping);
        }
        if (startsStep) {
            // The host's text as the step starts — what VS Code's undo of its edits ends on.
            timeline.stepStarted(undoDepth(this.state), hostText);
        } else if (own) {
            // A change outside the history may still cut its oldest steps: they go here too. Undo and redo are `takeHistory`'s.
            timeline.kept(undoDepth(this.state));
        }
        if (own && tr.getMeta('addToHistory') !== false) {
            pendingInStep = true;
        }
        scheduleFlush();
    }
    if (tr.docChanged || tr.selectionSet) {
        caretReporter.selectionMoved();
    }
    // The review entered, stepped or left: its words in the row, and the page locked or not (`currentLock`).
    if (reviewKey.getState(this.state) !== reviewWas) {
        refreshLock();
    }
}

/**
 * The lock of the whole page, `null` while the page edits: composed of what
 * holds it (`lockOf`) — the document's `readOnly` (#190) and the review of
 * the diff (1B, `review.ts`) — and read by the transaction guard, the
 * formatting row, the object bars and the node views (`readOnly.ts`).
 */
function currentLock(): PageLock | null {
    return lockOf(readOnlyNow, view ? reviewSummary(view.state) : null, isMacPlatform());
}

/**
 * The page drawn for the lock that holds now (`currentLock`), when it is
 * another than the one it was drawn for. Two things, kept apart: a page that
 * turns locked, or writable again, is drawn anew (`lockToggled`); a lock that
 * only says other words — `Change 2 of 7` after `1 of 7`, the review shown
 * over a read-only version — redraws the row alone. Whether the page has just
 * become locked, which the caller says once (`announceLock`).
 */
function refreshLock(fromHost = false): boolean {
    const lock = currentLock();
    const key = lockKey(lock);
    if (key === lockDrawn) {
        return false;
    }
    const wasLocked = lockDrawn !== '';
    lockDrawn = key;
    if (wasLocked !== (lock !== null)) {
        lockToggled(lock !== null, fromHost);
    }
    if (view) {
        refreshToolbar(view);
    }
    return !wasLocked && lock !== null;
}

/**
 * The page turned locked (`locked`) or writable again: the class the
 * stylesheet hides the properties' buttons by, and the node views drawn anew
 * — the properties' fields and a source block read the lock as they are made.
 *
 * ProseMirror draws its node views anew only when one of their constructors
 * is another function than before (`changedNodeViews` compares them one by
 * one): a copy of the same record changes nothing, and a properties panel
 * already shown stayed typable on a page that had turned locked (its commit
 * was refused, nothing lost). Each constructor is wrapped afresh here, so the
 * toggle is a redraw — and only the toggle: new words of a lock are not.
 *
 * A source box open as a document from the host locks the page closes as for
 * a change from outside (`takingHostDocument`): the document's own handling
 * opens it again on its block where that block is unchanged, else puts what
 * was typed on the clipboard and says so — the redraw never drops it.
 */
function lockToggled(locked: boolean, fromHost: boolean): void {
    mount.classList.toggle('mep-read-only', locked);
    if (view) {
        const fresh: Record<string, NodeViewConstructor> = {};
        for (const [name, make] of Object.entries(nodeViews)) {
            fresh[name] = (...args) => make(...args);
        }
        const shown = view;
        takingHostDocument = fromHost;
        try {
            shown.setProps({ nodeViews: fresh });
        } finally {
            takingHostDocument = false;
        }
    }
}

/**
 * The lock a document comes with (`readOnly`, #190), taken before the
 * document is shown (`refreshLock`). Whether the page has just become locked.
 */
function takeLock(readOnly: ReadOnly | undefined): boolean {
    readOnlyNow = readOnly;
    return refreshLock(true);
}

/** A `review` come before the page's first document: entered once that is shown. */
let reviewWaiting: Extract<HostMessage, { type: 'review' }> | undefined;

/**
 * Show the changes against the host's `base` (1B, `review.ts`). A source box
 * holding text not applied refuses it, under its block — the box keeps its
 * text, the host hears `reviewEnded { refused }`; any other box, and the
 * properties' fields, are committed, and the pending edit sent, before the
 * page locks (sketch §3.5); a property still being added, which no commit takes,
 * goes to the clipboard, said (D1). The earlier version's text is written as the page
 * writes the document, so identical sides read as identical. A second
 * `review` replaces the base and starts at change 1.
 */
function startReview(msg: Extract<HostMessage, { type: 'review' }>): void {
    if (!view || !current) {
        reviewWaiting = msg;
        return;
    }
    const typedIn = [...openSourceEditors].find(editor => editor.holdsUnapplied?.() === true);
    if (typedIn !== undefined) {
        const pos = typedIn.position?.();
        const near = pos === undefined ? null : view.nodeDOM(pos);
        showRefusal(view, reviewSourceOpen(applyKey()), { at: 'caret', near: near instanceof Element ? near : undefined });
        post({ type: 'reviewEnded', refused: 'source-open' });
        return;
    }
    commitForSending();
    flush();
    const base = Node.fromJSON(editorSchema, msg.base.doc);
    const baseText = createPositionMap({ doc: base, eol: msg.base.eol, tail: msg.base.tail }, { defaultWrap: current.defaultWrap }).text;
    enteringReview = true;
    try {
        view.dispatch(view.state.tr.setMeta(reviewKey, { kind: 'start', base, baseText, label: msg.label }).setMeta('addToHistory', false));
    } finally {
        enteringReview = false;
    }
    sayClosedSourceBoxes(view, () => false, 'review');
    // Behind the edit flushed above: the host writes that one, and nothing the page sends from here on.
    post({ type: 'reviewStarted' });
}

/**
 * Leave the review (**Hide changes**, the palette's `reviewEnd`): the marks
 * gone, the tools back where the document is writable, the caret at the
 * start of the change the reader was at — a removed one's place — and the
 * keyboard in the text (D3.9). The host hears `reviewEnded`. Whether there
 * was a review to leave.
 */
function endReview(): boolean {
    if (!view) {
        return false;
    }
    const s = reviewKey.getState(view.state);
    if (!s) {
        return false;
    }
    const change = s.changes.list[s.current];
    const tr = view.state.tr.setMeta(reviewKey, { kind: 'end' }).setMeta('addToHistory', false);
    if (change !== undefined) {
        tr.setSelection(Selection.near(tr.doc.resolve(Math.min(change.from, tr.doc.content.size)))).scrollIntoView();
    }
    try {
        view.focus();
        view.dispatch(tr);
    } finally {
        // Whatever the page made of it: while the host counts the page as locked, it writes none of its typing.
        post({ type: 'reviewEnded' });
    }
    return true;
}

/** A page that has just become locked says so once, in its live region: "Read-only, version from git". */
function announceLock(target: EditorView, locking: boolean): void {
    const lock = currentLock();
    if (locking && lock !== null) {
        announceHint(target, lock.spoken);
    }
}

/** Why the host's text changed, as the host says with a document (`protocol.ts`). */
interface DocumentCause {
    history?: HistoryCause;
    requested?: true;
    editDropped?: true;
    echo?: true;
}

/** The page's typing went into no document: the file changed elsewhere in the same moment (3A, Daniel 2026-12-05). */
const TYPING_LOST = 'Your last typing wasn\'t kept — the file changed outside the editor at the same moment.';

function showDocument(json: ParsedDocumentJSON, version: number, defaultWrap: number, includes: boolean, inline: InlineEngineDefinition, readOnly?: ReadOnly, why: DocumentCause = {}, seq?: number): void {
    const waiting = editTimer !== undefined && view !== undefined && current !== undefined ? pageText(view) : undefined;
    // The text the host held for the page before this document: one other than this is a change the page did not make.
    const sent = hostText;
    // Whatever the page draws while it takes this document in (a field or a box it closed, an insertion it refused) says more than "changed outside".
    const drawnBefore = hintsDrawn();
    // The host's answer to an edit whose inserted blocks it refused — the page's text without them: the page's own,
    // not another writer's. An accepted insertion comes back as the text the page sent. Not where the host dropped
    // the edit for another writer's change: that document holds the change.
    const answersInsert = selectionBeforeRefused !== undefined && why.editDropped !== true;
    // Typed since the insertion the host refused went (waiting in the delay, or sent and dropped behind it): its
    // answer is the text without the blocks, as the host held it before that typing.
    const typedSinceRefused = answersInsert && view !== undefined && pageText(view) !== (selectionBeforeRefused as RefusedInsertion).sent;
    // An insertion on its way: what the host dropped with it is another extension's block, not the person's typing.
    const inserting = insertedBlock !== undefined;
    actionEpoch++;
    // Read by the toolbars as they redraw for the state below.
    includesOffered = includes;
    // Before the state below: the refusals read a block as the engine that parsed it does, written as the save writes it.
    setInlineEngine(inline);
    setWriteOptions({ defaultWrap });
    hideError();
    // Where each open box stood, should the document draw its block anew — or the lock it brings (`lockToggled`).
    const boxesAt = new Map(Array.from(openSourceEditors, editor => [editor, editor.position?.()] as const));
    const locking = takeLock(readOnly);
    const doc = Node.fromJSON(editorSchema, json.doc);
    current = { eol: json.eol, tail: json.tail, version, defaultWrap, ...(seq === undefined ? {} : { seq }) };
    const incoming = serialize(doc);
    // Gone on: the page holds another text, or it sent one since (typed, sent, then deleted back to this one), which
    // the host wrote over the echo's base — taken in, the page would show this text and the file keep the other.
    if (why.echo === true && view !== undefined && currentLock() === null && (pageText(view) !== incoming || hostText !== incoming)) {
        keepGoneOn();
        return;
    }
    // An edit still waiting in the delay is dropped: it was computed against
    // the document this one supersedes, and the host would refuse it for its
    // stale base. The keystrokes it carried vanish with it — the price of never
    // merging (README, "Limits") — and the page says so (3A). Not after the
    // host's parse of the page's own text (`keepGoneOn`).
    if (editTimer !== undefined) {
        clearTimeout(editTimer);
        editTimer = undefined;
    }
    pendingInStep = false;
    // A parse is what a pending reparse asked for, and this is one.
    reparseWanted = false;
    askedParseOf = undefined;
    // Whether the host's text differs from what the page shows: a reparse or a save's echo of the same text leaves a refusal standing.
    const changesText = view !== undefined && incoming !== pageText(view);
    // Whether it differs from what the page sent: another writer, VS Code's undo or redo, a write the page asked for.
    const outside = view !== undefined && sent !== undefined && incoming !== sent && !answersInsert;
    // Typing in no document: waiting in the delay as the change came, or sent and not written (`editDropped`), or
    // typed while an insertion the host refused was on its way.
    const typingLost = typedSinceRefused || (outside && ((waiting !== undefined && waiting !== sent) || (why.editDropped === true && !inserting)));
    hostText = incoming;
    if (outside || typedSinceRefused || view === undefined) {
        // The page's steps so far are VS Code's to take from now on (3A).
        timeline.barrier();
    }
    if (view) {
        // Changed in place rather than rebuilt, so the undo history survives a
        // change made elsewhere (a save that trims whitespace is one). Applied
        // past `dispatchTransaction`: it is not an edit to send back. The
        // selection is mapped through the change, so a caret outside the
        // replaced blocks stays where it was — and its line stays in place on
        // screen when the change opens or closes the margin lane.
        const shown = view;
        // A refusal was about the text before — where the host's text is another.
        if (changesText) {
            dismissRefusal(shown);
        }
        // Before the resync replaces it: where a textblock a held space was sent for stands.
        completionBeforeDocument(shown);
        const resync = resyncTransaction(shown.state, doc);
        const before = shown.state.doc;
        // Where the caret was, mapped through the change: a history step's caret goes to the change nearest to it.
        const caretWas = resync.mapping.map(shown.state.selection.head);
        // Only another text is a change from outside: the host's parse of the page's own edit (a save, a
        // source box's reparse) closes a box only where it reads the box's text as other blocks (#50).
        takingHostDocument = changesText;
        takingOwnParse = !changesText;
        try {
            keepingLine(shown, shown.state.selection.head, resync.mapping, () => shown.updateState(shown.state.apply(resync)));
        } finally {
            takingHostDocument = false;
            takingOwnParse = false;
        }
        // Under a review its changes were found again: the count in the row follows.
        refreshLock();
        const boxSaid = sayClosedSourceBoxes(shown, change => reopenBox(shown, change, before, boxesAt.get(change.editor), resync.mapping), locking && readOnly !== undefined ? 'read-only' : 'outside');
        settleParsedSourceBoxes(shown, change => reopenBox(shown, change, before, boxesAt.get(change.editor), resync.mapping),
            editor => parsedRun(before, boxesAt.get(editor), resync.mapping));
        // What the boxes left open stand on, the host holds now: a save from one has landed.
        for (const editor of openSourceEditors) {
            editor.hostShown?.();
        }
        if (insertedBlock !== undefined) {
            // The host's parse of blocks another extension inserted: the source block is now what its text is.
            const { start, end, around, focus } = insertedBlock;
            insertedBlock = undefined;
            const parsed = parsedBlocks(before, start, end, shown.state.doc);
            if (parsed !== null) {
                takeIntoHistory(shown, parsed.index, parsed.count, around);
            }
            // Without them in the history — typing in the round trip changed a block the re-sync replaced with
            // them — the insertion is not undone on its own.
            placeAfterInserted(shown, resync.mapping.map(end, 1), focus);
        }
        if (selectionBeforeRefused !== undefined) {
            // The host's parse without blocks it refused: the selection from before them, not one the re-sync mapped.
            const { bookmark, say } = selectionBeforeRefused;
            selectionBeforeRefused = undefined;
            shown.dispatch(shown.state.tr.setSelection(bookmark.map(resync.mapping).resolve(shown.state.doc)).setMeta('addToHistory', false));
            // Typing lost with the refusal says more than the refusal: the extension hears why its block was not written.
            if (typedSinceRefused) {
                showRefusal(shown, TYPING_LOST_WITH_REFUSED);
            } else if (say) {
                showRefusal(shown, NOT_SEPARATE_HINT);
            }
        }
        if (outside) {
            sayOutsideChange(shown, before, caretWas, why, typingLost, boxSaid || hintsDrawn() !== drawnBefore);
        }
        sendDeferredActions();
        caretReporter.documentShown();
        // An open list and a card were about the text before.
        completionDocumentShown(view);
        hoverDocumentShown(view);
        announceLock(shown, locking);
        return;
    }
    const state = EditorState.create({ doc, plugins });
    view = new EditorView(mount, { state, nodeViews, dispatchTransaction, scrollMargin: SCROLL_MARGIN });
    caretReporter.documentShown();
    announceLock(view, locking);
    if (reviewWaiting !== undefined) {
        const waiting = reviewWaiting;
        reviewWaiting = undefined;
        startReview(waiting);
    }
    view.dom.addEventListener('keydown', onEditorKeydown);
    // Focus leaving the editor for the page around it (a click on the
    // background) does not blur the window; the pending edit goes now, not
    // after the delay.
    view.dom.addEventListener('focusout', () => flush());
    // A property's field taking or giving back the focus changes what the caret is (none while in one).
    view.dom.addEventListener('focusin', () => caretReporter.selectionMoved());
    view.dom.addEventListener('focusout', () => caretReporter.selectionMoved());
}

/**
 * The host's parse of a text the page itself sent (`echo`: a reparse it asked
 * for — a source box's commit, a YAML box writing a fence line, an inserted
 * block, a save from an open box — or the engine changed), come while the
 * page has gone on: typing still in the delay, or an edit sent after that
 * text, which the host writes over it rather than dropping it (`heldBases`) —
 * even where typing since has brought the page back to that very text: the
 * file holds what the page sent, and only the page's next edit puts it back.
 * Taken in, it would put back the text without that typing, and the edit in
 * the delay would be dropped with it — the typing gone without a word. So the
 * page keeps its own document, the typing and its history as they are, takes
 * the version (its next edit is based on it), and asks for the parse of what
 * it holds now: the edit in the delay asks when it goes; with none, the last
 * edit sent asked already, or an edit of the same text asks now. That parse
 * is taken in as any other, once the page has not gone on past it.
 *
 * An insertion for another extension on its way is not taken into the
 * page's history then (`takeIntoHistory`): its step would land above the
 * typing done after it. Its edit and the typing's are VS Code's to undo, in
 * the order they came (the barrier), and the caret stays where the person
 * types.
 */
function keepGoneOn(): void {
    if (editTimer !== undefined) {
        reparseWanted = true;
    } else if (askedParseOf !== hostText) {
        flush(false, true);
    }
    if (insertedBlock !== undefined) {
        insertedBlock = undefined;
        timeline.barrier();
    }
    // The host forgot the caret as it posted.
    caretReporter.documentShown();
}

/**
 * The source boxes a change from outside the editor closed unapplied (#23):
 * applied, or merely left, they would have written the text they opened with
 * over that change. What was typed in them goes to the clipboard (through the
 * host), and a hint at the block says so — a refusal, since the person's edit
 * was not applied; the same refusal without the clipboard where the box was
 * emptied (a deletion, nothing to keep: the clipboard keeps what it held,
 * #54); a neutral word where nothing was changed. A box that had the
 * focus gives it to its block, selected, so the keyboard is still in the page.
 * `cause`: what closed it, for the words — another writer's change, the page
 * locked by the host's document, or by showing its changes (`startReview`).
 */
function sayClosedSourceBoxes(shown: EditorView, reopen: (change: SourceChangedOutside) => boolean, cause: 'outside' | 'read-only' | 'review' = 'outside'): boolean {
    // A block drawn anew but not changed keeps its box: nothing to say for it.
    const closed = closedByChange.splice(0).filter(change => !reopen(change));
    if (closed.length === 0) {
        return false;
    }
    const typed = closed.filter(c => c.typed !== null);
    if (typed.length > 0) {
        post({ type: 'copyText', text: typed.map(c => c.typed).join('\n\n') });
    }
    for (const change of closed.filter(c => c.focused)) {
        if (change.refocus) {
            change.refocus();
            continue;
        }
        const pos = change.pos();
        shown.focus();
        if (pos !== undefined && shown.state.doc.nodeAt(pos)?.isAtom) {
            shown.dispatch(shown.state.tr.setSelection(NodeSelection.create(shown.state.doc, pos)).setMeta('addToHistory', false));
            change.drawSelection?.();
        }
    }
    // A box emptied (#54) held a change, but no text to keep: not applied, and nothing said of the clipboard.
    const said = typed[0] ?? closed.find(c => c.changed) ?? closed[0];
    const pos = said.pos();
    const near = pos === undefined ? undefined : shown.nodeDOM(pos);
    // The page locked by this document (`read-only`): that is why the box closed, whatever else changed (A1).
    const why = {
        outside: `the ${said.what} changed outside the editor`,
        'read-only': 'the file became read-only',
        review: 'the changes are shown now',
    }[cause];
    const show = (at: Element | null | undefined) => showHint(shown, said.typed !== null
        ? `Not applied — ${why}. Your text is on the clipboard.`
        : said.changed
            ? `Not applied — ${why}.`
            : `Source closed — ${why}.`,
    said.changed ? 'refusal' : 'neutral', at instanceof Element ? at : undefined);
    if (cause === 'review') {
        // Under the row's note, which is in view wherever the first change is — and once that was brought into view, on
        // the frame `ReviewView` asked for before this one.
        requestAnimationFrame(() => {
            if (view === shown) {
                show(mount.querySelector('.mep-row-lock-text'));
            }
        });
    } else {
        show(near as Element | undefined);
    }
    return true;
}

/**
 * What the page does and says when the host's text moved from what the page
 * sent (3A, Daniel 2026-12-05), once that document is shown — `before` the
 * page's document before it, `caretWas` the caret mapped through it:
 *
 * - VS Code's undo or redo made it (`history`) and the keyboard is in the
 *   page: the caret goes to the change nearest to where it was — the end of
 *   what changed there — scrolled into view only if it is not in view, as a
 *   text editor reveals what it undid. Another writer's step taken back or
 *   brought again says so, with the key that reverses it; the page's own says
 *   nothing, as its own undo never did.
 * - Another writer's change, with the keyboard in the page and the change on
 *   screen: `Changed outside the editor — Ctrl+Z undoes`. Not after a write
 *   the page asked for (`requested`), and not with the keyboard elsewhere —
 *   the search view's Replace All, the text editor beside: Daniel made that
 *   change himself, and is told nothing when he comes back.
 * - Typing lost to it (`typingLost`) is a refusal instead; whatever the page
 *   said while it took the document in (`said`: a source box or a field it
 *   closed, an insertion it refused) has said what matters more already.
 * - A locked page (read-only, or showing changes) says no undo hint and
 *   places no caret: it takes no Ctrl+Z, so neither would be true.
 */
function sayOutsideChange(shown: EditorView, before: Node, caretWas: number, why: DocumentCause, typingLost: boolean, said: boolean): void {
    // A locked page (read-only, or showing changes) takes no undo: no hint promises one, and no caret is placed for one.
    const locked = currentLock() !== null;
    const keyboard = keyboardInPage();
    const ranges = changedRanges(before, shown.state.doc);
    if (why.history !== undefined && keyboard && !locked) {
        placeAtChange(shown, ranges, caretWas);
    }
    if (said) {
        return;
    }
    if (typingLost) {
        showRefusal(shown, TYPING_LOST);
        return;
    }
    if (!keyboard || locked) {
        return;
    }
    if (why.history !== undefined) {
        if (why.history.outside) {
            showChangeHint(shown, why.history.kind === 'undo' ? `Outside change undone — ${redoKey()} redoes` : `Outside change redone — ${undoKey()} undoes`);
        }
        return;
    }
    if (why.requested !== true && onScreen(shown, ranges)) {
        showChangeHint(shown, `Changed outside the editor — ${undoKey()} undoes`);
    }
}

/**
 * Whether the keyboard is in the page: the webview's document has the focus
 * (not the search view, a text editor beside) and an element of it holds it —
 * the editor, a source box, a field. Focus on the bare page is no place a
 * caret or a hint stands at.
 */
function keyboardInPage(): boolean {
    const active = document.activeElement;
    return document.hasFocus() && active !== null && active !== document.body;
}

/** The caret at the end of the range of `ranges` nearest to `near`, brought into view only where it is out of view. */
function placeAtChange(shown: EditorView, ranges: readonly ChangedRange[], near: number): void {
    const range = nearestRange(ranges, near);
    if (range === undefined) {
        return;
    }
    const doc = shown.state.doc;
    const at = doc.resolve(Math.max(0, Math.min(range.to, doc.content.size)));
    shown.dispatch(shown.state.tr.setSelection(Selection.near(at, -1)).setMeta('addToHistory', false).scrollIntoView());
}

/** Whether any of `ranges` stands in the window's height. */
function onScreen(shown: EditorView, ranges: readonly ChangedRange[]): boolean {
    const height = window.innerHeight;
    return ranges.some(range => {
        try {
            const from = shown.coordsAtPos(range.from);
            const to = shown.coordsAtPos(range.to);
            return Math.max(from.bottom, to.bottom) > 0 && Math.min(from.top, to.top) < height;
        } catch {
            return true;
        }
    });
}

/** Why a source box closed with typing the save before did not carry (`settleParsedSourceBoxes`). */
const PARSED_APART_HINT = 'Saved — it became separate blocks. What you typed after saving isn\'t in the file; the box\'s full text is on the clipboard.';
/** The same for a box emptied after the save (#54): a change in no document, but no text to put on the clipboard. */
const PARSED_APART_CHANGED_HINT = 'Saved — it became separate blocks. What you changed after saving isn\'t in the file.';

/**
 * Where the blocks the host's parse made of a source box's block stand now —
 * from where its old place starts to where it ends, mapped through the
 * re-sync — or `undefined` when the page did not know where the box stood.
 */
function parsedRun(before: Node, oldPos: number | undefined, mapping: Mappable): { from: number; to: number } | undefined {
    if (oldPos === undefined) {
        return undefined;
    }
    const size = before.nodeAt(oldPos)?.nodeSize ?? 0;
    return { from: mapping.map(oldPos, -1), to: mapping.map(oldPos + size, 1) };
}

/**
 * The source boxes the host's parse of the page's own text closed (#50): a
 * save from a box whose text the parse reads as more than one block, or as
 * another kind of block. Left open, the box stood on the first of them while
 * it held the whole text, and Apply wrote what the others already hold into
 * it again. What the box wrote is in the document, so it closes as Apply
 * would have closed it, saying nothing — unless text was typed after the
 * save went (before its parse came back), which is in no document: that goes
 * on the clipboard, as for a change from outside (#23), and a refusal says so
 * at the first of the blocks — without the clipboard where the box was emptied
 * after the save (#54). A box that had the focus gives it to where its
 * text now ends: the caret at the end of the last of those blocks, or that
 * block selected when it is a source block. A block only drawn anew
 * (ProseMirror redrew it, unchanged) has its box opened again (`reopenBox`).
 */
function settleParsedSourceBoxes(shown: EditorView, reopen: (change: SourceParsed) => boolean,
    runOf: (editor: SourceEditor) => { from: number; to: number } | undefined): void {
    const closed = closedByParse.splice(0).filter(change => !reopen(change));
    const typed = closed.filter(c => c.typed !== null);
    if (typed.length > 0) {
        post({ type: 'copyText', text: typed.map(c => c.typed).join('\n\n') });
    }
    for (const change of closed.filter(c => c.focused)) {
        const run = runOf(change.editor);
        shown.focus();
        if (run !== undefined) {
            const doc = shown.state.doc;
            const end = Selection.near(doc.resolve(Math.min(run.to, doc.content.size)), -1);
            shown.dispatch(shown.state.tr.setSelection(end).setMeta('addToHistory', false));
            // The box's own block, selected since the click that opened it: ProseMirror draws nothing new for it.
            change.drawSelection?.();
        }
    }
    const said = typed[0] ?? closed.find(c => c.changed);
    if (said !== undefined) {
        const run = runOf(said.editor);
        const near = run === undefined ? null : shown.nodeDOM(run.from);
        showHint(shown, said.typed !== null ? PARSED_APART_HINT : PARSED_APART_CHANGED_HINT, 'refusal', near instanceof Element ? near : undefined);
    }
}

/**
 * A source block's box a document from the host closed opens again on the
 * same block, as it was (`SourceChangedOutside.reopen`), when that block is
 * there unchanged: ProseMirror draws an untouched block anew when much
 * around it changed, and through 4.13.0 a source block inserted right
 * before it took its node — the re-sync matched source blocks by type alone
 * and gave the kept node the new one's source (it reads their `src` since,
 * `sharedEnds`). The same block is the one with the box's
 * source, between where the start and the end of its old place map to (the
 * run the document replaced, or the insertion beside it), at the same place
 * among the blocks of that very source — counted in the whole document,
 * before and after, which must hold as many of them; anything less certain
 * closes the box as a change does. The selection goes to that block.
 */
function reopenBox(shown: EditorView, change: { reopen?: BoxText }, before: Node, oldPos: number | undefined, mapping: Mappable): boolean {
    const text = change.reopen;
    // A locked page opens no box (#190): what was typed goes to the clipboard, said (`sayClosedSourceBoxes`).
    if (text === undefined || oldPos === undefined || currentLock() !== null) {
        return false;
    }
    const same = (doc: Node) => {
        const at: number[] = [];
        doc.forEach((node, offset) => {
            if (node.type === editorSchema.nodes.raw_block && node.attrs.src === text.source) {
                at.push(offset);
            }
        });
        return at;
    };
    const was = same(before);
    const now = same(shown.state.doc);
    const index = was.indexOf(oldPos);
    const pos = now[index];
    const size = before.nodeAt(oldPos)?.nodeSize ?? 1;
    if (index < 0 || was.length !== now.length || pos < mapping.map(oldPos, -1) || pos > mapping.map(oldPos + size, 1)) {
        return false;
    }
    shown.dispatch(shown.state.tr.setSelection(NodeSelection.create(shown.state.doc, pos)).setMeta('addToHistory', false));
    return reopenRawSourceAt(shown, pos, text);
}

/**
 * Runs after ProseMirror's own key handling. An undo or redo it performed is
 * kept from VS Code, whose undo would revert the document as well; one it had
 * nothing for goes through, so undoing past the editor's history reaches the
 * document's.
 */
function onEditorKeydown(e: KeyboardEvent): void {
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y') && e.defaultPrevented) {
        e.stopPropagation();
    }
}

/**
 * A save is kept from VS Code altogether and sent as an edit that asks the host
 * to save after applying it. Letting VS Code save while the edit is still on its
 * way would write the file without the last keystrokes (its save participant
 * cannot wait for a message that has not arrived yet), and the document would
 * turn dirty again the moment the edit landed.
 *
 * Bound on the window in the capture phase, so it holds wherever the focus is
 * in the page — the editor, a raw block's textarea, the page background — and
 * runs before anything below it sees the key. Stopping propagation is what keeps
 * the key from VS Code: a webview forwards a keydown to the workbench from a
 * bubble-phase listener on its window, which a stopped event never reaches.
 *
 * An open raw-source textarea is committed first; its text is otherwise not in
 * the document the edit is serialized from. Without an editor (the error
 * state, or before the first document) the key stays VS Code's.
 */
function onSaveKeydown(e: KeyboardEvent): void {
    // A read-only page has nothing to send: the key is VS Code's, unchanged (#190).
    if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's' || !view || currentLock() !== null) {
        return;
    }
    // The file is written as the save writes it: no space held for the completion list.
    completionBeforeSave(view);
    commitForSending();
    if (e.altKey || e.shiftKey) {
        // Save As and the like stay VS Code's; the pending edit is sent first.
        flush();
        return;
    }
    e.preventDefault();
    e.stopPropagation();
    flush(true);
}

// ---------------------------------------------------------------------------
// The error state: the document cannot be shown without losing a byte.
// ---------------------------------------------------------------------------

let banner: HTMLElement | undefined;

function showError(message: string): void {
    if (editTimer !== undefined) {
        clearTimeout(editTimer);
        editTimer = undefined;
    }
    caretReporter.dispose();
    insertedBlock = undefined;
    selectionBeforeRefused = undefined;
    view?.destroy();
    view = undefined;
    current = undefined;
    hostText = undefined;
    // An answer for the document this page no longer shows is dropped.
    pendingFiles.clear();
    pendingLinkChoices.forEach(resolve => resolve([]));
    pendingLinkChoices.clear();
    imageSources.reset();
    mount.replaceChildren();
    banner?.remove();
    banner = document.createElement('div');
    banner.className = 'mep-error';
    const text = document.createElement('p');
    text.textContent = `This document cannot be edited here without changing it: ${message}`;
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'mep-error-button';
    open.textContent = 'Open in text editor';
    open.addEventListener('click', () => post({ type: 'openSource', line: 0 }));
    banner.append(text, open);
    document.body.prepend(banner);
}

function hideError(): void {
    banner?.remove();
    banner = undefined;
}

/**
 * Other extensions' lenses for the document of `version`, grouped by the index
 * of the top-level block in the host's parse. Taken only while the page holds
 * as many blocks as that parse had: a page that split or joined blocks since
 * is ahead of the rows, and the host refreshes after that edit lands. Rows for
 * a document older than the one shown are dropped; empty rows always clear.
 */
function showLenses(version: number, blocks: number, rows: LensRow[]): void {
    if (!view || !current || version < current.version) {
        return;
    }
    // The host has looked at the document again: the code actions are asked again too.
    actionEpoch++;
    if (rows.length > 0 && blocks !== view.state.doc.childCount) {
        return;
    }
    view.dispatch(setLensesTransaction(view.state, rows));
}

/** A lens may depend on other files, and no provider's change event reaches this extension: asked again when the page is back. */
function refreshLenses(): void {
    if (view) {
        post({ type: 'refreshLenses' });
    }
}

window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
    const msg = event.data;
    // It comes whenever the host has it, right after a click too, and most of them draw something: the click first.
    if (view) {
        readUnreadClick(view);
    }
    switch (msg.type) {
        case 'document':
            showDocument(msg.json, msg.version, msg.defaultWrap, msg.includes, msg.inline, msg.readOnly, msg, msg.seq);
            // The host's word on whether an export runs: a page loaded again during one
            // learns it here, and an `exportDone` lost on the way cannot keep the face busy
            // past the next document.
            setExporting(msg.exporting ?? null);
            break;
        case 'rendered':
            applyRendered(msg.requestId, msg.html);
            break;
        case 'error':
            showError(msg.message);
            break;
        case 'lenses':
            showLenses(msg.version, msg.blocks, msg.rows);
            break;
        case 'actions':
            applyActions(msg.requestId, msg.items);
            break;
        case 'invalidateActions':
            invalidateActions(msg.refused);
            break;
        case 'revealAnchor':
            revealAnchor(msg.anchor, msg.line);
            break;
        case 'sortFootnotes': {
            // A read-only page sorts nothing: the lock's refusal, not the sort's words (#190).
            const lock = currentLock();
            if (view && lock !== null) {
                refuseEdit(view, lock);
            } else if (view) {
                sortFootnotesCommand(view);
            }
            break;
        }
        case 'includeChosen':
            applyInclude(msg.requestId, msg.insert);
            break;
        case 'insertBlock':
            insertBlock(msg);
            break;
        case 'insertBlockCancel':
            cancelInsert(msg.requestId);
            break;
        case 'insertBlockRefused':
            insertRefused(msg.requestId, msg.reason);
            break;
        case 'linkChoicesResult':
            applyLinkChoices(msg.requestId, msg.items);
            break;
        case 'filesChosen':
            applyFiles(msg.requestId, msg.files);
            break;
        case 'imagesResolved':
            imageSources.resolved(msg.requestId, msg.sources);
            break;
        case 'reportCaret':
            // Another writer's change came and went: VS Code's history holds it, above the page's steps (3A).
            timeline.barrier();
            caretReporter.reportAgain();
            break;
        case 'map':
            answerMap(msg.id, msg.toSource, msg.toPage);
            break;
        case 'completions':
        case 'completionApplied':
            if (view) {
                completionMessage(view, msg);
            }
            break;
        case 'completionSettings':
            acceptOnEnter = msg.acceptSuggestionOnEnter;
            if (view) {
                completionSettingsChanged(view);
            }
            break;
        case 'findSettings':
            findSeed = msg.seed;
            break;
        case 'diagnostics':
            showDiagnostics(msg.version, msg.items);
            break;
        case 'quickFixes':
        case 'hoverResult':
            if (view) {
                hoverMessage(view, msg);
            }
            break;
        case 'exportDone':
            exportFinished(msg);
            break;
        case 'review':
            startReview(msg);
            break;
        case 'reviewFailed':
            // Normal mode, said at the caret; a review shown before is over. The host has let it go, but the page's
            // `reviewStarted` of it may reach the host after that: the `reviewEnded` behind it opens the gate again.
            reviewWaiting = undefined;
            endReview();
            if (view) {
                showRefusal(view, REVIEW_UNREADABLE);
            }
            break;
        case 'reviewEnd':
            // Answered whatever the page shows: a review still waiting for its document is dropped, and one never shown is over too.
            reviewWaiting = undefined;
            if (!endReview()) {
                post({ type: 'reviewEnded' });
            }
            break;
        case 'reviewStep':
            if (view) {
                stepReview(view, msg.direction);
            }
            break;
    }
});

window.addEventListener('keydown', onSaveKeydown, true);

// Leaving the page must not lose the last keystrokes still inside the delay.
window.addEventListener('blur', () => flush());
window.addEventListener('pagehide', () => flush());

window.addEventListener('focus', refreshLenses);
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        refreshLenses();
    }
});

post({ type: 'ready' });
