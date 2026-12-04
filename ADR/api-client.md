# Shared frontend API client and job stream helper (#17)

## Context

About 78 lines under `static/js` called `fetch`, each repeating headers, body parsing
and the error check, and only some noticing an expired session. `EventSource` on
`/api/progress/<job_id>` was set up separately in five places.

## Decision

`static/js/api.js` is the only module that calls `fetch` or `new EventSource`. ESLint
(`no-restricted-globals`) enforces it, so all call sites were moved at once.

| Export | Use |
|---|---|
| `api(url, {json, fallback, errorInBody, …})` | JSON request; resolves to the body, throws `ApiError {status, data}` |
| `apiBlob(url)` | downloads; resolves to `{blob, response}` |
| `apiFetch(url, {json, …})` | the underlying call, resolving to the `Response` |
| `cancelJob(jobId)` | best-effort cancel |
| `streamJob(jobId, handlers)` | job progress; returns `{close}` |
| `isStorageLocked(err)` | the 503 of `requires_output_storage` |

- **Session expiry is handled once.** `login_required` redirects rather than answering
  401, so `apiFetch` watches for a redirect to `/login`, goes there and throws an
  `ApiError` with status 401. A real 401 (wrong current password) is an ordinary error.
- **`api()` throws on a body carrying `error`**, even with a 2xx. `/api/loras` returns
  its list beside an error and passes `errorInBody`.
- **`streamJob` closes before a terminal handler runs** and delivers nothing after
  closing. `handlers.lost` is a dropped connection; `handlers.error` is the job failing.
  It does not reconnect, as before.
- **Replay is the caller's business**: `attachSequenceRunStream` wraps its per-shot
  handlers so they are skipped until `caught_up`.
- `parseJsonResponse` moved from `utils.js` into `api.js`.

## Behaviour changes

- Any request made after the session expires goes to the login page. Before, many
  showed a parse error or an empty result.
- A failed response is reported as a failure where it used to be read as data (for
  example an image list answered with 503 read as "No images yet").
- A failed chat auto-save no longer announces `chats-changed`.

## Testing

`tests/js/api.test.js` covers the helper. Reload and reattach during a batch run were
compared before and after in headless Firefox against a stand-in ComfyUI; the
transcripts matched.
