import * as assert from 'assert';
import * as vscode from 'vscode';
import { baseLabel, diffTabFor, readBase, reviewColumn } from '../../../src/editor/host/review';
import { TabGroupsView, VISUAL_EDITOR_VIEW_TYPE } from '../../../src/editor/host/viewType';

const FILE = vscode.Uri.file('/garden/lesson.md');
const OTHER = vscode.Uri.file('/garden/other.md');

const git = (ref: string, path = '/garden/lesson.md') => vscode.Uri.from({ scheme: 'git', path, query: JSON.stringify({ path, ref }) });

const diff = (modified = FILE, original = git('~')) => new vscode.TabInputTextDiff(original, modified);
const visual = (uri = FILE) => new vscode.TabInputCustom(uri, VISUAL_EDITOR_VIEW_TYPE);

/** VS Code's tab groups as an extension sees them: per group its tabs' inputs and which is in front; the group `active` has the focus. */
function groupsOf(groups: { tabs: unknown[]; front?: number }[], active = 0): TabGroupsView {
    const all = groups.map(({ tabs, front = 0 }, g) => {
        const group = { viewColumn: g + 1, isActive: g === active } as unknown as { tabs: vscode.Tab[]; activeTab?: vscode.Tab };
        group.tabs = tabs.map((input, i) => ({ input, label: `tab ${g + 1}.${i + 1}`, isActive: i === front }) as unknown as vscode.Tab);
        group.activeTab = group.tabs[front];
        return group as unknown as vscode.TabGroup;
    });
    return { all, activeTabGroup: all[active] };
}

suite('Editor review entry: the diff a command is run for', () => {
    test('the title button\'s uri: the active group\'s diff before the same diff in another group', () => {
        const found = diffTabFor(FILE, groupsOf([{ tabs: [diff()] }, { tabs: [diff(FILE, git('HEAD'))] }], 1));
        assert.strictEqual(found?.group.viewColumn, 2);
        assert.strictEqual(found?.original.toString(), git('HEAD').toString());
        assert.strictEqual(found?.modified.toString(), FILE.toString());
        assert.strictEqual(found?.tab.label, 'tab 2.1');
    });

    test('a diff beside, not in focus: in front of its group before one in the background', () => {
        const groups = groupsOf([{ tabs: [visual(OTHER)] }, { tabs: [diff(FILE, git('HEAD')), visual()], front: 1 }, { tabs: [diff()] }]);
        assert.strictEqual(diffTabFor(FILE, groups)?.group.viewColumn, 3);
        assert.strictEqual(diffTabFor(FILE, groupsOf([{ tabs: [visual(OTHER), diff()] }]))?.tab.label, 'tab 1.2', 'one in the background is still the uri\'s');
    });

    test('the right side decides: no diff whose left side is the uri, no diff of another file', () => {
        assert.strictEqual(diffTabFor(FILE, groupsOf([{ tabs: [diff(OTHER, FILE)] }])), undefined);
    });

    test('without a uri (the palette) the active tab only: a text diff there, else none', () => {
        assert.strictEqual(diffTabFor(undefined, groupsOf([{ tabs: [diff(OTHER)] }]))?.modified.toString(), OTHER.toString());
        assert.strictEqual(diffTabFor(undefined, groupsOf([{ tabs: [visual(), diff()] }])), undefined, 'a diff in the background is not meant');
        assert.strictEqual(diffTabFor(undefined, groupsOf([{ tabs: [visual()] }, { tabs: [diff()] }])), undefined, 'nor one in another group');
        assert.strictEqual(diffTabFor(undefined, groupsOf([{ tabs: [] }])), undefined, 'no tab at all');
    });
});

suite('Editor review entry: the earlier version', () => {
    test('a version from git by its file and ref, a commit by 8 of its hash', () => {
        const hash = '0123456789abcdef0123456789abcdef01234567';
        for (const [ref, label] of [
            ['HEAD', 'lesson.md (HEAD)'], ['~', 'lesson.md (Index)'], ['', 'lesson.md (Index)'],
            [hash, 'lesson.md (01234567)'], [`${hash}^`, 'lesson.md (01234567^)'], ['main', 'lesson.md (main)'], ['deadbeef', 'lesson.md (deadbeef)'],
        ]) {
            assert.strictEqual(baseLabel(git(ref), 'lesson.md (Working Tree)'), label, ref);
        }
        assert.strictEqual(baseLabel(git('HEAD', '/c:/Garden/My lesson.md'), 'x'), 'My lesson.md (HEAD)', 'a Windows path');
        assert.strictEqual(baseLabel(vscode.Uri.from({ scheme: 'git', path: '/garden/lesson.md', query: 'odd' }), 'x'), 'lesson.md', 'a query that is not the git extension\'s');
    });

    test('Compare with Saved is the saved version; any other the left part of the tab\'s label, or the label', () => {
        assert.strictEqual(baseLabel(FILE.with({ scheme: 'showModifications' }), 'lesson.md (in file) ↔ lesson.md'), 'Saved version');
        assert.strictEqual(baseLabel(OTHER, 'other.md ↔ lesson.md'), 'other.md');
        assert.strictEqual(baseLabel(FILE.with({ scheme: 'vscode-local-history' }), 'lesson.md (File Saved • Today) ↔ lesson.md'), 'lesson.md (File Saved • Today)');
        assert.strictEqual(baseLabel(OTHER, 'Suggested lesson'), 'Suggested lesson');
    });

    test('its text is read as a document: an untitled file too; what cannot be opened is undefined, never thrown', async () => {
        const untitled = await vscode.workspace.openTextDocument({ language: 'markdown', content: '# Untitled\n' });
        assert.strictEqual(await readBase(untitled.uri), '# Untitled\n');
        assert.strictEqual(await readBase(vscode.Uri.file('/no/such/folder/lesson.md')), undefined);
        assert.strictEqual(await readBase(vscode.Uri.from({ scheme: 'mep-no-such-scheme', path: '/lesson.md' })), undefined);
    });
});

suite('Editor review entry: the Visual Editor that shows the changes', () => {
    const diffIn = (groups: TabGroupsView) => {
        const found = diffTabFor(FILE, groups);
        assert.ok(found);
        return found;
    };

    test('none open: the diff\'s group', () => {
        const groups = groupsOf([{ tabs: [visual(OTHER)] }, { tabs: [diff()] }], 1);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), undefined, groups), 2);
    });

    test('one open in another group, in the background too: there', () => {
        const groups = groupsOf([{ tabs: [diff()] }, { tabs: [visual(OTHER), visual()] }]);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), undefined, groups), 2);
    });

    test('two open: the one active last; one that is gone is not asked for', () => {
        const groups = groupsOf([{ tabs: [diff(), visual()] }, { tabs: [visual()] }]);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), 2, groups), 2);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), 1, groups), 1);
        assert.strictEqual(reviewColumn(FILE, diffIn(groups), 3, groups), 1);
    });
});
