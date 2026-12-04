# Blueprints and service modules (issue #14)

## Context

`app.py` was about 4,000 lines with 87 routes. Request parsing, the lockdown and
re-keying code and the route handlers shared one module.

## Decision

* `app.py` creates the app, registers the blueprints and wires the `idle_lock` and
  `archive_browse` watchdogs.
* `routes/` holds one blueprint per area: `auth`, `pages`, `servers`, `media`, `gallery`,
  `generation`, `runs`, `jobs`, `archive`, `library`, `settings`. `decorators.py` and
  `parsers.py` are shared.
* `services/` imports nothing from Flask:
  `auth_state` (session epoch, volume passphrase), `volumes` (`archive_lock`,
  `output_mount_lock`, host agent, lazy output mount, browse-lease expiry), `lockdown`
  and `rekey`.
* The new modules read config as `config.X` and call patched collaborators through
  their module, so a test patches one place however many modules use the name.
* Services log to the `app` logger, the same object as Flask's `app.logger`.

## What did not change

URLs, methods, status codes, messages and function bodies. Endpoint *names* gained
their blueprint prefix, so `url_for("login")` became `url_for("auth.login")`. The only
renames are helpers that now cross a module boundary and lost their leading underscore.

Lock order is still `archive_lock`, then `output_mount_lock`, both non-blocking in the
lockdown. Importing the app starts no threads.

## Tests

* `tests/test_url_map.py` pins every rule and method, checks that all but `/health` and
  `/login` redirect an anonymous request to `/login`, and that importing the app leaves
  one thread.
* The Dockerfile packaging test now covers packages and every local import, not only
  those in `app.py`.

## Not done

* The issue suggested one blueprint per PR. The move was mechanical and checked
  function by function against the old file, so it landed as one change.
* #15 (repeated request parsing) is still open. The parsers moved unchanged into
  `routes/parsers.py`, which is where that work now happens.
* The archive-browse helpers still return Flask responses, so they stay in
  `routes/archive.py`.
* #20 (a package for the root modules) is untouched.
