# `/prompts` — XML prompt tree editor on the encrypted volume

## Context
Users build prompts with structure: a location, a camera angle, a list of shots. Today they are flat strings in chat or macros. `/prompts` adds a user-defined, arbitrarily deep prompt database. It is modelled as XML: `<prompt name="…">` at the top, any tags below. It renders as a friendly tree in a chat bubble, is edited by right-click, double-click and drag, and is stored on the encrypted output volume (`IMAGES_DIR`).

Decisions already made with the user:
- **Copy text** joins leaf texts as sentences. Each is trimmed and gets a `.` unless it already ends in `.`, `!`, `?` or `>`, so a trailing `<lora:…>` doesn't get one. Results are joined with a space.
- **Menu items:** Add, Duplicate, Copy (XML), Cut, Paste, Copy text, Rename, Delete.
- **Storage:** one dot-prefixed XML file, `IMAGES_DIR/.prompts.xml`, with a `<prompts>` root.
- **Text only on leaves.** A node holds text or children, never both.

Per CLAUDE.md, the first implementation step commits this plan as `plans/prompt-tree-editor.md`. The last step rewrites it as `ADR/prompt-tree-editor.md`.

## Data model & rules (shared by client and server)
```xml
<prompts>
  <prompt name="A house in wales">
    <location>A welsh valley with a stormy sky</location>
    <shots><shot>A view of a cottage</shot><shot>…</shot></shots>
  </prompt>
</prompts>
```
- The root's children are all `<prompt>` elements, each with a non-empty `name`. `prompt` is not allowed below the top level.
- Tag names are XML names (`[A-Za-z_][\w.-]*`). The Add/Rename dialog lowercases them and turns spaces into `-`.
- A node with children has no text. Attributes other than `name` on `<prompt>` are dropped. Comments, PIs and CDATA are flattened into text.
- `<`, `>` and `&` in text are escaped when serialised, so `<lora:x:1>` typed into a node round-trips as `&lt;lora:x:1&gt;`. Externally written XML must escape them as well.

## Server — new `prompt_store.py` (modelled on `seed_store.py`)
- `PROMPTS_FILE = IMAGES_DIR / '.prompts.xml'` goes in `config.py`, next to `SEEDS_FILE` (:168). The dot prefix keeps it out of galleries and archives.
- `load()` returns `(xml_text, revision)`. A missing file gives an empty `<prompts/>`. `revision` is the sha256 of the bytes.
- `validate(xml_text)` returns normalised XML or raises `ValueError`:
  - Refuse `<!DOCTYPE`/`<!ENTITY`, so entity-expansion attacks are impossible.
  - Cap the size at 2 MiB.
  - Parse with `xml.etree.ElementTree` and enforce the rules above.
- `save(xml_text, base_revision)` runs under a `threading.Lock`. It returns a conflict if `base_revision` is not the current one. Otherwise it writes atomically: tmp file plus `os.replace`, the same as `persistence.atomic_write_json:21`, but for text. Add a sibling `atomic_write_text` to `persistence.py` and have `atomic_write_json` use it.
- **No in-memory cache.** Like seed_store, a cache could be filled from the stand-in directory before the lazy mount lands.
- Add `COPY prompt_store.py .` to the Dockerfile (lines 31–53) and an import in `tests/test_imports.py`.

### Routes (`app.py`, next to macros ~:3900)
- `GET /api/prompts` returns `{xml, revision}`.
- `PUT /api/prompts` takes `{xml, base_revision}`:
  - 200 with `{revision}` on success.
  - 400 with the validation message.
  - 409 with `{xml, revision}` (the current copy) on a conflict, for example when two tabs edit at once.
- Both routes use `@login_required` and `@requires_output_storage` (`app.py:142`, `:172`).
- **Settings backup:** `/api/settings-backup` (~:2532) also bundles `prompts.xml`. The restore classifier (~:2585) learns `prompts`, which validates and then replaces the file.

