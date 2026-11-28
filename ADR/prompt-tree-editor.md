# ADR: `/prompts` — XML prompt tree editor

## Context
Structured prompts (a location, a camera angle, a list of shots…) only existed as
flat strings in chat history or macros. `/prompts` gives the user a database of named
prompts whose internal structure they define themselves, stored on the encrypted
output volume alongside the rest of their work.

## Decision
The database is **one XML document**, `IMAGES_DIR/.prompts.xml`:

```xml
<prompts>
  <prompt name="A house in wales">
    <location>A welsh valley with a stormy sky</location>
    <shots><shot>A view of a cottage</shot></shots>
  </prompt>
</prompts>
```

Rules, enforced on both sides (`prompt_store.validate` and
`static/js/prompt_tree.js` — change them together):
- The root's children are all `<prompt name="…">`, each with a non-empty name. `prompt` appears nowhere else.
- Tag names are XML names. The UI lowercases them and turns spaces into `-`.
- **Text only on leaves.** A node with children has no text.
- No attributes besides `<prompt name>` and `disabled="true"` below the top level (see `ADR/prompt-tree-disable-node.md`). The client drops others when it parses; the server rejects them.
- No DOCTYPE or ENTITY declarations, and at most 2 MiB.

### Server (`prompt_store.py`, `app.py`)
- `GET /api/prompts` returns `{xml, revision}`.
- `PUT /api/prompts` takes `{xml, base_revision}` and saves the **whole document**:
  - 200 with `{revision}`;
  - 400 with the validation error;
  - **409** with the current `{xml, revision}` when `base_revision` is stale.
- `revision` is the sha256 of the stored bytes. Writes are atomic (`persistence.atomic_write_text`) and taken under a lock.
- Both routes use `@login_required` and `@requires_output_storage`.
- There is no in-memory cache, for the same lazy-mount reason as `seed_store`.
- `/api/settings-backup` bundles `prompts.xml`. A backup-ZIP restore validates it and replaces the file; an invalid one is skipped.

### Client
- **`prompt_tree.js` is pure and Jest-tested.**
  - It has a small hand-written XML parser (Jest has no DOMParser) and a pretty-printing serialiser.
  - `joinPromptText` builds Copy text: leaf texts depth-first, each given a `.` unless it ends in `. ! ? >`, then joined with spaces.
  - The copy-on-write tree operations (`insertAt`, `removeAt`, `moveNode`, `duplicateAt`, `renameAt`, `setTextAt`) work on index paths.
  - `placementError`, `moveError` and `prepareForTarget` decide what may go where.
  - Nodes carry an editor-only `uid` that is never serialised. It keeps expanded and selected state stable across the copy-on-write operations. Duplicated and pasted nodes get fresh ones (`freshCopy`).
- **`prompts.js` is the DOM.**
  - One module-level tree is shared by every open `/prompts` bubble, so dragging between bubbles is an ordinary move.
  - Every change is saved as a debounced PUT. On a 409 the server copy wins and the editor reports it.
  - A stored document the client can't parse switches the editor to read-only, so the file is never overwritten.
- **Interaction:**
  - Right-click a row for Add…, Duplicate, Copy (XML), Cut, Paste, Copy text, Rename… and Delete. Delete on a subtree asks for a second click ("Confirm delete (N nodes)").
  - Right-click empty space for Add prompt…, Paste and Copy all XML.
  - Double-click a leaf, or press Enter, to edit its text inline: Enter saves, Shift+Enter adds a new line, Esc cancels.
  - F2 renames and Delete deletes.
  - After Add… the new node opens straight into text editing.
- **Paste placement:**
  - Pasted `<prompt>` elements (or a `<prompts>` wrapper) always go to the top level, after the selected node's prompt. Copying a prompt and pasting it therefore duplicates it.
  - Other nodes go in as children of the selected node, or after it as siblings if it is a text leaf.
  - Pasting with nothing selected goes to the top level, where only prompts are accepted.
- **Clipboard over plain HTTP**, the usual way the appliance is reached:
  - Copy uses `copyText`'s `execCommand` fallback.
  - Ctrl+C, Ctrl+X and Ctrl+V on the focused tree go through the `copy`, `cut` and `paste` events, which need no secure context.
  - The menu's Paste uses `clipboard.readText` where it exists and otherwise opens a dialog to paste into, pre-filled with the last in-app Copy or Cut.
- **Drag & drop** uses HTML5 DnD:
  - Where the pointer sits in the target row decides the drop: top quarter goes before it, bottom quarter after, the middle inside.
  - An illegal before/after falls back to inside, and an illegal drop shows no indicator.
  - The drag also carries `text/plain` with the node's joined text, so dropping a node on the chat input inserts the prompt.
- **Menu shell:** `openContextMenu` was extracted from `mediamenu.js`'s media menu. Both menus now share it, along with its positioning and dismissal code.
- **Dialog:** `showTextDialog` is a page-level modal that reuses the i2i dialog card styles.

## Consequences
- **Not chat-session state.** Like macros it is global, so `saveSession`, `newChat` and `/settings-save` are untouched.
- **XML text must be escaped.** A `<lora:x:1>` typed into the editor is stored as `&lt;lora:x:1&gt;`, but externally written XML has to escape it too or it won't parse.
- **The last writer loses on a conflict.** If two tabs edit at once, the second tab's unsaved edit is discarded on the 409 rather than merged.
- **No touch drag.** HTML5 DnD doesn't fire on mobile, the same as `/references`. Right-click works on Android through long-press.
- **No undo.** Cut followed by Paste is the recovery path, and a subtree delete needs the second click.
