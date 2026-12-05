# Plan: drive workflow types from a single table (#16)

First of a three-PR stack: #16 (this), then #15 (request parsing), then #17
(frontend API client). #16 goes first so #15's shared parsers are written against
the table rather than rewritten afterwards.

## Server

- `config.WORKFLOW_KINDS`: a dict of frozen `WorkflowKind(key, label, directory,
  default)` entries, with `listing_url` derived from the key (`generation` keeps
  `/api/workflows`; the rest are `/api/<key>-workflows`). It replaces the eight
  `COMFY_*_DIR` constants, the eight default constants and `WORKFLOW_KIND_DIRS`.
  Environment variable names are unchanged.
- `catalogue.list_workflows(kind)` replaces the seven `list_*_workflows` functions.
- `routes/servers.py` registers the listing routes in a loop, each behind
  `login_required`. `tests/test_url_map.py` already pins the URLs.
- `routes/pages.py` hands the template one `DEFAULT_WORKFLOWS` object.

## Client

- `static/js/workflow_types.js` (pure, no imports): one descriptor per kind with its
  state field, session key, command name and wording.
- Built from it: the workflow entries in `SETTINGS`, the `/<x>-workflow` and
  `-reset` commands, the `/workflows` table and the `/settings` summary rows.
- `activeWorkflow(kind)` in `state.js` replaces the repeated
  `state.currentXWorkflow || DEFAULT_X_WORKFLOW`.
- Session keys don't change, so saved chats load as before.

## Deliberate small changes

- Every picker command now echoes the typed line (five of them did not when opening
  the picker).
- The `/settings` summary lists the eight workflow rows together.

## Tests

- Python: listing every kind, and a check that the client and server tables name the
  same kinds.
- Jest: each picker command and its reset, and the model drill-down from both
  pickers.
