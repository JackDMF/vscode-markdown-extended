/**
 * 3A, the host's half: Ctrl+Z in the Visual Editor does what it would do in a
 * text editor of the file — the latest change, whoever made it. The page asks
 * (`history`), the session runs VS Code's undo and redo, and every document it
 * posts says why the text changed (`history`, `requested`, `editDropped`).
 *
 * VS Code's own undo stack is the one under test: the document is open in a
 * text editor that is the active editor, so `undo` and `redo` act on it as
 * they act on the Visual Editor's panel when it is active.
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { buildEditorEngine } from '../../../src/editor/host/engineHost';
import { SessionHost, SessionWebview, VisualEditorSession, textPrint } from '../../../src/editor/host/session';
import { HostMessage, WebviewMessage } from '../../../src/editor/protocol';
import { ReadOnly } from '../../../src/editor/readOnly';

const EXTENSION_ID = 'jackdmf.markdown-extended-pro';
const SOURCE = '# Undo\n\nLine one alpha.\n\nLine two alpha again.\n';

type DocumentMessage = Extract<HostMessage, { type: 'document' }>;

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

    documents(): DocumentMessage[] {
        return this.posted.filter((m): m is DocumentMessage => m.type === 'document');
    }

    last(): DocumentMessage {
        const docs = this.documents();
        assert.ok(docs.length > 0, 'a document was posted');
        return docs[docs.length - 1];
    }
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface Fixture {
    uri: vscode.Uri;
    document: vscode.TextDocument;
    webview: FakeWebview;
    session: VisualEditorSession;
    log: string[];
    dispose(): Promise<void>;
}

/** A file open in the active text editor, and a session over it whose page has been shown it. */
async function open(host: Partial<SessionHost> = {}, text = SOURCE): Promise<Fixture> {
    const file = path.join(os.tmpdir(), `mep-undo-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
    fs.writeFileSync(file, text, 'utf8');
    const uri = vscode.Uri.file(file);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
    const engine = buildEditorEngine(EXTENSION_ID, () => undefined);
    const engineChanged = new vscode.EventEmitter<void>();
    const webview = new FakeWebview();
    const log: string[] = [];
    const session = new VisualEditorSession(document, webview, {
        engine: () => engine,
        onDidChangeEngine: engineChanged.event,
        log: line => log.push(line),
        ...host,
    });
    webview.send({ type: 'ready' });
    await session.settled();
    return {
        uri, document, webview, session, log,
        dispose: async () => {
            session.dispose();
            engineChanged.dispose();
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
            fs.rmSync(file, { force: true });
        },
    };
}

/** Another writer's change: one WorkspaceEdit, one step of VS Code's history. */
async function writeOutside(f: Fixture, from: string, to: string): Promise<void> {
    const at = f.document.getText().indexOf(from);
    assert.ok(at >= 0, `"${from}" in the document`);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(f.uri, new vscode.Range(f.document.positionAt(at), f.document.positionAt(at + from.length)), to);
    assert.ok(await vscode.workspace.applyEdit(edit));
}

/** Long enough for the re-sync's delay (100 ms) and the queue behind it. */
async function settle(f: Fixture): Promise<void> {
    await delay(250);
    await f.session.settled();
}

/** The page's edit to `text`, against the document it was last shown. */
async function pageEdit(f: Fixture, text: string): Promise<void> {
    f.webview.send({ type: 'edit', text, baseVersion: f.webview.last().version });
    await f.session.settled();
}

function history(f: Fixture, kind: 'undo' | 'redo', steps = 1, text?: string, baseVersion = f.webview.last().version): Promise<void> {
    f.webview.send({ type: 'history', kind, steps, baseVersion, ...(text === undefined ? {} : { text }) });
    return settle(f);
}

suite('Editor host: one timeline with VS Code\'s undo (3A)', function () {
    this.timeout(30000);
    let f: Fixture | undefined;

    teardown(async () => {
        await f?.dispose();
        f = undefined;
    });

    test('another writer\'s change is undone and redone by VS Code for the page, and the document says it was another writer\'s', async () => {
        f = await open();
        await writeOutside(f, 'alpha', 'omega');
        await settle(f);
        const replaced = f.webview.last();
        assert.strictEqual(replaced.history, undefined, 'a change from outside is no undo');
        assert.strictEqual(replaced.requested, undefined);

        await history(f, 'undo');
        assert.strictEqual(f.document.getText(), SOURCE, 'VS Code\'s undo took the replace back');
        assert.deepStrictEqual(f.webview.last().history, { kind: 'undo', outside: true });
        assert.strictEqual(f.webview.last().version, f.document.version);

        await history(f, 'redo');
        assert.strictEqual(f.document.getText(), SOURCE.replace('alpha', 'omega'));
        assert.deepStrictEqual(f.webview.last().history, { kind: 'redo', outside: true });
    });

    test('probe 6c: typing, then a replace in that paragraph — the first undo takes the replace back, the second the typing', async () => {
        f = await open();
        const typed = SOURCE.replace('Line one', 'QLine one');
        await pageEdit(f, typed);
        assert.strictEqual(f.document.getText(), typed);
        await writeOutside(f, 'alpha.', 'omega.');
        await settle(f);
        // The page's history no longer holds a step for "Q" (its block was replaced): both are VS Code's.
        await history(f, 'undo');
        assert.strictEqual(f.document.getText(), typed);
        assert.deepStrictEqual(f.webview.last().history, { kind: 'undo', outside: true });
        await history(f, 'undo');
        assert.strictEqual(f.document.getText(), SOURCE);
        assert.deepStrictEqual(f.webview.last().history, { kind: 'undo', outside: false }, 'the typing was the page\'s own: no word of an outside change');
    });

    test('a step of the page\'s own history moves VS Code\'s with it: the next undo, from the Edit menu, goes on from there', async () => {
        f = await open();
        const first = SOURCE.replace('Line one', 'ALine one');
        const second = first.replace('Line two', 'BLine two');
        await pageEdit(f, first);
        await pageEdit(f, second);
        const posted = f.webview.documents().length;
        // The page took its last step back itself, and says it reached the host as one edit.
        await history(f, 'undo', 1, first);
        assert.strictEqual(f.document.getText(), first);
        assert.strictEqual(f.webview.documents().length, posted, 'the page shows that text already: nothing posted');
        // VS Code's own undo — the Edit menu's, the palette's — takes the step before it, not the page's undo again.
        await vscode.commands.executeCommand('undo');
        await settle(f);
        assert.strictEqual(f.document.getText(), SOURCE, 'VS Code\'s history went back with the page\'s, so its next undo takes "A"');
        assert.deepStrictEqual(f.webview.last().history, { kind: 'undo', outside: false });
        // And its redo brings both back in order.
        await vscode.commands.executeCommand('redo');
        await settle(f);
        assert.strictEqual(f.document.getText(), first);
        await history(f, 'redo', 1, second);
        assert.strictEqual(f.document.getText(), second);
    });

    test('where VS Code\'s steps do not end on the page\'s text, the page\'s text is written, as an edit', async () => {
        f = await open();
        const typed = SOURCE.replace('Line one', 'QLine one');
        await pageEdit(f, typed);
        const other = SOURCE.replace('again', 'once more');
        await history(f, 'undo', 1, other);
        assert.strictEqual(f.document.getText(), other, 'the document ends as the page shows it');
        assert.ok(f.log.some(line => line.includes('did not match')), f.log.join('\n'));
    });

    test('nothing left to undo: silent, nothing posted', async () => {
        f = await open();
        const posted = f.webview.documents().length;
        await history(f, 'undo');
        assert.strictEqual(f.document.getText(), SOURCE);
        assert.strictEqual(f.webview.documents().length, posted);
    });

    test('a step for a superseded document is dropped; one asked while another writer\'s change is on its way shows that change instead', async () => {
        f = await open();
        await writeOutside(f, 'alpha', 'omega');
        await settle(f);
        const stale = f.webview.documents()[0].version;
        await history(f, 'undo', 1, undefined, stale);
        assert.strictEqual(f.document.getText(), SOURCE.replace('alpha', 'omega'), 'a stale step runs nothing');
        await writeOutside(f, 'two', 'deux');
        // Before the re-sync's delay ends: the page has not been shown "deux".
        f.webview.send({ type: 'history', kind: 'undo', steps: 1, baseVersion: f.webview.last().version });
        await f.session.settled();
        assert.ok(f.document.getText().includes('deux'), 'the step was not run over a change the page has not seen');
        assert.ok(f.webview.last().json !== undefined && f.webview.last().version === f.document.version, 'the page is shown it');
    });

    test('an edit dropped for another writer\'s change is told with the next document (editDropped), and only then', async () => {
        f = await open();
        const base = f.webview.last().version;
        await writeOutside(f, 'two', 'deux');
        // The page typed in the same moment, against the text before the change.
        f.webview.send({ type: 'edit', text: SOURCE.replace('Line one', 'QLine one'), baseVersion: base });
        await settle(f);
        assert.ok(!f.document.getText().includes('QLine'), 'the edit was not written over the change');
        assert.strictEqual(f.webview.last().editDropped, true);
        await writeOutside(f, 'deux', 'two');
        await settle(f);
        assert.strictEqual(f.webview.last().editDropped, undefined);
    });

    test('a write the page asked for is told as requested, and taking it back is the page\'s own', async () => {
        f = await open();
        // A code action asked for from the page (its id unknown here: the session only notes the request).
        f.webview.send({ type: 'runAction', id: 'none' });
        await f.session.settled();
        await writeOutside(f, 'alpha', 'beta');
        await settle(f);
        assert.strictEqual(f.webview.last().requested, true);
        await history(f, 'undo');
        assert.strictEqual(f.document.getText(), SOURCE);
        assert.deepStrictEqual(f.webview.last().history, { kind: 'undo', outside: false });
    });

    test('an undo VS Code runs on its own — the Edit menu, a text editor of the file — is told as one', async () => {
        f = await open();
        await writeOutside(f, 'alpha', 'omega');
        await settle(f);
        await vscode.commands.executeCommand('undo');
        await settle(f);
        assert.deepStrictEqual(f.webview.last().history, { kind: 'undo', outside: true });
    });

    test('with the panel not the active editor, VS Code\'s undo is not run for the page', async () => {
        f = await open({ active: () => false });
        await writeOutside(f, 'alpha', 'omega');
        await settle(f);
        await history(f, 'undo');
        assert.strictEqual(f.document.getText(), SOURCE.replace('alpha', 'omega'));
        // A step of the page's own still ends as the page shows it: its text is written.
        const typed = SOURCE.replace('alpha', 'omega').replace('Line one', 'QLine one');
        await pageEdit(f, typed);
        await history(f, 'undo', 1, SOURCE.replace('alpha', 'omega'));
        assert.strictEqual(f.document.getText(), SOURCE.replace('alpha', 'omega'));
    });

    test('a read-only document runs no undo for the page', async () => {
        const readOnly: ReadOnly = { reason: 'not-writable', openFile: false };
        f = await open({ readOnlyOf: () => Promise.resolve(readOnly) });
        await writeOutside(f, 'alpha', 'omega');
        await settle(f);
        await history(f, 'undo');
        assert.strictEqual(f.document.getText(), SOURCE.replace('alpha', 'omega'));
    });

    test('B1: another writer changes the file while VS Code\'s redo runs for the page\'s step: nothing written over it, the page is shown it', async () => {
        f = await open();
        const posted = f.webview.documents().length;
        // The page redid a step of its own; VS Code has nothing to redo, so the host waits for a change that never comes.
        f.webview.send({ type: 'history', kind: 'redo', steps: 1, baseVersion: f.webview.last().version, text: SOURCE.replace('Line one', 'ALine one') });
        await delay(60);
        await writeOutside(f, 'two', 'deux');
        await settle(f);
        await delay(400);
        await f.session.settled();
        assert.ok(f.document.getText().includes('deux'), `the other writer's change stays: ${JSON.stringify(f.document.getText())}`);
        assert.ok(!f.document.getText().includes('ALine'), 'the page\'s text was not written over it');
        assert.ok(f.webview.documents().length > posted, 'the page is shown the file');
        assert.strictEqual(f.webview.last().version, f.document.version);
        assert.strictEqual(f.webview.last().history, undefined, 'another writer\'s change, not an undo');
    });

    test('B1: with more steps to run, VS Code\'s undo does not go on into another writer\'s change that came meanwhile', async () => {
        f = await open();
        f.webview.send({ type: 'history', kind: 'undo', steps: 2, baseVersion: f.webview.last().version, text: SOURCE.replace('Line one', 'ALine one') });
        await delay(60);
        await writeOutside(f, 'two', 'deux');
        await delay(800);
        await settle(f);
        assert.ok(f.document.getText().includes('deux'), `not undone by the page's step: ${JSON.stringify(f.document.getText())}`);
        assert.ok(!f.document.getText().includes('ALine'));
        assert.strictEqual(f.webview.last().version, f.document.version);
    });

    test('N1: a step of the page\'s own on a read-only document is answered with the document, as a refused edit is', async () => {
        const readOnly: ReadOnly = { reason: 'not-writable', openFile: false };
        f = await open({ readOnlyOf: () => Promise.resolve(readOnly) });
        const posted = f.webview.documents().length;
        await history(f, 'undo', 1, SOURCE.replace('Line one', 'ALine one'));
        assert.strictEqual(f.document.getText(), SOURCE);
        assert.strictEqual(f.webview.documents().length, posted + 1, 'the page, which took its step back already, is shown the text again');
    });

    test('S2: Ctrl+Z pressed twice before the first answer arrives takes back two of VS Code\'s steps; held down, as many as pressed', async () => {
        f = await open();
        await writeOutside(f, 'alpha', 'omega');
        await writeOutside(f, 'two', 'deux');
        await writeOutside(f, 'one', 'uno');
        await settle(f);
        const base = f.webview.last().version;
        // Two presses on the same document: the second before the answer to the first.
        f.webview.send({ type: 'history', kind: 'undo', steps: 1, baseVersion: base });
        f.webview.send({ type: 'history', kind: 'undo', steps: 1, baseVersion: base });
        await settle(f);
        assert.strictEqual(f.document.getText(), SOURCE.replace('alpha', 'omega'), 'both presses ran');
        // Held: the redo key three times on the document the last answer posted, the next ones before their answers.
        const again = f.webview.last().version;
        for (let i = 0; i < 3; i++) {
            f.webview.send({ type: 'history', kind: 'redo', steps: 1, baseVersion: again });
        }
        await settle(f);
        assert.strictEqual(f.document.getText(), SOURCE.replace('alpha', 'omega').replace('two', 'deux').replace('one', 'uno'), 'two redone; the third finds nothing to redo');
        assert.strictEqual(f.webview.last().version, f.document.version);
    });

    test('S2: held down, a press made on the first answer still runs after the second answer was posted', async () => {
        f = await open();
        await writeOutside(f, 'alpha', 'omega');
        await writeOutside(f, 'two', 'deux');
        await writeOutside(f, 'one', 'uno');
        await settle(f);
        const posted = f.webview.documents().length;
        const base = f.webview.last().version;
        // The key repeat overlaps the answers: two presses on the document shown, both answered…
        f.webview.send({ type: 'history', kind: 'undo', steps: 1, baseVersion: base });
        f.webview.send({ type: 'history', kind: 'undo', steps: 1, baseVersion: base });
        await settle(f);
        const answers = f.webview.documents().slice(posted);
        assert.strictEqual(answers.length, 2, 'one answer to each press');
        // …and the third pressed once the first answer arrived, reaching the host after the second was posted.
        await history(f, 'undo', 1, undefined, answers[0].version);
        assert.strictEqual(f.document.getText(), SOURCE, 'all three presses ran');
        assert.strictEqual(f.webview.last().version, f.document.version);
    });

    test('S2: a press made before another writer\'s change was shown is still dropped', async () => {
        f = await open();
        await writeOutside(f, 'alpha', 'omega');
        await settle(f);
        const base = f.webview.last().version;
        await history(f, 'undo');
        await writeOutside(f, 'two', 'deux');
        await settle(f);
        // Pressed against the document before the undo's answer, arriving after another writer's change was shown.
        await history(f, 'undo', 1, undefined, base);
        assert.ok(f.document.getText().includes('deux'), 'the change the press never saw is not undone by it');
    });

    test('N4: a change that came and went while the page reported its caret is still told (reportCaret)', async () => {
        const fx = f = await open();
        const reports = () => fx.webview.posted.filter(m => m.type === 'reportCaret').length;
        const before = reports();
        await writeOutside(f, 'alpha', 'omega');
        await writeOutside(f, 'omega', 'alpha');
        f.webview.send({ type: 'caret', baseVersion: f.webview.last().version, position: { line: 2, character: 3 } });
        await settle(f);
        assert.strictEqual(reports(), before + 1);
    });

    test('N2: VS Code\'s steps for a step the page dropped stop at the text it started from, however many the page counted', async () => {
        f = await open();
        const first = SOURCE.replace('Line one', 'ALine one');
        const second = first.replace('Line two', 'BLine two');
        await pageEdit(f, first);
        await pageEdit(f, second);
        f.webview.send({ type: 'history', kind: 'undo', steps: 3, baseVersion: f.webview.last().version, until: first });
        await settle(f);
        assert.strictEqual(f.document.getText(), first, 'one of VS Code\'s steps, not three');
        assert.deepStrictEqual(f.webview.last().history, { kind: 'undo', outside: false });
    });

    test('a text\'s fingerprint is its length and a hash of its code units', () => {
        assert.strictEqual(textPrint('abc'), textPrint('abc'));
        assert.notStrictEqual(textPrint('abc'), textPrint('abd'));
        assert.notStrictEqual(textPrint('a'), textPrint('a\u0000'));
    });
});
