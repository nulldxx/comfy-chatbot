# Retry bad LLM replies up to 3 times, and show the reply on failure

## Context

`/sequence` sometimes fails because the LLM's reply isn't valid JSON. Today a local model gets
2 attempts (`_ask_local`, `comfy_chatbot/grok.py`). After that the run fails with an error holding
only the first 300 characters of the reply, which is rarely enough to see what went wrong.

**Outcome:** 3 attempts in total, and if the third fails, the error has a fold-out with the whole
reply. "3 retries" and "fails a third time" differ by one; this plan takes the second.

`/sequence`, `/video-sequence` and `/video-story` share this code, so all three get both changes.

## Server

**`comfy_chatbot/grok.py`**
- Add `BadReplyError(GrokError)` with a `reply` attribute: the model answered, but unusably.
  Existing `except GrokError` handlers keep working.
- Raise it from `_extract_json_object` and the three parsers' "no usable…" cases. Drop the
  300-character snippets from the messages and keep the JSON error's line and column.
- Treat a non-list `prompts` (e.g. `null`) as a bad reply. It currently raises a `TypeError`,
  which skips the retry.
- `LLM_ATTEMPTS = 3`. `_ask_local` loops that many times, then raises `BadReplyError` with the
  model name, the last parse error, "after 3 attempts", and the last reply in full (thinking
  removed, as now).
- `LocalLlm` gains an optional `notify(message)` callback, called before each retry:
  "gemma4's reply wasn't usable — asking again (2/3)…".
- Grok (deprecated): primary, then fallback as now, plus a third try on the fallback only if the
  second failure was a bad reply. Connection and API errors get no extra tries. Cancel is still
  checked before each attempt.
- Failing to run a local model at all, or a cancel, is still not retried.

**`comfy_chatbot/generation_service.py`**
- `local_llm` passes `emit` as `notify`, so retries show in the status line.
- The SSE `error` event gets an optional `reply` field, sent only for a `BadReplyError`, from
  `_StepRunner.finish` (via `run_sequence_run`) and from `run_background_job` (`/video-story`).
  The job record's `error` stays the short message.

## Client

- **`static/js/utils.js`**: pure helper `llmReplyDetails(reply)`. Returns `''` without a reply,
  else a closed `<details class="llm-reply">` with the summary "Show the LLM's full reply" and the
  escaped text in a `<pre>`.
- **`static/js/sequence_stream.js`**: `onError` passes it to `abandon`, which puts it after the red
  error text.
- **`static/js/commands/sequence.js`**: `/video-story`'s error path carries `reply` on the `Error`
  and appends the same fold-out.
- **`static/css/chat.css`**: `.llm-reply` styles using theme tokens, modelled on
  `.meta-table details pre.meta-text` (wrapping, scrolls past a maximum height).

The reply is shown exactly as received, not pretty-printed, because it is usually broken JSON.
Like the error itself, it isn't saved with the chat.

## Tests

- `tests/test_sequence_llm.py`:
  - update the "gives up" test from 2 calls to 3, and check `reply` is the whole last reply
    (over 300 characters)
  - success on the third attempt, with two `notify` messages
  - `{"prompts": null}` is retried
  - `run_sequence_run` and `/api/video-story` send `reply` on the `error` event; other failures don't
- `tests/test_grok.py`: Grok's third try after bad replies, and none after connection errors
- `tests/js/sequence_stream.test.js`: an `error` with `reply` shows the fold-out, escaped; one
  without doesn't
- `tests/js/utils.test.js`: `llmReplyDetails`

## Docs

- Before coding, commit this plan as `plans/llm-reply-retries.md`. Afterwards write
  `ADR/llm-reply-retries.md`.
- Point to the new ADR from `ADR/sequence-llm.md`, which says "retried once".
- Add a short note to the LLM section of `CLAUDE.md`.

## Verification

1. `./scripts/lint`, `python -m pytest tests/`, `npm run test:js`, and `node --check` on each
   edited JS file (curly-quote pitfall).
2. Run the app locally with `ask_basalt` stubbed to return broken JSON, then run `/sequence` and
   `/video-story`. Check that the status shows 2/3 and 3/3, and that the fold-out opens with the
   whole reply.
3. Then offer `push-to-portainer`, asking before the redeploy.
