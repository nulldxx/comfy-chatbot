# Plan: deprecate Grok, default to Gemma 4 on Basalt

## Goal

Gemma 4 on Basalt is the default for `/llm`, `/llm-chat`, `/sequence`, `/video-sequence` and
`/video-story`. Grok stays available, but switching to it asks for confirmation.

## Changes

1. `config.BASALT_DEFAULT_MODEL` (default `gemma4`), matched exactly or as a prefix, so it finds
   `gemma4-heretic`. `basalt.list_models` reports it as the default. A Basalt without it falls back
   to the loaded model, else the first.
2. On the wire and in `state.sequenceLlm`, nothing picked means Basalt's default. Grok must be
   named (`"grok"`), so an old chat or a stale tab can't send a prompt to x.ai.
3. The picker lists the default first and Grok last, marked deprecated. Choosing Grok asks first,
   in the same bubble.
4. The profanity filter still guards Grok runs only.
5. Tests, wording, `ADR/deprecate-grok.md`, `CLAUDE.md`, `docker-compose.yml`.

## Verification

Unit tests and lint, then Gemma writing a real `/sequence`, `/video-sequence` and `/video-story`
on mordor, since its JSON has not been tried with the generators.
