import * as vscode from 'vscode';
import * as path from 'path';
import { ExtensionContext } from '../common/extensionContext';
import { MarkdownDocument } from '../common/markdownDocument';
import { ContributesService } from '../contributes/contributesService';
import { MarkdownItEnv } from '../common/interfaces';
import { Config, DefaultStylesMode } from '../common/config';
import { readContributeFile } from '../contributes/tools';
import { slugBuilder } from '../../syntax/headingSlug';

/**
 * Escape HTML special characters to prevent XSS. Safe in text and in quoted
 * attribute values alike; the one copy for the extension host.
 */
export function escapeHtml(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

export function renderPage(
    document: MarkdownDocument | vscode.TextDocument,
    injectStyle?: string
): string {
    let doc: MarkdownDocument = undefined;
    if (document instanceof MarkdownDocument)
        {doc = document;}
    else if (document.getText)
        {doc = new MarkdownDocument(document);}

    const title = escapeHtml(doc.meta.raw.title || path.basename(doc.document.uri.fsPath));
    const styles = getStyles(doc.document.uri, injectStyle);
    const scripts = getScripts();
    const html = renderHTML(doc);
    // Set the preview body theme class so theme-aware stylesheets render in the
    // chosen mode (markdownExtended.exportTheme: light | dark | auto). Keep
    // `vscode-body` too, as we cannot tell whether a user style URL is a theme.
    const mdClass = `markdown-body vscode-body vscode-${Config.instance.scoped(doc.document.uri).exportTheme}`;
    
    // Use template literal directly instead of eval()
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<title>${title}</title>
${styles}
</head>
<body class="${mdClass}">
<div class="content">
    ${html}
</div>
${scripts}
</body>
</html>`;
}

export function renderHTML(doc: MarkdownDocument): string {
    // VS Code's engine gives a heading its id from `env.slugifier` when the
    // render brings one, and from a stateless slugifier when not — then two
    // headings of the same text share an id. Bring the preview's builder, so a
    // repeated heading gets `-1`, `-2` as it does there. A heading's explicit
    // `{#id}` takes its slug too, and is given its id back by the rule
    // VS Code's calls after it (`src/plugin/markdownItAttrs.ts`).
    const slug = slugBuilder();
    const env: MarkdownItEnv = {
        htmlExporter: {
            uri: doc.document.uri,
            workspaceFolder: getworkspaceFolder(doc.document.uri),
            vsUri: getVsUri(doc.document.uri),
            embedImage: true,
            embedFiles: Config.instance.scoped(doc.document.uri).exportEmbedFiles,
        },
        slugifier: { add: (heading: string) => ({ value: slug(heading) }) },
    }
    const markdown = ExtensionContext.current.markdown;
    const content = markdown.render(doc.content, env);
    return content.trim();
}
function getworkspaceFolder(uri): vscode.Uri {
    const root = vscode.workspace.getWorkspaceFolder(uri);
    return (root && root.uri) ? root.uri : undefined;
}
function getVsUri(uri: vscode.Uri): string {
    const root = vscode.workspace.getWorkspaceFolder(uri);
    const p = (root && root.uri) ? '/' + root.uri.fsPath + '/' : "";
    // FIXME: vscode has a bug encoding shared path, which cannot be replaced
    // nor can vscode display images if workspace is in a shared folder.
    // FIXME: can special chr exists in uri that need escape when use regex?
    return "vscode-resource:" + encodeURI(p.replace(/[\\/]+/g, '/'));
}

function getStyles(uri: vscode.Uri, injectStyle?: string): string {
    const styles: string[] = [];

    // official + third-party are de-duplicated together (globally) so an asset
    // shipped by both kinds of extension is inlined once; user styles stay last.
    const contributes = ContributesService.instance;
    const contributed = contributes.styles.contributed();
    const official = contributed.official;
    const thirdParty = contributed.thirdParty;
    const user = contributes.styles.user(uri);

    if (injectStyle) {
        styles.push("");
        styles.push(contributes.createStyle(injectStyle, "injected by exporter"));
    }
    if (official) {
        styles.push("");
        styles.push("<!-- official styles start -->");
        styles.push(official);
        styles.push("<!-- official styles end -->");
    }
    if (thirdParty) {
        styles.push("");
        styles.push("<!-- third party styles start -->");
        styles.push(thirdParty);
        styles.push("<!-- third party styles end -->");
    }
    // Built-in accessible base stylesheet (export only) and the user's own
    // `markdown.styles`, in that order — see layerDefaultAndUserStyles.
    styles.push(...layerDefaultAndUserStyles(
        Config.instance.scoped(uri).exportDefaultStyles,
        user,
        layer => readContributeFile(
            ExtensionContext.current.vsContext.asAbsolutePath('styles/markdown-extended-default.css'), true, layer),
    ));
    styles.push("");
    return styles.join('\n');
}

/** The cascade layer the built-in sheet is put in under `always`. */
export const DEFAULT_STYLES_LAYER = 'markdown-extended-default';

/**
 * The built-in base stylesheet and the user's `markdown.styles` as the lines the
 * page carries. The built-in sheet always comes first. By default (`auto`) it is
 * a *fallback*, used only when the user has NOT provided their own
 * `markdown.styles`: then their CSS fully controls the export and we stay out of
 * the way (our body layout/theme rules would fight a custom stylesheet).
 * `always` is the user's choice to keep it under their own rules: the sheet goes
 * into a cascade layer, and a layer loses against every unlayered rule whatever
 * its specificity, so the user's plain `body {}` or `a {}` wins over the sheet's
 * `body.markdown-body` or `body.vscode-light a` (source order alone would not
 * decide that). `never` leaves it out. Set via
 * `markdownExtended.export.defaultStyles`.
 *
 * @param readDefault reads the built-in sheet, in the named cascade layer when
 * one is given; only called when the sheet is applied, and given no layer
 * unless the mode is `always`, so the other modes stay exactly as they were
 */
export function layerDefaultAndUserStyles(
    mode: DefaultStylesMode,
    user: string,
    readDefault: (layer?: string) => string,
): string[] {
    const lines: string[] = [];
    if (mode === 'always' || (mode === 'auto' && !user)) {
        const defaultStyles = mode === 'always' ? readDefault(DEFAULT_STYLES_LAYER) : readDefault();
        if (defaultStyles) {
            lines.push("");
            lines.push("<!-- markdown-extended default styles start -->");
            lines.push(defaultStyles);
            lines.push("<!-- markdown-extended default styles end -->");
        }
    }
    if (user) {
        lines.push("");
        lines.push("<!-- user styles start -->");
        lines.push(user);
        lines.push("<!-- user styles end -->");
    }
    return lines;
}
function getScripts(): string {
    const scripts: string[] = [];

    const thirdParty = ContributesService.instance.scripts.thirdParty();

    // if (official) {
    //     scripts.push("");
    //     scripts.push("<!-- official scripts start -->");
    //     scripts.push(official);
    //     scripts.push("<!-- official scripts end -->");
    // }
    if (thirdParty) {
        scripts.push("");
        scripts.push("<!-- third party scripts start -->");
        scripts.push(thirdParty);
        scripts.push("<!-- third party scripts end -->");
    }
    scripts.push("");
    return scripts.join('\n');
}

/**
 * Ensure markdown engine is initialized
 */
export async function ensureMarkdownEngine() {
    if (!ExtensionContext.current.isMarkdownInitialized) {
        await vscode.commands.executeCommand('markdown.api.render', 'init markdown engine');
    }
}

