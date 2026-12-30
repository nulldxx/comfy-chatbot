# ADR: Disabling nodes in `/prompts`

## Context
A user wanted to park part of a structured prompt — a shot, a style line — without
deleting it, so it stops reaching the chat when the prompt is copied.

## Decision
- **Right-click → Disable / Enable** on every node except the top-level `<prompt>`s
  (and the empty-space root menu, which has no node). Disabling a `<prompt>` would only
  ever mean "copy nothing", so it isn't offered.
- **Space toggles the selected node** when the tree has focus (clicking a row gives it
  that). While text or a name is being edited, Space types a space; on an enum's combo
  box it opens the list. On a top-level `<prompt>` it only shows why it can't be
  disabled. Holding the key toggles once.
- **Stored as `disabled="true"`** on the element — the only attribute besides
  `<prompt name>`. Both validators changed together: `prompt_store._check_element`
  accepts it below the top level and only with the value `true`; `prompt_tree.js`
  keeps it in `toNode` (dropped on a `<prompt>`, so a pasted one is lenient rather than
  refused) and `checkNode` rejects it at depth 0. The model carries it as
  `disabled: true`, absent meaning enabled; `cloneNode`/`freshCopy` keep it, and
  `setDisabledAt` is the copy-on-write toggle.
- **Left out of Copy and Copy text.** `serialiseNode(node, indent, { omitDisabled })`
  filters disabled children, and `leafTexts` returns nothing for a disabled node, so
  `joinPromptText` — Copy text, and the text a drag onto the chat input carries —
  skips them. A node that is itself disabled, or sits under a disabled ancestor
  (`isEffectivelyDisabled`), has Copy and Copy text greyed out; Ctrl+C reports that
  there is nothing to copy.
- **Lossless everywhere else**: saving, Cut (Ctrl+X too), Duplicate, Copy all XML and the
  settings backup all keep disabled nodes with their flag, so a cut-and-paste move or
  an export loses nothing.
- **Display**: a disabled row and every row beneath it are dimmed and struck through
  (`.ptree-disabled`); the disabled row itself has a tooltip.

## Consequences
- An older client would drop the attribute on load and save it back without it; there is
  only the one client, shipped with the server.
- Externally written XML may use `disabled="true"`; any other value is a 400.
