# A request object and stages for generation (issue #13)

## Context

`_run_generation_core` was about 410 lines with 33 parameters and did everything from
placeholder substitution to renaming the output. Graph editing could only be tested by
driving the whole function.

## Decision

`generation_pipeline.py` holds the request and the stages:

* `GenerationRequest`, frozen, with `VideoSpec` and `ReferenceSet` blocks.
  `ReferenceSet` is immutable and padded to its slot counts, which replaced the
  defensive `_copy_references`.
* `build_mapping`, `upload_inputs`, `edit_graph` and `collect_outputs`. Each takes the
  server and a `send` callback as arguments and touches no job state.
  `upload_inputs` returns an `UploadPlan` (loaders to strip, tracks to disconnect,
  whether to strip the last-frame guide) that `edit_graph` consumes.

`generation_service._run_generation_core(job_id, channel, cancel_event, request,
retry_event=None)` runs them in order. Submit-and-poll (`_submit_and_poll`) stays
there, next to the job table, the last-sent record and the progress listener.
`job_id`, the channel and the events control a run rather than describe it, so they are
not part of the request.

Every caller builds a request, including the `start_*_job` functions. Face-multi and
the character sheet take a request of shared settings and `replace` it per face or
panel. Batch and sequence runs use `_StepRunner.request`.

## Constraints kept

* Node pruning runs before the UI→API conversion; model variant selection after it.
* The progress listener starts before the submit.
* `purge_generation_started` / `purge_generation_finished` stay paired.
* SSE events are unchanged. This was checked by recording the events, submitted graph,
  uploads and file handling of several stub-server runs before and after.

## One behaviour change

Attaching a reference video with only one track ticked to a workflow with no
`<REFERENCE_VIDEO_n>` slot failed the job with a `KeyError`. It is now ignored, like
any other reference the template has no slot for.

## Not done

The job runners (`run_batch_run`, `run_sequence_run`, `run_face_detail_multi`) are
still long, and the `start_*_job` functions still repeat the job record. Both are
outside this issue.
