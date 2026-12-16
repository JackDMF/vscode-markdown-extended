import * as puppeteer from 'puppeteer';

/**
 * What VS Code gives every webview for its theme: the theme's colours as
 * `--vscode-*` variables and a class on the body, the body painted with them.
 * The values are VS Code 1.139's — the theme file's own colours
 * (`extensions/theme-defaults/themes/*.json`), and for a colour the theme does
 * not set, the default the workbench's colour registry gives it. A colour the
 * registry leaves unset for a theme (`null`, as most of High Contrast's
 * backgrounds are) is no variable in the page either, so a stylesheet's
 * fallback is what shows — as in the real webview.
 *
 * Only the variables the editor's page reads are listed (and
 * `editor-foreground`, which paints the body as a webview's is painted);
 * `editorCss.test.ts` holds the stylesheet to reading workbench variables, and
 * these are what make the page tests and their screenshots render as VS Code
 * would. High Contrast sets no `toolbar-hoverBackground`,
 * `toolbar-activeBackground`, `inputOption-activeBackground` or
 * `menu-selectionBackground`: its hover is `toolbar-hoverOutline`, its menu
 * selection `menu-selectionBorder`.
 *
 * Also listed: what VS Code's webview default styles read (`webviewDefaults.ts`)
 * — `textPreformat-*`, `textBlockQuote-*`, `keybindingLabel-*`,
 * `scrollbarSlider-*`, `editor-findMatch*` — and the change bars' `editorGutter-*` — from the theme file where it sets
 * them, else the colour registry of VS Code 1.142.0
 * (`out/vs/workbench/workbench.desktop.main.js`, `registerColor`).
 * `--monaco-monospace-font`, which the defaults' `code` reads, is no webview
 * variable: the workbench sets it on its own window
 * (`.monaco-workbench.windows` in `workbench.desktop.main.css`), not in the
 * webview, so it is unset in the page as in VS Code.
 */
export interface Theme {
    name: string;
    /** The body's class, as VS Code sets it: `vscode-light`, `vscode-dark`, `vscode-high-contrast`. */
    bodyClass: string;
    /** The body's `data-vscode-theme-id`, as VS Code sets it: the theme's id (`Light Modern`; before VS Code 1.142 `Default Light Modern`). */
    id: string;
    variables: Record<string, string>;
}

/**
 * The variables VS Code gives every webview whatever the theme, with its
 * settings at their defaults: VS Code 1.142.0's `getWebviewThemeData`
 * (`out/vs/workbench/workbench.desktop.main.js`) — the workbench's font for
 * this platform, `normal` and `13px`; the editor's default font, weight and
 * size (`EDITOR_FONT_DEFAULTS`); `editor.fontLigatures` off. The webview reads
 * the platform it runs on, and so does the page's browser here.
 */
const FONTS: Record<string, string> = {
    'font-family': process.platform === 'win32' ? '"Segoe WPC", "Segoe UI", sans-serif'
        : process.platform === 'darwin' ? '-apple-system, BlinkMacSystemFont, sans-serif'
            : 'system-ui, "Ubuntu", "Droid Sans", sans-serif',
    'font-weight': 'normal',
    'font-size': '13px',
    'editor-font-family': process.platform === 'win32' ? 'Consolas, \'Courier New\', monospace'
        : process.platform === 'darwin' ? 'Menlo, Monaco, \'Courier New\', monospace'
            : '\'Droid Sans Mono\', monospace',
    'editor-font-weight': 'normal',
    'editor-font-size': process.platform === 'darwin' ? '12px' : '14px',
    'editor-font-feature-settings': '"liga" off, "calt" off',
};

/** How the page is shown beside its theme: what VS Code's settings give every webview. */
export interface HostSettings {
    /** `accessibility.underlineLinks`: `--text-link-decoration` is `underline`, else `none` (the default). */
    underlineLinks?: boolean;
}

