import { ConfigReader } from "./configReader";
import * as vscode from 'vscode';
import * as fs from 'fs';
import { EMBED_FILES, EmbedFiles } from './dataUri';

/**
 * Configuration reader for markdown-extended settings.
 * Implements singleton pattern for consistent configuration access.
 */
/** Export settings resolved for one document — see Config.scoped(). */
export interface ScopedExportConfig {
    exportOutDirName: string;
    exportDefaultStyles: DefaultStylesMode;
    exportTheme: 'light' | 'dark';
    /** `markdownExtended.pdf.locale`: the print date's locale; empty for VS Code's language. */
    pdfLocale: string;
    /**
     * `markdownExtended.export.embedFiles`: which local files the export may
     * embed; `workspace` for a value it does not know (a hand-edited file).
     */
    exportEmbedFiles: EmbedFiles;
    puppeteerUserSetting: { pdf: Record<string, unknown>; image: Record<string, unknown> };
}

export class Config extends ConfigReader {
    private static _instance?: Config;
    
    /**
     * Private constructor to enforce singleton pattern
     */
    private constructor() {
        super('markdownExtended');
    }
    
    /**
     * Get the Config singleton instance
     */
    static get instance(): Config {
        if (!Config._instance) {
            Config._instance = new Config();
        }
        return Config._instance;
    }
    
    /**
     * Set a custom instance (for testing purposes only)
     * @internal
     */
    static _setInstance(instance: Config): void {
        Config._instance = instance;
    }
    
    /**
     * Reset the singleton instance (for testing purposes only)
     * @internal
     */
    static _reset(): void {
        if (Config._instance) {
            Config._instance.dispose();
            Config._instance = undefined;
        }
    }

    onChange(_e?: vscode.ConfigurationChangeEvent): void {
        // Configuration change handling can be added here if needed
    }

    /**
     * Read a setting that was renamed in v3.0, preferring the new (grouped) key
     * but falling back to the deprecated flat key when only the old one is set.
     * This keeps existing user settings working across the rename.
     *
     * @param newKey grouped key, e.g. `pdf.format`
     * @param oldKey legacy flat key, e.g. `pdfFormat`
     * @param uri optional resource scope
     */
    private migrated<T>(newKey: string, oldKey: string, uri?: vscode.Uri): T {
        const conf = uri
            ? vscode.workspace.getConfiguration('markdownExtended', uri)
            : vscode.workspace.getConfiguration('markdownExtended');
        const explicit = (info?: { globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T }): T | undefined =>
            info ? (info.workspaceFolderValue ?? info.workspaceValue ?? info.globalValue) : undefined;
        const newInfo = conf.inspect<T>(newKey);
        const newVal = explicit(newInfo);
        if (newVal !== undefined) { return newVal; }
        const oldVal = explicit(conf.inspect<T>(oldKey));
        if (oldVal !== undefined) { return oldVal; }
        return (newInfo && newInfo.defaultValue !== undefined)
            ? newInfo.defaultValue as T
            : conf.get<T>(newKey);
    }

    /**
     * Get list of disabled markdown-it plugins.
     * Plugin names should be provided without the 'markdown-it-' prefix.
     * The setting is a comma-separated string or an array of names
     * (`["wiki-embed"]`): an array's strings are joined and read the same way.
     * Any other value disables nothing: the registry reads this while it is
     * built, and one value it cannot read must not take it down.
     *
     * @returns Array of disabled plugin names (e.g., ['toc', 'container'])
     */
    get disabledPlugins(): string[] {
        const raw = this.migrated<unknown>('plugins.disabled', 'disabledPlugins');
        const names = Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string').join(',')
            : typeof raw === 'string' ? raw : '';
        const conf = names.trim();
        if (!conf) {return [];}
        return conf.toLowerCase().split(',').map(p => p.trim());
    }
    
