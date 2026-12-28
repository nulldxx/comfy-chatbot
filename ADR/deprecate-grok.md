# ADR: Grok is deprecated; Gemma 4 on Basalt is the default LLM

## Context

A chat that hadn't picked an LLM sent its `/sequence`, `/video-sequence` and `/video-story`
prompts to Grok, a third party. Basalt now serves models good enough to write them locally, but
its own default was whichever model happened to be loaded.

## Decision

- **Gemma 4 is the default everywhere.** `BASALT_DEFAULT_MODEL` (default `gemma4`) is a model
  name or the start of one, so `gemma4-heretic` matches and a new build needs no change here. A
  Basalt with no such model uses the loaded one, else the first.
- **Nothing picked means Basalt; Grok must be named.** `sequenceLlm` is null or `"grok"` in the
  chat, and `llm: {model: "grok"}` on the wire. The dangerous case is now the explicit one: an
  old chat, a stale tab or a forgotten field can't send a prompt to x.ai.
- **The default is stored as null, not as its name**, so chats follow it if it changes.
- **Switching to Grok asks first**, in the picker's own bubble. The picker lists it last, marked
  deprecated. It is the only way to switch, so nothing else needs to ask. Reopening a chat, or
  `/settings-restore`, keeps a choice already confirmed.
- **Unchanged**: Grok never answers `/llm`, a Basalt failure never falls back to Grok, and the
  profanity filter guards Grok runs only.

## Consequences

- Chats saved with Grok, which was stored as nothing picked, now use Gemma.
- `/sequence` and the rest now need the GPU by default. They are refused while ComfyUI is
  working, and pay an engine switch before the first image.
- A server without Basalt can't write sequences until Grok is picked.
- The profanity filter no longer applies unless Grok is picked.
