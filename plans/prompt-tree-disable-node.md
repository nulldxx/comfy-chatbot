# Plan: Disable nodes in the `/prompts` tree

Add **Disable / Enable** to the right-click menu of every node below the top level
(not `<prompt>`, not the `<prompts>` root). A disabled node stays in the database but
is left out of **Copy** (XML) and **Copy text**.

- **Storage**: `disabled="true"` attribute on the element. The one allowed attribute
  besides `<prompt name>`; only below the top level, only the value `true`.
  `prompt_store.validate` and `prompt_tree.js` (parser, `checkNode`, serialiser)
  change together.
- **Model**: nodes gain `disabled: true` (absent = enabled); carried by `cloneNode` /
  `freshCopy`; new pure op `setDisabledAt`.
- **Copy**: `serialiseNode(node, indent, { omitDisabled: true })` drops disabled
  subtrees; `leafTexts`/`joinPromptText` skip them (so drag-to-chat text too).
  Copying a node that is itself disabled (or under a disabled ancestor) is greyed out.
- **Lossless paths keep them**: Cut, Duplicate, Copy all XML, saving, backups.
- **UI**: disabled rows (and their descendants) render dimmed and struck through.
- Tests: Jest for parse/serialise/text/op; pytest for validation.
