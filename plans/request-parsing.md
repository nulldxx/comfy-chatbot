# Plan: remove repeated request parsing in the generation routes (#15)

Second PR of the stack, on top of #16.

## Approach

1. **Pin first.** A test records the status and message of every bad request to the
   generation, sequence and batch routes, including which error wins when a request
   has several. It is committed before the refactor and must pass unchanged after it.
2. `services/errors.py`: `ApiError(message, status=400)`. It is Flask-free, and
   `services/` is already copied by the Dockerfile. `routes/errors.py` holds the one
   Flask handler, which `app.py` registers.
3. The parsers and resolvers (`routes/parsers.py`, `image_store.resolve_*`,
   `catalogue.resolve_workflow`) return values and raise.
   `image_store.require_output_storage()` replaces the `output_storage_error()` tuple.
4. Shared helpers in `routes/parsers.py`:
   - `server_target(block)` for the server address and OS defaults
   - `pick_workflow(kind, wanted)`
   - `require_prompt`, `require_image`, `require_text`
   - `parse_video_params(block)`: video settings, steps and optimisations, used by
     both video routes, the batch run and the sequence auto-video block
   - `parse_video_request(data, kind, prompt, ...)`: everything image2video and
     text2video share

## Ordering kept on purpose

- Multi-face resolves the single-use mask tokens last.
- Sequence and batch runs check output storage before anything resolves files in it.
- The video routes check references before the workflow; batch and auto runs check
  them after the video settings.
- The character sheet regenerates a cached panel whose file has gone (404) and fails
  on any other error.

## Out of scope

Routes outside generation keep their inline `jsonify` errors.
