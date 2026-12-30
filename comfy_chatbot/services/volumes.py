"""The encrypted volumes: the two locks, the host agent and the lazy output mount.

Lock order, wherever both are held: archive_lock, then output_mount_lock."""

import json
import logging
import threading
import time

from comfy_chatbot import agent_client
from comfy_chatbot import auth_store
from comfy_chatbot import config
from comfy_chatbot.services import auth_state

# Flask's app.logger is this logger: it is named after app.py's module.
log = logging.getLogger("comfy_chatbot.app")


# Only one archive mount/copy/unmount cycle at a time (gunicorn runs gthread workers).
archive_lock = threading.Lock()
# Serialises the lazy output-volume check+mount so two simultaneous first-logins
# (or a login racing an in-flight mount) don't both drive the agent at once.
output_mount_lock = threading.Lock()


# Message shown when an op is refused because the host has the archive mounted.
HOST_MOUNT_BUSY = ("archive volume is mounted for host access; "
                   "run `m -u` on the host first")


def agent_request(payload: dict, timeout: float = 120.0) -> dict:
    """Send one request to the host archive agent; raise RuntimeError on failure."""
    return agent_client.send(payload, config.ARCHIVE_AGENT_SOCKET, timeout)


def volume_exists(volume: str) -> bool:
    """True if the agent reports the volume's backing file exists on the host.

    The re-key flow must ask the agent rather than stat the path itself: the volume
    backing files (e.g. ``/data/.../archive.iso``) live on the host and are NOT
    mounted into this container, so ``Path(volume).exists()`` here is always False.
    That was the historic bug — the re-key silently found "no volumes" and skipped
    them all while still committing the new password. Raises RuntimeError if the agent
    errors, so callers can fail closed rather than skip an existing volume."""
    resp = agent_request({"action": "exists", "volume": volume})
    if not resp.get("ok"):
        raise RuntimeError(resp.get("error", "volume existence probe failed"))
    return bool(resp.get("exists"))


def host_mount_active() -> bool:
    """True if the archive volume is currently exposed to the host (via `m`).
    While it is, archive/fsck ops must not run — they share the one physical
    volume, and fsck needs it unmounted. Derived from the agent's status so it
    can't drift across container restarts. Fails safe: an unreachable agent or a
    malformed reply is treated as 'not host-mounted' so normal ops aren't blocked
    by a transient error (the agent enforces its own mount/fsck preconditions)."""
    if not config.ARCHIVE_VOLUME:
        return False
    try:
        resp = agent_request({"action": "status", "volume": config.ARCHIVE_VOLUME})
    except RuntimeError:
        return False
    return bool(resp.get("host_mounted"))


def _archive_status() -> dict:
    resp = agent_request({"action": "status", "volume": config.ARCHIVE_VOLUME})
    if not resp.get("ok"):
        raise RuntimeError(resp.get("error", "archive status probe failed"))
    return resp


def close_archive() -> bool:
    """Take the archive off the host and close it, however it came to be open.

    The caller holds archive_lock. Needs no passphrase. Returns False if it was already
    closed, True if this call closed it, and raises RuntimeError if it is still open
    afterwards. That error carries the agent's own text, which `m` matches on to decide
    whether to clean up a stale mapper."""
    status = _archive_status()
    if not status.get("open") and not status.get("host_mounted"):
        return False

    error = None
    if status.get("host_mounted"):
        resp = agent_request({"action": "host-unmount", "target": "host",
                              "volume": config.ARCHIVE_VOLUME})
        error = resp.get("error")
        status = _archive_status()
    # Still open: /archive-explore's bind may be holding it, on its own or underneath
    # a host mount made while someone was browsing.
    if status.get("open"):
        resp = agent_request({"action": "unmount", "volume": config.ARCHIVE_VOLUME})
        error = resp.get("error") or error
        status = _archive_status()

    if status.get("open") or status.get("host_mounted"):
        raise RuntimeError(error or "the archive volume is still in use")
    return True


def output_already_mounted() -> bool:
    """True if the encrypted output volume's mount marker is visible here."""
    return bool(config.OUTPUT_VOLUME) and (config.IMAGES_DIR / config.OUTPUT_MARKER).exists()


