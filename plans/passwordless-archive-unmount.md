# Passwordless archive unmount, for `m -u` from cron

## Context

`m -u` logs in to the web app before it unmounts the archive. Once the password has been
changed in the UI, the compose `APP_PASSWORD` no longer works and `m` prompts, so it can't
run from cron. Closing a volume needs no passphrase (the agent's `unmount` takes none);
only the route's `@login_required` asks for one.

Outcome: `m -u` runs unattended with no password. Mounting still needs one.

Decisions made:
- **Archive only.** The output volume, the web session and running generations are untouched.
- **Any LAN client may call it**, by POST with a custom header, so a web page can't trigger it
  (a cross-site custom header needs a CORS preflight, which the app never grants).

## App changes (this repo)

**`comfy_chatbot/routes/archive.py`: change `POST /api/host-unmount`** (no second route)
- Replace `@login_required` with a check for `X-Comfy-Unmount: 1`; without it, raise
  `ApiError(..., 403)` (`services/errors.py`). The other host routes keep their login.
- Take `volumes.archive_lock` **non-blocking** and answer 409 if busy, as `/api/host-mount`
  does. An archive copy or fsck is never interrupted, and anonymous calls can't tie up
  worker threads.
- It no longer marks activity, so a cron run doesn't extend the idle clock.

**`comfy_chatbot/services/volumes.py`: new `close_archive()`** (caller holds the lock)
1. Ask the agent for `status`. If not `open` and not `host_mounted`, return success with
   `already: true`. Today a second unmount fails with a 502, which cron would hit nightly.
2. If `host_mounted`, send `host-unmount`.
3. If `status` still says `open`, send plain `unmount`. This covers an `/archive-explore`
   mount, including one left bound when `m` mounted over it.
4. Check `status` again. Still open or mounted is an error (502) carrying the agent's own text,
   because `m` matches on `close mapper` / `still in use` to start its recovery.

The route calls `archive_browse.note_closed()` once closed. An open archive browser simply
re-mounts on its next request.

`archive-agent` does not change, so there is no host package to update.

## `m` changes (`~/dot-files-alt/scripts/m`, separate repo)

- `-u`: drop `login`, and send the header on the unmount call.
- Move the "could not read APP_USERNAME/APP_PASSWORD" check into `login()`, so `-u` doesn't
  need credentials in the compose file. It still reads the port from there.
- `-u`: run `require_container` **before** `stop_consumers`, so samba isn't stopped when the
  app is down and the unmount can't happen.
- Use `sudo -n` when there is no terminal. The chmod is already best-effort, and the agent
  repeats it on the next mount. If stale-mount recovery needs root and can't get it, `m`
  exits non-zero with the error.

Crontab entry for ben on moria (not root: `m` uses `$HOME`), adjusting the time and path:

```
0 3 * * * $HOME/dot-files-alt/scripts/m -u >/dev/null
```

Errors go to stderr, so cron still reports them. **This stops samba even mid-copy**, as
`m -u` does now.

## Tests and docs

- `tests/test_archive.py`: update the host-unmount tests. Cover: header without a session
  succeeds; no header is 403 and sends the agent nothing; already closed is 200; lock held is
  409; browse-only mount gets closed; still open afterwards is 502 with the agent's text;
  the output volume, password and auth epoch are untouched.
- `tests/test_url_map.py`: add the route to `PUBLIC`, and assert `/api/host-mount` and
  `/api/host-status` still need a login.
- `CLAUDE.md`: the host access section and the "All routes except…" line.
- Commit this plan to `plans/passwordless-archive-unmount.md` first; rewrite it as
  `ADR/passwordless-archive-unmount.md` when done.

## Verification

1. `./scripts/lint` and `python -m unittest discover tests/`; `bash -n` and ShellCheck on `m`.
2. Run `m -u` against a stub HTTP server with fake `docker` and `sudo` on `PATH`, under
   `env -i HOME=… PATH=/usr/bin:/bin` and with no terminal. Check that it never prompts, and
   its exit codes for 200, 409 and 502.
3. Release with `push-to-portainer`, asking before the Portainer redeploy.
4. On moria, with permission or run by Ben: `m`, then `m -u </dev/null`, then `m -u` again
   (already closed). Confirm the web app is still signed in and `/fscheck` works.

**Rollout order:** deploy the app, then update `m` on moria straight after. Until both are in
place `m -u` fails with a clear error (403 or "not authenticated") after stopping samba, and
leaves the archive mounted.

## Not included

- The idle lock still doesn't stop samba before unmounting, so its close may fail. A nightly
  `m -u` stops samba first, which limits how long that lasts. Fixing it is separate work.