    /**
     * Get heading levels to include in table of contents.
     * 
     * @returns Array of heading levels (1-6), defaults to [1, 2, 3]
     */
    get tocLevels(): number[] {
        let conf = this.migrated<number[]>('toc.levels', 'tocLevels');
        if (!(conf instanceof Array)) {conf = [];}
        if (conf.length) {conf = conf.filter(c => typeof c === "number");}
        if (!conf.length) {return [1, 2, 3];}
        return conf;
    }
    
    /**
     * The column the Visual Editor re-wraps a changed paragraph at when the
     * paragraph gives no width of its own. Untouched blocks are never re-wrapped.
     *
     * Read for the document, because a folder of a multi-root workspace may hold
     * a corpus wrapped at its own width. A value below the declared minimum (a
     * hand-edited settings file) is raised to it rather than trusted: a width of
     * a few columns would put every word on a line of its own.
     *
     * @param uri the document being edited
     * @returns an integer of at least 20, 90 by default
     */
    editorWrapColumn(uri?: vscode.Uri): number {
        const value = uri ? this.read<number>('editor.wrapColumn', uri) : this.read<number>('editor.wrapColumn');
        if (typeof value !== 'number' || !Number.isFinite(value)) {
            return 90;
        }
        return Math.max(20, Math.floor(value));
    }

    /**
     * Whether the Visual Editor draws other extensions' code lenses above the
     * blocks they belong to (`src/editor/host/lenses.ts`). On unless set to
     * `false`; VS Code's own `editor.codeLens` turns them off too, as it does in
     * the text editor.
     *
     * @param uri the document being edited
     */
    editorCodeLenses(uri?: vscode.Uri): boolean {
        const value = uri ? this.read<boolean>('editor.codeLenses', uri) : this.read<boolean>('editor.codeLenses');
        return value !== false;
    }

    /**
     * Get output directory name for exports.
     * 
     * @returns Directory name relative to workspace root
     */
    get exportOutDirName(): string {
        return this.migrated<string>('export.outDirName', 'exportOutDirName');
    }

    /**
     * Export directory as configured for the folder that holds `uri`.
     *
     * Without a resource scope, VS Code answers from user + workspace level
     * only. In a multi-root workspace that silently ignores the folder's own
     * `.vscode/settings.json`: a folder pointing its exports at a synced iCloud
     * directory kept exporting into the repository, because the workspace file
     * said `Output`. Resolve against the document, so the folder wins.
     */
    exportOutDirNameFor(uri: vscode.Uri): string {
        return this.scoped(uri).exportOutDirName;
    }

    /**
     * When to apply the built-in accessible base stylesheet to exports.
     * Layered beneath the user's own `markdown.styles`, so user CSS wins.
     *
     * @returns `auto` (only without `markdown.styles`) unless set to `always` or `never`
     */
    get exportDefaultStyles(): DefaultStylesMode {
        return this.scoped().exportDefaultStyles;
    }

