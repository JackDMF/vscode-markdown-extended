import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { MarkdownIt } from '../../../src/@types/markdown-it';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { REVIEW_CONTEXT, SessionWebview, VisualEditorSession, reviewInVisualEditor, reviewingSession } from '../../../src/editor/host/session';
import { HostMessage, WebviewMessage } from '../../../src/editor/protocol';

const EXTENSION_ID = 'jackdmf.markdown-extended-pro';
const BASE = '# Garden\n\nWater the plants every morning.\n\nThe shed needs a lock.\n';
const CURRENT = '# Garden\n\nWater the plants every evening.\n\nThe shed needs a lock.\n';
const REQUEST = { baseText: BASE, label: 'garden.md (HEAD)' };

type Posted<T extends HostMessage['type']> = Extract<HostMessage, { type: T }>;

/** A webview stand-in: records what the host posts and lets the test speak for the page. */
class FakeWebview implements SessionWebview {
    readonly posted: HostMessage[] = [];
    private readonly emitter = new vscode.EventEmitter<WebviewMessage>();
    readonly onDidReceiveMessage = this.emitter.event;
    postMessage(message: HostMessage): Thenable<boolean> {
        this.posted.push(message);
        return Promise.resolve(true);
    }
    send(message: WebviewMessage): void {
        this.emitter.fire(message);
    }
    of<T extends HostMessage['type']>(type: T): Posted<T>[] {
        return this.posted.filter((m): m is Posted<T> => m.type === type);
    }
    /** The types posted from `from` on, what the page's review is about only. */
    order(from = 0): string[] {
        return this.posted.slice(from).map(m => m.type).filter(t => ['document', 'error', 'review', 'reviewFailed', 'reviewEnd', 'reviewStep'].includes(t));
    }
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until<T>(probe: () => T | undefined, ms: number): Promise<T | undefined> {
    for (const end = Date.now() + ms; ; await delay(50)) {
        const value = probe();
        if (value !== undefined || Date.now() > end) {
            return value;
        }
    }
}

/** The host's half of the review mode (1B cut 3): the base behind the document, the write gates, what brings the changes back. */
suite('Editor review: the session', () => {
    let engine: Promise<MarkdownIt>;
    let uri: vscode.Uri;
    let document: vscode.TextDocument;
    let webview: FakeWebview;
    let session: VisualEditorSession;
    let engineChanged: vscode.EventEmitter<void>;
    let commands: [string, ...unknown[]][];
    /** A text `parse` throws on, as a text no parse rebuilds does. */
    let unparsable: string | undefined;

    suiteSetup(() => {
        engine = buildEditorEngine(EXTENSION_ID, () => undefined).then(md => {
            const parse = md.parse.bind(md);
            md.parse = (text: string, env: unknown) => {
                if (text === unparsable) {
                    throw new Error('not rebuilt');
                }
                return parse(text, env as never);
            };
            return md;
        });
    });

    setup(async () => {
        unparsable = undefined;
        commands = [];
        uri = vscode.Uri.file(path.join(os.tmpdir(), `mep-review-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.md`));
        fs.writeFileSync(uri.fsPath, CURRENT, 'utf8');
        document = await vscode.workspace.openTextDocument(uri);
        webview = new FakeWebview();
        engineChanged = new vscode.EventEmitter<void>();
        session = new VisualEditorSession(document, webview, {
            engine: () => engine,
            onDidChangeEngine: engineChanged.event,
            log: () => undefined,
            executeCommand: (<T>(command: string, ...args: unknown[]) => {
                commands.push([command, ...args]);
                const trusted = new vscode.MarkdownString('[Rename](command:mep.test.rename)');
                trusted.isTrusted = true;
                return Promise.resolve((command === 'vscode.executeHoverProvider' ? [new vscode.Hover(trusted)] : undefined) as T);
            }),
        });
    });

    teardown(async () => {
        session.dispose();
        engineChanged.dispose();
        if (document.isDirty) {
            const edit = new vscode.WorkspaceEdit();
            edit.replace(uri, new vscode.Range(0, 0, document.lineCount, 0), CURRENT);
            await vscode.workspace.applyEdit(edit);
            await document.save();
        }
        fs.rmSync(uri.fsPath, { force: true });
    });

    const ready = async () => {
        webview.send({ type: 'ready' });
        await session.settled();
    };
    /** The session with its page in the review, as the page's own words say it. */
    const reviewing = async () => {
        await ready();
        session.startReview(REQUEST);
        await session.settled();
        webview.send({ type: 'reviewStarted' });
    };
    const edit = (text: string, more: Partial<Extract<WebviewMessage, { type: 'edit' }>> = {}) => {
        const shown = webview.of('document');
        webview.send({ type: 'edit', text, baseVersion: shown[shown.length - 1].version, ...more });
    };
    const typed = CURRENT.replace('lock', 'new lock');

    test('asked before the page has its document: the review goes right behind it, the left text parsed', async function () {
        this.timeout(20000);
        session.startReview(REQUEST);
        await session.settled();
        assert.deepStrictEqual(webview.order(), [], 'nothing to a page without a document');
        await ready();
        assert.deepStrictEqual(webview.order(), ['document', 'review']);
        const [review] = webview.of('review');
        assert.strictEqual(review.label, 'garden.md (HEAD)');
        assert.ok(JSON.stringify(review.base.doc).includes('every morning'), 'the earlier version');
        assert.ok(JSON.stringify(webview.of('document')[0].json.doc).includes('every evening'), 'against the document as it is');
    });

    test('asked of an open page: at once, no second document; a second request replaces the first', async function () {
        this.timeout(20000);
        await ready();
        reviewInVisualEditor(uri, REQUEST);
        await session.settled();
        reviewInVisualEditor(uri, { baseText: '# Other\n', label: 'Saved version' });
        await session.settled();
        assert.deepStrictEqual(webview.order(), ['document', 'review', 'review']);
        assert.strictEqual(webview.of('review')[1].label, 'Saved version');
    });

    test('an earlier version that could not be read, or does not parse: reviewFailed, and the page writes', async function () {
        this.timeout(20000);
        await ready();
        session.startReview({ failed: 'unreadable' });
        await session.settled();
        assert.deepStrictEqual(webview.of('reviewFailed'), [{ type: 'reviewFailed', reason: 'unreadable' }]);
        unparsable = BASE;
        session.startReview(REQUEST);
        await session.settled();
        assert.deepStrictEqual(webview.order(), ['document', 'reviewFailed', 'reviewFailed']);
        assert.strictEqual(session.reviewing, false);
        edit(typed);
        await session.settled();
        assert.strictEqual(document.getText(), typed);
    });

    test('typing the page sends as it enters is written; what it sent while its changes were shown is not, and it is shown the document again; after Hide it writes', async function () {
        this.timeout(20000);
        await ready();
        session.startReview(REQUEST);
        await session.settled();
        // The page's flush as it enters: the review is asked for, the page not locked yet.
        edit(typed);
        webview.send({ type: 'reviewStarted' });
        await session.settled();
        assert.strictEqual(document.getText(), typed, 'the last typing is kept');
        const posted = webview.posted.length;
        edit(typed.replace('Water', 'WWW'));
        await session.settled();
        assert.strictEqual(document.getText(), typed, 'nothing written');
        assert.deepStrictEqual(webview.order(posted), ['document'], 'the page shown the document, its changes kept');
        webview.send({ type: 'reviewEnded' });
        edit(typed.replace('Water', 'Wet'));
        await session.settled();
        assert.strictEqual(document.getText(), typed.replace('Water', 'Wet'));
    });

    test('an edit sent before the page locked is written even where the host reads both in one go', async function () {
        this.timeout(20000);
        await ready();
        edit(typed);
        webview.send({ type: 'reviewStarted' });
        await session.settled();
        assert.strictEqual(document.getText(), typed);
    });

    test('no undo is run while the changes are shown', async function () {
        this.timeout(20000);
        await reviewing();
        const version = webview.of('document')[0].version;
        webview.send({ type: 'history', kind: 'undo', steps: 1, baseVersion: version });
        webview.send({ type: 'history', kind: 'undo', steps: 1, baseVersion: version, text: BASE });
        await session.settled();
        assert.deepStrictEqual(commands.filter(([c]) => c === 'undo'), []);
        assert.strictEqual(document.getText(), CURRENT);
    });

    test('insertBlock is refused with read-only from the request on, without asking the page; a page that refused the review takes it', async function () {
        this.timeout(20000);
        await ready();
        session.startReview(REQUEST);
        assert.deepStrictEqual(await session.insertBlock('> Quote'), { inserted: false, reason: 'read-only' });
        webview.send({ type: 'reviewStarted' });
        assert.deepStrictEqual(await session.insertBlock('> Quote'), { inserted: false, reason: 'read-only' });
        assert.deepStrictEqual(webview.of('insertBlock'), []);
        session.startReview(REQUEST);
        await session.settled();
        webview.send({ type: 'reviewEnded', refused: 'source-open' });
        const asked = session.insertBlock('> Quote');
        const request = await until(() => webview.of('insertBlock')[0], 3000);
        assert.ok(request, 'the page is asked');
        webview.send({ type: 'blockInserted', requestId: request.requestId, inserted: false, reason: 'source-open' });
        assert.deepStrictEqual(await asked, { inserted: false, reason: 'source-open' });
    });

    test('while the changes are shown no other extension writes for the page: actions, fixes, completions, files answered with nothing; no lens or hover command run', async function () {
        this.timeout(20000);
        await ready();
        const version = webview.of('document')[0].version;
        const at = { line: 2, character: 3 };
        let ran = 0;
        const command = vscode.commands.registerCommand('mep.test.reviewLens', () => {
            ran++;
        });
        const provider = vscode.languages.registerCodeLensProvider({ pattern: uri.fsPath }, {
            provideCodeLenses: () => [new vscode.CodeLens(new vscode.Range(2, 0, 2, 0), { title: 'Approve', command: 'mep.test.reviewLens' })],
        });
        try {
            webview.send({ type: 'refreshLenses' });
            const lens = await until(() => webview.of('lenses').flatMap(m => m.rows).flatMap(r => r.items).find(i => i.title === 'Approve')?.id, 5000);
            assert.ok(lens, 'the lens');
            webview.send({ type: 'hover', requestId: 1, baseVersion: version, position: at });
            const hover = await until(() => webview.of('hoverResult')[0], 5000);
            const link = /data-mep-command="([^"]+)"/.exec(hover?.html ?? '')?.[1];
            assert.ok(link, hover?.html);
            const run = async () => {
                webview.send({ type: 'runLens', id: lens });
                webview.send({ type: 'runHoverCommand', id: link });
                await session.settled();
                await delay(100);
                return { lens: ran, hover: commands.filter(([c]) => c === 'mep.test.rename').length };
            };
            assert.deepStrictEqual(await run(), { lens: 1, hover: 1 }, 'as ever');
            session.startReview(REQUEST);
            await session.settled();
            webview.send({ type: 'reviewStarted' });
            assert.deepStrictEqual(await run(), { lens: 1, hover: 1 }, 'not while the changes are shown');
            webview.send({ type: 'hover', requestId: 2, baseVersion: version, position: at });
            assert.ok((await until(() => webview.of('hoverResult')[1], 5000))?.html.includes('Rename'), 'the hover itself is still read');
            webview.send({ type: 'actionsFor', requestId: 1, blockIndex: 1, blocks: 3 });
            webview.send({ type: 'quickFixesFor', requestId: 2, baseVersion: version, range: { start: at, end: at } });
            webview.send({ type: 'complete', requestId: 3, baseVersion: version, position: at });
            webview.send({ type: 'applyCompletion', requestId: 4, index: 0, baseVersion: version, position: at });
            webview.send({ type: 'pickInclude', requestId: 5 });
            webview.send({ type: 'saveImage', requestId: 6, bytes: Buffer.from('png').toString('base64'), suggestedName: 'shot.png' });
            webview.send({ type: 'runAction', id: '1.0' });
            await session.settled();
            assert.deepStrictEqual(webview.of('actions').map(m => m.items), [[]]);
            assert.deepStrictEqual(webview.of('quickFixes').map(m => m.items), [[]]);
            assert.deepStrictEqual(webview.of('completions').map(m => m.items), [[]]);
            assert.deepStrictEqual(webview.of('completionApplied').map(m => m.caret), [null]);
            assert.strictEqual(webview.of('includeChosen').length, 1);
            assert.deepStrictEqual(webview.of('filesChosen').map(m => m.files), [[]]);
            assert.deepStrictEqual(commands.filter(([c]) => /CodeAction|Completion/.test(c)), [], 'no provider asked');
            webview.send({ type: 'reviewEnded' });
            assert.deepStrictEqual(await run(), { lens: 2, hover: 1 }, 'the lens runs again; the hover\'s link was of an earlier answer');
        } finally {
            provider.dispose();
            command.dispose();
        }
        assert.strictEqual(document.getText(), CURRENT);
    });

