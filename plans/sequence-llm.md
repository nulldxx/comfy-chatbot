# Plan: `/sequence-llm <grok|model>`, a local LLM for sequences and stories

## Context

`/sequence`, `/video-sequence` and `/video-story` always ask Grok to write their prompts.
You want to pick a local model per chat instead (`/sequence-llm qwen4-256k:latest`),
have `/llm` use the same model, and have new chats still start on Grok.

Names like `qwen4-256k:latest` are what the `LocalGGUFGenerate` node in the `/llm`
workflow takes as its `model`. So a local model runs **through the current `/llm-workflow`
on the chat's ComfyUI server**. No new service or address to configure.

## Behaviour

| Command | Sequences and stories | `/llm` |
|---|---|---|
| new chat, or `/sequence-llm grok` | Grok, as now | the workflow's own model, as now |
| `/sequence-llm <model>` | that model | that model |
| `/sequence-llm` | shows the current choice and usage | |

- **`/llm` never goes to Grok**, even after `/sequence-llm grok`: it stays local.
- The choice is saved with the chat. An older chat without one loads as Grok.
- If the local model fails, the run stops with the error. It **doesn't fall back to Grok**,
  so a prompt meant to stay local isn't sent out.
- The banned-word filter (`PROFANITY_FILTER`) applies to local models too.
- Model names aren't checked when you set them. A wrong one fails on first use, with
  ComfyUI's message.

## 1. Server

- **`generation_pipeline.py`**: new optional `GenerationRequest` fields `llm_model`,
  `llm_system_prompt`, `llm_min_tokens`. `_apply_overrides` writes them to the node whose
  `prompt` input holds the request's prompt: `model`, `system_prompt`, and `max_tokens`
  (only ever raised, since the template's 8192 is too small for 15 video shots). If a
  model was picked and no such node has a `model` input, the job fails with a clear
  message. **The template on moria doesn't change**, and its `model` stays the default.
- **`grok.py`**: the three generators take an optional `ask(system, user, max_tokens)`,
  passed to `_ask_with_fallback`. With it, the reply comes from `ask` rather than
  `_chat`, with one retry if it isn't usable JSON. Drop any `<think>…</think>` block before
  parsing. Prompts and parsers are shared. Reword "Grok returned…" errors to name the
  model that replied.
- **`generation_service.py`**:
  - A helper builds `ask` from a job: it runs `_run_generation_core(…,
    collect=collect_text)` with a 31-bit seed, so cancel, progress and auto-purge work.
  - `run_sequence_run` takes `llm` and uses it. The status line names the model.
  - `/video-story` runs through `start_background_job`, which has no server or job access.
    Extend it so the story job can run the workflow under its own job id.
- **`routes/parsers.py`**: `parse_sequence_llm(data)` reads `{model, workflow}`. Absent or
  `grok` means Grok. Otherwise it checks the name is a sane string and resolves the
  workflow with `pick_workflow("llm", …)`, so a bad request is a 400 before a job starts.
- **Routes**: `/api/sequence-run` and `/api/video-story` accept `llm`; the story route also
  accepts `server`/`server_os`. `/api/llm` accepts `model`.

## 2. Client

- **`state.js`**: one `setting('sequenceLlm', 'sequenceLlm', nothing, { absent: 'reset' })`
  (null = Grok). Save, restore, `/settings-save` and new-chat reset follow from the table.
- **`commands/sequence.js`**: the `/sequence-llm` command; `/video-story` sends the
  choice and server. Help text that says "Grok" for these commands is updated.
- **`chat.js`** `runSequenceRunJob` and **`commands/llm.js`** send the choice. "Asking
  Grok…" names the real model.
- Add a row to `/chat-summary` and an entry to the `/settings` menu.

## 3. Tests and docs

- **Python**: the node overrides (model set, tokens only raised, no matching node fails);
  `ask` used instead of Grok, its retry, `<think>` removal; no Grok call after a local
  failure; both routes and `/api/llm`; cancel during the local call; Grok requests
  unchanged when no model is set.
- **JS**: the command (set, `grok` in any case, bare), payloads, and the
  `settings.test.js` sample.
- `CLAUDE.md`. Commit this plan to `plans/sequence-llm.md` first; rewrite it as
  `ADR/sequence-llm.md` afterwards.

## Verification

1. `./scripts/lint`, `python3 -m pytest tests`, `npm run test:js`, `node --check` on edited JS.
2. Browser run against a fake ComfyUI: all three commands and `/llm` with a local model,
   bad JSON then success, cancel, reopening the chat, and a new chat being back on Grok.
3. **Needs mordor**: one real `/sequence` and `/llm` with each of your two example models.
   Two things I can't check while it's down:
   - The template asks for a **262,144-token context**. That suits `qwen4-256k`, but may
     not fit on the GPU with `qwen2.5-coder:7b`. If it fails, I'd send a smaller context
     for models other than the template's own.
   - The node may cap `max_tokens` below what a long sequence needs.

Then release with `push-to-portainer`, asking you before the Portainer redeploy.

## Not included

Listing the installed models, a cancel button on `/video-story`, and a separate model for
`/llm` alone.
