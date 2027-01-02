# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

This is a self-hosted web chat interface for generating images with ComfyUI. Users type prompts (with optional `<lora:name:strength>` tags) into a chat UI; the app submits a ComfyUI workflow via the ComfyUI HTTP API, streams progress back via Server-Sent Events, and displays the resulting image inline in the conversation. It uses Flask with Gunicorn (gthread workers for SSE), is containerised with Docker, and is configured entirely via environment variables.

## Development Commands

### Building and Running
```bash
# Build and run locally (development)
docker-compose up --build -d

# Stop the application
docker-compose down

# View application logs
docker-compose logs -f comfy-chatbot
```

### Linting
```bash
# Ruff, ESLint and ShellCheck. CI runs the same script, and a release needs it to pass.
./scripts/lint

# First-time setup
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt && npm ci
```
Rules live in `pyproject.toml` (Ruff, version pinned in `requirements-dev.txt`) and
`eslint.config.js`. In loops, pass `functools.partial` to `run_stage` rather than a
lambda over the loop variables (bugbear `B023`).

### Testing

#### Comprehensive Test Suite (Recommended)
```bash
# Run all tests: Python unit tests + Docker container tests
./scripts/test-all

# This runs the complete test suite:
# 0. Lint (./scripts/lint)
# 1. Python import tests
# 2. Python unit tests
# 3. Docker container tests
# Note: JS tests (npm run test:js) are NOT included in test-all and must be run separately
```

#### Individual Test Components

**Python Unit Tests**
```bash
# Run import tests (verify all dependencies work)
python tests/test_imports.py

# Run unit tests
python -m pytest tests/test_simple.py -v

# Run all tests
python -m unittest discover tests/
```

**JavaScript Unit Tests**
```bash
# Run JS tests (Jest, tests/js/*.test.js). node_modules is not committed: `npm ci` first
npm run test:js
```

**Docker Container Testing**
```bash
# Run comprehensive Docker container test suite
./test-docker/test-container.sh

# This test script validates:
# - Docker build process
# - Container startup and health
# - Web interface accessibility
# - API functionality
# - Authentication system
```

### Release Management
```bash
# Create new release (increments patch version automatically)
./scripts/make-release

# Setup application for end users
./scripts/setup.sh  # Linux/macOS
./scripts/setup.ps1  # Windows PowerShell
```

### Local Development
```bash
# Install dependencies (optional for local testing)
pip install -r requirements.txt

# Run Flask development server (not recommended for production)
python -m comfy_chatbot.app

# Production server (Gunicorn - used in Docker)
gunicorn --config gunicorn.conf.py comfy_chatbot.app:app
```

## Architecture Overview

### Core Application Structure
All application Python lives in the `comfy_chatbot/` package, which the `Dockerfile`
copies whole, so a new module or subpackage needs no `Dockerfile` change. The only root
module is `gunicorn.conf.py`; `templates/`, `static/` and `tests/` also stay at the root.
**Python paths in this file (`app.py`, `workflow.py`, `routes/…`, `services/…`) are
relative to `comfy_chatbot/`.** Import absolutely (`from comfy_chatbot import config`),
and use the full name in `patch("comfy_chatbot.…")`. See `ADR/python-package.md`.

- **app.py**: Creates the Flask app, registers the blueprints and wires the idle-lock and
  archive-browse watchdogs. Nothing else lives there.