    test('the page\'s word of a first review coming after the host let it go for one that cannot be read: the end behind it opens the gate, the typing is written', async function () {
        this.timeout(20000);
        await ready();
        session.activated();
        session.startReview(REQUEST);
        session.startReview({ failed: 'unreadable' });
        await session.settled();
        assert.deepStrictEqual(webview.order(), ['document', 'review', 'reviewFailed']);
        // The page's answers, both after that: it entered the first, then left it for the failure.
        webview.send({ type: 'reviewStarted' });
        webview.send({ type: 'reviewEnded' });
        edit(typed);
        await session.settled();
        assert.strictEqual(document.getText(), typed);
        assert.strictEqual(session.reviewing, false);
        assert.deepStrictEqual(commands.filter(([c]) => c === 'setContext').pop()?.[2], false);
    });

    test('a page loaded anew, and an engine rebuilt: the document, then the changes again — after Hide the document alone', async function () {
        this.timeout(20000);
        await reviewing();
        let from = webview.posted.length;
        await ready();
        assert.deepStrictEqual(webview.order(from), ['document', 'review']);
        webview.send({ type: 'reviewStarted' });
        from = webview.posted.length;
        engineChanged.fire();
        await session.settled();
        assert.deepStrictEqual(webview.order(from), ['document', 'review'], 'both sides from the new engine');
        webview.send({ type: 'reviewEnded' });
        from = webview.posted.length;
        await ready();
        assert.deepStrictEqual(webview.order(from), ['document']);
    });