def write_output_fscheck(resp: dict) -> None:
    """Record the output volume's fsck result (with a timestamp) for /api/fscheck to
    surface — the app-side equivalent of agent_client._write_fscheck_result, used on
    the lazy (post-login) output check. Best-effort."""
    record = {"checked_at": time.time()}
    record.update(resp)
    try:
        with open(config.OUTPUT_FSCHECK_RESULT, "w", encoding="utf-8") as fh:
            json.dump(record, fh)
    except OSError as exc:
        log.warning("could not write output fscheck result: %s", exc)


def read_output_fscheck() -> dict:
    """Read the output volume's last startup fsck result (written by the entrypoint
    via `agent_client check-output`). A missing/unreadable file means the check
    hasn't produced a result yet (fresh deploy, or the volume wasn't provisioned)."""
    try:
        with open(config.OUTPUT_FSCHECK_RESULT, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {"available": False}


def lazy_output_check_and_mount() -> None:
    """Unlock the output volume on first login, when a UI password is set.

    Once a password is set the output volume can no longer auto-mount at startup (no
    password is available then — the entrypoint skips it), so it becomes mount-on-
    first-login: fsck it while still unmounted, then mount it with the password-derived
    passphrase and wait for the marker. Runs on a background thread so login returns
    at once; image/session endpoints stay guarded by require_output_storage() until the
    marker appears. Idempotent — a login while already mounted is a no-op."""
    if not config.OUTPUT_VOLUME or not auth_store.password_is_set():
        return
    with output_mount_lock:
        if output_already_mounted():
            return
        try:
            passphrase = auth_state.effective_passphrase()
        except Exception as exc:  # VolumeLockedError etc. — shouldn't happen post-login
            log.warning("lazy output mount: %s", exc)
            return

        # fsck first: e2fsck needs the fs unmounted, and the entrypoint no longer
        # checks it at startup once a password is set. Clear any stale mount left by
        # an unclean stop, then check. Best-effort — never blocks the mount.
        try:
            agent_request({"action": "unmount", "target": "output",
                           "volume": config.OUTPUT_VOLUME})
        except RuntimeError:
            pass
        try:
            result = agent_request({
                "action": "fsck", "target": "output",
                "volume": config.OUTPUT_VOLUME, "password": passphrase,
            }, timeout=config.FSCK_TIMEOUT)
            write_output_fscheck(result)
        except RuntimeError as exc:
            log.warning("lazy output fsck: %s", exc)
            write_output_fscheck({"ok": False, "error": str(exc)})

        # Mount (create-if-missing) with the derived passphrase.
        try:
            resp = agent_request({
                "action": "mount", "target": "output",
                "volume": config.OUTPUT_VOLUME, "password": passphrase,
                "create": True, "size": config.OUTPUT_SIZE,
            })
        except RuntimeError as exc:
            log.error("lazy output mount failed: %s", exc)
            return
        if not resp.get("ok"):
            log.error("lazy output mount failed: %s", resp.get("error"))
            return

        # Wait for the marker to propagate in via the rshared bind (as the entrypoint
        # does), so we never treat IMAGES_DIR as ready before it actually is.
        for _ in range(50):
            if output_already_mounted():
                log.info("output volume unlocked and mounted")
                return
            time.sleep(0.1)
        log.error("output volume mounted but marker never appeared at %s",
                         config.IMAGES_DIR / config.OUTPUT_MARKER)


def start_lazy_output_mount() -> None:
    """Kick off the lazy output check+mount on a daemon thread (non-blocking login)."""
    if not config.OUTPUT_VOLUME or not auth_store.password_is_set():
        return
    threading.Thread(target=lazy_output_check_and_mount, daemon=True).start()


def archive_browse_expired():
    """The browse lease's watchdog callback: close the archive again.

    Returns False (retried on the next tick) rather than blocking when an archive op
    or fsck holds archive_lock — the same non-blocking contract lock_down() uses, so
    a lapsed lease can never stall a request that is already doing volume work."""
    if not config.ARCHIVE_VOLUME:
        return True
    if not archive_lock.acquire(blocking=False):
        log.debug("archive browse auto-close deferred: archive busy")
        return False
    try:
        agent_request({"action": "unmount", "volume": config.ARCHIVE_VOLUME})
    except RuntimeError as exc:
        log.warning("archive browse auto-close unmount failed: %s", exc)
    finally:
        archive_lock.release()
    log.info("archive idle for %ss — closed the encrypted archive volume",
                    config.ARCHIVE_BROWSE_TIMEOUT_SECONDS)
    return True
