# Plan: memory in LLM chats

## Context

Every LLM chat starts from nothing, so Ben has to repeat who he is, what he uses and how he likes
answers. We want a ChatGPT-style memory: a short list of facts that grows from conversations, is
given to the model in later chats, and can be edited.

Decided with Ben:

- It grows **automatically, with a notice and Undo** on the answer.
- It is **on in new chats, with a per-chat off switch**. Existing chats stay off until switched on.
- It holds **facts only**: no search of old chats and no seeding from them.

## Design

### How it grows

- After an answer is saved, and before the chat is named, the turn's job makes one more request to
  the same model: thinking off, output capped. It returns JSON: `add`, `update` and `remove`.
- **The check reads only what the user typed**: this message, the user's previous two for context,
  and the current memories. It never sees answers, web pages or attachments. Otherwise a hostile
  page could plant a memory that affects every later chat. This is also why it isn't a `remember`
  tool offered during the answer.
- The prompt asks for lasting facts and preferences, and to act on "remember…" and "forget…". It
  skips passing tasks, secrets, and sensitive subjects such as health unless asked to remember them.
  It prefers updating an entry to adding a near-duplicate.
- A bad reply, a Basalt error or Stop during the check changes nothing and never costs the answer.
  A stopped answer skips the check.

### How it is used

- `basalt_messages` adds the memories to the system prompt, after the chat's own instructions, which
  win if they conflict. The text says to use them only where relevant, and not to put personal
  details in web searches unless the question needs them.
- All memories are sent each time, so there is a cap: 100 entries of 300 characters. When full, the
  check is told to update or remove instead of adding.

### What the user sees (main page and `/chat`)

- A **🧠 button** beside 🌐, lit when memory is on for this chat. It opens a panel with:
  - a *Use memory in this chat* switch, covering both reading and adding;
  - the list, newest first, each entry editable and deletable;
  - a box to add one by hand, and *Delete all* with a two-step confirm.
- **"🧠 Memory updated"**, folded under an answer, lists what changed, with Undo for each change. It
  isn't saved with the chat; the panel is the lasting record.

## Changes

**Server**

- `comfy_chatbot/memory_store.py` (new, Flask-free): `.memories.json` under `IMAGES_DIR`, so it is
  encrypted. Entries are `{id, text, created, updated}`.
  - Functions: `load`, `add`, `update`, `remove`, `clear`, `replace`, `apply(changes)`.
  - One lock, `atomic_write_json`, and no in-memory cache (the volume mounts late, as with
    `prompt_store.py`). An unreadable file is an error, never treated as empty and overwritten.
- `comfy_chatbot/llm_chats.py`: `memory_request(...)` and `parse_memory_reply(...)`, beside
  `title_request`; `basalt_messages(..., memories=())`. Parsing is strict: unknown ids, over-long
  text and duplicates are dropped.
- `comfy_chatbot/generation_service.py`, `start_llm_chat_turn`: load memories if
  `settings["memory"]`, run the check after `_save_llm_turn`, and put the changes in the `done` event
  as `memory: [{op, id, text, before?}]`. It uses `basalt.chat` inside the existing `llm_session`,
  as the title request does, and skips a chat deleted meanwhile.
- `comfy_chatbot/routes/memories.py` (new blueprint): `GET`, `POST` and `DELETE /api/memories`;
  `PUT` and `DELETE /api/memories/<id>`. All take `@login_required` and `@requires_output_storage`,
  and raise `ApiError`. An optional `was` on the last two gives 409 if the entry has changed since,
  so Undo can't overwrite a later edit.
- `routes/parsers.py`, `parse_llm_chat_settings`: boolean `memory`, false if absent.
- `routes/settings.py`: `memories.json` in the backup ZIP. Restore replaces the list, as for prompts.
- `config.py`: `MEMORIES_FILE` and the two limits. Memory text is never logged.

**Client**

- `static/js/memory.js` (new): the panel, and `memoryNote(changes)` for the answer. Undo uses the
  routes above. All text goes in through `textContent`.
- `static/js/llm_chat.js`: the button, `memory` in `settingsPayload` and `showSavedLlmChat`, and the
  note in `finishReply`.
- `static/js/state.js`: `newLlmChat()`, replacing the literal repeated in `commands.js` and
  `chat_app.js`, with `memory: true`.
- `templates/index.html` and `chat.html`: the same ids in both. `chat.css` and `chat_app.css`: theme
  tokens, 44px touch targets and 16px inputs on the phone.

## Steps

1. Commit this plan to `plans/llm-chat-memory.md`.
2. Store, routes, backup, and their tests.
3. The check and the system prompt, and their tests.
4. Panel, button, note, and JS tests.
5. Tune the check's prompt against the real models (below).
6. Replace the plan with `ADR/llm-chat-memory.md` and add a short CLAUDE.md section.

Releasing is separate: `push-to-portainer`, with Ben's approval before the Portainer update.

## Verification

- **Python**: new `tests/test_memory_store.py`; more in `tests/test_llm_chats.py`, whose fake Basalt
  must tell the check from the title request. Cases: memory off sends and saves nothing; facts reach
  a second chat; the check's request contains no answer or page text; bad JSON, errors and Stop keep
  the answer; the cap; `was` conflicts; backup and restore. Add the routes to
  `tests/test_url_map.py`.
- **JS**: `llm_chat.test.js`, `chat_app.test.js` and a new `memory.test.js`; `node --check` on each
  edited file for curly quotes.
- `./scripts/lint`, `python -m unittest discover tests/`, `npm run test:js`.
- **Real models**: run the app locally against Basalt with `qwen4-unbound` and `gemma4`, using about
  15 sample messages: lasting facts, one-off tasks, a correction, "remember…", "forget…", and pasted
  text containing instructions. Check what is saved and time the added wait. This takes the GPU from
  ComfyUI, so do it while that is idle.
- **Browser**: state a fact, see the note, undo it, state it again, then ask about it in a new chat.
  Repeat with 🧠 off, and at phone width on `/chat`.

## Known limits

- The next question can't be sent until the check finishes. If step 5 shows that is annoying, move
  the check to its own job after the turn.
- Pasted text counts as typed by the user, so instructions inside it could be saved. The notice and
  Undo are the safeguard.
- Deleting a chat doesn't delete what was learned from it.
- `/llm`, sequences and stories don't use memory.