    test('a change from outside is one document, its changes found by the page; a text that cannot be shown drops them, the next that can brings them back', async function () {
        this.timeout(20000);
        await reviewing();
        const outside = async (text: string) => {
            const from = webview.posted.length;
            const change = new vscode.WorkspaceEdit();
            change.replace(uri, new vscode.Range(0, 0, document.lineCount, 0), text);
            assert.ok(await vscode.workspace.applyEdit(change));
            await delay(250);
            await session.settled();
            return webview.order(from);
        };
        assert.deepStrictEqual(await outside(typed), ['document']);
        unparsable = '# Broken\n';
        assert.deepStrictEqual(await outside('# Broken\n'), ['error']);
        assert.deepStrictEqual(await outside(CURRENT), ['document', 'review']);
    });

    /** What VS Code was told of the step keys' context key, in order. */
    const contextSaid = () => commands.filter(([c]) => c === 'setContext').map(([, key, value]) => {
        assert.strictEqual(key, REVIEW_CONTEXT);
        return value;
    });

    test('the step keys\' context key is the active editor\'s: set with the review posted, not only once the page shows it; gone with Hide and with the tab', async function () {
        this.timeout(20000);
        await ready();
        session.startReview(REQUEST);
        await session.settled();
        assert.deepStrictEqual(contextSaid(), [], 'not active: nothing to say');
        session.activated();
        assert.deepStrictEqual(contextSaid(), [true], 'posted, the page has not answered');
        webview.send({ type: 'reviewStarted' });
        webview.send({ type: 'reviewEnded' });
        assert.deepStrictEqual(contextSaid(), [true, false]);
        session.startReview(REQUEST);
        assert.deepStrictEqual(contextSaid(), [true, false], 'not before it is posted');
        await session.settled();
        assert.deepStrictEqual(contextSaid(), [true, false, true]);
        session.dispose();
        assert.deepStrictEqual(contextSaid(), [true, false, true, false]);
    });

