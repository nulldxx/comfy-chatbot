"""Re-locking the appliance: the idle timeout, /logoff and /logout all end up here."""

import logging

from comfy_chatbot import archive_browse
from comfy_chatbot import auth_store
from comfy_chatbot import config
from comfy_chatbot import generation_service
from comfy_chatbot import idle_lock
from comfy_chatbot import remembered_logins
from comfy_chatbot.generation_service import TERMINAL_STATUSES
from comfy_chatbot.services import auth_state, volumes

# Flask's app.logger is this logger: it is named after app.py's module.
log = logging.getLogger("comfy_chatbot.app")


def running_job_count() -> int:
    """How many jobs are still in flight. The one definition of "busy" shared by the
    idle clock and the explicit lockdown, so the two can't drift apart."""
    with generation_service.jobs_lock:
        return sum(1 for rec in generation_service.jobs.values()
                   if rec.get("status") not in TERMINAL_STATUSES)


def idle_busy() -> bool:
    """True while any job is still running, which suspends the idle clock.

    Necessary because a server-driven sequence run drives its loop in a daemon
    thread and can go for hours (COMFY_POLL_TIMEOUT_SECONDS is 4h) without a single
    incoming request — a request-timestamp-only clock would log the user off and
    unmount the output volume from under it. Also covers /api/fscheck jobs, which
    hold archive_lock for up to FSCK_TIMEOUT."""
    return running_job_count() > 0


def lock_down(keep_remembered: bool = False) -> bool:
    """Re-lock the appliance: close the encrypted volumes, forget the in-memory login
    password and invalidate every session cookie.

    Two callers: the idle timeout (idle_lock_down) and an explicit user request
    (/logoff, /logout). Deliberately reason-agnostic — each caller logs its own why —
    so that "the box is locked" means exactly one thing however it was reached.

    It also forgets the logins that phones remember, unless keep_remembered: the idle
    timeout keeps them, as unlocking again after it is what they are for.

    Returns True when the lockdown completed, False when it could not run right now
    (a lock was held by an in-flight archive/fsck/mount). The idle path retries on the
    next tick; the request paths report it and leave the session alone, rather than
    leaving a half-locked state or a sign-out that didn't actually lock anything.

    Volume work happens before the credentials are dropped so that "logged off" and
    "volumes closed" land together. The agent's `unmount` action takes no passphrase,
    so the ordering is a matter of atomicity, not capability."""
    if not volumes.archive_lock.acquire(blocking=False):
        log.debug("lockdown deferred: archive busy")
        return False
    try:
        if config.ARCHIVE_VOLUME:
            # The host bind (samba, via `m`) is the only long-lived archive exposure;
            # everything else unmounts in api_archive's finally. Dropping it also
            # closes the volume.
            try:
                if volumes.host_mount_active():
                    resp = volumes.agent_request({
                        "action": "host-unmount", "target": "host",
                        "volume": config.ARCHIVE_VOLUME,
                    })
                    if not resp.get("ok"):
                        log.warning("lockdown host-unmount failed: %s",
                                           resp.get("error"))
            except RuntimeError as exc:
                log.warning("lockdown host-unmount failed: %s", exc)
            # Belt and braces: close the archive if anything left it open — an
            # /archive-explore lease is the one long-lived case besides the host bind.
            try:
                volumes.agent_request({"action": "unmount", "volume": config.ARCHIVE_VOLUME})
            except RuntimeError as exc:
                log.debug("lockdown archive unmount: %s", exc)
            archive_browse.note_closed()

        if config.OUTPUT_VOLUME:
            if not volumes.output_mount_lock.acquire(blocking=False):
                log.debug("lockdown deferred: output mount busy")
                return False
            try:
                resp = volumes.agent_request({"action": "unmount", "target": "output",
                                              "volume": config.OUTPUT_VOLUME})
                if not resp.get("ok"):
                    log.warning("lockdown output unmount failed: %s",
                                       resp.get("error"))
            except RuntimeError as exc:
                log.warning("lockdown output unmount failed: %s", exc)
            finally:
                volumes.output_mount_lock.release()
    finally:
        volumes.archive_lock.release()

    auth_store.clear_session_password()
    auth_state.bump_auth_epoch()
    if not keep_remembered:
        remembered_logins.forget_all()
    # Tell the watchdog the work is already done, so a manual lockdown isn't repeated
    # (and misreported as an idle one) when the clock later runs out.
    idle_lock.note_locked_down()
    return True


def idle_lock_down() -> bool:
    """The idle timeout's lockdown callback — lock_down plus the idle-specific log.
    app.py wires it into idle_lock.configure()."""
    if not lock_down(keep_remembered=True):
        return False
    log.info("idle for %ss — logged off and closed the encrypted volumes",
                    config.IDLE_TIMEOUT_SECONDS)
    return True


def logoff_refusal():
    """Why an explicit lockdown can't run right now, or None if it can.

    Only reason so far: a job is still in flight. A sequence run drives its loop in a
    daemon thread for up to COMFY_POLL_TIMEOUT_SECONDS (4h) with no incoming requests,
    so unmounting the output volume under it would throw away everything it had left
    to write. Same guard the idle clock uses (idle_busy), surfaced as a message."""
    running = running_job_count()
    if running:
        return (f"{running} job(s) still running — wait for them to finish "
                f"or cancel them first.")
    return None
