# Pick the LLM from bare `/llm`; remove `/sequence-llm`

## Context

`/sequence-llm <model>` needs the exact model name typed from memory, and nothing lists what is
installed. Replace it with a picker, in the style of `/workflows`, opened by `/llm` with no
arguments. `/llm [-image] <prompt>` stays exactly as it is.

## Behaviour

- Bare `/llm` shows a bubble of `.sel-btn` buttons: **Grok**, then every local model on the
  chat's ComfyUI server. The current choice has ✓; the workflow's own model is captioned
  `(workflow default)`.
- A click sets `state.sequenceLlm` (null for Grok), refreshes the header and replaces the list
  with a confirmation. The setting's scope is unchanged: it is per chat, and it covers
  `/sequence`, `/video-sequence`, `/video-story`, `/llm` and `/llm-chat`.
- **Grok still only writes sequence and story prompts.** With Grok picked, `/llm <prompt>` and
  `/llm-chat` run the workflow's own local model, as today. The Grok button and its
  confirmation say so.
- If the models can't be listed (server down, no LLM workflow), Grok is still offered, with
  the reason below it. A current model missing from the list is shown, marked `not listed`.
- `/llm -image` with no prompt keeps today's "Provide a prompt" error.
- `/sequence-llm` becomes an unknown command. **Consequence:** a macro containing
  `/sequence-llm <model>` stops working, and there is no typed replacement, because
  `/llm <model>` is a question. Saved chats keep their choice (`sequenceLlm` key unchanged).

## Server

The node declares its installed models as the choices of its `model` input, so ComfyUI's
`/object_info/<class>` already lists them. No node or template change is needed.

- `ComfyServer.py`: `get_input_choices(class_type, name)`, next to `node_has_input`. Handles both
  combo forms: `[[…choices], {…}]` and `["COMBO", {"options": […]}]`. Not cached, as models
  get installed.
- `catalogue.py`: `llm_model_node(workflow_name)`, returning `(class_type, default_model)` for
  the node whose `prompt` is `<PROMPT>` and whose `model` is a string (the rule
  `_apply_llm_overrides` uses). Reuses `resolve_workflow_path` and
  `fill_placeholders_for_validation`, after which `<PROMPT>` reads `placeholder`. Raises
  `ApiError` if there is none.
- `routes/servers.py`: `GET /api/llm-models?workflow=&server=&server_os=`, `@login_required`,
  returning `{models, default}`. Uses `parsers.pick_workflow("llm", …)` and
  `parsers.server_target(request.args)`; an unreachable server is `ApiError(…, 502)`. Add it to
  `tests/test_url_map.py`.

`parse_sequence_llm`, the `llm` payload and the generators don't change.

## Client

- `commands/llm.js`: bare `/llm` calls a new `renderLlmPicker(deps)`, fetching through `api()`
  with `activeWorkflow('llm')` and `state.currentServer`. Names go through `escapeHtml`.
  Update the usage, summary, help and notes: `/llm [[-image] <prompt>]`.
- `commands/sequence.js`: delete the `/sequence-llm` entry; its help text for `/sequence` and
  `/video-story` now points to `/llm`.
- `commands/session.js`: the `SETTINGS_MENU` row becomes `/llm`, mode `run`.
- `commands/chat_summary.js`: label the row `LLM`.
- Replace remaining `/sequence-llm` mentions in comments and docstrings (`state.js`, `grok.py`,
  `profanity.py`, `config.py`, `runs.py`, `parsers.py`, `generation.py`, `generation_service.py`).

## Tests

- `tests/js/commands.test.js`: replace the `/sequence-llm` block. Cover listing with ✓ and
  default; picking a model; picking Grok; a failed fetch still offering Grok; an unlisted
  current model; escaping; and `/llm <prompt>` still posting without opening the picker.
  "Needs a prompt" now uses `/llm -image` with an image in the session.
- `tests/test_sequence_llm.py`: both combo forms, an unreachable server (502), a workflow with
  no model node, and the route's response.

## Docs

- Save this plan as `plans/llm-picker.md` and commit it before implementing.
- Afterwards, write `ADR/llm-picker.md`, amend `ADR/sequence-llm.md` (command replaced; listing
  is now covered), and update the "Choosing the sequence LLM" and `/llm` sections of `CLAUDE.md`.

## Verification

1. `./scripts/lint`, `python -m pytest tests/`, `npm run test:js`, and `node --check` on the
   edited JS (curly quotes).
2. In the running app against a real ComfyUI server: `/llm` lists its models; pick one, then
   `/llm hello` shows "Asking <model>…"; `/sequence` uses it; pick Grok and `/sequence` asks
   Grok; with the server stopped, Grok is still offered.
3. Offer `push-to-portainer`, asking for confirmation before the redeploy.
