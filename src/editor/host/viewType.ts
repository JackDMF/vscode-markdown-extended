import * as vscode from 'vscode';

/**
 * The Visual Editor's custom editor view type: registered by `provider.ts`,
 * and read by `session.ts` to tell whether a link it followed opened in the
 * Visual Editor. Its own module, so neither imports the other for it.
 */
export const VISUAL_EDITOR_VIEW_TYPE = 'markdownExtended.visualEditor';

/** The part of `vscode.window.tabGroups` that is read here; a test passes its own. */
export type TabGroupsView = Pick<vscode.TabGroups, 'all' | 'activeTabGroup'>;

/**
 * The editor groups with a Visual Editor tab over `uri`, as VS Code lists its
 * groups — tabs in the background too, and those VS Code restored and has not
 * made a page for yet. `vscode.openWith` opens a second Visual Editor in the
 * group it is run from unless it is told the group that has one.
 */
export function visualEditorColumns(uri: vscode.Uri, groups: TabGroupsView = vscode.window.tabGroups): vscode.ViewColumn[] {
    return groups.all
        .filter(group => group.tabs.some(tab => tab.input instanceof vscode.TabInputCustom
            && tab.input.viewType === VISUAL_EDITOR_VIEW_TYPE && tab.input.uri.toString() === uri.toString()))
        .map(group => group.viewColumn);
}
