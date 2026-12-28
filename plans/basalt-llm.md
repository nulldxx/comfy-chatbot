# Move `/llm` and `/llm-chat` to Basalt

## Context

Local LLMs currently run *inside* ComfyUI, through an `llm/` workflow and the `LocalGGUFGenerate`
node. Mordor now has better-optimised models served by [Basalt](https://github.com/jesdga95/basalt)
(OpenAI-compatible API, port 8080), and ComfyTray can start and stop it at `/api/basalt/*`.

Decisions made with the user:
- **Scope**: `/llm`, `/llm-chat`, `/sequence`, `/video-sequence` and `/video-story` all move to
  Basalt. The ComfyUI LLM route is removed. Grok stays, for sequences and stories only.
- **GPU switching is automatic both ways.** Starting Basalt stops ComfyUI, and vice versa. A busy
  ComfyUI is never interrupted: the LLM request fails with a clear message.
- **The bare `/llm` picker** shows a remembered model list and a *Start Basalt* button when it's down.

Facts the design relies on (Basalt v0.11.0 docs and source, ComfyTray source):
- `/health` returning 200 doesn't mean loaded, but requests wait for a load or a model swap, so we
  only need the port answering. An idle Basalt has unloaded its model and reloads on request.
- With several models configured, a request that names none is a 404.
- Streams send a keep-alive every 10 s while waiting. Errors can arrive inside the stream.
- Remote clients must send images as `data:` URLs, and the model needs `vision` enabled.
- `max_tokens: 0` means the rest of the context. An over-long conversation is a 400.

## Server changes

**New `comfy_chatbot/basalt.py`** (no Flask):
- `list_models(host)`: `GET /v1/models`; saves names per host to
  `COMFY_WORKFLOW_DIR/.basalt-models.json` (atomic write) and falls back to that file when down.
  Returns `{models, default, running}`; the default is the loaded model, else the first.
- `chat(host, model, messages, cancel_event, on_progress)`: streamed `/v1/chat/completions`.
  Collects `content`, ignores `reasoning_content` (progress reads "Thinking…"), checks cancel on
  every line including keep-alives, raises on HTTP and in-stream errors. Sends `max_tokens: 0`, so
  thinking can't truncate a sequence's JSON.
- When the context is exceeded, drops the oldest turns (keeping system and the new question) and
  retries. The old node did this, so `/llm-chat` keeps its behaviour.

**New `comfy_chatbot/gpu_engine.py`**, the switching rules, with a per-host lock and a count of
active LLM requests:
- `ensure_basalt(host, job_id, …)`: returns at once if Basalt answers. Otherwise refuses if ComfyUI's
  `/queue` has anything running or pending, or another unfinished image/video job in our job table
  uses that host. Then starts it via the tray and polls until it answers.
- `ensure_comfy(address, …)`: returns at once if ComfyUI answers. Otherwise, only if the tray says
  Basalt is running, waits for active LLM requests to finish, starts ComfyUI and polls. If neither
  engine is up, nothing changes from today.
- Both honour cancel and emit progress ("Starting Basalt, this stops ComfyUI…"). On timeout, if the
  tray says Basalt is up but we can't reach it, the error names the missing firewall rule for 8080.

**Changes to existing files**
- `server_status.py`: `probe_tray` / `tray_power` take an `engine` (`comfy` | `basalt`), and
  `probe_one` also reports Basalt. `/api/server-power` accepts `engine`; starting Basalt uses the
  same busy check (409).
- `generation_service.py`: `_run_generation_core` calls `ensure_comfy` first, which covers every
  image and video job, including the first shot of a `/sequence`. `local_llm`,
  `start_llm_chat_turn` and a new `/llm` job (via `start_background_job(kind="text")`) call
  `basalt.chat`. The `done` payloads (`text`, `messages`) don't change.
- `routes/generation.py`, `runs.py`, `servers.py`, `parsers.py`: the `workflow` field goes from the LLM
  requests; `parse_sequence_llm` returns `{model}`; `/api/llm-models` calls `list_models`.
- `config.py`: `BASALT_PORT` (8080), `BASALT_START_TIMEOUT` and `COMFY_START_TIMEOUT` (180 s each).
- The host is that of the chat's current server, as for the tray. Both entries in the repo's sample
  `servers.json` are mordor.

**Removed**: the `llm` entry in `config.WORKFLOW_KINDS` and `workflow_types.js` (and so
`/llm-workflow`), `_apply_llm_overrides`, `collect_text`, `input_image_optional`, the `llm_*` request
fields, `llm_request`, `catalogue.llm_model_node`, `ComfyServer.node_has_input` /
`get_input_choices`, the `collect=` parameter, `COMFY_LLM_WORKFLOW`, and the LLM row in the
`adapt-workflow` skill. Workflow files on the prod server are left alone.

## Client changes

- `commands/llm.js`: drop `workflow` from requests. The picker shows the list with
  *Start Basalt (stops ComfyUI)* when it's down, then polls and refreshes. Update help text.
- `state.js`: `sequenceLlmPayload` sends `{model}`. The `sequenceLlm` key is unchanged, so chats
  load. A saved GGUF name that Basalt doesn't have gives "pick a model with `/llm`".
- With Grok or nothing picked, `/llm` and `/llm-chat` use Basalt's default model.
- `commands/server_status_grid.js`: a Basalt line (stopped / starting / loading / running / idle)
  with Start/Stop. `chat.js` and `chat_summary.js`: drop the LLM workflow wording.

## Order of work

1. Commit this plan to `plans/basalt-llm.md`.
2. `basalt.py`, `gpu_engine.py` and the tray changes, with tests.
3. Switch the routes and jobs over, then the client.
4. Remove the old route and its tests.
5. `ADR/basalt-llm.md`; mark the five `llm-*` / `sequence-llm` ADRs as superseded where they are;
   update `CLAUDE.md`, `docker-compose.yml` and the skill.

## Verification

- **Unit tests** (HTTP stubbed): model list saved and reused; streaming, thinking, in-stream errors,
  cancel, turn trimming; busy ComfyUI refused; ComfyUI started only when Basalt holds the GPU, and
  only after LLM requests finish. Update `test_sequence_llm`, `test_llm_chat`, `test_url_map`,
  `test_request_errors`, `test_video_story` and the JS command and settings tests.
- **Suites**, run in parallel: `./scripts/lint`, `pytest tests/`, `npm run test:js`, plus
  `node --check` on edited JS. The container test clashes on port 5000 on this machine, so CI
  covers it.
- **Live on mordor, from a local dev server** (asking first, since it stops ComfyUI):
  1. Check port 8080 is reachable from this machine. This is untested, as Basalt was stopped.
  2. `/llm` from cold; `/llm -image`; a two-turn `/llm-chat`; cancel mid-answer.
  3. An image straight after, to confirm ComfyUI comes back.
  4. `/sequence` with 2 prompts on a Basalt model, end to end.
  5. `/llm` during a render, to confirm it's refused and the render survives.
- **Release** with `push-to-portainer`, pausing for approval before the redeploy. The prod host must
  also reach mordor on 8080.

## Known costs

- Alternating between LLM and images restarts an engine each time. A model load is on top of that.
- A server without Basalt loses local LLMs; Grok still works there for sequences and stories.
- Macros containing `/llm-workflow` will report an unknown command.