    /**
     * Export settings as they apply to ONE document.
     *
     * Every export setting is declared with `scope: resource`, so a folder in a
     * multi-root workspace may set its own export directory, PDF margins or
     * theme in its `.vscode/settings.json`. Those values only reach us when the
     * read carries the document as resource scope — an unscoped read answers
     * from user and workspace level and silently drops the folder's value.
     * Exporters therefore read through this view, never the bare getters.
     */
    scoped(uri?: vscode.Uri): ScopedExportConfig {
        const read = <T>(newKey: string, oldKey: string): T => this.migrated<T>(newKey, oldKey, uri);
        const conf = uri
            ? vscode.workspace.getConfiguration('markdownExtended', uri)
            : vscode.workspace.getConfiguration('markdownExtended');
        const kind = vscode.window.activeColorTheme && vscode.window.activeColorTheme.kind;
        const isDark = kind === vscode.ColorThemeKind.Dark
            || kind === vscode.ColorThemeKind.HighContrast;
        return {
            exportOutDirName: read<string>('export.outDirName', 'exportOutDirName'),
            exportDefaultStyles: resolveDefaultStyles(conf.get<unknown>('export.defaultStyles')),
            exportTheme: resolveExportTheme(read<string>('export.theme', 'exportTheme'), isDark),
            pdfLocale: conf.get<string>('pdf.locale') ?? '',
            exportEmbedFiles: embedFiles(conf.get<string>('export.embedFiles')),
            puppeteerUserSetting: {
                pdf: {
                    format: read<string>('pdf.format', 'pdfFormat'),
                    width: read<string>('pdf.width', 'pdfWidth'),
                    height: read<string>('pdf.height', 'pdfHeight'),
                    landscape: read<boolean>('pdf.landscape', 'pdfLandscape'),
                    margin: {
                        top: read<string>('pdf.margin.top', 'pdfMarginTop'),
                        right: read<string>('pdf.margin.right', 'pdfMarginRight'),
                        bottom: read<string>('pdf.margin.bottom', 'pdfMarginBottom'),
                        left: read<string>('pdf.margin.left', 'pdfMarginLeft'),
                    },
                    displayHeaderFooter: read<boolean>('pdf.displayHeaderFooter', 'pdfDisplayHeaderFooter'),
                    pageRanges: read<string>('pdf.pageRanges', 'pdfPageRanges'),
                    headerTemplate: read<string>('pdf.headerTemplate', 'pdfHeaderTemplate'),
                    footerTemplate: read<string>('pdf.footerTemplate', 'pdfFooterTemplate'),
                },
                image: {
                    quality: read<number>('image.quality', 'imageQuality') || 100,
                    omitBackground: read<boolean>('image.omitBackground', 'imageOmitBackground'),
                },
            },
        };
    }

    /**
     * Get the color theme to apply to exported HTML/PDF/PNG output.
     *
     * Drives the preview body class (`vscode-light` / `vscode-dark`) so that
     * theme-aware stylesheets render in the chosen mode. Defaults to `light`;
     * `auto` follows the active VS Code color theme at export time.
     *
     * @returns `'light'` or `'dark'` (the resolved value, never `'auto'`)
     */
    get exportTheme(): 'light' | 'dark' {
        const kind = vscode.window.activeColorTheme && vscode.window.activeColorTheme.kind;
        const isDark = kind === vscode.ColorThemeKind.Dark
            || kind === vscode.ColorThemeKind.HighContrast;
        return resolveExportTheme(this.migrated<string>('export.theme', 'exportTheme'), isDark);
    }
    
    /**
     * Get path to custom Puppeteer/Chrome executable.
     * Validates that the path exists before returning.
     *
     * @returns Path to executable, or empty string if not configured or doesn't exist
     */
    get puppeteerExecutable(): string {
        const exe = this.migrated<string>('export.puppeteerExecutable', 'puppeteerExecutable');
        return exe && fs.existsSync(exe) ? exe : "";
    }
    
    /**
     * Get PDF page format (e.g., 'A4', 'Letter').
     * @returns PDF format string
     */
    get pdfFormat(): string {
        return this.migrated<string>('pdf.format', 'pdfFormat');
    }
    
    /**
     * Get custom PDF page width (with units, e.g., '210mm').
     * Only used when pdfFormat is not set.
     * @returns PDF width string
     */
    get pdfWidth(): string {
        return this.migrated<string>('pdf.width', 'pdfWidth');
    }
    
    /**
     * Get custom PDF page height (with units, e.g., '297mm').
     * Only used when pdfFormat is not set.
     * @returns PDF height string
     */
    get pdfHeight(): string {
        return this.migrated<string>('pdf.height', 'pdfHeight');
    }
    