export const LIGHT_MODERN: Theme = {
    name: 'Light Modern',
    bodyClass: 'vscode-light',
    id: 'Light Modern',
    variables: {
        ...FONTS,
        'foreground': '#3b3b3b',
        'descriptionForeground': '#3b3b3b',
        'disabledForeground': 'rgba(97, 97, 97, 0.5)',
        'focusBorder': '#005fb8',
        'editor-background': '#ffffff',
        'editorGutter-addedBackground': '#2ea043',
        'editorGutter-modifiedBackground': '#005fb8',
        'editorGutter-deletedBackground': '#f85149',
        'editor-foreground': '#3b3b3b',
        'textLink-foreground': '#005fb8',
        'textLink-activeForeground': '#005fb8',
        'widget-border': '#e5e5e5',
        'widget-shadow': 'rgba(0, 0, 0, 0.16)',
        'editorWidget-background': '#f8f8f8',
        'editorWidget-foreground': '#3b3b3b',
        'editorWidget-border': '#c8c8c8',
        'editorGroupHeader-tabsBackground': '#e5e5e5',
        'editorGroupHeader-tabsBorder': '#e5e5e5',
        'toolbar-hoverBackground': 'rgba(184, 184, 184, 0.31)',
        'toolbar-activeBackground': 'rgba(166, 166, 166, 0.31)',
        'menu-background': '#ffffff',
        'menu-foreground': '#3b3b3b',
        'menu-border': '#cecece',
        'menu-selectionBackground': '#005fb8',
        'menu-selectionForeground': '#ffffff',
        'menu-separatorBackground': '#d4d4d4',
        'input-background': '#ffffff',
        'input-foreground': '#3b3b3b',
        'input-border': '#cecece',
        'input-placeholderForeground': '#767676',
        'inputOption-activeBackground': '#bed6ed',
        'inputOption-activeBorder': '#005fb8',
        'inputOption-activeForeground': '#000000',
        'button-background': '#005fb8',
        'button-foreground': '#ffffff',
        'button-hoverBackground': '#0258a8',
        'button-border': 'rgba(0, 0, 0, 0.1)',
        'button-secondaryBackground': '#e5e5e5',
        'button-secondaryForeground': '#3b3b3b',
        'button-secondaryHoverBackground': '#cccccc',
        'editor-selectionBackground': '#add6ff',
        'editor-inactiveSelectionBackground': '#e5ebf1',
        'editorCodeLens-foreground': '#919191',
        'editorHoverWidget-background': '#f8f8f8',
        'editorHoverWidget-foreground': '#3b3b3b',
        'editorHoverWidget-border': '#c8c8c8',
        'editorSuggestWidget-background': '#f8f8f8',
        'editorSuggestWidget-foreground': '#3b3b3b',
        'editorSuggestWidget-border': '#c8c8c8',
        'editorSuggestWidget-selectedBackground': '#e8e8e8',
        'editorSuggestWidget-selectedForeground': '#000000',
        'list-hoverBackground': '#f2f2f2',
        'list-activeSelectionBackground': '#e8e8e8',
        'list-activeSelectionForeground': '#000000',
        'editorError-foreground': '#e51400',
        'editorWarning-foreground': '#bf8803',
        'inputValidation-infoBackground': '#d6ecf2',
        'editorInfo-foreground': '#1a85ff',
        'editorIndentGuide-background1': '#d3d3d3',
        'textPreformat-foreground': '#3b3b3b',
        'textPreformat-background': 'rgba(0, 0, 0, 0.12)',
        'textBlockQuote-background': '#f8f8f8',
        'textBlockQuote-border': '#e5e5e5',
        'keybindingLabel-background': 'rgba(221, 221, 221, 0.4)',
        'keybindingLabel-foreground': '#3b3b3b',
        'keybindingLabel-border': 'rgba(204, 204, 204, 0.4)',
        'keybindingLabel-bottomBorder': 'rgba(187, 187, 187, 0.4)',
        'scrollbarSlider-background': 'rgba(100, 100, 100, 0.4)',
        'scrollbarSlider-hoverBackground': 'rgba(100, 100, 100, 0.7)',
        'scrollbarSlider-activeBackground': 'rgba(0, 0, 0, 0.6)',
        'scrollbar-shadow': '#dddddd',
        'textCodeBlock-background': 'rgba(220, 220, 220, 0.4)',
        'editor-findMatchBackground': '#a8ac94',
        'editor-findMatchHighlightBackground': 'rgba(234, 92, 0, 0.33)',
    },
};

