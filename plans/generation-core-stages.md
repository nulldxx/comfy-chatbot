# Break up `_run_generation_core` (issue #13)

## Goal

Replace the 410-line, 33-parameter function with a request object and separate
stages, with no change in behaviour or SSE events.

## Request object

New module `generation_pipeline.py` (add it to the Dockerfile):

- `VideoSpec` — duration, frames, fps, width, height.
- `ReferenceSet` — images (9), videos (3), video_audios (3), audios (3); immutable
  and padded, which replaces `_copy_references`.
- `GenerationRequest` — prompt, loras, server, workflow, size/steps/denoise, input
  files, output options, seed, bypasses, `video`, `references`.

`job_id`, the channel and the cancel/retry events control a run rather than describe
it, so they stay as arguments of `_run_generation_core`. Every caller builds a
request: the routes in `app.py`, the batch and sequence runners, face-super,
face-multi and the character sheet. Loops use `dataclasses.replace`.

## Stages

In `generation_pipeline.py`, taking their dependencies as arguments:

1. `build_mapping` — text and numeric placeholders.
2. `upload_inputs` — source, mask, references, last frame; returns the graph edits
   that follow from what was and wasn't uploaded.
3. `edit_graph` — fill and parse, prune, then convert, model, resolution, steps and
   seed. Pruning stays before the UI to API conversion; model selection after it.
4. `collect_outputs` — download, rename, record seeds, preserve mtime.

Submit-and-poll stays in `generation_service.py`, next to the job table, the
last-sent record and the progress listener it uses. The listener still starts before
the submit. `_run_generation_core` becomes the orchestrator and keeps the paired
`purge_generation_started` / `purge_generation_finished`.

## Tests

- Update existing tests for the new signatures; assertions stay.
- New `tests/test_generation_pipeline.py`: graph editing and the other stages with no
  ComfyUI server.
- Before and after the change, record the SSE events and submitted graph for several
  runs with a stub server, and compare.
