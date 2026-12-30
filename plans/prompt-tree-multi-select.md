# `/prompts`: select and act on several nodes

## Context
The `/prompts` tree has one selected node, so reorganising a prompt or disabling a group of
nodes is one drag or keypress per node. The user wants Ctrl-click to select several, then to
disable/enable them together, or drag them together (move, or copy with Ctrl held).

## Behaviour
**Selecting**
- **Ctrl-click** (Cmd on macOS) adds or removes a row. A plain click selects just that row.
- Pressing on a row that is already selected keeps the group, so it can be dragged. The group
  collapses to that row only if the press ends as a click.
- Ctrl-dragging a row *outside* the selection copies just that row, as now.
- Collapsing a branch deselects the nodes it hides and selects the branch instead, so nothing
  unseen is ever acted on.

**Acting on the group**

| Action | With several selected |
|---|---|
| Drag / Ctrl-drag | Moves / copies all, landing together in tree order. A badge shows "3 nodes" |
| Space, menu Disable/Enable | If any is enabled, disables all; otherwise enables all. Top-level prompts are skipped, with an error only if nothing else is selected |
| Delete key, Cut, Copy, Copy text, drop on the chat box | All of them, in tree order |
| Right-drag | Move here / Copy here take all; *Reference as enum* is greyed out |
| Right-click on a selected row | Short group menu titled "3 nodes": Copy, Cut, Copy text, Disable/Enable, Delete (with confirm) |
| F2, Enter | Ignored |
| Paste | Goes to the last row clicked |

- If a node and its descendant are both selected, drag, copy, cut and delete use only the
  outer one. Disable applies to each.
- A drop is refused unless it is legal for every node. So a mix of `<prompt>`s and inner nodes
  can't be dragged together: they have no common legal place.
- Each group action is one change and one save.
- As today, the Delete **key** doesn't ask and there is no undo. That now covers the whole group.

Delete, cut and copy go beyond the request, but acting on one of several highlighted rows would
be a trap. Shift-click ranges are not included.

## Implementation

**`static/js/prompt_tree.js`** (pure). Operations take a list of paths; the single-node versions
are replaced, not duplicated:
- `outermostPaths(paths)`: new; tree order, drops duplicates and paths under another in the list.
- `moveError(roots, froms, toParent)`: reuses `isPrefix` per path and `placementError` on the lot.
- `moveNode` → `moveNodes(roots, froms, toParent, index)`: returns `{ roots, paths }`. `index`
  still counts in the pre-move tree, so subtract the moved siblings that sit before it.
- `copyNodeTo` → `copyNodesTo(…)`: one `insertAt` call, so `reconcileIds` keeps enum links
  between nodes copied together.
- `removeAt` → `removeNodes(roots, paths)`: removes last to first, so indices stay valid.
- `setDisabledAt(roots, paths, disabled)`: still throws on a top-level path.
- `countReferences(roots, nodes)`: ignores references from inside any of the removed nodes.

**`static/js/prompts.js`**
- Add a `selectedUids` Set. `selectedUid` stays as the last row clicked (paste, F2, Enter). All
  writes go through one `setSelection(uids, primary)` helper, and `selectedPaths()` skips uids
  that no longer exist (409 reload).
- `renderRow` and `select` highlight from the set. `commit`'s `select` takes a list of paths, so
  the moved, copied or pasted nodes end up selected.
- `click`: Ctrl/Cmd toggles. `dblclick`: ignored with Ctrl/Cmd. Both expand/collapse sites share
  a helper that deselects hidden rows.
- `dragUid` → `dragUids`, `rightPress.uid` → `uids`: the selection if the pressed row is in it,
  else that row. `dropTarget`, `applyDrop` and `openDropMenu` pass lists through.
- `dragstart`: joined text of all nodes, plus a `setDragImage` badge when there are several.
- `toggleDisabled`, `remove`, `nodeXml`, `copyNode` and `onCopy` take uid lists.
- Both `contextmenu` and `startRightPress` keep the group when the row is in it. New
  `openGroupMenu`, sharing the Cut and confirm-Delete rows with `openNodeMenu`.

**`static/css/chat.css`**: the drag badge, using theme tokens. `.ptree-row.selected` already
does the highlighting.

**Docs**: the hint line in `renderPromptsEditor`, `/prompts` `notes` in
`static/js/commands/text.js`, and the `/prompts` section of `CLAUDE.md`. By repo convention,
commit this plan as `plans/prompt-tree-multi-select.md` first, then write
`ADR/prompt-tree-multi-select.md`.

No server or file-format change.

## Verification
- **Unit tests** (`tests/js/prompt_tree.test.js`): port the existing single-node cases, then add:
  siblings moved down and up in one list; nodes from different parents; a drop beside a selected
  row; a parent and child both selected; a drop inside a selected node refused; prompts mixed
  with inner nodes refused; an enum and its source copied together stay linked; removing several
  siblings; group disable; `countReferences` over several nodes.
- `node --check` on the edited files (also check for curly quotes), `./scripts/lint`,
  `npm run test:js`.
- **In the browser** (the DOM code has no test harness):
  1. Ctrl-click three rows, Space twice: all disabled, then all enabled.
  2. Drag the group, then Ctrl-drag it: moved, then copied, in order, and left selected.
  3. Plain click on a selected row: the group collapses to it.
  4. Collapse a branch holding selected rows, press Space: only the branch toggles.
  5. Right-click and right-drag a group; Ctrl+C / X / V; drop a group on the chat box.
  6. Single-node drag, menu, F2, Enter and enum combo boxes work as before.
  7. Reload: the changes were saved.

Release afterwards with `push-to-portainer`, asking before the Portainer redeploy.
