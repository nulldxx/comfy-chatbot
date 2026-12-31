# Web search in LLM chats

## Context

LLM chats answer only from what the model already knows; `ADR/llm-chats.md` lists tools as "not
covered". Basalt's API takes OpenAI-style `tools`, and its docs describe tool-call parsing for both
Qwen4 and Gemma 4, so the model can decide when to search and the app can run the search.

Choices made: **SearXNG, self-hosted**, for results; **a 🌐 switch per chat, off by default**; the
model can **search and read pages**.

## How it works

With 🌐 on, a turn sends two tool definitions. While the model replies with tool calls, the app runs
them, adds the results and asks again. The answer then streams as it does now, with a folded list
under it of every search made and page opened.

- `web_search(query)`: up to 8 results (title, address, snippet) from SearXNG.
- `read_page(url)`: the page's text, cut to 12,000 characters.

## Server changes

**`comfy_chatbot/web_tools.py` (new, Flask-free)**: tool definitions, a per-turn `WebTools` object
that runs calls and records steps, and the fetcher. Standard library plus `requests`; no new package.

- Search **POSTs** to `SEARXNG_URL/search` with `format=json`, keeping queries out of address logs.
- Reading is guarded, since pages and the model's choices are untrusted:
  - `http`/`https` on ports 80/443 only, no credentials in the address;
  - the host is resolved once, refused unless **every** address is public (unwrapping
    IPv4-mapped IPv6), and the connection goes to that checked address, so DNS can't change in
    between. TLS still verifies the host name. Every redirect (max 5) is checked again;
  - HTML and plain text only, 2 MB and 15 s in total, checking for cancel between reads;
  - **only addresses from this chat's search results, its recorded steps or the user's own
    messages can be opened.** Otherwise a hostile page could have the model leak the chat in a
    made-up address. Links found inside pages are therefore not followed.
- Text extraction uses `html.parser`, skipping scripts, styles, navigation and forms.
- A failure becomes an error result for the model to work around, not a failed turn.
- Queries, addresses and page text are never logged (`ADR/private-logs.md`).

**`comfy_chatbot/basalt.py`**

- `_ask` also collects streamed `delta.tool_calls` (joined by `index`), reasoning and finish reason.
- `chat(..., tools=None)` gains the loop: append the assistant's call (with `reasoning_content`) and
  the `role: "tool"` results, call `on_reset` to clear any preamble, ask again. A call cut off by
  `length` is never run. Without `tools` the request is identical to today's.
- After 6 rounds it sends `tool_choice: "none"`, so the model must answer.
- When the context fills, `_drop_oldest` still drops old turns first. If only the current question
  is left, its oldest tool results are replaced by a short note before giving up.

**`generation_service.start_llm_chat_turn`**: builds `WebTools` when the chat has `web` on and
`SEARXNG_URL` is set. Progress reads "Searching for …" / "Reading example.com…". The steps are saved
on the answer as `web: [{kind, query | url, title, error?}]` (stopped answers too) and sent on `done`.
The title request gets no tools.

**`llm_chats.basalt_messages`**: with web on, adds to the system prompt today's date, when to search,
to cite pages as Markdown links, and to treat page text as information, not instructions. Results
from earlier turns are not sent again; the model sees its earlier answers, and can reopen a page.

**Config and parsing**: `SEARXNG_URL` in `config.py` (empty = feature hidden).
`parse_llm_chat_settings` adds a boolean `web` to `settings`, false when absent, so old chats stay off.

## Client changes

- `templates/index.html` and `chat.html`: a 🌐 button (`#llm-web`) in `#llm-controls`, in **both**
  pages as `llm_chat.js` needs, and hidden without `SEARXNG_URL` (passed by `routes/pages.py`).
- `static/js/llm_chat.js`: `state.llmChat.web`, sent by `settingsPayload`, restored by
  `showSavedLlmChat`, toggled through `saveLlmSettings`, lit when on. `finishReply` draws the folded
  steps, on `done`, on reload and in `rejoin`. Titles are escaped; only http(s) becomes a link.
- `commands.js` and `chat_app.js`: new chats start with `web: false`.
- CSS in `chat.css` (theme tokens) and `chat_app.css` (44px target).

## SearXNG container

- `packaging/searxng/settings.yml`: `use_default_settings: true`, `search.formats: [html, json]`,
  limiter off as it is private.
- `docker-compose.yml` example: a `searxng` service with **no published port**, secret from the
  environment, `logging: driver: none` and its cache on `tmpfs`, so queries never reach the plain
  disk; `SEARXNG_URL=http://searxng:8080` on the app.
- Live: the same service in `~/dot-files/docker-compose/comfy-chatbot.yml`, and `settings.yml` copied
  to the prod host. **I will ask before touching the prod server**, and again before the redeploy.

## Order of work

1. Commit this plan as `plans/llm-web-search.md`.
2. **Check the risky assumption first**: one real `tools` request to Basalt on the GPU host with
   `qwen4-unbound`, replaying a tool result. The docs don't show the exact streamed chunks, and
   "unbound" is a modified model that may call tools less reliably. If it fails, I stop and report.
3. Build `web_tools.py`, the `basalt.py` loop, the turn, then the client.
4. Write `ADR/llm-web-search.md`; update `CLAUDE.md`, the README and the "not covered" line in
   `ADR/llm-chats.md`.

## Verification

- **`tests/test_web_tools.py`**: private, loopback, link-local and mapped addresses refused, also via
  redirect; unknown addresses refused; size, type and time limits; extraction; SearXNG errors.
- **`tests/test_basalt.py`**: calls split across chunks, several calls at once, the round limit, a
  truncated call not run, context overflow with tool results, cancel mid-tool, unchanged request
  without tools.
- **`tests/test_llm_chats.py`** and **`tests/js/llm_chat.test.js`**: `web` saved and off by default,
  steps saved and drawn after reload, stop during a search, button hidden when unconfigured.
- `./scripts/lint`, `python -m pytest tests`, `npm run test:js`, `node --check` on edited JS. The
  container test clashes with port 5000 on this machine, so CI covers it.
- **End to end**, with the app and SearXNG running locally: ask about something recent with 🌐 on and
  see the steps and links; ask with it off and see no request reach SearXNG; follow up on a source;
  press Stop mid-search; repeat on `/chat`.

## Limits to know about

- With 🌐 on, the model's search words reach public search engines, and sites it opens see your IP
  address.
- Search engines sometimes block SearXNG; the model is then told the search failed.
- Each round is another model request, so searched answers are slower.
- No PDFs or pages that need JavaScript. `/llm`, sequences and stories don't get the tools.