## Client
### `static/js/prompt_tree.js` — pure, DOM-free, Jest-tested
The node shape is `{tag, name?, text, children[]}`.
- `parsePromptXml(str)` is a small hand-written parser, because there is no DOMParser in Jest's node environment. It handles the XML declaration, elements, attributes, self-closing tags, the five standard entities plus numeric character references, comments, CDATA and whitespace. It throws with a position on malformed input.
- `parseFragment(str)` wraps the input in a synthetic root, so several sibling elements can be pasted at once.
- `serialisePromptXml(nodes)` pretty-prints with two-space indentation and puts leaves on one line.
- `joinPromptText(node)` implements the sentence join described above.
- `validateTree(roots)` checks the rules above. Tree operations work on index paths and return new trees: `insertAt`, `removeAt`, `moveNode` (refuses a move into its own subtree), `duplicateAt` (a duplicated prompt's name gets ` (copy)`), `canDrop(src, target, position)`.
- `prepareForTarget(fragmentNodes, target)` normalises a paste:
  - A pasted `<prompts>` wrapper is unwrapped.
  - At the top level, every node must be a `<prompt>`; anything else is refused.
  - Below the top level, a `<prompt>` contributes its children instead of itself.
  - Pasting into a node that has text is refused.

### `static/js/prompts.js` — the editor (imported from `commands.js`)
- **One module-level model shared by every open `/prompts` bubble.** A change re-renders them all through a `prompts-changed` event, and a cleanup handle on each bubble follows the `story.js:24` `_storyCleanup` pattern.
- **Save** is debounced (~400 ms) as `PUT` with the last revision. A 409 reloads the server copy and shows "Prompts changed elsewhere — reloaded". A 400 or 503 shows the message and keeps the local copy, then retries on the next edit.
- **Rendering:**
  - A header with *+ New prompt* and *Paste prompt(s)* buttons.
  - One row per node, indented by depth, with a ▸/▾ toggle for nodes that have children. Prompts start collapsed; expanded state lives in memory.
  - A `<prompt>` row shows its name in bold with the `--font-display` font. Other rows show a tag pill plus the leaf text inline, wrapped or clamped to 2 lines.
  - Theme tokens only (`theme.css`).
- **Double-click a leaf** to edit its text inline in an auto-growing textarea. Ctrl/Cmd+Enter or blur saves; Esc cancels. Double-clicking a node with children shows a hint ("text only on leaf nodes").
- **Right-click a row** to open a menu with: Add child…, Duplicate, Copy, Cut, Paste, Copy text, Rename…, Delete.
  - Right-clicking empty space or the header opens Add prompt… and Paste.
  - Rows that don't apply are disabled. For example, Add child is disabled on a leaf with text.
  - Delete on a node with children takes two clicks: the label changes to *Confirm delete (N nodes)*.
- **Clipboard:**
  - Copy, Cut and Copy text use `copyText` (`mediamenu.js:105`, which falls back for HTTP). Copy and Cut also store the XML in a module-level internal clipboard.
  - Paste tries `navigator.clipboard.readText()`. That only works in a secure context, which this LAN HTTP appliance usually isn't. Otherwise Paste opens a dialog with a textarea, pre-filled from the internal clipboard, so external XML can be pasted with Ctrl+V.
  - The tree container is focusable, and its `paste` event handler accepts Ctrl+V straight onto the selected node, which works over HTTP. Ctrl+C, Ctrl+X and Delete act on the selected (clicked) row.
  - A parse or validation error shows its message and leaves the tree unchanged.
- **Drag & drop** uses HTML5 DnD on rows (`draggable`). The pointer's position in the target row decides the drop:
  - top 25%: before the row;
  - bottom 25%: after the row;
  - middle: into the row as its last child.
  - An indicator line or highlight shows the drop position, and `canDrop` vetoes illegal moves (into its own subtree, a non-prompt at the top level, a prompt below it, into a text leaf).
  - Nodes move between prompts and between open bubbles, since the model is shared.
  - The drag also sets `text/plain` to `joinPromptText(node)`, so dropping a node onto the chat input inserts its prompt text.
  - Touch drag isn't supported, matching `/references`.
- **Dialogs:** add a small exported `showTextDialog({title, label, value, validate})` that returns a Promise of the string or null. It is a fixed-position overlay reusing the `.img-i2i-dialog-card`/`-btn` classes, plus a `.text-dialog` modifier with `position: fixed` (`chat.css:596` is `absolute` inside a wrap). Add, Rename and the Paste fallback use it.

### Shared context-menu shell (refactor, don't copy)
Extract the create, measure, `clampMenuPosition`, dismiss-listener and `row()` logic from `openMediaMenu` (`mediamenu.js:164-275`) into an exported `openContextMenu({title, x, y, rows})` in the same file. `openMediaMenu` then uses it, and so does the tree. It keeps the `.media-menu*` classes and CSS. The tree's `contextmenu` handler calls `preventDefault` and `stopPropagation`. The media menu's document listener only acts on `img`/`video` anyway.

### Command wiring
- `commands.js` `handleSlashCommand`: `if (cmd === '/prompts') { addMessage('user', …); renderPromptsEditor(); return; }`. The editor waits for `/api/storage-status` to report ready, or retries on a 503, showing "🔒 Unlocking encrypted storage…" as `chat.js` does.
- Add a `helpEntries` entry (alphabetical, `commands.js:2723`) and a `SLASH_COMMANDS` entry (`autocomplete.js:5`).
- The prompt database is not chat-session state, so `saveSession`, `newChat` and `/settings-save` don't change. Like macros, it is global and lives on the volume.

## Docs
- Add a CLAUDE.md section, "Prompt tree editor (`/prompts`, `prompts.js`, `prompt_store.py`)", covering the rules, the storage path, the revision/409 behaviour, HTTP clipboard limits and the escaping of `<lora>` in XML text.
- Write the ADR at the end.

## Verification
1. **Jest** (`tests/js/prompt_tree.test.js`, run with `npm run test:js`):
   - parse and serialise round-trip of the example, including entities and `&lt;lora:…&gt;`;
   - malformed XML throws;
   - the `joinPromptText` example gives `"A welsh valley with a stormy sky. Wide angle. A view of a cottage. A view past a chimney stack up into the mist."`;
   - `moveNode` and `canDrop` edge cases;
   - each `prepareForTarget` rule;
   - `duplicateAt` naming.
2. **Python** (`tests/test_prompt_store.py`, plus route tests in the `tests/test_app_routes.py` style, patching `IMAGES_DIR` and `PROMPTS_FILE` in both `app` and `prompt_store`):
   - GET of an empty store;
   - PUT, then GET;
   - 409 on a stale revision;
   - 400 on DOCTYPE, `prompt` nested, text plus children, a bad tag name, a missing name and oversize input;
   - 503 while storage isn't ready;
   - backup includes `prompts.xml` and restore round-trips it.
3. Run `node --check` on every edited or new JS file (the curly-quote pitfall), then `./scripts/test-all`. Its Docker stage may hit the known :5000 clash locally.
4. **Manual, with `docker-compose up --build`:**
   - Build the example via Add and double-click.
   - Drag a `<shot>` into another prompt.
   - Copy a prompt's XML and paste it at the top level, which gives a duplicate.
   - Paste a hand-written XML string through the fallback dialog.
   - Check that Copy text matches.
   - Reload the page and check that everything persists.
   - Edit in two tabs and check for the 409 reload message.
   - Run `/logoff`, log back in and confirm the data is still there, read from the encrypted volume.