    test('a step before the page answered goes behind the review; the write gate still waits for the page\'s word', async function () {
        this.timeout(20000);
        await ready();
        session.activated();
        session.startReview(REQUEST);
        session.stepReview(1);
        await session.settled();
        assert.deepStrictEqual(webview.order(), ['document', 'review', 'reviewStep']);
        assert.deepStrictEqual(contextSaid(), [true]);
        edit(typed);
        await session.settled();
        assert.strictEqual(document.getText(), typed, 'the typing sent as it enters');
    });

    test('a review the page refused, and one whose earlier version cannot be read after another was shown, clear the context key', async function () {
        this.timeout(20000);
        await ready();
        session.activated();
        session.startReview(REQUEST);
        await session.settled();
        webview.send({ type: 'reviewEnded', refused: 'source-open' });
        assert.deepStrictEqual(contextSaid(), [true, false]);
        session.startReview(REQUEST);
        await session.settled();
        webview.send({ type: 'reviewStarted' });
        session.startReview({ failed: 'unreadable' });
        await session.settled();
        assert.deepStrictEqual(contextSaid(), [true, false, true, false]);
    });

    test('Hide, next and previous from outside the page are posted to the editor that shows changes; none is found where none are', async function () {
        this.timeout(20000);
        await ready();
        assert.strictEqual(reviewingSession(uri), undefined);
        session.startReview(REQUEST);
        await session.settled();
        webview.send({ type: 'reviewStarted' });
        const shown = reviewingSession(uri);
        assert.strictEqual(shown, session);
        shown.stepReview(1);
        shown.stepReview(-1);
        shown.endReview();
        await session.settled();
        assert.deepStrictEqual(webview.order(), ['document', 'review', 'reviewStep', 'reviewStep', 'reviewEnd']);
        assert.deepStrictEqual(webview.of('reviewStep').map(m => m.direction), [1, -1]);
        assert.strictEqual(session.reviewing, true, 'until the page says it left');
        webview.send({ type: 'reviewEnded' });
        assert.strictEqual(reviewingSession(uri), undefined);
    });
});
