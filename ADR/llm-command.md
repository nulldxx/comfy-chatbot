# ADR: `/llm`, a text reply from a ComfyUI workflow

> Superseded by `ADR/basalt-llm.md`: `/llm` now asks Basalt, and the `llm` workflow kind is gone.
> `-image`, plain-text replies and saving them with the chat are unchanged.

## Context

`llm/llm_qwen4_local.json` runs a local LLM inside ComfyUI, but its prompt was hardcoded
and the app could only collect image and video files.

## Decision

- **A ninth workflow kind, `llm`**, so the folder, listing URL, `/llm-workflow` picker and
  saved setting come from the two kind tables.
- **The ordinary generation job, with `kind="text"`.** `_run_generation_core` takes an
  optional `collect` callable; `/llm` passes `collect_text`, and everything else (progress,
  cancel, auto-purge) is shared. The `done` event carries `text`.
- **`collect_text` checks for failure itself.** ComfyUI files a failed prompt with empty
  outputs, so `poll_status` returns it as finished; without the check the user would see
  "no text" instead of the node's error.
- **The image loader stays in the template, wired up**, with `<INPUT_IMAGE>` as its file.
  API-format JSON has no "bypassed" flag, so the app bypasses it: with
  `input_image_optional` set and no image, it gets a sentinel and goes through
  `strip_reference_nodes`, like an unused `/references` slot. Other kinds still fail on a
  missing `<INPUT_IMAGE>`.
- **`/llm -image <prompt>` sends an image** (`image` on `/api/llm`): the newest in the
  session, as `/i2i` uses, so the 🤖 default macro sends the clicked one. `-image` counts
  only as the first or last word. A video there is refused, and a template with no
  `<INPUT_IMAGE>` fails the job, since the model would otherwise answer without having
  seen the image. One image only, as the template has one loader.
- **The template has one text output.** The "Thinking" node was removed, as its text would
  be joined into the reply.
- **31-bit seed**, because 64-bit ones may exceed an LLM node's limit.
- **Unfilled placeholders are looked for in the template, not the filled text**, so a
  prompt may mention `<HTML>`. This applies to every kind.
- **Replies are saved with the chat** (`llm: true`). Text-only bot messages were otherwise
  dropped on save, which would have kept the question and lost the answer.

A bare `/llm` picks the model: see `ADR/llm-picker.md`.

## Not covered

Several images at once, memory of earlier questions (see `/llm-chat`, `ADR/llm-chat.md`), streaming the answer, showing the thinking
output, rendered Markdown, and listing in `/jobs`.
