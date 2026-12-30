# ADR: Selecting several nodes in `/prompts`

## Context
The tree had one selected node, so disabling or moving a group of nodes took one action each.

## Decision
- **Ctrl-click (Cmd on macOS) adds or removes a row.** A plain click selects only that row,
  on release, so a selected group can still be dragged by any of its rows.
- **Every action takes the whole selection**: drag, Ctrl-drag, right-drag (Move / Copy here),
  Space, Delete, cut, copy, Copy text and dropping on the chat box. Acting on one of several
  highlighted rows would be a trap. F2 and Enter need a single node, so they do nothing.
  Paste goes to the row last clicked (`selectedUid`).
- **A right-click or drag on a row outside the selection is about that row alone**
  (`groupOf`). On a selected row, the right-click menu is a short group one.
- **Tree operations take lists of paths** (`moveNodes`, `copyNodesTo`, `removeNodes`,
  `setDisabledAt`) and there are no single-node versions. `outermostPaths` puts them in tree
  order and drops nodes inside another selected one, which travel with it.
- **A drop must be legal for every node**, so prompts and inner nodes can't move together.
- **Space disables all if any is enabled**, otherwise enables all. Top-level prompts, which
  can't be disabled, are skipped.
- **Collapsing a branch deselects what it hides** and selects the branch, so nothing out of
  sight is acted on.
- Copies are inserted in one `insertAt`, so an enum copied with its source points at the
  copied source.

## Consequences
- One group action is one save. There is still no undo, and the Delete key doesn't ask, so it
  now removes the whole group. The menu's Delete does ask.
- No Shift-click ranges.
- The selection logic in `prompts.js` has no unit tests; the operations in `prompt_tree.js` do.
