import frontMatter from 'markdown-it-front-matter';
import { MarkdownIt } from '../@types/markdown-it';
import { useAddressSources } from './addresses';
import { DefinedPlugin, baseEngine, recordInlineDefinition } from './inlineEngine';
import { useFootnotesInPlace } from './footnoteEngine';

/**
 * One entry of a plugin registry, in the shape `src/plugin/plugins.ts` exports
 * it: its name there, the plugin function and the arguments `md.use` passes
 * after the instance. Declared structurally here because that registry's own
 * interface is private.
 */
export interface MarkdownItPlugin {
    name: string;
    // The registry types its plugins' parameters as `any`; `unknown` accepts them.
    plugin: (md: MarkdownIt, ...args: unknown[]) => void;
    args: unknown[];
}

/**
 * A host extension's `extendMarkdownIt`, as VS Code calls it for the preview: it
 * receives the engine and may return it (or nothing). Req Explorer's is one.
 */
export type MarkdownItExtender = (md: MarkdownIt) => MarkdownIt | void;

export interface EditorEngineOptions {
    /** VS Code's `markdown.preview.linkify`; decides which bare URLs are links. */
    linkify: boolean;
    /** VS Code's `markdown.preview.typographer`. When on, text carries typographic quotes and dashes, and a changed block writes them back. */
    typographer: boolean;
    /** Markdown Extended Pro's own registry, `plugins` from `src/plugin/plugins.ts`. */
    plugins: MarkdownItPlugin[];
    /** Other extensions' `extendMarkdownIt`, applied after this extension's plugins, in the order given. */
    extend?: MarkdownItExtender[];
    /** Where a registry plugin that fails to load is reported; it is skipped either way. */
    log?: (line: string) => void;
}

/**
 * The rules of `md`'s four chains in their order — each one's function and
 * whether it is enabled, a chain's end marked — what a plugin that threw may
 * have changed (`sameRules`).
 */
function rulesOf(md: MarkdownIt): unknown[] {
    const chains = [md.core.ruler, md.block.ruler, md.inline.ruler, (md.inline as unknown as { ruler2: unknown }).ruler2];
    return chains.flatMap(ruler => [
        ...((ruler as { __rules__?: { enabled: boolean; fn: unknown }[] }).__rules__ ?? []).flatMap(rule => [rule.fn, rule.enabled]),
        null,
    ]);
}

function sameRules(a: readonly unknown[], b: readonly unknown[]): boolean {
    return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * The markdown-it instance the rich editor tokenizes with.
 *
 * It is composed the way VS Code composes its preview engine, because the
 * editor's contract is "one parser, two renderers": the editor must see the same
 * tokens the preview renders, including what other extensions inject. So: raw
 * HTML allowed, linkify and typographer from the host's settings, linkify-it
 * with no fuzzy links (`baseEngine`, which the editor's page starts from too), a
 * front-matter rule first, then this extension's registry, then every other
 * extension's extender. The page's engine is recorded with it
 * (`inlineEngineDefinition`), for the host to post with each document.
 *
 * Two options differ from the preview's engine: `WIKI_EMBED_TOKENS_OPTION`,
 * which keeps each wiki embed a `wiki_embed` token where the preview's engine
 * makes it text (`markdownItWikiEmbed.ts`, and "The one exception: wiki
 * embeds" in ARCHITECTURE.md), and `EMOJI_PLACES_OPTION`, under which each
 * emoji token records where it stands (`markdownItEmoji.ts`), which nothing
 * renders. Text read from tokens goes through `tokenText`, which reads both alike.
 * Each address the parser reads as a link by itself also records how the source
 * spells it (`addresses.ts`), which nothing renders.
 * And the footnote plugin keeps definitions where they are written in a parse
 * whose environment asks for it (`FOOTNOTES_IN_PLACE`, `footnoteEngine.ts`),
 * which only the editor's own parses do.
 *
 * The front-matter rule is registered here and nowhere else. The preview engine
 * must not get one from this extension — VS Code's own preview already
 * registers it, and the comment on `plugins` in `src/plugin/plugins.ts` records
 * why a second one conflicts. This engine is built from scratch rather than
 * handed over by VS Code, so it has no front-matter rule unless it adds one, and
 * without it the YAML block would tokenize as a thematic break and a setext
 * heading — the one block Req Explorer requires to leave the editor byte for
 * byte.
 *
 * markdown-it is pinned to major 14, the one VS Code's preview runs. Several
 * registry plugins (`markdown-it-multimd-table` among them) call
 * `md.utils.assign`, which markdown-it 15 removed.
 */
export function createEditorEngine(options: EditorEngineOptions): MarkdownIt {
    let md = baseEngine(options);
    // The plugin's declarations are written against @types/markdown-it, which is
    // not the declaration this project compiles against; the runtime contract
    // (a plugin taking the instance and a callback) is the same.
    const frontMatterPlugin = frontMatter as unknown as MarkdownItPlugin['plugin'];
    // The callback receives the YAML; the editor reads the block from its token.
    md.use(frontMatterPlugin, () => undefined);
    // The plugins that changed the engine, which the page's engine runs too (`recordInlineDefinition`).
    const used: DefinedPlugin[] = [];
    for (const entry of options.plugins) {
        if (typeof entry.plugin === 'function') {
            // One plugin that throws must not take the engine down with it, as in `extendMarkdownIt`.
            const before = rulesOf(md);
            try {
                md.use(entry.plugin, ...entry.args);
                used.push({ name: entry.name, args: entry.args });
            } catch (error) {
                options.log?.(`[ERROR] Failed to load markdown plugin: ${error instanceof Error ? error.message : String(error)}`);
                // What it installed before it threw stays, as in the preview: the page must read with it too.
                if (!sameRules(rulesOf(md), before)) {
                    used.push({ name: entry.name, args: entry.args, threw: true });
                }
            }
        }
    }
    // The editor's own reading of the footnote plugin, which no parse without its flag sees (`footnoteEngine.ts`).
    useFootnotesInPlace(md);
    for (const extend of options.extend ?? []) {
        md = extend(md) || md;
    }
    // How the source spells each address, for the editor's parse (`addresses.ts`); last, past every rule that reads text.
    useAddressSources(md);
    recordInlineDefinition(md, options, used);
    return md;
}
