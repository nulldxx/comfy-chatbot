# ADR: retry unusable LLM replies, and show the last one

## Context

`/sequence` asks an LLM for JSON and sometimes gets something else. A local model had two
attempts, then the run failed with the first 300 characters of the reply, seldom enough to see
what went wrong.

## Decision

- **Three attempts in all** (`LLM_ATTEMPTS`, `llm_client.py`), for `/sequence`, `/video-sequence` and
  `/video-story`, which share the code. The status line says when the model is asked again.
- **Only an unusable reply is retried** (`BadReplyError`): no JSON, broken JSON, a leaked special
  token, or JSON without the list asked for. A model that can't be run, or a cancel, ends the
  job at once.
- **Grok** still goes primary then fallback after any failure. The third try, on the fallback,
  is only for a bad reply.
- **The whole last reply travels on the job's `error` event** as `reply`, separate from the
  message, so `/jobs` and the log stay short. Thinking is removed first.
- **The UI folds it under the error**, closed and exactly as received: it is usually broken JSON,
  so it can't be pretty-printed.

## Not covered

Earlier replies are not kept, only their errors in the log. Like the error itself, the reply isn't
saved with the chat. Nothing repairs broken JSON or changes the request between attempts.
