# Plan: `/llm <prompt>`, a text reply from a ComfyUI LLM workflow

## Context

You want to ask a local LLM a question from the chat. `llm/llm_qwen4_local.json` on
moria already does this in ComfyUI (tested by you against mordor), but its prompt is
hardcoded, it requires an image, and the app can only collect image/video outputs.
Outcome: `/llm <prompt>` shows the model's answer as plain text. No input images yet,
and each call stands alone (no memory of earlier turns).

## 1. The template (`~/comfy-workflows/llm/llm_qwen4_local.json`)

| Node | Change |
|---|---|
| 1 `LoadImage` | keep, wired to node 2, with `"<INPUT_IMAGE>"` as its file; the app bypasses it at run time when no image is supplied, so image support later needs no template change |
| 2 `LocalGGUFGenerate` | `prompt` → `"<PROMPT>"`; leave `image` wired to node 1; leave model, system prompt, sampling and `keep_loaded` as they are |
| 3 `ShowText` "Answer" | keep; clear the stale saved `text_0` |
| 4 `ShowText` "Thinking" | delete, so the template has exactly one text output (`thinking` is off) |

Build it in the scratchpad and run the `adapt-workflow` validator. Show you the diff, then
install it in place, first saving the original beside it as
`llm_qwen4_local.json.orig` (the app lists only `*.json`).

## 2. Server

- **`config.py`**: new kind `llm` in `WORKFLOW_KINDS`, default `COMFY_LLM_WORKFLOW`
  (unset = first found). This gives the folder and `/api/llm-workflows` for free.
- **`generation_service.py`**: split `_run_generation_core` so everything up to the
  finished prompt data is a shared helper. The existing function then calls
  `collect_outputs`, unchanged for callers. Add `run_text_generation` and
  `start_text_job` (job kind `text`), whose `done` event carries `text`. Cancel,
  progress ticks and auto-purge come from the shared path.
- **`generation_pipeline.py`**:
  - `collect_text(prompt_data)` reads the `text` output. It raises if the text is empty,
    and raises ComfyUI's own message if the run failed (`poll_status` returns failed
    runs as if they had finished).
  - `_parse_graph` currently looks for unfilled placeholders *after* substitution, so a
    prompt containing e.g. `<HTML>` would fail the job. Check the template's tokens
    against the mapping instead.
  - New `GenerationRequest.input_image_optional`: with no image, `<INPUT_IMAGE>` gets a
    sentinel and its loader is stripped with the existing `strip_reference_nodes`.
- **Seed**: send a random 31-bit seed. `randomize_seeds` uses 64 bits, which this node
  may reject; I can't check its limit while mordor is down. `/getseed` is unaffected.
- **`routes/generation.py`**: `POST /api/llm {prompt, workflow?, server?, server_os?}`,
  `@login_required`, using `require_text`, `pick_workflow("llm", …)` and
  `server_target`. The prompt is sent as typed, with no LoRA parsing. It writes no
  files, so it doesn't need the output volume.

## 3. Client

- **`workflow_types.js`**: an `llm` entry (`currentLlmWorkflow`, session key
  `llmWorkflow`, command `/llm-workflow`). The picker, its `-reset`, the `/workflows` and
  `/settings` rows and the saved setting are generated from it.
- **New `commands/llm.js`**, listed in `commands/index.js`: expands aliases, posts, then
  uses `streamJob` with the usual progress bar (`applyProgressTick`) and a ✕ cancel
  button. It returns a promise, so macros wait for it. A missing prompt shows usage.
- **Reply**: escaped text in an `.llm-reply` div (`white-space: pre-wrap`, theme tokens),
  with a 📋 button using `copyText`. Markdown is shown as typed, not rendered.
- **Saved with the chat** (`chat.js`): `captureSessionMessages` currently drops bot
  messages that have no image, so a reload would keep the question and lose the answer.
  Save replies as `{role:'bot', images:[], text, llm:true}` and redraw them on restore.
  `load_session` already keeps text-only messages.

## 4. Tests and docs

- Python: route (400s, unknown workflow, request built), `collect_text`
  (answer, empty, failed run), the job's done/error/cancel, the `<HTML>` prompt case, a
  31-bit seed. Add both URLs to `tests/test_url_map.py`.
- JS: `/llm` in `commands.test.js` (usage, escaped reply, error), plus the `llmWorkflow`
  sample and wire name in `settings.test.js`.
- `CLAUDE.md`, `docker-compose.yml` example and the `adapt-workflow` kind table.
- Commit this plan to `plans/llm-command.md` before coding; rewrite it as
  `ADR/llm-command.md` afterwards.

## Verification

1. `./scripts/lint`, `python -m pytest tests`, `npm run test:js`, and `node --check` on
   each edited JS file (curly quotes).
2. Template: validator passes, and the app's own `edit_graph` run over it gives a graph
   with no leftover tokens or dangling links.
3. Run the app locally against a small fake ComfyUI and check: reply, cancel, a failed
   run, and the reply surviving a reload.
4. **Needs mordor**: one real `/llm` question. Until then the adapted template, without
   its image input, is untested on the real node.

Then release with `push-to-portainer`, asking you before the Portainer redeploy.

## Not included

Input images, multi-turn memory, streaming the answer as it is written, showing the
thinking output, and listing LLM jobs in `/jobs`.
