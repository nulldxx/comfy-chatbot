# ADR: parsers raise, and generation routes share their parsing (#15)

## Context

Generation routes repeated `x, err = parse_x(data)` / `if err: return err`.
`/api/image2video` and `/api/text2video` were largely copies, and errors came in two
styles: `(value, response)` tuples and `ValueError`.

## Decision

- `services/errors.py` defines `ApiError(message, status=400)`. It imports no Flask, so
  `catalogue` and `image_store` can raise it, and the Dockerfile already copies
  `services/`. `app.py` registers the single handler from `routes/errors.py`.
- Parsers and resolvers return values and raise. `output_storage_error()` became
  `output_storage_ready()` and `require_output_storage()`.
- `parse_video_request` holds everything the two video routes share, and
  `parse_video_params` the video fields they share with batch runs and the sequence
  auto-video block. References stay outside the latter, because the video routes check
  them before the workflow and the other two check them after the video settings.
- `server_target`, `pick_workflow` and the `require_*` helpers replace the other
  repeated chains.

`ApiError` is deliberately not a `ValueError`: parsers catch `ValueError` internally,
and would swallow it.

## Consequences

- Status codes and messages are unchanged, including which fault wins.
  `tests/test_request_errors.py` was committed against the old code first.
- Order is now carried by the order of calls. Multi-face still resolves its single-use
  mask tokens last, and unlinks any it consumed if a later one is missing.
- Routes outside generation keep their inline `jsonify` errors; they can move to
  `ApiError` when touched.
