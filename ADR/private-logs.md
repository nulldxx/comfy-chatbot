# ADR: keeping names and uploads off the unencrypted disk

## Context

Chats and media live on the encrypted output volume, but two things reached the plain disk.
Gunicorn's access log, which Docker stores on the host, held every request's address, and so
chat names, file names and sidebar searches. LLM chats made that worse, as their titles
summarise the conversation. And Werkzeug writes an upload over 500 KB to a temporary file first.

## Decision

- **Addresses are cut to their fixed part** by `loggable_path` (`privacy.py`):
  `/api/chats/…`, `/api/chats?…`, `/images/…`. Method, status, size and timing stay, so the log
  still shows what failed. `PrivateLogger` (`gunicorn_logger.py`) applies it to the access log
  and gunicorn's errors, `PrivateFlask` to Flask's. The referrer is no longer logged.
- **Uploads are held in memory** (`PrivateRequest`). Every upload route already read the whole
  file into memory, so this costs one more copy while a request lasts.

## Consequences

- A new route's arguments are hidden if it follows `/api/<area>/<argument>` or
  `/<area>/<argument>`; `tests/test_privacy.py` checks every route.
- A crash's traceback can still quote a file name. Memory can still be swapped to disk by the
  host.
- What ComfyUI and Basalt log or cache on their own machine is outside this app.
