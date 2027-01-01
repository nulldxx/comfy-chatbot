# Tools in LLM chats ask permission on first use

## Context

Web access in an LLM chat is a 🌐 switch in the header. Issues #31–#39 add more abilities, and one
icon each won't scale, least of all on the phone page. Instead, every ability is offered to the
model, and **the first time it wants to use one in a chat, the chat asks**. A yes is saved with the
chat for its life. The 🌐 button goes. The 🧠 button (taken to be the "thinking icon", as it is the
only such button) stays.

Decisions made:
- **Per ability, not per tool**: "web" covers `web_search` and `read_page`.
- **"Don't allow" lasts for this answer only.** A later question may ask again.
- **No reply in 5 minutes counts as no.** The wait holds the LLM's GPU session and, as a running
  job, suspends the idle lock.

## Behaviour

The model calls a tool → a card appears in the answer being written:

> 🌐 **Search the web?** "greyhound rescue near Leeds"
> Searches go to public search engines, and pages it reads see your address. Applies to the rest of this chat.
> [Allow in this chat] [Don't allow]

- Showing the actual query or page address matters: the words leaving the box are the risk.
- Allow: the call runs, and the ability isn't asked about again in this chat.
- Don't allow or timeout: the model is told and answers without it. Further calls to that ability in
  the same answer are refused without asking.
- Stop works while the card is up. A reload, a second tab or the phone returning shows the card
  again if it is still open; an answer given on one page removes it from the others.

## Server

**`comfy_chatbot/tool_permissions.py` (new, Flask-free)**
- `GatedTools(tools, allowed, ask)` wraps a tool set and has the same `definitions` / `run` that
  `basalt.chat(tools=…)` expects, so `basalt.chat` is unchanged. `run` checks the ability, calls
  `ask` if needed, and keeps this answer's refusals. Unknown tools and malformed arguments go
  straight to the wrapped set, which already answers with an error, so they never raise a card.
- One `GatedTools` lasts the whole turn, so a retry inside the turn doesn't ask twice.

**`web_tools.py`**: `WebTools` gains `ability = "web"` and `permission(name, arguments)`, giving the
card's `{title, detail, note}`, or None if the call isn't valid. An address `read_page` would refuse
also gives None.

**`generation_service.py`**
- `start_llm_chat_turn` offers `WebTools` whenever `web_tools.available()`, wrapped in `GatedTools`.
- `_ask_permission(job_id, ability, card, emit)` stores a pending request (`id`, event, decision) on
  the job, sends a `permission` event, and waits in short steps, checking the job's cancel event
  (`JobCancelled`), up to `TOOL_PERMISSION_TIMEOUT` (300 s, a constant in `config.py`). It always
  ends by sending `permission_closed {id, allowed}`, so a replayed stream draws no stale card.
- `answer_permission(job_id, request_id, allow)`: first answer wins, under `jobs_lock`.
- On a yes, save at once if the chat has a file, under `jobs_lock` like `_save_llm_turn`, so a rename
  can't come between. A new chat's goes in with its first answer.
- **New fallback**: until now only chats with 🌐 on sent tool definitions. If Basalt refuses the
  request (`RefusedError`), and still refuses without older media, and no tool has run, ask once
  more without tools. A model that can't use tools then still answers.

**`llm_chats.py`**
- The chat document gains top-level `allowed: ["web"]`. It is **not** in `settings`, which each page
  sends whole: a stale tab could otherwise undo or forge a permission. Only the server writes it.
- `load()` turns an old chat's `settings.web: true` into `allowed: ["web"]` and drops the key, so
  chats with 🌐 on aren't asked again. It must happen there, as `update_settings` replaces `settings`
  before the turn reads the document.
- `allow(name, ability)`, and `append_turn(…, allowed=…)`, which adds to what is there.
- `_web_instructions()` tells the model to just call the tool, not ask in prose: the app asks.

**Routes**: `POST /api/tool-permission/<job_id>` `{id, allow}` in `routes/llm_chats.py`; 400 for a
bad body, 404 for an unknown job, 409 if it is no longer open. Add it to `CHAT_ENDPOINTS`
(`routes/decorators.py`), or the phone gets a 403, and to `tests/test_url_map.py`.
`parse_llm_chat_settings` drops `web`; a cached page that still sends it is ignored.

## Client

- **`llm_chat.js`**: handle `permission` and `permission_closed` in `watch()`. Draw the card inside
  the reply bubble with `textContent` only, since the query is model text. Remove it when `watch()`
  restarts, and in `finishReply`, `takeBack` and Stop. Buttons are disabled while sending; a 409
  just removes the card, any other failure re-enables them and shows the error.
- Remove `webBtn`, `llmChat.web` and the `web` in `settingsPayload()`, and from `newLlmChat()` in
  `state.js` if it is there. `webSteps` under answers stays.
- **`index.html`, `chat.html`**: remove `#llm-web`, and `web_search` from `routes/pages.py`.
- **`chat.css`, `chat_app.css`**: remove `#llm-web` rules; add `.llm-permission`, theme tokens only,
  with 44px buttons on the phone page.

## Consequences to record

- Every LLM chat now carries the web tools and their instructions when `SEARXNG_URL` is set: a
  little more context, and models may reach for the web more often.
- A yes can't be withdrawn within a chat, as requested; start a new chat.
- If a new chat's first answer fails after a yes, nothing was saved, so it asks again.

## Documents and issues

- Commit this plan as `plans/llm-tool-permissions.md` first. Afterwards write
  `ADR/llm-tool-permissions.md`, amend `ADR/llm-web-search.md` (the 🌐 switch), and update the web
  search section of `CLAUDE.md`, with how a new ability declares `ability` and `permission`.
- Comment on #31 (the gate exists; combining several sets is still to do) and #34 (the "switch per
  chat" question is settled; its rule against mixing with web access would be enforced in the gate).

Out of scope: #31's combined tool sets, and any new tool.

## Verification

- **`tests/test_tool_permissions.py`**: asks once per ability; a no lasts one answer; invalid calls
  don't ask.
- **`tests/test_llm_chats.py`**: allow → saved, and the next turn doesn't ask; deny → answered, not
  saved; timeout (patched short); Stop while waiting; a second answer gets 409; old `settings.web`
  carried over, including after a PATCH; no tools without `SEARXNG_URL`; the no-tools fallback.
  Replace the tests that set `web=True` and the hidden-switch test.
- **`tests/js/llm_chat.test.js`**: card drawn, answered, closed from elsewhere, and redrawn on
  replay. Update payload expectations that include `web`.
- `tests/test_url_map.py`, and the phone login reaching the new route.
- Run `./scripts/lint`, `python -m pytest tests/`, `npm run test:js`, and `node --check` on the
  edited JS (curly quotes).
- **With real models**: run the app against Basalt with Qwen4 and Gemma 4. Ask something recent:
  check the card, then allow, deny and reload while it is up, on both pages. Ask something ordinary
  and check it doesn't reach for the web. Check what Basalt does for a model without tool support.
- Deploying is separate, through `push-to-portainer`, with confirmation before the Portainer update.
