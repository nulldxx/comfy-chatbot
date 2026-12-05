# ADR: Enum references in `/prompts`

## Context
Snippets in the prompt tree should be reusable as a library: build a node with several
children once, then pick one of them wherever it is needed.

## Decision
- **Right-button drag** a node that has children, drop it, and choose **Reference as
  enum**, Move here, Copy here or Cancel. The new row holds a combo box of the source's
  children. Left drag and Ctrl-drag are unchanged.
- **A live link, by id**: `<shots enum="a1f3" pick="9c2e" />`. `id` is added only to
  the source and to a child once picked, so renames, moves and reorders don't break
  it, and library edits show in every combo box. An enum has no text or children. It
  can't be a top-level `<prompt>`; any node with children, a prompt included, can be
  a source.
- **Ids stay unique** because `insertAt` renames incoming ids that are taken, and moves
  enums inside the same block over to the new ones. Cut then paste keeps the old ids.
- **Dangling links are legal**, so deleting from the library never blocks a save. The
  row shows ⚠, Delete's confirm counts the enums using the node, and the status line
  reports it after any removal.
- **Copy flattens** (`resolveNode`): Copy, Ctrl+C, Copy text and drag-to-chat put the
  picked child where the enum was, drop disabled and broken ones, and strip ids. Enums
  nest. Creating a self-containing enum is refused; a loop made later by moving
  resolves to nothing and shows ⚠. One resolve visits at most 20000 nodes.
- **Right drag is hand-rolled**, because HTML5 drag and drop ignores that button.
  `contextmenu` is swallowed while the button is down (Linux/macOS fire it then) and
  briefly after release (Windows), and a press that didn't move opens the node menu
  from `mouseup`.
- The attribute rules are mirrored in `prompt_store.validate`.

## Consequences
- Copying a prompt and pasting it back gives the picked values, not combo boxes.
  Duplicate, Ctrl-drag, Cut and Copy all XML keep the enums.
- Right drag needs a mouse; there is no touch equivalent.
- The Windows event order was only simulated, not tried on Windows.
