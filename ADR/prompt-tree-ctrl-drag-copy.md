# ADR: Ctrl-drag to copy nodes in `/prompts`

## Context
Dragging a node only moved it. Reusing part of one prompt in another took Copy, then
Paste.

## Decision
- **Ctrl-drag copies**; a plain drag still moves. **Alt** counts too, because it is
  Option on macOS, where Ctrl-click opens the context menu.
- The modifier is read on each `dragover` (which sets `dropEffect`, hence the cursor)
  and again on `drop`, so it can be pressed or released mid-drag.
- `copyNodesTo` (then `copyNodeTo`) in `prompt_tree.js` is the pure operation. It shares `moveError`, so a
  copy is legal exactly where a move is: never inside itself or a text leaf, and
  `<prompt>` only at the top level.
- The copy is lossless (disabled flags kept) and gets fresh uids. A copied prompt is
  renamed "… (copy)", as Duplicate does.

## Consequences
- Works within a prompt, between prompts and between `/prompts` bubbles in one page
  (they share a tree). Not between browser tabs.
