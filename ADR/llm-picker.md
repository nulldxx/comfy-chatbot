# ADR: a bare `/llm` picks the LLM

> Grok is now listed last and asks for confirmation: see `ADR/deprecate-grok.md`.

> The models are now Basalt's, and are remembered while it is down: see `ADR/basalt-llm.md`.
> Grok's place in the picker is unchanged.

## Context

`/sequence-llm <model>` chose between Grok and a local model, but the model's exact name had
to be typed from memory and nothing listed what was installed.

## Decision

- **`/llm` with no arguments opens a picker; `/sequence-llm` is removed.** `/llm <prompt>`
  is unchanged. The setting behind it is still `sequenceLlm`, so saved chats keep their choice.
- **The list comes from ComfyUI.** The LLM node declares its installed models as the choices
  of its `model` input, so `GET /api/llm-models` reads them from `/object_info` on the chat's
  server. It isn't cached, because models get installed.
- **The node is found by the rule that later writes the model**: the one whose `prompt` is
  `<PROMPT>`, with a literal `model` (`catalogue.llm_model_node`).
- **Grok is always offered**, even when the server can't be reached, with the reason shown.
  A current model that isn't in the list is shown as *not listed*.
- **Grok still only writes sequence and story prompts.** With it picked, `/llm <prompt>` and
  `/llm-chat` run the workflow's own model, and the picker says so.

## Consequences

- A macro can no longer set the model: `/llm <model>` is a question. Old macros with a
  `/sequence-llm` step report an unknown command.
- A node that takes its model as free text lists nothing.

## Not covered

Asking Grok through `/llm`, and separate models for `/llm` and for sequences.
