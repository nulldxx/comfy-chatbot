# `/llm-chat`: a conversation with the local LLM

## Context

`/llm` is one-shot: each question stands alone. You want `/llm-chat <system prompt>`, which
opens a conversation that keeps its context and applies the system prompt throughout. The
design must also leave room for tools later, such as the LLM creating images by itself.

The obstacle is the node behind `/llm`, `LocalGGUFGenerate`. It takes one system prompt and
one user prompt per run. So the work spans two repos: this app and `~/Code/local-gguf-llm`.

**Your decisions:** extend the node, `/quit` ends the chat, no images in chat yet.

## Behaviour

- `/llm-chat <system prompt>` opens a chat. With one already open, it starts a new one.
- Bare `/llm-chat` opens one with the workflow's own system prompt. If one is open, it shows
  that chat's system prompt and changes nothing.
- While open, a plain message goes to the LLM (aliases expanded). Slash commands still work.
  `#macro` steps still generate images, because that is what they were written for.
- `/quit` ends the chat, and plain messages generate images again. With no chat open, it says so.
- The header shows `💬 chat`, the button reads **Send**, and the placeholder changes. Chat
  takes precedence over `/t2v` and `/iterations`.
- Pressing Enter on an empty box does nothing in a chat (elsewhere it repeats the last prompt).
- The model and workflow come from `/sequence-llm` and `/llm-workflow`, as for `/llm`.
- The conversation is saved with the session, so reloading and loading the chat resumes it.
  `newChat` clears it.
- A failed or cancelled turn isn't added to the context, so the message can be sent again.
- Dismissing a bubble (✕) only hides it. The model still remembers that turn.

## Design

**The conversation is a list of OpenAI-format messages**, passed unchanged from client to app
to node to `llama-server`:

- **Client state**: `state.llmChat = { system, messages: [{role, content}, …] }`, or null.
- **Request**: `POST /api/llm-chat {system, messages, workflow?, model?, server?, server_os?}`
- **`done` event**: `{ messages: [<everything this turn added>], text }`

**Why this suits tools.** The turn runs in a server-side job, and the client appends whatever
`messages` it gets back without interpreting them. Later, that job can loop: ask, run a tool
call through `_run_generation_core`, add the result, ask again. It would return assistant,
tool and assistant messages with no change to state, saving or the wire format. That work
also needs the node to accept `tools` and return tool calls. None of it is built now.

### 1. Node: `~/Code/local-gguf-llm/__init__.py`

- Add an optional `messages` STRING input holding a JSON array. When set, it replaces
  `prompt`; `system_prompt` is prepended only if the list has no system message. When empty,
  behaviour is unchanged, so existing workflows are unaffected.
- **Context overflow**: when `llama-server` rejects the request with
  `exceed_context_size_error`, drop the oldest exchange (never the system message or newest
  user message), log it and retry. The server does the counting, so no token estimates.
- Update `README.md`.

### 2. Server

- `generation_pipeline.py`: add `GenerationRequest.llm_messages`. `_apply_llm_overrides`
  writes it as JSON to the node holding the prompt, and must now run when either a model or
  messages are set (today it runs only for a model). `prompt` stays the newest user message,
  which is how that node is found.
- **Old-node check**: ComfyUI silently ignores inputs a node doesn't declare, so an outdated
  node would answer with no memory. `ComfyServer.py` gets `get_node_input_names(class_type)`
  beside `get_node_output_types`, caching only a result that includes `messages`. If the
  input is missing, the job fails with "update local-gguf-llm on this server".
- `generation_service.py`: `run_llm_chat_turn(job_id, …)`, run through the existing
  `start_background_job`. It reuses `llm_request`, `collect_text` and
  `_run_generation_core` on the job's own channel, so progress, cancel, auto-purge and the
  idle lock work as they do for `/llm`. It sets the job's `server`, which cancel needs.
- `routes/parsers.py`: `parse_chat_messages` requires a non-empty list of `user`/`assistant`
  entries with string content, ending in a `user` one. Anything else is a 400.
- `routes/generation.py`: `POST /api/llm-chat`. The prompt never leaves the box, so there is
  no profanity check.

### 3. Client

- `commands/llm.js`: split the bubble, progress and cancel code out of `askLlm` so both
  commands share it. Add `/llm-chat`, `/quit` and an exported `sendLlmChat(text)`. A reply is
  added to the chat object the turn started with, so switching chats mid-answer can't mix them.
- `chat.js`: route plain messages in `sendMessage`; add `llmChat` to `doRecordSave` and
  `restoreSession`; update `updateHeaderStatus`. Bubbles already restore through
  `renderLlmReply`.
- `state.js`, `commands.js` (`newChat`), `chat_summary.js`: add, reset and show `llmChat`. It
  is chat content like `videoStory`, not a `SETTINGS` entry.
- `/llm`'s help text points to `/llm-chat`.

### 4. Docs

Commit `plans/llm-chat.md` first. Afterwards write `ADR/llm-chat.md` and a `CLAUDE.md` section.

## Verification

- **Python**: a new `tests/test_llm_chat.py` covers messages reaching the node with and without
  a model, the outdated-node error, the `done` payload, and cancel or failure. Extend
  `test_url_map.py` and `test_request_errors.py`.
- **Jest** (`commands.test.js`): open, reply, second turn sends the full history, failed turn
  leaves history alone, `/quit`, bare `/llm-chat`, `newChat` reset.
- **Node**: run `generate` against a stubbed HTTP session, covering `messages`, the unchanged
  old path and overflow trimming. The overflow error type needs confirming on the real
  `llama-server` that ships with Ollama.
- `./scripts/lint`, `python -m pytest tests`, `npm run test:js`, `node --check` on edited JS.
- **End to end**, once the node is updated on the ComfyUI host: tell it a name, ask for it two
  turns later, check the system prompt still holds, reload and continue, then `/quit` and
  generate an image.

## Rollout

1. Push the node change. You pull it on the ComfyUI host and restart ComfyUI (I'll give the
   exact commands).
2. Release the app with `push-to-portainer`, asking you before the redeploy.

Either order is safe: the new node still serves `/llm`, and the new app reports an old node.

## Not covered

Tools, images in chat, streaming the answer word by word, editing or regenerating a turn, and
recovering an answer if the tab closes while it is being written (same as `/llm`).
