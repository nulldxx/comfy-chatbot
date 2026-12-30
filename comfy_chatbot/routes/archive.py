"""The encrypted archive: archiving, fsck, host access and browsing.

See ADR/archive-explore.md."""

import re
import shutil
import uuid
from pathlib import Path

from flask import Blueprint, current_app, jsonify, request, send_from_directory
from werkzeug.security import safe_join

from comfy_chatbot import archive_browse
from comfy_chatbot import config
from comfy_chatbot import generation_service
from comfy_chatbot.image_store import select_images
from comfy_chatbot.persistence import slugify
from comfy_chatbot.routes import gallery
from comfy_chatbot.routes.decorators import login_required
from comfy_chatbot.services import auth_state, volumes
from comfy_chatbot.services.errors import ApiError

bp = Blueprint("archive", __name__)

# Required by the one state-changing route that takes no login (api_host_unmount).
UNMOUNT_HEADER = "X-Comfy-Unmount"


def _next_archive_index(dest_dir: Path, prefix: str) -> int:
    """First free sequence number for <prefix>NNN.<ext> files in dest_dir.

    Session archives are renumbered from 001, but the staging folder is named after
    the (slugified) session name, so archiving a second batch under the same name
    lands in the same folder. Originals are deleted after copying, so continuing the
    numbering rather than restarting it is what keeps that from destroying the first
    batch."""
    pattern = re.compile(re.escape(prefix) + r"(\d+)$")
    highest = 0
    try:
        entries = list(dest_dir.iterdir())
    except OSError:
        return 1
    for entry in entries:
        match = pattern.fullmatch(entry.stem)
        if match:
            highest = max(highest, int(match.group(1)))
    return highest + 1


