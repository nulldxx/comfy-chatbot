# Plan: `/llm -image <prompt>`, asking about an image

## Context

The `llm/` template already has an `<INPUT_IMAGE>` loader, bypassed at run time because
`/llm` never sends an image. `-image` should send one.

## Changes

- **Client** (`commands/llm.js`): `-image` as the first or last word is removed from the
  prompt and sends the newest session image, the one `/i2i` works on (so the 🤖 default
  macro targets the clicked image). No image, or a video there, is refused in the chat.
- **Server** (`/api/llm`): optional `image`, resolved like every other gallery image, into
  `GenerationRequest.input_image`. Without it, nothing changes.
- **Pipeline**: an image sent to an llm template with no `<INPUT_IMAGE>` fails the job,
  rather than getting an answer from a model that never saw it.
- One image only: the template has one loader, so there is no `N` as in `/i2i N`.
- Tests on all three; update `ADR/llm-command.md` and `CLAUDE.md`.
