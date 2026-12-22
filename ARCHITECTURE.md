# Architecture Documentation

## Table of Contents

- [Overview](#overview)
- [Design Principles](#design-principles)
- [Core Architecture](#core-architecture)
- [Service Layer](#service-layer)
- [Plugin System](#plugin-system)
- [Visual Editor](#visual-editor)
- [Testing Strategy](#testing-strategy)
- [Key Design Decisions](#key-design-decisions)

---

## Overview

Markdown Extended is a VS Code extension that provides enhanced markdown syntax support and powerful export capabilities (HTML, PDF, PNG, JPG). The codebase follows modern TypeScript patterns with emphasis on:

- **Singleton Pattern** - Centralized service management
- **Dependency Injection** - Testable, decoupled components
- **Async/Await** - Non-blocking I/O operations
- **Comprehensive Error Handling** - User-friendly error recovery
- **Test Coverage** - 65+ unit tests ensuring reliability

---

## Design Principles

### 1. **Single Responsibility Principle (SRP)**

Each service has a clear, focused purpose:

- `ExtensionContext` - Extension state management
- `BrowserManager` - Browser lifecycle
- `ErrorHandler` - Error reporting and recovery
- `Config` - Configuration access

### 2. **Singleton Pattern**

Services are implemented as singletons to ensure:

- **Consistent state** across the extension
- **Resource efficiency** (one browser instance, one config reader)
- **Testability** via `_setInstance()` methods

### 3. **Async-First Design**

All I/O operations use `async/await` and `fs.promises`:

- **Non-blocking** file operations
- **Better concurrency** for multiple exports
- **Modern Node.js** best practices

### 4. **Defensive Programming**

- Input validation on all public APIs
- Null checks before accessing optional properties
- Try-catch blocks with contextual error handling
- Resource cleanup in finally blocks

---

## Core Architecture

``` text
vscode-markdown-extended/
├── src/
│   ├── extension.ts              # Entry point, activation/deactivation
│   ├── commands/                 # VS Code commands
│   │   ├── command.ts           # Base command class
│   │   ├── commands.ts          # Command registry
│   │   ├── exportCurrent.ts     # Export single file
│   │   ├── exportWorkspace.ts   # Export all files
│   │   └── ...
│   ├── services/                 # Core services layer
│   │   ├── common/              # Shared utilities
│   │   │   ├── extensionContext.ts  # State management
│   │   │   ├── errorHandler.ts      # Error handling
│   │   │   ├── config.ts             # Configuration
│   │   │   └── tools.ts              # File utilities
│   │   ├── browser/
│   │   │   └── browserManager.ts    # Browser lifecycle
│   │   ├── exporter/            # Export engines
│   │   │   ├── html.ts          # HTML exporter
│   │   │   ├── puppeteer.ts     # PDF/Image exporter
│   │   │   ├── mermaidRenderer.ts      # Mermaid → inline SVG (headless Chromium)
│   │   │   ├── mermaidBrowserEntry.ts  # Browser harness exposing mermaid (bundled separately)
│   │   │   └── export.ts        # Export orchestration
│   │   └── contributes/
│   │       ├── contributorService.ts   # Plugin contributions
│   │       └── contributesService.ts   # Config contributions
│   ├── editor/                   # Visual Editor (see its own section)
│   │   ├── engine.ts, blocks.ts, schema.ts, parse.ts, serialize.ts, wrap.ts, fidelity.ts  # UI-free core
│   │   ├── protocol.ts          # Host ↔ webview messages (types only)
│   │   ├── host/                # Extension host: engine, session, page, provider
│   │   └── webview/             # The ProseMirror page (bundled to dist/editor-webview.js)
│   │       └── toolbar/         # Formatting toolbar: action table, commands, DOM
│   ├── syntax/
│   │   └── markers.ts           # The extension's markers, stated once (toggles, plugins, toolbar)
│   └── plugin/                   # Markdown-it plugins
│       ├── markdownItTOC.ts
│       ├── markdownItContainer.ts
│       ├── markdownItAdmonition.ts
│       └── ...
└── test/
    └── unit/                     # Unit tests (65+ tests)
```

---

## Service Layer

### ExtensionContext

**Purpose:** Centralized extension state management, replacing global mutable variables.

**Pattern:** Thread-safe singleton with lazy initialization.

```typescript
// Initialize once during activation
ExtensionContext.initialize(context);

// Access anywhere in the codebase
const markdown = ExtensionContext.current.markdown;
const outputPanel = ExtensionContext.current.outputPanel;
```

**Key Features:**

- ✅ Replaces global `markdown`, `context`, `outputPanel` variables
- ✅ Explicit initialization check with helpful error messages
- ✅ Cleanup method for proper resource disposal
- ✅ Testable via `_reset()` method

---

### BrowserManager

**Purpose:** Centralized browser management for Puppeteer-based exports.

**Pattern:** Singleton with dependency injection (ExtensionContext).

```typescript
const browserManager = BrowserManager.getInstance(context);
const executablePath = await browserManager.ensureBrowser(progress);
```

**Key Features:**

- ✅ Automatic browser download and installation
- ✅ Platform detection (Windows, macOS, Linux)
- ✅ Custom executable path support
- ✅ Force reinstall option
- ✅ Progress reporting for downloads

**Eliminates:**

- ❌ Code duplication between PuppeteerExporter and CommandInstallBrowser
- ❌ Inconsistent browser installation logic

---

### ErrorHandler

**Purpose:** Consistent error reporting, logging, and recovery across the extension.

**Pattern:** Static utility class with contextual error handling.

```typescript
try {
    await riskyOperation();
} catch (error) {
    await ErrorHandler.handle(error, {
        operation: 'Export PDF',
        filePath: document.uri.fsPath,
        recoveryOptions: [{
            label: 'Retry',
            action: () => riskyOperation()
        }]
    }, ErrorSeverity.Error);
}
```

**Key Features:**

- ✅ Four severity levels: Critical, Error, Warning, Info
- ✅ Contextual information (operation, file path, details)
- ✅ User-friendly error messages
- ✅ Recovery options (Retry, Install Browser, etc.)
- ✅ Logging to output panel

---

### Config

**Purpose:** Type-safe configuration access with validation.

**Pattern:** Singleton extending ConfigReader.

```typescript
const config = Config.instance;
const disabled = config.disabledPlugins;  // string[]
const levels = config.tocLevels;          // number[]
```

**Key Features:**

- ✅ Type-safe property accessors
- ✅ Default values when not configured
- ✅ Validation (e.g., file existence checks)
- ✅ Folder-specific configuration support

---

## Plugin System

### Architecture

Markdown Extended extends VS Code's built-in markdown preview using the `extendMarkdownIt` API. Plugins are registered in `src/plugin/plugins.ts` and loaded dynamically.

### Plugin Pattern

**Correct Pattern:**

```typescript
/**
 * Markdown-it plugin that modifies the markdown-it instance directly.
 * @param md - The markdown-it instance
 */
export function MyPlugin(md: MarkdownIt): void {
    // ✅ Directly modify md's rules, renderer, etc.
    md.renderer.rules.custom = renderFunction;
    md.core.ruler.push("customRule", ruleFunction);
    
    // ✅ If wrapping another plugin, invoke it directly
    const externalPlugin = require('markdown-it-something');
    externalPlugin(md, options);
    
    // ❌ NEVER call md.use() inside a plugin
    // md.use(externalPlugin, options); // WRONG!
}
```

**Why This Matters:**

- `md.use(plugin, options)` is the **public API** for adding plugins
- Plugin functions themselves should **never** call `md.use()`
- Nested `md.use()` calls cause `TypeError: e.apply is not a function`

### Plugin Types

1. **Custom Plugins** (owned by this extension)
   - `markdownItTOC` - Table of contents with anchor links
   - `markdownItContainer` - Custom container blocks (`::: warning`)
   - `markdownItAdmonition` - GitHub-style admonitions
   - `markdownItAnchorLink` - Anchor link slugification
   - `markdownItExportHelper` - Image embedding for exports
   - `markdownItSidenote` - Sidenote and marginal note support

2. **External Plugins** (npm packages)
   - `markdown-it-footnote` - Footnote support
   - `markdown-it-abbr` - Abbreviation definitions
   - `markdown-it-kbd` - Keyboard key rendering
   - `markdown-it-emoji` - Emoji support
   - `markdown-it-multimd-table` - Advanced table features
   - And more...

### Plugin Registration

```typescript
// src/plugin/plugins.ts
export var plugins: markdownItPlugin[] = [
    $('markdown-it-table-of-contents', { includeLevel: Config.instance.tocLevels }),
    $('markdown-it-container'),
    $('markdown-it-admonition'),
    // ...
].filter(p => !!p);

// Helper function that loads plugins
function $(name: string, ...args: any[]): markdownItPlugin | undefined {
    if (Config.instance.disabledPlugins.some(d => `markdown-it-${d}` === name)) return;
    const plugin = myPlugins[name] || require(name);
    return plugin ? { plugin, args } : undefined;
}
```

### Plugin Disabling

Users can disable plugins via settings:

```json
{
    "markdownExtended.plugins.disabled": "toc, container, emoji"
}
```

---

## Visual Editor

`src/editor/` is an experimental rich editor for Markdown files, whose one hard
promise is that a block nobody touched is saved byte for byte. Its contract with Req Explorer is
written down in that repository
(`requirements/workshops/2026-09-21-workshop-editor-integration-contract.md`, and
`packages/core/SPEC.md` §10.2–10.3).

### One parser, two renderers

The editor does not parse Markdown itself. `createEditorEngine` (`engine.ts`)
builds a markdown-it instance composed the way VS Code composes its preview
engine — raw HTML on, linkify and typographer from `markdown.preview.*`, this
extension's registry from `src/plugin/plugins.ts`, then every other extension's
`extendMarkdownIt` — and `host/engineHost.ts` feeds it the extenders of every
installed extension whose manifest sets `markdown.markdownItPlugins`, and repeats
the two things the preview does to its engine afterwards (linkify without fuzzy
links, `breaks`). The preview renders those tokens to HTML; the editor turns the
same tokens into a ProseMirror document. Two parsers would be two answers to
"what does this file contain", and the first construct they disagreed on would be
edited as something it is not.

**The one exception: wiki embeds.** The two engines differ in one option,
`WIKI_EMBED_TOKENS_OPTION` (`src/syntax/markers.ts`), which only the editor's
engines set — the host's and the page's, both built on `baseEngine`
(`inlineEngine.ts`), the page running the embed rule as one of the inline
plugins (`plugin/inlinePlugins.ts`). `markdownItWikiEmbed.ts` reads `![[name]]` into a `wiki_embed`
token on both; on the preview's it turns that token into plain text just before
`text_join`, so the text joins its neighbours and an extension that renders
embeds from text (Foam's core rule) finds it; on the editor's the token is kept,
so the editor can hold each embed as one atom carrying its source. The
difference is in token types only: the token's `content` is the text the
preview's joined text holds. What reads text from tokens reads it through
`tokenText` (`src/syntax/tokenText.ts`), which counts a `wiki_embed` as its
text — an image's alt in the editor, a heading's slug for links and fragment
completion, the table of contents' entries — and the plugin renders a kept
token as its text, in its own rule and in markdown-it's `renderInlineAsText`
(an image's alt), so a block the editor or the host renders from the editor's
engine shows what the preview shows. An extension that reads `text` tokens on
the editor's engine (Foam's core rule) does not see an embed there; the editor
draws the atom instead.

**A second difference: footnotes in place.** markdown-it-footnote moves every
definition (`[^x]: …`) into a list after the document's blocks and drops the
unused ones. The editor edits each where the file writes it, so its own parses
— `parseDocument`, `blockLineRanges`, the render of a source snippet, the page's
read-back — run with `FOOTNOTES_IN_PLACE` in the environment
(`src/editor/footnoteEngine.ts`): `footnote_def` stamps its lines on the
definition, which is then a top-level group like any block (orphans and
repeated labels included), and `footnote_tail` appends nothing, copying each
inline footnote's text onto its token instead. The flag is an environment key,
not an engine option, so the same engine instance renders the preview's list
for `rendersId` (a `#fn1` link). A part read back on its own is read with the
labels the document defines (`withFootnoteLabels`, `inPlaceEnv`), so `[^x]` is
the reference it is in the document. Numbers are no attribute: the page counts
them as the engine does (`webview/footnotes.ts`), so renumbering is never an edit.

A known interplay on the preview's engine: a rule of another extension that
splits text tokens (Req Explorer's status badges, at an id it recognises) runs
on the embed's joined text like on any other and can split it, and Foam's rule
then no longer finds that embed. Not handled here; it is the order of two other
extensions' rules.

markdown-it is pinned to major 14, which is what VS Code's preview bundles, so the
two engines tokenize alike. The engine is built once per provider and rebuilt when
the set of extensions or one of those preview settings changes.

**Why the front-matter rule is on the editor engine only.** VS Code's preview
registers its own front-matter rule on the engine it hands to `extendMarkdownIt`,
and a second one from this extension conflicts with it (see the comment on
`plugins`). The editor engine is built from scratch, so nothing registers one for
it: without `markdown-it-front-matter` the YAML block would tokenize as a thematic
break and a setext heading — and front matter is the one block Req Explorer
requires to leave the editor exactly as it entered — untouched, it does; the properties panel
changes only the characters a person edits (below, *Properties*).

### The block model

`blocks.ts` groups the top-level tokens into **source blocks**, each with the exact
slice of the file it stands for (`src`) and the text between it and the previous
block (`gap`). Every block is one of four kinds:

| Kind | What | Node | Written back as |
| --- | --- | --- | --- |
| `front_matter` | The YAML block at the top | `front_matter` (atom), drawn as the properties panel | Its `src`: the slice, or what the panel set it to (below, *Properties*) |
| `editable` | The core: paragraph, heading, lists, blockquote, code, rule, container, admonition, pipe table — with the inline constructs and the attribute literals below | The matching node, with `src` and `gap` | Its `src` while untouched; serialized by rule once changed |
| `raw` | Anything else — a table using markdown-it-multimd-table's extensions, HTML, the TOC, a footnote's definition inside another block (and an inline footnote holding one or written over two lines), definition and task lists, abbreviations, reference definitions, a setext heading, a note inside a note, an attribute literal the editor cannot write back where it stands, a container or admonition nested past one level, lines no token covers | `raw_block` (atom, `html` rendered by the host) | Its `src`, which only an explicit source edit changes |
| `injected` | Content the file does not hold at this place | `injected_block` (atom) | An expansion's directive line, or nothing |

`parse.ts` rebuilds the text from the blocks and **throws** when it does not match,
so a document the model cannot represent is never opened for editing.

### Inline constructs and the note nodes

Inside an editable block the extension's own inline syntax is rich text (stage 2):
`==mark==`, `^sup^`, `~sub~`, `~~strike~~` and `[[kbd]]` are marks (`mark`, `sup`,
`sub`, `strike`, `kbd`, drawn as `<mark>`, `<sup>`, `<sub>`, `<s>`, `<kbd>`), and the note
family — `++ref|note++`, `!!ref|note!!`, `$body$`, `@body@` — are inline nodes with
content. `blocks.ts` lists their tokens as editable, `parse.ts` maps them, `serialize.ts`
writes them with the delimiters from `src/syntax/markers.ts`.

**A note mirrors the plugin's DOM.** `markdownItSidenote.ts` renders a sidenote as
`span.sn-ref` holding `span.sn-anchor` (the reference's text) and then `span.sidenote` —
the note nested in its reference, a direct child of it, which `markdown-extended.css`
targets as such. The anchor exists so a stylesheet can mark the reference (the dotted
underline, the hover tint) without styling the note. The schema draws exactly that:
`sidenote` is the `span.sn-ref`, its content `note_ref sidenote_body`, the reference the
`span.sn-anchor`, the body the `span.sidenote` (`marginal_note` likewise, with
`span.mn-ref`, `span.mn-anchor` and `marginal_note_body` as `span.mnote`);
`left_sidebar` and `right_sidebar` are the one span each. `note_ref` is one type for both
kinds, its anchor class an attribute: `NOTE_SYNTAX` in `src/syntax/markers.ts` states
the classes once, the plugin, `parse.ts`, the toolbar's samples and `noteRef` in
`schema.ts` read them there, and every place that makes a reference — a wrap, a
conversion, a paste — goes through `noteRef` or the parse. The attribute defaults to
`null` because ProseMirror refuses a required attribute on a node in a required
position; a test holds the sources to `noteRef`, and parse-of-serialize to the same
node. A reference ProseMirror makes itself — closing a note that a delete or a paste
cut open, `createAndFill` leaves the attribute at its default — is given its kind's
anchor by the notes plugin's `appendTransaction` (`repairAnchors`), in the same repair
transaction as its selection fix, the selection set first. The editor's reference also carries `data-mep-note-ref`, which no stylesheet of
the preview names, by which a copy made here is known on paste. Mirroring the DOM is
what lets every stylesheet written for the preview style the note being edited
unchanged, the margin layout included; a page test at 1400px compares the computed
style of each note in the editor with the engine's own rendering, and `inline.test.ts`
draws the schema through `DOMSerializer` and requires the engine's HTML, the editor's
marker apart. The anchor is an attribute and a class, never read by the serializer: the
Markdown a note writes is its parts' content, byte for byte as before. The two bodies
are two types because their class is part of what they are.

**The margin lane keeps the line in place.** The lane is `<html>`'s padding, reserved by
`markdown-extended.css` once the document holds a note and the window is wide enough, so
the column narrows and every line above the caret rewraps when the first note is added
or the last removed. `lane.ts` wraps both state updates of the page — `dispatchTransaction`
and the host's re-sync — and, when the html element's computed padding changed across the
update, scrolls by how far the line holding the selection head (mapped through the
transaction) moved. The padding is read, not the document counted, so the stylesheet's
own decision (its media queries, `:has()`, a reader's `--mep-note-lane: 0`) is the one
the editor follows; with the lane at 0 the notes still switch between margin and text,
so the first note's computed float is read beside the padding. Only a transaction one
of whose steps made or removed a whole note or sidebar — or an atom whose rendering
holds one, which `:has()` counts too — is measured (`touchesNote`), so typing, in plain
text or in a note, costs nothing; and a line
that was off screen before the update has no place to keep — ProseMirror's own
scrolling is left as it is.

**What a note holds** is decided by the plugin: it parses a reference and a body with
the full inline parser, so every mark may be inside (`note_inline*`: text, images, hard
breaks, badges). It cannot hold a note of its own kind — the first closing marker ends
the outer one — but can hold one of another kind; a content expression cannot say "any
note but my own kind, at any depth", so the editor holds notes one level deep and
`blocks.ts` leaves a paragraph that nests them raw. A mark around a note is a mark on the
note node. `parse.ts` counts the notes the tokens open against the note nodes it made
and throws on a difference: MarkdownParser drops an inline node whose content does not
fit as silently as a block.

**Writing a note.** The plugin finds a note's ends in the raw source, before any
backslash escape is read: a reference ends at the first `|`, a left sidebar at the next
`$`, a right one at the next `@`, and a body at the first `++`/`!!`. Inside each part its
terminator is written as a character reference (`&#124;`, `&#36;`, `&#64;`; `%7C`… in a
URL), which the part's own inline parse turns back; `ESCAPE_EXTRA` already breaks `++`
into `\+\+`, and a marker character that would touch a marker — last in a body, first
in a reference, last before the note — is `&#43;` or `&#33;`, since a backslash does not
stop a raw search. A reference with no text, which the plugin refuses, is `&nbsp;`.
In any text, a note's included, `ESCAPE_EXTRA` also escapes an emoji shortcode (`\:smile:`),
and the state's `esc` every shortcut of markdown-it-emoji's own table (`emojiShortcuts.ts`)
not beside a letter, digit or mark: the plugin reads one at a token's edge without looking
further, and the escape of a neighbour makes such an edge (`5\$:)` is `5$` and a smiley), so
`5$:)` is written `5\$\:)`. Typed text needs no emoji rule for that; the page's engine runs
the registry's emoji plugin for the emoji the file holds, which are atoms (below). A bare link is another such edge, and where it starts and ends is asked of the
page's engine, reading the textblock as written, never computed (`judged`,
`readAutoLinks`): a shortcut inside a link is left, one at its edge is escaped though a
letter stands beside it, and a backslash there is kept only where the engine still reads
the same links, text and address, with it (`http://x.com\:)`). The parser gives no offsets,
so a link is placed only where its text stands as often as such links were read, places
inside a link already placed not counted; otherwise every place its text or address stands
is taken for it.

**Writing an address (#231).** A backslash is a character of an address, so an escape in or
right after one makes it another: `https://x.de/a_` typed on the way to `a_b` was written
`a\_`, read back as other text, and the keystroke refused. An address — a link the parser
read by itself, or one in typed text (`typedAddresses`, found by linkify-it itself, `addressesIn`)
— is therefore written as it stands, and judged with the textblock it stands in (`judged`):
where the engine does not read it there with its text and address, it is written with the
brackets, `!` or `*` after it unescaped (`open`: `\[see https://x.de/a]`, `unescapedRun`),
else `<…>`, else a link `[url](url)` and typed text as text — again until every bare one
reads back. So the delimiters around it, a letter glued to it, a shortcut after a path, a
sidebar's marker and the node after it are judged as written (`**http://x.com**s`,
`==<https://x.de/a>==`). A `scheme://` left in text from which the engine reads an address with
what follows it (`==https://==`, a `|` in one in a table cell) is written `https:\//`
(`split`). `//…`, mail addresses and `www.…`, read once emphasis has taken its delimiters,
are judged after the others. Each judgement reads a textblock a bounded number of times:
past a few addresses whose place is uncertain, such a one is written `<…>`.

The parser shows an address made readable (`a%20b` as `a b`) and keeps no spelling, so the
editor's engines record it (`useAddressSources` in `addresses.ts`: while markdown-it's own
linkify and autolink rules run, `normalizeLinkText` hands the address on with the text, and
it is taken off as the rule ends). The link
mark carries it as `source` where it is not the text; the writer (`spelledOut`) and the
comparison (`readItems`) take the address as written, so its bytes stay. `addressPlugin`
brings `href` and `source` in step where an edit changes such a link's text
(`followAddresses`) — a `[url](url)`'s too while its text is an address — and takes in what
is typed at its end: that text alone, kept by the document it stands in (`typedOn`) so that
`.` joins once `html` follows, never text that stood there, was pasted or was joined to it.
Typed is only what the page's text input says it is (`textTyped`: `typedTextPlugin`, the notes'
own `beforeinput`) or an input method composes; every other edit is none, so a verb that puts
text in needs no mark of its own.
It does so in the same step of the history, in the document the check reads (`writtenEdit`)
and before the emoji plugin asks the parser about it; for a composition it waits until that is
over, since drawing the text anew under the link would break it off.

A sidebar's or a note part's text is judged within the textblock that holds it. The render
takes each text's escapes from the trial by the order of the `esc` calls, checked by the
text; a text the trial does not find where it wrote it — a part whose markers the writer
spells (`&#36;`), an image's alt, a text whose last character a later writer rewrites (a
`!` before a link or span, a `+` or `!` before a note) — is escaped by the letter rule
alone, so a smiley right against a URL there still reads as an emoji. In a sidenote or
marginal note the plugin reads a smiley even escaped.
An emoji the file holds is no text but an atom (`emoji`) carrying its spelling as the host
read it: the registry's emoji plugin is wrapped (`markdownItEmoji.ts`) so each token says
what of its text token it was split from (`meta.source`), divided by the package's own
shortcut table where several stand together, `null` where that cannot be told, which
leaves the block a source block, as does an emoji under `^sup^` or `~sub~`; and, in the
editor's engines only (`EMOJI_PLACES_OPTION`), where it stands (`meta.at`), from the
plugin's own match: its offset in the text token it split, plus where that text token
begins in its inline token's text, as the rule that made the token recorded it — the
pending text's start (`mep_text_start`), the first of the text tokens `fragments_join`
joins (`mep_text_runs`), linkify's pieces after the verbatim text before them
(`mep_linkify_aside`, `mep_linkify_back`), moved by a note's place for a note's parts — and
`null` where that is not known (a link whose text linkify normalised, superscript's text
read unescaped), never searched for. The atom is
written held and never escaped, a word that begins a line included (`escapeLineStart`), and
whether that spelling still reads as that emoji where it stands is asked of the parser, not
a rule: each part of the block as the save writes it (`unitsOf`) is read by the page's
engine, which runs the same wrapped plugin, and each atom is paired with the emoji read at
the place the writer wrote it (`unreadEmoji`): the textblock's inline token, and in its text
the offset the writer noted (`WrittenTextblock.atoms`), with the backslash the wrap puts
at a line start as the wrap reports it (`wrapInline`'s `inserted`, an ordered marker's `3\.`
too) and the brace escapes recomputed by the same function (`escapedLiterals`) on the
paragraph wrapped at its own width — runs of white space read as the parser's, a literal the save writes after it (`{.c}`, `{#x}`) read off the end of the
parser's text. An emoji read elsewhere — an equal atom beside it, a typed one in a note —
keeps no atom. An atom no emoji of its name and spelling was read for anywhere in its part
does not read back; one that cannot be placed — an emoji of its kind read with no known
place, textblocks that cannot be lined up with the inline tokens read — is neither kept nor
made text: the edit is refused (`unplacedEmoji`, `unplacedRefusal`), and the page and the file still agree;
the reason names the atom, a smiley in superscript where that is the cause, and the ways out
that are open, each tried on the document the edit started from (Convert to text, Delete emoji).
A block whose atoms cannot be placed as the file has them opens as a source block
(`withUnplacedAsSource` in `parse.ts`), as one holding an emoji did before atoms. That
check reads with the current inline definition (`currentInlineDefinition()`): on the host,
where nothing sets one, the default (`DEFAULT_INLINE_ENGINE`, `math: false`), not the
definition the host posts with the document.
An atom that does not read back — a
letter typed against it, a `>:(` an edit moved to a line start, a `:|` in a cell, whose
`\|` the row needs — becomes its spelling as text, on the page right after the edit, in a
transaction appended to it (`emojiPlugin`), in the document the check of the edit reads
(`writtenEdit`) and in the save (`withReadEmoji`), which reports one the page did not
catch; once text, the escape above applies to it. An atom under code, superscript or
subscript is refused (`unwritableEmoji`): its block would be a source block. Convert to text is
refused where the characters would still be read as an emoji — the block would read more
emoji beyond its atoms than before (`emojiTextStillRead`), as in a sidenote, whose plugin
reads a smiley even escaped. A note's part is parsed apart from its paragraph and joined
with its escapes resolved, so an escaped smiley there (`\:)`) is recorded as `:)` and a
changed note writes it so; it reads the same.
A link's destination and title take no backslash escape either: there a run of the
marker character is `%2B%2B` or `&#43;&#43;` (`C++` in a Wikipedia URL), and a bare or
angle link holding the marker character is written inline.

**What cannot be written is not made.** A code span has no escape at all, and `^sup^`
and `~sub~` decode backslashes but no character references, so inside a note some text
has no representation: code holding the note's marker pair, code, sup or sub holding the
part's terminator, and a note node carrying one of those marks (a paste can make one; a
toggle cannot — `AddMarkStep` marks text and atoms, never an inline node with content,
so sup over a note marks the reference's and the body's text, which is written inside
the note and reads back). `unwritableInNote` in `serialize.ts` states the rule beside the
escaping it follows from. The page refuses any transaction that would leave such a note
in the range it changed (`noteRefusal`, a `filterTransaction` in `webview/notes.ts`) and
says why beside the caret; the toolbar's Code, Superscript and Subscript buttons, and a
note action whose result would break the rule, are disabled with that reason. A re-sync
and an undo are never refused. Refusing is the least bad answer: saving would write a
document the next parse restructures, silently.

**Wrapping.** The plugin reads a note across line breaks (the corpus wraps inside
them), so a note is wrapped like the prose around it. `^sup^`, `~sub~` and `[[kbd]]`
refuse a line break and are held runs, as a code span is; so is a whole inline link or
image — the corpus keeps a link on one line, and a link longer than the room is a line
of its own. `measureWrapWidth` holds the same runs, so the width read off a paragraph is
its widest line that could have been broken: the line of one long link, and the short
line an author cut before it, are no evidence (Req Explorer's `REL-RXE-135` paragraph,
whose 105-character link line had become its width, is the test).

**Marks that open together.** The editor's model is a set of marks per text node; it does
not remember which of two marks encloses the other, and the parser reads both nestings
(`==[a]{.x} b==` and `[==a== b]{.x}`, `[*a* b](u)` and `*[a](u) b*`). prosemirror-markdown
opens the marks of a node in schema order, a rank, so where two begin on one node and the
one ranked first ends sooner, the other was closed with it and opened again:
`==[a]{.x} b==` was written `[==a==]{.x} ==b==`, two highlights. The serializer now opens
them in the order their runs end, the longer one outside, ties in schema order
(`openingOrder` in `serialize.ts`, inserted into a copy of the library's `renderInline`
on `OrderedInlineState`; `serialize.test.ts` guards the copy against the library). The
parser judges each textblock where the two orders write different text: the order of the
runs only where its text reads back as the textblock, else the library's — in
`~~*==a==*b~~` the `*` between `=` and `b` cannot close, while `*~~==a==~~*~~b~~` reads
as written — so a textblock is never written worse than the library writes it. Where
neither reads back, a third order is tried: a link inside a word (its run against a letter
or digit) outside every mark whose run ends with its own (#237); other links keep their place. A part of a word under a link and a mark is written `un[*glaub*](u)lich`,
which the parser reads, where both others put a delimiter between a letter and the link's
bracket (`un*[glaub](u)*lich`), which can neither open nor close there. It is taken only
where its text reads back (`orderFor`), so nothing written before changes. A
delimiter's flanking is asked of the parser, never modelled. One
nesting the parser cannot read stays split: a key beginning with a span or a link, since
markdown-it-kbd reads the `[[` of `[[[` as a nested key; it is written as two keys
(`[[[a]]]{.x}[[ b]]`), which is also what the page draws (`CANNOT_LEAD`). `assertStable`
does not see a split run — it is written the same way twice — so `inline.test.ts` judges
every ordered pair of mixable marks in six positions, glued to what follows or not, by an
element count of the rendered text (`assertOneElementPerRun`), and every triple by whether
it reads back wherever the library's order does. Two limits remain. The page's `DOMSerializer` draws by
rank, so it shows `<i><mark>a</mark></i><mark> b</mark>` where the file holds
`<mark><i>a</i> b</mark>`; the same to the eye unless a stylesheet styles a run's edges.
And a mark already open that ends inside one opened later is still split
(`em(x link(a)) link(b)` is written `*x [a](u)*[ b](u)`, two links, the model kept): only
closing and reopening the outer mark could write it as one link, a different mechanism.

**Editing inside a note** (`webview/notes.ts`). ProseMirror edits an inline node with
content well inside and the browser handles its edges badly: a caret right after a
note's span, or in an empty part, has no DOM position of its own, and a deletion that
empties a part lets the browser drop the span, after which the note read back from the
DOM has lost a part. So the edges are ProseMirror's: typed text next to or inside a note
is inserted by a `beforeinput` handler, a character deleted inside a part by the keymap,
any other deletion there by its `getTargetRanges` clamped to the part, a paste as text; a
caret put between a note's two parts is moved into one. The keys: `Tab`/`Enter` go from
the reference to the body and out, `Shift+Tab` back, `Esc` out, `→`/`←` across the parts'
ends and into a note from outside, `Backspace` at the start of an empty reference removes
the note (no husk), at the start of one with text selects it. The toolbar's note actions
are toggles (`toggleNote`): inside a note of their kind they unwrap it (`unwrapNote`) — the
note node replaced, in one step, by its reference's inline content or a sidebar's, the
note's own marks added to it, the caret at its end — and they show as active there. The
same `unwrapNote` is the object toolbar's **Delete note** and **Remove sidebar, keep text**
(below): two paths to one verb, one transaction.

### Attributes, containers and admonitions

Stage 3 makes three more of the extension's constructs rich text instead of source blocks.
Each node and mark mirrors the DOM its plugin renders, as the notes do, so the page's
stylesheets style what is edited exactly as they style the preview; `blockConstructs.test.ts`
and `attrs.test.ts` draw each through `DOMSerializer` and require the engine's HTML, the
editor's `data-mep-*` bookkeeping apart.

| Construct | Schema | Drawn as | Written back |
| --- | --- | --- | --- |
| `[text]{…}` (markdown-it-bracketed-spans + markdown-it-attrs) | mark `attr_span`, attr `literal` | `span` with the literal's attributes (`domAttrsOf`) | `[` … `]` + the literal, held so no line break falls inside |
| `{…}` on a top-level paragraph, list, quote, table, fence or rule | `attrsSuffix` + `attrsPlacement` on the node | the node's element with the literal's attributes (a fence's on its `<code>`) | where it stood (below) |
| `{…}` at the end of a list item's first paragraph, at any depth | attr `literal` on `list_item` | `li` with the literal's attributes | after a space at the end of that paragraph's last line |
| `::: name info` … `:::` (markdown-it-container) | node `container` (`block+`), attrs `name`, `info`, `markup` | `div` whose `class` is the trimmed info, as `markdownItContainer.ts` renders it | fence, name, info verbatim, body, fence |
| `!!! type "Title"` (`markdownItAdmonition.ts`) | node `admonition` (`block+`), attrs `type`, `title`, `markup`, `header` | `div.admonition.<type>`, first child `p.admonition-title` | the header as written, else `!!! type "Title"`; body indented by four |

**Reading a literal without the engine.** The page draws a span or a block from its literal
and checks a literal typed into a field, where no parser is. `attrs.ts` is a port of
markdown-it-attrs' literal reader (`getAttrs`, its delimiter search, `addAttrs`' class
joining) and nothing more — where a literal stands and what it attaches to is the host's
parse. The port is held to the plugin by rendering every literal its test lists through
the real engine. Event handlers and the three attributes that would change how an element
is edited (`contenteditable`, `draggable`, `tabindex`) are not drawn.

**The span's literal is recovered from the source.** markdown-it-attrs consumes the `{…}`
into `span_open.attrs`, and inline tokens carry no line map, so the literal as written
(`{ .a  #x }`, `{class="a b"}`) is not in the tokens. `recoverSpanLiterals` in `blocks.ts`
walks the block's slice for `]{…}` and gives each `span_open`, in order, the next
occurrence whose literal reads as exactly that token's attributes; one that reads otherwise
(a `]{.y}` inside a code span) is passed over. Recovery fails only where the source spells
the literal differently from what the token shows — in practice never, since an entity or
a backslash escape inside a literal stops the plugin reading it as one at all — and then
the span is written in a normalized form (`{#id .a .b key=v}`) that reads the same. A span
inside a note may not hold the characters the notes plugin searches the raw source for
(`|`, `+`, `!`, `$`, `@`); such a paragraph stays a source block, and the page refuses to
make one (`noteUnwritable`). Nor may a span's literal hold a quoted `}` (`{title="a}b"}`):
the plugin reads the value whole but cuts the text after the span at the first `}`, so the
rest of the literal stays in the paragraph as text and every save would write it again —
the block stays raw and the field refuses it (`hasInnerBrace`). A rule's literal has the
opposite hazard: the plugin reads it from the line's last `{`, so a quoted `{` there loses
every attribute (`readsAsRuleLiteral`). A span in an admonition's title is part of the
title's string, not a mark: recovery skips the title's lines, as the parse skips its tokens,
and the title's inline content is held to the same editability rules as any other.

**Every inline element that takes a `{…}` carries it as a span does** (`_x_{.a}`,
`**x**{.a}`, `~~x~~{.a}`, `==x=={.a}`, `[x](u){.a}`, `<u>{.a}`, `` `x`{.a} ``,
`![a](s){.a}`, `^x^{.a}`, `~x~{.a}`, `[[x]]{.a}`). markdown-it-attrs' "inline attributes"
rule gives a `{…}` that starts the text right after a closing tag — or right after a
nesting-0 token, inline code or an image — to that element, so the literal belongs to that
element and stands right after its closing delimiter. Which elements those are, what
carries the literal, which token the plugin gives it to, which characters it follows and the
smallest source the plugin reads one in is written once, in `inlineLiterals.ts`
(`INLINE_LITERAL_HOLDERS`), and everything else is derived from it: the read-back's
holders (`READ_BACK`), the attributes that are a token's own (a link's `href` and `title`, an
image's `src`, `alt` and `title` — a literal that sets one is none), the recovery's closing
characters and nouns, the serializer's tokens, the objects' styled marks and the bars'
names; `attrs.test.ts` holds each entry to the engine. The marks `em`, `strong`, `strike`,
`mark`, `link`, `code`, `sup`, `sub` and `kbd` have a `literal` attribute (`null` for none),
and so has the `image` node; two runs with different literals are two marks, as two spans
are. Recovery is the span's, generalised (`recoverInlineLiterals` in `blocks.ts`): the
literals are matched in the order the elements *close* — a link's after the emphasis inside
it; inline code and an image are one token each, which opens and closes where it stands — to
the next `{…}` that follows such an element's closing character (`]`, `)`, `>`, the
delimiter's last character, a backtick) and reads on it as exactly its token's attributes
(`readsBackAs`), and handed to the opening tokens in order (`SourceBlock.inlineLiterals`).
Where none matches — a second literal the plugin merged in (`_x_{.a}{.b}`), a bare address,
a reference image (`![a][r]{.c}`, written inline) — the normalized form is written. The
element is drawn with the literal's attributes and `data-mep-attrs` (`literalDOM` in
`schema.ts`; the image's node view applies the same `domAttrsOf`, removing what a removed
literal gave), so `em.colorize`, `a.source` and an image's `width` apply in the page and a
copy in the page pastes with its literal. The serializer writes the literal held right after
the closing delimiter (`withMarkLiteral`, `literalSuffix`): inside the held run of code,
superscript, subscript, a key and an image, so no line break falls before or inside it, and
a held literal is no evidence of a paragraph's wrap width (`hasBreakOpportunity`). A link
with one is never written bare, and a `_` closer followed by a letter keeps its `_`, since
the literal stands between.

Two checks keep a save from reading attributes elsewhere. The read-back
(`markLiteralVerdict`) holds every run of these marks, and every image, to its own token,
kind by kind, where the parser opens as many tokens of a kind as there are runs — so a
literal read on the emphasis before its own counts as lost — and matches the literals in
order to the tokens given attributes where the counts differ. Above both stands the
project's oracle (`readsBackAsShown`, Daniel, 2026-10-14): every part the save writes
again is parsed whole by the page's engine without its typographer (`comparisonDefinition`:
the typographer only rewrites the text of tokens once the inline rules have read them, so it
changes no mark, literal or element, while the model holds the text as typed), remembered
by the text (`comparisonDoc`; without the typographer it reads the very tokens the literals'
read does, `unitTokens`, so a text is parsed once), and each of its textblocks
compared with the model's, character by character — the same characters that are not
white space, the same atoms, each with the same marks and literals. Only what is known
to be harmless is not compared: white space (the writer moves it out of a run, the parser
trims a line), a hard break's marks (the writer drops them), Req Explorer's decoration
(not written) and an address the parser alone reads as a link (a bare one linkify finds, and
the `<…>` the writer puts round one that would not read back bare: `judged`); an address is
compared as the file spells it (`textAsWritten`).
Emphasis' delimiter is compared (`markKind`, #226): `*x*`, `_x_`, `**x**` and `__x__` are
four elements in four colours, so the writer always writes the one the source has, and an
edit after which `_x_` would not be read, as before a letter, is refused. A link's address
and an image's path are compared as the engine reads a destination (`normalizeLink`), their title by its text
(`targetDiffers`): the writer percent-encodes what a destination cannot hold raw (a space,
`<`, a backslash), escapes the `&` of a character reference, and writes a title's line
break as `&#10;`, so either reads back; where it would not, the cause is `address` or
`title`. Before the characters, the textblocks themselves (`blockDiffers`, Daniel's brief of
2026-10-15): where the parse holds another number or kind of them than the page shows — a
paragraph read as a code block, a heading, two paragraphs — the cause is `block`, named by
what is read instead; a paragraph the save writes nothing for (an emptied item) counts on
neither side. Where the two
differ, the edit is refused, with the cause the comparison can tell (`ReadCause`), named at
the textblock it was found in: two runs of one element read as one — only where the parse
reads one element over items the model holds in two runs (`readAsOne`); else a literal's own
verdict names it — (`` `foo``abc`{.x} ``, `**foo****abc**{.x}`,
`mergedReason`), an element lost (`**foo** ***abc**{.x}*` without its space loses the
italic) or made, or other text; a parse that throws is a refusal (`unread`), never a broken
keystroke. A copy's literal asks the literals alone (`literalsReadBack(block, false)`): what the
comparison finds elsewhere in a block is no reason to drop a `{…}` that reads back. It is not gated on a `{`: no model of what could go wrong
decides whether to ask. The textblocks are paired in order, of one kind each; a block the
parse holds that the editor shows as its source (an emoji it cannot place) stands for as many
of the shown ones as it must, and only those go uncompared — the rest of the part is
compared, and what made that block is the atoms' own checks' to name; where more than one
distinct pairing holds, the part reads back if it does under any of them (`pairingsDiffer`),
and past eight, which shown one it took cannot be told, and nothing is compared. Where none
holds, the cause is named at the furthest point a pairing reaches. A row's cells one more
or less stay the tables' (the writer pads a row, the plugin repairs one); those both hold are compared (#233). The atoms' own checks
(an emoji made code, an embed) and a note's speak before a `block` cause, which the attribute
fields therefore leave to the edit filter (`literalsReadBackRefusal`). Where a safe spelling
exists the writer uses it instead: a tab and blank lines at a paragraph's start are not
written (`wrapInline`), a run of `_` is written bare only where the engine's own delimiter
scan finds it can neither open nor close (`underscoreRunsEscaped`), and a document's first `-`
list or `---` rule that the host's front-matter rule — which only the host's engine runs,
inside a list item at the first line too — would read as front matter is written with another
bullet or rule — only where the engine reads the block so written back as the same block,
every item and a rule among them (`readsAsBlock`). One function says which block opens the
file and what it is written as (`writtenStart`, asked of the page's engine with that rule,
`frontMatterEngineFor`): the save asks it, and so does the verdict, for the part after the
edit and for the one before it (`unitBefore`). Only a `-` list or a rule written by rule, or a
block kept as spelled whose text opens with `-`, can put the rule's `-` first, and a list is
judged by its first item, as the rule is. The edit filter refuses a start no spelling keeps
out of front matter — a source block's `---` left at the top once the front matter above it
is deleted (`frontMatterTakeover`) — asked only where the blocks up to the one that opened
the file are not the very ones they were. And a list item that is a rule is written with a
character its marker is not (`* ---`, `- ***`): `* ***` is a rule that ends the list.
Its cost per keystroke, measured on 1500–3000-line documents, is about 0.3 ms at the
median and 1 ms at the 90th percentile over master's. The literal and sidebar reads run
where the text holds a `{`, a `$` or an `@`, or the model holds a literal (one written on
white space alone has no `{` and is lost unread). A brute-force sweep holds the verdict to
the engine (`test/sweep/inlineRoundTrip.ts`, a fixed subset in the suite): no case it lets
through reads back otherwise, none it refuses reads back; and the math property test asks
each save for every textblock's formatting too. And brace escaping
(`literalCutsIn`) counts a cut that is the first after such a closing tag (or after code or
an image) as the element's own only while the elements hold the literals their runs carry
(`ownedLiterals`): a text `{b}` the plugin joined to a link's `{.x}`, or a `{.y}` typed
after an earlier emphasis, is escaped, never the literal. The toolbar's mark toggle keeps
the literal of the run it extends or gives the other delimiter (`addKeepingLiterals` in
`toolbar/commands.ts`), and applied right beside a run of the same mark (and delimiter)
with a literal it gives the new text that literal, so the two are one run; taking the mark
off part of a run leaves the literal on the rest;
*Edit image…* keeps the image's.

**The attribute holder at the caret is one rule** (`attributeHolderAt` in `objects.ts`,
Daniel, 2026-10-13): a selected image, else — both ends of the selection in one textblock —
the first holder in the registry's order (a link, a span, then the styled marks innermost
first: code, subscript, superscript, a key, a highlight, strikethrough, strong, emphasis)
whose mark is on the node after the caret, else on the node before it, and whose run holds
the selection's other end (`holderRunAt`). The bars' mark objects are the same search over
literal-carrying runs only (`objectAtSelection`), so where a bar shows a link, a span, a
styled run or an image, the holder is that object; a run of formatting without a literal is
a `holder` object, which `objectAtSelection` never returns — a caret rest in bold in a table
keeps the table's bar, and it is the same object as the styled run it becomes once it has
a literal (`sameObject`). An element is named as the row names its button: by its
delimiter where that changes its name — `**` Bold, `__` Strong, `*` Italic, `_` Emphasis
(`markups`, `namesOf` in `inlineLiterals.ts`) — in the menu, the bubble, the bars, the
field headings and the reasons alike; a styled run's bar shows its literal beside its name
(`Code {.k}`), as an image's does. Three routes read it and open the one field step
(`holderAttributesStep` in `attributes.ts`, which the bars' **Attributes…** is too):
**Formatting → Attributes of Code…**, named by the holder (`ActionState.label`) and drawn
as it — its sample the element the engine renders it as, its syntax column and card
written as it (`tag`, `example` in the registry) — resting as plain *Attributes of
Element…*, disabled with the reason, where there is none; under a locked row both named
entries show their resting names; `Alt+Enter`, which opens the bar of the object at the
caret as before — that bar adds a separated **Attributes of Bold…** for the holder inside
it (`holderInside`: the same search, the bar's own holder left out and the object's range a
condition of it, so a holder around the object hides none inside it; its field draws that
element, not the object, while it is open) — and, where there is no
object, a bar of the bare holder's own, never drawn on a caret rest and kept while the
selection stays in its run; and the bubble's `{…}`, which gives a selection within one
holder's run that holder's attributes — marked meanwhile, its accessible name saying which,
its tooltip's second line what it does over plain text — and any other selection a span. The block half is
`attributesTargetAt`, which names **Attributes of Paragraph…**. A link's bar has
**Attributes…**, an image's has it after *Edit image…*, and a run of emphasis,
strikethrough, a highlight, code, superscript, subscript or a key carrying a literal is an
object of its own (`styled`), with **Attributes…** and **Remove attributes, keep
formatting**; all go through `changeInlineLiteralTransaction`, which `{}` or an empty field
makes a removal and which, on a bare holder, gives its mark the literal over its run.

**A refused field stays open** (`FieldStep.refusal`, `refusedStep` in `inlineField.ts`):
a commit that refuses what was typed returns the same step with the typed value and the
reason, and both bars that show fields (`ObjectBar.openField`, `Toolbar.openFieldBar`)
hand the drawing to one row (`FieldRow`, `webview/fieldRow.ts`): the keys line stays, the
reason goes on a line of its own under the field, the input `aria-invalid` and described by
the reason — read once as the focus enters the field shown again, so no `role="alert"`
besides — framed in `inputValidation-warningBorder` (thicker and dashed in High Contrast),
the caret at the end of what was typed; the next edit clears it all. The reason is the
refusal component's (#10): a `Said` (`tips.ts`) drawn with the values it names in muted
mono, under the same 3 px amber bar as the hint (`--mep-refusal-bar`; 4 px double in High
Contrast). The refusal is asked before the focus goes back to the
text; the transaction is built after, since that may commit a source box. Every
attributes field answers so — a container's Classes field too (C24); a caret hint for a
refusal would close the field and lose what was typed.

**One refusal component** (`webview/hint.ts`, #10): why something was not done, then what
to do, in four placements — at the caret (or at an element there: a property row, a
selected block), under a pressed control (a row tool, a face, "…", a bar's verb: under the
row or the bar, fixed with the row), beside a pressed menu entry (right of the menu, else
left, else above it — never at the window's floor), and in a field (the field's own line,
above). `showRefusal(view, message, place)`; `showHint(…, 'refusal', near)` is the caret
placement. A refusal goes at the next caret move (`Selection.eq` in the plugin's `update`,
O(1)), pointer press, focus moving out of the text, a control's focus leaving (a source box
applied or cancelled), a closing menu (`dismissRefusal(view, panel)`), a resize (fixed
placements) or a document from the host (`showDocument`) — all only once *armed*, a frame
after it shows, so the gesture that caused it does not end it. Otherwise it stays
`refusalMs` (2 s + 50 ms a character, 3.5–10 s; `refusal.ts`). The same refusal again is
placed, timed and said anew, except the same text at the same place within a second (a
held key). The drawn hint is `aria-hidden`; one persistent visually hidden `.mep-live`
region (`role=status`, polite) is emptied and set on the next frame, so a repeat is heard;
`announceHint` writes it alone. The row keeps each refused control's reason (`reasonOf`);
a press says it at the control (`refuseAt`), and while a control has the focus what gets
the row back (`lockForms().press`), the lock note at the row's end still flashing. A bar's
refused verb or entry (`choose`, `pick`) and a waiting Export format (`runCommand`: refused,
not queued; the menu's caption "One export at a time — PDF is running") say why the same
way. Wording: `<what happened> — <remedy>` or two sentences, no internals, values as
`value()` parts, a single character quoted, keys from the bindings (`applyKey`, `undoKey`),
the text editor named as its verb "Show in text editor" — held by `refusalWording.test.ts`.

**A block's literal carries where it stood** (`attrsPlacement`, `AttrsPlacement` in
`blocks.ts`): `end` — after a space at the end of the last line (a paragraph's
`text {.a}`, a fence's opening line, a rule's `--- {#id}`); `line` — a line of its own
under the block, which the plugin reads through the soft break before it (a paragraph, a
list); `blank` — under a blank line, which the plugin gives a list only. The literal must
read as the token's attributes, or the block stays raw: the plugin merges a second literal
into the same token, and hands a list's literal to a nested list when one precedes it, and
guessing which the author meant is how a save would move an id. A `blank` literal is in no
token's map — the plugin removes the paragraph it was — so `groupSourceBlocks` extends the
list's lines over it, as it extends a container's over its closing fence, which
markdown-it-container leaves out of its map. A changed block is serialized without the
literal and the literal added where it stood (`withBlockSuffix`); a list whose last item
the `line` form would no longer reach through a lazy line (a second block in that item, an
empty item — the `{…}` line would be a paragraph of its own — or a nested list anywhere
the plugin could give it to) is written in the `blank` form. The
paragraph's wrap width is measured without the literal, since the literal is not wrapped.
Only a top-level block's literal is written: the fidelity plugin drops the literal a split
copies into the second half and the one a block wrapped inside another carries, so the
page never draws a class the file will not hold; a block-type change carries it over
(`keepingLiterals`). A requirement heading keeps its existing rule — any trailing `{…}` on
its line is its `attrsSuffix`, the id its `anchor`.

**A quote, a table and a list item** carry theirs too, each where markdown-it-attrs reads
it (checked against the plugin's `patterns.js` and the engine, not guessed). A quote's is
`line` inside it — `> {.a}` under its last paragraph, or a lazy `{.a}` there — which the
plugin takes through that paragraph's soft break and gives to the outermost block the
closing tokens after it end: the quote, but only while its last block is a paragraph;
after a list, code or a nested quote the same line belongs to that block. `serialize.ts`
states that rule once, in two predicates over one helper (`quoteLiteralHost`: the last
block that is not an empty paragraph, since an empty one writes a bare `>` line that
reads back as nothing). `quoteTakesLiteral` — that block is a paragraph with text — is
when the serializer writes the line, before any trailing `>` lines, and when the page
gives a quote a literal. `quoteLostLiteral` — that block is not a paragraph — is when the
fidelity plugin takes the literal off: a quote whose paragraphs are only empty for now
(`Enter` at the end of the last one, its text deleted to be typed again) keeps it, and it
is written again as soon as there is text. A table's is under it, in no token's map like
a list's `blank` one: `line` (right under the last row) or `blank`, read and written as
it stood; a new one is `blank`, the form the plugin's README gives. Whether the next
block's first line may follow a `{…}` line of its own — a table's, a list's, a quote's
`> {…}`, a paragraph's `line` one — straight is the parser's to say, as for every seam a
changed block makes (*Where fidelity is enforced*): `{.wide}` + `After.` is one paragraph
of text and gets a blank line between them, while `{.wide}` + `# After` under a table is
the table's literal and a heading, and stays tight. A list item's is not a top-level block's `attrsSuffix` but the item's
own `literal`, at any depth, at the end of its first paragraph (`- text {.a}`, the
plugin's "list item end" rule; `recoverItemLiterals`), where the serializer writes it back
after the paragraph is wrapped. The item must start with a paragraph (`itemTakesLiteral`),
empty or not: `- {.a}` is the plugin's empty item with the literal, and after a hard break
at the end of the text (`Shift+Enter`) the literal follows on the continuation line, the
item's still. Only when the file is read is a literal after a trailing hard break left a
source block, since the serializer writes no trailing hard break and the text would change.
A lone `{…}` line closing the first paragraph is the list's (`- a` + `{.b}`), so the item's
literal is read from the line before it, and both are kept. The fidelity plugin drops an
item's literal when the item descends from no old item — the second half of a split,
which copies the attributes, a pasted item — judged by where the old items' starts map
to (split at the start of its text, the empty first half keeps it), and when the item no
longer starts with a paragraph.

**Braces that are text.** A textblock whose text ends in what reads as a literal (`Set
notation \{x\}` in the file, `{x}` in the node) has the braces of that end written
escaped (`escapeTrailingLiteral` in `serialize.ts`) — with a literal after it and without
one — so removing a block's literal never turns the text before it into attributes.

**Attributes…** (`webview/attributes.ts`, Daniel, 2026-09-30 from a sketch) sets the
literal of the block at the caret: **Formatting → Attributes of Paragraph…** (named by the
block, `Attributes of Block…` where none takes one), after *Span with class* and
*Attributes of Code…*, and the verb of the same name on the bars of a table, a container and an
admonition (refused there), any block already carrying a literal (*Paragraph attributes*,
*Quote attributes*, …) and a heading whose bar shows for other verbs. A bar whose one verb
would be *Attributes…* on a block with no literal yet — every plain heading — is not drawn
(`barless`): that would be chrome on every such block (Daniel, 2026-09-30). A paragraph, a
quote and a list item without a literal, and a plain heading with no lenses or actions,
reach it through the menu only. Both surfaces open the same field step (`attributesStep`) and commit through the same
rule (`commitAttributes` in `objects.ts`), so they cannot prefill, refuse or announce
differently. **The attributes field** is one for every route — a block's, an inline
element's, Span with class's (`attributesField` in `attributes.ts`; its spelling rules in
`attributeLiteral.ts`, pure). It draws the braces itself, fixed, muted, hidden from a screen
reader and unselectable (`InlineFieldOptions.adorn`), so the value is only what stands
between them: the literal prefilled and selected, or empty with the placeholder `.class`
where there never was one (none once an existing one is emptied). A paste or a typed closing
brace that brings in a whole `{…}` loses one outer pair (`stripOuterPair`); `Enter` drops a
stray leading `{` or trailing `}` and braces the rest (`literalFrom`). It is titled by the
element it edits, whichever bar opened it (*Paragraph · Attributes*, *Bold · Attributes*:
`FieldStep.heading`, `attributesTitle`), stands at that element — a run's verb carries it as
`target`, a block's field stands at the block's left edge from every route (`blockAnchor`) —
and its keys line follows what `Enter` will commit (`keysFor`): `↵ set · Esc cancel · empty
removes · .class #id key=value`, the syntax in the code font, and once an existing literal is
emptied (or only a stray brace left) `↵ removes .x #y · Esc keeps them` in the text's colour.
`Enter` sets it in one transaction, so one undo step, and the hint says *Attributes set —
Ctrl+Z*; an empty field removes it (*Attributes removed — Ctrl+Z*); `Esc` changes nothing, and
so does `Enter` in a field left as it was shown (`attributesField`'s `unchanged`: a literal the
author wrote as `{ .a }` is not rewritten, nothing is said to be set). A refusal names the
literal as the field shows it, without its braces (`literalRefusal`; the code block's
opening line, whose text holds them, has it named whole), the values it names carried as
code parts (`said`/`value`, never recovered from the prose) and its line kept to about 80
characters. The braces a paste or a
typed `}` brings in are stripped as an edit of the input's own undo history, not while an IME
composes (`InlineField.changed`). A literal markdown-it-attrs would not read
back whole is refused with the reason beside the field, which stays open with it
(`literalRefusal`, the stage-3 reader; `refusedStep`). The block is the innermost list item holding the selection, else the top-level
block: a nested paragraph's literal is not written, so the caret in a paragraph in a quote
gives the quote its attributes, and the field's label says which block it is.

| Block | Written | The plugin gives it to |
| --- | --- | --- |
| Paragraph (an image alone in one too) | after a space at the end of its last line: `text {.x}` | the `<p>` |
| Heading | at the end of its line: `## Title {.x}`; its `#id` is the heading's anchor | the `<hN>` |
| List item | at the end of its first paragraph, at any depth: `- text {.x}` | the `<li>` |
| Quote | a line of its own under its last paragraph, inside it: `> {.x}` | the `<blockquote>` |
| Table | a line of its own under a blank line after it: `{.x}` (one right under it stays there) | the `<table>` |
| Fenced code | after the opening fence's info string: ```` ```js {.x} ```` | the `<code>` |
| Rule (selected) | after the rule: `--- {.x}` | the `<hr>` |
| List (one it has already) | where it stood: under its last line, or under a blank line | the `<ul>`/`<ol>` |

Where no literal can go the entry is disabled and says why — in its tooltip, and on its
preview card, where the eye already is — rather than writing one the file would not keep:
a container (the preview draws a literal on its `:::` line, but the container node has no
slot for one, so a container written with one is a source block; its classes are its name
and info), an admonition (the plugin gives a
literal on the `!!!` line to the title bar), a quote ending in another block, a list item
not starting with a paragraph that ends in text, a requirement heading (its anchor is Req
Explorer's), an indented code block (no opening line), a source block, the front matter,
injected content. A block that already has a literal stays a native block with the literal
edited in place; a literal the reader refuses when the file is opened leaves its block a
source block, as above.

**Containers and admonitions.** Both are one top-level block: untouched, their slice;
changed, the wrapper is written by rule around its blocks, which carry no `src`. A
container's `info` is the rest of its opening line after the name, verbatim; the fence is
written as it was unless something inside would close it early — markdown-it-container ends
a container at the first line of colons at least as long as its fence, whatever block
the line belongs to — so the body is written first and any such line of it (a nested
container's fence, a line of colons in code or in a paragraph) lengthens the fence
afterwards (`containerFence`, on the written text, not the node kinds). Most class
names draw nothing, so `editor.css` outlines a container — an outline, which takes no room,
so the preview's layout holds. An
admonition's `header` is its opening line as written, emitted while type and title are what
it says (`!!! note Some title` stays unquoted when only the body changed); the verbs that
change type or title clear it, and the line is then `!!! type "Title"`, the quoted form the
plugin reads for any title. The title bar is `p.admonition-title`, the first child of
`div.admonition`, which the stylesheet targets as a child (`.admonition > .admonition-title`).
A content hole must be the only child of its element, so the schema cannot draw it; the page
draws it as a raw widget at the start of the admonition's content (`webview/wrappers.ts`),
and the pinning test puts it there the same way (`fakeDom.ts`). A title is a string: one
holding Markdown renders styled in the preview and shows its markers in the editor.

**One level of nesting.** A top-level container or admonition may hold one more
(`MAX_WRAPPER_DEPTH`); a third level stays raw. So does a nested container its own fence
does not close: with equal fences the first `:::` closes the outer one, the inner is closed
by its parent, and the lines after it are no longer what they look like. An admonition with
a second class (`!!! warning big "T"`), and attributes on either wrapper or on an admonition
title, have no slot and stay raw too.

**In the page** (`webview/wrappers.ts`): `Enter` in an empty last paragraph of a wrapper
leaves it (the paragraph moves after it; a wrapper's only paragraph stays, since `block+`
cannot be empty), and in an empty paragraph elsewhere in it inserts a paragraph rather than
splitting the wrapper in two, as ProseMirror's `liftEmptyBlock` would; `Backspace` at the
start of an empty first paragraph lifts the wrapper's blocks out (`unwrapTransaction`, the
same transaction as the bars' *Remove …, keep content*). The toolbar inserts both natively
(`insertWrapperTransaction`, `insert-wrapper`), and **Span with class** (`attr-span`) asks
for the literal in the attributes field (above), empty between the braces it draws;
**Attributes…** (`block-attrs`) does the same for the block at the caret (above).

### Tables

**Pipe tables are native; multimd's extensions stay raw** (Daniel, 2026-09-29). The engine's
table rule is markdown-it-multimd-table's, which reads GFM's pipe table and a good deal more.
The editor edits the GFM subset as a table — a header row, the delimiter row with optional `:`
alignment, body rows, one line each, inline content in the cells — and leaves every table
that uses anything else a source block, edited as Markdown exactly as before.

**What stays raw, and how it is told** (`pipeTableNotEditableBecause` in `blocks.ts`). From the
tokens wherever they show it: a colspan (`||`) or rowspan (`^^`) cell carries a `colspan` or
`rowspan` attribute, a `+` in the delimiter row a `class`; a caption (`[…]` above or below) is
`caption_open`; a headerless table has no `thead`, a second header row is a second `tr` in
it, a second body after a blank line a second `tbody` — the plugin joins tables a blank line
apart into one; a multi-line row (`\` at a line's end) is a `tr` whose map spans lines, its
cells holding paragraphs. From the delimiter row's slice where only the source tells: a `=`
(`|===|`), which the tokens do not show. And a table whose cells hold what a cell cannot
hold here: a row of another width than the header (the plugin renders it ragged), a
sidenote or marginal note (below), code holding a `|`, anything that already makes a
paragraph raw (inline HTML, an abbreviation). A source block that is a table says so
in its bar — *Source · multimd table*, or *Source · table* for one of the last kind
(`construct` on `raw_block`) — so the table with no Row and Column menus explains itself
beside the one that has them. A table inside a container, a quote or a list leaves that
block a source block, as before: `table` is in its own schema group, top level only.

**The model** (`schema.ts`, *Tables*). `prosemirror-tables`' four nodes, made by its
`tableNodes`; a cell is a textblock whose content is the paragraph's inline set without a
hard break (a row is one line — `\` at its end would continue the row, `<br>` is raw HTML)
and without the two notes with a reference, whose `|` is a cell boundary: escaped as `\|`,
the notes plugin still ends the reference there, backslash and all. A column's alignment is
an `align` attribute of every cell of it, drawn as `style="text-align:…"`, as the plugin
draws it. The library draws every row inside one `<tbody>` (one node has one content hole),
the header row's cells `<th>`: a stylesheet rule keyed on `thead` does not reach the header
here, and `tr:nth-child(2n)` counts the header row. Spans and column widths are not Markdown:
a pasted `colspan` reads as 1, and `columnResizing` is not installed.

**The tidy form** (`serialize.ts`). A changed table is written as the extension's own **Format
Table** writes one — `tableLines` hands the cells' Markdown to `MDTable` in
`src/services/table`, so the editor and the text editor's command cannot disagree on what a
tidy table is: `| cell | cell |`, every cell padded to its column's widest (monospace
columns, a CJK character two), the column at least as wide as its delimiter needs, the
delimiter row carrying the colons (`---`, `:--`, `:-:`, `--:`). A cell is its inline Markdown on
one line, trimmed: `|` in text is `\|`, escaped where the text is escaped (`ESCAPE_IN_CELL`,
beside `ESCAPE_EXTRA`) — in text, alt text, a sidebar's text and a link title — never by a pass
over the finished cell, which would escape a literal's own `\|` a second time; an empty cell is its padding, never `||` (a colspan);
a cell reading as a delimiter cell (`---`) has its first character escaped; `^^` is escaped as
every `^` is. The row scan finds boundaries before any inline parse, so a link's destination
in a cell has `|` and a backtick percent-encoded, a backtick in its title is escaped, a bare
link holding either is written inline, and a text's `\` right before a code span is `&#92;`
(the scan reads `\\` as escaping the backtick after it). Code holding a `|` has no spelling —
the scan splits a row at it inside a longer fence and not inside a single-backtick one — nor
has an attribute span's literal holding a `|` or a backtick; the page refuses to make either
(`unwritableInTable`, a `filterTransaction` in `webview/tables.ts`, as the notes' refusal
works), and a table the file holds either in is a source block (`blocks.ts`), so no table is
drawn editable that the page could not write back. Wrapping never touches a table: its serializer writes whole rows, and `wrap.ts` only
wraps paragraphs. An untouched table is its slice, in whatever form it was written, and the
tidy form is a fixed point: parsed and written again it is the same text. Found on the way:
`MDTable` computed a column's width floor before its alignment was known, so Format Table wrote
a narrow aligned column's delimiter as a bare `:`; setting the alignments now recomputes it.

**The keys** (`webview/tables.ts`, ahead of the Markdown keys). `Tab` moves to the next cell,
its text selected, and in the last cell adds a row and goes into it; `Shift+Tab` moves back
and stays in the first cell. `Enter` moves to the cell below — never a line break, since a
cell holds one line and ProseMirror's split would split the cell into two cells — and in the
last row adds one; a caret in an empty last row (a caret, not cells selected down into it)
takes the row away again and leaves the table for a new paragraph after it, as `Enter` in an
empty last item leaves a list. `Shift+Enter`, a hard break, is refused with the reason beside
the caret (`CELL_BREAK_REFUSAL`, the one sentence any refused break says). Arrows, a drag across cells (a
`CellSelection`, drawn in the selection colour) and pasting cells are `tableEditing`'s; a cell
has no block type, so the block types are locked there (`TABLE_LOCK`, on `isInTable`): dimmed in
the Block type menu with that reason, while the menu itself opens for its one entry that is not a type,
**Attributes of Table…**, which keeps the state Formatting's has (`ToolbarView.updateFace`).

**What the page adds to a table's look**, each an affordance or feedback, not decoration
(Daniel, 2026-09-29, after the screenshots): a hairline around the table the caret is in, the
focus colour at 40 %, 1px, no offset — the table looks editable before its bar arrives; every
cell of an edited table at least a line high and 1.5em wide with a faint inner line, since VS
Code's `markdown.css` draws no cell border and a new table of empty rows showed as two
hairlines; the cells a verb just made highlighted and faded over 600 ms (`FLASH_MS`, held
without the fade under `prefers-reduced-motion`; only the verb's transaction arms the timer,
and any other change — typing, an undo — ends the flash rather than carrying it onto cells it
may no longer mean); and after a delete the caret in the cell now
standing where the deleted one stood, so the edit shows where it left the person. None of it
reaches a table another extension renders (a summary table): the rules are on the editor's
own `table` nodes.

**The invariants the library does not keep** (`normalizeTables`, run by every verb and
appended to every other transaction): exactly one header row, the first — a row added above
the header is the new header, a deleted header row hands the role to the next — and one
alignment per column, the header cell's. The verbs that add a row copy the alignment of the
row beside it, so a row added above the header keeps the columns aligned. There is no
*Toggle header row*: GFM has no table without a header, and multimd's headerless one is raw.

**The bar** (`objectToolbar.ts`, Daniel, 2026-09-29): five slots — `Row` (*Insert above*,
*Insert below* with `Tab at end` as its keyboard route, *Delete row*), `Column` (*Insert
left*, *Insert right*, *Delete column*), `Align` (*Left*, *Center*, *Right*, each with its
delimiter, the current one marked with a ✓ — state apart from the focus ring; the marked one
chosen again is the default, `---`), a gap,
then *Edit source* and *Delete table*. The three are set-verbs: a menu opens under the verb on
a click, `Enter` or `Space`, in the formatting toolbar's menu chrome (`.mep-menu`), the arrows
move, `Enter` chooses, `Esc` closes back to the verb. They act on the rows and columns the
selection is in. At rest the caret's cell carries a 2 px ring inside it (`mep-cell-active`,
`tables.ts`); only while *Row* is open, focused or hovered is the caret's row tinted, and
only while *Column* or *Align* is, its column — node decorations on the cells
(`ObjectBar.activeVerb`, `BarDecor.tint`) — so *above*, *left* and *right* have something to
be relative to, and a tint the whole time the bar showed no longer reads as styling. Deleting the last row
or the last column is refused with *Delete table* named instead. *Edit source* replaces the
table by a source block holding its text (its slice untouched, else the tidy form) and opens
its box; the commit is parsed by the host again, a table once more if it still is one.
**Insert → Table** makes a table natively after the current block (`insert-table`): a header
row `Column 1` … `Column 3` and two empty rows, the first header cell's text selected.

**Positions** (`positions.ts`). A cell is a textblock but not a line: its text starts after a
`|`. The anchors of a table are a line break before every row but the first, a `|` before
every cell and after the last, and after the header — whether a body follows or not — the
delimiter row's `|`s, one per boundary of the header's cells, after a line break; the padding
and the dashes are delimiter runs. So a position after a cell's text
maps before its padding, and back. A code lens on any of a table's lines goes on the table
block, as on any block (`blockIndexForLine`).

### Properties

**The front matter is a properties panel, edited in place** (Daniel, 2026-09-29, sketch 8:
collapsed by default, `uid` read-only, a nested key one row that opens the source; a
generic panel for Markdown Extended Pro, never a Req Explorer form). The node is still the
`front_matter` atom its slice made, and its `src` is still what the serializer writes; what
changed is that the page can now set that `src` — from a row of the panel, in one
transaction (`commitFrontMatter` in `webview/main.ts`, a `setNodeMarkup` under
`closeHistory`), so every edit is one undo step of its own — never merged with the one made a
moment before, which is what makes *Removed `key` — Ctrl+Z* true after two quick edits — and
is posted like any block edit. `fidelity.ts` never clears a source node's
`src`, so nothing else is needed for "no longer untouched": the new `src` *is* the
serialization of the model.

**The model** (`frontMatter.ts`, pure, loaded by the page and the tests alike).
`splitFrontMatter` cuts the `src` into its opening line, the YAML and its closing line
(`---` or `...`; none for a front matter the end of the file closed), each with its
terminator, and `joinFrontMatter` puts them back exactly. `readProperties` reads the YAML
with the `yaml` package's `parseDocument` (`uniqueKeys`) — the parser of the family VS
Code's own YAML tooling is built on — and gives one `Property` per top-level key. The kinds,
as the module states them:

- a scalar that is `true` or `false` (any case YAML reads as a boolean) — `boolean`, a checkbox;
- `uid`, or a key ending in `uid` or `id` whose value is a UUID — `id`, read-only;
- a string that is a date, `YYYY-MM-DD` — `date`;
- `lang` — `choice`, a text field offering the values `lang` has anywhere in the file;
- any other one-line scalar (a string, a number, an empty value) — `text`;
- a sequence whose items are all one-line scalars — `list`, chips, in its own style: a
  flow sequence (`[a, b]`) stays flow, a block one (`- a`) block;
- anything else — a map, a sequence holding a map or a list, a multi-line string, an
  alias — `source`: one row saying what it holds, whose value is edited as YAML in the
  block's source.

No enumeration is guessed from values beyond `lang` (`ENUMERATED_KEYS`), and no schema is
read. A YAML the parser refuses (a syntax error, a duplicate key) or whose top level is not
a map is one row saying why, beside *edit as source*.

**In place, not round-tripped.** An edit is a text splice at the offsets `parseDocument`
reports for the node it changes (with `keepSourceTokens`, for the indicators the nodes do not
carry) — `setText` and `setBoolean` replace a scalar's value characters (an anchor before it,
a comment after it stay; an empty value is written right after its colon, so `key:   # note`
becomes `key: x   # note`, not `x# note`); `addItem` inserts `, x` after a flow list's last
item, or a line of the last item's indentation and `- ` (not its anchor or tag) after a block
list's; `removeItem` cuts a flow item's own text with one comma, or a block item's line;
`removeProperty` deletes a pair's lines; `addProperty` appends `key: value`, only to a block
mapping or an empty YAML (a flow map or a list would not take the line as a key) and with a key
quoted where plain would not read back as itself — and the document is
never written back through `yaml`'s stringifier, which would normalize indentation, spacing
and the blank lines between keys. Key order, comments, quoting, anchors, block scalars,
blank lines and line endings of every key not edited are therefore the file's bytes; a new
line is terminated with the front matter's own line ending (`eolOf`). A value keeps its
scalar's quoting: a double- or single-quoted one stays so; a plain one stays plain where
plain text reads back as the same kind of value (`readsAsPlainString`: a number as a
number, a string as that exact string), and is single-quoted otherwise, so `true`, `42`,
`a # b` or `a: b` typed into a text row stay text. A new key's value is written as typed
where it reads as one plain scalar or a flow list of scalars (`2026-10-01`, `true`,
`[a, b]`) — typed from its value, as every other row — else quoted. An edit whose key is not
there, or not of its kind, returns `null` rather than guess, and so does one whose result would
not parse or would leave an alias naming no anchor (`checked`: removing `&x a` while `*x` stands
elsewhere). A key is named for an edit by where it stands as well as by its name (`KeyRef`,
`{ offset, key }`): `1:` and `'1':` are two keys that read as one name. `frontMatter.test.ts` holds a
YAML with comments, an anchor and its alias, a block scalar, both list styles and a nested
list of maps to "one scalar changed, one line changed", every other kind of edit to the same,
LF and CRLF, and Req Explorer's conformance documents (`FR-CON.md`, `FR-CON.de.md`) to one
line changed and a parse with the same blocks.

*Its limits, as built:* removing a key leaves a comment line above it, which may have been
about it; a new key goes at the end, never beside a related one; the last item of a block list
removed leaves `key: []`, since a block list cannot be empty.

**The panel** (`webview/properties.ts`, `PropertiesView`, the `front_matter` node view).
A header `▸ Properties  <n>` — the count of top-level keys — and **Edit as source** at its
right, collapsed by default; the state is remembered per document in `localStorage` under
the document's uri, which the host writes on the page's mount element
(`data-document-uri`, `host/html.ts`) — a page without storage opens collapsed. Expanded,
one row per key: the key in the editor's monospace, since it *is* the key, and the control
of its kind — a text field (the inline field's colours, as wide as its value — `field-sizing:
content`, `size` as the fallback — with a 1px border at 20 % of the foreground at rest, stronger
on hover, the focus colour on focus: an editable value must look editable before the pointer
finds it, and the read-only uid, borderless and dimmed, is told apart by that difference); a date as its text as the file writes it, with a calendar
button that opens the browser's picker from a date input kept out of sight (`showPicker`,
`Alt+↓` in the field too) — `<input type="date">` itself shows the system locale's
`09/29/2026` beside the file's `2026-09-29`, a second spelling of one value — and a text that
is no date refused with the reason; `lang` a text field whose values are listed under it in
the editor's one completion list (`CompletionListView`, `webview/completionList.ts`, as the
link field's and the language completions are), opened on focus, narrowed to the values holding
what is typed, `↓`/`↑` and `Enter` to set one, `Esc` closing it before it reverts the row — a
native `datalist` would have been the browser's chrome beside the editor's; a checkbox; chips with `×` and a dashed **+ add**; a uid in mono, dimmed, copied on a
click (`navigator.clipboard`, else `execCommand('copy')`); a source row *`<n>` items, nested ·
edit as source*. The last row is **+ Add property**: the name, then the value. A row's `×`
stands right after its value — at the row's far end it was 900 px from the key it removes — shows
on hover or while the row has the focus, keeps its place so nothing moves, is a Tab stop named
*Remove `key`*, and removes the key; so does `Shift+Delete` on any of the row's controls — *Removed `key` — Ctrl+Z*, in the caret hint, which `showHint` can now place under
an element (`near`) since the caret is not where the panel is. A uid row has no `×`:
read-only is read-only.

*The keys.* `Enter` commits a row, `Esc` reverts it, a second `Esc` puts the caret in the text
after the front matter (`leaveFrontMatter`). `Tab` goes through the rows in the browser's
order (each row's control, a list's **+ add**, the row's `×`, then **+ Add property**). A row is committed when the focus leaves it too — a deliberate difference from the
inline field, which is gone once it loses the focus: a row stays and shows its value, and a
value that showed typed and then silently reverted would say something the file does not
hold. `Ctrl+Z` in a field with typing of its own undoes the typing; anywhere else in the
panel it runs the editor's `undo` (`history` on the port), and is kept from VS Code either
way; a field with no committed value of its own (a new property's name and value) is all
typing. Rows with typing not yet committed register with the page as a `SourceEditor`, so
`Ctrl+S` commits them before it saves, as it commits an open source box.

*A click during typing is not lost.* The commit on leaving redraws the rows, and a redraw
between a press and its release leaves the click nowhere — a `×`, a checkbox, a chip's `×`,
**+ add**, the calendar. So while a field holds uncommitted typing, a press on anything in the
panel but a text field is kept from moving the focus (`preventDefault` on `mousedown`, in the
capture phase), and each action commits the typing itself first (`flushDirty`) and then looks
its key up in the model as it now is (`ref`: the row's index and name), since the commit may
have moved every offset after it.

*A redraw keeps the focus.* Every commit sets the node's `src`, ProseMirror calls `update`,
and the panel draws its rows again (only when `src` changed). The focused control is found
again by its slot (`data-slot`: `value:<row>`, `remove:<row>`, `add-item:<row>`, `add:name`, …,
by row index, since two keys can share a name) and focused, with
typing that had not been committed restored where the value under it did not change — so
`Tab` after typing lands on the next row although the commit redrew the panel under it (the
commit runs on a zero-delay timer after the blur, once the focus has moved), and a re-sync
from the host while a field is being typed in does not wipe it.

*The source box.* **Edit as source** and a source row's link open the YAML between the fences
in the raw block's textarea chrome (`mep-raw-editor`), `Ctrl+Enter` or leaving applies, `Esc`
cancels, as a source block's box; from a row it opens with the caret at that key and the page
scrolled so the key's line is in view. The fences are not in the box: they are what makes the
block front matter, and a box that could delete one would turn the YAML into a rule and a
setext heading on the next parse. An emptied box leaves `---` twice. A `---` line typed *in*
the box does end the front matter there, though, and only the host's parse can show what follows
as the blocks it is. So a commit from the box — `Ctrl+Enter`, leaving it, a save — whose YAML
holds such a line asks for that parse (`holdsFenceLine`, the parser's rule per line: up to three
spaces, at least as many dashes as the opening fence, then white space only, or `...`;
`commitFrontMatter` with `reparse`, which sets `reparseWanted` as a source block's commit does: at
once, or in the save's own edit). Any other commit, and a row's edit, asks for none: a parse drops
the edit still waiting in the delay, so typing right after leaving the box would be lost for a
parse that changes nothing (Daniel, 2026-12-07). Through 4.17.0 no commit asked for it: the panel kept the whole text as its YAML until some other
parse came, which then gave it the shortened YAML while the box stayed open with the whole text,
and the next save wrote the rest a second time — or a change from outside elsewhere closed the box
as unapplied and put that text, already in the file, on the clipboard. The panel now closes a box
the parse splits as a source block's box closes for its own parse (#50, below): under
`takingOwnParse`, any body other than the one the box last wrote (`areaSource`) is such a split —
the YAML between the fences is kept as written, so nothing else changes it — and the panel
reports `sourceParsed`, the keyboard going to where the text now ends (the block there selected
when it is a source block) and what was typed after the save to the clipboard (#54).

*What a closed box held* (`lostInBox`, both kinds of box) is two answers: whether it held a
change in no document (`changed`), and the text to keep (`typed`). Blank lines at the box's
edges are no change (Enter at the end after a save). A box emptied, or holding blank lines only,
changed the source but holds nothing to keep: the clipboard keeps what it held, and the refusal
leaves it out — *Not applied — the front matter changed outside the editor.* (the block's alike)
for a change from outside, *Saved — it became separate blocks. What you changed after saving
isn't in the file.* for its save's parse.

*The caret, positions and the bar.* The node is still an atom for `positions.ts`: the
position before it is its slice's start, one inside it maps before it. A field is not a place
in the text, so while one has the focus the page reports the caret as none (`inControl` in
`main.ts`, a `control` in `focusPlace.ts` — an open source box too — and a
`focusin`/`focusout` listener that reports again) and
`visualEditor.active()` answers `caret: undefined`. The object toolbar draws no bar for the
front matter's label alone (`barless`, which a heading shares): its verbs are the panel's
header, and the bar carries only other extensions' code actions, when there are some. While
a field, the source box or a header button has the focus, the selection hidden behind the
panel gets no bar and the formatting row is refused: the panel's controls are `control` in
`focusPlace.ts` (below, "The object toolbar").

**Insert → Properties** (`insert-properties`, `insertPropertiesTransaction`) inserts a
`front_matter` node holding `---` twice, in the document's line ending, as the first node,
and opens the panel at the name of a new property (`addPropertyAt`). The block after it now
follows something else, so the fidelity plugin clears its gap and it is written a blank line
below. The entry is disabled, saying why, in a document that has front matter; the toolbar's
test holds the entry's syntax to parse as front matter and render nothing.

**Req Explorer.** Nothing in the contract changes. Its marks and lenses read line numbers
from the text the host holds, and an edit to the front matter shifts the lines below it
exactly as typing a line into a paragraph does: the host maps a lens by the block's lines in
its own parse of the page's text, and the re-sync takes any document it posts back in place.
The conformance suite (`REQ_EXPLORER_ROOT=… npm test`) runs `FR-CON.md` and `FR-CON.de.md`
through the panel's edit — the model's `setText` on `lang`, set as the node's `src` — to one line
changed, LF and CRLF, and a parse of the result with the same blocks.

*Left for later: a schema.* The typing reads the value alone. The hook for more is
`ENUMERATED_KEYS` and `propertyOf` in `frontMatter.ts`: a later step lets an extension say
what a key is — a closed set of values, a date, an id minted elsewhere — through the same
kind of exported function the includes use, and the panel would type a row from that before
its value. Not built: which extension may type which keys, and what the panel does when two
disagree, are questions of their own.

### Injected content

Req Explorer marks every token its preview plugin injects under
`token.meta.reqExplorer` (SPEC §10.2). The editor reads the mark and treats each kind
differently:

| Mark | Example | Editor treatment |
| --- | --- | --- |
| `atom` | Status badge, `table.req-summary` | A read-only block or inline atom showing the rendering; nothing is written |
| `expansion` | A snippet expanded from `<!-- include: id -->` | One read-only block; the directive line is written back. Its object toolbar offers **Open snippet** only with `path` — a `missing` expansion has none — and **Change snippet…** (below, *Includes from other extensions*), **Show in text editor** and **Delete directive** always |
| `decoration` | `span.req-ref` around a bare id | Not a node: the id stays editable text, carrying a `req_ref` mark that is never serialized |

Token ranges nobody marked and no source line accounts for (the footnote list
`markdown-it-footnote` appends where a parse is not in place — none of the editor's
own since wave 4 #5b) become `injected_block`s of kind `generated`. A
requirement heading's `ID: ` prefix is lifted into `reqPrefix` and rendered
non-editable; the `{#anchor}` suffix is kept verbatim in `attrsSuffix`. A heading is
recognised as the artifact's by **either of two signals** in the token stream
(`liftRequirementPrefix`): the badge atom in it naming the id, or — for a heading that is
itself the top-level block — the summary table (`injected_block`, mark `{ kind: 'atom',
artifact }`) that is the next top-level block, blank lines aside, naming it; the text
must start with `ID: ` either way. Two, because Req Explorer injects either or both: since
`CR-RXE-129` the summary is the one status surface and a heading whose table shows the
status gets no badge, while a heading with no table keeps its badge. Reading one signal
alone would leave the other kind of heading with an editable id.

### Host and page

`host/provider.ts` registers a `CustomTextEditorProvider` (`markdownExtended.visualEditor`,
priority `option`) over the file's own `TextDocument`, so Req Explorer's
`WorkspaceEdit`s, the text editor and the rich editor meet in one buffer and VS Code
keeps dirty state, save and undo. Each open editor is a `VisualEditorSession`
(`host/session.ts`); the page is `webview/main.ts`, bundled on its own because it
must not import the parser (it imports `schema.ts`, `fidelity.ts` and `serialize.ts`
directly, never the barrel). That keeps the document parser and the block plugins out of
the page. markdown-it itself is in it, with the registry's plugins that add an inline rule
(`plugin/inlinePlugins.ts`): after an edit the page writes each textblock it touched as the
save will and parses it (`inlineEngine.ts`), and refuses the edit when a sidebar would not
read back where it stands, or text would read as one it does not show (`unwritableInNote`
in `serialize.ts`). The engine is built from the host's definition — its linkify and
typographer settings and which of those plugins its registry runs, in its order
(`inlineEngineDefinition`) — posted with each document; other extensions' plugins are not
in the page and not asked.

The protocol (`protocol.ts`) carries the parsed document one way and the finished
text the other — never a diff:

| Direction | Message | Meaning |
| --- | --- | --- |
| host → page | `document { json, version, seq, defaultWrap, includes, inline, history?, requested?, editDropped?, echo? }` | Show this parse of document `version` (`seq`: the session's count of documents posted, sent back as `baseSeq`); `includes`: whether any extension offers include choices (below); `inline`: the engine the page checks an edit's textblocks with; `history { kind, outside }`: VS Code's undo or redo made this text, and whether the step it took was another writer's; `requested`: a write the page asked for (a completion, a code action, a lens); `editDropped`: the page's last edit was dropped because the file changed meanwhile (below, *One timeline*); `echo`: the text is the page's own, parsed again — a reparse it asked for, an engine changed — and what the page sent after it is written, not dropped (below, *Typing while the page's own text is parsed*) |
| host → page | `rendered { requestId, html }` | A raw block's new source, rendered by the host engine |
| host → page | `error { message }` | The document cannot be shown without loss; offer the text editor |
| host → page | `lenses { version, blocks, rows }` | Other extensions' code lenses, one row of `{ id?, title, tooltip?, surface?, artifact?, relation? }` per top-level block index (below) |
| host → page | `actions { requestId, blockIndex, items }` | The code actions for one block, `{ id, title, kind, refusal? }` each (below) |
| host → page | `invalidateActions { refused? }` | Every answer the page holds may be stale; ask again. With `refused`, that action was not applied (below) |
| host → page | `revealAnchor { anchor, line }` | Bring a followed link's fragment into view and put the caret there: the block `line` starts, and in it the element with the id `anchor` (a nested heading's explicit id); else (no line) the page's element with that id (below) |
| host → page | `includeChosen { requestId, insert? }` | The include line chosen in the QuickPick, as its provider offered it; none when dismissed or nothing was offered (below) |
| host → page | `linkChoicesResult { requestId, items }` | Completions for a link's field, `{ value, label, detail?, kind }` each, best first, capped (below, *Links and images*) |
| host → page | `filesChosen { requestId, files }` | The answer to `pickImage`, `insertFiles` and `saveImage`: the files to insert, `{ src, alt, image }` each — `src` relative to the document, POSIX, percent-encoded; for `saveImage` the copy the host wrote; empty when the dialog was dismissed or nothing could be written (below) |
| host → page | `imagesResolved { requestId, sources }` | For each asked `src` that names a file, the webview uri to load it from; a `src` left out is shown as written (below) |
| host → page | `reportCaret` | Report the caret again, the same one included: the host forgot it and no document is on its way (below, *Source positions*) |
| host → page | `map { id, toSource?, toPage? }` | Map these page positions to source positions and these source positions to page positions, with the page's own document (below) |
| host → page | `completions { requestId, version, items, incomplete }` | The completions at the caret, `{ label, detail?, kind?, insertText, range?, sortText?, filterText?, snippetOrEdits? }` each, VS Code's order, capped; empty when stale (below, *Completion, diagnostics and hover*) |
| host → page | `completionSettings { acceptSuggestionOnEnter }` | VS Code's `editor.acceptSuggestionOnEnter` for Markdown (`on`, `smart`, `off`): after every `document` and when it changes |
| host → page | `findSettings { seed }` | VS Code's `editor.find.seedSearchStringFromSelection` for Markdown (`never`, `always`, `selection`), which the find bar seeds its field by: after every `document` and when it changes (below, *Finding text*) |
| host → page | `completionApplied { requestId, version, caret }` | After the document the applied completion produced: where the caret goes in it, `null` when nothing was applied |
| host → page | `diagnostics { version, items }` | Every diagnostic VS Code holds for the document, `{ range, severity, message, code?, source? }` each, in the text the host holds for the page |
| host → page | `quickFixes { requestId, items }` | The quick fixes for a diagnostic's range, `CodeActionItem`s run with `runAction` |
| host → page | `hoverResult { requestId, html, range? }` | The hover providers' Markdown, rendered by the host with only trusted command links kept (as `data-mep-command` ids), and its source range |
| host → page | `review { base, label }` | Show the page's changes against `base`, the earlier version parsed as the document is; `label` names it (`Compared with …`). A second one replaces the base and starts at change 1 (below, *Showing changes*) |
| host → page | `reviewFailed { reason }` | The earlier version could not be read or parsed (`unreadable`): the page stays as it is and says so |
| host → page | `reviewEnd` | The palette's **Hide Changes**: leave as the page's own button does; always answered with `reviewEnded` |
| host → page | `reviewStep { direction }` | Alt+F5, Shift+Alt+F5 and the palette: the next (`1`) or previous (`-1`) change |
| page → host | `ready` | Loaded; send the document |
| page → host | `edit { text, baseVersion, baseSeq, save?, reparse? }` | The whole text as the page would save it (250 ms after the last change); with `save`, the person pressed Ctrl+S and the host saves after applying it; with `reparse`, the host posts the document back after applying it, although it is the page's own text (the toolbar wrote syntax as source) |
| page → host | `history { kind, steps, baseVersion, baseSeq, text? }` | Ctrl+Z or the redo key in the page. With `text`, the page took back (brought again) a step of its own, and the host runs VS Code's `undo` (`redo`) up to `steps` times until the document holds `text`; without, the step is VS Code's and the host runs it once (below, *One timeline*) |
| page → host | `render { requestId, src }` | Render this raw block source |
| page → host | `openSnippet { path }` | Open an expansion's snippet file (only paths the document's own marks name are opened) |
| page → host | `openSource { line }` | Open the text editor beside, at this line |
| page → host | `openLink { href }` | Follow a Ctrl/Cmd+clicked link (a plain-clicked one in a read model); the host resolves it against the document (`host/links.ts`) |
| page → host | `refreshLenses` | Ask VS Code for the lenses again (the page took the focus or came back into view) |
| page → host | `runLens { id }` | Run the command of a lens from the last `lenses` |
| page → host | `actionsFor { requestId, blockIndex, blocks }` | The object toolbar opened for this top-level block of a page holding `blocks` |
| page → host | `runAction { id }` | Apply a code action from an `actions` answer: its edit, then its command |
| page → host | `pickInclude { requestId, replace? }` | Show the include choices other extensions offer; with `replace: { blockIndex }`, for that expansion's directive (below) |
| page → host | `linkChoices { requestId, query, images? }` | Complete a link's field holding `query`; with `images`, an image's path (below) |
| page → host | `pickImage { requestId }` | **Insert → Image…**: VS Code's open dialog, images, in the document's folder (below) |
| page → host | `insertFiles { requestId, uris }` | Files dropped from VS Code's Explorer view, as uris, to be made relative to the document (below) |
| page → host | `saveImage { requestId, bytes, suggestedName }` | Write a copy of a bitmap (base64) beside the document: a pasted screenshot, an image dropped from the system (below) |
| page → host | `resolveImages { requestId, srcs }` | Where the page may load these images from (below) |
| page → host | `caret { baseVersion, baseSeq, position }` | Where the caret is in the text the host holds — 0-based line and UTF-16 character, `null` for none — 100 ms after the selection settles, behind the pending edit (below, *Source positions*) |
| page → host | `mapped { id, baseVersion, baseSeq, toSource, toPage }` | The answer to `map`, one entry per position asked (`null` for none), behind the pending edit (below) |
| page → host | `complete { requestId, baseVersion, position, triggerCharacter? }` | Ask the completion providers at the caret: a non-word character was typed, or `Ctrl+Space` (none); behind the pending edit |
| page → host | `applyCompletion { requestId, index, baseVersion, position }` | Accept item `index`: the host applies its edit to the source and posts the document |
| page → host | `quickFixesFor { requestId, baseVersion, baseSeq, range }` | The quick fixes for a diagnostic the card shows |
| page → host | `hover { requestId, baseVersion, position }` | Ask the hover providers where the pointer rested |
| page → host | `runHoverCommand { id }` | Run a command link of the last `hoverResult` |
| page → host | `showHoverInEditor { requestId }` | **Show more**: VS Code's hover in the text editor, at that hover's position |
| page → host | `showProblems` | The toolbar's count was clicked: the Problems view |
| page → host | `export { format }` | **Export** in the toolbar: `exportUri` in a format of the table (`formats.ts`), no format pick; the page commits its open boxes and flushes first, and the host starts it in its queue behind that edit, without waiting for it there, unless another export runs |
| host → page | `exportDone { outcome }` | The answer to every `export`: `settled` (done, cancelled, failed) and `refused` (a format the export does not make; the page says so) offer Export again; `busy` (another runs) leaves the page showing that one |
| page → host | `exportSettings` | **Export → Export settings…**: Settings filtered to `markdownExtended.export` |
| page → host | `reviewStarted` | The page shows the changes of the last `review` and is locked, its last typing sent before: from here to `reviewEnded` the host writes nothing for it |
| page → host | `reviewEnded { refused? }` | The page shows no changes any more; with `refused: 'source-open'` it did not start, because a source box holds text not applied |

A raw block's source commit sends its `edit` with `reparse` too, at once (or inside the
save's own edit when Ctrl+S commits it): what the source now says may no longer be a
source block — inline HTML deleted leaves a paragraph — and only the host's
parse can say. The re-sync then puts in whatever the block is; a block still raw is kept
in place with its node view, so a source box left open by a save stays open, focused,
with its text — as long as the parse reads that text as the one source the box wrote.

**A save from a source box whose text the parse divides** (#50). Typed in a box,
`<div>raw</div>`, a blank line and `New para` are two blocks to the host's parse. Through
4.14.0 the save committed the whole text into the block, the parse came back with a source
block `<div>raw</div>` and a paragraph, and the re-sync handed the box's node view the
shortened block (`update`), which left an open box alone: the box stood on the first block
while it held the whole text, and Apply wrote the paragraph into it a second time. Now the
host's parse of the page's own text (`changesText` false) is taken in with `takingOwnParse`
set, and a node view whose open box stands on a block it gives another text than the box
last wrote (`boxSource`) — blank lines at the start and white space at the end aside, which the
parse moves into the gaps while the block stays one (`oneBlockAsWritten`; Enter at the box's
end, then a save, leaves it open) — or removes (another kind: a paragraph), closes the box
without applying and reports it (`sourceParsed`). What the box wrote is in the document, so
the page says nothing and copies nothing; text typed after the save went and before its parse
came back is in no document (`lostInBox` against `boxSource`), and the box's whole text goes on
the clipboard with a refusal at the first of the blocks, *Saved — it became separate blocks.
What you typed after saving isn't in the file; the box's full text is on the clipboard.* A box
that had the focus gives it to the end of the run the parse made of its block (`parsedRun`: its
old place mapped through the re-sync) — the caret after what was typed, or the last block
selected when it is a source block, its outline drawn again where that is the box's own block
(`drawSelection`, as for #23). Undo then takes the box's text out once. What a box writes leaves
out the blank lines at its start and end (`withoutEdgeBlankLines`, in `commit` and
`holdsUnapplied`): the parse never keeps them in the block, so written each time, every save
with the box open added them to the file again, and the box counted as holding text not
applied (`source-open`). The textarea keeps showing them. A block
only drawn anew is opened again as for a change from outside (`reopenBox`). An `insertBlock`
never gets here: it is refused while a box holds text not applied (`source-open`).

**The source box and the mouse.** The textarea lives in a `contenteditable=false` node
view inside ProseMirror's root. `RawBlockView.stopEvent` gives it every event of any type,
and `ignoreMutation` keeps selection changes inside it from ProseMirror. What the event
path did not cover was paint: a click on a block makes a node selection, ProseMirror
hides its own selection with `ProseMirror-hideselection` on the root (transparent caret,
transparent `::selection`) and removes the class only when a later `selectionchange`
moves the DOM selection's anchor. Until then the textarea inherited both, so its caret
and selection were there but invisible. `editor.css` exempts the textarea from both
rules; the real-mouse page test (`rawBlock.e2e.test.ts`) checks the caret colour and
the `::selection` rules with the class in place.

**Links: a plain click does not follow one, a Ctrl/Cmd+click does.** Two paths hold the
one rule (`webview/links.ts`). In rich text a plain click is ProseMirror's and places the
caret; in a rendered block it selects the block. A modified click is taken by the page in
both, and in both the click stops there: VS Code's webview follows every clicked `<a>`
from a listener on its window, with the href resolved against the page's own origin, so a
relative link would lead nowhere. The page posts `openLink` with the href as the element
carries it — a same-document `#fragment` it scrolls to itself — and the host resolves it
against the document and the workspace folder (`resolveLinkTarget`): `http(s)`/`mailto`
to `env.openExternal`, a file to `vscode.open` with its fragment kept, any other scheme
(`command:`, `vscode:`, `javascript:`) refused. A link's `title` shows its href; the
link's own title travels in `data-mep-title`, so copy and paste inside the editor keep it.

**The exception: a read model** (Daniel, 2026-09-28, from the acceptance test). In an
`injected_block` whose mark's kind is `atom` — Req Explorer's summary table — a plain
click on a link opens it too, through the same `openLink` (a relative href resolved on the
host, a `#fragment` scrolled to); `Ctrl+click` does the same. The Ctrl+click rule exists so
a click in text can place the caret; a read model has no text anybody edits here, and a
list of links whose click does not follow the link reads as broken. `followLinksIn` takes
the predicate (`plainFollows`), evaluated per event against the node the view shows now;
an include expansion (mark kind `expansion`) is a snippet's text and keeps the rule, as do
raw blocks and the rest of the page. A press on such a link is prevented, so it does not
select the table.

**A link lands on the element its fragment names** (Daniel, 2026-09-28: in the text
editor the built-in link handling lands on the heading; here the file opened at its
top). `openAt` in `host/session.ts` resolves the fragment against the target file's text
before opening it (`fragmentLine`, `host/links.ts`), as the browser finds it in the
preview: the first heading in document order that carries the fragment — as the one id it
has by `headingIds` (`src/syntax/headingSlug.ts`: its explicit `{#id}`, else its slug, the
slug counted either way), or as the slug a heading with a `{#id}` keeps as a second anchor;
else the first one of whose slugs equals it without case, as the built-in compares (a slug is
a plain heading's id, an explicit id that is the heading's own slug, `## Setup {#setup}`, or
a second anchor; any other explicit id is compared as written) — further than the browser, which finds no element for `#Setup`, so the editor lands where the preview
lands nowhere; else a line fragment (`L12`, `L12,5`). A heading without a source line that is
the first to carry the fragment names no line (`null`), never a later heading. See *Explicit
heading ids* below. The slug is the built-in's, read from where it is true: no public
command of `vscode.markdown-language-features` opens a document at a fragment for another
extension (its `openDocumentLink` is internal), so its rule is ported — trimmed, lower-cased,
`githubSlugReplaceRegex` removed, each white-space character a hyphen, a repeated slug
`-1`, `-2`, … — and the regex is generated from the language server's bundle into
`src/syntax/githubSlugRegex.ts` (the rule itself is `src/syntax/headingSlug.ts`, which the preview's table of contents
links with too). It is github-slugger's table, a snapshot of one Unicode version
(it strips `²` and letters newer than that version), so no `\p{…}` property escape
reproduces it; `host.test.ts` compares it with the regex the test host's VS Code ships, in
the language server's bundle and in the preview's (`extension.js`), and fails when they part. Headings are read with the editor's engine, so `markdown-it-attrs`
has read a `{#id}` (kept under the token's `meta`, `explicitHeadingId`) and taken it out of
the slugged text.

The file then opens with `vscode.open` and `{ selection }`, in whichever editor VS Code
picks for it. In a text editor the line is also revealed `AtTop`. In the Visual Editor
(the active tab is its custom editor for that uri) the file's session is sent the reveal —
at once when its page has the document, else right after the first `document`; sessions are
kept by uri for this, and a reveal for a page whose session does not exist yet waits for it.
A link to the document itself opens nothing and reveals in its own page: the page posts
every fragment it follows, its own document's too, as `openLink`, since its DOM carries only
the headings' explicit ids and the first heading the browser finds may be one that carries a
slug (`# Title` before `## Other {#title}`). It flushes its pending edit first, and the host
resolves the link in its queue, behind that edit, so a fragment is looked up in the text the
page holds (a heading pasted a moment before); the opening itself is started there, not
waited for. A fragment another file does not have opens it at the top and logs an `[INFO]`
line: the link may be older than the heading it named. A heading there that carries it but
has no source line opens the file at the top unlogged, since its preview has the element; a
fragment of this document that names no heading and no element its render carries is
logged too. The page (`revealAnchor` in `webview/main.ts`) takes the top-level block the
host's line starts in — found by bisection over `lineAt`, since block start lines only grow
— so the slug rule lives only on the host; it puts the caret at the block's start and
scrolls it to the top, where `scroll-margin-top` keeps it clear of the formatting row fixed
at the top. The page knows the lines of top-level blocks only, so a heading nested in a
blockquote, an admonition or a `:::` container names its block; the host therefore sends
the heading's explicit id as `anchor`, and the page brings the element with that id inside
the block into view, the caret in it when the block is editable (a rendered block is one
atom and keeps its selection). A nested heading without an explicit id lands on its block's
start. Without a line — a fragment no heading carries, such as a footnote's — the page
scrolls to its element with that id, if there is one.

**Explicit heading ids** (Daniel, 2026-10-01: Req Explorer's `{#fr-1}` anchors landed
nowhere outside the Visual Editor). VS Code's engine installs its heading rule after every
extension's `extendMarkdownIt`, wrapping the rule it finds: it slugs the heading
(`env.slugifier.add`, else a stateless slugifier), `attrSet('id', slug)` over the id
`markdown-it-attrs` put there, then calls the wrapped rule. So `## FR-1: Name {#fr-1}` was
`id="fr-1-name"` in the preview, `markdown.api.render` and the exports. `MarkdownItAttrs`
now keeps a heading's id under `meta.mepExplicitId` (a string, written into the `meta`
object already there: the token stream stays JSON for the language server, and a plugin
holding that object keeps its data) in a core rule after `curly_attributes`, and installs
the `heading_open` rule VS Code's wraps. That rule sets the id back and keeps the slug
VS Code set as an empty `<a id="fr-1-name"></a>` at the start of the heading's content, so a
link written to the slug still lands. VS Code's preview follows a fragment from another
document only to an element of its source map (`.code-line`), so the anchor carries the
heading's `data-line` and the `code-line` class. That puts the anchor into the preview's
scroll sync (VS Code 1.140's `media/index.js`). Editor → preview and the active-line marker
take the last element at or before a line, so a line between the heading and the next block
marks the anchor (a bar one text line high) and a fractional line inside the heading scrolls
to the heading's top. Preview → editor skips the anchor, which has no size, and measures the
heading only down to it (one pixel): with a block after the heading it interpolates to that
block as before; with none it divides by that pixel and runs past the document's end. So
the anchor joins the source map only when a source-mapped block follows the heading; a last
heading's anchor is a plain `<a id>`, which a link inside the preview finds and a link from
another document's preview does not. No second anchor is written when some heading's explicit id
is that slug (`## Setup {#install}`, `## Configuration {#setup}`: `#setup` is the author's),
nor when the id VS Code set is not the slug `headingIds` counts (another rule's id, or a
render without `env.slugifier`, which slugs repeats its own way). The heading has taken its
slug from the builder, so the repeats after it are counted as before. One function states the rule for every surface
that names a heading — `headingIds`: the explicit id, else the slug, the slug counted for
every `heading_open`, and each heading's second anchor — and the table of contents (which
escapes the id into its `href`), the second anchors, `headingAnchors`, the link completion
(which offers an id once, for the first heading that carries it) and `fragmentLine` read it.

An explicit id is not checked against the other headings' slugs: `## Setup {#setup-1}`,
`## Setup`, `## Setup` are `setup-1`, `setup-1`, `setup-2`. Nothing is renamed — the author's
id is the contract — and the first element in document order is the one a fragment names, in
the browser and, by `fragmentLine`, in the Visual Editor.

VS Code's Markdown language server slugs the tokens it receives on its own and reads no
explicit id. Its completion offers `#fr-1-name`, and its Go to Definition follows it; both
now land on the second anchor. With `markdown.validate.enabled` it reports `#fr-1` as a
missing heading: a false report MEP cannot take back, since it does not own that server.

Two limits lie outside what MEP's rules can see. A core rule of another plugin that sets a
heading's id before `curly_attributes` is read as the author's `{#id}`. A `heading_open` rule
another extension installs after MEP runs between VS Code's and MEP's, and reads the slug
as the heading's id.

The session remembers the text it believes the page holds. An `edit` is written only
when its `baseVersion` is the last posted version — or one only echoes superseded, below —
and the document still holds that text — then as **one minimal replacement**
(`minimalEdit.ts`: common prefix and suffix, never splitting `\r\n` or a surrogate pair);
otherwise the page is re-synced and the edit dropped. A document change that leaves the
text equal to the page's is the page's own edit and is not posted back; any other change is
re-parsed and posted. In the error state nothing is written.

**Typing while the page's own text is parsed.** A source box's commit, a YAML box that
writes a fence line, a save from an open box and a block inserted for another extension send
their edit with `reparse`, and a changed engine posts the same text again: the host's answer
is the page's own text, a round trip later (the edit, `applyEdit`, the parse, the post).
Typing made meanwhile was dropped with no word through the YAML box fix: the answer came
with the text the page had sent, the page took it as its own parse and cleared the edit
still in the delay, and an edit already sent behind the reparse carried the version before
the answer, which the host dropped as stale. Now the host keeps the text the page holds by
its own last word (`pageSaid`: its last edit, its own step taken back or brought again, else
the document last posted; only a message the host took counts — one dropped as stale was
sent from a text the page leaves, and another writer's text equal to it is no echo) and
posts a document of exactly that text, with no other cause, as an `echo`. An echo changes no
text the page holds, so the versions it supersedes stay ones the page's messages may be
based on (`heldBases`, the last 32; any other document starts them anew): an edit, a
`history` press, a caret, a `mapped` answer or a quick-fix request against them is taken as
against the last posted version. What the page writes or reports against a document (`edit`,
`history`, `caret`, `mapped`, `quickFixesFor`) carries its `seq` as well (`baseSeq`,
`heldSeqs`): a document that shows the page another text without a new version — an
insertion refused with nothing written — leaves the version held, and only the `seq` tells
an edit made before it (the refused blocks still in it, written over the refusal through
4.17.0) from one made after. The page (`keepGoneOn`) takes an echo whose text is not what it
holds — typing in the delay, or an edit sent after that text — as no new document; so too an
echo of the text it holds where it sent another since (typed, sent, then deleted back to
it): the host wrote that other text over the echo's base, and taken in, the echo would leave
the file and the page apart. It keeps its document, the typing and its history, takes the
version, and asks for the parse of what it holds now (the edit in the delay asks when it
goes; with none, the last edit sent asked already, or an edit of the same text asks now).
That parse is taken in as before, once the page has not gone on past it, so a box the parse
closes (#50) and a block the parse makes another kind are settled then. No step is added to
either history: the typing went as the edits it always would. An insertion for another
extension on its way is then not taken into the page's history (`takeIntoHistory`) and its
caret not placed: its step would land above the typing done after it. Its edit and the
typing's are VS Code's to undo, in the order they came (a barrier).

Where a safe merge is impossible the page says so: typing made while an insertion the host
refused was on its way (`not-separate`, `error-state`) — the host's answer is the text
without the blocks and without the typing, and an edit sent behind the inserting one is
dropped, since the page computed it with the blocks in — is not kept, and the page shows
*Your last typing wasn't kept — a block another extension inserted was refused at the same
moment.* (refusal tone, instead of the block's refusal; the extension still hears
`not-separate`) and puts a barrier. A document of another text, or one that becomes read-only, is taken as before.

**Saving.** Ctrl+S anywhere in the page — the editor, a raw block's source textarea, the
page background — is kept from VS Code: a capture-phase listener on the page's window
stops the keydown before the bubble-phase listener there that forwards keys to the
workbench. It commits every open raw-source textarea (each registers with the page while
open, and stays open), then sends an `edit` with `save`, even when nothing changed; the
host applies the edit, or drops it as stale, and then saves the document. Letting VS Code
save directly would race the edit still on its way: the save participant can wait for
edits the host has received, not for one the page has yet to send, so the file would be
written without the last keystrokes and turn dirty again when they landed. Focus leaving
the editor for the page flushes the pending edit, as leaving the window does. In the
error state the key stays VS Code's. A save started elsewhere (menu, auto-save) still
waits on the edits already received, and only on those.

**A new document for a page that shows one** is taken in place, not by rebuilding the
`EditorState`: `webview/resync.ts` replaces only the run of top-level blocks that differs
— by type, marks, text and structure at every depth (`sharedEnds.ts`), attributes aside
except a nested leaf's (an image's address) and a source block's `src` —, gives every node
of the blocks kept around it the parse's attributes with `setNodeMarkup` (the host's `src` on
a block the page had edited; a nested paragraph's `lineWidth`, which typing in a list item or
an admonition leaves as it was), and marks the transaction `addToHistory: false` and
`PRESERVE_SOURCE_META`. Until 4.13.0 a nested node's stale attribute made its block differ,
and the run replaced reached from it to whatever else changed — past an inserted block,
whose undo it then dropped. prosemirror-history maps its steps through it, so its steps keep
naming valid positions; a whole-document replace would have deleted every position those
steps name. Which history takes the next Ctrl+Z after such a document is VS Code's to say
(*One timeline*, below). An edit still waiting in the page's 250 ms delay at that moment was
computed against the superseded text and is dropped, and the page says so (below) — except
under an echo of the page's own text, which the page does not take in (above).

**An open source box under a change from outside** (#23). A source block's box and the
properties' YAML box hold their text outside the document until they apply, and a re-sync
leaves an open box alone (`render` returns early) — so the box, applied or merely left (its
blur applies), wrote the text it opened with over whatever changed the block meanwhile:
Find/Replace in the text editor, another extension, Claude. Now a host document whose text
differs from the page's (`changesText`; the host's parse of the page's own edit — a save, a
box's reparse — is not one) is taken in with `takingHostDocument` set, and a node view whose
box stands on a block it changes (`update`: `src` other than the box's `boxSource`, which the
box's own commits move along) or removes (`destroy`) closes the box unapplied and reports it
(`sourceChangedOutside`). Once the document is shown the page puts what the box held on the
clipboard through the host (`copyText`) where it is in no document (`lostInBox`): not the
source the host last held for the block — what the box opened on, or what a host document has
left it standing on since (`hostShown`, so a save from the box counts once the host's parse of
it comes back) — and not what the block holds now. A save from the box, or a block inserted
for another extension with the box committed first, that the host dropped because the file
changed meanwhile counts as typing: it was in the page alone. The page says so at the block —
a refusal, *Not applied — the block changed outside the editor. Your text is on the
clipboard.*, or a neutral *Source closed — …* where nothing is lost — and gives a box that had
the focus back to its block, selected (the properties' box: to **Edit as source**). A change
elsewhere in the file leaves the box open, with its typing and the focus. Two re-sync
behaviours would close it there all the same, and are undone at the box (`reopenBox`), not in
`resyncTransaction`: ProseMirror may draw an untouched block anew when much around it changed
(the view is destroyed), and a source block inserted right before the box's takes the box's
node, since the re-sync matches source blocks by type alone and sets the kept node's `src` to
the new one's. The page then opens the box again as it was (text, selection, focus, the
selection on that block) on the block of the box's source between where the start and the end
of its old place map to, at the same place among the blocks of that source — only when the
document holds as many of them before and after; anything less certain closes it as a change
does. A page verb that removes the block (Delete block) is the person's own and says nothing.
A format-on-save that rewrites the block closes an open box as a change from outside would
(accepted).

### One timeline: undo across the page and other writers

Ctrl+Z in the Visual Editor does what Ctrl+Z in a text editor of the same file would do
(3A, decided 2026-12-04): it takes back the latest change to the file, whoever made it —
the page's typing, a Replace All from the search view or a text editor beside, Claude or
another extension — and the redo key (`Ctrl+Y` on Windows, `Ctrl+Shift+Z`, `Cmd+Shift+Z`)
brings it back. VS Code's undo stack of the `TextDocument` is that timeline: it holds every
edit the page sent, each one element, and every other writer's change, in order. The page
cannot run it itself — `undo` pressed in a webview never reaches VS Code's command — so it
asks the host (`history`), and the host runs `executeCommand('undo' | 'redo')` while the
panel is active (with the page focused that is the custom editor's undo, which reaches the
document; the page sees no `beforeinput` and no loop). Edit › Undo in the menu bar runs that
command directly, not through the page: VS Code's plain undo — its document comes as any
undo VS Code ran (`history`), with no hint and no caret placed, since the menu holds the
keyboard, and the page's own typing comes back one sent edit at a time (Daniel, 2026-12-06:
left so, worded so in the README and the CHANGELOG).

The page's own history (prosemirror-history) stays the better hand for the steps on top
that the page made since anything else touched the file: it groups typing as it always
has and puts the selection back. `webview/timeline.ts` keeps, for each of those steps, how
many edits it reached the host as; a step's edit never spans two steps (the pending edit is
flushed when a new history step starts while it holds a change of the page's). Ctrl+Z with
such a step on top: the page undoes it locally and posts `history` with its new `text` and
`steps`; the host runs VS Code's `undo` until the document holds that text, at most `steps`
times, and when the counts disagree writes the page's text as an edit instead (logged).
With none, the page posts `history` without text: the host runs VS Code's `undo` once and
posts the document it produced with `history { kind, outside }`. Every change the page did
not make is a **barrier**: a host document with another text than the page sent, and one
that came and went (`reportCaret`, told even when the page reported its caret meanwhile).
The host's answer to an edit whose inserted blocks (`insertBlock`) it refused is the page's
own, and none; one holding another writer's change (the edit dropped) is one. Below it the
page's steps are VS Code's, one edit at a time — as in a text editor; the page's history
keeps them, mapped, but no longer takes them.

A step is one where the history's depth changes (`startsHistoryStep`) — one more, or fewer
where prosemirror-history cuts its oldest 20 at the 121st. Each keeps the host's text before
it, and once undone the text with it: a step the page's history dropped (its block replaced
by the host's parse) is VS Code's, and its `history` carries that text as `until`, where the
host stops however many steps the page counted. A key held down, or pressed twice before
the answer arrives, sends its next press against the document the page still shows: the host
runs it if that document's only successors are answers to presses (`pressBases`), else
drops it. While VS Code's undo or redo runs for the page, a change of another reason is
another writer's: the host stops, writes nothing over it, and posts the document as it is.

Whether a step VS Code took was another writer's the host knows from the change's
fingerprint (`textPrint`: length and FNV-1a of the text before and after): the session
keeps the pairs of the page's own applied edits (`rememberOwn`, the last 200), and an undo
or redo whose before/after pair is not one of them is `outside`. A change event with no
content changes (VS Code clearing the dirty state after an undo back to the saved text) is
ignored. A read-only page (`PageLock`, #190) refuses undo and redo as before; the host
checks too.

What the page says, in the caret hint, neutral, as every disappearance does:

- *Changed outside the editor — Ctrl+Z undoes*: another writer's change arrived while the
  keyboard was in the page (`keyboardInPage`: the webview's document has the focus and an
  element of it holds it) and changed something on screen, and the
  page did not ask for it (`requested`). A change made with the keyboard elsewhere — the
  search view, a text editor beside — is told nothing when the person comes back.
- *Outside change undone — Ctrl+Y redoes* and *Outside change redone — Ctrl+Z undoes*: VS
  Code's undo or redo took another writer's step (`history.outside`). An undo of the page's
  own steps says nothing, as ever.
- *Your last typing wasn't kept — the file changed outside the editor at the same moment.*
  (refusal tone): typing still in the 250 ms delay when another writer's document arrived,
  or an edit the host dropped as stale (`editDropped`).
- *Your last typing wasn't kept — a block another extension inserted was refused at the same
  moment.* (refusal tone): typing made while an insertion the host refused was on its way
  (*Host and page*, above); it is said instead of the block's refusal.

Whatever the page draws while it takes the document in — a source box it closed (#23), a
field whose target went, an insertion it refused — takes precedence over these (`hintsDrawn`
counts what was drawn), then the lost typing. After a
document VS Code's undo or redo produced, the caret goes to the end of the changed range
nearest to where it was (`changedRanges` in `resync.ts`: per replaced block, the first and
last differing positions widened to whole words; a different block count, the whole run),
and the view scrolls only when that place is off screen. No flash (that comes with 1B).

### Where fidelity is enforced

- **`parse.ts`** — refuses a document whose blocks do not rebuild it.
- **`fidelity.ts`** — keeps the source-derived attributes true across every
  transaction, whatever produced it. It follows each top-level node through the
  transaction (by identity, else by where the mapping takes its start) and then:
  clears `src` on an editable node that is not the same object as before (so a moved
  node keeps it); clears `gap` — a fact about a node and its predecessor — on a node that
  descends from none, changed type, or no longer follows what it followed (a split, a
  deletion or a move in front of it), so a split paragraph is not written back as one;
  and strips `reqPrefix`, `anchor` and `attrsSuffix` from a heading that newly carries an
  id or anchor another heading has, and any other block's `attrsSuffix` from a top-level
  block that descends from none (a split's second half) or from a block nested in a
  changed one (only a top-level block's literal is written). `PRESERVE_SOURCE_META` (the re-sync) exempts all of
  it. Undo and redo are exempt too, because the history restores `src` and `gap` with the
  content — except that an undo changing a node's content under an unchanged `src` (one a
  re-sync set, outside the history) clears that `src`.
- **`webview/plugins.ts`** — `Enter` inside a heading with a requirement id or attribute
  suffix starts a paragraph instead of a second heading; the fidelity rule is the guard
  behind it.
- **`webview/unreadClick.ts`** — a click moves the DOM caret at once, but ProseMirror reads it
  only in a later `selectionchange`. A dispatch between the two that redraws anything, a
  decoration included, writes the old caret back and the click is lost (#236). So whatever
  the page draws unasked — from a timer, a frame, or a message of the host — calls
  `readUnreadClick` first and makes its transaction after it; so does a key. A press that comes
  with a focus into the text (from find's line, a bar's menu, a page without the focus; the focus
  in the press's task or just before it, the window coming back) is read on a timer that runs
  before ProseMirror's own 20 ms focus timer would write the old caret back (#238,
  `domSelectionFirst`); a focus by Tab, with no press, is left to ProseMirror: the DOM's caret is
  then at the text's start.
- **`webview/markSpace.ts`** — text *typed* right beside a `_x_` or `__x__` run gets a space
  (`n _x_`), where the filter's own check (`noteRefusal`) refuses the edit without one and
  lets it through with one (#226). It goes in with the
  text, in one step. So does the space of two lines *joined* there (#234): an edit that
  deletes a line's end — a textblock's, a hard break — between a run and other text
  (`joinsIn`, read off the transaction's mapping, whatever key or command made it) is let
  through where its document stands with the space, and `appendTransaction` puts it in, as a
  repair, in the same dispatch and history step (`joining`). Every other such edit — a
  letter pasted there, a space deleted — stays refused. The space is pending, in the plugin's state, while the caret is in the
  text typed beside it, or at the join: a typed space goes past it, and it goes again where that text is
  deleted or a line is broken before it. A composition is never changed while it runs: the
  space is *owed*, a place kept in the plugin's state through every transaction until it is
  in or the parser no longer needs it. The filter lets an edit through where its document
  stands with the owed spaces in (`owes`), and everything the page writes or compares has
  them (`settled`, `pageText` in `webview/main.ts`), so the file never holds the glued text.
  They go into the page right after the first moment no composition runs and the page is not
  locked (`Settling`): after `compositionend`, after the review or a read-only lock ends, and
  always before the next key that is no input method's acts, or text comes in without one
  (`type`), so typing faster than a timer finds the space in and pending — in the composition's own history step while that is
  the last change, else outside the history, so no undo takes a space alone.
- **`webview/pastedEmphasis.ts`** — HTML from outside names no delimiter: `<em>` and
  `<strong>` are read as `_` and `__`. A run of a paste or a drop the parser does not read where
  it stands is changed, the least change first (#234, Daniel's E4, E6 and E7 of 2026-12-16):
  `_`/`__` given `*`/`**`; punctuation at its edge, against a letter outside it, taken out of
  it (`__Name__:Text`); emphasis on a linked part of a word needs none, the writer puts it
  inside the link (`un[_glaub_](u)lich`, #237); else the run left without its formatting, links and code kept before
  emphasis, a highlight and a strikethrough, with a hint naming the words (`strippedNotice`).
  Each is asked of the parser (`fixesIn`: each group of touching runs as a paragraph of its own
  with the text beside it, then the fewest changes), and the filter's check must then pass for
  the whole edit (`pasteFixes`); the changes are appended as the join's space is. Only for HTML
  without this editor's own copy anywhere in it (`OWN_COPY`), only while that event is handled,
  and only what the paste put in: a delimiter of the document, of a copy or of text dragged in
  the page is somebody's and is never changed — such a paste, and a letter pasted against the
  document's own `_word_`, stay refused. A paste the filter refuses for another reason (a sidebar,
  a literal) is refused as before. A paste into a note's part never gets here: the notes'
  plugin puts its text in, unformatted and without a hint (`notePasteTransaction`).
- **`webview/resync.ts`** — takes the host's document in place, so the page's own
  history and the host's attributes both survive.
- **`serialize.ts`** — emits `src` where it is set, and a stable rule-based form for
  a changed block; wrapping follows the paragraph's own width, else
  `markdownExtended.editor.wrapColumn`. A seam a transaction made new — the follower's
  `gap` is `null`, or either side is written by rule — is read back in `serializeLayout`
  by the page's attrs engine (`seamHolds`, the engine `readUnit` reads with) on the pair it
  wrote, and holds when no top-level token's `map` crosses the follower's first line;
  where it does not, the separator is the first of one blank line, two blank lines, or —
  for a list after a list of its type — the follower with the other bullet or delimiter
  that the parser reads as two blocks. Two lists of one marker are one list at any number
  of blank lines, and two pipe tables one blank line apart are one table. Where none holds,
  the same rungs are tried with the follower outdented (`outdented`, #244): a list is written
  with narrow markers (`*   a` as `* a`), so one to three spaces before the block after it,
  which said nothing in the file, would reach the item's text. Every line loses them, else
  a list's markers alone (`  -  b` as `-    b`, its text staying in its column), else the
  first line alone, each only where the parser reads the same block from it — and of these
  the first after which indented code that follows still stands apart. Keeping the
  list's wide markers instead would change what every edited list is written as. A seam the file
  holds is never read, no attribute changes by the answer, and `positions.ts` and
  `lineAt` read the same layout. Where nothing holds — indented code, whose indentation says
  what it is, under a list, or a block that reads otherwise without its indentation — the layout
  says so (`unheld`) and the edit filter refuses the edit that makes the seam
  (`swallowedBlock`, which also reads a list and the code after it in a quote, an admonition
  or a container). The filter asks at every key, so it lays out only the run of indented blocks
  the edit touches, a list before them by its last item (`unheldSeams`). Known limit: an empty
  paragraph between the two — one emptied, or newly put there — is written as nothing, yet the
  edit is let through, since the next letter typed there parts them.
- **`host/session.ts`** — writes only the differing span, and never against a
  document the page did not see.

### The toolbar

`webview/toolbar/` is the formatting toolbar at the top of the page, its menus and
preview card, and the bubble over a text selection.

**Row, menu, card: the control is uniform, the fidelity lives where a choice is made.**
A first version drew every button as its real sample in the row. It failed as a
control: samples of wildly different sizes (a sidebar's box dwarfed the row, a table
was a speck), two wrapping rows, content that did not read as a button, rare actions as
heavy as frequent ones. So the surfaces now divide the work:

- **The row** — `Block type ▾ | i em b strong code | Formatting ▾ Annotation ▾ Insert ▾`
  (`ROW_LAYOUT`) — is one line of controls of one height; menus are a text label and a
  chevron, hairlines separate the groups, and the row never wraps and never scrolls: where
  it is too narrow, its controls move into a "…" menu in one decided order (`ROW_OVERFLOW`:
  Annotation, Formatting, Insert, then the marks from the right; Block type, the count and
  Export never move), measured by `layoutRow` with the one loop the object bars and the
  bubble share (`overflow.ts`). A lock's reason stands in the row too — beside the tools, or
  in the refused tools' place, or its short form (`lockForms`) — so the page never moves. Only the five native marks are in it, their glyph the
  real element held to the button's height and minimum width, so a stylesheet can change
  how the glyph looks but not the row's geometry. The height is the glyph's *border box*,
  and the button clips at its own edge: what a stylesheet draws around the text — a note
  reference's underline (a border), a code chip's padding and background, a key's frame —
  is drawn whole. Held by its content box, such a glyph stood taller than the button and
  was cut, and whether a 1.5px underline survived depended on the sub-pixel offset the bar
  stood at: the same bubble showed a user's note style above one line and not above the
  next (2026-09-30). The bubble carries the same five, the
  extension's five marks and the two notes (`inBubble`). A mark is named by its inline
  holder (`inlineLiterals.ts`: Italic `*`, Emphasis `_`, Bold `**`, Strong `__`, Code) — the
  name its bar, its field and "Attributes of Bold…" give it — and its key is the action's
  `key`, which `plugins.ts` binds: its tooltip, the editor's hover (`tooltip.ts`), says
  "Italic (`*`, `<i>`) — Ctrl+I", its `aria-label` "Italic, asterisk", its
  `aria-keyshortcuts` the key (wave 1 #6, 2026-10-16). No control of the row, the bubble or
  the bars carries a `title`.
- **A menu entry** reads check · glyph · word · syntax: the glyph is the element the entry
  makes (`glyph`, else `sample`), at its natural size on the document's ground, clipped to
  40×22 and never zoomed — or chrome text where the element draws nothing (`{…}`, `[ ]`), or
  nothing; the word never truncates; the syntax column (`column`, else the syntax's first
  line) is cut first. A Block type entry draws its word as the element instead
  (`drawnLabel`): "Heading 1" in h1's style, without the headings' rules; such a sample is
  scaled into the entry with `zoom`, measured when the menu opens (`fitSamples`), but no
  lower than 0.75 — beyond, it is clipped (the code block's stood at 0.42). The one Block type
  entry that is no block type, **Attributes of Paragraph…** (`block-type-attributes`), stands
  last after a divider with its `{…}` glyph: Formatting's entry again (`BLOCK_ATTRIBUTES`), its
  name, state and card from the same `block-attrs` case. Groups are divided
  (`separated`), as the workbench divides its menus; an entry has no hover — its card shows the
  construct and the refusal — and a refused one says why in its `aria-description`. The
  admonition types are a submenu of Insert: the eleven canonical types, then "More types…
  (16)", which shows the aliases in place, each naming the type it is drawn as ("Tldr as
  Summary", `alias`), and collapses when the menu closes.
- **The preview card** shows the hovered or focused entry's `preview` — a sentence or a
  two-row example — at natural size, 300 ms after the pointer or the focus rests on it,
  beside the menu, with the Markdown beneath.

Menus and the card are `position: fixed` in a layer outside the row: the row scrolls,
and a scrolling box clips whatever hangs out of it.

**The chrome is the workbench's, and every colour a workbench variable** (Daniel,
2026-09-30, from a sketch). The row used to be a floating card with greys, a radius and a
shadow of its own inside the document's margin: the vocabulary of a web widget, read as
content the page owns rather than a control the editor owns. Now each surface is drawn as
the workbench draws its counterpart, and reads its colours from the `--vscode-*` variables
every webview receives, each with a fallback after it:

- **The row** is a chrome row under the tabs: `position: fixed` at the editor's top, full
  width — the page's padding does not inset it; `.mep-editor` keeps its height and an 8px
  gap free, so a document that begins with a table does not sit against its edge —
  26px and a 1px edge, `editorGroupHeader-tabsBackground` with the tabs' border
  (`editorGroupHeader-tabsBorder`, else `-border`, else `widget-border`), no radius, no
  shadow; the workbench font at its size less one; 22px controls with
  `toolbar-hoverBackground` (and `toolbar-hoverOutline`, High Contrast's) on hover,
  `toolbar-activeBackground` on a face whose menu is open (High Contrast: a solid
  `inputOption-activeBorder`), a toggle that is on in `inputOption-activeBackground` and
  `-activeBorder` (`contrastActiveBorder` only as the border's fallback), kept under the
  pointer, `focusBorder` for the keyboard's focus as a ring *outside* the control — in Light
  Modern the on border and the focus ring are one colour, and drawn in one place they were
  one picture — and a disabled control dimmed whole (wave 1 #11); separators in `menu-separatorBackground`, because the tabs' border is the tabs'
  own colour in both Modern themes and a separator in it would not be seen. A dropdown's
  affordance is the codicon `chevron-down` (`chevronNode` in `lenses.ts`, the one element
  for the row's faces, a submenu's `chevron-right` and an object bar's set-verbs), dim in
  `descriptionForeground`, right after the label (the block-type face keeps the longest
  type's width after it, so nothing after it moves). A narrow row neither wraps nor scrolls:
  what does not fit leaves it for a "…" menu in `ROW_OVERFLOW`'s order — Annotation,
  Formatting, Insert, then the marks from the right — and where even that is too wide Export
  shows its icon alone and Block type cuts its label (`layoutRow`, with `fitWithMore` of
  `overflow.ts`, the one loop the bars' and the bubble's "…" share).
- **A menu** — the row's four, a submenu, the table bar's Row, Column and Align — is the
  context menu: `menu-background`, `-foreground`, `-border`, the entry under the pointer or
  the focus in `menu-selectionBackground` / `-Foreground` (outlined in
  `menu-selectionBorder` in High Contrast, which sets no selection background), 5px
  corners and `widget-shadow`. The sample column and the syntax column stay. In a menu
  that holds the focus (opened from the keyboard, or a set-verb's), the entry under the
  pointer takes it (`followPointer`), as in the workbench's menus: the two were drawn
  alike, and `Enter` ran the entry the reader was not looking at. Only a pointer that
  moves there does (`onPointerArrival`, Daniel, 2026-11-06): a menu or a submenu the keys
  open under a pointer at rest is hovered by the browser all the same, at the pointer's
  last place, and that entry would take the focus from the keys and close their submenu.
- **An object bar and the bubble** are editor widgets: `editorWidget-background`,
  `-foreground`, `-border`, `widget-shadow`, the row's 22px controls — a verb is a toolbar
  control, no surface at rest — and the inline field in `input-*`. A bar's title is a label,
  not a control: 11px in `descriptionForeground`, a divider after it, never focused; a
  field's title is never cut. The bubble's `{…}` is no toggle and is never drawn on: its name
  says what it targets ("Attributes of Bold…"). The preview card keeps
  the document's ground inside an editor widget's frame, since what it shows is the
  document's rendering.

So a light, dark or High Contrast theme needs no rule of its own — provided a variable some
theme leaves unset falls back to no colour: High Contrast has no `toolbar-hoverBackground`,
`toolbar-activeBackground`, `inputOption-activeBackground` or `menu-selectionBackground`, and
a grey fallback there painted a surface where VS Code draws only the outline
(`toolbar-hoverOutline`, `inputOption-activeBorder`, `menu-selectionBorder`), so their
fallback is `transparent`. `editorCss.test.ts` holds `editor.css` to it: in a colour
declaration, no colour and no word but `transparent`, `currentColor`, `inherit` and the
shorthands' keywords outside a `var()`; a fallback is a colour; the unset ones fall back to
`transparent` (a mask's alpha gradient aside) — the samples are not styled there at all. The page tests apply the
variables VS Code supplies for Light Modern, Dark Modern and Dark High Contrast
(`test/unit/editor/themes.ts`, taken from the theme files and the colour registry's
defaults), and `chrome.e2e.test.ts` checks the row, a menu, the bars and the bubble in them.

**Why a card needs the notes stylesheet's help.** The notes' margin layout in
`styles/markdown-extended.css` is gated by `@media screen and (min-width: 960px)` (one side)
and `(min-width: 1200px)` (both), and a media query reads the window, not the card: in a
wide webview a 360px card's note would float out by its full offset, and the card's
clipping would make it vanish. Restating the inline rendering in `editor.css` would state
that form twice. Instead the margin layout excludes descendants of the card and of the
menus' samples and of a hover card's section
(`:where(:not(:is(.mep-preview-card, .mep-sample, .mep-card-hover) *))`: `:where` keeps a
bare class's specificity, so a reader's later `.sidenote` rule still wins), and the card
keeps the base rendering — the one statement of the inline form. The same guard stands
inside every `:has()` that reserves the lane, so neither the card's sample note, a
sidebar's glyph in the Annotation menu nor a provider's hover HTML opens a lane on the
page; a source block's or an injected block's rendering is the document's and is not
guarded. The classes occur only in the editor's page, so the preview and exports are
unaffected; `PREVIEW_CARD_CLASS`, `SAMPLE_CLASS` and `HOVER_SECTION_CLASS` name them once,
and a test holds the stylesheet's every margin rule to them. `display: flow-root; contain: layout
paint; overflow: hidden` on the card is the second line of defence. The page test runs at
1400px and requires every element of each Annotation preview to lie inside the card and
to be visibly in it; with the guard removed the sidenote floats out.

The layers:

- **`actions.ts`** — one table, pure data, no DOM. Each action has an id, a `place` (the
  row, or a menu and submenu), a label, the **syntax** its tooltip and entry name, a
  **sample** (tag, classes, attributes, content: the element the parser makes from that
  syntax), an `apply` kind, an **example** in which the construct renders as its sample,
  and a **preview** (Markdown and the elements it renders as) for the card. Row button,
  menu entry and card are built from the same entry; so is the tooltip (`tipOf`, parts, not a
  string) and the accessible name (`ariaLabelOf`).
- **`src/editor/tips.ts`** — a tooltip as data: words, a part in the code font, a key chord,
  and a note on a second line; `tipText` is the same tip as one string, the control's
  `aria-description`. No DOM, so `actions.ts` and the tests read it.
- **`webview/tooltip.ts`** — the one hover the row, the bubble and the bars show (one per
  mount, `Tooltips.for`): the editor hover's colours, after `HOVER_DELAY_MS` of rest and at
  once on keyboard focus, gone on a press, a key, the pointer or the focus leaving;
  `pointer-events: none`. `attach` writes the `aria-description` in the same call, so what
  is seen and what is heard are one tip.
- **`commands.ts`** — what each `apply` kind does to an `EditorState`, testable without
  a page. A `mark` button toggles a native mark *with its delimiter*
  (`toggleMarkup`): the mark type excludes itself, so `_` on `*` text replaces the `*`,
  and only the button of the delimiter the text has removes it. `Mod-i`/`Mod-b` toggle by
  mark *type* (`toggleMarkType`, sharing the one helper): any delimiter is removed in one
  press, and plain text gets `*`/`**`. The extension's marks toggle the same way, with
  their one delimiter. `wrap-node` makes a note or sidebar of the selection in place
  (`wrapInNote` in `notes.ts`: the selection is the reference, the body a selected
  placeholder). `block` sets the textblock type, or wraps, lifts or converts a list or
  quote. `insert-wrapper` inserts a container or an admonition, `attr-span` makes an
  attribute span (both above, "Attributes, containers and admonitions"), `insert-table` a
  pipe table (above, "Tables"), `footnote` a reference and its entry in place
  (`insertFootnoteTransaction`). `insert-source` is for what the core does not edit —
  the other block constructs (below).
- **`toolbar.ts`** — the DOM, as a ProseMirror plugin view, so it follows every state:
  active and disabled states per action — every one refused while a node view's control
  has the focus (`focusPlace.ts`), the reason (`controlLock`, by the control's `role`: a
  source box's *Editing source · Ctrl+Enter apply · Esc cancel*, a property's field's
  *Editing a property · Enter apply · Esc cancel*, a button's *Focus is outside the text ·
  Esc or click into the text*) shown in the row, never under it and never moving the page —
  measured by `layoutRow` (not a breakpoint), again only when what it measured changed
  (`rowLayoutKey`), in one of the two forms `lockForms` gives: beside the tools where it fits
  whole; else, for a source box or a property's field, in the refused tools' place
  (`mep-row-lock-inrow`: they give way, nothing moves into "…"), whole or — cut even there —
  in its short form, which keeps its keys (*Source · Ctrl+Enter · Esc*); for a button, its
  short form (*Outside the text*) beside the tools where that fits, else the refused tools
  give way into the (disabled) "…" until it does, else no note: the tools only dim. The whole reason is the row's `aria-description`, the short form's hover and each
  tool's tooltip, and it is pointed at in the refusal's
  amber when a refused tool is pressed; read again once per focus move, since a
  box taking the focus changes no state — the block-type face (the
  current type's name, locked with the reason), the menus and their keyboard (arrows, `→` into the submenu,
  `Enter`, `Esc`), the card, the bubble (placed from `coordsAtPos` inside `.mep-editor`,
  above the selection where that covers no content and is clear of the fixed row, else
  beside the block — just right of its box, on the selection's line, where the block is
  narrower than the column (a table): close to what it acts on, since the mapping between a
  control and its object weakens with distance — else below it where that is free, else at the
  column's right edge on its line, else below — never over the row above, which is read
  while choosing; "covers content" is `firstFree` in `webview/clearance.ts`, the one answer
  the object toolbar asks too).

**The syntax is read from where it is true.** `src/syntax/markers.ts` states the
inline markers, the note and sidebar markers with their classes, the admonition
types — by family, each canonical type with the aliases that share its look
(`ADMONITION_FAMILIES`; `admonitionFamilies.test.ts` holds them to the selector lists of
`styles/markdown-it-admonition.css`) — and how each delimiter is spoken (`MARKER_NAMES`). It imports nothing, so the page can load it, and `toggleFormats.ts` (through
`commands/inlineToggleArgs.ts`), `markdownItSidenote.ts`, `markdownItAdmonition.ts`
and the action table all import it: the text editor's toggles, the parser and the
toolbar cannot write one construct two ways. The block markers are the serializer's.
`toolbarActions.test.ts` renders every action's example and every preview through the
real engine and requires the drawn elements and classes in the HTML; for every mark action
the schema's element equals the engine's, and for every note action the node's element
and class are the sample's and the example parses into that node — "this button makes
this element" is checked against the parser, not assumed.

**The look is read from the cascade.** A mark glyph, a menu entry and the card contain
their sample elements inside `body.markdown-body`, so the page's stylesheets — the
preview's, every extension's, the user's — style them exactly as they style the construct
in the document, and any change to them reaches the toolbar. Reading a colour out of a
stylesheet's text would be a second answer to "what does a sidenote look like", and wrong
the moment another rule in the cascade won. Tools are `role="button"` elements, not
`<button>`s, whose user-agent font would stand between the cascade and the sample;
`editor.css` styles only their frame, and a sample's box (the height it must fit, its
margins), never its look.

**Source for what the core cannot edit.** (The footnote's `wrap-source` went in wave 4
#5b: footnotes are edited in place.) A note's **Edit source** (`inlineSourceTransaction`)
replaces the top-level block by a `raw_block` whose `src` is the block serialized by rule
with the literal in place, held by a private-use stand-in (U+E002, not U+E000/U+E001,
the wrapper's hold markers) that is replaced afterwards, so it is not escaped; the block
keeps its `gap`, the transaction carries `PRESERVE_SOURCE_META`, and the page sends
`edit` with `reparse`. `insert-source` inserts a `raw_block` with a
template at `insertionPoint`, asks the host to render it and opens its **Edit
source** box (`editRawSourceAt` in `nodeViews.ts`).

**Where a block is inserted** (`insertionPoint`, for the rule and every template): after
the top-level block the selection's `$to` is in, or at the top-level boundary it stands
on — after a selected atom, after the last block for Ctrl+A (`AllSelection`), where a gap
cursor is. Never before the first block: a `---` written as the file's first line opens
front matter, and with another `---` lower down the next parse folds everything between
into YAML. Only an empty document takes a block at position 0.

**When the block type is locked** (`blockLockReason`), decided per kind of selection so
the tooltip says what is the matter: text in a heading with `reqPrefix` or
`attrsSuffix` — `setBlockType` rebuilds a node's attributes, and one click would drop
the id and the anchor, the same fact `splitRequirementHeading` and the fidelity plugin
guard for Enter and for any transaction; a selected atom (source block, injected
content, front matter, badge); any other selected node (a rule, an image); a gap cursor,
which is between blocks; Ctrl+A, which selects the document rather than a block.

### The object toolbar

Every object carries its verbs visibly, and every object does it the same way (Daniel,
2026-09-25). Before, a source block showed a hover toolbar with its verbs, an expansion an
**Open snippet** button, and a note or a link nothing: removing a note was knowledge in the
head — two `Backspace`s at one spot. Now one component, `webview/objectToolbar.ts`, draws
one bar for every object, and the source block's hover toolbar and the snippet button are
migrated into it rather than kept beside it; `editor.css` has one `.mep-object-toolbar`
family.

**The object model** (`webview/objects.ts`, no DOM). An object is a range of the document
that has verbs of its own — removed, converted, opened or edited as source as a whole —
as opposed to text, which is typed:

| Object | Counts as one | Its range |
| --- | --- | --- |
| `note` | a `sidenote`, `marginal_note`, `left_sidebar` or `right_sidebar` node | the node |
| `link` | a run of text under one `link` mark (equal attributes) | the run in its textblock, found from the caret by `markRunAt` |
| `span` | a run of text under one `attr_span` mark (equal literal) | the run, as for a link |
| `image` | an `image` node | the node |
| `badge` | an `inline_atom` | the node |
| `container`, `admonition` | the node | the node |
| `table` | a pipe table the caret is in, or whose cells are selected across | the node |
| `code_block` | a fenced or indented code block the caret is in, at any depth — with a literal too | the node |
| `block_attrs` | a block carrying `attrsSuffix` — not a requirement heading, whose anchor is Req Explorer's | the node |
| `heading` | a top-level heading that is no `block_attrs` (a requirement heading is one) | the node |
| `raw_block`, `injected_block`, `front_matter` | the node | the node |

`objectAtSelection` finds the selection's object: a node selected as a whole, else,
innermost first, the link the selection is in (a caret inside its text or at either end),
the attribute span, the note both ends of the selection are in, the code block both ends
are in (at any depth: in a list, a quote or a container it is still the object), the
innermost container or admonition holding both ends, the top-level block with an attribute
literal, and last the top-level heading. A link
in a note's body is the link; text beside a span in an admonition is the admonition. A verb never acts on the object it was drawn for: it looks it
up again (`currentObject` — the same kind at the same position, still there), so an edit
arriving from the host between drawing and clicking cannot make a verb act on something
else.

**A code block's opening line** (`fences.ts`, pure). The fence, the info string and the
`{…}` after them are composed, read back and refused in one module: the serializer writes
the line through `openingLineOf` and `minimumFence`, the bar's Edit source shows it and
commits it through `parseOpeningLine` (no fence, a fence shorter than a run inside, a
backtick after backticks are refused; the literal then meets `literalRefusal`), and
Language… changes only the info string's first word (`withLanguage`). One rule, two
behaviours: a typed fence too short for the content is refused, while a block whose
content grew a run after its fence was set is still written with a longer fence, silently.
An indented block has no opening line; Language…, Attributes… and Edit source fence it on
apply (`DEFAULT_FENCE`, lengthened as needed), and the hint says "Code block fenced". The
completions come from `languages.ts`, generated from the installed highlight.js by
`npm run languages` and pinned by `languages.test.ts`. The language shows at rest as a
corner tag, `pre[data-lang]::before` — a pseudo-element, so no node, no layer, inert; its
`data-lang` is set in the schema's `toDOM` — O(1) per node, no decoration set to keep — and
the clipboard's serializer (`clipboardNodes`) strips it, so no copy carries it. A first word that opens with a brace is no language (`languageOf`).

**The triggers.** The last three objects are *block* objects and show their bar while the
pointer is on them or they are selected, at once — as the source block's toolbar did. The
others are *caret* objects and show it once the caret or the selection has rested in
them for `INLINE_DELAY_MS` (400 ms), hiding it the moment the caret leaves — a container,
an admonition, a table, a block with attributes and a heading too, which hold the text being typed and whose bar
would otherwise flash on every click into them; their bar is placed like a block's
(`isBlockPlaced`); the pointer does
not show them, because an inline bar that followed the pointer across a paragraph would
jump from word to word. There are two bar instances, one following the selection and one
the pointer, so the two triggers never fight over one element: typing in a note with the
pointer resting on a table shows both, and the pointer's bar hides while it would show
what the selection's already shows. The selection's bar shows only while the focus is in
the editor or in its chrome — the formatting row, the bubble, a menu, a bar. *Where the
focus is* has one answer, `webview/focusPlace.ts`, which every bar reads and nothing
writes: `text` (the editable root); `chrome` (inside the editor's mount, outside the text's
element — `field` when it is an inline field: the row's own **Insert → Link…** field is
then the one bar, and the selection's is not shown beside it); `control`, only what a node
view *declares* its control — a raw block's open source box (`rawBlockControl`), anything
in the properties panel (`panelControl`), each found from the focused element through the
view's own `WeakMap` with the block's `getPos`, each with its `role` — a source box, a
property's field (the native date input included), or a button (`panelRole`); `content`
(anything else in the text's element that takes the focus — another extension's lens, a
status badge, a summary table's cell, a link or `<summary>` in a rendering: the bars read
the selection as for the text, the row stays offered, but there is no bubble); `away`.
While a `control` has the focus the selection is still there, hidden behind it, so no bar
may act on it: the selection's bar is the owning block's own verbs only (a source block's
without **Edit source**, its box being the edit, and without other extensions' lenses and
code actions; the front matter's, barless), the pointer's bar is hidden, and the
formatting row refuses everything that acts on the selection, saying why at its end
(`controlLock`, read through `rowLock` with the control's `RowScope`). **Export**, whose
scope is the document, is not refused (`RowLock.refusal`); its tooltip carries the lock model's `note` instead — the open box applied first, as a save does. It is the focus,
not an open box: after `Esc` out of the YAML box the focus is on the header's **Edit as
source**, and the bars wait for the next `Esc` or a click into the text (Daniel,
2026-10-12); a raw block's box, closing, leaves the focus nowhere (`away`). A verb run from
the owner's bar reads its object before the focus leaves the box, and follows it through
the box's commit (`act`): an emptied box removes its block, and the next block would
otherwise stand at its position and be the one deleted. Four surfaces used to answer the
question with four predicates, and the row's Bold applied to the hidden selection behind
an open box.
`Alt+Enter` (a `handleKeyDown` prop, which no other keymap
binds) skips the delay and focuses the first verb that opens something in place — a field, a
choice, a menu, a source box — and is not refused: never *Open*, never a verb that acts at
once, never another extension's, never Remove or Delete (`firstFocus`, `verbs.ts`; Daniel,
2026-10-16). A bar with no such verb — an emoji, a wiki embed, a badge, a requirement heading,
a note whose *Edit source* is refused — takes the focus itself: it is a `role="toolbar"`
whose `aria-label` names the object, how many of its verbs can be chosen and the keys (*Emoji
:rocket:, 2 actions, arrow keys to choose*; *…, no actions available*), and `Enter` or `↓` moves into its first verb; running one is
a second `Enter`. The arrow keys move between verbs (wrapping), `Enter` chooses, `Esc`
returns the focus to the text.

**Where it sits** (`place`). *A block's bar covers no text where it can help it, and never moves
layout* (Daniel, 2026-09-29, after the table screenshots showed a bar over the paragraph above its
table; 2026-09-30, after a full-width table's bar made the layout jump). For every block-placed
object — a table, a container, an admonition, a heading, a block with attributes, a source
block, injected content, the front matter — `placeBlock` takes the first of these places that
holds no text: beside the block's first line, outside it, top-aligned with it, where the block
ends short of the column's right edge (a table, a short heading; a heading or a block with
attributes is measured by its text, whose lines in the bar's band must all end before it, a
block that draws a box by its box); above the block, right-aligned to the column; inside the
block's own box at its top right (a source block, a container, an admonition whose first line
is short); below it, right-aligned. Where none is free, the bar goes above the block,
right-aligned to the column, regardless — over whatever stands there, usually the empty tail of
the line above, as a heading's bar always stood. It is never given room in the document: an
earlier version made a widget of the bar's height before the block and scrolled to compensate,
and the block jumped down under the reader every time its bar appeared — the layout moving is
worse than a bar over the end of a line, which the bar leaves again with the caret. A bar is
floating chrome and nothing else; the page test holds the block's top, the caret's line and the
scroll to where they were before the bar showed. The last resort must also be seen: where
above the block is under the formatting row (the block's top scrolled up to it), it could be
neither seen nor clicked, so the bar goes below the block, and where that is past the window's
bottom too, at the row's edge (`lastResortY`) — a position, never a layout change. **One ladder, one notion of free**
(`firstFree` in `webview/clearance.ts`): every bar — an object's, a block's, the selection
bubble, the toolbar's field bar — gives only its candidate places in order, and `firstFree`
refuses, the same way for all, a place under the formatting row (`rowCeiling`) or past the window's bottom, over
the selection bubble (for any bar but the bubble) or an open language card (a hover, a
diagnostic, the completion list — read, not a bar), and over content: the page's text probed
with `posAtCoords` at points across the band — a floated note body is no part of its line —
and, wherever the probe lands, a cell of an editable table (an empty one too — the cell is the
table's content, drawn to be seen), an image, an atom, or another extension's lens row
(`OCCUPIED`); a place inside a rendered block probes that block's own text, images and cells.
The floating chrome is looked through while probing, by one class on the mount around the
whole search; bars are placed again on scroll and resize once per animation frame, and on a
font or an image of the document loading (`load` heard on its way down to the image: no
transaction tells of it). The slot keeps what it placed a layer from (`Placed`) and does nothing
where nothing of it changed — the anchor, the layer's size, the frame, the other layers, and what
stands around it: the document and how far its content reaches (`contentExtent`, the bottom of
its last block drawn as a box — one hidden, or the gap cursor, passed over — from the mount's top). A lens row drawn under a block, an image grown under a
link, moves no anchor; it moves the content's end, and the layer is measured again — off the row
where the other side is free. A scroll moves the content and the mount alike and leaves the
extent as it was: the left margin's scroll still probes nothing. Three
ladders with three notions of free had drifted apart (a bar pinned over its block under the
row, a place blind to images, a bubble over a lens row), which is why it is one now.
**An inline object's bar follows the same rule with the
same helper**: above the object's first line at its start where that holds no content, else
beside that line — just right of its textblock's text on it — else below its last line; the
start is found from its element's own line boxes (`getClientRects` of the note's
`span.sn-ref` — a body floated into the margin is no line box of the reference, so the bar keeps
to the reference) or, for a link, from `coordsAtPos` of its range. Above and below are never
the caret's line, and an inline bar keeps out of the selection bubble as out of text. **No
block's bar shows while the bubble does** (`selectionBubbleShown` from `toolbar.ts`): one thing
at a time. The bar is `position: absolute` inside `.mep-editor`, as the bubble is, so it
scrolls with the text; it is placed again on scroll and resize.

*Left for later:* a native table's bar shows for the caret and sits beside the table, a raw
(multimd) table's shows for the pointer and sits at the column's right edge above it — one kind
of thing, two triggers and two places.

**One model for every bar** (`src/editor/verbs.ts`, no DOM, no ProseMirror — the host's
schema and the objects' refusals quote its verb names). Each verb has a *slot*, and the slots
stand in one order: Open (*Show in text editor* fills it too) · Edit… · the object's type verbs
(Row/Column/Align, Convert…, Type) · Attributes… · Edit source · other extensions' actions
(lenses, code actions) · divider · Remove/Delete. `arrange` sorts every bar's verbs by it,
stable within a slot, and draws the dividers the rule gives — before the first other
extension's verb when one of the object's own precedes it, before the verb that destroys —
keeping only a divider a presentation sets for a group of its own (a table's, before
*Attributes…*). **Remove keeps, Delete destroys** (VS Code's convention, Daniel 2026-10-15):
a Remove says what stays (*Remove link, keep text*), a Delete is where the content goes
(*Delete image*, *Delete note* — a note's own text goes with it). `wording` builds a verb's
label, its short form and its hint from a verb word and a noun, so the three cannot drift.
In a narrow editor a verb drops the noun its bar's title already names (*Delete*, *Edit…*,
*Remove, keep content*) before the title truncates; then the title truncates, down to hidden
if the verbs need it (narrower than a 42 px stub it says nothing; the bar's `aria-label` still
names the object); verbs never truncate (`ObjectBar.fit`, run as the bar is placed and only
when the room or what the bar shows changed; where the title does not name the noun — a
span's *Remove attributes, keep text* — there is no short form). The bar is a floating
layer: its room runs from the text column's left edge to the editor's right edge less a
16 px gutter (`layerRight`), so a bar wider than the column stands past it rather than
cutting a verb (Daniel, 2026-10-16); a block bar's candidate places are pushed back into that
room before `firstFree` checks them, so the band checked is the band it stands in. A font
loaded late (`document.fonts` `loadingdone`) makes the bars fit again. Within the actions slot the lenses come first, then the
code actions, then the **Actions** choice holding the lenses that did not fit. A *Delete* whose file stays (an image, a wiki embed, a snippet's directive)
says so in its tooltip (`FILE_STAYS`).

**The verbs** say what remains or what goes, and are each one transaction in
`objects.ts` (or `notes.ts`), one history event:

- note — *Delete note* (a sidebar: *Remove sidebar, keep text*; `unwrapNote`); *Convert to marginal note* / *Convert to
  sidenote*, *Move to right* / *Move to left* (`convertNoteTransaction`: the counterpart
  node built from the same reference, body content and marks; the two have the same
  structure, so the selection is put back at the same positions); *Edit source*. A
  conversion whose result the serializer could not write back (`noteRefusal` — code in a
  left sidebar holding `@`, moved right) is disabled with the reason, as the notes
  plugin's filter would refuse it anyway;
- link — *Open* (`openLink`, the Ctrl+click path), *Edit link…* (the address in the field,
  prefilled, completing as `Ctrl+K`'s does — below, *Links and images*; the mark replaced
  over its run with the new `href`, the title kept, `markup` cleared: a bare URL's text is
  the old address, which the bare form would write as the link), *Remove link, keep text*
  (the mark removed, the text kept);
- image — *Open file* (`openLink` with the `src`, resolved on the host as a followed link
  is), *Edit image…* (two fields in turn, the alt text and then the path, which completes
  with image files; `setNodeMarkup`, the title and the literal kept), *Attributes…* (the
  node's `literal`, `setNodeMarkup`, still selected), *Delete image*; its label carries the
  literal (`Presentation.code`);
- span — *Attributes…* (the mark replaced over its run with the new literal),
  *Remove attributes, keep text*;
- styled run (emphasis, code, a key … with a literal) — *Attributes…*, *Remove attributes,
  keep formatting*; a bare holder (only from `Alt+Enter`) — *Attributes…*;
- any object holding the element the caret is in — beside its own *Attributes…*,
  *Attributes of Bold…* (`holderInside`);
- container — *Edit classes…* (the whole `:::` line: first word the name, the rest the info, verbatim; a
  trailing `{…}` refused, since markdown-it-attrs would take it off the info),
  *Attributes…* (refused, with the reason: the container's renderer drops a literal),
  *Remove container, keep content* (`unwrapTransaction`: the blocks lifted, the caret kept);
- admonition — *Edit title…* (empty: no title bar), *Type* (the inline choice, a `<select>`
  of `ADMONITION_TYPES`, with the dropdown chevron), *Attributes…* (refused: the plugin gives a literal on
  the `!!!` line to the title bar), *Remove admonition, keep content*; both changes clear
  `header`;
- block with attributes — *Attributes…* (the literal replaced in place, its placement
  kept; `{}` or empty removes it; a heading's anchor follows the literal's id), the field
  the Formatting menu's entry opens (above, *Attributes…*);
- heading that is no requirement heading — *Attributes…*, then other extensions' lenses and
  actions, the bar shown only when there are some or the heading has a literal; a
  requirement heading has no verb of its own, only theirs;
- table — `Row`, `Column`, `Align`, *Attributes…*, *Edit source*, *Delete table* (above, "Tables"): a
  verb may be a **set-verb**, a menu of related actions that opens under it (`Verb.menu`),
  in the formatting toolbar's menu chrome, keyboard-navigable, the current value of a
  choice marked;
- source block — *Show in text editor*, *Edit source* (`editRawSourceAt`), *Delete block*;
  labelled *Source · multimd table* or *Source · table* when it is a table the editor
  leaves as source;
- expansion — *Open snippet* (only with `mark.path`), *Show in text editor*, *Change
  snippet…*, *Delete directive* (the node deleted, and with it the one line it writes);
- emoji, wiki embed — *Convert to text* (its tooltip names the text it becomes:
  *Convert to text (`:rocket:`)*), *Delete emoji* / *Delete embed*;
- badge, other injected content — the label alone; the front matter no bar of its own (its verbs are the
  properties panel's header), only other extensions' actions when there are some;
- heading — the label alone (*Requirement FRS-…* for a requirement heading), and so no bar
  at all unless another extension offers code actions for it (below).

Every object that is a whole top-level block (`isTopLevelBlock`) carries, after its own
verbs and a divider, before the one that destroys, the code actions other extensions offer
for its lines — see the next section.

A verb whose result is a disappearance — a removal, a deletion, a conversion to text —
announces it in the caret hint, in one pattern, *<Object> <past participle> — <undo key>*
(`undoHint` in `webview/hint.ts`: *Note deleted — Ctrl+Z*, *Emoji converted to text —
Ctrl+Z*), in a neutral tone, for 3 s. The key is the page keymap's own undo binding
(`UNDO_BINDING` in `src/editor/keys.ts`, bound in `plugins.ts`), named as the platform names
it (`Cmd+Z` on macOS): the key a hint names is the key that undoes, by construction. The host
cannot supply another — VS Code's `undo` does not reach the page, and no extension API reads a
command's keybinding. The hint is the one the notes plugin shows a refusal in; one element, two tones
(`data-tone`), so the page has one place beside the caret where it speaks.

The deleting keys are named the same way: `deleteKeyName` (`keys.ts`; `deleteKey` in
`hint.ts` for the page) says *Backspace* / *Delete* off a Mac and, as the keyboard prints
them, *Delete* (the key above Return) / *Fn+Delete* (forward) on one. Modifiers are spelled as
words on every surface (*Cmd+Z*, not ⌘Z), so the key caps are words too, not ⌫ / ⌦ — a glyph
would be the only one on the page. Every string that names a deleting key goes through it (the
footnote reference's first-press hint, the wiki embed's tooltip); `isMacPlatform` (`keys.ts`)
is the one platform test, false in the host, which has no `navigator`.

**A layer at an anchor left of the column** (a left sidebar floated into the left margin;
`placeAtLeftMargin` in `webview/placement.ts`) mirrors the right margin's rule (#15): it
stands at its anchor, never left of the window's edge + 16 px (`Frame.windowLeft`), and reaches
into the column only where the column has no text at its height (`contentLeft` in
`clearance.ts`, probed across the whole room, so the width does not decide it); where it has,
the layer is fitted to the margin and its verbs drop their nouns first (`ObjectBar.fit`).
Floated content in the margin (any float, probed: `marginItemRects`) is kept off like any layer. Fitted and placed up to three times: the side
decides whether text is at its height, the text decides the width. A bar stands directly under the subject's own box (`LayerClaim.box`, `floatedBox`), at the window's edge + 16 px whatever x the subject has (a list item's sidebar starts a rem further in). Where even its narrowest form (`scrollWidth`) does not fit before the column's text, a height within one line's height of the subject's box, with no text, marker or other note between the two and none across that width, is looked for; none: the column, under the block, as before — placed as any bar there (`placeWide`: out to the edge, kept short of a note or sidebar in the right margin beside it, `marginLimit`). A scroll — the page moved as far as the subject did (`Placed.mountTop`), the content under it unchanged (`sameContent`); content grown above the subject with no scroll, a host's lens rows or a late image, is no scroll and is measured again, and so is content come under the subject's block with the subject unmoved (a lens row under it) — moves the layer with the text without probing, where it stood in the window before the scroll and after it; one placed out of sight was probed where nothing answers (`elementFromPoint` is null outside the window), so it is measured again when it comes back. Bar, bubble and field alike.

**The inline field** (`webview/inlineField.ts`) is one reusable component for every place a
value is asked for where it is used — the verbs' fields, and the toolbar's **Span with
class**, which opens the attributes field (empty between its fixed braces, `adorn`) in a
bar of the same kind under the selection. A field bar's row — heading, field, keys line, a
refusal's reason — is drawn by one `FieldRow` for both bars; it wraps rather than clipping,
and where the bar's room is too narrow for the keys line beside the field (`FieldRow.fit`,
before the slot places it) the keys line goes under it (`mep-narrow`). `InlineChoice` is its counterpart for a value out of a
list (an admonition's type): a `<select>` with the same contract, picking a value commits
it. The field is a one-line `<input>` opened prefilled with the value selected; `Enter` commits, `Esc`
cancels, the focus moving elsewhere in the page cancels — a click elsewhere never applies a
half-typed value — and exactly one of `onCommit` and `onCancel` is called, once. A blur
while `document.hasFocus()` is false is the window going away (Alt+Tab to copy a URL), not
a move in the page: the field stays, and takes the focus back on the window's `focus`.
A verb's commit puts the focus back in the text *before* it dispatches: the input is
already gone, and a refresh seeing the focus on the body would hide the bar and restart the
inline delay. The bar redraws whenever anything it shows or would prefill changed — an
image's `src` is in no label, and after an undo a stale bar would offer the undone value. Its keys are its own (`Ctrl+Z`
undoes the typing, not the document); `Ctrl+S` stays the page's save, which saves the
document without the field's value. The bar shows it in place of its verbs, beside the
label, which then names the value too (*Link · Address*, *Image · Alt text* —
`fieldHeading`): a prefilled field shows no placeholder. *Edit link…* and *Edit image…* set
the mark's or the node's attributes: nothing needs parsing.

**Steps and completion.** A field's commit may name a next step (`FieldStep`): the bar shows
that field in the same place, and redraws only once the last one is in — *Edit image…* asks
for the alt text, then the path; a new link at a caret for its text, then its address. A field
given a `complete` function (`Completer`) is a combobox: it asks as it opens and 80 ms after
each change, and shows the answer to its latest question only, in a list under it
(`.mep-completions`, the suggest widget's colours). `↓`/`↑` choose, `Tab` or a click takes the
choice into the field and asks again (a file, then its headings once `#` follows), `Enter` on
a chosen entry takes it and commits, `Enter` with none chosen commits what is typed — and
typing clears the choice at once, so an `Enter` before the next answer commits the typed text,
not a choice made for the text before — `Esc` closes the list before it cancels the field. The
list ends in one dim line of its keys (`COMPLETION_KEYS`: *↹ complete · ↵ set · Esc close*),
since nothing else says that `Tab` goes on and `Enter` sets. A press on an entry is prevented,
so the field keeps the focus.

**What a field acts on stays drawn** (`webview/pendingRange.ts`, Daniel, 2026-09-29, from the
screenshots). While a field has the focus the text does not, and the browser draws no
selection there: the words a link was about to be made of vanished exactly while the person
decided what to type. So from the moment a field opens until it closes, its range is a
`Decoration.inline` with the class `mep-pending-range`, in `--vscode-editor-selectionBackground`
(an image an outline), mapped through every transaction meanwhile — the host's re-sync
included. The toolbar's fields draw the selection they were opened on (**Span with class**,
**Link…**, `Ctrl+K`, an inserted image's alt text) or the link `Ctrl+K` edits; the object
toolbar's draw their object when it is inline (`PENDING_OBJECTS`: a link, a span, a note, an
image) — a block's field is beside its block. A bar hidden with its field open clears the
drawing after the update that hid it. A selected image carries a 2px outline in the focus
colour, which takes no room, so two images side by side say which one a bar is about.

**A note's source goes through the host.** A note's *Edit source* field holds the note as
the serializer writes it for that node alone (`serializeInline`, the note's own marks left
out: they stay on the text around it). On commit the note node is replaced by the literal
text — the top-level block becomes a source block whose text is the block serialized with
a stand-in run where the note was, then the run replaced by the typed text, unescaped
(`inlineSourceTransaction`, the stand-in technique of `wrap-source`) — and the edit is
posted with `reparse`. The host's parser, the preview's engine, decides what the text is:
a note again, of whichever kind the markers now say, or literal text if it is malformed.
The page has no parser; recognising the typed Markdown there would be a second parser, and
the first construct the two disagreed on would be shown as something the preview does not
render. A note holding a hard break has no *Edit source* (a one-line field cannot show
it); the text editor is the way.

### Other extensions' lenses and actions

Extensions attach code lenses, code actions, hovers and completions to the text editor
through `languages.register*Provider`, and a custom editor gets none of them. Req Explorer
puts eight kinds of lens on a requirement heading and quick fixes on what its checks find;
with the Visual Editor as a corpus's default, all of it was gone. The decision (Daniel,
2026-09-25): the editor shows other extensions' lenses where the text editor shows them,
**with no new API between the extensions** — it asks VS Code, which runs every registered
provider — and code actions become object verbs the same way. Hovers, completions and
diagnostics came later the same way (*Completion, diagnostics and hover*, below).

**Lenses** (`host/lenses.ts`). `LensController` calls
`vscode.executeCodeLensProvider(uri, 500)` — resolved, since the page has no viewport VS
Code knows of to resolve lazily in — 300 ms after every document the session posts and every
edit it applies, and on the page's `refreshLenses`: the page sends it on window focus and
when it becomes visible, because a lens can depend on other files (Req Explorer's coverage
counts) and no provider's `onDidChangeCodeLenses` reaches another extension. A refresh is
dropped when the page does not hold the document's text (a re-sync is on its way, and posts
its own), when the document changed while VS Code computed, or when a newer refresh began.
`markdownExtended.editor.codeLenses` and VS Code's `editor.codeLens` (for markdown) turn
it off; the page is then sent empty rows once.

**The mapping rule, line → block.** A lens's `range.start.line` is placed by
`blockIndexForLine` over `blockLineRanges(md, text)` — the `lineRange` of every top-level
source block, from `groupSourceBlocks`, the same grouping `parseDocument` builds the
document from (it refuses a document whose block and node counts differ, so index *i* is
child *i*). The block is the first whose lines end after the line: the block covering it, a
front-matter line the front matter's; a line no block covers — a blank line between blocks,
one before the first — the next block; a line after the last block (the tail's blank lines)
the last block with lines. A block standing for no lines (generated content, a range
overlapping an earlier block) is never chosen. Lenses are ordered by line and column, a
provider's own order among equals, and all of a block's lenses form one row — a list with a
lens on each item shows them in one row above the list. A lens VS Code could not resolve has
no command and shows nothing, as in the text editor; one whose command has no command id is
a title, drawn as text.

**The registry.** The resolved `Command`s stay in the host, in a map from a fresh id per
refresh (`<refresh>.<n>`) replaced on every refresh: `arguments` may hold a `Uri` or any
object the provider made, which `postMessage` would flatten or refuse. The page gets titles,
tooltips and ids; `runLens` runs `executeCommand(command, ...arguments)` with the originals,
and an id of an earlier refresh is refused and logged. The same holds for code actions below.

**Rows follow nodes** (`webview/lenses.ts`). `lenses` carries `blocks`, the parse's block
count; the page takes the rows only while it holds as many top-level nodes (a page that split
or joined blocks since is ahead, and the refresh after its edit lands is the one to take),
and drops rows for a version older than its document; empty rows always clear. On arrival
each row is put on the node at its index. From then on the plugin state is an array parallel
to the top-level children, carried through each transaction by `descent` — the rule
`fidelityPlugin` follows a node by for `src` and `gap`, exported for this: the same object,
else the old node whose start the mapping takes to the new one's. So typing in a heading
keeps its row, a paragraph inserted above does not shift rows onto the wrong heading, the
second half of a split has no row until the refresh, and a node that disappears takes its
row with it. The rows are `Decoration.widget`s at their block's start (`side: -1`,
`ignoreSelection`, `stopEvent` → every event inside is theirs), a `contenteditable=false`
`div` of buttons: `Tab` reaches them in DOM order, `Enter` or a click posts `runLens`, and
`mousedown` is prevented so no caret moves. The row stands in the block's top margin
(`editor.css`: the block after a row has none), in the editor font at 90 %,
`--vscode-editorCodeLens-foreground`, as the text editor draws lenses. `$(icon)` references
in titles are drawn as icons: the page links `@vscode/codicons`' stylesheet (`html.ts`; the
build copies `codicon.css` and `codicon.ttf` into `dist/codicons`, which the package keeps
where it leaves `node_modules` out), and `lensLabelNodes` turns each reference into a
`<span class="codicon codicon-name">` beside the text, ignoring a `~spin` modifier, not
checking the name (an unknown one is an empty icon slot) and keeping an escaped `\$(name)` as text. Wherever a title is drawn as elements — a lens row, an object toolbar's
verb — the verb keeps the provider's title and the nodes are made at draw time;
tooltips, accessible names and the `<option>`s of the **Actions** choice, which holds no
elements, take `lensLabel`'s plain text.

The object toolbar keeps off the rows: `place` treats every row's rectangle as occupied and
moves a bar that would cover one past it — above it going up, below it going down — so a
block's bar sits above the block's row. The pointer on a row counts as on the block below it,
so crossing the row towards the bar does not hide the bar.

**Lenses that name their surface.** A row is the text editor's substitute for a rendered
view: above a requirement heading it says the status, the priority and the edge counts,
which the page already renders as the badge and the summary table. The row repeated them in
identical grey tokens — facts, counts and one verb alike, nothing saying which could be
clicked. The decision (Daniel, 2026-09-28): **a lens's value here is its command, placed on
the element it is about**; the row stays only where no rendered view exists; and **the
editor does not guess from titles** — the extension that made the lens says which surface it
belongs to. Guessing would be a second reading of Req Explorer's model (which title is the
status, which count is which relation) that goes wrong the day a title is reworded or
translated; the hint is read from the one place it is true.

*The contract.* A lens that names its surface carries, as the **last element of
`command.arguments`**, `{ reqExplorer: { surface, artifact, relation?, direction? } }`
(`LensHint`): `surface` one of `status`, `priority`, `links`, `action`; `artifact` the
readable id, as the injection marks carry it; `relation` the relation key of a `links` lens;
`direction` its side, `out` or `in` — a symmetric relation (`conflicts-with`) has a row for
each side under one key, and only the side tells them apart. `lensHintOf` (`host/lenses.ts`)
checks the shape — an unknown surface, a missing artifact, a hint that is not the last
argument make a foreign lens; an unknown direction is left out — and `LensItem` carries the
fields to the page. The argument stays in the command: `runLens` runs the provider's command exactly as
it was given. On Req Explorer's side, the summary table (`injected_block`, mark
`{ kind: 'atom', artifact }`) marks its rows `tr[data-req-field="<field>"]` and
`tr[data-req-relation="<relation key>"]` with `data-req-direction="out"|"in"`, and the
badge is the `inline_atom` with the same mark inside the heading. A lens without `direction`
(a Req Explorer older than it) takes the relation's first row. The standing row also carries
`data-req-standing="authored"|"derived"`: that is the **agreed contract** (workshop 2026-09-29,
NEU-UXD-009), arriving with Req Explorer 1.12.0; no earlier build emits it, and every earlier build
exercises the `tr[data-req-field="status"]` path.

*Resolution by artifact* (`place` in `webview/lenses.ts`), against the document the page
holds when the `lenses` message arrives. The artifact's heading (the top-level heading
holding an `inline_atom` whose mark names it) and summary table (the top-level
`injected_block` whose mark names it) are looked for **beside the lens first** — the heading
the lens stands on and the table right after it — and only when the lens's block is neither
in the whole document, the first of each. A readable id is not unique: two headings can carry
the same one (a collision the corpus's checks report), and each heading's lenses belong to
its own badge and table. For every row the host sent:

- a row with no hinted lens stays a row, on its block;
- in a row with a hinted lens, each lens is placed on its table, when the table's HTML
  (parsed inert, in a `template`) has the row: `status` on the standing row
  `tr[data-req-standing]` (any field states it — a change's derived Stage, a release's lifecycle; an `authored` row's lens sets, a `derived` one's goes — underlined, no dropdown; `tr[data-req-field="status"]`
  when no row carries the attribute, an older Req Explorer), `priority` on `tr[data-req-field="priority"]`, `links` on the `tr[data-req-relation]` of its
  key — and of that `data-req-direction`, when the lens names one. **The status row comes
  first**: Req Explorer shows the status in the table and draws a badge beside the heading
  only where no table repeats it (2026-09-28), so `status` goes to the artifact's badge only
  when the table has no status row. A heading is the artifact's when it carries that badge
  or its `reqPrefix` names the id. A lens so placed without a
  command is dropped, since the element already shows what it says. **An element takes one
  lens**: a second for the same badge or row (two lenses of a relation from a Req Explorer
  that names no side) would be marked on an element that shows only the first, and could
  never be reached; it becomes a verb. Everything else — an `action`, a lens whose element is not there (no badge on
  the page, a relation the table hides, a `links` lens without a relation), and the foreign
  lenses of that row — becomes a verb of the artifact's heading, or of the lens's own block
  when the page has no badge for the artifact. **One block, one grammar**: a row beside a
  clickable badge and clickable table rows would be the mixed grammar this replaces.
- A verb whose block has no object toolbar (`objectOfNode` is `null` — a paragraph) goes
  into a row on that block instead: a lens with nowhere to be would be lost.

Verbs are ordered `action` lenses first, then the rest in line order. The placements are
held per top-level block, as the rows were, and follow their nodes through every
transaction by `descent`; the next `lenses` message places everything afresh.

*Placed elements.* A plugin view (`LensTargets`) marks the elements after every update:
the badge's node-view element (found by the artifact inside its heading node) and, for a
relation row, **its label cell** — the `th`, the row itself only where it has none — or,
for a status or priority row, its value (found in the `injected_block`'s node-view
element) — get `mep-lens-target`, `data-lens`, the lens
title — the verb — as `title`, `tabindex=0`, and the badge `role=button` (a cell keeps its
table role). The lens is on the label only because the value cell beside it holds links to
the relation's targets, which a plain click opens (above): the label runs the group's lens
(the picker), the targets are plain links; an element whose lens went is given back its own title. A redrawn rendering
(an `InjectedBlockView` resets its HTML on update) is marked again on the same pass. Its
listeners are on the editor's element in the capture phase, before ProseMirror and before
a rendering's own link handling: a plain click (not with Ctrl/Cmd, not on a `<summary>`,
not on a link) runs the lens and selects nothing, `mousedown` is prevented so no caret
moves, and `Enter` or `Space` on the focused element runs it. `editor.css` draws nothing at
rest. **Two verbs, two signifiers** (Daniel, 2026-09-28: an underline says "link", not
"set"): the element carries `data-lens-kind`. A `set` lens — an authored standing or `priority`, a verb
that changes the artifact — is marked on the value it sets (the status chip in the status
row, else the value cell; the badge where one is drawn) and on hover or keyboard focus is
drawn as a dropdown: a subtle rounded button surface (`--vscode-button-secondaryBackground`,
as a ring around a chip so the chip keeps its colour, as the background of a plain cell) and
a `▾` after the value, no underline. A `go` lens — a relation's label, which opens its
picker — is underlined with its descendants (a badge drawn as an inline block and a row's
cells take no decoration from their parent), as the target links beside it are. Both show a
pointer, and `:focus-visible` outlines them. A `<summary>` inside a row
(a collapsed list's "12 tests") is not the lens's — a click on it opens the list — so it
promises nothing: while the pointer is on it the row shows no underline and no pointer
(`:has(summary:hover)`), on the rest of the row only the cells without it and the list it
opens are underlined (a decoration given to the row, the cell or the `<details>` would reach
the summary, and no descendant can take it back), and an empty `title` on it keeps the
row's tooltip off. The preview's stylesheets are not touched.

*Verbs in the toolbar.* `ObjectToolbarHost.lensesAt(pos)` answers `lensVerbsAt` for the
top-level block; `present` draws them after the object's own verbs and before the code
actions, each group after a separator, a lens without a command refused. More than
`LENS_VERBS_INLINE` (4) lens verbs: the first three stay and the rest are one **Actions**
verb, an inline choice of them, so the bar keeps to four slots. A heading's bar is a caret
object's: it shows once the caret rests in the heading.

**Code actions as object verbs** (`host/codeActions.ts`). When the object toolbar presents
an object that is a whole top-level block, the page's `codeActionsAt` answers from what it
knows and asks once per node and epoch: `actionsFor { requestId, blockIndex, blocks }`.
The request waits for the page's pending edit (`askActions` defers it while an edit is in
the delay, the doc differs from what the host holds, or a save is committing, and `flush`
sends it after the edit) — it is not sent by flushing from the toolbar's redraw, which can
run inside a save's commit and sent the save's text twice. The session answers from its
queue, behind that edit, so the host maps the index through its own parse of the page's text
(`blockLineRanges`; a count that differs, or a text the page does not hold, is answered with
nothing). It calls `vscode.executeCodeActionProvider(uri, range, undefined, 50)` with the
range from the block's first line's start to its last line's end — what the light bulb
would offer with those lines selected, quick fixes for the diagnostics on them included —
and leaves out what does not belong on a block (`belongsOnBlock`): source actions, which act
on the file and which the light bulb leaves out too; VS Code's *Surround With* snippet
actions (`refactor.surround`), which core offers for every range from every extension's
snippets, around a text selection; and actions whose command works on the active text
editor (`editor.action.*`, `inlineChat.*` — *Modify* with inline chat), of which there is
none. The answer's actions are registered under the document version they were computed
for, checked **after** the provider's await: an edit that landed while VS Code computed has
moved the text their offsets point into, and such an answer is empty and followed by
`invalidateActions`.

`runAction` runs in the session's queue, behind every edit the page sent before the click —
the page flushes its pending edit before posting `runAction` or `runLens`, since a run
arriving first would write to the document before the typed text, which the host would then
drop as based on a superseded text. An action is applied only while the document is at the
version it was registered for and the page holds that text: otherwise nothing is written, the
entry is dropped and the page gets `invalidateActions { refused }` — its hint says the text
changed since the action was offered, and the bar asks again. Clicking an action within the
typing delay therefore refuses it; a second click applies the fresh one. Then the
`WorkspaceEdit` is applied with `workspace.applyEdit`, which reaches the page as another
writer's change, and the command is **started, not awaited**: a command that saves would wait
for the session's queue through the will-save listener while the queue waited for it. A
`Command` returned in place of an action is started as it is. A lens's command runs the same
way, queued behind the edit and not awaited.

On the page the answer is kept per node (a `WeakMap`: an edit to the block makes a new node,
asked about afresh) and per epoch. The epoch moves on with every `document`, every `lenses`
and every `invalidateActions` message — the host sends that one, debounced, after every edit
it applies for the page and whenever `languages.onDidChangeDiagnostics` names the document,
so a quick fix for a diagnostic an edit elsewhere removed is not offered on an untouched
block, lenses on or off. An answer kept past its epoch is shown while it is asked again, so
the bar does not blink; running it is guarded by the host's version check. Every post of an
answer or an invalidation is guarded: a webview disposed meanwhile is a logged warning. The answer's arrival dispatches an
empty transaction, and the toolbar redraws with the verbs. A requirement heading is an object for this
and for its lens verbs alone: its presentation has no verbs of its own, and the selection's
bar is hidden while it has none. Any other heading has one, *Attributes…*, which alone
does not make a bar either: it joins one the lenses, the actions or a literal make. Inline objects carry no actions yet: the host knew no range for a note or a
link, and computing one beside the parse would have been a second answer to where the page's text is in the
file. *Source positions* (below) is now the one answer, and what they would be built on.

### Completion, diagnostics and hover

The decision (Daniel, 2026-09-29, sketches 5–7): the completion, diagnostics and hover
providers other extensions register for Markdown reach the page as lenses and code actions
do — **VS Code is asked, no API between the extensions** — and every place they cross
between the page and the text goes through the page-owned position map (*Source
positions*, below). The host's half is `LanguageFeatures` (`host/language.ts`), a listener
on the page's messages beside the session's own, as links and images are, with
`CompletionController` (`host/completion.ts`), `HoverController` (`host/hover.ts`) and
`DiagnosticsController` (`host/diagnostics.ts`); the quick fixes are the code-action
registry's (`CodeActionController.quickFixes`). The page's half is `webview/completion.ts`,
`webview/diagnostics.ts`, `webview/hover.ts` and the card, `webview/languageCard.ts`.
`SessionHost.executeCommand` and `diagnostics`/`onDidChangeDiagnostics` default to VS
Code's, so a test answers for VS Code.

**One rule for every question.** A request names the version of the document the page
shows (`baseVersion`) and is sent after the page's pending edit, as the caret report is
(`flush` first); the host answers it from the session's queue, behind that edit, and only
while `baseVersion` is the document it last posted and the document holds the page's text
— anything else is answered with nothing. The providers are not awaited in the queue, and
their answer is checked **after** the await: a document that changed while they computed
gets an empty answer. The page takes an answer only for its latest question.

**Completion** (sketch 5). A provider's trigger characters are in its registration, and no
API hands them to another extension, so the page asks with every **non-word character**
typed (`beforeinput`, so a note's own input handler is covered) — 80 ms after it
(`COMPLETION_ASK_DELAY_MS`), one question in flight, a question asked meanwhile waiting
behind it and the older answer then dropped — and on `Ctrl+Space`, kept from VS Code, with
none: `complete { requestId, baseVersion, position, triggerCharacter?, manual? }`, the position being
`caretOf` the selection (an approximate caret asks nothing); `manual` marks a list asked for
by hand — `Ctrl+Space`, or a letter asking again for such a list a provider said is
incomplete. The host calls
`vscode.executeCompletionItemProvider(uri, position, trigger, 20)` — VS Code calls every
provider with the trigger in its context; those that do not trigger on it answer nothing —
and answers `completions { requestId, version, items, incomplete }`, the items in VS Code's
order for an empty word (`sortText`, else the label), capped at 100, each
`{ label, detail?, kind?, insertText, range?, sortText?, filterText?, snippetOrEdits? }`: the
`inserting` range (VS Code's default insert mode; an item without a range takes the word before
the position), a snippet as the text it inserts (`snippetText`: stops empty, placeholders their
defaults, a choice its first option), `snippetOrEdits` for a snippet or an item with additional
edits (what `smart` below reads). An empty answer closes the list. The list stands under
the caret, left-aligned with the items' range start (`anchor`, mapped through every
transaction in plugin state), and filters as the person types: the text between the anchor
and the caret, by prefix of `filterText`, else the label, ignoring case (`filterCompletions`);
a letter asks again only when the answer was `incomplete`. It is the link field's list
(`webview/completionList.ts`, one component for both): label, detail dimmed, eight rows before
it scrolls, the first chosen, one dim line of keys (`↹ ↵ accept · Esc close`); the keys are
`listKeyAction`'s, taken by a plugin placed before the editor's keymaps. The footer does not
name the provider: `executeCompletionItemProvider` hands items without the extension they
came from.

**VS Code's word-based suggestions only by hand.** Not every provider answers nothing to a
trigger it does not register: VS Code's own word-based provider (`editor.wordBasedSuggestions`,
on by default; `WordBasedCompletionItemProvider`, debug name `wordbasedCompletions`), registered
for every language and so in the last of the provider groups VS Code asks in turn, answers with
the words of the document whenever no provider of the language did — mid-sentence, at a
paragraph's end. `executeCompletionItemProvider` asks every provider (its
`_executeCompletionItemProvider` passes no provider filter); the text editor asks, on a trigger
character, only the providers registered for it (`SuggestModel`'s `providerFilter`), so there
the words come with `Ctrl+Space` (and with Quick Suggestions, which the Visual Editor does not
have). Passed through, they opened a list of arbitrary words after every space and punctuation
mark. So the host leaves them out of every answer to a question not marked `manual`
(`isWordSuggestion`, filtered before the cap; an item's place in VS Code's answer, which decides
whether it was resolved, is kept): a list a typed character opened, and a letter asking again for
it, lists none; where nothing else is left the answer is empty and no list opens. `Ctrl+Space`
keeps them, as in the text editor. The items carry no provider, so their shape decides: the
word-based provider builds a bare word (VS Code 1.145's bundle:
`{ kind: Text, label, insertText: label, range }`), and `provideSuggestionItems` gives every item
without a `sortText` its label as one — so kind `Text`, a plain label, the same text inserted (or
none), no `sortText` but the label, and no detail, documentation, `filterText`, command or
additional edits. *Limit:* another extension's item of that same bare shape, answered to a typed
character, is left out as well; one that says anything more about itself (a detail, a sort key of
its own…) is kept. The Studienhilfe (`Reference`, `EnumMember`), the built-in Markdown and
Markdown All in One answer with no `Text` items. Should VS Code give its word items more (a
detail, say), they would come back; the e2e suite runs on the newest VS Code and checks that VS
Code's own answer to a typed space mid-sentence holds the words and that each reads as a
word-based one.

**Enter follows `editor.acceptSuggestionOnEnter`** for Markdown, as the text editor's list
does: the host reads it with `getConfiguration('editor', { uri, languageId: 'markdown' })`
(the `[markdown]` override first, the old booleans as `on`/`off`) and posts
`completionSettings` after every `document` and on `onDidChangeConfiguration`; the page starts
from VS Code's default, `on`. `Tab` always accepts. With `off`, `Enter` closes the list and goes
on to the editor's keymaps (a new line; `listKeyAction`'s `dismiss`), and the footer reads
`↹ accept · Esc close`. With `smart` (`enterAccepts`), VS Code's rule as its bundle has it
(`SuggestController`, the `suggestionMakesTextEdit` context key): `Enter` accepts unless the
list opened by itself, the chosen item is no snippet and has no additional edits, and what was
typed since the items' range began is exactly its insertion — accepting would change nothing.
A list asked for with `Ctrl+Space` is VS Code's explicitly triggered one, whose `Enter` `smart`
leaves alone; a list asked again because a provider said it was incomplete keeps how it was
asked for.

**Accepting applies the provider's edit to the source, not to the page.** The page posts
`applyCompletion { requestId, index, baseVersion, position }` (after its pending edit) and
writes nothing. The host kept the newest answer's items (an older question resolving later
does not replace them) with the text they were computed on; it applies an item only to that
text, or to one the page changed only by typing at its caret inside the item's range while
the list filtered — the text before the range and after its end as it was, the range then
running to the caret the page sent, as the text editor's replace range grows as you type.
The caret anchors it, not a common prefix and suffix of the two texts: a typed character
equal to the one after the range would put such a diff after the range. VS Code resolves
only the first 20 items of an answer; an item further down is asked for again at accept
time, resolving up to it, and found by its label and what it inserts (a word-based item never stands in for a provider's), for its
`additionalTextEdits` and command. The item's range and its additional edits (one
overlapping the range refuses the item) go into one `WorkspaceEdit`, line breaks in the
document's own ending; then the session posts the document (`repost`, from inside the
queue) and answers `completionApplied { requestId, version, caret }` — the insertion's end,
or the snippet's `$0` — which the page, holding that document by then, maps back and puts the
caret at. The block comes back as another writer's change does, in place (`resync.ts`). An
item's command is started unless it works on a text editor (`editor.*`, re-triggering
suggest). A refused item answers `caret: null`, and the hint says the text changed.

**A space at a paragraph's end is held for the question.** The serializer drops a textblock's
closing spaces (`wrapInline`), so a space typed last in a paragraph would not be in the text
the host holds, and the caret after it would map only approximately — the Studienhilfe's books
after "1. " (its trigger character is the space) could never be asked for there. So a question
asked with the caret at its textblock's end right after a space (`afterClosingSpace`) **holds**
that space: the page's own document is written with that textblock's closing spaces
(`SerializeOptions.keepTrailingSpace`, honoured by the paragraph and heading rules —
paragraphs in lists, quotes and footnote texts included; a table cell keeps its own rule) while
the question is on its way, and again while an accepted item is on its way back — **not while
the list stands open**. The held textblock is the one at `asked`, the caret's place when the
list was last asked for, kept beside the anchor in the plugin's state and mapped through every
transaction; the page's position map (`pageMap`) is made with it, so the edit, the caret,
`hostText` and every other question agree on one text. `positions.ts` reads a body's own final
line break as no line prefix, so the place after the kept spaces is exact.

The answer lets go at once, after the list's anchor is read from the text with the space; so
does every other end of the question (an empty or stale answer, its time out, the document
replaced, `completionApplied`), and the edit that drops the space goes **at once**
(`textChanged` is `flush`), not after the edit delay: another writer's change, a save VS Code
starts (the File menu, auto-save, the close prompt) or Ctrl+S while the list stands open finds
the file as typing alone leaves it. Accepting holds the space again when the caret stands after
it, so the item is applied to the text it was offered for and its range ("1. ") covers it; a
question asked again for an incomplete list holds it through `ask` as any question does.
Ctrl+S during a question lets go first (`completionBeforeSave`). What the short hold cannot
rule out — a document the host parsed from a text with the space in it, another writer's
change landing while the question was on its way — reads that block as untouched, its `src`
holding the space. So while a sent space may still be in the host's text (`spaceSent`: until a
document comes, the caret leaves that textblock or something is typed there), the page notes
where that textblock stands just before a document replaces the page's (`beforeDocument`: the
document then, its top-level index and its path inside), and afterwards looks **only in the
block that one became** (`dropSentSpace`): a textblock with the text it had without the space,
in a block with a `src` whose text has spaces right after its end. Which block it became is read
off the blocks around it, not its place (`pairedBlock` in `sharedEnds.ts`): the two documents'
top-level blocks paired in order, as many as can be — every other block with one the same as
`sameContent` reads it, the typed block with one that passes that check — by the shared start
and end, then the longest common subsequence of the rest. It is the block every such pairing
gives the typed one; where two pairings give two, or one gives none — a block alike inserted
right beside it, the typed block deleted with a twin left where it stood — none is, and the
space stays in the file rather than going from a block written with it (#43, from review #32
R3: S7, S9; new S10, S11). Where the rest is more than `PAIRING_LIMIT` (a million pairs) lets
compare — a change far above or below in a long file (the archive's `Index/Fragen.md` has about
5,400 blocks) — the block the shared end puts right before it, or the shared start right after
it, is taken, and only when it is the one block there that passes the check and none of the
page's other blocks there reads the same (`pairedBeside`); a twin beside it then leaves the
space. That block is marked edited (`src` cleared, so
the next edit writes it by rule) only when the page then writes the text with those spaces
taken out and nothing else changed — never a rewrite of a list or a quote beyond the space. An
untouched block elsewhere that reads alike keeps its spaces (review 2, S1–S5).
Over the archive (5,002 files), 169 untouched textblocks have spaces after their end; for 112
of them writing the block by rule would change more than the spaces, and the guard refuses.
A save VS Code starts in the few milliseconds a question is on its way can
still write the space; the next edit takes it out. An answer is shown only while the caret is
still in the textblock it was asked in and not before that place: "1. " and a quick Enter no
longer open the list on the new line.

**Diagnostics** (sketch 6). The host reads `languages.getDiagnostics(uri)` — what the text
editor squiggles and the Problems view lists — when `onDidChangeDiagnostics` names the
document (150 ms, `DIAGNOSTICS_DELAY_MS`) and after every document it posts — **never after
an edit of the page's it applied**: the providers have not linted the new text yet, and the
ranges read then are the old text's, which would overwrite the page's marks (mapped
correctly through the edit) and make a squiggle jump. It sends `diagnostics { version,
items }`, each `{ range, severity, message, code?, source? }` in range order, only while the
page holds the text. `version` is the document the host last posted: the page's own edits
since do not change it. The page draws them only while it holds that text with no edit
waiting; ahead of the host it keeps its marks, mapped through its edits, until the providers
publish again.
`diagnosticMarks` maps each range with `pageRangeOf` — pure, and tested without a page: an
exact range is a squiggle (`Decoration.inline`, `mep-diag-<severity>`, a wavy underline in
`--vscode-editorError-foreground`, `…Warning…`, `…Info…`, a hint dotted); a range across
top-level blocks is split at them, an atom inside it (a table, any source block) marked
whole; an approximate range — inside a delimiter, on a blank line, in a source block — marks
its whole top-level block (`Decoration.node`, `mep-diag-block-<severity>`: a 3px bar in the
severity's colour at the block's left edge, drawn as a shadow in the gutter so it takes no
room — an outline around a whole table spoke louder than the problem), never nothing; an empty range is widened to the character after it (at
a textblock's end the one before), as the text editor draws one. Between messages the
decorations are mapped through every transaction. Each marked block carries one marker, of
its worst severity, `aria-label` its counts (*1 error, 2 warnings*): in a paragraph or a
heading a widget at its text's start, absolutely placed in the body's left padding on its
first line; in any other block a widget at the block's start on a line of no height —
inside a list item the text's left edge is the item's, and the marker would stand on the
bullet. The count is at the right end of the formatting row (`.mep-row-status`, the row's
slot for what the page says about the document as a whole): `$(error) 1 $(warning) 2`, via
`lensLabelNodes`, infos too, hints not (as VS Code's status bar). VS Code's own tab strip is
not reachable from a webview, so the toolbar's end is the place. It is a button and says so:
`title="Open Problems"`, a pointer, its numbers underlined on hover; a click posts
`showProblems`, and the host runs `workbench.actions.view.problems`.

**Export** follows the count in the same slot (`.mep-row-said` holds the count, then
`.mep-row-export`, a divider before Export whenever the count or the lock's reason beside the
tools stands before it), so it is pinned with it and keeps the slot shown without one. Its menu is built by the toolbar's menu machinery but
holds commands, not actions of the table (`EXPORT_ENTRIES`): a format posts `export` after
the page commits its open boxes and flushes (`exportDocument` in `main.ts`, the save's
`commitForSending`), and the host runs `exportUri(uri, format)` behind that edit — no format
pick, the exporter pick, progress and report as the command has them. The formats are one
table (`services/exporter/formats.ts`, which also declares the `ExportFormat` enum the table
holds), read by the menu and by `pickFormat`. One export runs at a time: the page shows
*Exporting PDF…* — the running format, spinning, *PDF…* where the row is narrower, its icon
alone below that, the whole in its tooltip and accessible name — and refuses its other formats
until the host's `exportDone`; the host answers a second request `busy`, naming the format that
runs (`format`), which the page then shows; every `document` says which one runs (`exporting`), so a page loaded
meanwhile shows it and a lost `exportDone` keeps the face busy no longer than the next
document. The host starts the export without waiting for it in its queue — a browser's launch
would hold up typing — so edits typed just after the press may reach it. *Limits:* an export
right after the host dropped the page's edit (the file changed outside the editor at that
moment) exports the file's text without that edit, as the command palette's export does; and
an export that never settles — a browser launch that hangs — has no timeout: Export stays
busy while VS Code's progress notification shows it running. The Visual Editor is
desktop-only (`extension.web.ts` registers none), so no page offers Export where it cannot run.

**Hover and the card** (sketch 7). After the pointer rests `HOVER_DELAY_MS` (500 ms) on a
character of text (within 12 px of a character boundary; not a lens row, a marker, a bar),
the card shows the diagnostics drawn there at once — message with its severity's icon and
code, the source dimmed — and asks, after the pending edit, `quickFixesFor { requestId,
baseVersion, range }` for each (at most three) — the diagnostic's own range while the page's
document is the one the marks were placed on, else where its squiggle now is, read back
through the position map after the flush (a whole block's mark has no such place, and is not
asked about; the host runs
`vscode.executeCodeActionProvider(uri, range, 'quickfix', 50)`, keeps the quick fixes alone
— no source actions, no command acting on a text editor — in the code-action registry, and
answers `quickFixes`; the fixes follow one *Quick fix(es)* label line, each a link that runs
with `runAction`, behind the pending edit) and `hover { requestId, baseVersion, position }`. The host calls
`vscode.executeHoverProvider(uri, position)` and answers `hoverResult { requestId, html,
range? }`: **the host renders**, because the trust a command link needs is known only there
and the page parses only to check an edit. It renders with a plain markdown-it, not the preview's engine —
a hover is VS Code's Markdown, which the workbench renders, and the preview's plugins would
read `++…++` in it as a sidenote — with raw HTML only for a part that allows it
(`supportHtml`), `file:` links kept as links. Such a part's whole rendering is then sanitized
on the host (`host/hoverHtml.ts`) to the allowlist VS Code's own hover applies
(`renderMarkdown`'s tags and attributes): allowed tags rebuilt from their allowed attributes,
`href`/`src` only with `http`, `https`, `mailto`, `file` or a `data:` image, `script`,
`style`, `form`, `iframe` and the like dropped with their content, every `on*`, `style`,
`id` and `data-*` attribute dropped — so raw HTML cannot forge the `data-mep-command` or
`data-mep-action` a card link runs by. The link rule's own command links pass because it
marks them with a per-render nonce (`data-mep-nonce`), which raw HTML cannot know and which
never reaches the page. Images from `https:` stay, as VS Code's hover shows them. Each `MarkdownString` is one
`div.mep-hover-part` (`data-icons` for `supportThemeIcons`, whose `$(icon)`s the page then
draws with `lensLabelNodes`). A command link (`command:id?args`, the args
`JSON.parse(decodeURIComponent(query))`, a non-array the one argument) is kept only when the
part may run it (`commandLinkAllowed`: `isTrusted: true`, or `{ enabledCommands }` naming it;
false, absent or a plain `MarkedString` — none); a kept one is registered under an id and
carries it as `data-mep-command`, and `runHoverCommand { id }` runs the registered command
with its own arguments, queued behind the pending edit and not awaited. The registry is
replaced with the newest answer (an older question resolving later does not replace it), so
an id of an earlier one runs nothing. Every other `command:` link is its text alone. On the
page, as a second line, a `command:` target left in a hover loses it, and each kind of link
is taken only where the page puts it: `data-mep-command` in the hover section,
`data-mep-action` in a diagnostic's. The hover's range, when it has one, is what the card is about.

The card is one component with two contents, diagnostics first as in the text editor's
hover; one card at a time. It is placed under the range's first character (above it when
below has no room), in `.mep-editor` so it scrolls with the text, in the hover widget's
colours. It never scrolls: taller than 280 px it is clipped with a fade and **Show more**
(`showHoverInEditor { requestId }`: the text editor opens beside at the hover's position and
`editor.action.showHover` runs there). It closes when the pointer is neither on its range nor
on the card for 300 ms, on any key (`Esc` stops there), on scroll, on an edit under it, and
with every document from the host. Every link in it is the page's: a command link, a quick
fix, anything else followed as a Ctrl+clicked link is (`openLink`).

### Includes from other extensions

The editor showed an include as one atom and could open its snippet, but nobody could
insert one: the snippet ids and the directive's syntax belong to the extension that
resolves them. The decision (Daniel, 2026-09-28): **that extension exports the choices;
the editor asks and inserts what it is given.** There is no second implementation of the
directive here — not its syntax, not its ids, not a guess at which raw line is one.

**The provider contract.** An extension that contributes `markdown.markdownItPlugins` may
export, beside `extendMarkdownIt`:

```ts
listIncludeChoices(documentUri: vscode.Uri): Promise<IncludeChoice[]>
interface IncludeChoice { label: string; description?: string; detail?: string; insert: string }
```

`insert` is the complete line to put into the document; `label`, `description` and
`detail` are a QuickPick item's. Req Explorer is the first provider: a corpus's snippets by
id, with their first heading and path.

**Collection** (`host/includes.ts`). `collectIncludeProviders` reads the same list the
engine's extenders come from — `markdownItExtensions` in `host/engineHost.ts`, every
activated extension contributing a markdown-it plugin, this one and the built-in Markdown
extension aside — and keeps those whose exports have a `listIncludeChoices` function; an
extension offering includes is by construction the one whose plugin will expand the line.
A provider without the function is skipped silently (most plugins offer no includes). On
`pickInclude`, `IncludeController` asks every provider for the session's document at once;
one that throws, rejects or answers something that is not a list is logged and skipped, and
so is a choice without a label or whose `insert` is not one non-empty line (a terminator at
its end is dropped: the page writes the document's own). The choices are concatenated in
the providers' order, each provider's under a `QuickPickItemKind.Separator` with its display
name, and shown with `showQuickPick` (`matchOnDescription`, `matchOnDetail`, placeholder
*Include…*, or *Change snippet…* with `replace`). Nothing to offer is an information message
— *No extension offers includes for this document* — and an answer without a line. The
answer is `includeChosen { requestId, insert? }`, `insert` the chosen item's own, so the page
can only ever write a line a provider offered. The session takes `includeProviders()` and
`includePicker` from its `SessionHost`, the real collection and VS Code's UI by default: no
provider is installed under `--disable-extensions`, so the tests inject both.

**Ordering.** `pickInclude` runs in the session's queue like `actionsFor`: the page flushes
its pending edit before asking, and a provider that reads the document reads the page's
text. The pick is started there, not awaited — the person choosing would otherwise hold up
every edit behind it.

**Whether to offer it.** Each `document` carries `includes`, whether any provider exists
(asked before the text is read, so nothing is awaited between reading the text and posting
its parse). **Insert → Include…** (`apply: { kind: 'insert-include' }`, the variant of
`insert-source` whose line comes from the host) and an expansion's **Change snippet…** are
disabled without one, the reason in their tooltips.

**Writing the line.** The page remembers what each request is for: nothing (a new include)
or the expansion's node (**Change snippet…**). A new line goes in as a `raw_block` at
`insertionPoint` of the selection as it is when the answer comes (the QuickPick has the
focus meanwhile; a re-sync maps the selection), written exactly as given
(`insertLineTransaction` substitutes nothing, unlike a template's footnote label). A
replacement sets the expansion's `src` to the line, keeping its terminator and gap, and its
old rendering until the new parse arrives (`changeIncludeTransaction`); the node is found by
identity, so a block changed meanwhile is not replaced, and the page says so. Either edit is
sent with `reparse`: only the host's parser, which has the provider's plugin, turns the line
into the expansion with its mark, its rendering and **Open snippet**. A dismissed pick
writes nothing.

**Not offered: Change snippet… on a raw block.** A raw block that is exactly one directive
line the provider would produce — an include whose snippet the plugin could not resolve at
all — would deserve the verb too, but telling it from any other one-line raw block takes
the directive's syntax, which is the provider's. It is left out; a `missing` expansion,
which the plugin does mark, has it.

### Links and images

A link could be followed and its address changed, an image's source typed in, but nothing
made either, and an image with a relative path showed nothing at all. The decisions (Daniel,
2026-09-29): links and images are made where the text is, in the inline field; **the host
knows the files, the page asks** — completion, the open dialog, a relative path, a pasted
bitmap's file, the address an image loads from are all answered by the host, with the rule a
followed link already uses (`resolveLinkTarget`), so an inserted link, a shown image and a
Ctrl+click cannot read one path three ways. The host's half is `LinksAndImages`
(`host/linksImages.ts`), a listener on the page's messages beside the session's own, which
hands it the session's port and queue. What both halves read of a destination — whether it
has a scheme (`schemeOf`: a drive letter is none), its escapes decoded, a file's stem — is
`src/editor/paths.ts`, pure, so the page and the host load the same lines.

**Making a link** (`askLink` in `toolbar/toolbar.ts`, `insertLinkTransaction` in
`objects.ts`). `Ctrl+K` (`Cmd+K`) and **Insert → Link…** (`apply: { kind: 'insert-link' }`) do
the same: over selected text, the field asks for the address and the text is linked as it is;
at a caret, it asks for the text first and then the address, and an empty text is the address
itself; in a link already, it is that link's *Edit link…*. The key is kept from VS Code — its
`Ctrl+K` starts a chord — by the toolbar plugin's `handleKeyDown`, which stops it on the
editor's element. A link needs a caret or a selection within one textblock that is not code
(`insertLockReason` — one rule for a link, an image and a drop, said as `LINK_LOCK`,
`IMAGE_LOCK` or `DROP_LOCK` by the gesture that asked); a note around it must be able to
hold it (`noteRefusal`). The field sits in a bar of the object toolbar's kind under the
selection, as **Span with class**'s does (`openFieldBar`), placed before the field takes the
focus so the focus does not scroll the page to where the bar was built.

**Completion** (`host/linkChoices.ts`, `LinkChoiceController`). The address field asks the
host with `linkChoices { requestId, query }`, in the session's queue behind the page's pending
edit — the page flushes before a query holding `#`, so a heading typed a moment ago is among
the anchors — and not waited for there. The answer is read from where each fact is true:

- `#…` — the current document's headings, read with the editor's engine (`headingAnchors`):
  an explicit `{#id}` as written, else the heading's GitHub slug, the rule a followed link lands
  by; filtered by the anchor or the heading's text, which the list shows beside it;
- `path#…` — that file's headings, when the path (resolved by `resolveLinkTarget`) names a
  Markdown file. Once `#` is typed the path is fixed, so a row's label is `#anchor` alone, the
  heading's text beside it; the value it writes is still the whole `path#anchor`;
- a scheme (`https:`, `mailto:`) — nothing;
- anything else — the workspace's files (`findFiles('**/*')` with `files.exclude` and
  `search.exclude` as one exclude glob, `FILE_SCAN_CAP` = 5000; outside any workspace, the
  document's own folder), the document itself left out, each as its path relative to the
  document (`relativeDestination`: POSIX, `..` where needed, none across drives or file
  systems) whose text holds the query (percent escapes decoded): Markdown first, then a name
  starting with the query, a name holding it, a path holding it, then the nearer file. The file
  list is read once per 10 s, and what every query reads of a file — its encoded relative path,
  the path decoded and lower-cased, its name, its distance — is derived then, once per read
  (`candidateOf`), not per keystroke over thousands of files; every answer is capped at
  `LINK_CHOICES_CAP` = 50.

A value is written as a destination is (`encodeDestination`: `%`, white space, `#`, `?`,
parentheses and angle brackets percent-encoded — `a b.md` is `a%20b.md`), which markdown-it
reads back and `resolveLinkTarget` decodes to the file on disk. With `images`, image files only
(an image's *Edit image…* path).

**Inserting an image** (`pickImage`, `host/images.ts`). **Insert → Image…**
(`apply: { kind: 'insert-image' }`) posts `pickImage`; the host shows `showOpenDialog` in the
document's folder, one file, filtered to `IMAGE_EXTENSIONS`, and answers `filesChosen` with the
file as the page inserts it (`linkedFiles`: `src` relative and encoded, `alt` the file's name
without its extension). The page puts it at the selection as it is when the answer comes
(`insertFilesTransaction`), selects it, and asks for the alt text in the field, the name
prefilled and selected — `Esc` keeps it. A dismissed dialog answers with no file and writes
nothing.

**Dropping and pasting files** (`fileDropPlugin`, `webview/images.ts`). The Visual Editor
links what VS Code names and copies what it does not:

- **From the Explorer view** a drop names its files by VS Code's `resourceurls`, else the
  `file:` lines of a `text/uri-list` (`namedFiles`). The page puts the caret at the drop point
  and posts `insertFiles`; the host answers `filesChosen` — an image as an image, any other file
  as a link named by its file name, each by its path relative to the document. Nothing is
  copied. A web address in a uri list is not a file and stays the browser's.
- **From the system** (the OS file manager) a drop carries `File`s with their bytes and names
  and no path: a sandboxed webview has no `File.path` (Electron 32, VS Code 1.95 and later).
  An image among them is therefore a **copy**, posted as `saveImage` with its own name and
  written beside the document; any other file cannot be linked and is not inserted — the hint
  says *Drop a file from the Explorer view to link it.*
- **A pasted bitmap** — a screenshot, an image copied from a browser — is a copy too; a paste
  counts as one only while the clipboard holds no text, since an office program puts a picture
  of the copied text beside the text.

Before anything is asked of the host the page checks that something can go in at the place
(`insertLockReason` after the caret was put at the drop point): a drop onto code is refused as
*Drop onto text (not code) to insert an image there.*, a paste there with the caret wording,
and no file is written that could not be inserted. The host writes a copy (`savePastedImage`)
where VS Code's own `markdown.copyFiles.destination` says — the first glob the document
matches, matched as the built-in matches them (`/` anchored to each workspace folder, a glob
without `**` matched anywhere, `vscode.languages.match`), its value filled in as the built-in
fills it (`fillDestination`: `${documentBaseName}`, `${fileName}`, `${name/regex/replacement/}`,
a leading `/` the workspace folder, a trailing `/` the file's name) — else beside the document:
`images/<file name>` for a file with a name of its own, `images/<document stem>-<yyyymmdd-hhmmss>.<ext>`
for a screenshot (the browser calls a clipboard bitmap `image.png`, `isClipboardName`). A name
already taken gets `-1`, `-2`, … unless `markdown.copyFiles.overwriteBehavior` is `overwrite`.
Saves run one after another (`LinksAndImages.saves`): a free name is looked for before it is
written, and two at once would find the same one. The answer is `filesChosen` with the copy as
a `LinkedFile` — relative, encoded, its file's stem the alt text — and a failure is a warning
message and an answer with no file. The built-in's own paste and drop (a
`DocumentPasteEditProvider`) serve the text editor only — a custom editor's webview has no edit
to apply them to — so this repeats its choice of place and name, read from its settings.

**A relative image is shown** (`ImageSources`, `webview/images.ts`; `resolveImages` in
`host/linksImages.ts`). The webview cannot load a `file:` path, and a relative `src` resolves
against the page's own origin, so `images/x.png` showed nothing. The node keeps the `src` the
file holds — the serializer writes it, copy and paste carry it (the schema's `toDOM` is
unchanged) — and the page draws an image through a node view (`ImageView`) whose `<img>`
carries it in `data-mep-src` and loads from the address the host resolved. A `src` with a
scheme other than `file:` — `http(s):`, a `data:` image of any size — names no file the host
could resolve and is shown as written at once, neither posted nor kept. The page asks for every
other `src` it has not seen, once, batched (`resolveImages { requestId, srcs }`); the host
resolves each as a followed link (`displaySources`: relative to the document, a leading `/`
to its workspace folder, escapes decoded) and answers the ones that name a file with
`webview.asWebviewUri`. A `src` it leaves out, naming no file, is shown as written. Until the answer the element has no `src`, so nothing is requested from the
page's origin. A rendered block's HTML (a source block, injected content, a badge) is treated
the same way on every render (`showImagesIn`); that HTML is display only. An answer the page
did not ask for is dropped, and the error state forgets the questions in flight. The webview
may load from the document's folder and every workspace folder (`localResourceRoots`, with
the document's uri; the document's folder compared to a root with drive letters
lower-cased), and the CSP's `img-src` stays `${webview.cspSource} https: data:`. A folder
added to or removed from the workspace changes the roots: the provider sets `webview.options`
again when they differ, which makes VS Code rebuild the page — it asks for the document again,
and its undo history starts afresh. A document that is renamed opens as a new editor, with a
new session and new roots, so its images are resolved again against where it now is.
### Source positions

Completion, diagnostics, hover and "which requirement is the caret in" all cross between a
ProseMirror position in the page and a position in the text VS Code holds, and nothing did:
the host knew each top-level block's lines at parse time only, and an edited block's text has
moved relative to its slice. `positions.ts` is the one answer — pure, no `vscode`, no DOM — so
the page — which reports its caret with it and answers the host's questions — and the tests
ask the same code.
`createPositionMap(parsed, options)` gives, for one document, `sourcePositionOf(pos)`,
`pagePositionOf({ line, character })` and `pageRangeOf(range)`; `caretOf(selection, map)` is
the caret rule below.

**The text is the one the page would write.** `serializeLayout` (`serialize.ts`) is the loop
`serializeDocument` is, returning with the text where every top-level node's body stands in it
— an untouched block's `src`, an edited block's fresh serialization, wrapped by `wrap.ts` at
its width in the document's line ending — which is what the host holds once the page's edit
has landed. The offsets are read from where they are made, never counted a second time.

**Coordinates** are `vscode.Position`'s: 0-based line, 0-based character in UTF-16 code units
(ProseMirror counts text the same way). Lines break at `\r\n`, `\n` and a lone `\r`, as VS Code
and markdown-it both break them; a character past a line's end is its end, and a position
never falls between `\r` and `\n`. A CRLF file maps to exactly the lines and characters of its
LF twin: each body is aligned with its line breaks read as one `\n`, markdown-it's own
normalization, and the offsets are mapped back to the body as written.

**Inside a block, the page's text is aligned with the source's**, not counted. The source
holds delimiters the page does not (`*`, `**`, `` ` ``, `[…](…)`, `{…}`, `++`, `|`, a heading's
`# ` and `ID: `, bullets, indentation, an admonition's header); the page holds characters the
source spells otherwise (`&#124;` in a note's reference, a soft break that is a space in the
page and a line break in the file). Counting delimiters by hand would be a second serializer,
and wrong for every `src` block written by a person. So the block's page text — one unit per
UTF-16 code unit and per inline leaf, a hard break matching a line break, an image or a badge
matching nothing — and its source are aligned as two sequences: an affine-gap alignment
(Gotoh) that first maximizes the characters matched, then minimizes the gap runs, where a run
that starts a source line (a line's prefix) is free and ties go to the earlier match. Four
kinds of anchor without a page position steer it: a line break before every textblock but the
first, a note's markers and separator read from `src/syntax/markers.ts`, so a reference's
text cannot be matched into the body, and a table's line breaks and `|`s (a cell is a
textblock that starts after a `|`, not on a line; above, "Tables"). It runs in a band around the diagonal, since the source
is the page's text plus delimiters; a block over the band's budget (a paragraph holding a
6000-character URL) is aligned greedily and every answer in it is approximate. A block's
alignment is kept per node and body (`WeakMap`) with positions relative to the block, so a
caret report re-aligns only the block typed in.

**Between two characters** a position maps to just after the one before it when that one is
matched — the caret after typed text is after that text, before any closing delimiter — else to
just before the one after it; after a matched line break, before the next character, so a
wrapped list item's second line starts after its indentation. From the source back, the same
two rules in the same order: for every text position the directions agree (the property test
walks every one, LF and CRLF, untouched and re-serialized), except where the page has more
positions than the source has characters — two spaces the serializer writes as one. *After* a
character is after its whole spelling: an escape (`\*`) ends with the character, an entity whose
first character it is (`&amp;` for `&`) at its `;`. A source position strictly inside a
delimiter is found by the same rules and answered as approximate: inside a line's prefix across
a line break — a wrapped item's indentation, a quote's `> `, where the soft break's space may
have matched one of the prefix's spaces — or inside an entity's tail.

**A known limit: ties.** Where a run of the page's text also occurs inside a delimiter beside it
at equal cost — a link's text repeated in its URL, for one — the alignment cannot tell the
copies apart and takes the earlier match; a position there can land in the delimiter's copy and
is answered as exact. The free line prefix settles the common cases (a numbered item whose text
starts with its digit, a heading's `ID: ` prefix); the rest is left.

**Atoms map to their whole slice.** The position before a source block, an injected block,
the front matter or a rule is its slice's start, the position after it the end of its last
line; a source position inside it maps before it, approximately.

**Nothing throws.** A position that is none (outside the document, not an integer) answers
`null`. One that can only be placed near answers the nearest place with `approximate: true`:
an empty paragraph, the end of a heading after a badge, a position between a list's items, a
source position inside a delimiter, on a blank line between blocks, in the tail, past a line's
end or the text's, or inside an atom, and anything in a greedily aligned block.

**The page owns the map; the host asks it.** A ProseMirror position means something only in
the document it was taken from, and the page holds that document; a map built on the host's own
parse of the page's text would be a second answer, equal to the page's only where the text
reads back as the page's nodes (a first version did that, and was only conditionally right).
So `VisualEditorSession.toSource(pos)` and `toPage(position)` post `map { id, toSource?,
toPage? }`, and the page answers `mapped` from its map (`pageMap` in `webview/main.ts`: one
`PositionMap` per document state, which `flush`, the caret report and the answers share, so an
edited block is serialized once per state, not per question). The page flushes its pending
edit first, so the answer is in the text the host will hold; the host takes the answer in its
queue, behind that edit, and only when its `baseVersion` is the document it last posted and the
document holds the page's text. Otherwise — an answer for an older document, a change on its
way to the page, the error state, no page, no answer within `MAP_TIMEOUT_MS` (2 s) — the promise
resolves `undefined`, as it does for a position that is none. Completion, diagnostics and
hover (above) map with the same `pageMap` on the page, their requests carrying the positions.

**The caret** (`webview/caret.ts`). `caretOf` answers for a text selection whose head is in
text, `null` for a node selection (an atom, an image, a badge), a gap cursor, Ctrl+A, and a
mapping that is only approximate: a caret that may be wrong is not reported as right. The page
reports it 100 ms after the selection or the document last changed, and only while the host
holds the page's text: while an edit waits in its delay or a save commits, the report waits
and goes right after the edit that carries it (`flush`, as the code-action question does), so
the host reads it against the text it holds. The host takes it in its queue, behind that
edit, only for the document it last posted and while the document holds the page's text. It
forgets it when it applies an edit of the page's — before applying it, so a listener to that
change is never handed the caret of the text before it —, when another writer's change
arrives, when it posts a document, and in the error state. The page reports only a caret that
changed, except where the host forgot it: after every edit it sent, after every `document`, and
on `reportCaret`, which the host sends when another writer's change came and went before the
re-sync — the text is the page's again, no document is posted, and the page's caret, which did
not move, would otherwise never be reported.

### The active editor and its caret

A command Req Explorer runs from the palette without arguments takes the active document, and
the requirement at the caret, from `vscode.window.activeTextEditor` — which a custom editor is
not, and VS Code has no API saying a custom editor is active or where its caret is. The editor
that owns the caret says it: `activate` returns, beside `extendMarkdownIt`,

```ts
visualEditor: {
    /** API level: absent = 1 (4.0–4.11), 2 from 4.12.0. Readers test for the member they need. */
    readonly version?: number;
    /** The Visual Editor that has focus, if one does: its document uri, the caret's source position, the selection (API 2). */
    active(): { uri: vscode.Uri; caret: vscode.Position | undefined; selection?: vscode.Selection } | undefined;
    onDidChangeActive: vscode.Event<{ uri: vscode.Uri; caret: vscode.Position | undefined; selection?: vscode.Selection } | undefined>;
    /** API 2: Markdown blocks inserted by the page (below, "Inserting blocks for another extension"). */
    insertBlock(uri: vscode.Uri, markdown: string, options?: { focus?: boolean }): Promise<
        { inserted: true } | { inserted: false; reason: 'no-editor' | 'error-state' | 'empty' | 'timeout' | 'closed' | 'changed' | 'source-open' | 'not-separate' | 'read-only' | 'unconfirmed' }>;
}
```

`caret` is a position in the document's text: 0-based line and UTF-16 character, as every
`vscode.Position`, so it can be handed to `document.offsetAt` or compared with a symbol's range
unchanged. It is `undefined` when the selection is in an atom (a source block, an injected
block, the front matter, a badge) or is no caret (Ctrl+A, a gap cursor), while a field of the
properties panel has the focus, when the mapping is
only approximate, and while a change the page has not seen is on its way to it (above).
`selection` (API 2, 4.12.0) is the selection in the same text when it is a non-empty text
selection whose two ends both map exactly (`positions.ts`, `selectionOf`); `selection.active` is
`caret`. It is left out for an empty selection — `caret` says where it is — and wherever `caret`
is `undefined`. The page reports it in the caret's message (`caret { …, selection? }`), and the
host takes it only when its active end is the caret and forgets it with the caret.
`active()` is `undefined` when no Visual Editor has the focus — a text editor has it, or
nothing does — and `onDidChangeActive` fires when another Visual Editor or none takes the focus,
and when the active one's caret or selection changes. The web build exports the same shape; there no editor
is ever active, and `insertBlock` answers `no-editor`.

`host/activeEditor.ts` (`ActiveVisualEditorTracker`) follows every editor's `WebviewPanel`:
the one whose panel is `active` — VS Code's own flag, updated through `onDidChangeViewState` —
is the active editor, until its panel stops being active or is closed; the provider tells it of
each panel as it resolves one. What is exported is the two members, not the tracker. A reader
takes it from `vscode.extensions.getExtension('jackdmf.markdown-extended-pro')` — `exports`,
or what `activate()` resolves with. The extension activates on any Markdown file and on the
Visual Editor itself (`onLanguage:markdown`, `onCustomEditor:…`), so it is active whenever a
Visual Editor can be; a reader that finds it inactive has no Visual Editor to ask about.
`version` is 2 from 4.12.0 and absent before; a reader still tests for the member it calls
(`typeof api.insertBlock === 'function'`), since a number says less than the member itself.

### One file in two Visual Editors

VS Code gives a custom *text* editor as many panels over one file as are asked for — a split,
**Open to the Side**, the open file as a diff's side; `supportsMultipleEditorsPerDocument`
applies only to the other kind of custom editor. Each panel has its page and its session, and
each session is to the others what the text editor beside is: another writer, whose change
reaches its page as a re-sync. What is addressed by uri — a link's reveal, **Sort Footnotes**,
`insertBlock` — goes to one of them (`sessionFor`): the sessions over a uri are kept in the
order they were last active (`followPanel` calls `activated` when a panel becomes the active
editor, from `onDidChangeViewState` — before it tells the tracker, so a reader that answers
`onDidChangeActive` with `insertBlock` at once reaches the editor that just became active), so a
request goes to the one active, else the one active last. A link followed into the file names
the group whose tab shows it (`activeTabGroup.viewColumn`), and the reveal goes to the editor in
that group, which VS Code may not yet have said is active. `insertBlock` requests are chained per
file, not per editor (below). A session closing takes only itself out; through 4.12.0 the second panel's session replaced
the first's, which was then out of reach (`no-editor`) once the second closed (#22).

### Read-only documents

A document VS Code cannot write — a version from git (`git:`), a local-history version,
another extension's virtual document, a file made read-only by `files.readonlyInclude` or by
its permissions with `files.readonlyFromPermissions` — is shown, not edited (#190). The rule is
"where VS Code's own text editor would be read-only", not "not a `file:`": an untitled file
and a file over Remote (SSH, WSL, a container) stay editable.

- **Deciding** (`readOnly.ts`, pure; `host/readOnly.ts`). `readOnlyOf` reads
  `workspace.fs.isWritableFileSystem(scheme)` (`false` for a read-only provider, `undefined`
  where no file system is behind the scheme), `FileStat.permissions & FilePermission.Readonly`,
  and — only on a writable file system — the `files.readonly*` settings as VS Code decides
  them: where `readonlyInclude` matches (relative to the workspace folder, absolute outside one;
  an absolute pattern's drive letter lower-cased), `readonlyExclude` alone decides; elsewhere
  `readonlyFromPermissions` on a file without its owner's write bit. `untitled:` is never read-only; any
  other scheme without a file system is (a content provider), `file:` never for that alone.
  Not learnable by an extension: **Set Active Editor Read-only in Session** — VS Code keeps
  that override to itself. For `git:` the file it is a version of (`workingFileOf`, the git
  extension's `{ path }` query) is statted: **Open file** is offered only when it exists.
- **When.** The session reads it at start, again on `ready` (a page loaded again) and on a
  change to a `files.readonly*` setting (then it posts the document again); `post` waits for the
  answer, so the first `document` already carries `readOnly: { reason, openFile }` — but at most
  `READ_ONLY_WAIT_MS` (1.5 s): a stat on a share gone offline would leave the page blank. What
  the scheme alone says is known at once (`readOnlyOfScheme`) and holds from the start: a
  read-only provider (git's — whose stat runs git —, local history) or a scheme with no file
  system is read-only before the rest is read, **Open file** not yet offered, so an edit or an
  insertion in the wait is refused. Past the wait the last answer holds; only a writable scheme
  (`file:`, Remote) then counts as writable, as a fact that cannot be read counts. An answer
  that comes later is posted with a document of its own when it changes what the page shows.
  `insertBlock` waits as long; closing the session ends the wait (`closed`). A read-only file
  system is not asked to stat the one file.
- **Host.** A read-only session writes nothing: an `edit` is not applied (the page is shown
  the document again when its text differs), `insertBlock` is refused with `read-only`, and the
  page's write requests (code actions, quick fixes, completions, includes, files, images) get
  empty answers; `runAction` is dropped (`answeredLocked`, which the review shares). Other
  extensions' lens and hover commands run: VS Code refuses what they would write. `openFile` opens the working file in the Visual Editor
  — the group of a Visual Editor tab already showing it, else the version's own group — and
  leaves the version's tab open.
- **Page** (`webview/readOnly.ts`). A `PageLock` — the note in full and short, the words said
  once to a screen reader, the refusal, up to three buttons — is set by each `document`. The
  formatting row draws it as its lock (`layoutRow`, `lock-inrow`): the tools give way, the note
  and its buttons stand where they stood, the count and Export stay; no bubble shows. The
  transaction guard in `dispatchTransaction` refuses every change of the document, whatever
  made it and whatever meta it carries (Sort Footnotes carries `PRESERVE_SOURCE_META`); the
  host's documents never pass there — the re-sync applies them with `updateState`.
  `readOnlyPlugin`, first among the plugins, cancels typing, paste, drop and cut before the
  browser makes them, takes Backspace and Delete before a selected block's own handler, and
  Ctrl/Cmd+Z and Y silently. Each refusal is said at the caret. The object bars keep only the verbs that change
  nothing (`READ_ONLY_VERBS`: open a link, an image, a snippet, show in the text editor, go to
  a footnote's text and back, other extensions' lenses); a bar left with none does not show. A
  source block's double click and the properties panel's YAML open nothing; its fields are
  read-only inputs, its add, remove and source buttons hidden (`.mep-read-only`). Ctrl/Cmd+S is
  left to VS Code.
- **Reuse.** The lock is a query over what holds it (`lockOf`): the document's `readOnly` and
  the review mode's state (below, *Showing changes*). Over a read-only document the review's
  note and buttons stand with the read-only refusal, and the read-only note comes back with
  **Hide changes**.

### Finding text

Ctrl/Cmd+F in the page opens the editor's own find line (2B), the second line of the fixed
header under the formatting row; VS Code's find widget does not reach into a webview's
content.

- **What matches** (`find.ts`, pure, imported by the host for its types only). The text is
  read as drawn, not as written: `runsOf` walks the document — a textblock is a *text* run
  with one position per character (a leaf or a note edge is a `\u0000` that no query
  matches, so a hit never spans a note's reference and its text); a source or injected block
  is one *block* run whose text the page reads from its rendered HTML (`atomText` in
  `main.ts`, script, style and template removed, cached; a source block with no rendering is
  its source, as it shows); an admonition's title is a *title* run on the node. The front
  matter is not searched. `foldText` keeps every length, so a match's offsets are positions:
  any `\p{Zs}` is a space, „ “ ” are `"`, ‚ ‘ ’ are `'`, and without Match Case a letter is
  lower-cased when that keeps its length. Hits do not overlap; a block's or a title's hits
  share the node's position and are told apart by their `ordinal` in the run. Every hit is
  kept and counted, however many (`1200 of 1855`; Daniel 2026-12-07), and stepping, F3 and
  a step from the caret reach them all (binary searches over the hits in document order).
- **State** (`webview/find.ts`, `findPlugin`, last among the plugins). The plugin state holds
  the open flag, the query, Match Case, the hits and the current one, and the caret the last
  step started from; metas open, close, set the query or Match Case, step, `refresh` and
  `window`. A change of the document while the line is open does not search: the hits are
  mapped through the transaction (`mappedThrough`; a hit whose text went is dropped, as is an
  atom that went — one written anew the same, as the page does with the block after an
  Enter, keeps its hits: same type, source, rendering and title in the stretch it was mapped
  to), the current one the same occurrence or the next, and the state is `stale`. The hit
  current before the first such change is kept, mapped (`anchor`). The view starts a timer
  on each such change and sends `refresh` once the typing pauses (`REFRESH_MS`, 150 ms),
  which searches again and finds that hit again (`sameOrNext`), not the one standing in for
  it meanwhile; a step drops the anchor, the person's choice standing. A
  step starts from the caret when it moved since the last step, else from the current hit,
  round the end. The query and Match Case live in the module while the page lives; nothing
  goes to `vscode.getState()` or the host.
- **Drawing.** A text hit is inline decorations, one per text node it covers
  (`mep-find-hit`, `mep-find-current`; `mep-find-start` / `mep-find-end` where it goes on
  across a mark's edge, so the pieces read as one box). Up to `DRAW_ALL` (999) hits all are
  drawn; past it, those overlapping the part of the document on screen and 200 on each side,
  and the current one (`drawnRange`): the view reads that part with `posAtCoords` after a
  scroll or a change of size and sends `window` when it leaves what is drawn. A word in a
  source block's or injected content's rendering, or in an admonition's title, is drawn by
  the view (`findFrames.ts`): those are atoms, whose DOM ProseMirror maps no positions into,
  so the word is looked up in that DOM — the hit's `ordinal`-th occurrence of the query in
  the text of its text nodes (scripts, styles, a textarea skipped), indexed once per node and
  query, again when the atom's children were swapped (a source box opened or cancelled) —
  and framed by a box of the same size laid over it in `.mep-find-layer`, a layer of
  the mount's own: the atom's DOM is not changed, its rendering and its round trip stay as
  they are. Only the atoms near the screen are measured, a block's many hits found by
  bisection; where the word is not found (an open source box), the block is framed whole.
  While the line is open a `MutationObserver` on the editor's DOM draws the frames again on
  such a swap, which no transaction tells.
  Style A for all: a frame in the editor's foreground — High Contrast's contrast borders —,
  square, the current solid 2 px, the others dashed 1 px; in the text a border with a
  negative margin as wide, so the text does not move.
- **The line** (`FindBarView`, a `PluginView`) is inserted before the editor's DOM; while
  open, `.mep-find-open` on the mount makes `--mep-head-height` the row and the line, which
  the padding, the sticky source chips and `rowCeiling` (`clearance.ts`) read. It is a
  second sibling between the row and the text. Its buttons never take the focus from a
  pointer press; its tooltips are the row's (`Tooltips`). `focusPlace.ts` reads the line as
  a control (`chromeControl`), so the row shows its lock while the focus is in it. The
  current hit — its word, in an atom too — is brought into view below the header only when
  it is out of view; the mount's one status region (`announceHint`) says the count and the
  hit's context.
- **Keys.** A window capture listener takes Ctrl/Cmd+F, F3 / Shift+F3, on Windows and Linux
  Ctrl+H, on a Mac Cmd+G / Cmd+Shift+G and Cmd+Option+F, before VS Code's webview forwarding
  sees them (as for Ctrl/Cmd+S). In the line, only its own keys (Enter, Shift+Enter, Esc,
  Match Case: Alt+C, on a Mac Cmd+Option+C as in VS Code's find widget, so Option+C still
  types its character) and the field's undo and redo are kept from VS Code — its undo would
  undo the document; every other key goes on to VS Code, so its shortcuts (Ctrl+P, F1,
  Ctrl+W, Ctrl+Tab) work from the field as from its own find widget, and as from a source
  box's textarea. Opening seeds the field as `editor.find.seedSearchStringFromSelection` for
  Markdown says (`findSettings`, posted by `LanguageFeatures` with `completionSettings`):
  `always` the selection or the word at the caret, `selection` only a selection, `never`
  nothing. Esc closes the line in the transaction that puts the caret at the current hit's
  end, nothing selected (after a block's hit: the first text position after the block; after
  a title's, the admonition's text), and gives the text the focus. F3 with the line closed
  opens it and steps from the caret, the focus staying, with the last query — seeded as
  Ctrl/Cmd+F seeds only when there is none, as VS Code's F3.
- **Read-only.** Find changes no document, so it works unchanged under a `PageLock`.
- **Later.** Replace (in the text editor, then in the page), whole word and regular
  expressions.

### Showing changes (review mode)

The button **Show Changes in Visual Editor** in the title bar of a Markdown text diff brings the
Visual Editor over the diff's right side to the front with its changes against the left side
marked (1B). The page is read-only until **Hide changes**.

- **Why in the page, on the documents.** The host parses the left side once, with the
  document's engine, and posts it (`review`); the page compares the two ProseMirror documents
  (`changes.ts`, pure, own Myers in `sequenceDiff.ts`). Compared as source lines, a rewrap would
  be a change and `*` → `_` two characters; on the documents soft breaks are spaces, blank
  lines and wrap widths are attributes classed as *meta*, and a formatting change is the same
  words with other marks. `ATTRIBUTE_CLASSES` names every attribute of the schema, and a test
  fails on one it does not name.
- **Comparing.** A node's children by their visible signature; siblings of one kind are paired
  by how much of their text stayed, a paired paragraph compared word by word, then mark by mark
  inside the words that stayed. A paragraph is shown as removed and added when less than half
  of it stayed, it changed in three or more places and it lost words. Source blocks, code and
  front matter are compared whole, tables cell by cell where their shape is the same.
- **State** (`webview/reviewState.ts`, `reviewPlugin` before `findPlugin`). The base, the
  changes and the current one are plugin state: a document from outside is compared with the
  same base at once, and the reader stays at the change they were at (`mapAcross`). Marks are
  decorations (`webview/review.ts`), what was removed a widget drawn by the page's own schema
  (`removedDom.ts`), the bars a layer of the mount (`changeBars.ts`): the document, the
  serializer, copy, find and export never see any of it.
- **The lock** (`review.ts`, `lockOf`) is #190's `PageLock` with the note `Change 2 of 7`
  (`2/7` below 600 px), ↑ ↓ and **Hide changes**; the transaction guard, the bars and the
  properties are read-only through it. Entering commits an open box and flushes the typing
  still in its delay; a source box holding text not applied refuses it.
- **The way in** (`host/review.ts`). A title button is handed the right side's uri and nothing
  of the left one, so the diff is read off its tab (`diffTabFor`, `TabInputTextDiff`). The left
  side is read as a document, never through `workspace.fs`: the saved version of **Compare with
  Saved** and an untitled file have no file system behind them. `vscode.openWith` finds an open
  Visual Editor only in the group it is told, so the group is looked up (`reviewColumn`: the
  one active last, else the diff's), and `preview: false` keeps the diff's tab. A page still
  being made takes the review as it takes a link's reveal (`pendingReviews`).
- **The session** posts the base behind the document, and again to a page that lost it — loaded
  anew, back from the error state — or whose engine was rebuilt, so both sides always come from
  one engine. `reviewFailed` where the left side cannot be read or parsed.
- **The write gate.** What the page sends while it shows changes writes nothing: `edit` and
  `history` are not applied, requests that would write are answered with nothing
  (`answeredLocked`), `insertBlock` is refused with `read-only`. No command of another
  extension's lens or hover runs either, since one that writes cannot be told from one that
  only goes somewhere; the page says the lock's refusal under the lens. The gate stands from
  `reviewStarted` to `reviewEnded`, judged as a message arrives, not when its turn in the queue
  comes: the page sends its last typing as it enters, and a gate from the moment the review is
  asked for would lose it. Another writer — the text diff's right side, another extension,
  another Visual Editor of the file — is not held up; its change is a document like any other.
- **Keys.** Alt+F5 and Shift+Alt+F5 are keybindings of the manifest, on the context key
  `markdownExtended.visualEditor.reviewing` together with `activeCustomEditorId`: the key
  follows the panel active last and keeps its value while none is. It is set before `review` is
  posted, not with `reviewStarted`: a key pressed as the page first shows its changes would
  still be VS Code's, and a step asked for early queues behind the review. `reviewEnded`
  (refused too) and `reviewFailed` clear it. The page takes neither key —
  VS Code hears a key from a webview only where the page did not prevent it — so they work from
  the find field too. Esc does not leave.
- **Limit.** The button hands over the right side's uri alone. With two text diffs of the same
  right side in front of two groups (`HEAD` and a commit against the working file) and
  `workbench.editor.alwaysShowEditorActions` on, the button of the group without the focus
  shows the changes against the focused group's left side: which group it was pressed in is an
  id no extension can match to a group. The note's hover names the side compared with.
- **No button:** the merge editor and the multi-file diff (other tab inputs, outside
  `isInDiffEditor`), and a file's first commit against its parent, a diff VS Code cannot open:
  there is no version before it.

### Inserting blocks for another extension

The Studienhilfe writes Bible quote blocks where a person works. In the text editor it inserts
a snippet at the caret; in the Visual Editor a `WorkspaceEdit` of its own would be another
writer's change, and that costs three things: the re-sync that shows it is outside the page's
history, so Ctrl+Z would take back the typing before it rather than the block; an edit still in
the page's 250 ms delay is dropped by the document that follows (above); and where the page
reports no caret (a selected source block, a gap cursor) there is no place to write at all. So
the page writes it, as its Insert menu writes any block: `visualEditor.insertBlock(uri,
markdown, { focus })`.

- **Host.** `insertBlockIn` (`session.ts`) finds the session over `uri` — with the file open
  in the Visual Editor twice, the one active, else the one active last (below, "One file in two
  Visual Editors") — else `no-editor`;
  Markdown that is only whitespace is `empty`. Requests for one file are chained (`insertChains`,
  by uri — also across two Visual Editors over it): the next is posted once the one before is
  settled, so it lands in the page's parse of that one (two at once would otherwise race — the
  second edit based on the document before the first parse, and dropped); a page not yet shown
  the document as it stands (another editor's insertion still in the re-sync's delay) is shown it
  before it is asked. The session asks in its queue, behind the edits received before, and does not
  wait there: it posts `insertBlock { requestId, src, focus }` and returns. With `focus` it
  first reveals the panel in its own column (`SessionHost.reveal`, `panel.reveal(panel.viewColumn,
  false)`), which works for an editor in a background tab too. The column is named: without it
  VS Code shows the editor in the active group, and for a custom text editor that is a second
  Visual Editor over the file there, the active text editor pushed aside (4.12.0).
- **Page.** A raw block's source box holding text typed and not yet applied refuses the
  block: `source-open`, nothing committed, nothing written, the box left open with its text
  and the keyboard (`SourceEditor.holdsUnapplied`). The page says so under the box's block — a
  refusal of `hint.ts`, never over the box or its Apply and Cancel, gone as every refusal goes:
  "Block not inserted — this source has changes not applied. Apply them (Ctrl+Enter) or cancel
  (Esc), then insert again." (Cmd+Enter on a Mac). Committed from outside, that text could
  leave a construct open — a code fence typed but not closed — which the host's parse would
  read the block into (the extension hearing `inserted`, undo no longer reaching it); and the
  box, which a commit leaves open, would stand over a block the parse split, whose next
  commit writes the split-off text a second time. The person applies or cancels the box, and
  the caller may ask again. A box opened with nothing typed, and the properties' rows and
  YAML (front matter ends at its closing line, and nothing goes before it), are committed
  first, as a save commits them — their text is a history step before the block's and goes
  in the same edit; the focus leaving a box later commits nothing more. Then
  `insertBlockTransaction` (`toolbar/commands.ts`, the sister of `insertLineTransaction`) puts
  a source block holding the text as given — its line breaks the document's, those at its end
  dropped (`blockSource`) — at `insertionPoint`: after the
  top-level block the selection ends in, never before the first block or the front matter,
  `gap: null` (a blank line before). The block after it keeps its gap — the blank lines the
  file wrote before it, spaces and line ending included — so the file gains lines only; only a
  block that stood tight to the one before gets a blank line (`gap: null`), since after
  arbitrary inserted text a tight line could be read as its lazy continuation. The transaction
  sets that gap itself and carries `PRESERVE_SOURCE_META` (the fidelity plugin would clear the
  gap of any block whose predecessor changed) and `closeHistory`: a history step of its own,
  never merged with typing just before it. After the last line of a file without a final line
  break the block is written without one, so the file still ends so, and the line before it
  gains its line break in the same step — the host's parse gives it that `src` anyway, outside
  the history, so an undo after the parse would otherwise leave the line break behind. The
  page applies the transaction outside its history (below, "Undo after the parse").
  `archiveInsertBlock.test.ts` (gated,
  `MEP_ARCHIVE_ROOT`) inserts a Bible quote block into every file of Daniel's archive at the
  seams that matter and holds that each differs by added lines only, and that one undo gives
  the file's bytes before the host's parse and after it. The page then flushes
  with `reparse` — one edit that carries the pending typing with the block, so no keystroke is
  lost, and says what the host checks before it writes the block (`insert`, `InsertedBlocks`:
  the page's document as JSON, the source block's index in it, and the replacement that gives
  the text without the insertion) — and posts `blockInserted { requestId, inserted, reason? }`
  right behind it. Typing *after* the
  insertion and before the host's parse arrives (a round trip, milliseconds) is dropped by that
  document, as after any reparse (Includes, a source box's commit).
- **The host's check.** Before it writes such an edit, the host parses its text as it will
  post it and asks what the page's re-sync to that parse will replace (`host/insertCheck.ts`,
  `insertionStandsAlone`, on `sharedEnds` — the same shared start and end `resyncTransaction`
  keeps). Only when that is the inserted source block and nothing else — or nothing, the
  block read back as a source block of its kind — is the text written: then undo reaches the
  insertion (below). Otherwise the blocks do not stand on their own in the file: a construct
  left open before their place (a code fence, an HTML comment, a container running to the
  file's end — also one a source box committed earlier left open) reads them into it, or one
  they leave open reads in what follows, and the extension would hear `inserted` while undo no
  longer reached them, the re-sync replacing a range wider than the block (review 2,
  03.11.2026). Then the host writes the edit without them — the typing and box commits in it
  kept —, posts `insertBlockRefused { requestId, reason }` and its parse right behind; the page
  puts back the selection from before the insertion, does not take the keyboard and, for
  `not-separate`, says why at the caret (a refusal of `hint.ts`): "Block not inserted — it
  would not stand on its own here (for example, an open code fence would take it in)." The
  extension hears `not-separate` — only once the text without them is written: an edit dropped
  for another writer's change is `changed`, blocks or not. The page's history holds nothing of
  the refused insertion. A check that cannot run (no engine, a page document or text that
  cannot be read) is `error-state`: the edit is written without the blocks, the typing in it
  kept, and the page says nothing. Only where the blocks cannot be told apart from the rest —
  a `without` that does not fit the text, a page's mistake — is nothing written: the text
  unchecked could be the very insertion the check is for. An
  accepted edit is parsed once: `post` takes the check's parse. `archiveInsertBlock.test.ts`
  holds that the check lets every insertion into the archive through.
- **Back on the host**, `blockInserted` stops the timers as it arrives and is settled in the
  queue behind that edit, so the promise resolves once the edit is applied — or with
  `not-separate` when the check refused the blocks, or with `changed`
  when the edit was dropped because the file changed elsewhere at that moment. A panel closed
  after the answer came does not change that: the queue still applies the edit, and the
  extension hears `inserted`; only a request the page had not answered is `closed`. The
  host's parse of the text (every markdown-it plugin) comes back as the document the edit asked
  for, and the re-sync replaces the source block with what the text is, a quote here.
- **Undo after the parse.** The page inserts the source block outside its history, since the
  host may refuse it. Once the parse shows the blocks replacing it alone (`insertionStandsAlone`,
  as the host checked), the page makes them one step of its history (`takeIntoHistory`): takes
  them out outside it, the blocks on either side given back the `src` and `gap` they had
  before the insertion, and does all of it again as a step of its own. Ctrl+Z takes that step
  — the parsed blocks out, the file's bytes as before, no blank line left before a block that
  stood tight and no line break after a last line that had none — and redo puts it back. A
  refused or dropped insertion leaves nothing for Ctrl+Z. `insertBlock.e2e.test.ts` holds
  this, byte for byte, with and without typing just before — also in a list item or an
  admonition —, in LF and CRLF. Ctrl+Z in the round trip, before the parse shows, takes the
  step before the insertion; into an empty file too, Ctrl+Z gives back the empty file. Where
  typing in the round trip changed a block beside them, the blocks stay outside the history.
- **The caret.** The page keeps the position right after the block, mapped through its own
  changes meanwhile, and once the parse shows maps it through the re-sync and puts the caret
  there (`Selection.near`, forward first — the start of the next block; after the last block,
  the end of the quote), scrolled into view, the history closed so typing next is undone on
  its own; with `focus` the editor takes the keyboard.
- **Waiting, without a clock.** Only the page's word settles a request; host and page do not
  compare times (they may run on different machines — Remote, WSL). With no answer within
  `MAP_TIMEOUT_MS` (2 s) the host withdraws it: `insertBlockCancel { requestId }`. Messages
  arrive in order, so a page that got the request has answered it before it reads the
  withdrawal, and ignores the withdrawal — its answer is on the way and counts, even after the
  2 s. A page that never got the request (loaded again since) answers the withdrawal
  `cancelled` and writes nothing should the request still come: the extension hears
  `timeout`, and nothing was written. Each id is answered once. Only when the page gives no
  word at all within `INSERT_UNCONFIRMED_MS` (30 s) — it is hung — does the host stop waiting,
  with `unconfirmed`: the block may be in the document or not, and the caller must not take it
  as not inserted. The page's other reasons: no document (`error-state`), would not take the
  block (`refused`, also `error-state`), a source box with text not applied (`source-open`);
  the host's, blocks that would not stand alone (`not-separate`), a document VS Code cannot
  write (`read-only`, above: decided before the page is asked). Reasons are added within
  API 2 (`source-open` and `not-separate` after 4.13.0, `read-only` after 4.16.0); a caller reads one it does not know
  as the blocks not written, as every reason but `unconfirmed`.
- **Limit: typing in the round trip.** Typing in the milliseconds between the insertion and
  the host's parse is dropped by that parse (above); where it changed a block the re-sync then
  replaces with the inserted one, the insertion is not made a step of the history either (Ctrl+Z
  does not take it). The check cannot see it: the host has not had that typing.

### Styles

The page loads the preview's cascade — the built-in `markdown.css` and
`highlight.css`, every extension's `markdown.previewStyles` (official, then
third-party), the user's `markdown.styles` — and `styles/editor.css` last, for the
editor chrome only. `<body>` is `markdown-body vscode-body`; VS Code adds the theme
class that theme-aware stylesheets such as Req Explorer's `req-status.css` key on.
The toolbar's samples are drawn inside that body for the same reason (see above).

---

## Testing Strategy

### Test Infrastructure

- **Framework:** Mocha + VS Code Test Runner
- **Mocking:** Sinon for spies, stubs, and mocks
- **Coverage:** 65+ unit tests across 10+ test suites
- **CI/CD Ready:** Tests run via `npm run test:unit`

### Platforms

The suite runs on macOS, Windows and Linux; `npm run test:linux`
(`scripts/test-linux.mjs`, `docker/Dockerfile`) runs it in a Linux container
under xvfb, so no test window takes the focus on the desktop (`test/README.md`). It
has to pass there as on macOS and Windows. The e2e suites drive the editor's page
in headless Chromium, which takes its platform from the machine; where the
platforms differ, the test says so, never leaves it to chance:

- **Keys.** `MOD`, `UNDO` and `editCommand` (`pageHarness.ts`) name the modifier
  and the editing commands per platform. Keys that are one platform's own —
  macOS's Emacs-style deletions Ctrl+D, Ctrl+H, Alt+D — are held as refused on a
  selected source block on macOS, and as no deletion elsewhere, where neither
  ProseMirror's keymap nor the browser deletes with them. A page opened with
  `platform: 'MacIntel'` (`EditorPageOptions`, set before the bundle loads, as ProseMirror
  reads it at module load) holds the refusals on any platform.
- **The pointer.** Headless Chromium on Linux has no pointing device: it reports
  `(hover: none)`, as a touch screen does, and the pairing of a note with its reference
  on hover (`@media (hover: hover)`, `markdown-extended.css`) would not apply. VS Code
  with a mouse is `(hover: hover)` everywhere, so the harness launches Chromium on Linux
  with the blink settings of a mouse (`MOUSE_ARGS`, `pageHarness.ts`; they reach a page
  that navigated, and Puppeteer's `setViewport` would drop them with its touch switch,
  so the harness replaces it there by the metrics override alone) and the margin
  lane's test fails, saying so, should the page report no hover.
- **Fonts.** Linux's fonts run wider than macOS's, and a floating layer (the
  bubble, a menu) covers more of the text beside it. A test that clicks into the
  text closes the layer first, or clicks where none stands, as a person would.

### Test Structure

``` text
test/
└── unit/
    ├── services/
    │   ├── browser/
    │   │   └── browserManager.test.ts    (20 tests)
    │   ├── common/
    │   │   ├── config.test.ts            (15 tests)
    │   │   ├── errorHandler.test.ts      (10 tests)
    │   │   └── extensionContext.test.ts  (10 tests)
    │   └── contributes/
    │       ├── contributorService.test.ts (10 tests)
    │       └── contributesService.test.ts (15 tests)
    └── exporter/
        └── mermaidRenderer.test.ts        (mermaid detection + fallback)
```

### Testing Patterns

#### 1. Singleton Testing

```typescript
afterEach(() => {
    Config._reset();  // Clean up singleton state
});

test('singleton instance', () => {
    const instance1 = Config.instance;
    const instance2 = Config.instance;
    assert.strictEqual(instance1, instance2);
});
```

#### 2. Dependency Injection Testing

```typescript
test('BrowserManager requires context', () => {
    BrowserManager._reset();
    assert.throws(() => {
        BrowserManager.getInstance();
    }, /requires extension context/);
});
```

#### 3. Async Testing

```typescript
test('async file operations', async () => {
    await mkdirsAsync('/path/to/dir');
    const exists = fs.existsSync('/path/to/dir');
    assert.strictEqual(exists, true);
});
```

#### 4. Error Handling Testing

```typescript
test('handles missing browser gracefully', async () => {
    sinon.stub(fs, 'existsSync').returns(false);
    await ErrorHandler.handle(new Error('Browser not found'), {
        operation: 'Export PDF'
    }, ErrorSeverity.Error);
    // Verify error logged, user notified
});
```

---

## Key Design Decisions

### 1. Singleton Pattern for Services

**Decision:** Use explicit singleton pattern with `getInstance()` methods.

**Rationale:**

- ✅ Prevents multiple instances of stateful services
- ✅ Provides global access point without global variables
- ✅ Testable via `_setInstance()` and `_reset()` methods
- ✅ Clear initialization requirements

**Alternative Considered:** Dependency injection container (rejected as over-engineering for this scale).

---

### 2. Async File Operations

**Decision:** Migrate from `fs.*Sync()` to `fs.promises.*`.

**Rationale:**

- ✅ Non-blocking I/O prevents UI freezing
- ✅ Better concurrency for multiple exports
- ✅ Modern Node.js best practices
- ✅ Aligns with async/await patterns

**Implementation:**

```typescript
// Before (blocking)
mkdirsSync(path.dirname(fileName));
fs.writeFileSync(fileName, content);

// After (non-blocking)
await mkdirsAsync(path.dirname(fileName));
await fsPromises.writeFile(fileName, content);
```

**Note:** `existsSync()` retained for validation checks (synchronous by nature).

---

### 3. Error Handler Service

**Decision:** Centralized error handling with contextual information and recovery options.

**Rationale:**

- ✅ Consistent error messages across the extension
- ✅ User-friendly recovery actions
- ✅ Detailed logging for debugging
- ✅ Reduces error handling boilerplate

**Impact:**

- Before: 20+ different error handling patterns
- After: Single consistent pattern with contextual recovery

---

### 4. Plugin Direct Invocation

**Decision:** Plugins directly invoke wrapped plugins instead of calling `md.use()`.

**Rationale:**

- ✅ Prevents double-use pattern errors
- ✅ Follows markdown-it plugin architecture
- ✅ Clearer plugin ownership and responsibility

**Bug Fixed:**

```typescript
// Before (caused TypeError)
export function MarkdownItContainer(md: MarkdownIt) {
    md.use(container, "container", options); // Double-use!
}

// After (correct)
export function MarkdownItContainer(md: MarkdownIt): void {
    container(md, "container", options); // Direct invocation
}
```

---

### 5. Test Infrastructure

**Decision:** Use VS Code Test Runner with Mocha/Sinon.

**Rationale:**

- ✅ Official VS Code testing framework
- ✅ Full VS Code API access in tests
- ✅ Familiar testing patterns (Mocha/Sinon)
- ✅ CI/CD integration support

**Impact:**

- 0 → 65 unit tests
- Full service coverage
- Regression prevention

---

### 6. Mermaid Export Rendering (inline SVG)

**Decision:** Pre-render mermaid diagrams to inline `<svg>` at export time using a separately-bundled mermaid library, executed inside the bundled headless Chromium.

**Problem:** A ` ```mermaid ` block renders in the VS Code preview because the built-in `vscode.mermaid-markdown-features` extension contributes (a) a markdown-it plugin that emits `<pre class="mermaid">…</pre>` and (b) a ~25 MB client-side preview script that draws the SVG. The export reuses the shared markdown-it instance, so it produces the placeholder, but it deliberately excludes that (official) preview script — so diagrams exported as unrendered source. VS Code's bundle exposes no callable render API.

**Rationale:**

- ✅ Output stays small and self-contained — only inline SVG, **no JavaScript and no mermaid library in the exported file**.
- ✅ Uses mermaid's public `mermaid.render()` API (stable, version-controlled) instead of scraping VS Code's private webview bundle (fragile, version-pinned).
- ✅ Reuses the Chromium already required for PDF/PNG export; the browser is launched **only when a document contains a mermaid diagram**.
- ✅ Fails safe: missing browser or an unparseable diagram leaves the original `<pre class="mermaid">` source rather than aborting the export.

**Implementation:**

- `src/services/exporter/mermaidBrowserEntry.ts` is bundled by esbuild as a standalone browser IIFE (`dist/mermaid-browser.js`) exposing `globalThis.__mteMermaid`.
- `src/services/exporter/mermaidRenderer.ts` (`MermaidRenderer`) detects mermaid via `hasMermaid()`, loads the export HTML into Chromium, evals the harness to define the global, swaps each `pre.mermaid` for its rendered SVG, and serializes the DOM back. Both `HtmlExporter` and `PuppeteerExporter` call `MermaidRenderer.instance.process(html)`.

---

### 7. De-duplicated Inlined Preview Assets

**Decision:** De-duplicate contributed preview style/script files by **content**, keeping the **last** occurrence, before inlining them.

**Rationale:**

- ✅ Multiple extensions ship the same asset (e.g. `katex.min.css` from both `vscode.markdown-math` and `markdown-all-in-one`), which was inlined twice as base64 — ~370 KB of duplicated font data per export.
- ✅ `dedupeContributeFiles()` in `contributorService.ts` compares files by a hash of their bytes, so distinct files that merely share a base name (e.g. two different `markdown.css`) are **all** kept — no extension's styling is silently dropped.
- ✅ It keeps the **last** occurrence in place. Later styles win the CSS cascade, so collapsing an earlier identical copy leaves the final appearance unchanged. (v2.7.0 keyed on base name and kept the *first* copy, which dropped distinct same-named stylesheets and flipped the cascade — e.g. blockquote padding regressions in exports with a user CSS attached.)
- ✅ De-duplication is **global** across official and third-party extensions: `partitionDedupedStyleFiles()` concatenates both groups (official → third-party), de-duplicates them together, then sorts survivors back into their group. So an asset shipped by both kinds of extension (e.g. `katex.min.css`) is inlined once, in the later (third-party) position. (v2.7.0 de-duplicated each group separately, so such cross-group duplicates survived.)

---

### 8. Service Access: Composition-Root Singletons + Injected Collaborators

**Decision (v3.0):** Keep one canonical singleton accessor per service, wired at a composition root, and inject collaborators via constructors where it aids testing. Remove the deprecated parallel access shims.

**Rationale:**

- ✅ The extension is activated once; long-lived services (`ExtensionContext`, `Config`, `ContributorService`, `ContributesService`, `BrowserManager`, exporters, `MermaidRenderer`) are naturally singletons. `extension.ts` is the composition root: it initializes `ExtensionContext` and `BrowserManager` with the VS Code context and registers the commands.
- ✅ **Deprecated shims removed** — the parallel `config`, `Contributes`, `Contributors`, and `htmlExporter` exports and their barrel files are gone; call sites use the canonical `Config.instance` / `ContributesService.instance` / etc. One access path, less confusion (finishes the migration tracked in `docs/DEPRECATED_MIGRATION.md`).
- ✅ **Constructor injection where it pays off** — `ContributesService` depends on the `IContributorService` *abstraction* and accepts it via its constructor (defaulting to the shared singleton), so tests inject a fake without static seams (Dependency Inversion).
- ⚖️ **Full DI container intentionally avoided** — rewriting every runtime singleton (exporters/browser/context) into threaded constructor injection would be high-churn and high-risk for the export/preview paths, which lack integration tests, with little practical payoff. The composition-root-singleton pattern is idiomatic for VS Code extensions and is retained deliberately.

---

## Migration Guide

### For Contributors

#### Adding a New Service

1. Create service class with private constructor
2. Implement `getInstance()` static method
3. Add `_reset()` for testing
4. Document with JSDoc
5. Write unit tests
6. Update this document

Example:

```typescript
export class MyService {
    private static _instance?: MyService;
    
    private constructor() {}
    
    static getInstance(): MyService {
        if (!MyService._instance) {
            MyService._instance = new MyService();
        }
        return MyService._instance;
    }
    
    static _reset(): void {
        MyService._instance = undefined;
    }
}
```

#### Adding a New Plugin

1. Create plugin file in `src/plugin/`
2. Export plugin function with JSDoc
3. Register in `src/plugin/plugins.ts`
4. **Never call `md.use()` inside the plugin**
5. Add tests if complex logic
6. Update README with syntax examples

---

## Maintenance

### Code Quality Standards

- **TypeScript strict mode:** Gradually enabled (see `tsconfig.json`)
- **JSDoc coverage:** All public APIs documented
- **Test coverage:** Core services 100% covered
- **Error handling:** All async operations wrapped in try-catch
- **Resource cleanup:** All resources disposed in finally blocks

### Performance Considerations

1. **Singleton services** reduce initialization overhead
2. **Async file operations** prevent UI blocking
3. **Browser caching** avoids redundant downloads
4. **Lazy initialization** defers work until needed

### Security Considerations

1. **File path validation** prevents directory traversal
2. **Custom executable validation** checks file existence
3. **Browser download verification** uses official Puppeteer APIs
4. **User input sanitization** in exports

---

## Future Improvements

### Planned Enhancements

1. **P3: Refactor Large Files**
   - Split `markdownItSidenote.ts` (393 lines)
   - Extract reusable utilities

2. **Enable Strict Mode**
   - Enable `noImplicitAny` gradually
   - Enable `strictNullChecks` gradually
   - Fix type issues incrementally

3. **Expand Test Coverage**
   - Add integration tests
   - Add export end-to-end tests
   - Add plugin tests

4. **Performance Optimization**
   - Cache markdown-it instances
   - Optimize plugin loading
   - Profile export operations

---

## Conclusion

This architecture provides a solid foundation for maintainability, testability, and extensibility. The singleton pattern, async operations, and centralized error handling ensure a robust user experience while keeping the codebase clean and understandable.

For questions or suggestions, please open an issue on GitHub.

---

**Document Version:** 1.0  
**Last Updated:** November 7, 2025  
**Extension Version:** 2.0.0

## Releasing

```bash
npm run release          # checks + lint + tests + .vsix, nothing leaves the machine
npm run release:publish  # the same, then tag and push — GitHub Actions publishes the tag
```

`scripts/release.mjs` checks, in this order: working tree clean · branch not behind
`origin` · the version in `package.json` is committed (not merely on disk) ·
`CHANGELOG.md` has a `## vX.Y.Z` section · that tag does not exist yet. Then lint
and the full test suite run, and the package is built **once**. On macOS the suite runs
in the Linux container (`npm run test:linux`, see test/README.md), so no test window takes
the focus; on Windows and Linux it is `npm test` as before.

Each check comes from a mistake that actually happened. v3.0.2 was first built
from a tree two commits behind the remote, so the Puppeteer `setContent` fix
released in v3.0.1 silently vanished from the artefact; and v3.0.1's version bump
had never been committed — `package.json` said 3.0.0 while the Marketplace served
3.0.1, which is what made building from a stale base so easy.

The Marketplace upload is not done by the script but by GitHub Actions
(`.github/workflows/publish.yml`) using **Trusted Publishing** (OIDC,
`vsce publish --oidc`) — no Personal Access Token exists any more (global Azure
DevOps PATs are retired on 2026-12-01). The local `npm run release` build is
only a smoke test; the file that ships is built again from the tag. Pushing the
tag `vX.Y.Z` starts the workflow, which has three jobs:

1. **build** (`contents: read`, no `id-token`) — checks out the tag, verifies that
   `package.json` says the same version, `npm ci`, lint, `vsce package`, uploads
   `markdown-extended-pro-<version>.vsix` as an artefact. Runs the packages' install
   scripts, which is why it holds no publishing right.
2. **publish** (`environment: marketplace`, `id-token: write`) — waits for an approval.
   Then `npm ci --ignore-scripts` (vsce 4.1.0 from the lockfile, integrity-checked;
   no lifecycle script of any package runs in the job that holds the token),
   downloads the artefact, `vsce publish --oidc --packagePath` — exactly that file.
3. **release** (`contents: write`) — attaches the `.vsix` to a GitHub release.

Actions are pinned by commit SHA (version in the comment). `--oidc` needs
`@vscode/vsce` 4.1.0 or newer (devDependency, pinned exactly) and Node 22+
(`.nvmrc`, `engines`). The tests run in the local guard only (the e2e suite needs a
display).

### One-time setup (Daniel)

The repository is a fork: on GitHub → **Actions** tab, enable workflows if GitHub
asks to.

**GitHub** (Settings of `JackDMF/vscode-markdown-extended`):

1. *Environments* → **New environment** → name `marketplace` →
   *Deployment branches and tags*: **Selected branches and tags** → add a **tag**
   rule `v*` **and a branch rule `master`** (a manual "Run workflow" runs on the
   branch `master`, not on the tag; without the branch rule the publish job is
   rejected) → *Required reviewers*: `JackDMF` (leave *Prevent self-review* off — otherwise the one
   reviewer cannot approve the runs he starts) → Save.
2. *Rules* → *Rulesets* → **New tag ruleset** → target pattern `v*` → enforcement
   Active → restrict creations, updates and deletions (bypass: role **Repository admin** — the personal account is the admin), so that
   only you can create a tag that starts a release. Create it **after** moving the
   `v4.12.0` tag (see below), or give yourself the bypass.

**Marketplace** (<https://marketplace.visualstudio.com/manage> → publisher
`jackdmf` → **Trusted Publishing** → **Create**):

| Field | Value |
|-------|-------|
| Policy name | `GitHub Actions publish` (any label) |
| Repository owner | `JackDMF` |
| Repository | `vscode-markdown-extended` |
| Workflow | `publish.yml` |
| Environment | `marketplace` |

The first successful token exchange activates the policy; revoke it on the same
page if the repository or workflow changes hands.

### Publishing 4.12.0 (the tag has to move)

"Run workflow" with a `tag` input only works for tags that already contain this
workflow's prerequisites (`.nvmrc`, the `@vscode/vsce` devDependency); the build
job stops with a clear message otherwise. `v4.12.0` (c40f1ff) predates them and
4.12.0 never reached the Marketplace, so the tag is moved onto the merge commit.
In this order:

1. Set up the GitHub environment and the Marketplace policy (above).
2. Merge `ci/trusted-publishing` into `master` and push it. Then, once, `npm ci`
   locally so that `release.mjs` uses vsce 4.1.0 instead of the global 3.9.2.
3. Move the tag **before** the tag ruleset is active (or with bypass):
   ```bash
   git tag -f -a v4.12.0 -m "v4.12.0" <merge-commit>
   git push --force origin refs/tags/v4.12.0
   ```
   The tag push starts the run.
4. The run stops at *publish*. Download the artefact `markdown-extended-pro-4.12.0.vsix`
   and compare its file list with the tree (in a checkout of the tag):
   ```bash
   npm ci && npm run package          # dist/ is gitignored
   npx vsce ls --no-dependencies | sort > /tmp/lokal.txt
   unzip -Z1 markdown-extended-pro-4.12.0.vsix | grep '^extension/' \
     | sed 's|^extension/||' | sort > /tmp/artefakt.txt
   diff /tmp/lokal.txt /tmp/artefakt.txt   # ignores [Content_Types].xml, extension.vsixmanifest;
   # expected: README.md/CHANGELOG.md appear as readme.md/changelog.md in the VSIX (vsce renames them)
   ```
5. Approve in the run: "Review deployments" → `marketplace` → Approve.

For later versions `npm run release:publish` does tag and push itself. "Run workflow"
remains for a re-run of a tag that already contains the workflow state.

### Fallback until 2026-12-01

`npm run release:local-publish` publishes the local `.vsix` from the machine with a
valid PAT (`vsce publish --packagePath`, no `--skip-duplicate`) before tagging and
pushing. Reject the Actions run the tag then starts (it would report "already
exists").
