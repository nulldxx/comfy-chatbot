# ADR: a local model in place of Grok

> Grok is no longer the default: see `ADR/deprecate-grok.md`. Nothing picked now means Basalt.

> The local model now runs in Basalt: see `ADR/basalt-llm.md`. The shared instructions, the lack of
> a fallback to Grok and the profanity rule still hold.

> The `/sequence-llm` command this introduced is gone: a bare `/llm` picks the model
> instead. See `ADR/llm-picker.md`. The rest still holds.

> An unusable reply now gets three attempts, not two: see `ADR/llm-reply-retries.md`.

## Context

`/sequence`, `/video-sequence` and `/video-story` could only ask Grok, which sends the
master prompt off the box. `/llm` already ran a local model in ComfyUI.

## Decision

- **One per-chat setting, `sequenceLlm`** (null = Grok). `/llm` uses the same model. A chat
  saved without it loads as Grok, so a choice can't leak from the previous chat.
- **A local model runs through the `/llm-workflow`**, on the chat's ComfyUI server, so
  there is no second service to configure.
- **The model is written into the template's node**, the one whose `prompt` input holds the
  prompt, along with the system prompt and a raised `max_tokens`
  (`_apply_llm_overrides`). Templates need no new tokens, and their own `model` remains the
  default. A workflow with nowhere to put the model fails, rather than answering from
  another one.
- **Instructions and parsing are shared with Grok.** The generators in `prompt_writer.py` take an
  `Llm`; `generation_service.sequence_llm` builds one that runs as a step of the
  existing job, so cancel and auto-purge work.
- **No fallback to Grok.** An unusable reply is retried once with a new seed, then the run
  fails. A failure to run the model isn't retried.
- **Picking Grok leaves `/llm` local**, on its workflow's own model.
- **The profanity filter guards only a Grok run.** The master prompt leaves the
  box only when Grok is posted it, so `parse_sequence_request` — which takes the
  parsed choice — skips the check for a local model.

## Not covered

Cancelling `/video-story`
from the UI, a separate model for `/llm`, and adjusting the template's context size, which
may be too large for some models.