export const DARK_MODERN: Theme = {
    name: 'Dark Modern',
    bodyClass: 'vscode-dark',
    id: 'Default Dark Modern',
    variables: {
        ...FONTS,
        'foreground': '#cccccc',
        'descriptionForeground': '#9d9d9d',
        'disabledForeground': 'rgba(204, 204, 204, 0.5)',
        'focusBorder': '#0078d4',
        'editor-background': '#1f1f1f',
        'editorGutter-addedBackground': '#2ea043',
        'editorGutter-modifiedBackground': '#0078d4',
        'editorGutter-deletedBackground': '#f85149',
        'editor-foreground': '#cccccc',
        'textLink-foreground': '#4daafc',
        'textLink-activeForeground': '#4daafc',
        'widget-border': '#313131',
        'widget-shadow': 'rgba(0, 0, 0, 0.36)',
        'editorWidget-background': '#202020',
        'editorWidget-foreground': '#cccccc',
        'editorWidget-border': '#454545',
        'editorGroupHeader-tabsBackground': '#2b2b2b',
        'editorGroupHeader-tabsBorder': '#2b2b2b',
        'toolbar-hoverBackground': 'rgba(90, 93, 94, 0.31)',
        'toolbar-activeBackground': 'rgba(99, 102, 103, 0.31)',
        'menu-background': '#1f1f1f',
        'menu-foreground': '#cccccc',
        'menu-selectionBackground': '#0078d4',
        'menu-selectionForeground': '#ffffff',
        'menu-separatorBackground': '#606060',
        'input-background': '#313131',
        'input-foreground': '#cccccc',
        'input-border': '#3c3c3c',
        'input-placeholderForeground': '#989898',
        'inputOption-activeBackground': 'rgba(36, 137, 219, 0.51)',
        'inputOption-activeBorder': '#2488db',
        'inputOption-activeForeground': '#ffffff',
        'button-background': '#0078d4',
        'button-foreground': '#ffffff',
        'button-hoverBackground': '#026ec1',
        'button-border': 'rgba(255, 255, 255, 0.1)',
        'button-secondaryBackground': 'rgba(0, 0, 0, 0)',
        'button-secondaryForeground': '#cccccc',
        'button-secondaryHoverBackground': '#2b2b2b',
        'editor-selectionBackground': '#264f78',
        'editor-inactiveSelectionBackground': '#3a3d41',
        'editorCodeLens-foreground': '#999999',
        'editorHoverWidget-background': '#202020',
        'editorHoverWidget-foreground': '#cccccc',
        'editorHoverWidget-border': '#454545',
        'editorSuggestWidget-background': '#202020',
        'editorSuggestWidget-foreground': '#cccccc',
        'editorSuggestWidget-border': '#454545',
        'editorSuggestWidget-selectedBackground': '#04395e',
        'editorSuggestWidget-selectedForeground': '#ffffff',
        'list-hoverBackground': '#2a2d2e',
        'list-activeSelectionBackground': '#04395e',
        'list-activeSelectionForeground': '#ffffff',
        'editorError-foreground': '#f85149',
        'editorWarning-foreground': '#cca700',
        'inputValidation-infoBackground': '#063b49',
        'editorInfo-foreground': '#3794ff',
        'editorIndentGuide-background1': '#404040',
        'textPreformat-foreground': '#d0d0d0',
        'textPreformat-background': '#3c3c3c',
        'textBlockQuote-background': '#2b2b2b',
        'textBlockQuote-border': '#616161',
        'keybindingLabel-background': 'rgba(128, 128, 128, 0.17)',
        'keybindingLabel-foreground': '#cccccc',
        'keybindingLabel-border': 'rgba(51, 51, 51, 0.6)',
        'keybindingLabel-bottomBorder': 'rgba(68, 68, 68, 0.6)',
        'scrollbarSlider-background': 'rgba(121, 121, 121, 0.4)',
        'scrollbarSlider-hoverBackground': 'rgba(100, 100, 100, 0.7)',
        'scrollbarSlider-activeBackground': 'rgba(191, 191, 191, 0.4)',
        'scrollbar-shadow': '#000000',
        'textCodeBlock-background': 'rgba(10, 10, 10, 0.4)',
        'editor-findMatchBackground': '#9e6a03',
        'editor-findMatchHighlightBackground': 'rgba(234, 92, 0, 0.33)',
    },
};