- **routes/**: one blueprint per area (`auth`, `pages`, `servers`, `media`, `gallery`,
  `generation`, `runs`, `jobs`, `archive`, `library`, `settings`), plus `decorators.py`
  (`login_required`, `requires_output_storage`) and `parsers.py` (request parsers)
- **services/**: Flask-free logic: `auth_state` (session epoch, volume passphrase),
  `volumes` (the two locks, host agent, lazy output mount), `lockdown`, `rekey`
- **generation_service.py**: generation threads, job table, SSE channels
- **gunicorn.conf.py**: Production WSGI server configuration with optimized worker settings
- **templates/**: HTML templates for web interface (index.html, login.html)

#### Adding or testing a route (`ADR/app-blueprints.md`)
- Put it in the matching `routes/<area>.py` and add it to `ROUTES` in
  `tests/test_url_map.py`. A new blueprint goes in `routes/__init__.py`.
- Read config as `config.X`, and call patched collaborators through their module
  (`volumes.agent_request`, `generation_service.start_generation_job`,
  `image_store.require_output_storage`), so tests patch one place.
- **Reject a request by raising `ApiError(message, status=400)`** (`services/errors.py`);
  one handler (`routes/errors.py`) turns it into JSON. Parsers and resolvers return
  values, never `(value, error)` tuples. Reuse `routes/parsers.py`: `server_target`,
  `pick_workflow`, `require_prompt` / `require_image` / `require_text`,
  `parse_video_params`, `parse_video_request`. The order a route calls them in decides
  which fault is reported; `tests/test_request_errors.py` pins it. See
  `ADR/request-parsing.md`.
- `services/` must not import Flask. It logs to
  `logging.getLogger("comfy_chatbot.app")`, which is `app.logger`.
- No threads at import (gunicorn `preload_app`).

### Key Components
1. **Authentication System**: Session-based login with environment variable credentials
2. **Security**: Non-root container execution, secure session management
3. **API Endpoints**: RESTful endpoints for basic application functionality
4. **Health Checks**: Built-in health check endpoint for container orchestration

### Docker image (`ADR/smaller-docker-image.md`)
- Single stage on `python:3.11-alpine3.23`. Debian's ffmpeg package brings LLVM and Mesa,
  so don't move back to `slim` with `apt-get install ffmpeg`.
- Python packages install as **musl wheels only**; there is no compiler in the image.
- `.dockerignore` is an allow-list: a new `COPY` in the `Dockerfile` needs an entry there.
- `test-docker/check_ffmpeg.py` runs the app's ffmpeg features inside the image. Extend it
  when the app starts using another codec or filter.

### Configuration
Environment variables for deployment:
- `APP_USERNAME`: Authentication username (default: 'user')
- `APP_PASSWORD`: Authentication password (default: 'password')  
- `SECRET_KEY`: Flask session secret (change in production)

### User-changeable login password (`/change-password`)

The login **password** is user-changeable at runtime via the `/change-password` slash
command (also reachable from `/settings`), which POSTs `{current, new, confirm}` to
`@login_required POST /api/change-password` in `routes/auth.py`. The username stays env-driven.

Storage lives in `auth_store.py`, which writes a salted, memory-hard **scrypt** hash
(implemented directly against `hashlib.scrypt` — the pinned Werkzeug 2.3.7 predates
`generate_password_hash(method="scrypt")`, so we don't depend on werkzeug's helper) to
`/app/workflows/.auth.json` (`COMFY_WORKFLOW_DIR/.auth.json`), written atomically with
`0600` perms. This path is chosen deliberately: it's the only writable, **non-encrypted**
mount that survives a push-to-portainer redeploy — the encrypted `IMAGES_DIR` is ruled
out, and the container's writable layer is wiped on redeploy.

Precedence (`auth_store.verify_password`): once a password has been set via the UI, the
stored hash is **authoritative** and the env `APP_PASSWORD` **no longer works** (it is
only a first-boot bootstrap). **Reset** = delete `~/comfy-workflows/.auth.json` on the
host to revert to `APP_PASSWORD`.

Notes: `SECRET_KEY` is intentionally **never** touched here (it doubles as the LUKS
passphrase for the encrypted volumes). The hash file is dot-prefixed so workflow `*.json`
globs skip it, and it sits outside `IMAGES_DIR` so the `/api/settings-backup` bundle
(which only zips `IMAGES_DIR`) never carries password hashes off the box. Login/change
are still cleartext-in-transit (no TLS/CSRF layer) — the improvement is at-rest hashing
plus user self-service, not transport security.

### Password-derived LUKS keys (re-keying)

**Implemented** (see `ADR/archive-rekeying.md`). The LUKS passphrase for **both** the
archive and output volumes now depends on the login password, so a leaked compose file
(`SECRET_KEY`) alone no longer decrypts the archives.

- **`crypto_key.py`** — `derive_passphrase(secret_key, password)` = `sha256(secret_key
  \x00 password)` (**pinned**); `effective_passphrase(...)` returns `SECRET_KEY` until a
  UI password is set (bootstrap), the derived value once set, and raises
  `VolumeLockedError` if set-but-not-logged-in. `services.auth_state.effective_passphrase()` wraps it and
  is used at every volume-open site (`api_archive`, `api_fscheck`, `api_host_mount`).
- **In-memory password** (`auth_store.set_session_password`/`current_password`) — the
  plaintext login password, held in memory after login, never persisted; gone on restart.
- **Re-key on change** (`services.rekey.rekey_and_commit`, `/api/change-password`): under
  `archive_lock`, header-backup → add-key old→new (+ recovery on first set) → **commit**
  (save hash + set in-memory password) → remove-key old. Password is persisted only after
  the new key is proven to open every volume, so "password changed ⟺ new key unlocks".
- **Agent actions** (`packaging/agent/archive-agent`): `add-key`, `remove-key` (refuses
  to drop the last working key), `header-backup` — keyslot-only, safe while mounted.
- **Lazy output mount**: once a password is set the output volume no longer auto-mounts
  at startup (`agent_client.py` skips it); it mounts on first login
  (`services.volumes.lazy_output_check_and_mount`, fsck-then-mount with the derived passphrase).
  `login_required` forces a fresh login when a password is set but the process holds none
  (stale cookie after restart). Consequence: **no images/sessions until login** after a
  restart.
- **Storage readiness (`/api/storage-status`)**: the lazy mount runs on a background
  thread, so for the first seconds after login `IMAGES_DIR` is an empty stand-in
  directory. Every endpoint backed by it — macros, aliases, chats,
  images, settings-backup — is wrapped in `@requires_output_storage` (`routes/decorators.py`) and
  answers **503** until the mount lands, rather than reading an empty dir (which the UI
  cached as "no macros" for the life of the page — you had to sign out and in again) or
  writing under the mountpoint (which then vanishes beneath the mount). The client polls
  `/api/storage-status` (`{encrypted, ready}`) at page load and only then fetches the
  catalogues and resumes a running sequence run (`chat.js`), showing a "🔒 Unlocking
  encrypted storage…" bubble while it waits.
- **Recovery keyslot**: a one-time random recovery passphrase is generated on the first
  password set, added to a spare keyslot on each volume, and shown **once** in the
  change-password UI (`commands/server.js`) — never stored server-side. Forgotten password +
  lost recovery key = archive unrecoverable.
- **`~/dot-files/scripts/m`** (separate repo) prompts for the password when the compose
  `APP_PASSWORD` is superseded, priming the app's in-memory password for host-mount.

### Idle session lock (`idle_lock.py`)

The in-memory password and the mounted output volume used to persist for the whole
life of the process, so a box left alone overnight sat decrypted. After
`IDLE_TIMEOUT_SECONDS` (default `7200`; `0` disables) with no activity, the app logs
everyone off, forgets the password and closes both volumes. **A restart, an idle
lockdown or a `/logoff` means the next request lands on `/login`**, except that after an idle
lockdown `/chat` signs in again by itself for 24 hours (`ADR/chat-remembered-login.md`).

- **`/logoff` (and the header *Sign out* link) do the same thing on demand** — see the
  "On-demand lockdown" section below. The lockdown body lives in `services.lockdown.lock_down()`;
  `idle_lock_down()` is now just that plus the idle-specific log line.

- **`idle_lock.py`** holds one activity timestamp plus a watchdog daemon thread that
  ticks every `TICK_SECONDS`. `configure(timeout, on_idle, is_busy)` wires it from
  `app.py`; it never imports `app`, so it is testable standalone. A watchdog rather
  than a re-armed `threading.Timer` (the auto-purge pattern) because activity fires
  on *every* request and re-arming would spawn a thread each time.
- **Started lazily, never at import** — gunicorn sets `preload_app = True`, so the
  module is imported pre-fork and threads don't survive `fork()`.
  `mark_activity()` calls `ensure_started()`, creating it in the worker.
- **Activity is marked inside `login_required`**, not a `before_request` hook — the
  Docker healthcheck polls `/health` unauthenticated and would otherwise reset the
  clock forever.
- **`lockdown.idle_busy()`** suspends the clock while any job is non-terminal. Essential:
  a `sequence-run` drives its loop in a daemon thread for up to
  `COMFY_POLL_TIMEOUT_SECONDS` (4h) with zero incoming requests, so a
  request-timestamp-only clock would unmount the output volume from under it.
- **`lockdown.idle_lock_down()`** takes `archive_lock` then `output_mount_lock`, both
  **non-blocking** — it returns `False` and is retried next tick rather than leaving
  a half-locked state. It force-unmounts the host bind (`m`/samba) if active, closes
  the archive, unmounts output, then clears the password and bumps the auth epoch.
- **Auth epoch** (`services.auth_state.current_auth_epoch`/`bump_auth_epoch`) — session cookies are
  signed with the stable `SECRET_KEY` and carry no expiry, so a bump is the only way
  to revoke them all. Needed because `login_required`'s existing "password set but
  none in memory" check doesn't fire in bootstrap mode. Cookies with no epoch key
  default to `0` so pre-upgrade sessions stay valid until the first lockdown.
- **Recovery is free**: `login()` already calls `volumes.start_lazy_output_mount()`, which
  is idempotent and re-opens the output volume.
- **Caveat**: the idle clock tracks *app* activity, which samba traffic does not
  touch — a long unattended copy over the `m` host mount can be cut off. Re-run `m`.

### On-demand lockdown (`/logoff`, `/logout`)

`/logoff` re-locks the appliance without waiting for the idle timeout: it closes both
encrypted volumes, forgets the in-memory password, revokes every session cookie and
sends the browser to `/login`. It is the same `lockdown.lock_down()` the idle watchdog runs.

- **`/logout` was the trap this fixes.** It used to pop the session cookie and *nothing
  else* — both volumes stayed mounted, the plaintext password stayed in memory (so the
  LUKS key was still derivable) and, because it never bumped the auth epoch, every other
  outstanding cookie stayed valid. "Sign out" looked like it secured the box and didn't.
  It now performs the full lockdown, so there is exactly one way to leave.
- **`POST /api/logoff`** (`@login_required`) is the real implementation; `GET /logout`
  is the no-JS/bookmark fallback running the same sequence. The header link
  (`templates/index.html`, `#sign-out`) is wired in `chat.js` to call
  `handleSlashCommand('/logoff')` rather than navigate, so a refusal shows up as a chat
  message instead of a silent bounce.
- **Refuses rather than half-doing it**, in both directions: while any job is
  non-terminal (`logoff_refusal()`, the same `TERMINAL_STATUSES` check `idle_busy()`
  uses — a sequence run can go 4h with no request, and unmounting the output volume
  under it loses its work), and when `lock_down()` returns `False` because
  `archive_lock`/`output_mount_lock` is held. Both answer **409** and **leave the
  session signed in** — signing out of a still-open appliance is the very thing being
  removed.
- **`idle_lock.note_locked_down()`** is called at the end of `lock_down()` so the
  watchdog doesn't repeat the work — and mislog it as an idle lockdown — when the clock
  later runs out. `mark_activity()` clears the flag again on the next login.
- **Cost:** every sign-out now pays the lazy output re-mount on next login (the
  "🔒 Unlocking encrypted storage…" bubble). That is the point, but it makes signing
  out non-trivial where it used to be free.
- **Test note:** a lockdown bumps the process-global auth epoch, which revokes the
  forged `sess['authenticated'] = True` sessions the rest of the suite relies on. Any
  test that triggers one must save and restore `services.auth_state._auth_epoch` (see
  `tests/test_logoff.py` and `tests/test_idle_lock.py`).

### Talking to the server (`static/js/api.js`)

Every request and job stream goes through `api.js`; ESLint forbids `fetch` and
`EventSource` anywhere else. See `ADR/api-client.md`.

- `api(url, {json, fallback, …})` resolves to the body and throws `ApiError`
  (`status`, `data`) on a non-2xx, a non-JSON body or a body with `error`, so callers
  don't check for it. `json` implies POST.
- An expired session is handled there (redirect to `/login`). `isStorageLocked(err)`
  tests for the 503 of `@requires_output_storage`.
- `streamJob(jobId, {progress, tick, done, error, cancelled, lost, …})` watches a job.
  It closes itself on a terminal event; `lost` is a dropped connection. A caller that
  reattaches to a run must skip per-shot events until `caught_up`.
- Cancel with `cancelJob(jobId)`.
- Tests stub `globalThis.fetch` with `{ok, status, text()}`.

### Chat media and server-run rendering (`media.js`, `sequence_stream.js`)

See `ADR/chat-media-and-run-stream.md`.

- **A new overlay button is one entry in `OVERLAY_ACTIONS`** (`media.js`), plus its CSS
  position by class name. Array order is DOM order. Use `needsIdle` for a button that
  starts a job, `sync` for one whose look follows state, and `whileDisabled` /
  `restoreOnFailure` for the disable-run-restore patterns.
- The jobs themselves stay in `chat.js` and reach `media.js` through `initChatMedia`.
- Pre-run dialogs (`showI2IDialog`, `showRegenDialog`) are one builder in `dialogs.js`.
- `sequence_stream.js` draws server-driven runs, one function per job event. A new event
  goes in `RUN_EVENTS` (always handled) or `SHOT_EVENTS` (skipped while replaying).
- `grids.js` and `slideshow.js` still render media on their own.

### Slash commands (`commands.js`, `static/js/commands/`)

Each command is **one registry entry**: `{ name, usage, summary, args, help, notes?,
run(ctx) }`. `/help` and the autocomplete list are generated from the registry, so there
is nowhere else to describe a command. See `ADR/command-registry.md`.

- **To add a command**, add an entry to the matching `commands/<area>.js`. A new area
  module also needs listing in `commands/index.js`. `createRegistry` throws on a
  duplicate name or a missing description.
- `ctx` is `{ raw, parts, cmd, deps, dispatch, commands, gridRunners,
  runDefaultMacroOnImage }`. **Return a promise** if a macro should wait for the command.
- A command echoes the user's line itself (`addMessage('user', …)`), **once**; the
  dispatcher only echoes unknown commands.
- `commands.js` holds only `makeCommandHandler`: dispatch, `newChat` and the default
  macro runner.
- Tests load the real modules over `tests/js/helpers/fake_dom.js`
  (`tests/js/commands.test.js`).

### Media right-click menu & per-image seeds (`mediamenu.js`, `seed_store.py`)

Right-clicking any generated image or video opens an in-app menu — **Save**, **Copy**,
**Copy seed**, **Inspect…** — instead of the browser's. Two motivations: `.img-wrap` had run out of
edges (twelve `img-*` hover buttons, one per corner and side), and `/getseed` could only
ever offer the *most recent* seed, which is rarely the image you are looking at.

- **One delegated `contextmenu` listener on `document`** (`initMediaMenu`, called from
  `chat.js`), not per-render wiring. The `/images/...` URL is already the identity key
  everywhere, so a single handler covers chat bubbles, the `/review-all` and
  sequence-review grids, the slideshow and the lightbox — including `grids.js` and
  `slideshow.js`, which render media without going through `appendChatImage`. Gating on
  the `/images/` prefix leaves the native menu over mask/crop editor canvases,
  `/references` thumbs and `/references-file/` previews. **Shift+right-click** always
  falls through to the browser menu (a `<video>`'s playback-speed and PiP entries live
  there).
- **Copy image needs a secure context.** `navigator.clipboard.write` exists only under
  HTTPS or localhost, and the appliance is normally reached over plain HTTP on a LAN
  address, so the row is feature-detected and becomes **Copy image address**
  (`writeText`) when unavailable. When it *is* available the blob is transcoded through a
  canvas to PNG first — Chrome and Firefox accept only `image/png` in a `ClipboardItem`,
  but the gallery also holds `.webp`/`.jpg`. Video is address-only. The `ClipboardItem`
  is built from a **promise**, not an awaited blob, so `write()` is called synchronously
  inside the click handler (Safari discards the user gesture otherwise); older Firefox
  rejects that form and falls back to copying the address.
- **`seed_store.py`** is the per-image seed index: a flat `{filename: "seed-as-string"}`
  map at `SEEDS_FILE` (`.seeds.json` under `IMAGES_DIR`). Dot-prefixed, and
  `select_images()` filters on `MEDIA_EXTS`, so it is never listed by `/api/images` nor
  swept into an archive. Read by `GET /api/image-seed/<filename>`, which the menu calls
  on **open** so the row can say up front whether there is a seed to take. Seeds are
  strings on the wire for the same reason `/api/last-seed` uses them — a 64-bit seed does
  not survive a JS `Number`.
- **No in-memory cache, deliberately.** `IMAGES_DIR` is the lazily-mounted encrypted
  output volume, so a dict loaded before the mount lands would cache the empty stand-in
  directory for the life of the process — the exact failure `@requires_output_storage`
  exists to prevent. The file is small and generations are seconds apart.
- **Written for every job kind.** `edit_graph` returns the graph's seed
  for every run and `collect_outputs` calls `record_seeds()` after the output files
  are renamed, so face-detail, upscale, i2i, inpaint, remove and each sequence-run shot
  all get a recorded seed — none of which `/getseed` ever covered. `set_last_seed` stays
  gated on `track_seed`, so `/getseed` semantics are unchanged. Best-effort: a failed
  write must never cost the user an image.
- **Bounded and self-healing.** Past `SEED_STORE_MAX` (5000) the store drops entries whose
  image is gone, then oldest-first — so `/api/archive`, which *moves* files out of
  `IMAGES_DIR`, needs no hook. `DELETE /api/images/<name>` and `DELETE /api/images` prune
  eagerly as well.
- **Copy seed reuses `/getseed`'s pipeline entirely**: it sets the same one-shot
  `state.reuseSeed`, consumed by `runGeneration` and cleared after the response is
  accepted, so it inherits the same scope — **t2i / i2v / t2v only** — and
  `/getseed-reset` clears it. `newChat()` now resets it too (it previously did not, so a
  pin leaked into the next chat).
- **Inspect…** (`media_metadata.py`, `GET /api/image-metadata/<filename>`,
  `renderMetadataTable` in `utils.js`) posts the file's embedded ComfyUI metadata as a
  table in the chat, with a 📋 per row. It is pure Python with no Pillow: PNG
  `tEXt`/`zTXt`/`iTXt` chunks, WEBP EXIF (`Prompt:`/`Workflow:`), and video container
  tags via `ffprobe`, including VHS's packed JSON `comment`. Readers are best-effort and
  never raise. Prompts, sampling, models and size are summarised via the `SUMMARY_INPUTS`
  allow-list, with seeds as strings. The graph rows copy **compact** JSON, which pastes
  into ComfyUI. Copy goes through `copyText` (`mediamenu.js`), which falls back to
  `execCommand('copy')` outside a secure context. Copy address uses it too. See
  `ADR/media-inspect-metadata.md`.
- **Archive media gets the menu too.** `/archive-file/` URLs (the `/archive-explore`
  grid and the lightbox/slideshow it opens) are accepted alongside `/images/`. Inspect
  goes to `GET /api/archive-metadata/<path>`, which resolves through `_archive_path`
  and renews the browse lease. Copy seed becomes a disabled *No seed (archived)* row,
  because `seed_store` is keyed on gallery filenames and archiving renames files.
- **Not retroactive**, and **archived images lose their seed**: the map is a convenience
  index, not provenance. iOS long-press is unsupported — desktop and Android Chrome both
  fire `contextmenu`, iOS Safari does not, and a synthetic touch-hold would collide with
  the pinch/swipe handlers in `lightbox.js` and the drag-sort in `grids.js`.

### Multi-face face-detail (👥, `facemulti.js`, `face_multi.py`)

The 👤 Face detail dialog has a **👥 Multiple faces…** button (`showI2IDialog`'s
`extraAction`). It opens an editor where up to 4 faces are painted on coloured layers
(1 red, 2 green, 3 blue, 4 yellow; keys `1`–`4`), each with its own prompt. On Apply,
each painted face's mask goes to `/api/upload-mask`, and the tokens are posted to
`POST /api/face-detail-multi`. The result appears in the usual comparison slider. See
`ADR/multi-face-detail.md`.

- **Server-side, using Pillow** (the first server-side image library;
  `requirements.txt`). For each face,
  `run_face_detail_multi` (`generation_service.py`):
  1. takes a square around the mask: `max(w,h) + 2×margin`, capped at the image's
     shorter side and shifted, not shrunk, at an edge;
  2. upscales it to 1024 if smaller;
  3. runs the face-detailer over the square, with that face's prompt and LoRAs;
  4. scales the result back down and pastes it on with an alpha that ramps across
     the margin band (`feather_alpha`; margin 0 gives a hard paste).
- **One output image.** The per-face ComfyUI outputs, the crops
  (`FACE_MULTI_INPUTS_DIR`, `.face-multi-inputs/`) and the masks are always deleted.
  No seed is recorded for the composite.
- **Mask tokens are resolved last** in the route, so a 400 doesn't use them up.
- **Per-chat memory**: `state.faceMultiPrompts` (4 × string|null) and
  `state.faceMultiMargin` (default 20, 0–100 in the UI, 0–200 on the server). Both are
  in the session save/restore (always normalised on restore), the `/settings-save`
  stack, `newChat` and `/settings`. *Reset* in the editor clears the masks and the
  remembered prompts.
- **Shared brush code** now lives in `editors.js`: `sizeCanvasesToImage`,
  `brushStroke`, `createBrushCursor`, `binaryMaskCanvas`, `canvasHasPaint` and
  `uploadMask`. All three brush editors use it. A fourth should too, rather than
  copying it.

### Character sheet (`/character-sheet`, `charsheet.js`, `character_sheet.py`)

`/character-sheet` turns one head-and-shoulders portrait into a white 3840×2160 sheet for
reference-to-video models (MiniMax H3 R2V). It runs the **current image2image workflow**
once per panel: portrait, front/side/rear full body, and neutral/smiling/shocked
expressions. See `ADR/character-sheet.md`.

- **The table** has an input box (drag from chat, or a desktop file via
  `/api/import-image`) and seven prompt|result rows, each with ↺ in the corner to re-run
  that panel. **Generate** posts every panel to `POST /api/character-sheet`, sending
  existing results as `cached`. The server runs only the missing panels and then
  composites, so a regenerated panel gets folded into a fresh sheet.
- **Layout lives in `character_sheet.PANELS`**: generation size and sheet box per key.
  The client knows only keys, labels and default prompts (`CHARACTER_SHEET_PANELS` in
  `utils.js`). Keep the keys in step.
- **`<WIDTH>`/`<HEIGHT>`**: new optional bare-numeric tokens for i2i templates, filled
  from `out_width`/`out_height`. With no explicit size they fall back to the source
  scaled to 1 MP, snapped to 32 (MiniMax H3 image needs 32), so plain ✨ i2i is unchanged. Both `width`/`height`
  pairs in `klein9b-image-edit.json` (latent and `Flux2Scheduler`) use them.
  `minimax-h3-image-edit.json` feeds them to `MiniMaxH3ImageConditioning`, and also
  tells its prompt-enhancer `User Aspect Ratio Selection: <WIDTH>:<HEIGHT>` (a string use
  of the tokens) so the expanded caption frames for the panel shape, not the source. A template
  without them still works, but the panels come out squarish and letterboxed.
- **Denoise is fixed at 1.0.** Panel files are **kept**, because they are the cache.
  Full-body panels are trimmed of near-white borders before fitting, so the three
  figures are the same scale.
- **New SSE events**: `panel_start {key}` and `panel {key, url}`. `done`, `error` and
  `cancelled` carry `panels`.
- **`state.characterSheet`** is saved with the session (and redrawn on restore, like
  `/video-story`), reset by `newChat`, and not in `/settings-save`. Chat delete removes
  its panels (`session_media_filenames`); its source counts as a reference.
- **👤 on a panel** runs the chat's face-detail dialog and job, then shows the usual
  before/after slider in that cell (no 1+2). `runGeneration`'s `compareInPlace` option
  hands the result back instead of building a chat slider. A pending one is held in
  `faceJobs` and locks the sheet.
- A drop zone that handles a desktop file sets `e.comfyDropHandled`, so the page-wide
  drop handler doesn't also import the file into the chat.

### Full-screen editing (`/edit`, `edit_stage.js`)

`/edit` opens the newest session image full screen with the chat's overlay buttons and
right-click menu; ← older, → newer, videos skipped. See `ADR/edit-fullscreen-command.md`.

- **The stage wraps the real `.img-wrap` where it sits in the chat**, so
  `runGeneration`'s in-place replacements work unchanged. Don't give `#messages`,
  `.message` or `.bubble` a `transform`, `filter` or `contain`: it would trap the stage.
- **One image box** (`--edit-x/y/w/h`, set in JS) is shared by the image, the slider and
  the editors; controls go in the `--edit-strip` below. A new full-screen editor needs a
  `body.edit-mode` rule and an entry in `EDITORS`.
- While open, `addMessage` posts to `.edit-dock` (`setMessageHost` in `dom.js`).
- The arrows are held by `isHeld`: a comparison, a dialog, or `.job-running`, which
  `runGeneration` puts on the media it will replace.

### Privacy mode (`/privacy`, `privacy.js`)

`/privacy` toggles a `privacy-mode` class on `<body>`; CSS in `chat.css` then covers every
`.img-wrap`, `.review-thumb` and `.composite-cell` with an opaque `::after` panel that
lifts on `:hover` (`pointer-events: none`, so clicks, drags and the right-click menu still
work). See `ADR/privacy-mode.md`.

- **Per browser, not per chat**: `localStorage['privacy-mode']`. It is deliberately **not**
  in session save/restore, the `/settings-save` stack or `newChat`.
- The inline script in `templates/index.html` applies the class before `chat.js` renders
  media, so nothing flashes on reload. The header shows `🙈 privacy` while it is on.
- A new inline media container needs adding to the CSS selector list to be masked. The
  lightbox and slideshow are intentionally left unmasked.

### Prompt tree editor (`/prompts`, `prompts.js`, `prompt_tree.js`, `prompt_store.py`)

`/prompts` opens a tree editor over a user-structured prompt database. The database is
one XML document at `PROMPTS_FILE` (`IMAGES_DIR/.prompts.xml`, on the encrypted volume):
`<prompts>` holds `<prompt name="…">` nodes, and below them the user adds whatever tags
they like. See `ADR/prompt-tree-editor.md`.

- **Rules live in two places, so change them together**: `prompt_store.validate`
  (server) and `prompt_tree.js` (client). They are:
  - top level is only `<prompt name>`, and `prompt` appears nowhere else;
  - tags are XML names;
  - **text only on leaves**;
  - no other attributes, except `id` anywhere, and `disabled="true"`, `enum` and
    `pick` below the top level (see enum references below);
  - no DOCTYPE or ENTITY declarations, and at most 2 MiB.
- **`prompt_tree.js` is pure** (a hand-written XML parser, because Jest has no
  DOMParser). It holds the serialiser, `joinPromptText` (Copy text: leaf texts as
  sentences) and copy-on-write path operations, and it is unit-tested. Nodes carry an
  editor-only `uid`, never serialised, so expanded and selected state survive edits.
- **Save is whole-document with an optimistic revision**: `PUT /api/prompts
  {xml, base_revision}` answers 200, 400 (invalid) or **409** with the current copy. On a
  409 the server copy wins. Both routes use `@requires_output_storage`, and there is no
  in-memory cache (lazy mount).
- **Clipboard works over plain HTTP**: Ctrl+C/X/V on the focused tree go through the
  `copy`/`cut`/`paste` events. The menu's Paste falls back to a paste dialog when
  `clipboard.readText` is absent.
- **Pasting whole `<prompt>`s always lands at the top level**, so copy-then-paste
  duplicates a prompt.
- **Drag & drop** uses HTML5 DnD: the top or bottom quarter of a row drops before or
  after it, the middle drops inside. The drag also carries `text/plain`, so a node
  dropped on the chat box inserts its text. **Ctrl-drag** (or Alt/Option) copies
  instead (`copyNodesTo`), under the same placement rules; a copied prompt gets
  "(copy)". See `ADR/prompt-tree-ctrl-drag-copy.md`.
- **The right-click menu shell is shared**: `openContextMenu` in `mediamenu.js` now
  serves both the media menu and the tree.
- **Not session state**: it is global, like macros. It is included in
  `/api/settings-backup` as `prompts.xml`, and a backup-ZIP restore restores it.
- Externally written XML must escape `<` in text, as in `&lt;lora:x:1&gt;`.
- **Sequence / Video Sequence** (right-click a top-level prompt whose name contains
  "sequence"): runs `/sequence <prompt …>…</prompt>` or `/video-sequence …` through the
  command dispatcher (`sequenceCommandLine`). The XML is as Copy gives it, except that
  text is left unescaped so `<lora:…>` tags arrive as written. Greyed out while a run is
  in progress.
- **Enum references** (`ADR/prompt-tree-enum-references.md`): right-button drag a node
  with children and pick **Reference as enum** to get a combo box choosing one of them.
  Stored as `<tag enum="SOURCEID" pick="CHILDID" />`, a live link. Copy, Copy text and
  drag-to-chat go through `resolveNode`, which puts the picked child in its place; Cut,
  Duplicate and Copy all XML keep the link. `insertAt` renames clashing ids, so anything
  that adds nodes must go through it. A dangling link is valid and shows ⚠. The right
  drag is tracked by hand and swallows `contextmenu`, which fires on mousedown on
  Linux/macOS and after mouseup on Windows.
- **Several nodes** (`ADR/prompt-tree-multi-select.md`): Ctrl-click adds to
  `selectedUids`, and every action takes the whole selection. Change it only through
  `setSelection`, get an action's targets from `groupOf(uid)`, and give the tree operations
  (`moveNodes`, `copyNodesTo`, `removeNodes`, `setDisabledAt`) lists of paths.
- **Disable / Enable** (right-click, or Space on the selection; any node but a
  top-level `<prompt>`) sets
  `disabled="true"`. The node is kept and saved, but **Copy** and **Copy text** (and
  drag-to-chat text) leave it out; Cut, Duplicate and Copy all XML stay lossless. See
  `ADR/prompt-tree-disable-node.md`.

### Generation progress bars (`comfy_progress.py`)

The generation bubble used to show an indeterminate marquee for the whole render.
ComfyUI publishes step counts **only** on its WebSocket (`ws://<host>/ws?clientId=…`) —
`GET /history/<prompt_id>`, which `poll_status` polls, stays empty until the prompt
finishes — so `ProgressListener` reads that feed on a per-job daemon thread and reduces
it to a snapshot the job thread reads. See `ADR/generation-progress-bars.md`.

- **It rides the existing tick.** `_run_generation_core` already emitted
  `{"type":"tick"}` every ~2s from `poll_status`'s `"."` heartbeat, and nothing consumed
  it; the snapshot is merged into that event, so **the bar adds no SSE events** and
  `poll_status` is untouched. A bare `{"type":"tick"}` is exactly what a run with no
  listener sends, so nothing regresses when the feed is unavailable.
- **`client_id` was already on the wire.** `ComfyServer` generates one and sends it with
  every `POST /prompt`; ComfyUI routes that prompt's messages to the socket that
  connected with the same `clientId`. The listener is started **before** the submit —
  ComfyUI buffers nothing, so a socket opened afterwards misses the opening messages —
  and `bind(prompt_id)` supplies the filter once the submit returns.
- **Percent is weighted by node cost**, not by node count: `(finished weight + running
  node's step fraction × its weight) / total weight`, clamped **non-decreasing**
  (multi-pass graphs re-run their samplers). `node_weights_for()` splits the submitted
  graph into three tiers — the **samplers own 85%** (`SAMPLER_SHARE`) of the bar between
  them, divided in proportion to their step counts; VAE decode / video encode /
  save-video are **5×** (`HEAVY_WEIGHT`) an ordinary node; everything else is 1. A node
  counts as a sampler iff its `class_type` matches `/sampler/i` **and** it takes a latent
  — that second test is what keeps `KSamplerSelect`, which merely picks a sampler, out of
  the 85%. Steps come from the sampler's own `steps` input, else a bounded walk upstream
  to the `BasicScheduler`/`LTXVScheduler` feeding its `sigmas`, else 20; because the
  weights are read off the **submitted** graph, the `/video-settings` steps override and
  the accelerator LoRAs' 4/8 steps are already baked in. A graph with no recognised
  sampler falls back to the old uniform accounting. The shares are estimates, not measured
  timings, so the caption (`Sampling — step 12/20 · node 7/23`) still carries the honest
  number.
- **`progress_state` arrives before `executing` for the same node**, so `executing` may
  only retire the *previous* node when it names a different one. Retiring the node it
  names marked every node finished the instant it started — invisible under uniform
  weighting, but it gave the sampler its whole 85% before step 1 and then froze the bar,
  since `_recompute` skips the step fraction of a node already counted as done.
- **`progress_state` is not the whole graph.** Against ComfyUI 0.34.2 it lists only nodes
  it holds progress records for — one that arrived via `execution_cached` never appears.
  Its finished nodes are **unioned** into the known set; replacing it made progress drop
  back on every such message, visible only as a frozen bar because the monotonic clamp
  swallowed the regression.
- **Telemetry, never a dependency.** No `websocket` module, a refused upgrade, a read
  error — `latest()` returns `None` and the UI keeps the marquee; the construction is
  `try/except`-wrapped at the call site too. `COMFY_WS_PROGRESS=0` disables it.
- **Replay collapses stale ticks** (`api_progress`): a tick is volatile state, not
  history, so a reattaching client gets only the newest one instead of thousands.
- **Scope**: every ComfyUI kind, since they all funnel through `_run_generation_core` —
  t2i, i2v, t2v, face-detail, upscale, i2i, inpaint, remove, and each sequence-run shot
  (`openShell` gained the bar it never had). `/fscheck` and `/api/archive` have no step
  data and keep the marquee; `/jobs` still shows only a status label.
- Client helpers `progressPercent`/`progressCaption` are pure and live in `utils.js`
  (unit-tested); `.determinate` on `.progress-bar-wrap` is what kills the CSS animation.

### Generation pipeline (`generation_pipeline.py`)

Every ComfyUI run is one frozen `GenerationRequest` (with `VideoSpec` and
`ReferenceSet` blocks) passed to `_run_generation_core(job_id, channel, cancel_event,
request, retry_event=None)`. See `ADR/generation-core-stages.md`.

- **A new generation input** is a field on `GenerationRequest`, used in a stage. Loops
  vary a shared request with `dataclasses.replace`.
- **Stages**, in order: `build_mapping` → `upload_inputs` (returns an `UploadPlan` of
  the graph edits that follow) → `edit_graph` → `_submit_and_poll`
  (`generation_service.py`) → `collect_outputs`.
- **`edit_graph` order**: node pruning runs before the UI→API conversion, model variant
  selection after it.
- Stages take the server and `send` as arguments and never touch `jobs`, so
  `tests/test_generation_pipeline.py` needs no ComfyUI.

### Server-side batch runs (`/api/batch-run`)

The commands that used to loop in the browser — `/iterations`, `/multi-prompt`,
`/t2i-workflow-iterate`, `/i2v <N>`, `/face-detail <N>`, `/face-detail-session`, and a
typed prompt while `/face-detail-auto` is on — build a step list and post it once. The
server runs the steps in order and records each result into the session, so the chain
survives the tab closing. See `ADR/server-side-batch-runs.md`.

- **One runner, two run kinds.** `_StepRunner` (`generation_service.py`) holds what a
  server-driven run is built from: `run_stage` (pause-on-failure ⟳ retry), `record`,
  `run_still` (generate → auto face-detail → auto video) and `finish`.
  `run_sequence_run` and `run_batch_run` both use it. Change it once, for both.
- **Steps**: `{kind: t2i|t2v|i2v|face-detail, prompt, workflow?, label?, image?,
  last_frame?, sourcePrompt?, videoMeta?}`. `routes.parsers.parse_batch_run` resolves each one
  (workflow allowlist per kind, image Paths) and validates each settings block (`t2i`,
  `video`, `face`) only if a step needs it, so a bad request is a 400 before any job
  starts. Capped at `BATCH_MAX_STEPS`.
- **Prompts are built client-side** for explicit steps (`buildI2vSteps` /
  `buildFaceDetailSteps` in `utils.js`, using the single-image buttons' helpers), which
  keeps FL2VA end-frame prompts exact. Only the auto face-detail on a t2i step derives
  its prompt server-side (`prompt_builders.py`).
- **Recording**: i2v and face-detail results are stored against the *source* image's
  prompt/meta, with the run prompt as the user line (`message_prompt`), as the
  single-image buttons store them. A face-detail step keeps its source. Image reference
  slot 1 is dropped for an i2v step whose source it is. `/getseed` pins the first
  t2i/t2v/i2v step only.
- **Client**: `runBatchJob` (`chat.js`) renders through `attachSequenceRunStream`
  (`sequence_stream.js`). A
  shot's `stage` picks its user-line prefix (`runStagePrefix`) and its `label` trails
  its status lines. `isLiveRunKind` lets reload/`/session-load` rejoin `batch-run` jobs.
  The promise resolves at the end of the batch, so macros awaiting a command still wait.
- A typed prompt uses a batch only for `iterations > 1` or auto face-detail outside
  `/t2v`; a single prompt keeps `runGeneration`. **Macros stay client-side**, and their
  plain steps are now the only callers of `runGeneration`'s client auto face-detail
  pass. `/upscale <N>` is still a client-side chain.

### Workflow kinds (`config.WORKFLOW_KINDS`, `workflow_types.js`)

The nine workflow families (generation, face-detail, upscale, …) are described by one
table on each side. See `ADR/workflow-kind-table.md`.

- **A new kind is one entry in each**: `config.WORKFLOW_KINDS` (key, error label,
  default; the folder and listing URL follow from the key) and `WORKFLOW_TYPES` in
  `static/js/workflow_types.js` (state field, session key, command, wording). The listing
  route, `/<x>-workflow` and `-reset` commands, `/workflows` row, `/settings` row and
  session setting are generated. A pinned URL in `tests/test_url_map.py` and a sample in
  `tests/js/settings.test.js` still need adding.
- Server code lists with `catalogue.list_workflows(kind)` and reads
  `config.WORKFLOW_KINDS[kind].directory` / `.default`. Tests redirect a kind with
  `patch_workflow_dir(kind, path)` (`tests/workflow_kinds.py`).
- Client code asks `activeWorkflow(kind)` (`state.js`): the chat's pick, else the
  server default (`DEFAULT_WORKFLOWS` from the template).
- Never rename a `sessionKey`: saved chats depend on it.

### Local LLMs (Basalt: `basalt.py`, `gpu_engine.py`)

`/llm`, LLM chats and the non-Grok side of `/sequence`, `/video-sequence` and `/video-story`
ask Basalt, an OpenAI-style LLM server on the ComfyUI host (`BASALT_PORT`, 8080). See
`ADR/basalt-llm.md` and `ADR/engines-side-by-side.md`.

- **Basalt and ComfyUI both stay running, but only one has models loaded.** `gpu_engine.py`
  hands the GPU over by unloading. `llm_session` unloads ComfyUI (`/free`) but refuses while
  ComfyUI has work (its `/queue`, or `busy_job_on` in our job table). `ensure_comfy`, called by
  `_run_generation_core`, unloads Basalt after the LLM requests in flight. An engine that is down
  is started, and one that won't unload in `ENGINE_UNLOAD_TIMEOUT` is stopped, via ComfyTray.
- Judge ComfyUI's memory by `vram_free`, never `torch_*`: those miss DynamicVRAM. Ask the tray
  before probing a Basalt that may be stopped, which takes the whole probe timeout.
- Anything else that needs ComfyUI up outside `_run_generation_core` must call `ensure_comfy`,
  and any LLM request must go through `ask_basalt` (`generation_service.py`).
- Only catalogue hosts are switched. Tests that use made-up hosts therefore make no probes.
- `basalt.chat` streams, checks for cancel on every line, ignores thinking, sends
  `max_tokens: 0` (all the context left) and drops the oldest turns when the context is full.
- `/health` answering 200 means Basalt takes requests, not that a model is loaded. Requests
  wait for the load.

### LLM replies (`/llm`, `commands/llm.js`)

`/llm [-image] <prompt>` shows the answer as plain text. Each question stands alone.

- `-image` (first or last word) sends the newest session image, as `/i2i` uses, as `image` on
  `/api/llm`. The model must have `vision` enabled in `basalt_config.json`.
- It is a background job with `kind="text"`, whose `done` event carries `text`. `/jobs`
  doesn't list it.
- Saved with the chat as `{role: 'bot', images: [], text, llm: true}`, from
  `bubble.dataset.llmReply`.

### LLM chats (`llm_chats.py`, `llm_chat.js`)

The sidebar's 💬 section. Messages go to a Basalt model, with pictures and videos attached.
See `ADR/llm-chats.md`.

- `state.chatKind` is `image` or `llm`, set by `newChat(kind)` and `restoreSession`. Code that
  runs for both kinds asks `isLlmChat()`.
- **The server is the only writer**: `doRecordSave` does nothing here. A turn is a background
  job that saves question and answer together at the end. The document is
  `{kind: "llm", system, settings: {server, model}, messages}` in `sessions/`.
- A chat has no file until its first answer; `new_llm_chats()` stands in for it.
- A turn's events are `delta`, `reset` (start the text again), `done` (`stopped`, `name`),
  `error` and `cancelled`. `leaveLlmChat` stops watching without cancelling.
- **A command works here only with `llmChat: { help, notes? }`** in its registry entry. *Sign
  out* passes `anyChat`.
- The default model is `BASALT_CHAT_MODEL`, `chat_default` in `GET /api/llm-models`.
- Draw model text only through `renderMarkdown` (`markdown.js`), which sanitises it. The
  libraries are in `static/js/vendor/`; don't edit them.
- Sound isn't supported yet: `attachFiles` and `parse_attachments` refuse it.
- Attachments upload before they are sent. Unsent ones are deleted by the page and by a daily sweep
  (`attachments.py`), which takes old files in `.references/` that no chat has. Anything new that keeps
  a file there must be counted by `attachments_in_use` (`persistence.py`). See
  `ADR/llm-unsent-attachments.md`.

### Tool permissions in LLM chats (`tool_permissions.py`)

Models are offered every tool, and the chat asks the user the first time one is used. See
`ADR/llm-tool-permissions.md`.

- `GatedTools` wraps each tool set. Never let `basalt.chat` have a set without it.
- A yes is saved in the chat document's `allowed`, a no lasts one answer. Only the server writes
  `allowed`; never move it into `settings`, which pages send whole.
- The card's text comes from the model: draw it with `textContent`.

### Adding a tool to LLM chats (`llm_tools.py`)

See `ADR/llm-tool-sets.md`.

- Subclass `ToolSet` (`definitions`, `ability`, `instructions`, `card`, `call`) and add it to
  `_llm_tools` (`generation_service.py`). `ToolSets` joins the sets for `basalt.chat`.
- Record what was done in `self.steps`, with a `kind`, and give that kind an entry in `STEP_KINDS`
  (`llm_chat.js`). They are saved as the answer's `steps`, and not sent back to the model.
- A refused call must return text starting with `Error`: that is what shows it to the user, as a `failed`
  step.
- Answers from before this have `web` instead of `steps`. Readers must accept both.
- A set that shows the model private things from outside the chat must add its `ability` to `PRIVATE`
  (`tool_permissions.py`), with words for it, which keeps it out of chats with web access.
- A limit on calls belongs to the set; `MAX_TOOL_ROUNDS` is for the whole answer.
- `basalt_messages` tells every chat today's date, in the time zone `TZ`.

### Python in LLM chats (`python_tools.py`, `packaging/sandbox/`)

`run_python` runs the model's code in the `python-sandbox` container, once the user allows it. Off
unless `PYTHON_SANDBOX_SOCKET` is set. See `ADR/llm-run-python.md`.

- **The isolation is the service's settings in `docker-compose.yml`**: no network, read-only, no
  capabilities for the code. Don't loosen them, give it a mount, or give the app the Docker socket.
- The container **exits after every run** and Docker restarts it; that is the clean-up. Restarts in
  `docker ps` are normal.
- After changing anything there run `./test-docker/test-sandbox.sh` (about a minute). Here the
  kernel has no memory cgroup, so one check runs only in CI.
- The live compose file and the Portainer stack carry their own copy of the service.
- What comes back is untrusted: `serve_reference` shows only media and makes the rest a download.
- `named_files` (`llm_chats.py`) gives attachments the names that the code sees. Names must not
  change as a chat grows.
- Never log code, output or file names.

### Documents in LLM chats (`documents.py`, `document_tools.py`, `pdf_text.py`)

Attached documents, data and source files (`DATA_EXTS`, in `config.py` and `llm_chat.js`) reach the
model as text: a short one whole, a long one's start, with `read_document` and `search_document` for
the rest. See `ADR/llm-documents.md`.

- PDFs are untrusted. Only `pdf_text.py` may open one: a separate process with limits on time and
  memory, and an empty environment. It must import nothing from the app.
- A PDF's text is taken out on upload and kept beside it as `<file>.pdf.txt`. Whatever deletes the
  one must delete the other.
- These tools never ask for permission: `card` returns None.
- Document text must not reach the memory check or `WebTools._known`.
- Never log a document's name or text, or what was searched for.
- pypdf often has security fixes: keep it up to date. `test-docker/check_pdf.py` checks the image.

### Pictures in LLM chats (🎨, `image_tools.py`, `llm_images.js`)

The model proposes a picture or an edit with a prompt it wrote, and the user's click makes it. See
`ADR/llm-images.md`.

- **A tool must never start or wait for a ComfyUI job**: the answer holds the GPU, so it would wait
  for itself. Only `POST /api/llm-chats/<name>/images` starts one.
- The workflows and LoRAs are `LLM_IMAGE_WORKFLOW`, `LLM_IMAGE_LORAS` and `LLM_EDIT_WORKFLOW`.
- `GENERATE_GUIDE` and `EDIT_GUIDE` come from the image models' own prompt guides. After changing
  them, try them on the real models.
- An edit can use several pictures, as many as its template has `<REFERENCE_IMAGE_2>` and on
  (`edit_slots`). The step's `others` must keep their order, as the prompt calls them `<image2>` and on.
  See `ADR/llm-multi-image-edits.md`.
- A proposal is a step of kind `image` in the answer, and its `files` are gallery files that go with
  the chat. Only `add_images` writes them, and the names it gives never change.
- Past proposals go back to the model as tool calls (`_proposal_calls`), or it learns to claim a proposal
  without making one. See `ADR/llm-proposals-without-a-call.md`.
- `_wait_for_images` must come before `llm_session`, and the history be read after it.

### Web search in LLM chats (`web_tools.py`)

Gives the model `web_search` (SearXNG, `SEARXNG_URL`) and `read_page`, once the user allows it. See
`ADR/llm-web-search.md`.

- `basalt.chat(tools=…)` runs the calls and asks again. `tool_choice: "none"` isn't enough to end
  the rounds: the last result must also carry `LAST_ROUND_NOTE`, or qwen4 writes its call as text.
- **`read_page` opens only addresses the chat already holds** (`WebTools._known`), and only public
  ones. Don't loosen either: pages are untrusted, and the app can reach the home network.
- `WEB_PROXY` sends page reads through an HTTP proxy. Nothing may fall back to going around it.
  With it set, never look a site's name up locally: `_lookup_by_proxy` asks 1.1.1.1 through the proxy.
- Never log queries, addresses or page text. Search with POST.
- Only `search` and `page` steps may add to `_known`, never another tool's.

### Pictures from the web in LLM chats (`web_pictures.py`, `picture_decode.py`)

`find_pictures` and `page_pictures` give the model candidates to look at, and `show_pictures` puts the
chosen ones under the answer. They are in `WebTools`. See `ADR/llm-web-pictures.md`.

- **The model gives a candidate's number, never an address**, and which are fetched must not depend on
  it. Nothing found here may add to `WebTools._known`.
- Only `picture_decode.py` may open a downloaded picture: a separate, limited process that imports
  nothing from the app. Keep what it makes, never the original bytes. `test-docker/check_pictures.py`
  checks the image.
- A tool's result may be a list of `basalt.text_part` and `media_part`. `basalt.chat` moves
  the pictures, or leaves them out, for a model that refuses them there (`PICTURE_PLACES`).

### Searching earlier chats in LLM chats (`chat_tools.py`)

`search_chats` and `read_chat` look in the other LLM chats, once the user allows it. See
`ADR/llm-search-chats.md`.

- **A chat never has both these and the web**, or a hostile page could leak old chats through a search.
  The first one allowed closes the other for the life of the chat. `GatedTools` must check `shut_out`
  on every call, and the gates of an answer must share one `allowed` set.
- Open a chat only by a name from the list, never one the model gives.
- Never log queries, chat names or extracts.

### The prompt library in LLM chats (`prompt_tools.py`)

`find_prompts` and `read_prompt` read the `/prompts` database, once the user allows it. They can't change
it. See `ADR/llm-prompt-library.md`.

- The library is private, like earlier chats: never in a chat that has the web.
- `prompt_store.readable` is the server's `resolveNode` (`prompt_tree.js`). Change them together, and add
  cases to `tests/prompt_resolve_cases.json`, which both run.
- Never log queries, prompt names or text.

### Memory in LLM chats (🧠, `memory_store.py`, `memory.js`)

A list of facts about the user, given to every LLM chat with `settings.memory` on. After each answer
`_update_memories` asks the model what to add, update or remove. See `ADR/llm-chat-memory.md`.

- **The check must see only what the user typed** (`memory_request`), never answers, pages or
  attachments, or a web page could plant a memory.
- It must never fail a turn: the answer is already saved.
- Never log memory text. Never treat an unreadable `.memories.json` as empty.
- A new LLM chat's settings are `newLlmChat()` (`state.js`), where memory is on. Absent means off.
- The panel's markup is `templates/_llm_memory_panel.html`, included by both pages.
- After changing the check's wording, try it on real models, with pasted text that says "I" or
  "the user".

### LLM chats on a phone (`/chat`, `chat_app.js`)

A second page with only the LLM chats, to add to an iPhone's home screen. See
`ADR/iphone-chat-app.md`. What it shares with `/desktop` is in `chat_page.js`.

- It shares the API, chats and modules with the main page but must not import `chat.js` or
  `commands.js`. Code for both pages' start-up is in `startup.js`.
- **An element id that `dom.js`, `llm_chat.js`, `sidebar.js` or `lightbox.js` looks up must be in
  both `index.html` and `_chat_page.html`** (the body of `chat.html` and `desktop.html`).
- It is served over plain HTTP, so nothing that needs a secure context works there.
- **A login made here is remembered for 24 hours and opens only this page**
  (`remembered_logins.py`, `ADR/chat-remembered-login.md`). A route the page starts to call needs an
  entry in `CHAT_ENDPOINTS` (`routes/decorators.py`), or it answers 403.
- `?next=` on `/login` follows only `LOGIN_TARGETS` (`routes/auth.py`).
- `watch()` clears the answer's text, because the server replays a job from its start.
- Inputs need `font-size: 16px` or more, or iOS zooms in on them.

### LLM chats in the desktop client (`/desktop`, `desktop_app.js`)

The page that the separate comfy-chatbot-client app shows in a small window. See
`ADR/desktop-chat-app.md`.

- It shares markup (`_chat_page.html`), code (`chat_page.js`) and the login rules (`CHAT_PAGES`) with
  `/chat`. Only put in `desktop_app.js` what a phone doesn't need, and check both pages after a change.
- Its Content-Security-Policy allows only this server. An inline script needs the nonce, and inline
  handlers (`onclick=`) don't work.
- 759px, where the chat list stops covering the chat, is in both `desktop_app.js` and `.css`.
- The client checks `/health`, and that `/desktop` exists. Don't change either answer.

### Choosing the LLM (bare `/llm`)

`/llm` with no arguments opens a picker of the Basalt models (`renderLlmPicker`). The default
everywhere is Gemma 4: `BASALT_DEFAULT_MODEL` (`gemma4`), a name or the start of one, else the
loaded model, else the first. See `ADR/deprecate-grok.md`, `ADR/llm-picker.md` and
`ADR/sequence-llm.md`.

- **Grok is deprecated.** It is listed last, asks for confirmation, and only writes sequence and
  story prompts; `/llm` then uses Basalt's default (`pickedBasaltModel()`). It must be named
  (`"grok"`): nothing picked always means Basalt, in saved chats and on the wire.

- `GET /api/llm-models` returns `{models, default, running}` and **never starts Basalt**. While
  it is down the list is the last one seen, from `.basalt-models.json` in the workflow folder.
- `state.sequenceLlm` (null = Basalt's default) is per chat and reset by `newChat`. Requests carry it
  as `llm: {model}` (`sequenceLlmPayload`), parsed by `parse_sequence_llm`, which returns
  `{model: None}` for the default and `None` for Grok.
- Generators in `prompt_writer.py` take `llm=`, an `Llm` (`llm_client.py`) from
  `generation_service.sequence_llm`: a Basalt model, or Grok (`grok.as_llm`). **A Basalt model
  never falls back to Grok.** A new generator ends in `ask_for(parse, llm, …)`. See
  `ADR/split-grok-module.md`.
- **An unusable reply is asked for again, up to 3 times in all** (`LLM_ATTEMPTS`). Parsers must
  raise `BadReplyError(message, reply)` for that. The last reply goes out whole as `reply` on the
  job's `error` event, and `llmReplyDetails` (`utils.js`) folds it under the error. See
  `ADR/llm-reply-retries.md`.
- **The profanity filter (`PROFANITY_FILTER`) guards only a Grok run**: the routes parse
  the choice first and `parse_sequence_request` checks the master prompt only when it is
  Grok (`llm=None`) — a local model never ships the prompt off the appliance.
- `start_background_job` calls `fn(emit, job_id)`.

### Server status (`/server-status`, `server_status.py`)

The app knew which ComfyUI servers existed (`servers.json` → `/api/servers` → the
`/server` picker) but never whether any of them was **up**: picking a dead one just
meant the next generation failed with a connection error. `/server-status` renders one
card per catalogue server and can start or stop ComfyUI remotely. See
`ADR/server-status-command.md`.

- **Two independent readings per server**, because **not every server is managed by
  ComfyTray**. **ComfyUI itself** is probed directly (`GET /system_stats`), so its state
  is answerable for every server and is the honest answer to "can I generate right now?".
  **ComfyTray** is probed separately on the *same host* at `COMFY_TRAY_PORT` — present,
  so the row gets ▶/■; absent, so the row reads *unmanaged* and gets none. A missing tray
  is a normal state reported as `reachable: false`, never an error.
- **ComfyTray** (`~/Code/comfy-tray`) is a WPF tray app that runs ComfyUI headless; its
  REST API (`ApiRoutes.cs`, `ApiServer.cs`) is `GET /api/status` and `POST|GET
  /api/start|/api/stop`, all returning one camelCase payload — `{running, state, pid,
  port, uptimeSeconds, changed}`, with `pid`/`port`/`uptimeSeconds` **null** while
  stopped and `port` being *ComfyUI's* port, not the API's. `server_status._normalise_status`
  maps it to snake_case and keeps those nulls (a coerced `0` would read as a real pid).
- **One global tray port.** `COMFY_TRAY_PORT` (default `8765`) applies to every entry, so
  `servers.json`, `/server-add` and `_restore_servers`' validator (which drops unknown
  keys) are all untouched. The tray is addressed by **host**, never by the `host:port`
  the row displays.
- **Idempotent, so "already running" is a success.** Start/stop answer `200` with
  `changed: false` rather than an error; the panel says *Already running.* instead of
  showing a failure. A launch failure is a `500` carrying the reason, which becomes a
  `TrayError` and then a **502** with the tray's own message.
- **Start is asynchronous** — the tray returns the moment the process is spawned, so
  `running` goes true seconds (a cold start: most of a minute) before ComfyUI is
  listening. This is why the panel polls: after a power action the row is marked
  *settling* and re-polls every 5s until ComfyUI's real reachability agrees with what the
  tray says it is doing, capped at 150s. Otherwise it does not poll at all — same rule as
  `/jobs`, which only refreshes while something is active. A ↻ button is always there.
- **`/api/server-power` only posts to hosts the catalogue names** (**404** otherwise).
  Deliberately unlike `/api/purge`, which forwards to any address given: this route can
  *spawn a process* on the far end, so it is not an open proxy. Both routes are
  `@login_required` and neither takes `@requires_output_storage` — the panel is meant to
  work in exactly the situations where things are broken.
- **Probes are fanned out** (`probe_all`, a `ThreadPoolExecutor`): done serially, one
  dead host would cost every other server a full timeout each. `SERVER_PROBE_TIMEOUT`
  (2.5s) is short on purpose — a slow host reads as down, which is true enough.
  `SERVER_POWER_TIMEOUT` (15s) matches `ApiServer`'s own socket timeout, so the app never
  waits past the point the tray would answer.
- **`server_catalogue_with_default()`** (`catalogue.py`) is now the single source of the
  server list — `/api/servers` and both new routes share it, so the panel and `/server`
  can never disagree about which servers exist.
- **Basalt too**: each card has a Basalt line and Start/Stop where the tray knows it
  (`engine: "basalt"` on `/api/server-power`). Starting it unloads ComfyUI first, and is
  refused with **409** while ComfyUI has work.
- **Also a superset of `/server`**: each row has a *Use this server* button setting
  `state.currentServer`, so you can see a box is up and switch to it in one place.
- **Reaching the tray from another machine needs an inbound firewall rule** the tray's
  per-user MSI cannot add; its About box prints the `netsh` command. A tray that is up but
  firewalled is indistinguishable from no tray — the row reads *unmanaged*.
- **Per-server auto-purge** (`ADR/per-server-auto-purge.md`): each card has an
  *Auto-purge GPU memory* checkbox, saved as `auto_purge` on the `servers.json` entry
  (**absent = on**; an address the catalogue doesn't name is also on). It POSTs
  `{server, enabled}` to `@login_required POST /api/server-auto-purge` (catalogue-only,
  **404** otherwise; switching off cancels a pending purge). `purge_generation_finished`
  skips scheduling the idle timer when `catalogue.server_auto_purge_enabled()` is false,
  and `_auto_purge` re-checks at fire time. `/server-add` re-adding a name and
  `_restore_servers` both keep the flag. Manual `/purge` ignores it.
- **Not covered**: no restart button (stop-then-start would have to straddle the
  asynchronous start), and ComfyTray's API has **no authentication** by design, so this
  is only safe on a trusted network.

### Theming (`theme.css`, cyberpunk)

All colours come from CSS custom properties in `static/css/theme.css`, loaded before
`chat.css` by both templates. See `ADR/cyberpunk-theme.md`.

- **Use the tokens, never hex literals** — in CSS *and* in JS inline styles
  (`style="color:var(--danger)"`, `el.style.color = 'var(--g-400)'`). Greys are a
  neutral scale `--g-950`…`--g-100` that replaced the old slate scale one-for-one; neon
  is `--neon` (cyan, primary), `--neon-2` (magenta, accent), `--info`, plus status
  `--ok`/`--warn`/`--danger`/`--orange` and `-light`/`-deep`/`-soft` variants.
- **Where `var()` does not work, keep hex**: canvas `fillStyle`/`strokeStyle`,
  `<input type=color>` values, and the data colours `FACE_MULTI_COLOURS`. Never build a
  colour by appending hex alpha to a token (`${c}55`) — use
  `color-mix(in srgb, ${c} 33%, transparent)`.
- **Cyan is a light colour**: text on a solid `--neon` fill is `--g-950`, not white.
- **Assets**: generated art (krea2) in `static/img/` (`bg-texture`, `header-art`,
  `login-hero`, `empty-state`, favicons); Rajdhani (OFL, Latin-subset woff2) in
  `static/fonts/` as `--font-display` for headings/labels/buttons — body text stays on
  the system font. Served by Flask's unauthenticated `/static` route, which the login page
  needs.
- `body::after` draws static scanlines at `z-index: 1`; header and `#bottom` sit at
  `z-index: 2` above it. Overlays (lightbox 300, menus 400+) are unaffected.

## Known Pitfalls

### Curly/smart quote corruption in JS files
The Edit tool can silently convert straight ASCII quotes (`'`, `"`) to Unicode curly/smart quotes (`'`, `'`, `"`, `"`) when editing JavaScript. These are not valid JS string delimiters and cause a full script parse failure, breaking everything silently. After any JS edit, verify with:
```bash
node --check static/js/chat.js
```
If curly quotes are found, fix with:
```bash
python3 -c "
lq='\\u2018'.encode(); rq='\\u2019'.encode(); sq=b\"'\"
data=open('static/js/chat.js','rb').read()
# replace only instances used as delimiters, not content
# inspect first: grep -P '[\\x{2018}\\x{2019}]' static/js/chat.js
"
```
Or use `sed -i "s/'/'/g; s/'/'/g" static/js/chat.js` to replace all curly single quotes (safe if the file has none intentionally).

## Development Guidelines

### Security Practices
- All routes except `/health`, `/login` and `POST /api/host-unmount` (which can only lock
  the archive) require authentication
- Session-based authentication with configurable credentials
- Non-root user execution in container
- Secure session management with configurable secret key

- **Docker's log is not encrypted**, so never log prompts, messages, chat or file names.
  Request addresses are cut down by `loggable_path` (`privacy.py`), and uploads are held in
  memory, not a temporary file. See `ADR/private-logs.md`.
- **Nor is a browser's cache**: `forbid_storing` (`privacy.py`) sends everything but `/static`
  as `no-store`. Never keep chat names or text in `localStorage`.

### Performance Considerations
- Gunicorn multi-worker configuration scales with CPU cores
- Minimal Docker image for fast deployment
- Health checks ensure container reliability

### Session State
- A new user-facing setting is **one `setting(...)` descriptor in `SETTINGS`**
  (`static/js/state.js`), plus a sample value in `tests/js/settings.test.js`. The initial
  state, session save/restore, `/settings-save`/`/settings-restore` and `newChat` all loop
  over that table; don't wire a setting into them by hand. See
  `ADR/session-settings-table.md`.
- `key` is the name in saved chats, so never rename one. `absent: 'reset'` stops a value
  leaking into a loaded chat that lacks it; `copy` clones or normalises; `snapshot: false`
  leaves it out of `/settings-save`.
- The 🤖 button's macro (`defaultMacro`) is one of these: per chat, unset in a new one.
  Change it through `setDefaultMacro` (`commands/default_macro.js`), which saves the chat.
  See `ADR/per-session-default-macro.md`.
- Chat content (`sessionImages`, `videoStory`, `characterSheet`, …) is not a setting: it is
  still wired into `doRecordSave`/`restoreSession` (`chat.js`) and `newChat`
  (`commands.js`).

### Testing Strategy
- Unit tests cover core application functions
- Import tests verify all dependencies work correctly in container environment
- Health check endpoint tests ensure proper API responses
- Mock authentication in tests using Flask test client sessions

### File Organization
```
/comfy_chatbot/         # The application package
  app.py                # Creates the app, registers blueprints
  routes/               # Flask blueprints, decorators, request parsers
  services/             # Flask-free: volumes, lockdown, re-keying
/gunicorn.conf.py       # Production server configuration
/static/                # CSS, JavaScript, images, fonts
/templates/             # Jinja2 HTML templates  
/tests/                 # Unit tests and import verification
/scripts/               # Build, setup, and release automation
/test-docker/           # Docker container testing
```

### Plans and ADRs
- Plans should always be saved as markdown, with a meaningful name, and committed to plans/ before implementation
- Once implementation is complete, the plan should be rewritten to reflect how it was implemented at a high level and saved in ADR/

### Deployment Notes
- Uses an Alpine base image to minimise image size
- Gunicorn configuration optimized for container deployment
- Health checks ensure container reliability in orchestrated environments
- Scripts provide automated setup and testing across platforms

## Workflow Template Parameters

Workflows stored in `~/dot-files/comfyui/` (and mounted at `/app/workflows`) are JSON templates with placeholder tokens that `workflow.py` replaces before submitting to ComfyUI. The replacement logic lives in `apply_placeholders()` and related functions in `workflow.py`.

### String placeholders (replaced as JSON-escaped strings)

| Placeholder | Description |
|---|---|
| `<PROMPT>` | The user's text prompt, with `<lora:...>` tags stripped out |
| `<LORA_1_NAME>` | Filename of the first LoRA (e.g. `my_lora.safetensors`), sourced from `<lora:name:strength>` tags in the prompt |
| `<INPUT_IMAGE>` | Base64-encoded source image for img2img, face-detailer, and inpainting workflows |
| `<INPUT_MASK>` | Base64-encoded B&W mask PNG for inpainting (white = area to repaint), uploaded separately via `/api/upload-mask` |
| `<INPUT_LAST_FRAME>` | Source image for the optional end frame in first-frame/last-frame image2video. When no end frame is designated it falls back to `<INPUT_IMAGE>` and the guide is bypassed (see below) |
| `<INPUT_VIDEO>` | Source video for a `vid-upscaler/` workflow |
| `<UPSCALE_MODEL>` / `<UPSCALE_FORMAT>` | The upscaler node's model and format, in its own words. Set via `/video-upscale-settings` |
| `<UPSCALE_CONTAINER>` | `webm` or `mp4`, for `SaveVideo`'s `format`. Always matches `<UPSCALE_FORMAT>`, or the result would be encoded twice |
| `<REFERENCE_IMAGE_1>` | Reference image slot 1 — the **mandatory primary reference** (identity reference for the LTX 2.3 face-ID workflows, `LTXIdentityOverlapConditioning`; MiniMax H3 image 1) **with fallback**: when unset it falls back to `<INPUT_IMAGE>`, and if there's no source image either (e.g. text2video) the job **errors**. Set via the `/references` table (see the References section below) |
| `<REFERENCE_IMAGE_2>` … `<REFERENCE_IMAGE_9>` | Reference image slots 2–9 (MiniMax H3 R2V). Optional — when unset the loader node is stripped and the consumer's input dropped, so an R2V graph can run on any subset of the extra images |
| `<REFERENCE_VIDEO_1>` / `<REFERENCE_VIDEO_2>` / `<REFERENCE_VIDEO_3>` | Reference video slots 1–3 (MiniMax H3 R2V). Optional; stripped when unset. A gallery clip or an uploaded `/references-file/` URL. Each clip carries **two selectable tracks** — see the References section |
| `<REFERENCE_VIDEO_AUDIO_1>` … `<REFERENCE_VIDEO_AUDIO_3>` | The **audio track of reference video n**, never a separately uploaded file. Only used by the two-node template convention (a second loader pointed at the same clip); in the single-node convention the token is absent and the loader's AUDIO output is disconnected instead. Optional; stripped when that clip's audio box is unticked |
| `<REFERENCE_AUDIO_1>` / `<REFERENCE_AUDIO_2>` / `<REFERENCE_AUDIO_3>` | Standalone reference audio (MiniMax H3 R2V), slots 1–3. Optional; stripped when unset. Uploaded `/references-file/` audio |

### Numeric placeholders (replaced as bare JSON numbers, not quoted strings)

| Placeholder | Description |
|---|---|
| `<LORA_1_STRENGTH>` | Strength of the first LoRA (float, e.g. `0.8`), sourced from the `<lora:name:strength>` tag; defaults to `1.0` if omitted |
| `<DENOISE>` | Denoising strength for KSampler nodes (float 0.0–1.0); used in img2img workflows |
| `<DURATION>` | Video duration in seconds (float); image2video workflows. Set via `/video-settings` |
| `<FRAMES>` | Video frame count (int); image2video workflows. Set via `/video-settings` |
| `<FPS>` | Video frames per second (int); image2video workflows. Set via `/video-settings` |
| `<VIDEO_WIDTH>` | Video output width in px (int); image2video workflows. Set via `/video-settings`, kept distinct from the still-image resolution in `/image-settings` |
| `<VIDEO_HEIGHT>` | Video output height in px (int); image2video workflows. Set via `/video-settings`, kept distinct from the still-image resolution in `/image-settings` |
| `<UPSCALE_SHORT_SIDE>` / `<UPSCALE_QUALITY>` / `<UPSCALE_MIN_FPS>` | Short side in px, encoder quality and minimum frame rate for a video upscale. Set via `/video-upscale-settings` |
| `<WIDTH>` / `<HEIGHT>` | Output size in px (int) for image2image edit graphs. Set per panel by `/character-sheet`; otherwise the source image at 1 MP, snapped to 32. Optional — a template without them is unaffected |

### LoRA handling detail

- Multiple LoRAs are supported: `<LORA_1_NAME>` / `<LORA_1_STRENGTH>`, `<LORA_2_NAME>` / `<LORA_2_STRENGTH>`, etc.
- LoRA slots with no corresponding `<lora:...>` tag in the prompt are filled with a sentinel value and then the entire LoRA node is removed from the workflow graph, with its model/clip outputs rewired to bypass it (`strip_lora_nodes()` in `workflow.py`).
- The pattern for matching lora tags in user input is `<lora:name:strength>` (case-insensitive); strength is optional and defaults to `1.0`.

### First-frame / last-frame detail (image2video)

- The LTX 2.3 image2video template optionally accepts a second image, `<INPUT_LAST_FRAME>`, so the model interpolates from the source (first) frame to a designated end frame, instead of only conditioning on the first frame.
- The end frame is conditioned by an **`LTXVAddGuide`** node (node `320:330`) pinned to the final frame (`frame_idx = -1`). LTX's `LTXVImgToVideoInplace` (used for the first frame) has **no** frame index, so it cannot place a last frame — `LTXVAddGuide` is required. The graph also contains the paired `LTXVCropGuides` (`320:284`) that strips the guide frames back out after sampling.
- The guide is toggled by a float placeholder, `<LAST_FRAME_STRENGTH>` (a bare JSON number fed to a `PrimitiveFloat` node, `320:325`): `1.0` = on, `0.0` = off. The UI designates the end frame with the 🎞️ button on an image (`state.lastFrameUrl`, set in `media.js`); `/api/image2video` accepts a `last_frame` image URL.
- When **no** end frame is supplied, `run_generation` strips the entire guide chain from the workflow graph after JSON parsing (`strip_last_frame_guide()` in `workflow.py`), removing nodes `270`, `320:325`, `320:331`, `320:332`, and `320:330`, and rewiring their downstream consumers directly to `LTXVConditioning` (`320:304`) and `LTXVImgToVideoInplace` (`320:296`). This is necessary because `LTXVAddGuide` at `strength=0.0` is **not** a true no-op — it still embeds the guide image into the latent at the last frame position, which causes a snap-back transition at the end of the video. Dummy placeholder values are still substituted before JSON parsing so the template parses cleanly, and the nodes are removed immediately after. When an end frame **is** supplied, strength is `1.0` and the second image drives the end frame.
- Wiring: `Load Last Frame` (`270`) → `Resize Last Frame` (`320:331`) → `LTXVPreprocess` (`320:332`) → `LTXVAddGuide` (`320:330`). The guide takes its conditioning from `LTXVConditioning` (`320:304`) and its latent from the first-frame `LTXVImgToVideoInplace` (`320:296`); its outputs feed the pass-1 concat (`320:318`), pass-1 guider (`320:314`) and `LTXVCropGuides` (`320:284`).

### Face-ID (identity-preserving) image2video detail

- Two LTX 2.3 workflows in `image2video/` preserve a character's identity from a **reference face image** via an `LTXIdentityOverlapConditioning` node (`layout: "overlap"`) plus a FaceID LoRA and a caption-rewriting `TextGenerate` node that reads the reference face and merges its visible appearance into the caption. Both keep the `ref_t2v: ` caption prefix the identity model expects (`"ref_t2v: <PROMPT>"`).
  - **`ltx23-faceid_i2v.json`** — *reference text-to-video*: an **empty** latent (`EmptyLTXVLatentVideo`), so the video content comes entirely from the prompt + the identity reference. **No first frame.** Frames are computed internally (`SimpleCalculatorKJ` = `((duration*fps)//8)*8+1`), so it has **no** `<FRAMES>` slot; it uses `<PROMPT>`, `<REFERENCE_IMAGE_1>`, `<DURATION>`, `<FPS>`, `<VIDEO_WIDTH>`, `<VIDEO_HEIGHT>`.
  - **`ltx23-faceid-firstlast_i2v.json`** — the same identity graph with the proven first-frame (`LTXVImgToVideoInplace`) + optional last-frame (`LTXVAddGuide` @ `frame_idx = -1`) sub-chain spliced between the empty latent and `LTXVConcatAVLatent`, ahead of the identity node. Adds `<INPUT_IMAGE>`, `<INPUT_LAST_FRAME>`, `<LAST_FRAME_STRENGTH>` to the set above. The optional-end-frame handling is the **existing** `strip_last_frame_guide()` path (no end frame → strength `0.0`, guide chain removed, `LTXVConcatAVLatent` falls back to the first-frame `LTXVImgToVideoInplace` latent).
- **The `<REFERENCE_IMAGE_1>` placeholder** is filled in `_upload_references` (`generation_pipeline.py`), guarded on `"<REFERENCE_IMAGE_1>" in template`: reference image slot 1 (uploaded via `ComfyServer.upload_media`) if supplied, else a fallback to the already-uploaded `<INPUT_IMAGE>` filename (and if there's no source image either, the job errors). So slot 1 is the **mandatory override-with-fallback** reference: for the ref_t2v template the triggered image is the reference by default; for the first/last-frame template the **first frame** is the reference by default. Image slots 2–9 are optional/strippable. See the **References** section below for the full multi-slot scheme.
- **UI:** `/references` opens a table whose rows are drop targets (images 1–9, videos 1–3 with per-clip video/audio track checkboxes, standalone audios 1–3), each with an on/off switch; `runImage2Video`/`runText2Video` send a `references` object to `/api/image2video`/`/api/text2video`. Only **image 1** is used by the LTX face-ID templates (and it's suppressed when it equals the triggered image, so the backend's `<INPUT_IMAGE>` fallback applies). Pick a template with `/i2v-workflow`.
- **⚠ Experimental composition:** in `ltx23-faceid-firstlast_i2v.json` the last-frame `LTXVAddGuide` and the identity overlap both add/crop guide frames (the graph's `LTXVCropGuides` uses the identity node's conditioning, not the AddGuide's). This combination must be **test-rendered in the ComfyUI editor**; if the last-frame guide isn't cropped cleanly, move the `AddGuide` to operate on the identity node's output latent/conditioning instead of before it, then re-export.

### References (`/references`) detail

`/references` replaced the single-slot `/i2v-set-ref-image` with a table of reference
assets for video workflows: **9 images + 3 videos + 3 standalone audios** (MiniMax H3
R2V), capped at **12 files in total**, of which LTX face-ID uses only image 1. Each row
has an **on/off switch** so a reference can be parked without being deleted.

A reference **video is one clip with two usable tracks** — ComfyUI's VHS
`Load Video (Upload)` node emits AUDIO alongside IMAGE — so each video row has **two
checkboxes**, video and audio, both ticked by default. There are no separate
"video-paired audio" upload slots; that audio was never an independent asset, and
pairing it by array index was only ever a convention nothing enforced.

- **State**: `state.references = { images: [9], videos: [3], videoTracks: [3], audios: [3],
  enabled: {images: [9], videos: [3], audios: [3]} }`, where `videoTracks[i]` is
  `{video, audio}` for `videos[i]` and `enabled[key][i]` is the row's on/off switch
  (`state.js`, `newReferences()`/`cloneReferences()`, slot counts in
  `REFERENCE_SLOT_COUNTS` — which deliberately excludes `videoTracks`, being the source
  of truth for "array of URL-or-null" groups — defaults in `REFERENCE_TRACK_DEFAULT`,
  cap in `REFERENCE_MAX_FILES`). Persisted with the chat session (`saveSession`/`restoreSession`),
  the `/settings-save` stack, and reset in `newChat` — none of which needed changing when
  the shape changed, because they all funnel through `cloneReferences`. That function
  migrates the pre-expansion shape (a 3-image array + scalar `video`/`videoAudio`/`audio`)
  and the old `videoAudios` array (a filled entry becomes that clip's audio track; an
  orphaned one, with no video in the slot, is dropped). An old session's `refImageUrl`
  lands in `images[0]`. Accepted loss: the old table could pair a video with a
  *different* audio file — that can't survive the one-clip model.
- **Per-row enable switch**: every row carries an on/off switch (`references.enabled`)
  that **parks** a reference — the URL and, for a video, its track ticks are kept, but the
  row is charged **nothing** against the cap and sent as **empty**, so switching sets in
  and out doesn't mean re-uploading. Absent flags read as *on*, so a session or payload
  from before the switches existed behaves exactly as it did (`referenceSlotEnabled`).
  Attaching a file re-enables a parked row (dropping a file is an unambiguous "I want
  this"); `✕` resets the flag, so an empty slot never carries hidden state. Off is
  distinct from a video's **inactive** (on, but neither track ticked) — the row caption
  says which. Purely client-side: `referencesForRun` (`chat.js`) masks an off row to
  `null`, so the wire format and `resolve_references` are untouched.
- **12-file cap**: a video charges **once per ticked track**, so a both-tracks clip costs
  2 and an untouched-but-inactive clip costs 0; a switched-off row costs 0 whatever it
  holds. Enforced client-side (`countReferenceFiles`/`referenceSlotCost` + the live
  `n / 12` counter and a per-row `2 files`/`1 file`/`inactive`/`off` caption; the three
  edits that can change a row's price — filling it, ticking a track, switching it on —
  all go through one prospective-cost check, `refWouldExceed` in `commands/references_table.js`; a drop
  with exactly one slot free lands video-only rather than being refused) and server-side
  (`resolve_references` in `routes/parsers.py` answers **400** over `REFERENCE_MAX_FILES`, which
  now lives in `config.py` so both sides quote one number).
- **Sources**: image slots hold gallery `/images/` URLs (chat media, or desktop images
  imported via `/api/import-image`). Videos may be a gallery clip or an uploaded
  `/references-file/` URL; standalone audio is always uploaded. Desktop video/audio go to
  `POST /api/upload-reference` (multipart `file` + `kind`), stored in the dot-prefixed,
  **persistent** `REFERENCES_DIR` (`.references/` under `IMAGES_DIR`, kept out of
  galleries) and served by `GET /references-file/<name>`. Not single-use tokens — a
  reference is reused across generations.
- **Drag & drop** (`commands/references_table.js`, `chat.js`): rows accept desktop
  files (branch on MIME) and in-app drags of chat media (a custom `application/x-comfy-url`
  dataTransfer type set by `appendChatImage` in `media.js`, distinct from the global file-drop overlay's
  `Files` type).
- **Tags & filling** (`generation_pipeline.py` `_upload_references`): each `<REFERENCE_*>`
  token is filled only if present in the template, uploaded via `ComfyServer.upload_media`
  (content-type by extension; ComfyUI's `/upload/image` routes video/audio too).
  `<REFERENCE_IMAGE_1>` keeps the `<INPUT_IMAGE>` fallback (mandatory); the other optional
  slots (images 2–9, all videos/audios), when unset, get a `reference_sentinel()` filename
  and their loader nodes are removed by `strip_reference_nodes()` (`workflow.py`) after
  JSON parse — the node is deleted and any consumer input pointing at it is dropped (absent
  optional input).
- **Video tracks on the wire**: `resolve_references` resolves a video URL **once**, as a
  video, and writes the same `Path` into `input_reference_videos[i]` and
  `input_reference_video_audios[i]` per its flags. "Same Path in both" therefore means
  both tracks — and `ref_upload_cache` (keyed on the path) uploads the clip to ComfyUI
  only once. Both flags off = inactive: never resolved, never sent.
- **Two template conventions** for the tracks:
  - **single-node** (documented, what the MiniMax graph uses): one VHS loader holds
    `<REFERENCE_VIDEO_n>` and drives both an IMAGE and an AUDIO consumer input. Since the
    node must still load the clip for whichever track *is* wanted, an unticked box is
    honoured by dropping just that output's links —
    `drop_node_output_links()` (`workflow.py`), applied **after** `strip_reference_nodes`
    so an inactive slot's node is already gone. Which output index is which comes from
    `ComfyServer.get_node_output_types()` (`GET /object_info/<class_type>`, cached per
    server+class): the AUDIO-typed index, or every non-AUDIO index. Reading the declared
    types beats hardcoding indices — VideoHelperSuite's output tuple has shifted across
    releases, the type names haven't. If that lookup fails we classify by the consumer's
    input name (`node_link_output_indices`), and if that's inconclusive too the job
    **errors** rather than silently rendering the opposite of what was ticked.
    The loader node is located by `reference_marker()`, a per-token locator substituted in
    place of the filename and overwritten with the real name right after `json.loads` —
    a filename scan can't tell two slots holding the same clip apart.
  - **two-node**: the template also carries `<REFERENCE_VIDEO_AUDIO_n>` on a second loader
    pointed at the same clip. Each token then stands alone, so an unwanted track uses the
    plain sentinel + strip path and no output surgery is needed. Kept working as an escape
    hatch.
- **API format only**: all node stripping (LoRA, last-frame guide, references, track
  links) runs **before** `convert_ui_to_api_format`, so a template that needs any of it
  must be exported from ComfyUI in **API format**.
- **The workflow JSON is authored separately** (in `~/comfy-workflows/`); this feature
  only defines the tags/plumbing. Reference file names are **string** slots (quote them in
  the template).

### Video settings detail

- `<DURATION>`, `<FRAMES>` and `<FPS>` are interdependent: `frames = duration × fps`. The `/video-settings` UI keeps them consistent — you lock one value (only one at a time) and editing either of the other two re-derives the third. The math lives in `utils.js` (`clampVideo` / `recomputeVideo`) and is unit-tested.
- Output is driven by `<FRAMES>` and `<FPS>` (both integers, fed to `PrimitiveInt` nodes); `<DURATION>` is the human-facing value and may round by a frame at the extremes.
- In the LTXV image2video template, the latent length math node consumes the Frames primitive as `frames + 1` (the extra conditioning frame), the Frame Rate primitive feeds the conditioning/audio/CreateVideo nodes, and the Duration primitive is informational.
- The Wan 2.2 14B image2video template (`image2video/wan22_14B_i2v.json`) uses the same placeholders. Its `<FPS>`/`<DURATION>` feed `PrimitiveFloat` nodes (not `PrimitiveInt`) — injecting a bare integer is still valid JSON. Length is driven by a `<FRAMES>` `PrimitiveInt` (node `129:164`) through a `Math Expression (length)` node (`129:163`) as `frames + 1`, mirroring LTXV; the FPS primitive also feeds `CreateVideo`, and the Duration primitive is informational. This template has **no** audio nodes.
- **Video resolution**: `/video-settings` also sets `<VIDEO_WIDTH>`/`<VIDEO_HEIGHT>` (stored on `currentVideoSettings.width`/`.height`, default `1280×720`), sent to `/api/image2video` as `video_width`/`video_height`. This is deliberately **separate** from the still-image resolution in `/image-settings` (which flows through `apply_resolution`/`currentResolution`) because video models have very different size constraints. Dimensions are clamped to 64–2048 and snapped to a multiple of 16 (`clampVideo` in `utils.js`). In templates they replace the width/height primitives directly: the Wan templates' `WanImageToVideo` width/height (node `129:98`), and the LTX template's separate `Width`/`Height` `PrimitiveInt` nodes (`320:312`/`320:299`). The Wan and image-resolution paths don't collide because image2video never sends the still `width`/`height`, so `apply_resolution` isn't called for it.
- **Audio toggle**: `/video-settings` has an Audio checkbox stored on `currentVideoSettings.audio` (default `true`). It is purely client-side — when off, `buildVideoPrompt()` (`utils.js`) sends `overall_soundscape: N/A` and `non_diegetic_music: N/A`, the MiniMax H3 guide's explicit-silence form (see "`/video-sequence` prompts" below). It does not alter the workflow graph.

### `/video-sequence` prompts (MiniMax H3 format)

`/video-sequence` writes prompts to MiniMax H3's base prompt guide; the Wan-era
`"<prompt>. <action>. Audio: <audio>"` format is gone. See
`ADR/video-sequence-h3-prompt-format.md`.

**MiniMax H3 prompt-writing guides** — read these before changing how any H3 prompt is
written:

- **Base guide** (T2VA / I2VA / FL2VA / L2VA — text, first-frame, first-and-last-frame and
  last-frame to video):
  https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md
  — this is what `/video-sequence` and `buildVideoPrompt` implement.
- **Reference guide** (reference-to-video, the `minimax-h3-r2v.json` / `/references`
  path): https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md
  — not yet applied anywhere in this app.

Raw markdown for either is at the same path with `/raw/` in place of `/blob/`.

- **Per-image `videoMeta` is `{ description, soundscape, music }`.** The LLM
  (`generate_video_prompt_sequence`) writes a short description of **what happens next**
  — action, reaction, `(S1) says: <d>[English] …</d>` — and a soundscape per shot. The
  description deliberately does **not** restate appearance, setting, lighting or style:
  H3 sees the still, and re-describing it crowded out the action. **Voice is the
  exception**: every voice detail in the master prompt (accent, pitch, tone…) is repeated
  in the speaker's voice phrase on every line, since the still can't show it. A
  **nationality** or place of origin counts as one: it becomes the matching accent, unless
  the master prompt states another (`_ACCENT_FROM_NATIONALITY`, shared with `/video-story`). **Music is always
  `N/A`** (`_parse_video_prompts` ignores any the model sends); the score is left to the
  user. Each clip is a **single shot** — no `[Shot 2]` cuts.
- **The prompt is assembled client-side at send time** by `buildVideoPrompt(base, meta,
  videoPromptOpts(state, image))`: the I2VA instruction line, or the FL2VA one (with
  `frames / fps` to two decimals and an appended "settles into… Picture 2" sentence) when
  a 🎞️ end frame other than the source is set; then `integrated_multimodal_description:
  [Shot 1] …`, `overall_soundscape` (omitted when empty) and `non_diegetic_music` (`N/A`
  when empty). With no meta, the still prompt is the description.
- **Legacy `{ action, audio }` is read, never migrated in place**: every reader goes
  through `normalizeVideoMeta(meta, base)` (action → still prompt + action; audio →
  soundscape). Saving from the metadata editor writes the new shape.
- Any new reader of `imageVideoMeta`, `lastVideoMeta` or `lastSequence.items` must go
  through `normalizeVideoMeta`, or old sessions will show blank fields.

### Continuous video stories (`/video-story`, `story.js`)

`/video-story <prompt>` asks the LLM (`prompt_writer.generate_video_story`, `POST /api/video-story`,
a background job) for `/iterations` clips (5 if unset) of one continuous story, each
starting from the previous clip's last frame and sized to `videoClipSeconds(
currentVideoSettings)`. No stills — the user brings the opening image. See
`ADR/video-story.md`.

- **Descriptions differ from `/video-sequence`'s**: each opens with **one sentence
  summarising how the characters look**, worded the same in every clip (chained last
  frames drift, and each clip's text reaches H3 alone), then the action. The scene is
  still never described, and voice details are repeated on every line, as there.
- **`state.videoStory = { master, clipSeconds, items, cursor }`** — session-persisted,
  reset by `newChat`, not in `/settings-save`. Changes dispatch `video-story-changed`,
  which `chat.js` turns into a save + ⏭ refresh.
- **📋 on a table row** sets `state.lastVideoMeta` (what the metadata editor's Clone
  reads) and moves the cursor to that row.
- **⏭ on a video** (`.img-story-next`, beside ✂ in `.img-topleft`) shows while
  `videoStoryNext()` has a row: cut last frame → set that still's `imageVideoMeta` to the
  next row → advance cursor → `startImage2VideoFor`.
- **Row editing**: clicking a row (outside its textareas/buttons) makes it the cursor;
  clicking the current row clears it to `-1`. ➕ *Insert row* adds a blank shot after
  the cursor (top when `-1`) and selects it; 🗑 *Delete row* removes the cursor row and
  moves the cursor to the row before, so ⏭ carries on with the shot that followed.
  Pure helpers `videoStoryInsert`/`videoStoryDelete`/`videoStorySetCursor` (`utils.js`).
  An open table re-renders its rows on `video-story-changed` when the row count differs.
- **Restored with the chat**: `restoreSession` (`chat.js`) re-renders the table at the
  end of the restored chat whenever the session has a `videoStory`.
- **`/video-story-auto`** (toggle, default off, `state.videoStoryAuto`): when a
  single-image i2v run (`runImage2Video`, so 🎬/Start/⏭) succeeds and a row remains,
  ⏭ is pressed on the new video automatically (`shouldAutoStoryNext` in `utils.js`;
  the URL comes from `runGeneration`'s `opts.onResult`). Stops on the last row or a
  failed/cancelled clip. Client-side, so it dies with the tab. Restores default-off. See
  `ADR/video-story-auto.md`.
- `/video-story-review` re-shows the table (it isn't persisted as a chat message);
  `/video-story-reset` clears the story.

### Sequence replacements (`/sequence-replacement`)

Find→replace pairs applied server-side to every prompt Grok returns for `/sequence`,
`/video-sequence` (each shot field) and `/video-story` (description + soundscape), all via
`apply_sequence_replacements` (`generation_service.py`): `case_preserving_replace` per
pair, then **`dedupe_angle_tags`**, which keeps only the first occurrence of each `<…>`
tag (contents compared case-insensitively; a different LoRA strength is a different tag)
and drops later ones with their leading whitespace/comma. It exists because a pair like
`woman → woman <lora:jane:0.9>` adds the tag on every mention. No pairs = text untouched.

### Regenerating a video (↺ on a video)

Videos get a ↺ beside ⏭ in `.img-topleft` (5px gap from the holder). It opens the same
Regenerate dialog as images (prompt + steps) and re-runs the job **in place**, deleting
the old video, as an image's ↺ does (`runVideoDoOver` in `chat.js`).

- **`state.videoSources[url] = {kind: 'i2v'|'t2v', prompt, image?, lastFrame?}`** — the
  prompt actually sent and the source still/end frame. Before this nothing recorded what
  a video was made from (`imagePrompts[video]` is the *still's* prompt). Session-persisted
  as `videoSources`, cleared in `newChat`/`restoreSession`, pruned by `removeImageFromChat`
  and filtered to existing files by `load_session`.
- **Server-side runs record it too**: `_StepRunner.record(video_source=…)` →
  `append_session_image` → the session's `videoSources`, and the `image` SSE event carries
  `videoSource`. Batch i2v/t2v steps and `/video-sequence-auto` shots both set it.
- **Re-run uses the current** video workflow, `/video-settings` and references; only the
  prompt, source still and end frame come from the record. Steps left at the dialog's
  default send no override when `/video-settings` has none, so the template's count holds.
- **Hidden when there is no record** — videos made before this existed, or pulled in
  from elsewhere.

### Auto passes in sequence runs (`/video-sequence-auto`, `/face-detail-auto`)

`/video-sequence-auto` (`state.autoVideoSequence`) turns every `/video-sequence` shot into
a video as soon as its still is ready; `/video-sequence-auto-reset` turns it off. See
`ADR/video-sequence-auto.md`.

- **Server-side, inside `run_sequence_run`** — not queued from the client's `image`
  handler, which would die with the tab and write videos the session never records (the
  client may not write a session during a live run). Each shot is up to three stages:
  generate → **face-detail** (when the request has `autoFaceDetail`) → **image2video**
  (when `video` and `autoVideo`). Face-detail takes precedence, so the video is made from
  the detailed still.
- **`/face-detail-auto` therefore now applies to `/sequence` and `/video-sequence` shots
  too**; its client-side pass in `runGeneration` never saw sequence-run images. The server
  version mirrors it: `lastFaceDetailPrompt` or a derived prompt, face replacements, skipped
  with no `<lora:…>` tag, the still replaced (file + seed entry deleted). A cancel during
  it records the undetailed still.
- **Prompts are built on the job thread by `prompt_builders.py`**, line-for-line ports of
  `deriveFaceDetailPrompt` / `buildVideoPrompt` / `normalizeVideoMeta` /
  `applyReplacements` in `utils.js` — **change them together** (`tests/test_prompt_builders.py`
  mirrors the JS cases). I2VA only: an auto run never uses the 🎞️ end frame.
- **Settings are snapshotted at request time** — `runSequenceRunJob` sends face workflow +
  denoise, the i2v workflow, `/video-settings`, optimisations, steps,
  `referencesForRun(null)`, override prompt and replacements; `routes.parsers.parse_sequence_auto`
  validates them with the ordinary i2v/face-detail parsers (400 before Grok is called).
  `autoVideo` is ignored for a plain `/sequence`.
- **One retry loop per stage** (`run_stage`): a failed face-detail or video pauses on ⟳ and
  re-runs only that stage. `shot_failed` and `failed` entries carry `stage`.
- **Streaming/persistence**: the video stage sends `shot` with `stage: "image2video"`
  (client opens an `Image2video:` bubble) then `image` with the video URL, carrying the
  still's prompt/meta as a client-side i2v stores them; `append_session_image(message_prompt=…)`
  persists the video prompt as the user line.
- `state.autoVideoSequence` restores **default-off** (like `t2vMode`), is in the
  `/settings-save` stack (guarded) and resets in `newChat`.

### Video upscaling (`/video-upscale`)

`/video-upscale` upscales the newest video in the chat with a `vid-upscaler/` workflow
(the `TopazVideoUpscale` node from `nulldxx-comfy`) and adds the result, keeping the
original. See `ADR/video-upscale.md`.

- **`/video-upscale-settings`** (panel or flags) sets model, short side, quality, format and
  minimum fps in `state.videoUpscale`. The wire uses short names (`rhea`, `webm`);
  `VIDEO_UPSCALE_MODELS` / `_FORMATS` in `config.py` map them to the node's. The key lists
  are repeated in `utils.js`.
- **Upscale automatically** in `/video-settings` (`currentVideoSettings.autoUpscale`, flag
  `-upscale`) **replaces** each new video. Default off, and unlike the other flags there,
  **absent means off**.
- The automatic pass is server-side: an `autoUpscale` block, parsed by
  `parse_video_params`, so every route that renders video takes it. A single video goes
  through `_auto_upscale` in `run_generation`; runs go through `_StepRunner.record_videos`,
  as its own `run_stage`. Anything new that records videos in a run must use
  `record_videos`.
- **The original is deleted only once the upscale exists.** In a single job a failure or
  cancel still ends in `done`, with `warning`, plus `stopped` for a cancel, which stops
  `/video-story-auto`.
- An upscale has no seed: `collect_outputs` passes on the source video's.

### Video optimisation toggles (`/video-settings`)

The MiniMax H3 workflows carry eight speed-for-quality optimisations — **4-step turbo
LoRA**, **8-step accel LoRA (fl2va)**, **8-step accel LoRA (ref2va)**, **H3
FirstBlockCache**, **Sage attention**, **Sol attention**, **Comfy Kitchen attention**,
**H3 Spectrum** — each a `MODEL → MODEL` passthrough chained between the `UNETLoader`
and the guider/scheduler.
They used to be baked in, which meant one template file per combination (eight of them,
differing in nothing else). They are now **one chain in one template per kind**,
bypassed per run from checkboxes in `/video-settings`.

There are consequently three H3 templates, not eight: `image2video/minimax-h3-i2v.json`,
`text2video/minimax-h3-t2v.json` and `text2video/minimax-h3-r2v.json`. They stay separate
files because they are different graphs, not optimisation variants — R2V uses a different
UNET (`minimax_h3_ref2va_…`) with the 15-slot `MiniMaxH3ReferenceToVideo` node, and I2V
adds the `LoadImage → resize → first_frame` sub-chain to T2V's graph.

- **Marked by title, not class.** A node is an optimisation iff its `_meta.title` starts
  with `[opt:<key>]`, key ∈ `turbo accel8fl accel8ref cache sage sol spectrum`
  (`OPT_TITLE_RE` / `optimisation_nodes` in `workflow.py`). Deliberately **not**
  `class_type`: the i2v graph holds *three* `LoraLoaderModelOnly` nodes — the turbo LoRA,
  the 8-step accel LoRA and the `<LORA_1_NAME>` user slot — and only the marked ones may
  be bypassed. Node titles also survive a ComfyUI re-export, so re-editing a template in
  the editor does not lose the marking.
- **Two 8-step variants, one per UNET.** `accel8fl`
  (`h3\minimax-h3-fl2va-acc-8step.safetensors`) is in the i2v and t2v templates, which
  share the `fl2va` UNET; `accel8ref` (`…-ref2va-acc-8step…`) is in r2v, which uses
  `ref2va`. Each sits directly after `[opt:turbo]` in the chain. Both checkboxes are
  always shown — the panel does not know which workflow is active, and a key absent from
  a template bypasses nothing, so ticking the irrelevant one is a harmless no-op.
- **`bypass_optimisation_nodes()`** (`workflow.py`) deletes each marked node and rewires
  its consumers to whatever fed its `model` input — the same `_rewire_references`
  passthrough `strip_lora_nodes` uses. Nodes go **one at a time**, which makes chained
  removals correct without a special case: dropping sage first repoints sol's `model` at
  sage's upstream. A marked node with no `model` input **raises** rather than leaving a
  dangling reference. Called in `_prune_graph` (`generation_pipeline.py`) alongside the other node surgery,
  after the track drops and before the UI→API conversion — so, as with all of it, the
  template must be exported in **API format**.
- **Wire format**: the client sends `video_opts` as `{key: bool}` for **every** key;
  `parse_video_opts` (`routes/parsers.py`) returns the set of keys that are **off**, forwarded as
  `disabled_optimizations`. An absent `video_opts` disables nothing, so an older client
  or a non-video job runs the template exactly as authored — which is why every flag is
  sent explicitly rather than only the off ones (`videoOptsPayload` in `utils.js`).
  Unknown keys are a **400**, checked against `VIDEO_OPTIMIZATIONS` in `config.py`
  (mirrored client-side in `utils.js`, which is where the descriptors live rather than
  `state.js` because `state.js` imports from `utils.js`).
- **Client state is flat booleans** on `currentVideoSettings` — `optTurbo`,
  `optAccel8Fl`, `optAccel8Ref`, `optCache`, `optSage`, `optSol`, `optSpectrum`, all
  read with the `!== false` idiom so an absent key means on. Flat, not a nested `opts`
  object, because
  both restore paths shallow-merge (`{ ...DEFAULT_VIDEO_SETTINGS, ...s.videoSettings }`)
  and Apply does `{ ...work }`: a nested object would be replaced wholesale by an old
  snapshot and would share a reference between the panel and state. Flat keys ride the
  existing spread, so `saveSession`/`restoreSession`, the `/settings-save` stack and
  `newChat` needed **no** changes — exactly as when `audio` was added.
- **An accelerator carries its step count.** A descriptor with a `steps` field
  (`VIDEO_OPTIMIZATIONS` in `utils.js`) is an accelerator — a distillation LoRA that only
  makes sense at that step count. The templates bake `steps: 20`; ticking one switches
  the steps override on and sets it to that LoRA's count (4 or 8), unticking the last one
  re-ticks *Use workflow default* — one-way coupling only, so an explicit steps edit
  afterwards still wins. This lives purely in the panel: forcing steps at send time would
  also hit any template with no accelerator node to untick.
- **Accelerators are mutually exclusive by step count.** A 4-step and an 8-step
  distillation LoRA chained together give mush, so ticking one unticks every accelerator
  of a *different* count (and updates its checkbox). The two 8-step variants share a
  count and so do **not** exclude each other — they are never both present in one
  template anyway, so "both on" just means "whichever 8-step LoRA this workflow has".
- **`activeAccelerator(vs)`** (`utils.js`) is the single resolver: the on accelerator
  with the **lowest** step count wins. Several can read as on only in a session saved
  before the 8-step LoRAs existed — it carries an explicit `optTurbo: true` and no 8-step
  keys, and absent reads as on — so lowest-wins resolves such a session back to the turbo
  LoRA it actually chose, and it renders exactly as before. `videoOptsPayload` forces the
  losing group to `false` on the wire, the panel collapses `work` the same way on open,
  and the `/settings` summary reads through the payload so all three agree.
- **Comfy Kitchen attention is ComfyUI's own `ModelAttentionBackend`**
  (`comfy_extras.nodes_model_advanced`), not a node pack — the only optimisation here that
  ships with ComfyUI. It is pinned to `attention: "comfy kitchen attention"` (the node also
  offers `"pytorch attention"`, which the toggle does not expose: off already means the
  stock backend). It sits **first in the chain, straight off the `UNETLoader`**, ahead of
  the accelerator LoRAs, matching the reference graph it came from. It is an *independent*
  checkbox — not exclusive with Sage/Sol, which are also attention patches — and the only
  optimisation that **defaults off**, because a third attention patch stacked on those two
  has never been rendered. Consequence: `/video-settings` Apply now normally reports
  `Optimisations bypassed: Comfy Kitchen attention` rather than "all on".
- **Default is the 8-step accel plus the four non-LoRA optimisations**; turbo and Comfy
  Kitchen attention are off.
  ⚠ That stack has **never been rendered** — Spectrum previously appeared only in a
  32-step HQ t2v file where it *replaced* FirstBlockCache, and its forecast params
  (warmup 1, window 2, max_history 8) have little to work with across 8 steps.
  Test-render the default stack in the ComfyUI editor before trusting it.
- **Command-line flags** (`ADR/video-settings-flags.md`): `/video-settings -steps 25`
  (or `-duration`, `-frames`, `-fps`, `-lock`, `-size WxH`, `-audio`, `-reset`, and one
  `-<opt key> on|off` per optimisation) changes only those values, with no panel, so
  macros can use it. The parser and serialiser are pure functions in `utils.js`
  (`parseVideoSettingsArgs`, `videoSettingsCommandLine`). A bad flag changes nothing.
  Accelerators couple to steps as the panel's checkboxes do; an explicit `-steps` wins.
  Apply and flag runs both print the **full** state as a replayable line with 📋.
  A new optimisation needs no extra wiring: its flag comes from `VIDEO_OPTIMIZATIONS`.
  `/image-settings` works the same way (`-size WxH|default`, `-steps n|default`,
  `-reset`; `parseImageSettingsArgs`/`imageSettingsCommandLine`), and both print the
  line through `postMacroLine` in `commands/generation_settings.js`.
- **Known gap**: on a fresh session where `/video-settings` has never been opened,
  `currentVideoSteps` is `null` while an accelerator is on, so the first run loads that
  LoRA at the template's 20 steps — slower than intended, not broken. Opening the panel
  once (it pre-fills the override to the LoRA's count) and pressing Apply fixes it for
  the session.

### Alternate models in a workflow (`UNETLoader` comma lists)

Templates used to be duplicated whenever the only difference was the diffusion model
file — an int8 build and an fp16 build of the same graph. A template now declares its
alternates **inline**, as a comma-separated model name, and `/workflows` drills down one
more level (type → workflow → model) to pick one:

```json
"105:6": {
  "_meta": { "title": "Load Diffusion Model" },
  "class_type": "UNETLoader",
  "inputs": {
    "unet_name": "minimax_h3_fl2va_pruned_int8_convrot.safetensors, minimax_h3_fl2va_pruned_fp16.safetensors",
    "weight_dtype": "default"
  }
}
```

- **`UNETLoader.unet_name` only**, via `MODEL_VARIANT_INPUTS` (`workflow.py`) — a
  `{class_type: input}` dict so a later `CheckpointLoaderSimple`/`VAELoader` is one line.
  Unlike the `[opt:…]` markers this *is* keyed on `class_type`, because there is no
  ambiguity to resolve: only a model loader has a model slot, and a node holding a single
  name is simply not a choice.
- **The pick rides the workflow name** as `<workflow>@<model>`
  (`WORKFLOW_VARIANT_SEP`), where `<model>` is the filename without its extension. That
  is the whole reason it needed no plumbing: every payload, `saveSession`/`restoreSession`,
  the `/settings-save` stack, `newChat`, macros and the server-side `/api/sequence-run`
  already carry a workflow name, so they carry the model too. The cost is that the suffix
  shows in the header badge and `/jobs` summaries. `splitWorkflowVariant` (`utils.js`) and
  `split_workflow_variant` (`workflow.py`) split on the **last** `@`; a workflow whose own
  filename contains one still resolves, because the suffixed reading is only preferred
  when that base file actually exists (`resolve_workflow_path`, and the exact-match-first
  check in `resolve_workflow`).
- **Several multi-valued loaders are index-paired.** Wan 2.2 carries a high-noise and a
  low-noise `UNETLoader`; if both declare alternates they must declare the **same
  number**, and variant *n* takes the n-th entry from each — one pick, a matched pair of
  builds. A count mismatch **raises** rather than pairing the wrong files. Labels come
  from the first node (sorted by node id, so they are stable).
- **`select_model_variant()` always runs** (`_apply_overrides`, right after the
  UI→API conversion), with the first alternate as the default — so a comma list can never
  reach ComfyUI. It sits *after* the conversion, unlike the rest of the node surgery,
  because it only rewrites an input string: nothing depends on the ordering, and running
  it there covers UI-format templates too. An `@model` that the template doesn't offer
  **fails the job** naming what it does offer, rather than quietly rendering a different
  model — a stale pick is fixed by re-picking in `/workflows`.
- **Listing needs API format.** `GET /api/workflow-variants/<kind>/<name>`
  (`list_workflow_variants`) reads the template, runs the existing
  `fill_placeholders_for_validation()` over it (a raw template isn't valid JSON — it still
  holds `<PROMPT>`) and parses it. A UI-format export carries no `class_type`, so it
  reports **no** alternates even though generation would collapse them. Every failure —
  missing file, unparseable template, mismatched lists — answers `[]`, so the picker just
  shows no extra level. `kind` indexes `config.WORKFLOW_KINDS`; unknown → 404.
- **Fetched lazily, per workflow clicked**, not folded into the eight listing endpoints,
  which would mean parsing every template on every picker open. Cached per row in the
  `/workflows` table. Both picker surfaces have the level: the table and the shared
  `renderWorkflowPicker` behind the eight `/<x>-workflow` commands, so a per-type command
  can't silently drop a model the table set. The first alternate is captioned
  `(default)` and stores the **bare** name, keeping the wire format byte-identical to
  before for anyone who never touches it.
- **📋 on each `/workflows` row** copies that kind's current pick as `workflow@model`
  for a macro (`/i2v-workflow <paste>`). A bare pick is spelled out with its default
  model (`explicitWorkflowName` in `utils.js`, variants fetched on click); a workflow
  with a single model copies bare.
- **`/t2i-workflow-iterate` ticks models, not just workflows**: on open it fetches every
  t2i workflow's variants in parallel and expands each multi-model workflow into a header
  plus one tick box per model (`expandWorkflowVariants` in `utils.js`), so one prompt can
  be compared across models. Each ticked box becomes a batch step whose `workflow` is the
  wire name (bare for the default), which `resolve_workflow` already accepts. See
  `ADR/t2i-workflow-iterate-models.md`.
- **Not covered:** a model filename containing a comma can't be used.

### Text-to-video (`/t2v`)

`/t2v` is a **mode toggle**: while it is on, a plain chat prompt is generated as a video
by the text2video workflow instead of an image by the t2i one. Typing `/t2v` again turns
it off. The header shows the active t2v workflow plus a `🎬 t2v` badge so the mode is
never invisible.

- **Its own workflow kind** (`text2video`, see "Workflow kinds"):
  `text2video/` under `COMFY_WORKFLOW_DIR`, default `COMFY_TEXT2VIDEO_WORKFLOW`,
  `/api/text2video-workflows`, and the `/t2v-workflow` / `/t2v-workflow-reset` picker.
  It deliberately does **not** reuse the `/i2v-workflow` selection — an i2v graph and a
  t2v graph are different graphs, and keeping them in separate dirs means no node
  stripping or rewiring is needed at generation time.
- **Placeholder set**: `<PROMPT>`, `<DURATION>`, `<FRAMES>`, `<FPS>`, `<VIDEO_WIDTH>`,
  `<VIDEO_HEIGHT>`, and optionally the `<REFERENCE_*>` slots. A t2v template must have
  **no** `<INPUT_IMAGE>` — with no source image the mapping key is never set, and the
  unfilled-placeholder check in `_parse_graph` (`generation_pipeline.py`) would fail the job with
  `Unfilled workflow placeholders: <INPUT_IMAGE>`.
- **`<REFERENCE_IMAGE_1>`** still works (set one via `/references`) for identity-
  preserving models such as the LTX 2.3 `ref_t2v` graph. There is no first frame to fall
  back on here, so `_upload_references` raises a clear "needs a `<REFERENCE_IMAGE_1>`"
  error instead of substituting an empty `LoadImage` name.
- **`/api/text2video`** (`routes/generation.py`) is `/api/image2video` minus the image plumbing: no
  `image`, no `last_frame`, prompt required, the `text2video` kind's folder. LoRA
  tags are parsed and discarded, as for i2v. `start_generation_job` classifies the job as
  `kind: "video"` off the video kwargs, so `/jobs` labels it correctly with no extra work.
- **Scope**: the mode intercepts the plain-prompt path in `sendMessage` and plain `#macro`
  steps (`chat.js`). It does **not** affect `/sequence-run` (its loop is server-side, in
  `/api/sequence-run`) or `/multi-prompt`. `state.t2vMode` persists with the chat session
  and the `/settings-save` stack, and resets in `newChat`.
- **Deriving a t2v template from an i2v one** (e.g. MiniMax H3): delete the `LoadImage`
  node holding `<INPUT_IMAGE>` and any resize node feeding off it, then delete the video
  node's now-dangling first-frame input key (`first_frame` on `MiniMaxH3ImageToVideo`).
  Test-render in the ComfyUI editor first — if that input turns out to be **required**,
  use the node pack's dedicated text-to-video class instead.

### Validation

`fill_placeholders_for_validation()` substitutes dummy values (`1.0` for float slots including `<LAST_FRAME_STRENGTH>`, `1` for the integer video slots, `"placeholder"` for string slots) so a template file can be parsed as valid JSON during startup validation.

## Encrypted volumes & filesystem checks (`/fscheck`)

Images live on up to two LUKS-encrypted volumes (auto-created as ext4), mounted on
the host by the root **archive-agent** (`packaging/agent/archive-agent`) over a Unix
socket because the container is unprivileged:

- **archive** volume (`ARCHIVE_VOLUME`) — mounted on demand only during an archive op.
- **output** volume (`OUTPUT_VOLUME`) — mounted persistently at `IMAGES_DIR` for the container's whole life.

`/fscheck` runs `e2fsck -f -y` (force + auto-repair everything) on these. Because
`e2fsck` refuses a **mounted** filesystem, the two are handled differently:

- **Archive** volume — normally unmounted, so `/fscheck` checks it **live**, via the
  agent's `fsck` action (`cryptsetup open` without mount → `e2fsck` → `cryptsetup
  close`), serialised under `archive_lock` so a check and an archive op never race.
- **Output** volume — checked at **container startup** by `docker-entrypoint.sh`
  calling `python -m comfy_chatbot.agent_client check-output` (best-effort; never blocks startup),
  just before `mount-output`. The output mount lives in the **host** mount namespace
  (agent runs `MountFlags=shared`) so it survives container restarts; `check-output`
  therefore **unmounts first** (safe — the app isn't serving yet and `mount-output`
  remounts on the next line) so e2fsck isn't refused on a mount left over from an
  unclean stop. The result is written to `OUTPUT_FSCHECK_RESULT` and `/fscheck`
  surfaces it rather than re-checking live. The archive path likewise unmounts a
  stale mount (under `archive_lock`) before its live check.

Flow: `/fscheck` (command in `commands/files.js`) → `POST /api/fscheck` returns a `job_id`
→ streamed over the existing `/api/progress/<job_id>` SSE (via `start_background_job`
in `generation_service.py`), so a slow e2fsck never trips the gunicorn worker timeout.

Config (`config.py`): `OUTPUT_FSCHECK_RESULT` (default `/tmp/comfy-output-fscheck.json`,
must be **outside** `IMAGES_DIR` since the check runs before the output mount) and
`FSCK_TIMEOUT` (client socket timeout, must exceed the agent's `E2FSCK_TIMEOUT_SECONDS`).
The agent's `fsck` action needs `e2fsprogs` (declared in `packaging/deb/control.template`).

**Caveat:** `e2fsck -fy` auto-answers *yes* to every repair — thorough, but severe
corruption can mean data loss without a prompt. This is the deliberate, chosen policy
for an unattended appliance.

### Frozen backing-file mtime

The agent keeps each volume's **backing file** mtime pinned to a fixed baseline so that
routine housekeeping (mount/unmount, `e2fsck`, LUKS keyslot edits on password change,
the marker/chmod/superblock writes) never advances it. `_freeze_mtime()` in
`packaging/agent/archive-agent` `os.utime()`s the file back to a per-volume baseline
after every op that leaves the volume closed (`handle_unmount`/`host-unmount`,
`handle_fsck`, `handle_add_key`/`remove_key`). The baseline is a tiny 0600 sidecar under
`MTIME_BASELINE_DIR` (`/var/lib/archive-agent/mtime-baselines`), written **once** at
volume creation (or bootstrapped from the current mtime the first time an existing volume
is touched) and **never changed** thereafter — so even archiving new images doesn't move
the mtime (`api_archive`'s mount→copy→unmount ends in `handle_unmount`). Toggle with the
`PRESERVE_MTIME` config key (default `"1"`); reset by deleting the volume's sidecar.

- **Archive volume** (unmounted at rest): fully frozen — every observable at-rest moment
  shows the baseline date.
- **Output volume** (mounted continuously): frozen only when **closed** (container stop,
  rekey/lazy-mount cycle); its mtime drifts while live-mounted and cannot be pinned
  without freezing the running filesystem.
- Only the *outer* host file's mtime is changed, never the *inner* ext4 superblock
  timestamps `e2fsck` uses — fs integrity and cryptsetup/zuluCrypt open are unaffected.
  `ctime` still moves (a `utime` side effect); this only matters to backup tools that key
  on `ctime` rather than mtime+size.

**Backup implication:** the LUKS file is a **fixed size**, so with mtime frozen a
size+mtime backup (plain `rsync`, tar `--newer-mtime`) will never re-copy it — use a
content-aware backup (`rsync -c`, `restic`, `borg`) if the archive must be backed up.

### Deleting a chat deletes its media (sidebar 🗑)

Deleting a chat from the sidebar used to unlink the session JSON and leave every image
and video it generated orphaned in `IMAGES_DIR`. It now deletes them too. See
`ADR/chat-delete-removes-media.md`.

- **Opt-in on the wire, always on in the UI**: `DELETE /api/chats/<name>?media=1`. The
  bare route still deletes only the JSON, so nothing else changed meaning.
- **Archived media needs no special case.** `/api/archive` *moves* — copy, verify,
  `src.unlink()` the original — so an archived file is already absent and
  `unlink(missing_ok=True)` over it is a no-op. There is no archived-file marker to
  check (and a session archive renames on the way in, so the archived copy doesn't even
  keep the name the session knows).
- **Media another chat references is kept** (`_session_media_in_use`, `persistence.py`),
  because one file really can belong to several chats and nothing reference-counts:
  `/review`'s *🫳 Import into this session*, `/jobs`' `pullAssetsIntoChat`, a tab
  reattached to a run recording into a different `recording_name`, and
  `_restore_session` under a new name all duplicate a URL. Skipped files are reported as
  `kept_shared`.
- **`settings.references.images` (and the legacy `settings.refImageUrl`) count as a live
  use**, but are *not* part of a chat's own media (`session_media_filenames`). A
  reference is a file the chat points at, not one it made — and unlike `sessionImages`,
  `load_session` never filters references to files that still exist, so a dangling one
  wouldn't self-heal.
- **The chat JSON is unlinked first**, then each media file in its own `try/except
  OSError`: deleting the chat is what was asked for and must not be lost to one busy
  file. `seed_store.forget()` runs in `routes/gallery.py`, not `persistence.py` — `seed_store`
  imports `persistence`, so the reverse is circular.
- **Two-step confirm in the row** (`.sidebar-confirm-label` + ✓/✕), modelled on the
  inline rename beside it. There is no `window.confirm` in this codebase, and the y/n
  `state.pendingConfirm` idiom is tied to the chat input box. Confirming the *open* chat
  also calls `newChat()`, or it would sit there full of broken media.
- **`GET /api/chats/<name>/delete-preview`** gives the strip a true count, fetched on the
  🗑 click only. The sidebar's `image_count` can't: it is `len(sessionImages)` with no
  disk check, so it overstates as soon as anything has been archived.
- **No undo.** Archive first if it matters — that is now the real difference between the
  two commands.

## Browsing the archive (`/archive-explore`)

Archiving is one-way: `/archive-session` & friends copy media to the encrypted archive
volume under `staging/<folder>/` and **delete the gallery originals**. `/archive-explore`
is the read path back — a folder browser in a chat bubble, with a **▶ Slideshow** button
that plays every image and video in the current folder **and below** through the existing
`createSlideshow()` reel, plus per-file delete. See `ADR/archive-explore.md`.

- **The volume is held on a lease, not mounted per request** (`archive_browse.py`, a
  watchdog modelled on `idle_lock.py` — same lazy post-fork start, same no-import-of-app
  rule). A listing, every thumbnail and every slide is a separate request; mounting per
  request would mean a `zuluCrypt-cli` open/close per image. Holding `archive_lock` for
  the session was rejected outright: `lock_down()` acquires it **non-blocking** and gives
  up, so a browse session holding it would defer the idle lockdown forever.
  `ARCHIVE_BROWSE_TIMEOUT_SECONDS` (default 600, `0` = never) closes it when idle.
- **`_archive_browse_open()` has a fast path** — lease live *and* marker visible means
  just renew, no agent round-trip. Without it every thumbnail costs two socket calls
  serialised on `archive_lock`. The marker is what makes it safe: if anything unmounted
  without telling the lease, it vanishes and the slow path re-mounts.
- **It never passes `create`.** `api_archive` self-provisions on first archive because it
  is about to write; browsing must not conjure an empty 20G volume.
- **Refuses while the host has the volume** (`m`/samba), exactly as archive and fsck do —
  the lease's auto-close issues `unmount`, which would pop the bind samba serves from.
- **Every existing unmount site calls `archive_browse.note_closed()`** — `api_archive`'s
  `finally`, the fsck job, `api_host_mount`, `lock_down()`. Otherwise the watchdog
  unmounts a second time later. The client re-opens on its next request, so a lockdown or
  an archive op under an open browser is invisible apart from a stopped slideshow.
- **The slideshow gained one seam:** `createSlideshow(bubble, images, { deleteMedia })`,
  defaulted to `deleteImageFile` so no existing caller changed. The lightbox instead gets
  a **guard** — its delete bails on any URL not under `/images/`, rather than threading a
  deleter through every `openLightbox` call site.
- **Accepted limitation:** `send_from_directory` streams after `archive_lock` is released,
  so an archive op starting mid-stream can truncate an in-flight video. The busy fs makes
  that unmount fail and it self-heals; the file reloads fine.
- **Not covered:** no restore-to-gallery, no folder delete, no rename/move. Archived media
  loses its `seed_store` entry (keyed on gallery filenames).

## Host access to the archive volume (`m` → `/api/host-mount`)

The container is the **sole owner** of the encrypted archive volume. External host
access (to manage the archive over samba) goes **through the container**, never by
mounting the volume directly — two independent mounts of one ext4 filesystem
corrupt it and lose data (the historic `m` bug).

The host script `~/dot-files/scripts/m` (in the **dot-files** repo) is now a thin
API client: it reads `APP_USERNAME`/`APP_PASSWORD` and the published port from
`~/dot-files/docker-compose/comfy-chatbot.yml`, logs in for a session cookie (to mount
only; `m -u` needs no password), then calls:

- `POST /api/host-mount` — under `archive_lock`, asks the agent (`host-mount`
  action) to bind the **single** archive mount onto the agent-configured
  `HOST_MOUNT_DIR` (`/run/media/private/ben/secure`, owned by `HOST_MOUNT_USER`).
  Returns `{ok, mountpoint}`. `m` then starts `samba` / `docker-snap-alt`.
- `POST /api/host-unmount` — pops the host bind and closes the volume (back to
  unmounted-at-rest, so `/fscheck` works), including an `/archive-explore` mount. `m -u`
  stops the containers first. **No login**, so cron can run it: it needs the header
  `X-Comfy-Unmount: 1` instead, which a web page can't send cross-site. Already closed is
  a 200 with `already: true`; a busy archive is a 409. The output volume and the session
  are untouched. See `ADR/passwordless-archive-unmount.md`.
- `GET /api/host-status` — reports `{configured, host_mounted, open}`.

**Exclusive mode:** while the host mount is active, `/api/archive` and `/api/fscheck`
refuse (HTTP 409, "run `m -u` first"), gated by `volumes.host_mount_active()` (`services/volumes.py`)
which reads the agent's enhanced `status` action (`host_mounted`). Belt-and-suspenders:
the agent's `fsck` also refuses whenever the backing file is attached to a loop
device (`losetup -j`), catching any use its own mountpoint checks can't see.

The invariant that makes this safe: the LUKS volume is decrypted and ext4-mounted
**exactly once**; the container (`/app/archive`) and host samba (`HOST_MOUNT_DIR`)
are both **bind mounts** of that one mount — never a second `cryptsetup`/`zuluCrypt`
open. Consequence: host access **requires the container running** (`m` preflights
`/health`); the passphrase (`SECRET_KEY`) never leaves the container/agent.

Deploying this needs the updated `archive-agent` on the host (the `host-mount`/
`host-unmount`/`status` actions ship in `packaging/agent/archive-agent`; the
`HOST_MOUNT_*` keys have safe defaults so `/etc/archive-agent.conf` need not change).

## Live Configuration (Host Machine)

The `docker-compose.yml` in this repo is an **example only**. The live deployment uses:

- **Docker Compose file**: `~/dot-files/docker-compose/comfy-chatbot.yml`
- **ComfyUI workflows**: `~/comfy-workflows/` on the host `$PROD_SERVER` (bind-mounted into the container at `/app/workflows` per that compose file; image2video templates live in `~/comfy-workflows/image2video/`)

**Ask the user's permission before accessing the prod server (`$PROD_SERVER`) in any
way**: ssh, scp, or reading or writing `~/comfy-workflows/`. It is the live
deployment. If permission is refused or blocked, hand the user the exact command to run
with `!` instead.

## Adapting a ComfyUI workflow (the `adapt-workflow` skill)

To turn a workflow exported from the ComfyUI editor into a template this app can use,
run the **`adapt-workflow`** skill (`.claude/skills/adapt-workflow/`). It covers: adding
`<PROMPT>`, a LoRA chain and the other tokens from "Workflow Template Parameters";
removing nodes the app replaces, such as resolution helpers; which `~/comfy-workflows/`
folder each kind goes in; and installing the result on the prod server (with
permission, as above). Its `scripts/validate_template.py` runs a template through
`workflow.py` (placeholder fill, LoRA strip, dangling links, `apply_resolution`, seeds)
and should pass before anything is installed.

## Releasing & deploying (the `push-to-portainer` skill)

After **successfully completing a feature** (change implemented, tests/build passing),
run the **`push-to-portainer`** skill to release and deploy it: it commits & pushes to
`main`, cuts a release with `scripts/make-release`, watches the GitHub Actions build
(fixing any failures), and then redeploys the live `comfy-chatbot` stack on the Portainer
server ($PROD_SERVER) to pull the new image.

**Always get explicit confirmation from the user before the Portainer update (Stage 4).**
The redeploy restarts the live service, so pause after the release build is green and ask
the user to approve before running the redeploy — never update Portainer automatically.
