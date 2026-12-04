# Plan: a shared frontend API client and job stream helper (#17)

## Problem

About 78 lines under `static/js` call `fetch` directly, each repeating the JSON headers,
the body parsing and the error check, and only some noticing an expired session.
`EventSource` on `/api/progress/<job_id>` is wired up separately in five places.

## Design: `static/js/api.js`

Imports no DOM or state modules, so it is testable on its own.

- `apiFetch(url, {json, ...init})` — the only `fetch` call. Encodes `json` (method
  defaults to POST) and handles the one session signal: `login_required` answers with a
  302 to `/login`, so a response redirected there sends the browser to the login page and
  throws. A literal **401 is not** treated as that: `/api/change-password` uses it for a
  wrong current password.
- `api(url, {fallback, errorInBody, ...})` — `apiFetch` plus JSON decoding. Throws
  `ApiError {message, status, data}` on a non-2xx status, a non-JSON body, or a body
  carrying `error`. `fallback` is the message when the server gives none. `errorInBody`
  accepts a 200 body with `error` (`/api/loras` returns both).
- `isStorageLocked(err)` — the one test for the 503 of `requires_output_storage`.
- `cancelJob(jobId)` — best-effort cancel, never rejects.
- `streamJob(jobId, handlers)` — the only `new EventSource`. Dispatches on `msg.type` to
  `handlers[type]`. It closes the stream **before** the handler of a terminal event
  (`done`, `error`, `cancelled`), and ignores anything after closing. A connection
  failure closes it and calls `handlers.lost` — distinct from the job's own `error`.
  Returns `{close}`.

## Migration

Move every call site, so ESLint can forbid `fetch` and `EventSource` outside `api.js`
and the rule holds from here on. `parseJsonResponse` moves from `utils.js` into `api.js`.

Behaviour to keep:

- Reattach replay: `attachSequenceRunStream` still suppresses per-shot events until
  `caught_up`, and always renders `prompts` and terminal events.
- `prompts.js`: retry load on 503 or a network failure; take the server copy on 409.
- Deletes treat 404 as success.
- Server error messages are shown as before; per-site fallback messages are kept.

Accepted changes:

- Every call now notices an expired session and goes to `/login`.
- `/fscheck` and `/video-story` report a cancelled job as cancelled, not as a lost
  connection.

## Tests

`tests/js/api.test.js`, with a stub `fetch` and `EventSource`: encoding, each error
shape, the login redirect, 401/409/503, dispatch, closure on each terminal type, no
dispatch after close, `lost`.