/** Dark High Contrast: borders where the other themes have surfaces; most backgrounds are unset. */
export const HC_DARK: Theme = {
    name: 'Dark High Contrast',
    bodyClass: 'vscode-high-contrast',
    id: 'Default High Contrast',
    variables: {
        ...FONTS,
        'contrastBorder': '#6fc3df',
        'foreground': '#ffffff',
        'descriptionForeground': 'rgba(255, 255, 255, 0.7)',
        'disabledForeground': '#a5a5a5',
        'focusBorder': '#f38518',
        'editor-background': '#000000',
        'editorGutter-addedBackground': '#487e02',
        'editorGutter-modifiedBackground': '#1b81a8',
        'editorGutter-deletedBackground': '#f48771',
        'editor-foreground': '#ffffff',
        'textLink-foreground': '#21a6ff',
        'textLink-activeForeground': '#21a6ff',
        'widget-border': '#6fc3df',
        'editorWidget-background': '#0c141f',
        'editorWidget-foreground': '#ffffff',
        'editorWidget-border': '#6fc3df',
        'editorGroupHeader-border': '#6fc3df',
        'toolbar-hoverOutline': '#f38518',
        'menu-background': '#000000',
        'menu-foreground': '#ffffff',
        'menu-border': '#6fc3df',
        'menu-selectionBorder': '#f38518',
        'menu-separatorBackground': '#6fc3df',
        'input-background': '#000000',
        'input-foreground': '#ffffff',
        'input-border': '#6fc3df',
        'input-placeholderForeground': 'rgba(255, 255, 255, 0.7)',
        'inputOption-activeBorder': '#6fc3df',
        'inputOption-activeForeground': '#ffffff',
        'button-foreground': '#ffffff',
        'button-border': '#6fc3df',
        'button-secondaryForeground': '#ffffff',
        'editor-selectionBackground': '#ffffff',
        'editorCodeLens-foreground': '#999999',
        'editorHoverWidget-background': '#0c141f',
        'editorHoverWidget-foreground': '#ffffff',
        'editorHoverWidget-border': '#6fc3df',
        'editorSuggestWidget-background': '#0c141f',
        'editorSuggestWidget-foreground': '#ffffff',
        'editorSuggestWidget-border': '#6fc3df',
        'editorError-foreground': '#f48771',
        'editorWarning-foreground': '#ffd370',
        'inputValidation-infoBackground': '#000000',
        'editorInfo-foreground': '#3794ff',
        'editorIndentGuide-background1': '#ffffff',
        // `textPreformat-background`, `textBlockQuote-background` and both find-match colours are `null` in High Contrast.
        'textPreformat-foreground': '#ffffff',
        'textBlockQuote-border': '#ffffff',
        'keybindingLabel-background': 'rgba(0, 0, 0, 0)',
        'keybindingLabel-foreground': '#ffffff',
        'keybindingLabel-border': '#6fc3df',
        'keybindingLabel-bottomBorder': '#6fc3df',
        'scrollbarSlider-background': 'rgba(111, 195, 223, 0.6)',
        'scrollbarSlider-hoverBackground': 'rgba(111, 195, 223, 0.8)',
        'scrollbarSlider-activeBackground': '#6fc3df',
        // `scrollbar-shadow` is unset in High Contrast; the on-state's border falls back to this.
        'contrastActiveBorder': '#f38518',
        'textCodeBlock-background': '#000000',
    },
};

/**
 * Light+, the older light default: Light Modern's variables with the two the
 * bar's title reads set as Light+ has them — a description colour that is not
 * the text colour (`#717171`) on a darker widget ground (`#f3f3f3`).
 */
export const LIGHT_PLUS: Theme = {
    ...LIGHT_MODERN,
    name: 'Light+',
    id: 'Default Light+',
    variables: {
        ...LIGHT_MODERN.variables, 'descriptionForeground': '#717171', 'editorWidget-background': '#f3f3f3',
        // The change bars (1B): Light+ sets none, the colour registry's light defaults show.
        'editorGutter-addedBackground': '#48985d', 'editorGutter-modifiedBackground': '#2090d3', 'editorGutter-deletedBackground': '#e51400',
    },
};

/**
 * The theme as a stylesheet: its variables and the host's on `:root`, as VS
 * Code sets them on the webview's `<html>`. The `<html>` itself is left
 * unpainted, as VS Code leaves it, so a user stylesheet's body background
 * fills the whole page (the canvas takes it), not only the body's box. The
 * editor's background VS Code paints behind the frame is drawn as the body's,
 * in a cascade layer of its own after the webview's defaults: the same canvas
 * where no stylesheet paints the body, and any stylesheet's body background
 * wins over it. The body's colour and font are the defaults' and the page's own.
 */
export function themeCss(theme: Theme, settings: HostSettings = {}): string {
    const vars = Object.entries(theme.variables).map(([name, value]) => `    --vscode-${name}: ${value};`);
    vars.push(`    --text-link-decoration: ${settings.underlineLinks ? 'underline' : 'none'};`);
    return `:root {\n${vars.join('\n')}\n}\n@layer mep-test-ground {\n    body {\n        background-color: var(--vscode-editor-background);\n    }\n}`;
}

/** Put `theme` on the page, replacing the one it had: the variables and the body's theme class. */
export async function applyTheme(page: puppeteer.Page, theme: Theme, settings: HostSettings = {}): Promise<void> {
    await page.evaluate((css, bodyClass, id) => {
        let style = document.getElementById('mep-test-theme');
        if (!style) {
            style = document.createElement('style');
            style.id = 'mep-test-theme';
            document.head.append(style);
        }
        style.textContent = css;
        document.body.classList.remove('vscode-light', 'vscode-dark', 'vscode-high-contrast');
        document.body.classList.add(bodyClass);
        document.body.dataset.vscodeThemeId = id;
    }, themeCss(theme, settings), theme.bodyClass, theme.id);
    // VS Code's webviews answer `prefers-color-scheme` by the machine's setting, not by the theme's kind.
    // Emulated here is a machine set as the theme is: a stylesheet that follows it (Daniel's petrol one)
    // shows its light face in Light Modern. A theme chosen against the machine is not what these suites show.
    await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme.bodyClass === 'vscode-light' ? 'light' : 'dark' }]);
}
