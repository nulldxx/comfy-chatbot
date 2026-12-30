# Passwordless archive unmount

`POST /api/host-unmount` needs no login, so `m -u` can run from cron.

## Why

`m -u` used to log in first. Once the password has been changed in the UI, the compose
`APP_PASSWORD` stops working and `m` has to prompt for the real one. Closing a volume
needs no passphrase, so the login protected nothing that mattered: the call can only lock
the archive, never open or read it. The worst abuse is cutting off a samba session.

## How it works

- **A header instead of a login.** The request must carry `X-Comfy-Unmount: 1`, else 403.
  A web page can't send a custom header cross-site without a CORS preflight, which the app
  never grants. Any device that can reach the port can call it; that was accepted rather
  than adding a token to manage. A session cookie is not a substitute for the header.
- **`volumes.close_archive()`** asks the agent for `status`, sends `host-unmount` if the
  host has the volume, then `unmount` if it is still open (an `/archive-explore` mount,
  which can also sit underneath a host one), and checks `status` again.
- **Already closed is a success** (`already: true`), so a nightly run stays quiet.
- **Still open is a 502** with the agent's own text, which `m` matches on to start its
  stale-mapper recovery.
- **`archive_lock` is taken without waiting**: 409 while an archive copy or fsck runs.
  Nothing is interrupted, and anonymous calls can't tie up worker threads.
- **Archive only.** The output volume, the in-memory password, sessions and the idle clock
  are untouched.

## In `m` (dot-files-alt)

`-u` skips the login and checks the container is up before stopping samba. With no
terminal, `sudo` runs as `sudo -n`, so it fails rather than waiting for a password.

    0 3 * * * $HOME/dot-files-alt/scripts/m -u >/dev/null

This stops samba even in the middle of a copy.

## Limits

- Recovering a stale mapper needs root. From cron without passwordless sudo, `m` exits
  non-zero and leaves it for an interactive run.
- The idle lock still unmounts without stopping samba, so its close may fail.
