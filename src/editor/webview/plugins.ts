import { baseKeymap, chainCommands, splitBlockAs, toggleMark } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { history, redo, undo } from 'prosemirror-history';
import { inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import { liftListItem, sinkListItem, splitListItem } from 'prosemirror-schema-list';
import { Command, Plugin } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { DEFAULT_FENCE } from '../fences';
import { fidelityPlugin } from '../fidelity';
import { REDO_BINDINGS, UNDO_BINDING } from '../keys';
import { emojiKeymap, emojiPlugin } from './emoji';
import { addressPlugin, typedTextPlugin } from './addresses';
import { footnoteIndexPlugin, footnoteInputRules, footnoteKeymap } from './footnotes';
import { currentReadsWikiEmbeds } from '../inlineEngine';
import { editorSchema } from '../schema';
import { hintPlugin } from './hint';
import { markSpacePlugin, typedBesideMark } from './markSpace';
import { noteKeymap, notesPlugin } from './notes';
import { pastedEmphasis } from './pastedEmphasis';
import { sourceBlockHintPlugin, sourceBlockKeymap, sourceBlockPlugin } from './sourceBlock';
import { tableKeymap, tablesPlugins } from './tables';
import { TOOLBAR_ACTIONS } from './toolbar/actions';
import { toggleMarkType } from './toolbar/commands';
import { readUnreadClick } from './unreadClick';
import { wikiEmbedInputRules, wikiEmbedPastePlugin } from './wikiEmbeds';
import { admonitionTitlesPlugin, wrapperKeymap } from './wrappers';

const nodes = editorSchema.nodes;
const marks = editorSchema.marks;

/**
 * Markdown's own block syntax, typed at the start of a line, turns the line into
 * the block — the shortcut a Markdown author already knows.
 */
function markdownInputRules(): Plugin {
    return inputRules({
        rules: [
            textblockTypeInputRule(/^(#{1,6})\s$/, nodes.heading, match => ({ level: match[1].length })),
            wrappingInputRule(/^\s*([-*])\s$/, nodes.bullet_list, match => ({ bullet: match[1] })),
            wrappingInputRule(
                /^(\d+)\.\s$/,
                nodes.ordered_list,
                match => ({ order: Number(match[1]) }),
                (match, node) => node.childCount + (node.attrs.order as number) === Number(match[1]),
            ),
            wrappingInputRule(/^\s*>\s$/, nodes.blockquote),
            textblockTypeInputRule(/^```$/, nodes.code_block, () => ({ params: '', markup: DEFAULT_FENCE })),
        ],
    });
}

/**
 * Enter inside a heading that carries a requirement id or an attribute suffix
 * (`## ID: Title {#anchor}`): the text after the caret becomes a paragraph, not
 * a second heading. The default split copies every attribute to the new half,
 * which would write the id and the anchor twice — the duplicate Req Explorer's
 * checks refuse. At the end of the heading the default already starts a
 * paragraph, and at its start it leaves the heading (with its id) under a new
 * empty paragraph, so only a caret strictly inside the text is taken here.
 * `fidelityPlugin` holds the same line for transactions that do not come from
 * this key.
 */
export const splitRequirementHeading: Command = (state, dispatch) => {
    const { $from } = state.selection;
    const heading = $from.parent;
    if (heading.type !== nodes.heading || (heading.attrs.reqPrefix === null && heading.attrs.attrsSuffix === null)) {
        return false;
    }
    if ($from.parentOffset === 0) {
        return false;
    }
    return splitBlockAs(() => ({ type: nodes.paragraph }))(state, dispatch);
};

/** The row marks' keys (`ToolbarAction.key`), each toggling its mark by type. */
function markBindings(): Record<string, Command> {
    const bindings: Record<string, Command> = {};
    for (const action of TOOLBAR_ACTIONS) {
        if (action.key !== undefined && action.apply.kind === 'mark') {
            const type = marks[action.apply.mark];
            bindings[action.key] = action.apply.markup === null ? toggleMark(type) : toggleMarkType(type, action.apply.markup);
        }
    }
    return bindings;
}

/**
 * What undoes and what redoes in the page: ProseMirror's history by default;
 * the page passes its own (`main.ts`), which decides whether a step is the
 * page's to take back or VS Code's.
 */
export interface HistoryCommands {
    undo: Command;
    redo: Command;
}

const PAGE_HISTORY: HistoryCommands = { undo, redo };

function markdownKeymap(commands: HistoryCommands): Plugin {
    const item = nodes.list_item;
    return keymap({
        // The binding the undo hints name (`keys.ts`): the key a hint offers is this one.
        [UNDO_BINDING]: commands.undo,
        ...Object.fromEntries(REDO_BINDINGS.map(binding => [binding, commands.redo])),
        // Backspace right after an input rule fired gives back what was typed.
        'Backspace': undoInputRule,
        // By mark type, written with the delimiter of the row's mark that names
        // the key when added (`Mod-b` Bold `**`, `Mod-i` Italic `*`, Mod-backtick
        // Code); the toolbar's buttons toggle one delimiter each
        // (toolbar/commands.ts). The binding is the action's `key`, the one
        // its tooltip and `aria-keyshortcuts` name (`actions.ts`).
        ...markBindings(),
        'Enter': chainCommands(splitListItem(item), splitRequirementHeading),
        'Tab': sinkListItem(item),
        'Shift-Tab': liftListItem(item),
    });
}

/**
 * A key acts where the caret is shown, not where ProseMirror last read it.
 *
 * A click moves the DOM caret at once, but ProseMirror takes the new position
 * into its state only when the browser's `selectionchange` event reaches it —
 * a task of its own, which Chromium may run after input it already has queued.
 * On a busy page a key pressed right after the click is then handled against
 * the selection from before it: Enter split the block the caret had left, and
 * the text typed after it went there (the lens suite's "Inserted.Intro.", and
 * text typed into a heading the caret had been in). ProseMirror's `keydown`
 * flushes pending DOM mutations, not a selection change it has not heard of.
 *
 * So before any key handler — `handleDOMEvents` run ahead of every plugin's
 * `handleKeyDown`, the completion list's included — the page tells ProseMirror
 * the selection changed, and ProseMirror reads it by its own rules (a widget's
 * or a node view's selection it ignores stays ignored; an unchanged one is a
 * no-op). Only for a key on the editable text itself, and not while an IME
 * composes: a field inside a node view keeps its own selection.
 */
/**
 * The browser's own undo and redo (`beforeinput` with `historyUndo` or
 * `historyRedo`: a native Edit menu, `execCommand('undo')`) take the same
 * commands as the keys. Before ProseMirror's history plugin, which would
 * undo its own step whatever the page decides.
 */
function historyInput(commands: HistoryCommands): Plugin {
    return new Plugin({
        props: {
            handleDOMEvents: {
                beforeinput(view, event) {
                    const command = event.inputType === 'historyUndo' ? commands.undo : event.inputType === 'historyRedo' ? commands.redo : null;
                    if (command === null || !view.editable) {
                        return false;
                    }
                    event.preventDefault();
                    command(view.state, view.dispatch, view);
                    return true;
                },
            },
        },
    });
}

/**
 * How long ProseMirror waits after a `focus` before it writes the selection of
 * its state into the DOM (`prosemirror-view`'s focus handler).
 */
export const PM_FOCUS_MS = 20;

/** The click ProseMirror has not read yet, read once the press's default action has put the caret. */
function readAfterPress(view: EditorView): void {
    setTimeout(() => {
        if (!view.isDestroyed) {
            readUnreadClick(view);
        }
    }, 0);
}

/**
 * The selection the DOM shows, read before ProseMirror writes its own over it:
 * before a key, and after a press that comes with a focus into the text (#238).
 *
 * A focus sets ProseMirror's timer (`PM_FOCUS_MS`) that writes the selection of
 * its state into the DOM where the two differ. Where a press came with that
 * focus and the browser's `selectionchange` for it comes after the timer (a
 * busy machine), that is the caret from before the click, and the click is
 * gone: from find's line, a menu of a bar, a page without the focus. So the
 * click is read on a timer that runs before it and after the press's default
 * action — whether the focus came in the press's own `mousedown` task, or just
 * before it, the window coming back. A press that came after the focus is
 * read once more on the focus's own timer, which runs right before
 * ProseMirror's: on a busy main thread the press's 0 ms timer may not have
 * come yet when ProseMirror's is due.
 *
 * Only with a press. The focus Tab or the page itself brings finds a DOM
 * selection the browser made up — the text's start — which ProseMirror's timer
 * rightly writes over.
 */
/** Counts the focuses into any view: each one's token (`domSelectionFirst`). */
let focusCount = 0;

export function domSelectionFirst(): Plugin {
    // The views a press is on its way into: from its `mousedown` to the end of that task.
    const pressed = new WeakSet<EditorView>();
    // Per view, the focus whose ProseMirror timer has not run yet — a token, so that a focus,
    // blur and focus again inside the timer are not ended by the first focus's timer.
    const focusing = new WeakMap<EditorView, number>();
    // Per view, the focus a press came after, while that focus's timer was pending.
    const pressedAfter = new WeakMap<EditorView, number>();
    return new Plugin({
        props: {
            handleDOMEvents: {
                keydown(view, event) {
                    if (event.target === view.dom && !event.isComposing && event.keyCode !== 229 && view.hasFocus()) {
                        readUnreadClick(view);
                    }
                    return false;
                },
                mousedown(view) {
                    pressed.add(view);
                    setTimeout(() => pressed.delete(view), 0);
                    const focus = focusing.get(view);
                    if (focus !== undefined) {
                        pressedAfter.set(view, focus);
                        readAfterPress(view);
                    }
                    return false;
                },
                focus(view) {
                    const focus = ++focusCount;
                    focusing.set(view, focus);
                    // Set before ProseMirror's own timer, of the same length: it runs first.
                    setTimeout(() => {
                        if (focusing.get(view) === focus) {
                            focusing.delete(view);
                        }
                        if (pressedAfter.get(view) === focus) {
                            pressedAfter.delete(view);
                            if (!view.isDestroyed) {
                                readUnreadClick(view);
                            }
                        }
                    }, PM_FOCUS_MS);
                    if (pressed.has(view)) {
                        readAfterPress(view);
                    }
                    return false;
                },
            },
        },
    });
}

/**
 * Every plugin the editor state is built with, in the order they must run.
 * `wikiEmbeds` says whether the host's engine reads wiki embeds: the page's
 * definition of it (`currentReadsWikiEmbeds`), unless a test says otherwise.
 * `commands`: what the undo and redo keys run (ProseMirror's history unless
 * the page passes its own). `locked`: whether the page takes no change now.
 */
export function editorPlugins(wikiEmbeds: () => boolean = currentReadsWikiEmbeds, commands: HistoryCommands = PAGE_HISTORY, locked: () => boolean = () => false): Plugin[] {
    const embedInput = wikiEmbedInputRules(wikiEmbeds);
    const pasted = pastedEmphasis();
    return [
        // First: every key below reads the selection the DOM shows.
        domSelectionFirst(),
        // Before every plugin that puts typed text in itself: what is typed is said (an address' end asks for it).
        typedTextPlugin(),
        // Before every rule and key that would replace a selection: a selected source block refuses them
        // (and any transaction that would remove it, `filterTransaction`).
        sourceBlockPlugin(),
        markdownInputRules(),
        // `[^x]` typed, `x` a label the document defines: the reference.
        footnoteInputRules(),
        // `![[name]]` typed: an embed atom, where the engine reads embeds; a plugin of its own,
        // which a note's own text insertion runs and no other rule (`wikiEmbeds.ts`).
        embedInput,
        // Text typed right beside `_x_` or `__x__`: the space the parser needs there. After every rule typed text may fire.
        markSpacePlugin(locked),
        // Ahead of the Markdown keys: Tab, Enter and Backspace mean something else inside a note,
        // Enter and Backspace in an empty paragraph of a container or an admonition,
        // and Tab, Enter and Shift+Enter in a table cell (a sidebar in a cell keeps its own keys).
        // Before the note's keys: an arrow beside an emoji steps over it, wherever it stands.
        emojiKeymap(),
        // Before the note's keys: Backspace and Delete beside a reference, an entry's edge and Enter in one (a reference in a note's text included).
        footnoteKeymap(),
        noteKeymap(),
        wrapperKeymap(),
        tableKeymap(),
        markdownKeymap(commands),
        // Before the joins of `baseKeymap`, which would delete a source block beside the caret in one keystroke.
        sourceBlockKeymap(),
        keymap(baseKeymap),
        historyInput(commands),
        history(),
        dropCursor(),
        gapCursor(),
        hintPlugin(),
        // The footnotes' numbers, counted as the engine counts them, and the views that draw them.
        footnoteIndexPlugin(),
        // After the hint's own update, which clears the previous change's hint.
        sourceBlockHintPlugin(),
        notesPlugin(embedInput, { ...typedBesideMark, owes: (tr, state) => typedBesideMark.owes(tr, state) || pasted.mends(tr) }),
        wikiEmbedPastePlugin(wikiEmbeds, pasted.parses),
        admonitionTitlesPlugin(),
        ...tablesPlugins(),
        // Before the emoji plugin, which reads the document with the addresses followed.
        addressPlugin(),
        // Before the fidelity plugin, which then clears `src` for the whole edit, this plugin's included.
        emojiPlugin(),
        // HTML pasted from outside: its formatting inside a word, written as the parser reads it there. After the hint's plugin, whose view it shows a hint in.
        pasted.plugin,
        fidelityPlugin(),
    ];
}
