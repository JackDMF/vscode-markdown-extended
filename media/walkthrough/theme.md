## Themes & custom styling

**Export appearance**

- `markdownExtended.export.theme` — `light` (default), `dark`, or `auto` (follow your active VS Code theme).
- `markdownExtended.export.defaultStyles` — a built-in, accessible base stylesheet, applied **only when you haven't set your own** `markdown.styles` — unless you set it to `"always"`, which puts it in a cascade layer under your `markdown.styles`, so your rules win whatever their specificity.
- `markdown.styles` (built-in VS Code setting) — point it at your own CSS to fully control exports. A local file is inlined into every export; an `https://` URL is linked instead, so the export then needs that URL to be reachable.

**Editor highlighting**

Two bundled color themes highlight the extended syntax as you type. Press <kbd>Ctrl/Cmd+K</kbd> <kbd>Ctrl/Cmd+T</kbd> and choose **Markdown Extended Light** or **Markdown Extended Dark**.

**Finding settings**

All settings are grouped under **pdf**, **image**, **export**, **plugins**, and **toc** — search "Markdown Extended" in Settings.
