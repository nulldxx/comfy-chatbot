# Plan: enum references in `/prompts`

## Context
XML snippets in the prompt tree should work as a library. Right-drag a node that has
children somewhere else, choose **Reference as enum**, and a combo box appears there
listing those children. Picking one applies it at that spot. It is feasible, and needs no
new server routes.

Decided with the user:
- **Copy / Copy text** put just the picked child in place of the combo box.
- The right-drag drop menu offers **Reference as enum, Move here, Copy here, Cancel**.
- The link is **live**: library edits show up in every combo box.

## Stored format
```xml
<shots id="a1f3">
  <shot id="9c2e">A view of a cottage</shot>
  <shot>A close-up of the door</shot>
</shots>
...
<shots enum="a1f3" pick="9c2e" />
```
- `id` is allowed on any node, matches `[A-Za-z0-9_-]{1,32}` and is unique in the
  document. It is only assigned when needed (on the source, and on a child when picked),
  so renames, moves and reorders don't break links.
- `enum` + `pick` are allowed only below the top level, on a node with no text and no
  children. The new node takes the source's tag. If the source is a `<prompt>`, the tag
  comes from its name, else `enum`.
- A dangling `enum` or `pick` stays valid, so deleting from the library never blocks a
  save. The row shows ⚠ and Copy leaves it out.

## Changes

### `static/js/prompt_tree.js` (pure model)
- `toNode`, `serialiseNode`, `cloneNode`, `freshCopy`: carry `id`, `enum`, `pick`.
- `checkNode` / `parsePromptDocument`: the rules above.
- `placementError`, `setTextAt`: an enum node takes no children or text.
- `insertAt`: reconcile ids. An incoming id that already exists gets a new one, and
  `enum`/`pick` inside the inserted nodes are remapped. So Duplicate, Ctrl-drag and paste
  never create duplicates, links within a copied block follow the copy, and Cut → Paste
  keeps links.
- New `findById`, `referenceEnum(roots, from, toParent, index)` (picks the first enabled
  child), `setEnumPick(roots, path, childIndex)`, `countReferences(roots, node)`.
- New `resolveNode(roots, node)`: a copy with disabled nodes dropped, each enum replaced
  by its resolved picked child, and ids stripped. Enums nest. A visited set stops cycles,
  and a node budget stops runaway fan-out.
- `joinPromptText` runs on the resolved node, so it takes `roots`.
- Refuse to create an enum that would contain itself (target inside the source, directly
  or through other enums).

### `static/js/prompts.js` (DOM)
- **Right-drag**: HTML5 drag and drop ignores the right button, so track
  `mousedown(button 2)` → `mousemove` (5px threshold) → `mouseup` by hand. Reuse
  `dropTarget` (pass the uid in), `dropPlacement` and the `ptree-drop-*` marks. On drop,
  open `openContextMenu` (`mediamenu.js`) with the four choices. Escape or window blur
  cancels.
- Linux and macOS fire `contextmenu` on mouse **down**, Windows on mouse **up**. So while
  a right press is tracked, swallow that event, and open the ordinary node menu from
  `mouseup` if the pointer didn't move. The keyboard menu key, long-press and
  Shift+right-click behave as now.
- **Enum row**: tag, ⛓ marker and a `<select>` of the source's children, labelled by
  text preview (with the tag where it differs). Disabled children are greyed out. A
  missing source or pick, or a cycle, shows ⚠. The select's mouse and key events must not
  start a row drag or trigger Delete/Enter.
- **Node menu**: Copy and Copy text go through `resolveNode`. Add… is disabled on enum
  rows. Add **Go to source**. The Delete confirm says when enums point into the subtree;
  the Delete key reports it in the status line.
- Text edit, double-click and paste onto an enum row treat it as a leaf (paste lands as a
  sibling).
- Drag-to-chat `text/plain` and Ctrl+C use the resolved node. Update the header hint.

### Other
- `prompt_store.py`: the same attribute and uniqueness rules in `validate` /
  `_check_element`. Backup and restore already go through it.
- `static/css/chat.css`: style the select and the ⚠ state with theme tokens.
- `CLAUDE.md` prompt tree section. Commit this plan to `plans/prompt-tree-enum-references.md`
  before implementing, then rewrite it as `ADR/prompt-tree-enum-references.md`.

## Behaviour to note
Copy flattens: copying a prompt and pasting it back gives the picked values, not combo
boxes. Duplicate, Ctrl-drag, Cut and Copy all XML keep the enums.

## Verification
- `tests/js/prompt_tree.test.js`: round-trip, validation, id reconciliation, resolve
  (nested, dangling, disabled, cycle), `referenceEnum`, `setEnumPick`.
- `tests/test_prompt_store.py`: accepted and rejected attributes, duplicate ids.
- `npm run test:js`, `./scripts/lint`, `./scripts/test-all` (the container test is known to
  clash on port 5000 here), and `node --check static/js/prompts.js`.
- In a browser against a local run: right-drag shows the menu; a plain right-click still
  opens the node menu; pick, reload and confirm it persisted; edit the library and see the
  combo update; Copy text gives the pick. Right-click event order on Windows can't be
  checked from this Linux box, so you should try it there.
