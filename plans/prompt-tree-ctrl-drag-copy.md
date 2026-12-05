# Plan: Ctrl-drag to copy nodes in `/prompts`

A plain drag moves a node. Holding **Ctrl** (**Option** on macOS, where Ctrl-click is
the context menu) while dropping copies it instead, between prompts, within one, or
between open `/prompts` bubbles. The source is left untouched.

- **Pure op** `copyNodeTo(roots, from, toParent, index)` in `prompt_tree.js`: inserts a
  `freshCopy`, lossless (disabled flags kept). A copied top-level `<prompt>` is renamed
  "… (copy)", as Duplicate does.
- **Same placement rules as a move**: not inside itself, not inside a text leaf,
  `<prompt>` only at the top level.
- **UI** (`prompts.js`): the modifier is read on each `dragover`, so it can be pressed
  or released mid-drag; `dropEffect` shows the copy cursor.
- Update the editor hint, `/help` notes, Jest tests and ADR.
