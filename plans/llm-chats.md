# LLM chats beside image chats

## Context

Every chat in the left toolbar is an image chat. The only LLM conversation is `/llm-chat`, a mode inside one: plain text, no media, and an answer is lost if the tab closes. You want LLM chats as their own type, working like ChatGPT, in their own sidebar section, with a search across both types.

**Your decisions**
- `qwen4-unbound` is the default model for LLM chats. `/llm`, `/sequence` and stories keep Gemma 4.
- `/llm-chat` and `/quit` are removed. One-off `/llm` stays in image chats.
- Included: live replies with Stop, formatted replies, automatic titles. Not included: edit and regenerate.
- Sound waits for your own solution. For now a dropped sound gets a "not supported yet" message.

**To check on mordor: video.** Basalt there currently lists only text and image input for all four models, `qwen4-unbound` included. Its docs say Qwen4 reads video if FFmpeg's *shared* libraries are installed beside `basalt.exe` or on `PATH`. They may be missing, or video may only be listed once a model is loaded; `basalt doctor` on mordor says which. The app sends the real clip either way and shows Basalt's own reason if it is refused. I took your answer to mean no still-frame fallback for models that can't read video.

## Behaviour

**Sidebar**
- Search box at the top, then **💬 LLM chats**, then **🖼 Image chats**. Each section collapses (remembered per browser) and has its own ✚. Rows carry their type's icon.
- The collapsed rail shows ☰, 🔍, new LLM chat and new image chat.
- Search covers chat names and message text of both types. All words must match, case ignored. Results stay grouped, with a snippet, and open collapsed sections while searching.
- Rename and delete work as now. Deleting an LLM chat also deletes its attachments.

**In an LLM chat**
- The header has a model picker and an **Instructions** button (the system prompt). Both are saved per chat.
- Pictures and videos can be dropped, pasted or picked with 📎. They wait above the input box with a ✕ each, go with the next message, and stay in context afterwards.
- Replies stream in. **Stop** keeps what was written. If a turn fails, the message and attachments go back in the box.
- An answer finishes and is saved even if you close the tab or switch chat; reopening the chat rejoins it.
- Only `/help` (its own text for LLM chats) and `/server-status` work, and autocomplete offers only those. Other known commands say they belong to image chats. Any other text, including a leading `#` or `/path`, goes to the LLM. Macros, aliases and `/lora` completion are off.
- *Sign out* still works.
- The page still opens on a new image chat.

## Design

**Storage.** An LLM chat is a file in the same `sessions/` folder, so rename, backup and restore keep working:
`{kind: "llm", recordingName, saved_at, settings: {server, model}, system, messages: [{role, content, attachments?: [{kind, url, name}], stopped?}]}`. No `kind` means image.

**The server is the only writer of LLM chats.** This replaces the client-held conversation in `ADR/llm-chat.md`, and is what lets an answer outlive the tab. `doRecordSave` must do nothing in an LLM chat.

**Attachments reuse `/api/upload-reference` and `/references-file/`**: persistent, encrypted, outside the galleries, 100 MB a file. It already accepts sound, which leaves room for your solution.

### Server
- **`llm_chats.py`** (new, Flask-free): load, create and append a turn under `sessions_write_lock`; turn stored messages into Basalt messages.
- **`basalt.py`**
  - `chat`/`_ask` get `on_delta`, plus a reset signal for when old turns are dropped and the answer restarts.
  - A `media_message` beside `user_message` builds `image_url` and `video_url` parts as data URLs.
  - Media beyond 128 MB per request is replaced, oldest first, by a short note. If the model refuses an *earlier* attachment (after a model switch), retry once with notes in place of those.
  - `list_models` also returns `chat_default`, from new `BASALT_CHAT_MODEL` (default `qwen4-unbound`), falling back to the normal default.
- **`generation_service.py`**: `start_llm_chat_turn` becomes a job that
  1. carries `recording_name`, so `rename_and_retarget_session` follows a rename mid-answer;
  2. sends `delta` events about every 100 ms;
  3. saves question and answer together at the end. Stop with some text saves it as `stopped`; a failure saves nothing;
  4. while the name is still `temp-…`, asks for a short title (`reasoning_effort: "none"`), renames the chat and puts the name in `done`. If that fails it uses the question's first words.
- **`routes/llm_chats.py`** (new blueprint): `POST /api/llm-chats/<name>/turn` (409 if one is running) and `PATCH /api/llm-chats/<name>` (instructions, model, server). Both use `@requires_output_storage`. The old `/api/llm-chat` and `parse_chat_messages` go.
- **`persistence.py`, `routes/gallery.py`**
  - `list_sessions` adds `kind` and a message count, and takes a query for `GET /api/chats?q=`.
  - Loading an LLM chat adds `active_job` and its pending question.
  - `delete_session` and its preview include `/references-file/` attachments, keeping any another chat uses.

### Client
- **`llm_chat.js`** (new): open, restore, send, stream, stop, attachment tray, model picker, Instructions.
- **`markdown.js`** (new) with `marked` and `DOMPurify` vendored in `static/js/vendor/` (no build step, no CDN; ESLint ignores the folder). It strips raw HTML and remote images, so a reply can't run scripts or call out, and adds a copy button to code blocks.
- **`state.js`**: `chatKind` (`image` or `llm`); `llmChat` becomes `{system, model}`.
- **`chat.js`**: `sendMessage`, drop, paste, 📎, header status and `restoreSession` branch on `chatKind`. Leaving an LLM chat closes its stream without cancelling the job.
- **`sidebar.js`, `index.html`, `chat.css`**: sections, search and icons, using theme tokens. Attachments join the `/privacy` selector list.
- **Commands**: registry entries gain `llmChat: true` (only `/help` and `/server-status`), checked in the dispatcher, autocomplete and `/help`. *Sign out* bypasses the check. Remove `/llm-chat` and `/quit`, and their row in `chat_summary.js`.

Old image chats with an `/llm-chat` conversation still show its messages; it just can't be continued.

## Order of work

1. Save this plan as `plans/llm-chats.md` and commit it.
2. Server: storage, listing and search, then the turn job and routes.
3. Sidebar, then the LLM chat view, then attachments, formatting and titles.
4. Remove `/llm-chat` and `/quit`.
5. Write `ADR/llm-chats.md`, mark `ADR/llm-chat.md` superseded, and update `CLAUDE.md` and the README.

Deploying is separate: `push-to-portainer`, with your approval before the redeploy.

## Verification

- **Python tests**: turn saved, stopped, failed and renamed mid-answer; 409 on a second turn; titles and name clashes; search; attachment deletion; the media cap; the default model. Add the routes to `tests/test_url_map.py`.
- **JS tests**: command gating, `/help` in both chat types, `sendMessage` routing, no client save in an LLM chat, Markdown sanitising (script, `onerror`, `javascript:` links, remote images).
- `./scripts/lint`, `python -m pytest tests`, `npm run test:js`, and `node --check` on edited JS. The container test clashes with port 5000 on this machine, so CI covers it.
- **In a browser**: run the app locally against a fake streaming Basalt and use headless Chromium to check both sections, search, dropping a picture and a video, Stop, closing the tab mid-answer and reopening, and switching chats mid-answer.
- **Against mordor, with your go-ahead** (it takes the GPU from ComfyUI): one text, one picture and one video question to `qwen4-unbound`.