    /**
     * Get PDF landscape orientation setting.
     * @returns true for landscape, false for portrait
     */
    get pdfLandscape(): boolean {
        return this.migrated<boolean>('pdf.landscape', 'pdfLandscape');
    }
    get pdfMarginTop(): string {
        return this.migrated<string>('pdf.margin.top', 'pdfMarginTop');
    }
    get pdfMarginRight(): string {
        return this.migrated<string>('pdf.margin.right', 'pdfMarginRight');
    }
    get pdfMarginBottom(): string {
        return this.migrated<string>('pdf.margin.bottom', 'pdfMarginBottom');
    }
    get pdfMarginLeft(): string {
        return this.migrated<string>('pdf.margin.left', 'pdfMarginLeft');
    }
    get pdfDisplayHeaderFooter(): boolean {
        return this.migrated<boolean>('pdf.displayHeaderFooter', 'pdfDisplayHeaderFooter');
    }
    get pdfPageRanges(): string {
        return this.migrated<string>('pdf.pageRanges', 'pdfPageRanges');
    }
    get pdfHeaderTemplate(): string {
        return this.migrated<string>('pdf.headerTemplate', 'pdfHeaderTemplate');
    }
    get pdfFooterTemplate(): string {
        return this.migrated<string>('pdf.footerTemplate', 'pdfFooterTemplate');
    }
    get imageQuality(): number {
        return this.migrated<number>('image.quality', 'imageQuality') || 100;
    }
    get imageOmitBackground(): boolean {
        return this.migrated<boolean>('image.omitBackground', 'imageOmitBackground');
    }

    get puppeteerDefaultSetting(): ScopedExportConfig['puppeteerUserSetting'] {
        return {
            pdf: {
                printBackground: true,
                preferCSSPageSize: true,
            },
            image: {
                quality: 100,
                fullPage: true,
                omitBackground: false,
            }
        }
    }
    get puppeteerUserSetting(): ScopedExportConfig['puppeteerUserSetting'] {
        return {
            pdf: {
                format: this.pdfFormat,
                width: this.pdfWidth,
                height: this.pdfHeight,
                landscape: this.pdfLandscape,
                margin: {
                    top: this.pdfMarginTop,
                    right: this.pdfMarginRight,
                    bottom: this.pdfMarginBottom,
                    left: this.pdfMarginLeft,
                },
                displayHeaderFooter: this.pdfDisplayHeaderFooter,
                pageRanges: this.pdfPageRanges,
                headerTemplate: this.pdfHeaderTemplate,
                footerTemplate: this.pdfFooterTemplate,
            },
            image: {
                quality: this.imageQuality,
                omitBackground: this.imageOmitBackground,
            }
        }
    }
}

/**
 * Resolve the configured export theme to a concrete `'light'` or `'dark'` value.
 *
 * @param value Raw `markdownExtended.exportTheme` setting (`light` | `dark` | `auto`).
 * @param isDark Whether the active VS Code color theme is dark (used for `auto`).
 * @returns `'dark'` for `dark`, the active theme for `auto`, otherwise `'light'`.
 */
export function resolveExportTheme(value: string | undefined, isDark: boolean): 'light' | 'dark' {
    switch ((value || 'light').toLowerCase()) {
        case 'dark':
            return 'dark';
        case 'auto':
            return isDark ? 'dark' : 'light';
        default:
            return 'light';
    }
}

/**
 * When the built-in export stylesheet applies: `auto` only without the user's
 * own `markdown.styles`, `always` before them, `never` not at all.
 */
export type DefaultStylesMode = 'auto' | 'always' | 'never';

/**
 * `markdownExtended.export.defaultStyles` as read: `"always"` (in any case, as
 * `embedFiles` reads its values) and `false` mean what they say, and anything
 * else, `true` and the unset default included, is `auto` - so a configuration
 * written before `"always"` existed, or one hand-edited to a value nobody
 * defined, behaves as it always did.
 */
export function resolveDefaultStyles(value: unknown): DefaultStylesMode {
    if (typeof value === 'string' && value.trim().toLowerCase() === 'always') {
        return 'always';
    }
    return value === false ? 'never' : 'auto';
}

/**
 * `markdownExtended.export.embedFiles` as read: one of its values in any
 * case (`Machine` is `machine`), or its default `workspace` for anything
 * else, so an unknown value never widens what an export embeds.
 */
export function embedFiles(value: string | undefined): EmbedFiles {
    const read = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
    return EMBED_FILES.find(v => v === read) ?? EMBED_FILES[0];
}