@bp.route("/api/archive", methods=["POST"])
@login_required
def api_archive():
    if not config.ARCHIVE_VOLUME:
        return jsonify({"error": "Archiving is not configured on the server."}), 503

    body = request.get_json(silent=True) or {}
    scope = body.get("scope")
    try:
        files = select_images(scope, body.get("filenames"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400

    if not files:
        return jsonify({"archived": 0})

    # Use the caller's name (slugified) as the staging folder, falling back to a
    # random guid when no usable name was supplied.
    folder = slugify(body.get("name")) or uuid.uuid4().hex
    with volumes.archive_lock:
        # Refuse if the host currently has the volume mounted (via `m`): it's one
        # physical volume, and archiving under it would fight the host's bind.
        if volumes.host_mount_active():
            return jsonify({"error": volumes.HOST_MOUNT_BUSY}), 409
        try:
            resp = volumes.agent_request({
                "action": "mount",
                "volume": config.ARCHIVE_VOLUME,
                "password": auth_state.effective_passphrase(),
                # Self-provision on first archive if the volume file is absent
                # (mirrors the output volume). Safe on an existing volume: the
                # agent's open(volume, "xb") never clobbers one that exists.
                "create": True,
                "size": config.ARCHIVE_SIZE,
            })
        except RuntimeError as exc:
            return jsonify({"error": str(exc)}), 502
        if not resp.get("ok"):
            return jsonify({"error": resp.get("error", "mount failed")}), 502

        try:
            # Safety: the agent writes ARCHIVE_MARKER at the volume root on mount.
            # If it isn't visible the encrypted volume didn't propagate in (e.g.
            # MOUNT_DIR and this bind source disagree), so writing here would land
            # on plain disk. Abort before deleting anything.
            if not (config.ARCHIVE_MOUNT_DIR / config.ARCHIVE_MARKER).exists():
                return jsonify({"error": "archive volume not mounted (safety check "
                                         "failed); no files were deleted"}), 500
            dest_dir = config.ARCHIVE_MOUNT_DIR / "staging" / folder
            dest_dir.mkdir(parents=True, exist_ok=True)
            # Copy + verify every file before deleting any original (move semantics).
            # Session archives are renamed <folder>001.<ext>, <folder>002.<ext>, … to
            # lock in the user's drag-sorted order on disk; other scopes keep original
            # names. Numbering continues past anything already staged under this name,
            # so archiving twice into the same folder can't overwrite the first batch.
            start = _next_archive_index(dest_dir, folder) if scope == "session" else 0
            copied = []
            for i, src in enumerate(files):
                fname = (f"{folder}{start + i:03d}{src.suffix.lower()}"
                         if scope == "session" else src.name)
                dest = dest_dir / fname
                # copyfile (data only) rather than copy2: exFAT can't store
                # POSIX permissions, so copystat's chmod raises EPERM there.
                shutil.copyfile(src, dest)
                if dest.stat().st_size != src.stat().st_size:
                    raise OSError(f"size mismatch after copying {src.name}")
                copied.append(src)
            for src in copied:
                src.unlink()
        except OSError as exc:
            return jsonify({"error": f"archive failed: {exc}"}), 500
        finally:
            try:
                volumes.agent_request({"action": "unmount", "volume": config.ARCHIVE_VOLUME})
            except RuntimeError as exc:
                current_app.logger.warning("archive agent unmount failed: %s", exc)
            # Whatever happened, the volume is no longer ours to hold: drop any
            # /archive-explore lease so its watchdog doesn't unmount a second time.
            # The browser transparently re-mounts on its next request.
            archive_browse.note_closed()

    return jsonify({"archived": len(files), "folder": folder})


@bp.route("/api/fscheck", methods=["POST"])
@login_required
def api_fscheck():
    """Check + auto-repair the encrypted volumes. Returns a job_id immediately; the
    work runs on a background thread streamed over /api/progress/<job_id> (fsck can
    take minutes and would otherwise blow the gunicorn worker timeout).

    The output volume is mounted for the container's whole life and so can't be
    checked live — we surface the result of its startup check instead. The archive
    volume is normally unmounted, so we fsck it now via the agent, serialised with
    archive_lock so a fsck and an archive op can never touch the volume at once."""

    def job(emit, _job_id):
        result: dict = {"archive": None, "output": None}

        # Output volume: report the startup check result; no live action.
        if config.OUTPUT_VOLUME:
            emit("Reading output volume check (from container startup)…")
            result["output"] = volumes.read_output_fscheck()
        else:
            result["output"] = {"configured": False}

        # Archive volume: check it now (it's unmounted between archive ops).
        if not config.ARCHIVE_VOLUME:
            result["archive"] = {"configured": False}
        else:
            emit("Checking archive volume… (this may take a few minutes)")
            with volumes.archive_lock:
                # Refuse while the host has the volume mounted (via `m`): e2fsck
                # must run on an unmounted fs, and a live host bind + a second
                # mapper is the exact data-loss path this design removes.
                if volumes.host_mount_active():
                    result["archive"] = {"ok": False, "error": volumes.HOST_MOUNT_BUSY}
                    return result
                # Clear any stale mount left by a killed archive op — e2fsck needs
                # an unmounted fs. archive_lock guarantees no concurrent archive
                # op; a "not mounted" reply (the normal case) is ignored.
                try:
                    volumes.agent_request({"action": "unmount", "target": "archive",
                                           "volume": config.ARCHIVE_VOLUME})
                except RuntimeError:
                    pass
                # An /archive-explore lease is exactly such a "stale" mount from
                # e2fsck's point of view; we just closed it, so disarm it.
                archive_browse.note_closed()
                try:
                    result["archive"] = volumes.agent_request({
                        "action": "fsck",
                        "target": "archive",
                        "volume": config.ARCHIVE_VOLUME,
                        "password": auth_state.effective_passphrase(),
                    }, timeout=config.FSCK_TIMEOUT)
                except RuntimeError as exc:
                    result["archive"] = {"ok": False, "error": str(exc)}
        return result

    job_id = generation_service.start_background_job(job, kind="fscheck", summary="Filesystem check")
    return jsonify({"job_id": job_id})


@bp.route("/api/host-mount", methods=["POST"])
@login_required
def api_host_mount():
    """Expose the encrypted archive volume on the host (for `m` → samba). The
    container is the sole owner of the physical volume; the host no longer mounts
    it directly. Serialised with archive_lock so it never races an archive/fsck op
    (returns 409 if one holds the lock). The agent binds the single archive mount
    onto its server-configured HOST_MOUNT_DIR — never a second decrypt."""
    if not config.ARCHIVE_VOLUME:
        return jsonify({"error": "Archiving is not configured on the server."}), 503

    if not volumes.archive_lock.acquire(blocking=False):
        return jsonify({"error": "an archive operation is in progress; try again"}), 409
    try:
        try:
            resp = volumes.agent_request({
                "action": "host-mount",
                "target": "host",
                "volume": config.ARCHIVE_VOLUME,
                "password": auth_state.effective_passphrase(),
                "create": True,
                "size": config.ARCHIVE_SIZE,
            })
        except RuntimeError as exc:
            return jsonify({"error": str(exc)}), 502
        if not resp.get("ok"):
            return jsonify({"error": resp.get("error", "host-mount failed")}), 502
        # The host now owns the one physical volume. Drop the browse lease so its
        # watchdog can't later unmount the bind samba is serving from.
        archive_browse.note_closed()
        return jsonify({"ok": True, "mountpoint": resp.get("mountpoint")})
    finally:
        volumes.archive_lock.release()


@bp.route("/api/host-unmount", methods=["POST"])
def api_host_unmount():
    """Take the archive off the host and close it, so it is unmounted at rest again.

    Deliberately needs no login, so `m -u` can run from cron: it can only lock the
    archive, never open or read it. The header is there to stop a web page doing it:
    a cross-site request can't carry a custom header without a CORS preflight, which
    this app never grants. See ADR/passwordless-archive-unmount.md."""
    if request.headers.get(UNMOUNT_HEADER) != "1":
        raise ApiError(f"send the header '{UNMOUNT_HEADER}: 1' to unmount the archive", 403)
    if not config.ARCHIVE_VOLUME:
        raise ApiError("Archiving is not configured on the server.", 503)

    # Non-blocking: never interrupt a copy or fsck, nor let anonymous requests queue
    # up on worker threads behind one.
    if not volumes.archive_lock.acquire(blocking=False):
        raise ApiError("an archive operation is in progress; try again", 409)
    try:
        closed = volumes.close_archive()
        archive_browse.note_closed()
    except RuntimeError as exc:
        raise ApiError(str(exc), 502) from exc
    finally:
        volumes.archive_lock.release()
    return jsonify({"ok": True, "already": not closed})


@bp.route("/api/host-status", methods=["GET"])
@login_required
def api_host_status():
    """Report whether the archive volume is currently exposed to the host, so `m`
    can be idempotent and report state."""
    if not config.ARCHIVE_VOLUME:
        return jsonify({"configured": False})
    try:
        resp = volumes.agent_request({"action": "status", "volume": config.ARCHIVE_VOLUME})
    except RuntimeError as exc:
        return jsonify({"error": str(exc)}), 502
    return jsonify({
        "configured": True,
        "host_mounted": bool(resp.get("host_mounted")),
        "open": bool(resp.get("open")),
    })


# Reading the archive is unlike every other archive operation: instead of one
# mount-work-unmount cycle inside a single request, a browse session spans minutes
# and many requests (a listing, each thumbnail, each slide of a slideshow). So the
# volume is mounted on the first request and held on a lease that every subsequent
# request renews; archive_browse's watchdog closes it once nobody has browsed for
# ARCHIVE_BROWSE_TIMEOUT_SECONDS. See ADR/archive-explore.md.

# Entries never shown or traversed by the browser. The marker is proof-of-mount, not
# content, and lost+found belongs to the filesystem.
_ARCHIVE_HIDDEN = {config.ARCHIVE_MARKER, "lost+found"}


def _archive_browse_open():
    """Mount the archive volume for browsing and renew the lease.

    Returns None on success, or a Flask (body, status) tuple to return as-is.
    Idempotent: the agent's _open_volume recovers when the volume is already open,
    so a second call just re-establishes the bind — which is what makes every browse
    endpoint able to call this unconditionally instead of needing an explicit open.

    Deliberately does NOT pass ``create``. api_archive self-provisions the volume on
    first archive because it is about to write to it; browsing must never conjure an
    empty 20G volume just because someone typed /archive-explore."""
    if not config.ARCHIVE_VOLUME:
        return jsonify({"error": "Archiving is not configured on the server."}), 503

    # Fast path: the lease is live and the mount is still visible here, so just renew
    # it. This matters more than it looks — every thumbnail in a folder and every
    # slide of a slideshow comes through here, and the slow path below costs two
    # agent round-trips serialised on archive_lock. The marker is what makes the
    # shortcut safe: if anything unmounted the volume without telling the lease, it
    # disappears and we fall through and re-mount.
    if archive_browse.is_open() and (config.ARCHIVE_MOUNT_DIR / config.ARCHIVE_MARKER).exists():
        archive_browse.touch()
        return None

    with volumes.archive_lock:
        # One physical volume: while the host holds it (via `m`), refuse exactly as
        # archive and fsck do. Not merely for consistency — the lease's auto-close
        # issues `unmount`, which would pop the bind samba is serving from.
        if volumes.host_mount_active():
            return jsonify({"error": volumes.HOST_MOUNT_BUSY}), 409
        try:
            resp = volumes.agent_request({
                "action": "mount",
                "volume": config.ARCHIVE_VOLUME,
                "password": auth_state.effective_passphrase(),
            })
        except RuntimeError as exc:
            return jsonify({"error": str(exc)}), 502
        if not resp.get("ok"):
            return jsonify({"error": resp.get("error", "mount failed")}), 502

        # Same safety contract as api_archive: without the marker we would be
        # reading the container's own writable layer rather than the decrypted
        # volume, and reporting an empty archive as though the files were gone.
        if not (config.ARCHIVE_MOUNT_DIR / config.ARCHIVE_MARKER).exists():
            return jsonify({"error": "archive volume not mounted "
                                     "(safety check failed)"}), 500
        archive_browse.touch()
    return None


def _archive_browse_close():
    """Unmount the archive volume and drop the lease. Returns None or an error tuple."""
    if not config.ARCHIVE_VOLUME:
        return jsonify({"error": "Archiving is not configured on the server."}), 503
    with volumes.archive_lock:
        try:
            volumes.agent_request({"action": "unmount", "volume": config.ARCHIVE_VOLUME})
        except RuntimeError as exc:
            return jsonify({"error": str(exc)}), 502
        finally:
            archive_browse.note_closed()
    return None


def _archive_path(rel):
    """Resolve a client-supplied relative path inside the mounted archive.

    Returns a Path, or None if the path escapes the volume or names a hidden entry.
    safe_join does the traversal work (rejecting ``..`` and absolute paths); the
    component scan on top of it keeps the proof-of-mount marker and lost+found out
    of reach, so the browser can never list or delete them."""
    rel = (rel or "").strip().strip("/")
    if not rel:
        return config.ARCHIVE_MOUNT_DIR
    joined = safe_join(str(config.ARCHIVE_MOUNT_DIR), rel)
    if joined is None:
        return None
    parts = Path(rel).parts
    if any(p in _ARCHIVE_HIDDEN or p.startswith(".") for p in parts):
        return None
    return Path(joined)


def _archive_url(path):
    """The /archive-file/ URL for a path inside the archive."""
    return "/archive-file/" + path.relative_to(config.ARCHIVE_MOUNT_DIR).as_posix()


def _archive_visible(path):
    """True if a directory entry should be shown by the browser."""
    return path.name not in _ARCHIVE_HIDDEN and not path.name.startswith(".")


def _archive_media(directory):
    """Every media file at or below `directory`, sorted by relative path.

    Sorted by path rather than mtime so subfolders stay grouped and the
    <folder>001, <folder>002 … names api_archive assigns keep their order — the
    order the user drag-sorted before archiving."""
    found = []
    for path in directory.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in config.MEDIA_EXTS:
            continue
        rel = path.relative_to(directory)
        # Skip anything under (or named as) a hidden entry, so the marker and
        # lost+found stay invisible however deep the walk goes.
        if any(part in _ARCHIVE_HIDDEN or part.startswith(".") for part in rel.parts):
            continue
        found.append(path)
    return sorted(found, key=lambda p: p.relative_to(directory).as_posix().lower())


@bp.route("/api/archive-browse", methods=["GET"])
@login_required
def api_archive_browse():
    """List one level of the archive: its subfolders and its media files."""
    err = _archive_browse_open()
    if err:
        return err

    directory = _archive_path(request.args.get("path"))
    if directory is None:
        return jsonify({"error": "Invalid path"}), 400
    if not directory.is_dir():
        return jsonify({"error": "No such folder"}), 404

    rel = directory.relative_to(config.ARCHIVE_MOUNT_DIR).as_posix()
    rel = "" if rel == "." else rel

    dirs, files = [], []
    for entry in directory.iterdir():
        if not _archive_visible(entry):
            continue
        child = f"{rel}/{entry.name}" if rel else entry.name
        if entry.is_dir():
            # A folder's count is what's browsable below it, so an empty-looking
            # folder of folders still reads as populated.
            dirs.append({"name": entry.name, "path": child,
                         "count": len(_archive_media(entry))})
        elif entry.suffix.lower() in config.MEDIA_EXTS:
            files.append({
                "name": entry.name,
                "path": child,
                "url": _archive_url(entry),
                "size": entry.stat().st_size,
                "is_video": entry.suffix.lower() in config.VIDEO_EXTS,
            })

    # parent is None at the root (nothing to climb to) and "" one level down.
    parent = None if not rel else (rel.rsplit("/", 1)[0] if "/" in rel else "")

    return jsonify({
        "path": rel,
        "parent": parent,
        "dirs": sorted(dirs, key=lambda d: d["name"].lower()),
        "files": sorted(files, key=lambda f: f["name"].lower()),
    })


@bp.route("/api/archive-browse/media", methods=["GET"])
@login_required
def api_archive_browse_media():
    """Every media URL at or below a folder, for the slideshow.

    A bare array of URL strings, the same shape /api/images returns — which is
    exactly what createSlideshow() consumes."""
    err = _archive_browse_open()
    if err:
        return err

    directory = _archive_path(request.args.get("path"))
    if directory is None:
        return jsonify({"error": "Invalid path"}), 400
    if not directory.is_dir():
        return jsonify({"error": "No such folder"}), 404
    return jsonify([_archive_url(p) for p in _archive_media(directory)])


@bp.route("/api/archive-browse", methods=["DELETE"])
@login_required
def api_archive_browse_delete():
    """Delete one file from the archive. Files only — never a directory."""
    err = _archive_browse_open()
    if err:
        return err

    target = _archive_path(request.args.get("path"))
    if target is None or target == config.ARCHIVE_MOUNT_DIR:
        return jsonify({"error": "Invalid path"}), 400
    if target.is_dir():
        return jsonify({"error": "Refusing to delete a folder"}), 400
    if not target.is_file():
        return jsonify({"error": "No such file"}), 404
    try:
        target.unlink()
    except OSError as exc:
        return jsonify({"error": f"Delete failed: {exc}"}), 500
    return jsonify({"ok": True})


@bp.route("/api/archive-browse/close", methods=["POST"])
@login_required
def api_archive_browse_close():
    """Close the archive now rather than waiting for the lease to lapse. This is
    what makes /fscheck (which needs an unmounted volume) usable again straight
    after browsing."""
    err = _archive_browse_close()
    if err:
        return err
    return jsonify({"ok": True})


@bp.route("/api/archive-browse/status", methods=["GET"])
@login_required
def api_archive_browse_status():
    """Report whether the archive is configured and currently held open for browsing.
    Unlike the other browse endpoints this never mounts anything."""
    return jsonify({
        "configured": bool(config.ARCHIVE_VOLUME),
        "open": archive_browse.is_open(),
        "host_mounted": volumes.host_mount_active(),
    })


@bp.route("/api/archive-metadata/<path:rel>")
@login_required
def api_archive_metadata(rel):
    """The right-click Inspect payload for a file in the archive browser.

    Same shape as /api/image-metadata, but resolved through _archive_path and the
    browse lease rather than IMAGES_DIR. ``seed`` is always None: seed_store is
    keyed on gallery filenames and archiving renames, so an archived file has
    lost its recorded seed (whatever ComfyUI embedded in the file still shows)."""
    err = _archive_browse_open()
    if err:
        return err
    path = _archive_path(rel)
    if path is None or path == config.ARCHIVE_MOUNT_DIR or path.suffix.lower() not in config.MEDIA_EXTS:
        return jsonify({"error": "Invalid path"}), 400
    return gallery.media_metadata_response(path, None)


@bp.route("/archive-file/<path:rel>")
@login_required
def serve_archive_file(rel):
    """Serve one file from the mounted archive.

    Mirrors serve_image/serve_reference, but with a <path:> converter since the
    archive is a tree (staging/<folder>/<file>) rather than a flat directory.
    Renews the lease so a long slideshow doesn't have the volume unmounted under it.

    Note: send_from_directory streams *after* this handler returns and releases
    archive_lock, so an archive op or fsck starting mid-stream can unmount beneath an
    in-flight video. In practice the busy filesystem makes that unmount fail (logged,
    and self-healing on the next op) and the cost is at worst one truncated file —
    cheaper than buffering whole videos in memory or holding the lock for a download."""
    err = _archive_browse_open()
    if err:
        return err
    if _archive_path(rel) is None:
        return jsonify({"error": "Invalid path"}), 400
    response = send_from_directory(str(config.ARCHIVE_MOUNT_DIR), rel)
    response.headers["Cache-Control"] = "no-store"
    return response
