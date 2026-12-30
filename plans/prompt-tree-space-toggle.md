# `/prompts`: Space disables / enables the selected node

## Context
Disabling a node in the `/prompts` tree takes a right-click and a menu pick. The user wants
more keyboard control: click a node, press Space, and it toggles, unless text is being edited.

Clicking a row already selects it and focuses the tree, whose `keydown` handler takes Delete,
F2 and Enter. This adds one more key there.

## Change
**`static/js/prompts.js`**, tree `keydown` handler in `wireEditor` (~line 926):

```js
else if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
  e.preventDefault();                       // or the page scrolls
  if (!e.repeat) toggleDisabled(selectedUid);
}
```

Existing code covers the rest:
- **Editing text or renaming**: Space types a space. Those inputs stop propagation, and the
  handler returns early on `ed.editing`.
- **Enum combo box focused**: it also stops propagation, so Space keeps its native action.
  Clicking elsewhere on the row makes Space toggle.
- **Top-level `<prompt>`**: still can't be disabled. `toggleDisabled` → `setDisabledAt` throws,
  and `attempt` shows "A top-level prompt can't be disabled" in the status line.
- **Selection and focus** survive the redraw, so pressing Space again toggles back.
- **Node under a disabled ancestor**: its own flag toggles, as in the menu, but it stays dimmed.

Holding Space toggles once (`e.repeat`).

## Docs
- `static/js/commands/text.js`: add "Space disables or enables the selected node" to the
  `/prompts` `notes`, which feed `/help`.
- `CLAUDE.md`: mention Space in the Disable / Enable bullet.
- Repo convention: commit this plan as `plans/prompt-tree-space-toggle.md` before implementing,
  then record the outcome in the existing `ADR/prompt-tree-disable-node.md`.

## Verification
- `node --check static/js/prompts.js` (and `commands/text.js`), `./scripts/lint`,
  `npm run test:js`. `setDisabledAt` already has unit tests; the DOM key handler has no test
  harness, so check it in the browser:
  1. Click a leaf, press Space: dimmed and struck through, page doesn't scroll. Again: restored.
  2. Double-click a leaf and type spaces, then the same in F2 rename: spaces are typed, no toggle.
  3. Space on a top-level prompt: status message, no change.
  4. Space with an enum combo box focused: opens the box, no toggle.
  5. Reload: the disabled state was saved.

Release and deploy afterwards with `push-to-portainer`, asking before the Portainer redeploy.
