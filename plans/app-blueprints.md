# Plan: split app.py into blueprints and service modules (#14)

## Goal

`app.py` (4,000 lines, 87 routes) only creates the app and registers blueprints. No URL,
method, status code or error message changes.

## Layout

```
app.py              create the app, register blueprints, wire the two watchdogs
routes/             Flask: one blueprint per area, plus decorators.py and parsers.py
services/           no Flask: auth_state, volumes, lockdown, rekey
```

Blueprints: `auth`, `pages`, `servers`, `media` (uploads and video tools), `gallery`
(images and chats), `generation`, `runs` (video story, sequence and batch), `jobs`,
`archive` (archive, fsck, host mount, browse), `library` (aliases, prompts, macros),
`settings` (backup and restore).

## Rules

- **Config is read as `config.X`** in the new modules, so a test patches one place.
- **Patched collaborators are called through their module** (`volumes.agent_request`,
  `generation_service.start_generation_job`, `image_store.output_storage_error`).
- **Locks** live in `services/volumes.py`. Lockdown keeps its order: `archive_lock`, then
  `output_mount_lock`, both non-blocking.
- **No threads at import** (gunicorn `preload_app`). Wiring `idle_lock` and
  `archive_browse` stays configuration only.
- Services log to the `app` logger, which is what `app.logger` was.

## Steps

1. Add a URL map test (rules, methods, which routes need a login) against today's app.
2. Extract the services.
3. Move the routes into blueprints, with their bodies unchanged.
4. Repoint the tests, `Dockerfile` and Dockerfile packaging test.
5. Replace this plan with an ADR and update `CLAUDE.md`.

## Out of scope

- #15 (parser rewrite): parsers move as they are.
- #20 (package for the root modules).
