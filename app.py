import base64
import io
import json
import re
import shutil
import subprocess
import threading
import time
import uuid
import zipfile
from datetime import datetime
from functools import wraps
from pathlib import Path

from flask import (
    Flask, Response, jsonify, redirect, render_template,
    request, send_file, send_from_directory, session, url_for,
)
from werkzeug.security import safe_join
from werkzeug.utils import secure_filename

from agent_client import send as agent_send
from catalogue import (
    list_facedetailer_workflows, list_image2image_workflows,
    list_image2video_workflows, list_inpainting_workflows,
    list_removal_workflows, list_text2video_workflows,
    list_upscaler_workflows, list_workflow_names,
    list_workflow_variants,
    load_loras_result, load_server_catalogue, parse_loras_from_prompt, resolve_workflow,
    server_catalogue_with_default, set_server_auto_purge,
)
from ComfyServer import ComfyServer
import server_status
from config import (
    ARCHIVE_AGENT_SOCKET, ARCHIVE_BROWSE_TIMEOUT_SECONDS, ARCHIVE_MARKER,
    ARCHIVE_MOUNT_DIR, ARCHIVE_SIZE, ARCHIVE_VOLUME,
    BATCH_MAX_STEPS, BUILD_VERSION, COMFY_FACEDETAILER_DIR, COMFY_FACEDETAILER_WORKFLOW,
    COMFY_GENERATION_DIR, COMFY_IMAGE2IMAGE_DIR, COMFY_IMAGE2IMAGE_WORKFLOW,
    COMFY_IMAGE2VIDEO_DIR, COMFY_IMAGE2VIDEO_WORKFLOW,
    COMFY_INPAINTING_DIR, COMFY_INPAINTING_WORKFLOW,
    COMFY_REMOVAL_DIR, COMFY_REMOVAL_WORKFLOW,
    COMFY_SERVER, COMFY_SERVER_OS,
    COMFY_TEXT2VIDEO_DIR, COMFY_TEXT2VIDEO_WORKFLOW, COMFY_TRAY_PORT,
    COMFY_UPSCALER_DIR, FACE_MULTI_MAX_FACES, FACE_MULTI_MAX_MARGIN,
    VIDEO_OPTIMIZATIONS, WORKFLOW_KIND_DIRS,
    COMFY_UPSCALER_WORKFLOW, COMFY_WORKFLOW, COMFY_WORKFLOW_DIR,
    FSCK_TIMEOUT, IDLE_TIMEOUT_SECONDS,
    AUDIO_EXTS, IMAGE_EXTS, IMAGES_DIR, MEDIA_EXTS, OUTPUT_FSCHECK_RESULT,
    OUTPUT_MARKER, OUTPUT_PASSWORD, OUTPUT_SIZE, OUTPUT_VOLUME, REFERENCES_DIR,
    REFERENCE_MAX_FILES,
    SECRET_KEY, USERNAME, VIDEO_EXTS,
)
from generation_service import (
    TERMINAL_STATUSES,
    cancel_auto_purge, apply_sequence_replacements, get_last_seed, get_last_sent_workflow, jobs, jobs_lock,
    BATCH_STEP_KINDS,
    rename_and_retarget_session, run_generation, start_background_job,
    start_batch_run_job,
    start_character_sheet_job,
    start_face_detail_multi_job, start_face_detail_super_job, start_generation_job, start_sequence_run_job,
)
from image_store import (
    MAX_MASK_BYTES, output_storage_error,
    register_draw_token, register_mask_token,
    resolve_draw_image, resolve_input_image, resolve_mask, resolve_reference,
    select_images,
)
from persistence import (
    aliases_file, default_macro_file, delete_session, list_sessions,
    load_aliases, load_default_macro, load_macros, load_session, macros_file,
    save_aliases, save_default_macro, save_macros,
    save_session, session_delete_preview, sessions_dir, slugify,
)
import seed_store
import prompt_store
import media_metadata
import character_sheet
import auth_store
import idle_lock
import archive_browse
import profanity
import grok
from auth_store import save_password_hash, verify_password
from crypto_key import derive_passphrase, effective_passphrase as _effective_passphrase
app = Flask(__name__)
app.secret_key = SECRET_KEY

print(f"comfy-chatbot starting — build {BUILD_VERSION}", flush=True)

# Only one archive mount/copy/unmount cycle at a time (gunicorn runs gthread workers).
archive_lock = threading.Lock()
# Serialises the lazy output-volume check+mount so two simultaneous first-logins
# (or a login racing an in-flight mount) don't both drive the agent at once.
output_mount_lock = threading.Lock()

# Bumped whenever every outstanding session must be invalidated at once (currently
# only the idle lockdown). Session cookies are signed with the stable SECRET_KEY and
# carry no expiry, so there is nothing else to revoke them: login stamps the current
# epoch into the session and login_required rejects any session carrying an older
# one. Deliberately in-memory — a restart drops the in-memory password too, which
# login_required already treats as "log in again" whenever a password is set.
_auth_epoch = 0
_auth_epoch_lock = threading.Lock()


def current_auth_epoch():
    with _auth_epoch_lock:
        return _auth_epoch


def bump_auth_epoch():
    """Invalidate every outstanding session cookie."""
    global _auth_epoch
    with _auth_epoch_lock:
        _auth_epoch += 1
        return _auth_epoch


def effective_passphrase():
    """The LUKS passphrase to open a volume, for the current auth state.

    SECRET_KEY until a UI login password is set; the password-derived passphrase
    once one is (see crypto_key). login_required guarantees the in-memory password
    is primed whenever a password is set, so this never raises for a request handler."""
    return _effective_passphrase(
        SECRET_KEY, auth_store.password_is_set(), auth_store.current_password()
    )


def _bootstrap_passphrase(target):
    """The pre-migration passphrase a volume was originally keyed with — used as the
    'old' key the very first time a password is set. The output volume may have a
    distinct OUTPUT_PASSWORD; everything else was keyed on SECRET_KEY."""
    if target == "output":
        return OUTPUT_PASSWORD or SECRET_KEY
    return SECRET_KEY


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------

def login_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("authenticated"):
            return redirect(url_for("login"))
        # Once a UI password is set, the encrypted volumes derive their key from it,
        # and the process only holds that password after a login. A signed session
        # cookie survives a restart (it's signed with the stable SECRET_KEY), so an
        # "authenticated" request can arrive with no in-memory password — the volumes
        # are locked. Force a fresh login so the password is re-primed and the output
        # volume can be unlocked, matching the accepted "no access until login" posture.
        if auth_store.password_is_set() and auth_store.current_password() is None:
            session.pop("authenticated", None)
            return redirect(url_for("login"))
        # An idle lockdown bumps the auth epoch to revoke every outstanding cookie.
        # The check above already covers the password-is-set case, but in bootstrap
        # mode (no UI password yet) nothing else would expire the session. Cookies
        # issued before this feature shipped carry no epoch; default them to 0 (the
        # starting value) so they stay valid until the first lockdown.
        if session.get("auth_epoch", 0) != current_auth_epoch():
            session.pop("authenticated", None)
            return redirect(url_for("login"))
        # Reset the idle clock. Done here rather than in a before_request hook so the
        # unauthenticated Docker healthcheck polling /health can never keep the
        # session alive forever.
        idle_lock.mark_activity()
        return f(*args, **kwargs)
    return decorated


def requires_output_storage(f):
    """Refuse a request that reads or writes persisted state while the encrypted
    output volume isn't mounted here.

    Everything the app persists — macros, aliases, the default macro, saved chats,
    images — lives in IMAGES_DIR, which *is* the output volume's mountpoint. Once a
    UI password is set that volume mounts lazily on a background thread after login
    (see _lazy_output_check_and_mount), so for the first seconds of a session the
    directory is an empty stand-in: a read would truthfully report "no macros" and a
    write would land on the container's writable layer only to vanish under the
    mount. Answering 503 instead lets the client poll /api/storage-status and retry
    once the volume is really there."""
    @wraps(f)
    def decorated(*args, **kwargs):
        err = output_storage_error()
        if err:
            return err
        return f(*args, **kwargs)
    return decorated


@app.route("/api/storage-status")
@login_required
def api_storage_status():
    """Whether the encrypted output volume holding macros/aliases/chats/images is
    mounted and readable. Polled by the UI at page load because the mount happens
    lazily after login, and every persistence endpoint 503s until it lands."""
    return jsonify({
        "encrypted": bool(OUTPUT_VOLUME),
        "ready": output_storage_error() is None,
    })


@app.route("/login", methods=["GET", "POST"])
def login():
    if request.method == "POST":
        password = request.form.get("password")
        if request.form.get("username") == USERNAME and verify_password(password):
            session["authenticated"] = True
            session["auth_epoch"] = current_auth_epoch()
            # Hold the plaintext in memory (never persisted) so the encrypted volumes
            # can be unlocked with the password-derived passphrase, and unlock the
            # output volume now if it was deferred at startup (see _lazy_output_mount).
            auth_store.set_session_password(password)
            # Restart the idle clock (and start the watchdog, which must be created
            # post-fork — gunicorn preloads the app).
            idle_lock.mark_activity()
            _start_lazy_output_mount()
            return redirect(request.args.get("next") or url_for("index"))
        return render_template("login.html", error="Invalid username or password")
    return render_template("login.html")


@app.route("/logout")
def logout():
    """Sign out and lock the appliance — the no-JS/bookmark route to the same thing
    /api/logoff does (the header link and the /logoff command go through the API so
    they can show a refusal in the chat).

    This used to pop the cookie and nothing else, leaving both volumes mounted and the
    password in memory: it looked like it secured the box and didn't. Now a sign-out
    always locks, and when it can't (a job running, or the archive busy) it refuses and
    sends the user back rather than signing them out of a still-open appliance."""
    if not session.get("authenticated"):
        return redirect(url_for("login"))
    if _logoff_refusal() or not _lock_down():
        return redirect(url_for("index"))
    session.pop("authenticated", None)
    app.logger.info("logoff requested — closed the encrypted volumes")
    return redirect(url_for("login"))


def _rekey_and_commit(current, new):
    """Re-key the encrypted volumes to the new password-derived passphrase, then commit
    the new login password. Returns (ok, error, recovery); ``recovery`` is the one-time
    recovery passphrase generated on the first migration, else None.

    Ordering is the safety contract (see the archive-rekeying ADR):

      1. header-backup every existing target volume
      2. add-key old->new on every target (add-key verifies the new key opens)
      3. (first migration only) add-key old->recovery on every target
      4. COMMIT: save_password_hash(new) + set the in-memory password
      5. remove-key old from every target (post-commit cleanup, best-effort)

    The login password (step 4) is persisted only after the new LUKS key is proven to
    open every volume, so "password changed" <=> "the new key unlocks the data" — you
    can never end up with a changed password that doesn't unlock, nor locked out of the
    data. A failure before step 4 commits nothing (the old password still logs in and
    still opens the volumes; a half-added keyslot is a harmless extra a retry reuses).
    A failure during step 5 causes no lockout and no data loss — the new password works
    everywhere; only a stale old keyslot lingers until a later re-key removes it. The
    header backup from step 1 is the rollback for the one irreversible step (luksAddKey
    edits the header)."""
    first_migration = not auth_store.password_is_set()
    new_pp = derive_passphrase(SECRET_KEY, new)
    recovery = auth_store.generate_recovery_passphrase() if first_migration else None

    def old_pp_for(target):
        # On the first migration each volume is still on its original bootstrap key
        # (SECRET_KEY, or OUTPUT_PASSWORD for the output volume). Thereafter every
        # volume is on the passphrase derived from the *current* login password.
        if first_migration:
            return _bootstrap_passphrase(target)
        return derive_passphrase(SECRET_KEY, current)

    # Only volumes whose backing file already exists can be re-keyed. A volume that
    # doesn't exist yet (e.g. the archive volume before the first archive) is created
    # later directly with effective_passphrase(), so it never needs migration.
    #
    # Existence MUST be checked via the agent, not Path(v).exists(): these are host
    # paths mounted by the agent, not into this container, so an in-container stat is
    # always False and would skip every volume (the historic re-key bug). Fail closed
    # — if the agent can't tell us, abort before committing so we never leave an
    # existing volume un-rekeyed and therefore unopenable with the new password.
    configured = [(v, t) for v, t in (
        (ARCHIVE_VOLUME, "archive"), (OUTPUT_VOLUME, "output")) if v]
    try:
        targets = [(v, t) for v, t in configured if _volume_exists(v)]
    except RuntimeError as exc:
        return False, f"could not determine volume state: {exc}", None

    if not targets:
        try:
            save_password_hash(new)
        except OSError as e:
            return False, f"Could not save password: {e}", None
        auth_store.set_session_password(new)
        return True, None, None

    with archive_lock:
        # One physical archive volume; refuse while the host has it mounted (via `m`).
        if _host_mount_active():
            return False, _HOST_MOUNT_BUSY, None

        # Steps 1-3: header-backup, add new key, add recovery key (first migration).
        try:
            for volume, target in targets:
                old_pp = old_pp_for(target)
                hb = _agent_request({"action": "header-backup", "volume": volume})
                if not hb.get("ok"):
                    return False, f"header backup failed for the {target} volume: {hb.get('error')}", None
                ak = _agent_request({"action": "add-key", "volume": volume,
                                     "password": old_pp, "new_password": new_pp})
                if not ak.get("ok"):
                    return False, f"could not add the new key to the {target} volume: {ak.get('error')}", None
                if first_migration:
                    rk = _agent_request({"action": "add-key", "volume": volume,
                                         "password": old_pp, "new_password": recovery})
                    if not rk.get("ok"):
                        return False, f"could not add the recovery key to the {target} volume: {rk.get('error')}", None
        except RuntimeError as exc:
            return False, f"archive agent error during re-key: {exc}", None

        # Step 4: COMMIT — every volume's new key is proven to open (add-key verifies).
        try:
            save_password_hash(new)
        except OSError as e:
            return False, f"Could not save password: {e}", None
        auth_store.set_session_password(new)

        # Step 5: post-commit cleanup — drop the old keyslot everywhere. Best-effort:
        # a failure here is a stale extra keyslot, never a lockout or data loss.
        for volume, target in targets:
            old_pp = old_pp_for(target)
            if old_pp == new_pp:
                continue
            try:
                rr = _agent_request({"action": "remove-key", "volume": volume,
                                     "password": old_pp, "keep_password": new_pp})
                if not rr.get("ok"):
                    app.logger.warning("re-key: could not remove old key from %s volume: %s",
                                       target, rr.get("error"))
            except RuntimeError as exc:
                app.logger.warning("re-key: remove-key error on %s volume: %s", target, exc)

    return True, None, recovery


@app.route("/api/change-password", methods=["POST"])
@login_required
def change_password():
    data = request.get_json(silent=True) or {}
    current = data.get("current") or ""
    new = data.get("new") or ""
    confirm = data.get("confirm") or ""

    if not verify_password(current):
        return jsonify({"ok": False, "error": "Current password is incorrect"}), 401
    if len(new) < 8:
        return jsonify({"ok": False, "error": "New password must be at least 8 characters"}), 400
    if new != confirm:
        return jsonify({"ok": False, "error": "New password and confirmation do not match"}), 400
    if new == current:
        return jsonify({"ok": False, "error": "New password must differ from the current one"}), 400

    # Re-key the encrypted volumes and commit the new password (add new key -> verify ->
    # persist hash -> remove old key). On any pre-commit failure the old password still
    # works, so the user can safely retry.
    ok, err, recovery = _rekey_and_commit(current, new)
    if not ok:
        status = 409 if err == _HOST_MOUNT_BUSY else 500
        return jsonify({"ok": False, "error": err}), status

    # Session stays authenticated; the in-memory password is updated so the volumes
    # stay unlocked. `recovery` (first migration only) is returned once — the UI shows
    # it and it is never stored server-side.
    resp: dict = {"ok": True}
    if recovery:
        resp["recovery"] = recovery
    return jsonify(resp)


# ---------------------------------------------------------------------------
# Main page
# ---------------------------------------------------------------------------

@app.route("/")
@login_required
def index():
    return render_template(
        "index.html",
        default_server=COMFY_SERVER,
        default_server_os=COMFY_SERVER_OS,
        default_workflow=COMFY_WORKFLOW,
        default_face_workflow=COMFY_FACEDETAILER_WORKFLOW,
        default_upscale_workflow=COMFY_UPSCALER_WORKFLOW,
        default_image2image_workflow=COMFY_IMAGE2IMAGE_WORKFLOW,
        default_inpainting_workflow=COMFY_INPAINTING_WORKFLOW,
        default_image2video_workflow=COMFY_IMAGE2VIDEO_WORKFLOW,
        default_text2video_workflow=COMFY_TEXT2VIDEO_WORKFLOW,
        default_removal_workflow=COMFY_REMOVAL_WORKFLOW,
        build_version=BUILD_VERSION,
    )


# ---------------------------------------------------------------------------
# Catalogue endpoints (LoRAs, servers, workflows)
# ---------------------------------------------------------------------------

@app.route("/api/loras")
@login_required
def api_loras():
    return jsonify(load_loras_result())


@app.route("/api/servers")
@login_required
def api_servers():
    return jsonify(server_catalogue_with_default())


@app.route("/api/server-status")
@login_required
def api_server_status():
    """Liveness of every catalogue server, for the /server-status panel.

    Two independent readings per server (see server_status.py): ComfyUI itself,
    which answers whether or not anything manages it, and the ComfyTray REST API
    on the same host at COMFY_TRAY_PORT. A server with no tray reports
    ``tray.reachable: False`` — an unmanaged server is a normal state, and the
    client just withholds its start/stop buttons.

    Nothing here touches IMAGES_DIR, so no @requires_output_storage: the panel is
    meant to work in exactly the situations where things are broken.
    """
    return jsonify({
        "tray_port": COMFY_TRAY_PORT,
        "servers": server_status.probe_all(server_catalogue_with_default()),
    })


@app.route("/api/server-power", methods=["POST"])
@login_required
def api_server_power():
    """Start or stop ComfyUI on a catalogue server via its ComfyTray.

    The requested server must be one the catalogue names. Unlike /api/purge,
    which forwards to whatever address it is given, this route can *spawn a
    process* on the far end, so it will only ever post to a host the appliance
    already knows about.

    The returned status is a hint, not the final state: ComfyTray's start returns
    as soon as the process is spawned, so ``running`` goes true seconds before
    ComfyUI is listening. The client re-polls /api/server-status for the truth.
    """
    data = request.get_json(force=True, silent=True) or {}
    action = (data.get("action") or "").strip().lower()
    if action not in server_status.TRAY_ACTIONS:
        return jsonify({"error": "Action must be 'start' or 'stop'"}), 400

    address = (data.get("server") or "").strip()
    entry = next((e for e in server_catalogue_with_default()
                  if f"{e.get('host')}:{e.get('port')}" == address), None)
    if entry is None:
        return jsonify({"error": f"Unknown server: {address or '(none)'}"}), 404

    try:
        status = server_status.tray_power(entry["host"], action)
    except server_status.TrayError as e:
        return jsonify({"error": str(e)}), 502
    return jsonify({"server": address, "action": action, "tray": status})


@app.route("/api/server-auto-purge", methods=["POST"])
@login_required
def api_server_auto_purge():
    """Switch idle GPU auto-purge on or off for one catalogue server.

    Stored as ``auto_purge`` on the server's servers.json entry (absent = on).
    Like /api/server-power, only a server the catalogue names is accepted.
    Switching it off also cancels a purge already pending for that server.
    """
    data = request.get_json(force=True, silent=True) or {}
    enabled = data.get("enabled")
    if not isinstance(enabled, bool):
        return jsonify({"error": "'enabled' must be true or false"}), 400
    address = (data.get("server") or "").strip()
    try:
        entry = set_server_auto_purge(address, enabled)
    except OSError as e:
        return jsonify({"error": f"Could not save servers.json: {e}"}), 500
    if entry is None:
        return jsonify({"error": f"Unknown server: {address or '(none)'}"}), 404
    if not enabled:
        cancel_auto_purge(address)
    return jsonify({"server": address, "auto_purge": enabled})


@app.route("/api/add-server", methods=["POST"])
@login_required
def api_add_server():
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    host = (data.get("host") or "").strip()
    os_type = (data.get("os") or "").strip().lower()
    try:
        port = int(data.get("port", 0))
        if port < 1 or port > 65535:
            raise ValueError
    except (ValueError, TypeError):
        return jsonify({"error": "Port must be a number between 1 and 65535"}), 400

    if not name:
        return jsonify({"error": "Name is required"}), 400
    if not host:
        return jsonify({"error": "Host is required"}), 400
    if os_type not in ("unix", "windows"):
        return jsonify({"error": "OS must be 'unix' or 'windows'"}), 400

    servers_file = COMFY_WORKFLOW_DIR / "servers.json"
    servers = load_server_catalogue()

    entry = {"name": name, "host": host, "port": port, "os": os_type}
    # Re-adding a server by name keeps its auto-purge choice.
    previous = next((s for s in servers if s.get("name") == name), None)
    if previous is not None and isinstance(previous.get("auto_purge"), bool):
        entry["auto_purge"] = previous["auto_purge"]
    servers = [s for s in servers if s.get("name") != name]
    servers.append(entry)

    try:
        servers_file.write_text(json.dumps({"servers": servers}, indent=2))
    except OSError as e:
        return jsonify({"error": f"Could not save servers.json: {e}"}), 500

    return jsonify(entry)


@app.route("/api/workflows")
@login_required
def api_workflows():
    return jsonify(list_workflow_names(COMFY_GENERATION_DIR))


@app.route("/api/facedetailer-workflows")
@login_required
def api_facedetailer_workflows():
    return jsonify(list_facedetailer_workflows())


@app.route("/api/upscaler-workflows")
@login_required
def api_upscaler_workflows():
    return jsonify(list_upscaler_workflows())


@app.route("/api/image2image-workflows")
@login_required
def api_image2image_workflows():
    return jsonify(list_image2image_workflows())


@app.route("/api/inpainting-workflows")
@login_required
def api_inpainting_workflows():
    return jsonify(list_inpainting_workflows())


@app.route("/api/image2video-workflows")
@login_required
def api_image2video_workflows():
    return jsonify(list_image2video_workflows())


@app.route("/api/text2video-workflows")
@login_required
def api_text2video_workflows():
    return jsonify(list_text2video_workflows())


@app.route("/api/removal-workflows")
@login_required
def api_removal_workflows():
    return jsonify(list_removal_workflows())


@app.route("/api/workflow-variants/<kind>/<path:name>")
@login_required
def api_workflow_variants(kind, name):
    """Alternate models a single workflow offers, for the third level of the picker.

    Fetched lazily when a workflow is clicked rather than folded into the listing
    endpoints, which would mean parsing every template on every picker open. A workflow
    that declares none answers [] and the picker just selects it, exactly as before.
    """
    base_dir = WORKFLOW_KIND_DIRS.get(kind)
    if base_dir is None:
        return jsonify({"error": f"Unknown workflow kind: {kind}"}), 404
    return jsonify({"variants": list_workflow_variants(base_dir, name)})


# ---------------------------------------------------------------------------
# Image upload / token endpoints
# ---------------------------------------------------------------------------

@app.route("/api/upload-mask", methods=["POST"])
@login_required
def api_upload_mask():
    """Accept a base64-encoded PNG mask from the browser and save it to MASKS_DIR.

    Returns a short-lived opaque token the client passes back in the /api/inpaint
    call. The token is bound to the uploading session user and consumed atomically
    on use, so it cannot be replayed or claimed by another session. Masks are stored
    outside IMAGES_DIR so they never appear in review grids or slideshow views.
    """
    data = request.get_json(force=True)
    b64 = (data.get("data") or "").strip()
    if not b64:
        return jsonify({"error": "data is required"}), 400
    if len(b64) > MAX_MASK_BYTES * 4 // 3 + 4:
        return jsonify({"error": "Mask too large (10 MB limit)"}), 413
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return jsonify({"error": "invalid base64"}), 400
    if len(raw) > MAX_MASK_BYTES:
        return jsonify({"error": "Mask too large (10 MB limit)"}), 413
    token = register_mask_token(session.get("user"), raw)
    return jsonify({"token": token})


@app.route("/api/upload-inpaint-image", methods=["POST"])
@login_required
def api_upload_inpaint_image():
    """Accept a base64-encoded PNG (original image + the user's drawn hint) from the browser.

    Returns a short-lived opaque token the client passes back in the /api/inpaint call as
    `draw_token`. Same single-use, session-bound lifecycle as /api/upload-mask. Stored
    outside IMAGES_DIR so the temporary composite never appears in galleries; consumed and
    deleted once the inpaint job uploads it to ComfyUI.
    """
    data = request.get_json(force=True)
    b64 = (data.get("data") or "").strip()
    if not b64:
        return jsonify({"error": "data is required"}), 400
    _MAX_DRAW_BYTES = 50 * 1024 * 1024  # 50 MB decoded — matches /api/save-image
    if len(b64) > _MAX_DRAW_BYTES * 4 // 3 + 4:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return jsonify({"error": "invalid base64"}), 400
    if len(raw) > _MAX_DRAW_BYTES:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413
    token = register_draw_token(session.get("user"), raw)
    return jsonify({"token": token})


@app.route("/api/save-image", methods=["POST"])
@login_required
def api_save_image():
    """Accept a base64-encoded PNG from the browser and save it to IMAGES_DIR.

    Used by the client-side selective-composite flow: after the user paints a mask
    over the face-detail result and the browser composites the two images, the
    resulting PNG is uploaded here so it gets a permanent /images/ URL and appears
    in review/slideshow views like any other generated image.
    """
    data = request.get_json(force=True)
    b64 = (data.get("data") or "").strip()
    if not b64:
        return jsonify({"error": "data is required"}), 400
    _MAX_COMPOSITE_BYTES = 50 * 1024 * 1024  # 50 MB decoded
    if len(b64) > _MAX_COMPOSITE_BYTES * 4 // 3 + 4:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return jsonify({"error": "invalid base64"}), 400
    if len(raw) > _MAX_COMPOSITE_BYTES:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"{timestamp}_composite_{uuid.uuid4().hex[:8]}.png"
    path = IMAGES_DIR / filename
    path.write_bytes(raw)
    return jsonify({"url": f"/images/{filename}"})


@app.route("/api/import-image", methods=["POST"])
@login_required
def api_import_image():
    """Accept an image file dragged into the browser and save it to IMAGES_DIR.

    Lets the user drop an image from outside the app into the current session; it
    gets a permanent /images/ URL and is treated like any other generated image
    (review grids, slideshow, do-over, etc.). The original file extension is
    preserved (restricted to the formats we serve) and the bytes are written
    verbatim — no re-encoding.
    """
    err = output_storage_error()
    if err:
        return err
    if "file" not in request.files:
        return jsonify({"error": "No file provided"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "No file selected"}), 400
    ext = Path(f.filename).suffix.lower()
    if ext not in IMAGE_EXTS:
        return jsonify({"error": f"Unsupported image type '{ext}'"}), 400

    _MAX_IMPORT_BYTES = 50 * 1024 * 1024  # 50 MB
    raw = f.read()
    if not raw:
        return jsonify({"error": "Empty file"}), 400
    if len(raw) > _MAX_IMPORT_BYTES:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"{timestamp}_imported_{uuid.uuid4().hex[:8]}{ext}"
    path = IMAGES_DIR / filename
    try:
        path.write_bytes(raw)
    except OSError as e:
        return jsonify({"error": f"Could not save file: {e}"}), 500
    return jsonify({"url": f"/images/{filename}"})


# Reference assets accepted by kind. Images are imported into the gallery via
# /api/import-image instead (they're reusable gallery media); this endpoint is for
# reference VIDEO and AUDIO, which aren't gallery media and live in REFERENCES_DIR.
_REFERENCE_KIND_EXTS = {
    "image": IMAGE_EXTS,
    "video": VIDEO_EXTS,
    "audio": AUDIO_EXTS,
}


@app.route("/api/upload-reference", methods=["POST"])
@login_required
@requires_output_storage
def api_upload_reference():
    """Store a desktop-dropped reference video/audio clip in REFERENCES_DIR.

    Powers the /references table's video and audio rows (MiniMax H3 R2V). Unlike the
    single-use mask/draw tokens, references are persistent and reusable: the file gets
    a stable /references-file/<name> URL that survives reload and drives many
    generations. Dot-prefixed REFERENCES_DIR keeps these out of galleries.
    """
    if "file" not in request.files:
        return jsonify({"error": "No file provided"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "No file selected"}), 400
    kind = (request.form.get("kind") or "").strip().lower()
    allowed = _REFERENCE_KIND_EXTS.get(kind)
    if allowed is None:
        return jsonify({"error": "kind must be one of image, video, audio"}), 400
    ext = Path(f.filename).suffix.lower()
    if ext not in allowed:
        return jsonify({"error": f"Unsupported {kind} type '{ext}'"}), 400

    _MAX_REFERENCE_BYTES = 100 * 1024 * 1024  # 100 MB (reference clips can be large)
    raw = f.read()
    if not raw:
        return jsonify({"error": "Empty file"}), 400
    if len(raw) > _MAX_REFERENCE_BYTES:
        return jsonify({"error": "Reference too large (100 MB limit)"}), 413

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"{timestamp}_ref_{uuid.uuid4().hex[:8]}{ext}"
    path = REFERENCES_DIR / filename
    try:
        # Created here, not at import: REFERENCES_DIR lives under IMAGES_DIR on the
        # encrypted output volume, which isn't mounted at process start when the mount
        # is deferred (see config._best_effort_mkdir). The import-time mkdir either
        # failed or landed on the pre-mount stand-in dir, and the real volume mounted
        # over it — so without this every reference upload died with ENOENT.
        REFERENCES_DIR.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
    except OSError as e:
        return jsonify({"error": f"Could not save file: {e}"}), 500
    return jsonify({"url": f"/references-file/{filename}"})


@app.route("/references-file/<filename>")
@login_required
@requires_output_storage
def serve_reference(filename):
    """Serve a reference asset from REFERENCES_DIR (see /api/upload-reference)."""
    response = send_from_directory(str(REFERENCES_DIR), filename)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.route("/api/extract-last-frame", methods=["POST"])
@login_required
def api_extract_last_frame():
    """Extract the final frame of a generated video and save it as a PNG.

    Powers the scissors (✂) overlay on video results: it pulls the last frame
    out of the clip with ffmpeg, writes it to IMAGES_DIR with a permanent
    /images/ URL, and the browser drops it at the bottom of the chat like any
    other generated image. This enables last-frame video continuity — the
    extracted frame can be edited, do-over'd, or fed back into image2video to
    continue the sequence while processing the frames in between.
    """
    err = output_storage_error()
    if err:
        return err
    data = request.get_json(force=True)
    url = (data.get("url") or "").strip()
    if not url:
        return jsonify({"error": "url is required"}), 400

    filename = url.rsplit("/", 1)[-1]
    safe = secure_filename(filename)
    if not safe or safe != filename:
        return jsonify({"error": "Invalid filename"}), 400
    src = IMAGES_DIR / safe
    if src.suffix.lower() not in VIDEO_EXTS:
        return jsonify({"error": "Not a video"}), 400
    if not src.is_file():
        return jsonify({"error": "Video not found"}), 404

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    out_name = f"{timestamp}_lastframe_{uuid.uuid4().hex[:8]}.png"
    out_path = IMAGES_DIR / out_name
    # -sseof -1 seeks to ~1s before the end (cheap — ffmpeg only decodes the
    # tail); -update 1 rewrites the single output file for every decoded frame,
    # so the file left behind is the very last frame of the clip.
    cmd = [
        "ffmpeg", "-nostdin", "-y", "-sseof", "-1", "-i", str(src),
        "-update", "1", "-q:v", "2", str(out_path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=60)
    except FileNotFoundError:
        return jsonify({"error": "ffmpeg is not available"}), 500
    except subprocess.TimeoutExpired:
        out_path.unlink(missing_ok=True)
        return jsonify({"error": "Frame extraction timed out"}), 500
    if proc.returncode != 0 or not out_path.is_file():
        out_path.unlink(missing_ok=True)
        detail = proc.stderr.decode("utf-8", "replace").strip()[-300:]
        return jsonify({"error": f"Could not extract frame: {detail}"}), 500
    return jsonify({"url": f"/images/{out_name}"})


def _probe_video_info(path):
    """Return {width, height, has_audio, duration} for a video via ffprobe.

    Any field that cannot be determined is None. Used to normalise clips to a
    common resolution and to drive audio handling (fades + silent fill) before
    concatenation; if ffprobe is missing or fails the caller falls back to
    joining clips as a silent montage.
    """
    info = {"width": None, "height": None, "has_audio": False, "duration": None}
    cmd = [
        "ffprobe", "-v", "error", "-show_streams", "-show_format",
        "-of", "json", str(path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=30)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return info
    if proc.returncode != 0:
        return info
    try:
        data = json.loads(proc.stdout.decode("utf-8", "replace") or "{}")
    except ValueError:
        return info
    for stream in data.get("streams", []):
        codec_type = stream.get("codec_type")
        if codec_type == "video" and info["width"] is None:
            try:
                info["width"] = int(stream["width"])
                info["height"] = int(stream["height"])
            except (KeyError, ValueError, TypeError):
                pass
        elif codec_type == "audio":
            info["has_audio"] = True
    try:
        info["duration"] = float(data.get("format", {}).get("duration"))
    except (TypeError, ValueError):
        pass
    return info


@app.route("/api/composite-videos", methods=["POST"])
@login_required
def api_composite_videos():
    """Concatenate several session videos into one, in the given order.

    Powers /video-splice: the browser sends an ordered list of
    /images/ video URLs; ffmpeg concatenates them (re-encoding to the first
    clip's resolution so clips of differing sizes still join cleanly) and the
    result is written to IMAGES_DIR and dropped at the bottom of the chat.

    Audio is preserved: each clip's audio is faded in at its start and out at
    its end so the joins are gentle, and clips that have no audio are backed
    by matching silence so the streams line up. If no clip carries audio (or
    durations are unknown) the output is a silent montage.
    """
    err = output_storage_error()
    if err:
        return err
    data = request.get_json(force=True)
    urls = data.get("urls") or []
    if not isinstance(urls, list) or len(urls) < 2:
        return jsonify({"error": "Need at least two videos to composite"}), 400

    srcs = []
    for url in urls:
        filename = str(url).rsplit("/", 1)[-1]
        safe = secure_filename(filename)
        if not safe or safe != filename:
            return jsonify({"error": f"Invalid filename: {filename}"}), 400
        src = IMAGES_DIR / safe
        if src.suffix.lower() not in VIDEO_EXTS:
            return jsonify({"error": f"Not a video: {filename}"}), 400
        if not src.is_file():
            return jsonify({"error": f"Video not found: {filename}"}), 404
        srcs.append(src)

    n = len(srcs)
    infos = [_probe_video_info(s) for s in srcs]

    # Normalise every clip to the first video's resolution; the concat filter
    # requires matching dimensions, so clips of differing sizes are scaled.
    first = infos[0]
    scale = (
        f"scale={first['width']}:{first['height']},"
        if first["width"] and first["height"]
        else ""
    )

    # Include audio only when at least one clip carries it and every clip's
    # duration is known — silent fill and fade-out timing both need durations.
    keep_audio = any(i["has_audio"] for i in infos) and all(
        i["duration"] for i in infos
    )

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    out_name = f"{timestamp}_composite_{uuid.uuid4().hex[:8]}.mp4"
    out_path = IMAGES_DIR / out_name

    cmd = ["ffmpeg", "-nostdin", "-y"]
    for src in srcs:
        cmd += ["-i", str(src)]

    parts = [f"[{i}:v]{scale}setsar=1,format=yuv420p[v{i}]" for i in range(n)]

    if keep_audio:
        # Clips without their own audio get a silent track of matching length,
        # added as extra lavfi inputs after the real clips (indices n, n+1, …).
        fade = 0.5
        audio_label = {}
        extra_idx = n
        for i, info in enumerate(infos):
            dur = info["duration"]
            fd = min(fade, dur / 2)
            if info["has_audio"]:
                chain = (
                    f"[{i}:a]aformat=sample_rates=44100:channel_layouts=stereo,"
                    f"afade=t=in:st=0:d={fd:.3f},"
                    f"afade=t=out:st={dur - fd:.3f}:d={fd:.3f}[a{i}]"
                )
                parts.append(chain)
                audio_label[i] = f"[a{i}]"
            else:
                cmd += [
                    "-f", "lavfi", "-t", f"{dur:.3f}",
                    "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
                ]
                parts.append(f"[{extra_idx}:a]aformat=sample_rates=44100:"
                             f"channel_layouts=stereo[a{i}]")
                audio_label[i] = f"[a{i}]"
                extra_idx += 1
        concat_inputs = "".join(f"[v{i}]{audio_label[i]}" for i in range(n))
        parts.append(f"{concat_inputs}concat=n={n}:v=1:a=1[outv][outa]")
        tail = [
            "-map", "[outv]", "-map", "[outa]",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
            str(out_path),
        ]
    else:
        concat_inputs = "".join(f"[v{i}]" for i in range(n))
        parts.append(f"{concat_inputs}concat=n={n}:v=1:a=0[outv]")
        tail = ["-map", "[outv]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                str(out_path)]

    cmd += ["-filter_complex", ";".join(parts)] + tail
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=600)
    except FileNotFoundError:
        return jsonify({"error": "ffmpeg is not available"}), 500
    except subprocess.TimeoutExpired:
        out_path.unlink(missing_ok=True)
        return jsonify({"error": "Compositing timed out"}), 500
    if proc.returncode != 0 or not out_path.is_file():
        out_path.unlink(missing_ok=True)
        detail = proc.stderr.decode("utf-8", "replace").strip()[-300:]
        return jsonify({"error": f"Could not composite videos: {detail}"}), 500
    return jsonify({"url": f"/images/{out_name}"})


# ---------------------------------------------------------------------------
# Generation endpoints
# ---------------------------------------------------------------------------

@app.route("/api/generate", methods=["POST"])
@login_required
def api_generate():
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    if not raw_prompt:
        return jsonify({"error": "prompt is required"}), 400

    prompt, loras = parse_loras_from_prompt(raw_prompt)
    if not prompt:
        return jsonify({"error": "Prompt is empty after removing LoRA tags"}), 400

    server_address = data.get("server") or COMFY_SERVER
    server_os      = data.get("server_os") or COMFY_SERVER_OS
    workflow_name  = data.get("workflow") or COMFY_WORKFLOW

    width  = data.get("width")
    height = data.get("height")
    if width is not None:
        try:
            width = int(width)
        except (ValueError, TypeError):
            return jsonify({"error": "width must be an integer"}), 400
    if height is not None:
        try:
            height = int(height)
        except (ValueError, TypeError):
            return jsonify({"error": "height must be an integer"}), 400

    steps, err = _parse_steps(data)
    if err:
        return err

    seed, err = _parse_seed(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    # A do-over passes the image it replaces so the result can inherit its mtime
    # and keep its place in mtime-ordered reviews/slideshow.
    preserve_mtime_from = (data.get("preserve_mtime_from") or "").strip() or None

    job_id = start_generation_job(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=COMFY_GENERATION_DIR,
        width=width, height=height, steps=steps, preserve_mtime_from=preserve_mtime_from,
        seed=seed, track_seed=True,
    )
    return jsonify({"job_id": job_id})


@app.route("/api/last-seed", methods=["GET"])
@login_required
def api_last_seed():
    """Return the seed of the most recent t2i/i2v/t2v generation (or null).

    Backs the /getseed command: the client reads this, then sends it back as
    ``seed`` on the next generation so the run is reproduced. The seed is sent as
    a *string* because seeds range up to 2**64-1 and a JSON number would lose
    precision in the browser (JS Number is exact only below 2**53), which would
    silently change the seed on the round trip. _parse_seed accepts the string.
    """
    seed = get_last_seed()
    return jsonify({"seed": str(seed) if seed is not None else None})


def _parse_denoise(data):
    """Extract and validate the denoise param from a JSON request dict.

    Returns (denoise_float_or_None, None) on success, or (None, error_response) on failure.
    """
    raw_denoise = data.get("denoise")
    try:
        denoise = float(raw_denoise) if raw_denoise is not None else None
        if denoise is not None and not (0.0 <= denoise <= 1.0):
            return None, (jsonify({"error": "denoise must be between 0.0 and 1.0"}), 400)
    except (TypeError, ValueError):
        return None, (jsonify({"error": "denoise must be a number"}), 400)
    return denoise, None


def _parse_steps(data):
    """Extract and validate an optional sampler-steps override from a request dict.

    Returns (steps_int_or_None, None) on success, or (None, error_response) on
    failure. None means "leave the workflow's own steps untouched".
    """
    steps = data.get("steps")
    if steps is None:
        return None, None
    try:
        steps = int(steps)
        if steps < 1:
            raise ValueError
    except (ValueError, TypeError):
        return None, (jsonify({"error": "steps must be a positive integer"}), 400)
    return steps, None


def _parse_seed(data):
    """Extract and validate an optional reuse-seed from a request dict.

    Returns (seed_int_or_None, None) on success, or (None, error_response) on
    failure. None means "no pinned seed — randomize as usual". Set by the client's
    /getseed command to reproduce the previous generation's seed.
    """
    seed = data.get("seed")
    if seed is None:
        return None, None
    try:
        seed = int(seed)
        if not (0 <= seed < 2**64):
            raise ValueError
    except (ValueError, TypeError):
        return None, (jsonify({"error": "seed must be an integer in [0, 2**64)"}), 400)
    return seed, None


def _parse_video_settings(data):
    """Extract and validate the video settings from a JSON request dict.

    All values are optional; when present they fill the
    <DURATION>/<FRAMES>/<FPS> and <VIDEO_WIDTH>/<VIDEO_HEIGHT> placeholders in
    image2video workflows. The client (/video-settings) keeps duration/frames/fps
    mutually consistent (frames = duration × fps), so this only sanity-checks each
    value individually. Video resolution is kept distinct from the image-resolution
    path (width/height) since video models have very different size constraints.

    Returns (settings_dict, None) on success, or (None, error_response) on failure.
    The dict has keys duration, frames, fps, video_width, video_height.
    """
    def _pos_int(raw, label):
        value = int(raw) if raw is not None else None
        if value is not None and value < 1:
            raise ValueError(f"{label} must be a positive integer")
        return value

    try:
        raw_duration = data.get("duration")
        duration = float(raw_duration) if raw_duration is not None else None
        if duration is not None and duration <= 0:
            return None, (jsonify({"error": "duration must be positive"}), 400)
    except (TypeError, ValueError):
        return None, (jsonify({"error": "duration must be a number"}), 400)
    try:
        frames       = _pos_int(data.get("frames"),       "frames")
        fps          = _pos_int(data.get("fps"),          "fps")
        video_width  = _pos_int(data.get("video_width"),  "video_width")
        video_height = _pos_int(data.get("video_height"), "video_height")
    except (TypeError, ValueError) as e:
        msg = str(e) if str(e).endswith("positive integer") else "frames, fps and video resolution must be integers"
        return None, (jsonify({"error": msg}), 400)
    return {
        "duration": duration, "frames": frames, "fps": fps,
        "video_width": video_width, "video_height": video_height,
    }, None


def _parse_video_opts(data):
    """Extract the per-run optimisation toggles from a JSON request dict.

    The client (/video-settings) sends "video_opts" as {key: bool} over the keys in
    VIDEO_OPTIMIZATIONS. We return the set of keys that are switched OFF, because that
    is what the workflow layer acts on (bypass_optimisation_nodes removes those nodes).

    An absent "video_opts" therefore disables nothing and the template runs exactly as
    authored — which is what an older client, or a non-video job, should get.

    Returns (disabled_set, None) on success, or (None, error_response) on failure.
    """
    raw = data.get("video_opts")
    if raw is None:
        return set(), None
    if not isinstance(raw, dict):
        return None, (jsonify({"error": "video_opts must be an object"}), 400)
    unknown = sorted(set(raw) - set(VIDEO_OPTIMIZATIONS))
    if unknown:
        return None, (jsonify({
            "error": f"unknown video optimisation(s): {', '.join(unknown)}"
        }), 400)
    return {key for key, on in raw.items() if not on}, None


@app.route("/api/face-detail", methods=["POST"])
@login_required
def api_face_detail():
    """Run a face-detailer workflow over a previously generated image.

    The workflow is loaded from the facedetailer/ subdir and supports the usual
    <PROMPT> and <lora:...> tags plus an <INPUT_IMAGE> placeholder, which is
    filled with the uploaded source image.

    An optional ``count`` (2–16) runs the detailer that many times ("super" mode),
    returning all the variations together for a client-side tile picker; absent or
    1 keeps the ordinary single-generation + before/after slider path.
    """
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    if not raw_prompt:
        return jsonify({"error": "prompt is required"}), 400

    prompt, loras = parse_loras_from_prompt(raw_prompt)
    if not prompt:
        return jsonify({"error": "Prompt is empty after removing LoRA tags"}), 400

    # Validated up front so an obviously-bad count fails fast, before any upload.
    count = data.get("count")
    if count is not None:
        try:
            count = int(count)
        except (TypeError, ValueError):
            return jsonify({"error": "count must be an integer"}), 400
        if count < 1 or count > 16:
            return jsonify({"error": "count must be between 1 and 16"}), 400

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    available = list_facedetailer_workflows()
    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_FACEDETAILER_WORKFLOW, available, "face-detailer"
    )
    if err:
        return err

    server_address = data.get("server") or COMFY_SERVER
    server_os      = data.get("server_os") or COMFY_SERVER_OS
    denoise, err = _parse_denoise(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    if count and count > 1:
        job_id = start_face_detail_super_job(
            prompt, loras, server_address, server_os, workflow_name, count,
            workflow_dir=COMFY_FACEDETAILER_DIR, input_image=image_path,
            preserve_mtime_from=safe, denoise=denoise,
        )
        return jsonify({"job_id": job_id})

    job_id = start_generation_job(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=COMFY_FACEDETAILER_DIR, input_image=image_path,
        preserve_mtime_from=safe, denoise=denoise,
    )
    return jsonify({"job_id": job_id})


@app.route("/api/face-detail-multi", methods=["POST"])
@login_required
def api_face_detail_multi():
    """Face-detail up to four user-masked faces, each with its own prompt.

    Body: ``{image, workflow?, denoise?, margin?, faces: [{mask, prompt}],
    server?, server_os?}`` where each ``mask`` is a token from
    /api/upload-mask. The job crops a square around each mask, details it with
    the face-detailer workflow, and composites the results into one image.
    See ADR/multi-face-detail.md.
    """
    data = request.get_json(force=True) or {}
    faces_in = data.get("faces")
    if not isinstance(faces_in, list) or not faces_in:
        return jsonify({"error": "faces is required"}), 400
    if len(faces_in) > FACE_MULTI_MAX_FACES:
        return jsonify({"error": f"At most {FACE_MULTI_MAX_FACES} faces"}), 400

    parsed = []
    for i, face in enumerate(faces_in, 1):
        if not isinstance(face, dict):
            return jsonify({"error": f"Face {i} is malformed"}), 400
        raw_prompt = (face.get("prompt") or "").strip()
        prompt, loras = parse_loras_from_prompt(raw_prompt)
        if not prompt:
            return jsonify({"error": f"Face {i} needs a prompt"}), 400
        token = (face.get("mask") or "").strip()
        if not token:
            return jsonify({"error": f"Face {i} has no mask"}), 400
        parsed.append({"prompt": prompt, "loras": loras, "token": token})

    margin = data.get("margin", 20)
    try:
        margin = int(margin)
    except (TypeError, ValueError):
        return jsonify({"error": "margin must be an integer"}), 400
    if margin < 0 or margin > FACE_MULTI_MAX_MARGIN:
        return jsonify({"error": f"margin must be between 0 and {FACE_MULTI_MAX_MARGIN}"}), 400

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_FACEDETAILER_WORKFLOW,
        list_facedetailer_workflows(), "face-detailer",
    )
    if err:
        return err

    denoise, err = _parse_denoise(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    # Mask tokens are single-use, so they are resolved last: a request rejected
    # above can be fixed and resent with the same tokens.
    resolved = []
    for i, face in enumerate(parsed, 1):
        mask_path, err = resolve_mask(face["token"], session.get("user"))
        if err:
            for done in resolved:
                done["mask"].unlink(missing_ok=True)
            return err
        resolved.append({"prompt": face["prompt"], "loras": face["loras"], "mask": mask_path})

    job_id = start_face_detail_multi_job(
        resolved, image_path, margin,
        data.get("server") or COMFY_SERVER,
        data.get("server_os") or COMFY_SERVER_OS,
        workflow_name,
        workflow_dir=COMFY_FACEDETAILER_DIR, denoise=denoise,
    )
    return jsonify({"job_id": job_id})


@app.route("/api/character-sheet", methods=["POST"])
@login_required
@requires_output_storage
def api_character_sheet():
    """Build a character sheet from one portrait with the image2image workflow.

    Body: ``{image, workflow?, panels: [{key, prompt, cached?}], compose,
    server?, server_os?}``. Each panel key names a slot in
    ``character_sheet.PANELS``; a panel with a ``cached`` gallery URL is reused
    rather than regenerated (a cached file that has since gone is regenerated).
    ``compose`` composites the sheet at the end; the table's per-panel ↺ sends
    one uncached panel with ``compose: false``. See ADR/character-sheet.md.
    """
    data = request.get_json(force=True) or {}
    panels_in = data.get("panels")
    if not isinstance(panels_in, list) or not panels_in:
        return jsonify({"error": "panels is required"}), 400

    parsed, seen = [], set()
    for i, panel in enumerate(panels_in, 1):
        if not isinstance(panel, dict):
            return jsonify({"error": f"Panel {i} is malformed"}), 400
        key = panel.get("key")
        if key not in character_sheet.PANELS:
            return jsonify({"error": f"Unknown panel {key!r}"}), 400
        if key in seen:
            return jsonify({"error": f"Panel {key!r} given twice"}), 400
        seen.add(key)
        cached = None
        cached_url = (panel.get("cached") or "").strip()
        if cached_url:
            _, cached, err = resolve_input_image(cached_url)
            if err:
                if err[1] != 404:
                    return err
                cached = None           # gone since — just regenerate it
        prompt, loras = parse_loras_from_prompt((panel.get("prompt") or "").strip())
        if cached is None and not prompt:
            label = character_sheet.PANELS[key]["label"]
            return jsonify({"error": f"{label} needs a prompt"}), 400
        parsed.append({"key": key, "prompt": prompt, "loras": loras, "cached": cached})

    compose = bool(data.get("compose"))

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    _, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_IMAGE2IMAGE_WORKFLOW,
        list_image2image_workflows(), "image2image",
    )
    if err:
        return err

    job_id = start_character_sheet_job(
        image_path, parsed, compose,
        data.get("server") or COMFY_SERVER,
        data.get("server_os") or COMFY_SERVER_OS,
        workflow_name,
        workflow_dir=COMFY_IMAGE2IMAGE_DIR, denoise=1.0,
    )
    return jsonify({"job_id": job_id})


@app.route("/api/upscale", methods=["POST"])
@login_required
def api_upscale():
    """Run an upscaler workflow over a previously generated image.

    Like /api/face-detail this loads a workflow from the upscaler/ subdir and
    fills its <INPUT_IMAGE> placeholder with the uploaded source image — but it
    takes no prompt and no LoRA tags.
    """
    data = request.get_json(force=True)

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    available = list_upscaler_workflows()
    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_UPSCALER_WORKFLOW, available, "upscaler"
    )
    if err:
        return err

    server_address = data.get("server") or COMFY_SERVER
    server_os      = data.get("server_os") or COMFY_SERVER_OS
    denoise, err = _parse_denoise(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    job_id = start_generation_job(
        "", [], server_address, server_os, workflow_name,
        workflow_dir=COMFY_UPSCALER_DIR, input_image=image_path,
        preserve_mtime_from=safe, denoise=denoise,
    )
    return jsonify({"job_id": job_id})


@app.route("/api/image2image", methods=["POST"])
@login_required
def api_image2image():
    """Run an image2image workflow over a previously generated image.

    Like /api/face-detail this loads a workflow from the image2image/ subdir and
    fills its <INPUT_IMAGE> placeholder with the uploaded source image, plus the
    usual <PROMPT> and <lora:...> tags. Unlike face-detail the prompt is
    optional — the caller may re-run the workflow over the image with an empty
    prompt (e.g. when the original generation prompt isn't available).
    """
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    prompt, loras = parse_loras_from_prompt(raw_prompt)

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    available = list_image2image_workflows()
    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_IMAGE2IMAGE_WORKFLOW, available, "image2image"
    )
    if err:
        return err

    server_address = data.get("server") or COMFY_SERVER
    server_os      = data.get("server_os") or COMFY_SERVER_OS
    denoise, err = _parse_denoise(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    job_id = start_generation_job(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=COMFY_IMAGE2IMAGE_DIR, input_image=image_path,
        preserve_mtime_from=safe, denoise=denoise,
    )
    return jsonify({"job_id": job_id})


def _resolve_references(data):
    """Resolve the /references table payload into start_generation_job kwargs.

    The client sends a ``references`` object (MiniMax H3 R2V): ``images`` (up to 9
    gallery image URLs), ``videos`` (up to 3 gallery or uploaded /references-file video
    URLs), ``videoTracks`` (a {video, audio} flag pair per video slot) and ``audios``
    (up to 3 uploaded /references-file audio URLs). Each URL is resolved to a local Path
    with the extension class appropriate to its slot; missing/empty slots stay None and
    _run_generation_core fills or strips per the workflow's placeholders.

    A reference video is ONE file with two tracks, not two files: its URL is resolved
    once, as a video, and the same Path is written into ``input_reference_videos`` and
    ``input_reference_video_audios`` according to that slot's flags. Downstream, "the
    same Path in both" means the clip uploads to ComfyUI once and both tracks are used;
    one side None means only that track is wanted. A slot with both flags off is
    inactive and never resolved at all. An absent ``videoTracks`` key (a stale browser
    tab across a deploy) is read as video-track-only.

    A hard cap of REFERENCE_MAX_FILES files in total is enforced — the MiniMax H3 limit
    — returning a 400 rather than submitting an over-budget job. A video charges once
    per track it feeds, so a both-tracks clip costs 2.

    Returns (kwargs_dict, None) on success or ({}, error_response) on failure.
    """
    refs = data.get("references") or {}
    slot_specs = [
        ("images", "input_reference_images", IMAGE_EXTS, 9),
        ("audios", "input_reference_audios", AUDIO_EXTS, 3),
    ]
    videos_in = list((refs.get("videos") or [])[:3])
    tracks_in = refs.get("videoTracks")

    def _tracks(i, url):
        """(use_video, use_audio) for video slot i."""
        if not url:
            return False, False
        if not isinstance(tracks_in, list):
            return True, False                      # pre-checkbox client
        t = tracks_in[i] if i < len(tracks_in) and isinstance(tracks_in[i], dict) else {}
        return bool(t.get("video")), bool(t.get("audio"))

    total = sum(
        sum(1 for url in (refs.get(key) or [])[:cap] if url)
        for key, _, _, cap in slot_specs
    )
    total += sum(sum(_tracks(i, url)) for i, url in enumerate(videos_in))
    if total > REFERENCE_MAX_FILES:
        return {}, (jsonify({
            "error": f"Too many reference files ({total}); "
                     f"the limit is {REFERENCE_MAX_FILES} in total."
        }), 400)

    kwargs: dict[str, list] = {kw: [None] * cap for _, kw, _, cap in slot_specs}
    kwargs["input_reference_videos"] = [None] * 3
    kwargs["input_reference_video_audios"] = [None] * 3

    for key, kw, exts, cap in slot_specs:
        for i, url in enumerate((refs.get(key) or [])[:cap]):
            if not url:
                continue
            path, err = resolve_reference(url, exts)
            if err:
                return {}, err
            kwargs[kw][i] = path

    for i, url in enumerate(videos_in):
        use_video, use_audio = _tracks(i, url)
        if not (use_video or use_audio):
            continue
        path, err = resolve_reference(url, VIDEO_EXTS)
        if err:
            return {}, err
        if use_video:
            kwargs["input_reference_videos"][i] = path
        if use_audio:
            kwargs["input_reference_video_audios"][i] = path

    return kwargs, None


@app.route("/api/image2video", methods=["POST"])
@login_required
def api_image2video():
    """Run an image2video workflow over a previously generated image.

    Like /api/image2image this loads a workflow from the image2video/ subdir and
    fills its <INPUT_IMAGE> placeholder with the source image, plus an optional
    <PROMPT>. No LoRA or denoise support in this initial implementation.
    """
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    prompt, _ = parse_loras_from_prompt(raw_prompt)

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    _, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    # Optional end frame for first-frame/last-frame interpolation. When present the
    # i2v template's <INPUT_LAST_FRAME> guide is enabled; when absent the run is a
    # plain single-image image2video (see run_generation).
    last_frame_url = (data.get("last_frame") or "").strip()
    last_frame_path = None
    if last_frame_url:
        _, last_frame_path, err = resolve_input_image(last_frame_url)
        if err:
            return err

    # Reference assets from the /references table (image slots for the LTX face-ID
    # <REFERENCE_IMAGE_1>, plus the MiniMax H3 R2V video/audio slots). See run_generation
    # for how each is filled or stripped per the workflow's placeholders.
    ref_kwargs, err = _resolve_references(data)
    if err:
        return err

    available = list_image2video_workflows()
    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_IMAGE2VIDEO_WORKFLOW, available, "image2video"
    )
    if err:
        return err

    server_address = data.get("server") or COMFY_SERVER
    server_os      = data.get("server_os") or COMFY_SERVER_OS

    vs, err = _parse_video_settings(data)
    if err:
        return err
    assert vs is not None  # err is None here, so vs is populated

    # Optional steps override (from /video-settings). None = leave the workflow's
    # own sampler steps untouched; applied via apply_steps to every sampler node.
    steps, err = _parse_steps(data)
    if err:
        return err

    # Per-run optimisation bypasses (also from /video-settings). Empty = run the
    # template's model chain as authored; see workflow.bypass_optimisation_nodes.
    disabled_opts, err = _parse_video_opts(data)
    if err:
        return err

    seed, err = _parse_seed(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    # Unlike image2image/upscale/face-detail, image2video does not replace its
    # source — the original image is kept alongside the new video — so the video
    # gets its own (newest) mtime rather than inheriting the source's position.
    job_id = start_generation_job(
        prompt, [], server_address, server_os, workflow_name,
        workflow_dir=COMFY_IMAGE2VIDEO_DIR, input_image=image_path,
        input_last_frame=last_frame_path,
        steps=steps, seed=seed, track_seed=True,
        duration=vs["duration"], frames=vs["frames"], fps=vs["fps"],
        video_width=vs["video_width"], video_height=vs["video_height"],
        disabled_optimizations=disabled_opts,
        **ref_kwargs,
    )
    return jsonify({"job_id": job_id})


@app.route("/api/text2video", methods=["POST"])
@login_required
def api_text2video():
    """Run a text2video workflow from a prompt alone — no source image.

    This is /api/image2video minus the image plumbing. Templates live in the
    text2video/ subdir and carry no <INPUT_IMAGE>, so nothing needs uploading or
    stripping — the video comes from <PROMPT> plus the /video-settings slots.
    An optional <REFERENCE_IMAGE_1> is still supported (set via /references) for
    identity-preserving models; there's no first-frame to fall back on here, so a
    template using it needs a reference image supplied.
    """
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    if not raw_prompt:
        return jsonify({"error": "Prompt is required"}), 400
    prompt, _ = parse_loras_from_prompt(raw_prompt)

    # Reference assets (see api_image2video). A text2video template using
    # <REFERENCE_IMAGE_1> has no source image to fall back on, so it needs one supplied.
    ref_kwargs, err = _resolve_references(data)
    if err:
        return err

    available = list_text2video_workflows()
    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_TEXT2VIDEO_WORKFLOW, available, "text2video"
    )
    if err:
        return err

    server_address = data.get("server") or COMFY_SERVER
    server_os      = data.get("server_os") or COMFY_SERVER_OS

    vs, err = _parse_video_settings(data)
    if err:
        return err
    assert vs is not None  # err is None here, so vs is populated

    # Optional steps override (from /video-settings); see api_image2video.
    steps, err = _parse_steps(data)
    if err:
        return err

    disabled_opts, err = _parse_video_opts(data)
    if err:
        return err

    seed, err = _parse_seed(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    job_id = start_generation_job(
        prompt, [], server_address, server_os, workflow_name,
        workflow_dir=COMFY_TEXT2VIDEO_DIR,
        steps=steps, seed=seed, track_seed=True,
        duration=vs["duration"], frames=vs["frames"], fps=vs["fps"],
        video_width=vs["video_width"], video_height=vs["video_height"],
        disabled_optimizations=disabled_opts,
        **ref_kwargs,
    )
    return jsonify({"job_id": job_id})


@app.route("/api/inpaint", methods=["POST"])
@login_required
def api_inpaint():
    """Run an inpainting workflow over a previously generated image using a painted mask.

    Requires both an <INPUT_IMAGE> (the source image) and an <INPUT_MASK> (a B&W PNG
    where white = inpaint area) placeholder in the workflow template, plus the usual
    <PROMPT> / <lora:...> tags. The mask should be uploaded first via /api/upload-mask.
    """
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    if not raw_prompt:
        return jsonify({"error": "inpainting prompt is required"}), 400
    prompt, loras = parse_loras_from_prompt(raw_prompt)
    if not prompt:
        return jsonify({"error": "Prompt is empty after removing LoRA tags"}), 400

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    mask_token = (data.get("mask") or "").strip()
    if not mask_token:
        return jsonify({"error": "mask is required"}), 400
    mask_path, err = resolve_mask(mask_token, session.get("user"))
    if err:
        return err

    # Optional drawn-hint composite (original image + the user's pen strokes). When
    # present it becomes the ComfyUI INPUT_IMAGE in place of the original, while the
    # original `safe` filename is still used for preserve_mtime_from so the result
    # sorts/replaces correctly in the gallery. The temp file is consumed once.
    draw_token = (data.get("draw_token") or "").strip()
    draw_path = None
    if draw_token:
        draw_path, err = resolve_draw_image(draw_token, session.get("user"))
        if err:
            return err

    available = list_inpainting_workflows()
    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_INPAINTING_WORKFLOW, available, "inpainting"
    )
    if err:
        return err

    server_address = data.get("server") or COMFY_SERVER
    server_os      = data.get("server_os") or COMFY_SERVER_OS
    denoise, err = _parse_denoise(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    job_id = start_generation_job(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=COMFY_INPAINTING_DIR,
        input_image=draw_path or image_path, input_mask=mask_path,
        preserve_mtime_from=safe,
        denoise=denoise,
        cleanup_input_image=draw_path is not None,
    )
    return jsonify({"job_id": job_id})


@app.route("/api/remove", methods=["POST"])
@login_required
def api_remove():
    """Run an object-removal workflow (e.g. LaMa) over a previously generated image.

    Like /api/inpaint but without a required prompt — removal models fill in the
    background from context alone, so <PROMPT> is absent from the workflow template.
    """
    data = request.get_json(force=True)

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    mask_token = (data.get("mask") or "").strip()
    if not mask_token:
        return jsonify({"error": "mask is required"}), 400
    mask_path, err = resolve_mask(mask_token, session.get("user"))
    if err:
        return err

    available = list_removal_workflows()
    workflow_name, err = resolve_workflow(
        data.get("workflow") or COMFY_REMOVAL_WORKFLOW, available, "removal"
    )
    if err:
        return err

    server_address = data.get("server") or COMFY_SERVER
    server_os      = data.get("server_os") or COMFY_SERVER_OS

    err = output_storage_error()
    if err:
        return err

    job_id = start_generation_job(
        "", [], server_address, server_os, workflow_name,
        workflow_dir=COMFY_REMOVAL_DIR,
        input_image=image_path, input_mask=mask_path,
        preserve_mtime_from=safe,
    )
    return jsonify({"job_id": job_id})


def _parse_sequence_request(data):
    """Validate a /sequence-style request, returning (master, count, replacements).

    Raises ValueError with a user-facing message if the master prompt is missing.
    """
    master = (data.get("prompt") or "").strip()
    if not master:
        raise ValueError("A master prompt is required")

    # The master prompt is the one thing here that leaves the box — it's posted
    # verbatim to Grok — so it's what the optional profanity filter guards.
    blocked = profanity.check(master)
    if blocked:
        raise ValueError(blocked)

    try:
        count = int(data.get("count", 15))
    except (ValueError, TypeError):
        count = 15
    count = max(1, min(count, 64))

    # Replacements arrive as a list of [from, to] pairs applied to each prompt
    # after it comes back from Grok.
    replacements = _parse_replacement_pairs(data.get("replacements"))

    return master, count, replacements


def _parse_gen_settings(data):
    """Extract per-image generation settings for a sequence run from the request.

    Every prompt in the run is generated with these shared settings. Falls back to
    the server-configured defaults, mirroring api_generate. Returns
    (settings_dict, None) or (None, error_response).
    """
    settings = data.get("settings") or {}
    image, err = _parse_image_settings(settings)
    if err:
        return None, err
    return {
        "server": settings.get("server") or COMFY_SERVER,
        "server_os": settings.get("server_os") or COMFY_SERVER_OS,
        "workflow": settings.get("workflow") or COMFY_WORKFLOW,
        **image,
    }, None


def _parse_image_settings(block):
    """The still-image (t2i) settings shared by sequence and batch runs.

    Returns ({width, height, steps, extraPrompt}, None) or (None, error_response).
    """
    def _opt_int(raw, label, minimum=None):
        if raw is None:
            return None, None
        try:
            value = int(raw)
        except (ValueError, TypeError):
            return None, (jsonify({"error": f"{label} must be an integer"}), 400)
        if minimum is not None and value < minimum:
            return None, (jsonify({"error": f"{label} must be >= {minimum}"}), 400)
        return value, None

    width,  err = _opt_int(block.get("width"),  "width")
    if err:
        return None, err
    height, err = _opt_int(block.get("height"), "height")
    if err:
        return None, err
    steps,  err = _opt_int(block.get("steps"),  "steps", minimum=1)
    if err:
        return None, err

    return {
        "width": width,
        "height": height,
        "steps": steps,
        # Appended to every generated prompt server-side, matching the client's
        # runGeneration behaviour for a single prompt.
        "extraPrompt": (block.get("extraPrompt") or "").strip() or None,
    }, None


def _parse_replacement_pairs(raw):
    """[from, to] pairs from a request, dropping malformed ones and empty froms."""
    return [
        (str(pair[0]), str(pair[1]))
        for pair in raw or []
        if isinstance(pair, (list, tuple)) and len(pair) == 2 and pair[0]
    ]


def _parse_auto_face(data):
    """Validate an optional ``autoFaceDetail`` block (sent while /face-detail-auto is on).

    Shared by sequence and batch runs. Returns ({"face": {...}} or {}, None) or
    (None, error_response).
    """
    face = data.get("autoFaceDetail")
    if not isinstance(face, dict):
        return {}, None
    workflow_name, err = resolve_workflow(
        face.get("workflow") or COMFY_FACEDETAILER_WORKFLOW,
        list_facedetailer_workflows(), "face-detailer",
    )
    if err:
        return None, err
    denoise, err = _parse_denoise(face)
    if err:
        return None, err
    return {"face": {
        "workflow": workflow_name,
        "workflow_dir": COMFY_FACEDETAILER_DIR,
        "denoise": denoise,
        "prompt": (face.get("prompt") or "").strip() or None,
        "replacements": _parse_replacement_pairs(face.get("replacements")),
    }}, None


def _parse_sequence_auto(data, video):
    """Validate a sequence run's optional per-shot follow-up passes.

    ``autoFaceDetail`` (sent while /face-detail-auto is on) face-details each still in
    place; ``autoVideo`` (sent while /video-sequence-auto is on) then image2videos it, and
    is ignored unless this is a /video-sequence run. The prompts themselves are built
    per shot on the job thread (prompt_builders), since Grok hasn't written them yet —
    everything else is validated here, so a bad setting is a 400 before Grok is called.

    Returns ({"face": {...}?, "video": {...}?}, None) or (None, error_response).
    """
    auto, err = _parse_auto_face(data)
    if err:
        return None, err

    vid = data.get("autoVideo")
    if video and isinstance(vid, dict):
        workflow_name, err = resolve_workflow(
            vid.get("workflow") or COMFY_IMAGE2VIDEO_WORKFLOW,
            list_image2video_workflows(), "image2video",
        )
        if err:
            return None, err
        vs, err = _parse_video_settings(vid)
        if err:
            return None, err
        assert vs is not None  # err is None here, so vs is populated
        steps, err = _parse_steps(vid)
        if err:
            return None, err
        disabled_opts, err = _parse_video_opts(vid)
        if err:
            return None, err
        ref_kwargs, err = _resolve_references(vid)
        if err:
            return None, err
        auto["video"] = {
            "workflow": workflow_name,
            "workflow_dir": COMFY_IMAGE2VIDEO_DIR,
            **vs,
            "steps": steps,
            "disabled_optimizations": disabled_opts,
            "references": ref_kwargs,
            "audio": vid.get("audio") is not False,
            "override_prompt": (vid.get("overridePrompt") or "").strip() or None,
            "replacements": _parse_replacement_pairs(vid.get("replacements")),
        }

    return auto, None


VIDEO_STORY_MIN_SECONDS = 0.5
VIDEO_STORY_MAX_SECONDS = 60.0


@app.route("/api/video-story", methods=["POST"])
@login_required
def api_video_story():
    """Ask Grok for a /video-story: `count` consecutive clip prompts, each picking up
    where the previous clip's last frame leaves off, sized to `clip_seconds`.

    Grok only — nothing is generated. Runs as a background job (two Grok attempts can
    outlast the gunicorn worker timeout); the terminal "done" event carries `items`.
    """
    data = request.get_json(force=True) or {}
    try:
        master, count, replacements = _parse_sequence_request(data)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    raw = data.get("clip_seconds", 5)
    try:
        clip_seconds = float(raw)
    except (ValueError, TypeError):
        return jsonify({"error": "clip_seconds must be a number"}), 400
    if not (VIDEO_STORY_MIN_SECONDS <= clip_seconds <= VIDEO_STORY_MAX_SECONDS):
        return jsonify({"error": f"clip_seconds must be between {VIDEO_STORY_MIN_SECONDS:g} "
                                 f"and {VIDEO_STORY_MAX_SECONDS:g}"}), 400

    def job(emit):
        emit(f"Asking Grok for a {count}-clip story…")
        items = grok.generate_video_story(master, count, clip_seconds)
        # /sequence-replacement applies here exactly as it does to /video-sequence
        # shots (run_sequence_run). Music is always N/A, so only these two fields.
        for item in items:
            for key in ("description", "soundscape"):
                item[key] = apply_sequence_replacements(item.get(key, ""), replacements)
        return {"items": items, "master": master, "clip_seconds": clip_seconds}

    summary = "Video story: " + (master[:60] + ("…" if len(master) > 60 else ""))
    job_id = start_background_job(job, kind="task", summary=summary)
    return jsonify({"job_id": job_id})


@app.route("/api/sequence-run", methods=["POST"])
@login_required
def api_sequence_run():
    """Drive a whole /sequence (or /video-sequence) run server-side.

    Expands the master prompt AND generates every image on the server, appending
    each finished image to the <recordingName> chat file as it lands. The run
    therefore survives the browser closing and is recoverable via the sidebar.
    Returns a job_id the client watches over /api/progress/<job_id>; each image
    arrives as an SSE "image" event.
    """
    data = request.get_json(force=True)
    try:
        master, count, replacements = _parse_sequence_request(data)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    recording_name = slugify(data.get("recordingName") or "")
    if not recording_name:
        return jsonify({"error": "A recording session name is required"}), 400

    video = bool(data.get("video"))

    gen_settings, err = _parse_gen_settings(data)
    if err:
        return err

    err = output_storage_error()
    if err:
        return err

    # After the storage check: the auto-video references resolve to files under it.
    auto, err = _parse_sequence_auto(data, video)
    if err:
        return err

    job_id = start_sequence_run_job(
        master, count, replacements, video, recording_name, gen_settings, auto=auto
    )
    return jsonify({"job_id": job_id})


def _batch_error(i, message):
    return jsonify({"error": f"Step {i}: {message}"}), 400


def _parse_batch_video_meta(raw):
    """A step's source videoMeta, passed through for recording. The client sends
    state.imageVideoMeta as-is, which may still be the legacy {action, audio} shape —
    normalizeVideoMeta reads either on the way back — so only the type is enforced."""
    if not isinstance(raw, dict):
        return None
    return {str(k): str(v) if v is not None else "" for k, v in raw.items()}


def _parse_batch_run(data):
    """Validate a /api/batch-run request into (steps, settings, auto, seed).

    Every step is resolved here — workflow against its kind's allowlist, input images
    to Paths, prompts checked non-empty — and each settings block is validated only if
    a step needs it, so a bad request is a 400 before any job starts. See
    generation_service.run_batch_run for how the resolved shapes are consumed.

    Returns ((steps, settings, auto, seed), None) or (None, error_response).
    """
    raw_steps = data.get("steps")
    if not isinstance(raw_steps, list) or not raw_steps:
        return None, (jsonify({"error": "steps must be a non-empty list"}), 400)
    if len(raw_steps) > BATCH_MAX_STEPS:
        return None, (jsonify({
            "error": f"Too many steps ({len(raw_steps)}); the limit is {BATCH_MAX_STEPS}."
        }), 400)

    settings_in = data.get("settings") or {}
    if not isinstance(settings_in, dict):
        return None, (jsonify({"error": "settings must be an object"}), 400)
    kinds = set()
    for i, step in enumerate(raw_steps, start=1):
        if not isinstance(step, dict) or step.get("kind") not in BATCH_STEP_KINDS:
            kind = step.get("kind") if isinstance(step, dict) else None
            return None, _batch_error(i, f"unknown step kind: {kind}")
        kinds.add(step["kind"])

    t2i_in = settings_in.get("t2i") or {}
    video_in = settings_in.get("video") or {}
    face_in = settings_in.get("face") or {}
    settings = {
        "server": settings_in.get("server") or COMFY_SERVER,
        "server_os": settings_in.get("server_os") or COMFY_SERVER_OS,
    }

    if "t2i" in kinds:
        image, err = _parse_image_settings(t2i_in)
        if err:
            return None, err
        settings["t2i"] = image

    if kinds & {"t2v", "i2v"}:
        vs, err = _parse_video_settings(video_in)
        if err:
            return None, err
        assert vs is not None  # err is None here, so vs is populated
        video_steps, err = _parse_steps(video_in)
        if err:
            return None, err
        disabled_opts, err = _parse_video_opts(video_in)
        if err:
            return None, err
        ref_kwargs, err = _resolve_references(video_in)
        if err:
            return None, err
        settings["video"] = {**vs, "steps": video_steps,
                             "disabled_optimizations": disabled_opts,
                             "references": ref_kwargs}

    if "face-detail" in kinds:
        denoise, err = _parse_denoise(face_in)
        if err:
            return None, err
        settings["face"] = {"denoise": denoise}

    # Each kind's allowlist and default, listed once per request rather than per step.
    workflow_kinds = {
        # t2i isn't allowlisted, matching /api/generate and /api/sequence-run.
        "t2i": (None, t2i_in.get("workflow") or COMFY_WORKFLOW, COMFY_GENERATION_DIR, "t2i"),
        "t2v": (list_text2video_workflows, video_in.get("t2vWorkflow") or COMFY_TEXT2VIDEO_WORKFLOW,
                COMFY_TEXT2VIDEO_DIR, "text2video"),
        "i2v": (list_image2video_workflows, video_in.get("i2vWorkflow") or COMFY_IMAGE2VIDEO_WORKFLOW,
                COMFY_IMAGE2VIDEO_DIR, "image2video"),
        "face-detail": (list_facedetailer_workflows, face_in.get("workflow") or COMFY_FACEDETAILER_WORKFLOW,
                        COMFY_FACEDETAILER_DIR, "face-detailer"),
    }
    available = {kind: lister() for kind, (lister, *_rest) in workflow_kinds.items()
                 if kind in kinds and lister is not None}

    steps = []
    for i, raw in enumerate(raw_steps, start=1):
        kind = raw["kind"]
        prompt = str(raw.get("prompt") or "").strip()
        lister, default_wf, workflow_dir, label = workflow_kinds[kind]
        wanted = str(raw.get("workflow") or "").strip() or default_wf
        if lister is None:
            workflow_name = wanted
        else:
            workflow_name, err = resolve_workflow(wanted, available[kind], label)
            if err:
                return None, err

        clean, _ = parse_loras_from_prompt(prompt)
        if kind in ("t2i", "face-detail", "t2v") and not prompt:
            return None, _batch_error(i, "prompt is required")
        if kind in ("t2i", "face-detail") and not clean:
            return None, _batch_error(i, "prompt is empty after removing LoRA tags")

        step = {"kind": kind, "prompt": prompt, "workflow": workflow_name,
                "workflow_dir": workflow_dir,
                "label": str(raw.get("label") or "")[:200]}

        if kind in ("i2v", "face-detail"):
            image_url = str(raw.get("image") or "").strip()
            if not image_url:
                return None, _batch_error(i, "image is required")
            safe, image_path, err = resolve_input_image(image_url)
            if err:
                return None, err
            step["input_image"] = image_path
            # The URLs, not just the Paths, so a video's ↺ can re-run it (videoSources).
            step["image_url"] = image_url
            step["source_prompt"] = str(raw.get("sourcePrompt") or "")
            step["video_meta"] = _parse_batch_video_meta(raw.get("videoMeta"))
            if kind == "face-detail":
                step["preserve_mtime_from"] = safe
            else:
                step["input_last_frame"] = None
                last_frame_url = str(raw.get("last_frame") or "").strip()
                if last_frame_url:
                    _, last_frame_path, err = resolve_input_image(last_frame_url)
                    if err:
                        return None, err
                    step["input_last_frame"] = last_frame_path
                    step["last_frame_url"] = last_frame_url
        steps.append(step)

    auto, err = _parse_auto_face(data) if "t2i" in kinds else ({}, None)
    if err:
        return None, err

    seed, err = _parse_seed(data)
    if err:
        return None, err

    # What the session file stores as its settings on first write — JSON-safe, and the
    # same shape a sequence run stores.
    settings["record"] = {
        "server": settings["server"], "server_os": settings["server_os"],
        "workflow": workflow_kinds["t2i"][1],
        **(settings.get("t2i") or {}),
    }
    return (steps, settings, auto, seed), None


@app.route("/api/batch-run", methods=["POST"])
@login_required
def api_batch_run():
    """Run a list of generation steps server-side, one after another.

    Backs the commands that used to loop in the browser (/iterations, /multi-prompt,
    /t2i-workflow-iterate, /i2v <N>, /face-detail <N>, /face-detail-session, and a plain
    prompt under /face-detail-auto). Like /api/sequence-run the run survives the browser
    closing and appends every result to <recordingName>; the client watches
    /api/progress/<job_id>.
    """
    data = request.get_json(force=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Expected a JSON object"}), 400

    recording_name = slugify(data.get("recordingName") or "")
    if not recording_name:
        return jsonify({"error": "A recording session name is required"}), 400

    # Before parsing: the steps' images and references resolve to files under it.
    err = output_storage_error()
    if err:
        return err

    parsed, err = _parse_batch_run(data)
    if err:
        return err
    steps, settings, auto, seed = parsed

    job_id = start_batch_run_job(steps, settings, recording_name, auto=auto, seed=seed)
    return jsonify({"job_id": job_id})


# ---------------------------------------------------------------------------
# Job management
# ---------------------------------------------------------------------------

@app.route("/api/cancel/<job_id>", methods=["POST"])
@login_required
def api_cancel(job_id):
    with jobs_lock:
        job = jobs.get(job_id)
    if not job:
        return jsonify({"error": "Job not found"}), 404

    job["cancel"].set()

    # ComfyUI job: tell the server to interrupt the running prompt.
    prompt_id = job.get("prompt_id")
    if prompt_id:
        try:
            ComfyServer(job["server"]).interrupt(prompt_id)
        except Exception as e:
            # Best-effort: the poll loop still aborts via the cancel event.
            print(f"Interrupt failed for {job['server']}/{prompt_id}: {e}", flush=True)

    # Grok sequence job: close the HTTP session to abort the in-flight request.
    session = job.get("session")
    if session is not None:
        try:
            session.close()
        except Exception as e:
            # Best-effort: the worker still aborts via the cancel event.
            print(f"Closing Grok session failed for {job_id}: {e}", flush=True)

    return jsonify({"ok": True})


@app.route("/api/retry-shot/<job_id>", methods=["POST"])
@login_required
def api_retry_shot(job_id):
    """Retry the current shot of a sequence run without cancelling the run.

    Trips the job's retry event (which the poll loop checks, so it fires within
    ~2s even when ComfyUI is unreachable) and best-effort interrupts the stuck
    ComfyUI prompt so run_sequence_run re-runs the same prompt. Unlike
    /api/cancel, it leaves the cancel event and Grok session untouched.
    """
    with jobs_lock:
        job = jobs.get(job_id)
    if not job:
        return jsonify({"error": "Job not found"}), 404

    retry = job.get("retry")
    if retry is None:
        return jsonify({"error": "Job does not support shot retry"}), 400
    retry.set()

    # Free the in-flight ComfyUI prompt so the poll returns promptly.
    prompt_id = job.get("prompt_id")
    if prompt_id:
        try:
            ComfyServer(job["server"]).interrupt(prompt_id)
        except Exception as e:
            # Best-effort: the poll loop still aborts via the retry event.
            print(f"Interrupt failed for {job['server']}/{prompt_id}: {e}", flush=True)

    return jsonify({"ok": True})


@app.route("/api/progress/<job_id>")
@login_required
def api_progress(job_id):
    with jobs_lock:
        job = jobs.get(job_id)
    if not job:
        return jsonify({"error": "Job not found"}), 404

    channel = job["channel"]

    def event_stream():
        # Replay everything emitted so far. A returning client (browser dropped
        # the original SSE, phone lost signal, etc.) gets the full history
        # including the terminal done/error/cancelled event and its asset URLs.
        cached = channel.snapshot()
        # Ticks are volatile progress state, not history: a long render emits one
        # every 2s, so replaying them all would send thousands of superseded
        # events (and, now that a tick carries a percentage the client draws,
        # thousands of pointless DOM writes). Only the newest one still means
        # anything.
        # (The cheap substring test gates the parse, so a prompt that happens to
        # contain the literal text still gets classified correctly.)
        def _is_tick(m):
            if '"type": "tick"' not in m:
                return False
            try:
                return json.loads(m).get("type") == "tick"
            except ValueError:
                return False

        ticks = [i for i, m in enumerate(cached) if _is_tick(m)]
        stale = set(ticks[:-1])
        for i, msg in enumerate(cached):
            if i in stale:
                continue
            yield f"data: {msg}\n\n"
        idx = len(cached)

        # Boundary marker: everything above was replayed backlog, everything
        # below is live. A reattaching sequence-run client uses this to tell
        # already-persisted history (which it renders from the loaded session)
        # from genuinely new events, so it doesn't rebuild per-shot bubbles for
        # shots it has already drawn. Harmless/ignored by other job types.
        yield f"data: {json.dumps({'type': 'caught_up'})}\n\n"

        # If the job already finished before we arrived, stop after replay.
        with jobs_lock:
            status = (jobs.get(job_id) or {}).get("status")
        if status in ("done", "error", "cancelled"):
            return

        # Stream further events, sending a keep-alive ping every 25s.
        while True:
            new_events, closed = channel.next_after(idx, timeout=25)
            if new_events:
                for msg in new_events:
                    yield f"data: {msg}\n\n"
                idx += len(new_events)
                last = json.loads(new_events[-1])
                if last.get("type") in ("done", "error", "cancelled"):
                    break
            else:
                if closed:
                    break
                yield f"data: {json.dumps({'type': 'ping'})}\n\n"

    return Response(
        event_stream(),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.route("/api/jobs")
@login_required
def api_jobs():
    """Return the last 10 ComfyUI generation jobs the server is/was running.

    Grok prompt-sequence jobs (kind == "sequence", expansion-only, not
    long-running) are excluded. "sequence-run" jobs (the server-driven
    expand-and-generate loop behind /api/sequence-run) and "batch-run" jobs (the
    step list behind /api/batch-run) ARE included, both so they're
    visible/cancellable in the /jobs recovery UI and so the client's
    reattachLiveSequenceRun can find a still-running one by recording_name after
    a /session-load. Newest first.
    """
    with jobs_lock:
        items = []
        for job_id, rec in jobs.items():
            if rec.get("kind") not in ("image", "video", "sequence-run", "batch-run"):
                continue
            items.append({
                "job_id": job_id,
                "status": rec.get("status"),
                "kind": rec.get("kind"),
                "workflow_name": rec.get("workflow_name"),
                "summary": rec.get("summary"),
                "prompt": rec.get("prompt"),
                "started_at": rec.get("started_at"),
                "finished_at": rec.get("finished_at"),
                "assets": list(rec.get("assets") or rec.get("images") or []),
                "error": rec.get("error"),
                "server": rec.get("server"),
                "recording_name": rec.get("recording_name"),
            })
    items.sort(key=lambda r: r.get("started_at") or 0, reverse=True)
    return jsonify(items[:10])


@app.route("/api/jobs/<job_id>", methods=["DELETE"])
@login_required
def api_dismiss_job(job_id):
    """Remove a finished job from the tracked list. Does not delete its asset."""
    with jobs_lock:
        rec = jobs.get(job_id)
        if not rec:
            return jsonify({"error": "Job not found"}), 404
        if rec.get("status") not in ("done", "error", "cancelled"):
            return jsonify({"error": "Job is still running"}), 409
        jobs.pop(job_id, None)
    return jsonify({"dismissed": job_id})


@app.route("/api/purge", methods=["POST"])
@login_required
def api_purge():
    server_address = (request.get_json(force=True, silent=True) or {}).get("server") or COMFY_SERVER
    try:
        ComfyServer(server_address).free_memory()
    except Exception as e:
        return jsonify({"error": str(e)}), 502
    cancel_auto_purge(server_address)
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# Image serving and management
# ---------------------------------------------------------------------------

@app.route("/images/<filename>")
@login_required
def serve_image(filename):
    response = send_from_directory(str(IMAGES_DIR), filename)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.route("/api/settings-backup", methods=["GET"])
@login_required
@requires_output_storage
def api_settings_backup():
    """Stream a ZIP of every server-side settings file for backup.

    Bundles macros.json, aliases.json, servers.json and prompts.xml (the
    /prompts database) at top level, plus the
    entire sessions/ directory. Absent files are skipped — each may legitimately
    not exist yet. The zip is built in memory and returned as an attachment.
    """
    try:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for path, arcname in [
                (macros_file(), "macros.json"),
                (default_macro_file(), "default-macro.json"),
                (aliases_file(), "aliases.json"),
                (COMFY_WORKFLOW_DIR / "servers.json", "servers.json"),
                (prompt_store.PROMPTS_FILE, "prompts.xml"),
            ]:
                if Path(path).is_file():
                    zf.write(path, arcname)
            for f in sorted(sessions_dir().glob("*.json")):
                zf.write(f, f"sessions/{f.name}")
        buf.seek(0)
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return send_file(
        buf, mimetype="application/zip", as_attachment=True,
        download_name=f"comfy-settings-backup-{stamp}.zip",
    )


_MAX_RESTORE_BYTES = 50 * 1024 * 1024  # 50 MB


def _load_json_bytes(b):
    """Parse bytes as a JSON object, or return None if it isn't valid JSON."""
    try:
        return json.loads(b.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None


def classify_settings_json(data, filename=""):
    """Classify a parsed settings JSON object as one of the known kinds.

    Returns 'servers', 'session', 'macros', 'aliases' or 'unknown'. Uses the
    JSON shape first and the filename only as a tiebreaker for empty/ambiguous
    dicts. This is the detection half of the drag-to-restore feature and is kept
    pure so it can be unit-tested.
    """
    name = (filename or "").lower()
    if not isinstance(data, dict):
        return "unknown"
    if isinstance(data.get("servers"), list):
        return "servers"
    if any(k in data for k in ("sessionImages", "messages", "saved_at", "recordingName")):
        return "session"
    if name.endswith("macros.json"):
        return "macros"
    if name.endswith("aliases.json"):
        return "aliases"
    if name.endswith("servers.json"):
        return "servers"
    if data and all(isinstance(v, list) for v in data.values()):
        return "macros"
    if data and all(isinstance(v, str) for v in data.values()):
        return "aliases"
    return "unknown"


def _restore_macros(data):
    """Full-replace macros.json with the dropped file's contents."""
    macros = {k: [s for s in v if isinstance(s, str)]
              for k, v in data.items() if isinstance(v, list)}
    save_macros(macros)
    return len(macros)


def _restore_aliases(data):
    """Full-replace aliases.json with the dropped file's contents."""
    aliases = {k: v for k, v in data.items() if isinstance(v, str)}
    save_aliases(aliases)
    return len(aliases)


def _restore_servers(data):
    """Full-replace servers.json, validating each entry the same way
    /api/add-server does; invalid entries are dropped."""
    clean = []
    for s in (data.get("servers", []) if isinstance(data, dict) else []):
        if not isinstance(s, dict):
            continue
        sname = (s.get("name") or "").strip()
        host = (s.get("host") or "").strip()
        os_type = (s.get("os") or "").strip().lower()
        try:
            port = int(s.get("port", 0))
        except (ValueError, TypeError):
            continue
        if not sname or not host or os_type not in ("unix", "windows"):
            continue
        if not (1 <= port <= 65535):
            continue
        entry = {"name": sname, "host": host, "port": port, "os": os_type}
        if isinstance(s.get("auto_purge"), bool):
            entry["auto_purge"] = s["auto_purge"]
        clean.append(entry)
    (COMFY_WORKFLOW_DIR / "servers.json").write_text(
        json.dumps({"servers": clean}, indent=2))
    return len(clean)


def _restore_session(data, stem):
    """Write one session file under sessions_dir, named from its filename stem
    (the original slug) or its recordingName. Returns the slug, or None."""
    name = slugify(secure_filename(stem or "")) or slugify(data.get("recordingName") or "")
    if not name:
        return None
    save_session(name, data)
    return name


@app.route("/api/settings-restore", methods=["POST"])
@login_required
def api_settings_restore():
    """Detect and (on apply) restore a dropped settings file.

    Accepts either a full backup ZIP (from /api/settings-backup) or an individual
    macros.json / aliases.json / servers.json / saved-session JSON. Without an
    ``apply`` form field it only detects and reports what the file is (a dry run
    that writes nothing); with ``apply=1`` it performs a replace-that-category
    restore. macros/aliases/servers replace their whole file; sessions are
    written/overwritten by name and never bulk-deleted.
    """
    err = output_storage_error()
    if err:
        return err
    if "file" not in request.files:
        return jsonify({"error": "No file provided"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "No file selected"}), 400
    raw = f.read()
    if not raw:
        return jsonify({"error": "Empty file"}), 400
    if len(raw) > _MAX_RESTORE_BYTES:
        return jsonify({"error": "File too large (50 MB limit)"}), 413

    apply = request.form.get("apply") in ("1", "true", "yes", "on")
    fname = f.filename

    is_zip = raw[:4] == b"PK\x03\x04" or fname.lower().endswith(".zip")
    try:
        if is_zip:
            return _handle_restore_zip(raw, fname, apply)
        return _handle_restore_json(raw, fname, apply)
    except Exception as e:  # noqa: BLE001 — surface any restore failure as 500
        return jsonify({"error": str(e)}), 500


def _handle_restore_zip(raw, fname, apply):
    try:
        zf = zipfile.ZipFile(io.BytesIO(raw))
    except zipfile.BadZipFile:
        return jsonify({"error": "Not a valid ZIP file"}), 400

    macros = aliases = servers = default_macro = prompts_xml = None
    sessions = []  # list of (stem, data)
    for member in zf.namelist():
        base = member.rsplit("/", 1)[-1]
        if "/" not in member and base == "macros.json":
            macros = _load_json_bytes(zf.read(member))
        elif "/" not in member and base == "default-macro.json":
            default_macro = _load_json_bytes(zf.read(member))
        elif "/" not in member and base == "aliases.json":
            aliases = _load_json_bytes(zf.read(member))
        elif "/" not in member and base == "servers.json":
            servers = _load_json_bytes(zf.read(member))
        elif "/" not in member and base == "prompts.xml":
            try:
                prompts_xml = prompt_store.validate(zf.read(member).decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                prompts_xml = None
        elif member.startswith("sessions/") and base.endswith(".json"):
            data = _load_json_bytes(zf.read(member))
            if isinstance(data, dict):
                sessions.append((base[:-5], data))

    default_macro_name = (default_macro.get("name")
                          if isinstance(default_macro, dict) else None)
    counts = {
        "macros": len(macros) if isinstance(macros, dict) else 0,
        "aliases": len(aliases) if isinstance(aliases, dict) else 0,
        "servers": len(servers.get("servers", [])) if isinstance(servers, dict) else 0,
        "sessions": len(sessions),
        "prompts": prompt_store.count_prompts(prompts_xml) if prompts_xml else 0,
    }
    if not any(counts.values()) and not default_macro_name:
        return jsonify({"detected": {"kind": "unknown", "name": fname}})

    summary = (f"a settings backup ({counts['macros']} macros, "
               f"{counts['aliases']} aliases, {counts['servers']} servers, "
               f"{counts['sessions']} sessions, {counts['prompts']} prompts)")
    if not apply:
        return jsonify({"detected": {"kind": "backup", "counts": counts,
                                     "summary": summary, "name": fname}})

    restored = {"macros": 0, "aliases": 0, "servers": 0, "sessions": []}
    if prompts_xml:
        prompt_store.replace(prompts_xml)
        restored["prompts"] = counts["prompts"]
    if isinstance(macros, dict):
        restored["macros"] = _restore_macros(macros)
    if isinstance(aliases, dict):
        restored["aliases"] = _restore_aliases(aliases)
    if isinstance(servers, dict):
        restored["servers"] = _restore_servers(servers)
    for stem, data in sessions:
        name = _restore_session(data, stem)
        if name:
            restored["sessions"].append(name)
    # Only restore a default that points at a macro we actually have after restore.
    if isinstance(default_macro_name, str) and default_macro_name in load_macros():
        save_default_macro(default_macro_name)
        restored["default_macro"] = default_macro_name
    return jsonify({"restored": restored,
                    "summary": summary, "kind": "backup"})


def _handle_restore_json(raw, fname, apply):
    data = _load_json_bytes(raw)
    if data is None:
        return jsonify({"error": "Not a settings file (couldn't parse as JSON)"}), 400
    kind = classify_settings_json(data, fname)
    if kind == "unknown":
        return jsonify({"detected": {"kind": "unknown", "name": fname}})

    if kind == "macros":
        n = len(data)
        summary = f"a macros file ({n} macros)"
    elif kind == "aliases":
        n = len(data)
        summary = f"an aliases file ({n} aliases)"
    elif kind == "servers":
        n = len(data.get("servers", []))
        summary = f"a server list ({n} servers)"
    else:  # session
        label = data.get("recordingName") or Path(fname).stem
        summary = f"a saved session '{label}'"

    if not apply:
        return jsonify({"detected": {"kind": kind, "summary": summary, "name": fname}})

    if kind == "macros":
        restored = {"macros": _restore_macros(data)}
    elif kind == "aliases":
        restored = {"aliases": _restore_aliases(data)}
    elif kind == "servers":
        restored = {"servers": _restore_servers(data)}
    else:
        name = _restore_session(data, Path(fname).stem)
        if not name:
            return jsonify({"error": "Could not derive a name for this session"}), 400
        restored = {"sessions": [name]}
    return jsonify({"restored": restored, "summary": summary, "kind": kind})


@app.route("/api/images/<filename>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_delete_image(filename):
    safe = secure_filename(filename)
    if not safe or safe != filename:
        return jsonify({"error": "Invalid filename"}), 400
    path = IMAGES_DIR / safe
    if path.suffix.lower() not in MEDIA_EXTS:
        return jsonify({"error": "Invalid filename"}), 400
    if not path.is_file():
        return jsonify({"error": "Image not found"}), 404
    path.unlink()
    seed_store.forget(safe)
    return jsonify({"deleted": safe})


@app.route("/api/images", methods=["DELETE"])
@login_required
@requires_output_storage
def api_delete_all_images():
    if not IMAGES_DIR.is_dir():
        return jsonify({"deleted": 0})
    deleted = 0
    failed = []
    for p in IMAGES_DIR.iterdir():
        if p.suffix.lower() not in MEDIA_EXTS:
            continue
        try:
            p.unlink()
            deleted += 1
        except OSError as exc:
            failed.append(f"{p.name}: {exc}")
    if failed:
        return jsonify({"deleted": deleted, "error": "; ".join(failed)}), 500
    seed_store.clear()
    return jsonify({"deleted": deleted})


@app.route("/api/image-seed/<filename>")
@login_required
@requires_output_storage
def api_image_seed(filename):
    """Return the seed that produced one gallery file (or null).

    Backs the right-click "Copy seed" menu item: the client reads this, then sends
    it back as ``seed`` on the next generation so that image is reproduced. Like
    /api/last-seed the seed is a *string* — seeds range up to 2**64-1 and a JSON
    number would lose precision in the browser. _parse_seed accepts the string.

    Unlike /api/last-seed this is per-file and survives a restart, so it answers
    "reproduce THAT image" rather than "reproduce whatever ran most recently".
    """
    safe = secure_filename(filename)
    if not safe or safe != filename:
        return jsonify({"error": "Invalid filename"}), 400
    if Path(safe).suffix.lower() not in MEDIA_EXTS:
        return jsonify({"error": "Invalid filename"}), 400
    return jsonify({"seed": seed_store.get_seed(safe)})


@app.route("/api/image-metadata/<filename>")
@login_required
@requires_output_storage
def api_image_metadata(filename):
    """Return the generation metadata ComfyUI embedded in one gallery file.

    Backs the right-click "Inspect" menu item. ``summary`` lists the interesting
    literal inputs of the API graph (prompts, sampling, models, size); ``prompt``
    and ``workflow`` are the graphs themselves; ``other`` is any further text key.
    A file with nothing embedded (a JPG, say) is a 200 with an empty summary — the
    recorded ``seed`` from seed_store may still answer the usual question.
    """
    safe = secure_filename(filename)
    if not safe or safe != filename:
        return jsonify({"error": "Invalid filename"}), 400
    if Path(safe).suffix.lower() not in MEDIA_EXTS:
        return jsonify({"error": "Invalid filename"}), 400
    return _media_metadata_response(IMAGES_DIR / safe, seed_store.get_seed(safe))


def _media_metadata_response(path, seed):
    """The Inspect payload for one media file, or a 404 if it is gone."""
    try:
        st = path.stat()
    except OSError:
        return jsonify({"error": "Not found"}), 404
    if not path.is_file():
        return jsonify({"error": "Not found"}), 404
    data = media_metadata.inspect_file(path)
    data["file"] = {"name": path.name, "size": st.st_size, "mtime": st.st_mtime}
    data["seed"] = seed
    return jsonify(data)


@app.route("/api/images")
@login_required
@requires_output_storage
def api_images():
    scope = "today" if request.args.get("filter") == "today" else "all"
    files = select_images(scope)
    files = sorted(files, key=lambda p: p.stat().st_mtime, reverse=True)
    return jsonify([f"/images/{p.name}" for p in files])


# ---------------------------------------------------------------------------
# Archive
# ---------------------------------------------------------------------------

def _agent_request(payload: dict, timeout: float = 120.0) -> dict:
    """Send one request to the host archive agent; raise RuntimeError on failure."""
    return agent_send(payload, ARCHIVE_AGENT_SOCKET, timeout)


def _volume_exists(volume: str) -> bool:
    """True if the agent reports the volume's backing file exists on the host.

    The re-key flow must ask the agent rather than stat the path itself: the volume
    backing files (e.g. ``/data/.../archive.iso``) live on the host and are NOT
    mounted into this container, so ``Path(volume).exists()`` here is always False.
    That was the historic bug — the re-key silently found "no volumes" and skipped
    them all while still committing the new password. Raises RuntimeError if the agent
    errors, so callers can fail closed rather than skip an existing volume."""
    resp = _agent_request({"action": "exists", "volume": volume})
    if not resp.get("ok"):
        raise RuntimeError(resp.get("error", "volume existence probe failed"))
    return bool(resp.get("exists"))


def _output_already_mounted() -> bool:
    """True if the encrypted output volume's mount marker is visible here."""
    return bool(OUTPUT_VOLUME) and (IMAGES_DIR / OUTPUT_MARKER).exists()


def _write_output_fscheck(resp: dict) -> None:
    """Record the output volume's fsck result (with a timestamp) for /api/fscheck to
    surface — the app-side equivalent of agent_client._write_fscheck_result, used on
    the lazy (post-login) output check. Best-effort."""
    record = {"checked_at": time.time()}
    record.update(resp)
    try:
        with open(OUTPUT_FSCHECK_RESULT, "w", encoding="utf-8") as fh:
            json.dump(record, fh)
    except OSError as exc:
        app.logger.warning("could not write output fscheck result: %s", exc)


def _lazy_output_check_and_mount() -> None:
    """Unlock the output volume on first login, when a UI password is set.

    Once a password is set the output volume can no longer auto-mount at startup (no
    password is available then — the entrypoint skips it), so it becomes mount-on-
    first-login: fsck it while still unmounted, then mount it with the password-derived
    passphrase and wait for the marker. Runs on a background thread so login returns
    at once; image/session endpoints stay guarded by output_storage_error() until the
    marker appears. Idempotent — a login while already mounted is a no-op."""
    if not OUTPUT_VOLUME or not auth_store.password_is_set():
        return
    with output_mount_lock:
        if _output_already_mounted():
            return
        try:
            passphrase = effective_passphrase()
        except Exception as exc:  # VolumeLockedError etc. — shouldn't happen post-login
            app.logger.warning("lazy output mount: %s", exc)
            return

        # fsck first: e2fsck needs the fs unmounted, and the entrypoint no longer
        # checks it at startup once a password is set. Clear any stale mount left by
        # an unclean stop, then check. Best-effort — never blocks the mount.
        try:
            _agent_request({"action": "unmount", "target": "output",
                            "volume": OUTPUT_VOLUME})
        except RuntimeError:
            pass
        try:
            result = _agent_request({
                "action": "fsck", "target": "output",
                "volume": OUTPUT_VOLUME, "password": passphrase,
            }, timeout=FSCK_TIMEOUT)
            _write_output_fscheck(result)
        except RuntimeError as exc:
            app.logger.warning("lazy output fsck: %s", exc)
            _write_output_fscheck({"ok": False, "error": str(exc)})

        # Mount (create-if-missing) with the derived passphrase.
        try:
            resp = _agent_request({
                "action": "mount", "target": "output",
                "volume": OUTPUT_VOLUME, "password": passphrase,
                "create": True, "size": OUTPUT_SIZE,
            })
        except RuntimeError as exc:
            app.logger.error("lazy output mount failed: %s", exc)
            return
        if not resp.get("ok"):
            app.logger.error("lazy output mount failed: %s", resp.get("error"))
            return

        # Wait for the marker to propagate in via the rshared bind (as the entrypoint
        # does), so we never treat IMAGES_DIR as ready before it actually is.
        for _ in range(50):
            if _output_already_mounted():
                app.logger.info("output volume unlocked and mounted")
                return
            time.sleep(0.1)
        app.logger.error("output volume mounted but marker never appeared at %s",
                         IMAGES_DIR / OUTPUT_MARKER)


def _start_lazy_output_mount() -> None:
    """Kick off the lazy output check+mount on a daemon thread (non-blocking login)."""
    if not OUTPUT_VOLUME or not auth_store.password_is_set():
        return
    threading.Thread(target=_lazy_output_check_and_mount, daemon=True).start()


def _running_job_count() -> int:
    """How many jobs are still in flight. The one definition of "busy" shared by the
    idle clock and the explicit lockdown, so the two can't drift apart."""
    with jobs_lock:
        return sum(1 for rec in jobs.values()
                   if rec.get("status") not in TERMINAL_STATUSES)


def _idle_busy() -> bool:
    """True while any job is still running, which suspends the idle clock.

    Necessary because a server-driven sequence run drives its loop in a daemon
    thread and can go for hours (COMFY_POLL_TIMEOUT_SECONDS is 4h) without a single
    incoming request — a request-timestamp-only clock would log the user off and
    unmount the output volume from under it. Also covers /api/fscheck jobs, which
    hold archive_lock for up to FSCK_TIMEOUT."""
    return _running_job_count() > 0


def _lock_down() -> bool:
    """Re-lock the appliance: close the encrypted volumes, forget the in-memory login
    password and invalidate every session cookie.

    Two callers: the idle timeout (_idle_lock_down) and an explicit user request
    (/logoff, /logout). Deliberately reason-agnostic — each caller logs its own why —
    so that "the box is locked" means exactly one thing however it was reached.

    Returns True when the lockdown completed, False when it could not run right now
    (a lock was held by an in-flight archive/fsck/mount). The idle path retries on the
    next tick; the request paths report it and leave the session alone, rather than
    leaving a half-locked state or a sign-out that didn't actually lock anything.

    Volume work happens before the credentials are dropped so that "logged off" and
    "volumes closed" land together. The agent's `unmount` action takes no passphrase,
    so the ordering is a matter of atomicity, not capability."""
    if not archive_lock.acquire(blocking=False):
        app.logger.debug("lockdown deferred: archive busy")
        return False
    try:
        if ARCHIVE_VOLUME:
            # The host bind (samba, via `m`) is the only long-lived archive exposure;
            # everything else unmounts in api_archive's finally. Dropping it also
            # closes the volume.
            try:
                if _host_mount_active():
                    resp = _agent_request({
                        "action": "host-unmount", "target": "host",
                        "volume": ARCHIVE_VOLUME,
                    })
                    if not resp.get("ok"):
                        app.logger.warning("lockdown host-unmount failed: %s",
                                           resp.get("error"))
            except RuntimeError as exc:
                app.logger.warning("lockdown host-unmount failed: %s", exc)
            # Belt and braces: close the archive if anything left it open — an
            # /archive-explore lease is the one long-lived case besides the host bind.
            try:
                _agent_request({"action": "unmount", "volume": ARCHIVE_VOLUME})
            except RuntimeError as exc:
                app.logger.debug("lockdown archive unmount: %s", exc)
            archive_browse.note_closed()

        if OUTPUT_VOLUME:
            if not output_mount_lock.acquire(blocking=False):
                app.logger.debug("lockdown deferred: output mount busy")
                return False
            try:
                resp = _agent_request({"action": "unmount", "target": "output",
                                       "volume": OUTPUT_VOLUME})
                if not resp.get("ok"):
                    app.logger.warning("lockdown output unmount failed: %s",
                                       resp.get("error"))
            except RuntimeError as exc:
                app.logger.warning("lockdown output unmount failed: %s", exc)
            finally:
                output_mount_lock.release()
    finally:
        archive_lock.release()

    auth_store.clear_session_password()
    bump_auth_epoch()
    # Tell the watchdog the work is already done, so a manual lockdown isn't repeated
    # (and misreported as an idle one) when the clock later runs out.
    idle_lock.note_locked_down()
    return True


def _idle_lock_down() -> bool:
    """The idle timeout's lockdown callback — _lock_down plus the idle-specific log.
    Wired into idle_lock.configure() below."""
    if not _lock_down():
        return False
    app.logger.info("idle for %ss — logged off and closed the encrypted volumes",
                    IDLE_TIMEOUT_SECONDS)
    return True


def _host_mount_active() -> bool:
    """True if the archive volume is currently exposed to the host (via `m`).
    While it is, archive/fsck ops must not run — they share the one physical
    volume, and fsck needs it unmounted. Derived from the agent's status so it
    can't drift across container restarts. Fails safe: an unreachable agent or a
    malformed reply is treated as 'not host-mounted' so normal ops aren't blocked
    by a transient error (the agent enforces its own mount/fsck preconditions)."""
    if not ARCHIVE_VOLUME:
        return False
    try:
        resp = _agent_request({"action": "status", "volume": ARCHIVE_VOLUME})
    except RuntimeError:
        return False
    return bool(resp.get("host_mounted"))


def _logoff_refusal():
    """Why an explicit lockdown can't run right now, or None if it can.

    Only reason so far: a job is still in flight. A sequence run drives its loop in a
    daemon thread for up to COMFY_POLL_TIMEOUT_SECONDS (4h) with no incoming requests,
    so unmounting the output volume under it would throw away everything it had left
    to write. Same guard the idle clock uses (_idle_busy), surfaced as a message."""
    running = _running_job_count()
    if running:
        return (f"{running} job(s) still running — wait for them to finish "
                f"or cancel them first.")
    return None


@app.route("/api/logoff", methods=["POST"])
@login_required
def api_logoff():
    """Lock the appliance on demand: close the encrypted volumes, forget the login
    password and revoke every session cookie. The same thing the idle timeout does,
    without the wait.

    Refuses (409) rather than half-doing it, in both directions: while a job is
    running, and while an archive/fsck/mount holds a lock. A sign-out that leaves the
    volumes open is the exact trap this endpoint exists to remove, so on refusal the
    session is deliberately left signed in."""
    busy = _logoff_refusal()
    if busy:
        return jsonify({"error": busy}), 409
    if not _lock_down():
        return jsonify({"error": "The archive is busy right now — "
                                 "try again in a moment."}), 409
    session.pop("authenticated", None)
    app.logger.info("logoff requested — closed the encrypted volumes")
    return jsonify({"ok": True})


# Wire the idle lock now that both callbacks (and everything they call) exist. The
# watchdog thread itself is not started here — gunicorn preloads the app, so it must
# be created post-fork; idle_lock.mark_activity() does that on the first login.
idle_lock.configure(IDLE_TIMEOUT_SECONDS, _idle_lock_down, _idle_busy)


# Message shown when an op is refused because the host has the archive mounted.
_HOST_MOUNT_BUSY = ("archive volume is mounted for host access; "
                    "run `m -u` on the host first")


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


@app.route("/api/archive", methods=["POST"])
@login_required
def api_archive():
    if not ARCHIVE_VOLUME:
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
    with archive_lock:
        # Refuse if the host currently has the volume mounted (via `m`): it's one
        # physical volume, and archiving under it would fight the host's bind.
        if _host_mount_active():
            return jsonify({"error": _HOST_MOUNT_BUSY}), 409
        try:
            resp = _agent_request({
                "action": "mount",
                "volume": ARCHIVE_VOLUME,
                "password": effective_passphrase(),
                # Self-provision on first archive if the volume file is absent
                # (mirrors the output volume). Safe on an existing volume: the
                # agent's open(volume, "xb") never clobbers one that exists.
                "create": True,
                "size": ARCHIVE_SIZE,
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
            if not (ARCHIVE_MOUNT_DIR / ARCHIVE_MARKER).exists():
                return jsonify({"error": "archive volume not mounted (safety check "
                                         "failed); no files were deleted"}), 500
            dest_dir = ARCHIVE_MOUNT_DIR / "staging" / folder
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
                _agent_request({"action": "unmount", "volume": ARCHIVE_VOLUME})
            except RuntimeError as exc:
                app.logger.warning("archive agent unmount failed: %s", exc)
            # Whatever happened, the volume is no longer ours to hold: drop any
            # /archive-explore lease so its watchdog doesn't unmount a second time.
            # The browser transparently re-mounts on its next request.
            archive_browse.note_closed()

    return jsonify({"archived": len(files), "folder": folder})


def _read_output_fscheck() -> dict:
    """Read the output volume's last startup fsck result (written by the entrypoint
    via `agent_client check-output`). A missing/unreadable file means the check
    hasn't produced a result yet (fresh deploy, or the volume wasn't provisioned)."""
    try:
        with open(OUTPUT_FSCHECK_RESULT, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return {"available": False}


@app.route("/api/fscheck", methods=["POST"])
@login_required
def api_fscheck():
    """Check + auto-repair the encrypted volumes. Returns a job_id immediately; the
    work runs on a background thread streamed over /api/progress/<job_id> (fsck can
    take minutes and would otherwise blow the gunicorn worker timeout).

    The output volume is mounted for the container's whole life and so can't be
    checked live — we surface the result of its startup check instead. The archive
    volume is normally unmounted, so we fsck it now via the agent, serialised with
    archive_lock so a fsck and an archive op can never touch the volume at once."""

    def job(emit):
        result: dict = {"archive": None, "output": None}

        # Output volume: report the startup check result; no live action.
        if OUTPUT_VOLUME:
            emit("Reading output volume check (from container startup)…")
            result["output"] = _read_output_fscheck()
        else:
            result["output"] = {"configured": False}

        # Archive volume: check it now (it's unmounted between archive ops).
        if not ARCHIVE_VOLUME:
            result["archive"] = {"configured": False}
        else:
            emit("Checking archive volume… (this may take a few minutes)")
            with archive_lock:
                # Refuse while the host has the volume mounted (via `m`): e2fsck
                # must run on an unmounted fs, and a live host bind + a second
                # mapper is the exact data-loss path this design removes.
                if _host_mount_active():
                    result["archive"] = {"ok": False, "error": _HOST_MOUNT_BUSY}
                    return result
                # Clear any stale mount left by a killed archive op — e2fsck needs
                # an unmounted fs. archive_lock guarantees no concurrent archive
                # op; a "not mounted" reply (the normal case) is ignored.
                try:
                    _agent_request({"action": "unmount", "target": "archive",
                                    "volume": ARCHIVE_VOLUME})
                except RuntimeError:
                    pass
                # An /archive-explore lease is exactly such a "stale" mount from
                # e2fsck's point of view; we just closed it, so disarm it.
                archive_browse.note_closed()
                try:
                    result["archive"] = _agent_request({
                        "action": "fsck",
                        "target": "archive",
                        "volume": ARCHIVE_VOLUME,
                        "password": effective_passphrase(),
                    }, timeout=FSCK_TIMEOUT)
                except RuntimeError as exc:
                    result["archive"] = {"ok": False, "error": str(exc)}
        return result

    job_id = start_background_job(job, kind="fscheck", summary="Filesystem check")
    return jsonify({"job_id": job_id})


@app.route("/api/host-mount", methods=["POST"])
@login_required
def api_host_mount():
    """Expose the encrypted archive volume on the host (for `m` → samba). The
    container is the sole owner of the physical volume; the host no longer mounts
    it directly. Serialised with archive_lock so it never races an archive/fsck op
    (returns 409 if one holds the lock). The agent binds the single archive mount
    onto its server-configured HOST_MOUNT_DIR — never a second decrypt."""
    if not ARCHIVE_VOLUME:
        return jsonify({"error": "Archiving is not configured on the server."}), 503

    if not archive_lock.acquire(blocking=False):
        return jsonify({"error": "an archive operation is in progress; try again"}), 409
    try:
        try:
            resp = _agent_request({
                "action": "host-mount",
                "target": "host",
                "volume": ARCHIVE_VOLUME,
                "password": effective_passphrase(),
                "create": True,
                "size": ARCHIVE_SIZE,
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
        archive_lock.release()


@app.route("/api/host-unmount", methods=["POST"])
@login_required
def api_host_unmount():
    """Tear down the host-facing archive mount and close the volume so it returns
    to the unmounted-at-rest state (and /fscheck works again). Serialised with
    archive_lock."""
    if not ARCHIVE_VOLUME:
        return jsonify({"error": "Archiving is not configured on the server."}), 503

    with archive_lock:
        try:
            resp = _agent_request({
                "action": "host-unmount",
                "target": "host",
                "volume": ARCHIVE_VOLUME,
            })
        except RuntimeError as exc:
            return jsonify({"error": str(exc)}), 502
    if not resp.get("ok"):
        return jsonify({"error": resp.get("error", "host-unmount failed")}), 502
    return jsonify({"ok": True})


@app.route("/api/host-status", methods=["GET"])
@login_required
def api_host_status():
    """Report whether the archive volume is currently exposed to the host, so `m`
    can be idempotent and report state."""
    if not ARCHIVE_VOLUME:
        return jsonify({"configured": False})
    try:
        resp = _agent_request({"action": "status", "volume": ARCHIVE_VOLUME})
    except RuntimeError as exc:
        return jsonify({"error": str(exc)}), 502
    return jsonify({
        "configured": True,
        "host_mounted": bool(resp.get("host_mounted")),
        "open": bool(resp.get("open")),
    })


# ---------------------------------------------------------------------------
# Archive browsing (/archive-explore)
# ---------------------------------------------------------------------------
#
# Reading the archive is unlike every other archive operation: instead of one
# mount-work-unmount cycle inside a single request, a browse session spans minutes
# and many requests (a listing, each thumbnail, each slide of a slideshow). So the
# volume is mounted on the first request and held on a lease that every subsequent
# request renews; archive_browse's watchdog closes it once nobody has browsed for
# ARCHIVE_BROWSE_TIMEOUT_SECONDS. See ADR/archive-explore.md.

# Entries never shown or traversed by the browser. The marker is proof-of-mount, not
# content, and lost+found belongs to the filesystem.
_ARCHIVE_HIDDEN = {ARCHIVE_MARKER, "lost+found"}


def _archive_browse_open():
    """Mount the archive volume for browsing and renew the lease.

    Returns None on success, or a Flask (body, status) tuple to return as-is.
    Idempotent: the agent's _open_volume recovers when the volume is already open,
    so a second call just re-establishes the bind — which is what makes every browse
    endpoint able to call this unconditionally instead of needing an explicit open.

    Deliberately does NOT pass ``create``. api_archive self-provisions the volume on
    first archive because it is about to write to it; browsing must never conjure an
    empty 20G volume just because someone typed /archive-explore."""
    if not ARCHIVE_VOLUME:
        return jsonify({"error": "Archiving is not configured on the server."}), 503

    # Fast path: the lease is live and the mount is still visible here, so just renew
    # it. This matters more than it looks — every thumbnail in a folder and every
    # slide of a slideshow comes through here, and the slow path below costs two
    # agent round-trips serialised on archive_lock. The marker is what makes the
    # shortcut safe: if anything unmounted the volume without telling the lease, it
    # disappears and we fall through and re-mount.
    if archive_browse.is_open() and (ARCHIVE_MOUNT_DIR / ARCHIVE_MARKER).exists():
        archive_browse.touch()
        return None

    with archive_lock:
        # One physical volume: while the host holds it (via `m`), refuse exactly as
        # archive and fsck do. Not merely for consistency — the lease's auto-close
        # issues `unmount`, which would pop the bind samba is serving from.
        if _host_mount_active():
            return jsonify({"error": _HOST_MOUNT_BUSY}), 409
        try:
            resp = _agent_request({
                "action": "mount",
                "volume": ARCHIVE_VOLUME,
                "password": effective_passphrase(),
            })
        except RuntimeError as exc:
            return jsonify({"error": str(exc)}), 502
        if not resp.get("ok"):
            return jsonify({"error": resp.get("error", "mount failed")}), 502

        # Same safety contract as api_archive: without the marker we would be
        # reading the container's own writable layer rather than the decrypted
        # volume, and reporting an empty archive as though the files were gone.
        if not (ARCHIVE_MOUNT_DIR / ARCHIVE_MARKER).exists():
            return jsonify({"error": "archive volume not mounted "
                                     "(safety check failed)"}), 500
        archive_browse.touch()
    return None


def _archive_browse_close():
    """Unmount the archive volume and drop the lease. Returns None or an error tuple."""
    if not ARCHIVE_VOLUME:
        return jsonify({"error": "Archiving is not configured on the server."}), 503
    with archive_lock:
        try:
            _agent_request({"action": "unmount", "volume": ARCHIVE_VOLUME})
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
        return ARCHIVE_MOUNT_DIR
    joined = safe_join(str(ARCHIVE_MOUNT_DIR), rel)
    if joined is None:
        return None
    parts = Path(rel).parts
    if any(p in _ARCHIVE_HIDDEN or p.startswith(".") for p in parts):
        return None
    return Path(joined)


def _archive_url(path):
    """The /archive-file/ URL for a path inside the archive."""
    return "/archive-file/" + path.relative_to(ARCHIVE_MOUNT_DIR).as_posix()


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
        if not path.is_file() or path.suffix.lower() not in MEDIA_EXTS:
            continue
        rel = path.relative_to(directory)
        # Skip anything under (or named as) a hidden entry, so the marker and
        # lost+found stay invisible however deep the walk goes.
        if any(part in _ARCHIVE_HIDDEN or part.startswith(".") for part in rel.parts):
            continue
        found.append(path)
    return sorted(found, key=lambda p: p.relative_to(directory).as_posix().lower())


@app.route("/api/archive-browse", methods=["GET"])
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

    rel = directory.relative_to(ARCHIVE_MOUNT_DIR).as_posix()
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
        elif entry.suffix.lower() in MEDIA_EXTS:
            files.append({
                "name": entry.name,
                "path": child,
                "url": _archive_url(entry),
                "size": entry.stat().st_size,
                "is_video": entry.suffix.lower() in VIDEO_EXTS,
            })

    # parent is None at the root (nothing to climb to) and "" one level down.
    parent = None if not rel else (rel.rsplit("/", 1)[0] if "/" in rel else "")

    return jsonify({
        "path": rel,
        "parent": parent,
        "dirs": sorted(dirs, key=lambda d: d["name"].lower()),
        "files": sorted(files, key=lambda f: f["name"].lower()),
    })


@app.route("/api/archive-browse/media", methods=["GET"])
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


@app.route("/api/archive-browse", methods=["DELETE"])
@login_required
def api_archive_browse_delete():
    """Delete one file from the archive. Files only — never a directory."""
    err = _archive_browse_open()
    if err:
        return err

    target = _archive_path(request.args.get("path"))
    if target is None or target == ARCHIVE_MOUNT_DIR:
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


@app.route("/api/archive-browse/close", methods=["POST"])
@login_required
def api_archive_browse_close():
    """Close the archive now rather than waiting for the lease to lapse. This is
    what makes /fscheck (which needs an unmounted volume) usable again straight
    after browsing."""
    err = _archive_browse_close()
    if err:
        return err
    return jsonify({"ok": True})


@app.route("/api/archive-browse/status", methods=["GET"])
@login_required
def api_archive_browse_status():
    """Report whether the archive is configured and currently held open for browsing.
    Unlike the other browse endpoints this never mounts anything."""
    return jsonify({
        "configured": bool(ARCHIVE_VOLUME),
        "open": archive_browse.is_open(),
        "host_mounted": _host_mount_active(),
    })


@app.route("/api/archive-metadata/<path:rel>")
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
    if path is None or path == ARCHIVE_MOUNT_DIR or path.suffix.lower() not in MEDIA_EXTS:
        return jsonify({"error": "Invalid path"}), 400
    return _media_metadata_response(path, None)


@app.route("/archive-file/<path:rel>")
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
    response = send_from_directory(str(ARCHIVE_MOUNT_DIR), rel)
    response.headers["Cache-Control"] = "no-store"
    return response


def _archive_browse_expired():
    """The browse lease's watchdog callback: close the archive again.

    Returns False (retried on the next tick) rather than blocking when an archive op
    or fsck holds archive_lock — the same non-blocking contract _lock_down() uses, so
    a lapsed lease can never stall a request that is already doing volume work."""
    if not ARCHIVE_VOLUME:
        return True
    if not archive_lock.acquire(blocking=False):
        app.logger.debug("archive browse auto-close deferred: archive busy")
        return False
    try:
        _agent_request({"action": "unmount", "volume": ARCHIVE_VOLUME})
    except RuntimeError as exc:
        app.logger.warning("archive browse auto-close unmount failed: %s", exc)
    finally:
        archive_lock.release()
    app.logger.info("archive idle for %ss — closed the encrypted archive volume",
                    ARCHIVE_BROWSE_TIMEOUT_SECONDS)
    return True


# Wire the browse lease. As with idle_lock the watchdog thread is not started here —
# gunicorn preloads the app, so it must be created post-fork; archive_browse.touch()
# does that on the first browse request.
archive_browse.configure(ARCHIVE_BROWSE_TIMEOUT_SECONDS, _archive_browse_expired)


# ---------------------------------------------------------------------------
# Session persistence
# ---------------------------------------------------------------------------

@app.route("/api/chats")
@login_required
@requires_output_storage
def api_chats_list():
    return jsonify(list_sessions())


@app.route("/api/chats", methods=["POST"])
@login_required
@requires_output_storage
def api_chat_save():
    body = request.get_json(force=True) or {}
    raw_name = (body.get("name") or "").strip()
    name = slugify(raw_name)
    if not name:
        return jsonify({"error": "A valid chat name is required"}), 400
    try:
        save_session(name, body)
    except OSError as e:
        return jsonify({"error": f"Could not save chat: {e}"}), 500
    return jsonify({"ok": True, "name": name})


@app.route("/api/chats/rename", methods=["POST"])
@login_required
@requires_output_storage
def api_chat_rename():
    """Rename a chat file (used by the sidebar to name/rename a chat).

    Moves the file and retargets any live sequence run writing to the old name
    atomically (rename_and_retarget_session), so a run in progress seamlessly
    continues appending into the new file and a FAILED rename (destination
    already exists) never leaves a job silently repointed at the wrong chat.
    """
    body = request.get_json(force=True) or {}
    src = slugify(body.get("from") or "")
    dst = slugify(body.get("to") or "")
    if not src or not dst:
        return jsonify({"error": "Both 'from' and 'to' names are required"}), 400
    if src == dst:
        return jsonify({"ok": True, "name": dst})
    try:
        rename_and_retarget_session(src, dst)
    except FileNotFoundError:
        # The temp chat may not have been written to disk yet (no image or
        # save has landed). Any live job was still retargeted, so treat as success.
        return jsonify({"ok": True, "name": dst})
    except FileExistsError:
        return jsonify({"error": "A chat with that name already exists"}), 409
    except OSError as e:
        return jsonify({"error": f"Could not rename chat: {e}"}), 500
    return jsonify({"ok": True, "name": dst})


@app.route("/api/chats/<name>", methods=["GET"])
@login_required
@requires_output_storage
def api_chat_load(name):
    safe = secure_filename(name)
    if not safe or safe != name:
        return jsonify({"error": "Invalid chat name"}), 400
    try:
        data = load_session(safe)
    except FileNotFoundError:
        return jsonify({"error": "Chat not found"}), 404
    except Exception as e:
        return jsonify({"error": f"Could not read chat: {e}"}), 500
    return jsonify(data)


@app.route("/api/chats/<name>/delete-preview")
@login_required
@requires_output_storage
def api_chat_delete_preview(name):
    """How much media deleting this chat would actually destroy.

    The sidebar asks on the 🗑 click so its confirm strip can quote a true number
    before an irreversible action; the list's own image_count can't, being
    len(sessionImages) with no disk check.
    """
    safe = secure_filename(name)
    if not safe or safe != name:
        return jsonify({"error": "Invalid chat name"}), 400
    try:
        return jsonify(session_delete_preview(safe))
    except FileNotFoundError:
        return jsonify({"error": "Chat not found"}), 404


@app.route("/api/chats/<name>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_chat_delete(name):
    """Delete a chat, and with ``?media=1`` the media it generated.

    Media still referenced by another chat is kept, and already-archived media is
    a no-op (archiving unlinks the gallery original). seed_store is pruned here
    rather than in persistence: seed_store imports persistence, so the reverse
    would be a circular import.
    """
    safe = secure_filename(name)
    if not safe or safe != name:
        return jsonify({"error": "Invalid chat name"}), 400
    delete_media = request.args.get("media") == "1"
    try:
        result = delete_session(safe, delete_media=delete_media)
    except FileNotFoundError:
        return jsonify({"error": "Chat not found"}), 404
    for filename in result["deleted_media"]:
        seed_store.forget(filename)
    return jsonify({
        "ok": True,
        "deleted_media": len(result["deleted_media"]),
        "kept_shared": result["kept_shared"],
    })


# ---------------------------------------------------------------------------
# Prompt aliases
# ---------------------------------------------------------------------------

@app.route("/api/aliases")
@login_required
@requires_output_storage
def api_aliases():
    return jsonify(load_aliases())


@app.route("/api/aliases", methods=["POST"])
@login_required
@requires_output_storage
def api_alias_create():
    data = request.get_json(force=True) or {}
    alias_from = (data.get("from") or "").strip()
    alias_to   = (data.get("to")   or "").strip()
    if not alias_from:
        return jsonify({"error": "from is required"}), 400
    if not alias_to:
        return jsonify({"error": "to is required"}), 400
    if " " in alias_from or "/" in alias_from:
        return jsonify({"error": "alias name cannot contain spaces or slashes"}), 400
    aliases = load_aliases()
    updated = alias_from in aliases
    aliases[alias_from] = alias_to
    try:
        save_aliases(aliases)
    except OSError as e:
        return jsonify({"error": f"Could not save aliases: {e}"}), 500
    return jsonify({"ok": True, "from": alias_from, "to": alias_to, "updated": updated})


@app.route("/api/aliases/<alias_from>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_alias_delete(alias_from):
    aliases = load_aliases()
    if alias_from not in aliases:
        return jsonify({"error": "Alias not found"}), 404
    del aliases[alias_from]
    try:
        save_aliases(aliases)
    except OSError as e:
        return jsonify({"error": f"Could not save aliases: {e}"}), 500
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# Prompt tree editor (/prompts) — see prompt_store.py
# ---------------------------------------------------------------------------

@app.route("/api/prompts")
@login_required
@requires_output_storage
def api_prompts():
    try:
        xml_text, revision = prompt_store.load()
    except OSError as e:
        return jsonify({"error": f"Could not read prompts: {e}"}), 500
    return jsonify({"xml": xml_text, "revision": revision})


@app.route("/api/prompts", methods=["PUT"])
@login_required
@requires_output_storage
def api_prompts_save():
    data = request.get_json(silent=True) or {}
    xml_text = data.get("xml")
    base = data.get("base_revision")
    if not isinstance(xml_text, str) or not isinstance(base, str):
        return jsonify({"error": "xml and base_revision are required"}), 400
    try:
        revision = prompt_store.save(xml_text, base)
    except prompt_store.Conflict as c:
        return jsonify({"error": "Prompts changed elsewhere",
                        "xml": c.xml, "revision": c.revision}), 409
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    except OSError as e:
        return jsonify({"error": f"Could not save prompts: {e}"}), 500
    return jsonify({"ok": True, "revision": revision})


# ---------------------------------------------------------------------------
# Macros
# ---------------------------------------------------------------------------

@app.route("/api/macros")
@login_required
@requires_output_storage
def api_macros():
    return jsonify(load_macros())


@app.route("/api/macros", methods=["POST"])
@login_required
@requires_output_storage
def api_macro_create():
    data = request.json or {}
    name = (data.get("name") or "").strip()
    steps = data.get("steps") or []
    if not name or " " in name or "/" in name:
        return jsonify({"error": "Macro name cannot be empty or contain spaces/slashes"}), 400
    if not steps:
        return jsonify({"error": "Macro must have at least one step"}), 400
    macros = load_macros()
    updated = name in macros
    macros[name] = [s for s in steps if isinstance(s, str) and s.strip()]
    try:
        save_macros(macros)
    except OSError as e:
        return jsonify({"error": f"Could not save macros: {e}"}), 500
    return jsonify({"ok": True, "name": name, "updated": updated})


@app.route("/api/macros/<macro_name>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_macro_delete(macro_name):
    macros = load_macros()
    if macro_name not in macros:
        return jsonify({"error": "Macro not found"}), 404
    del macros[macro_name]
    try:
        save_macros(macros)
    except OSError as e:
        return jsonify({"error": f"Could not save macros: {e}"}), 500
    # A default pointing at the deleted macro is now stale — clear it.
    if load_default_macro() == macro_name:
        save_default_macro(None)
    return jsonify({"ok": True})


@app.route("/api/default-macro")
@login_required
@requires_output_storage
def api_default_macro():
    return jsonify({"name": load_default_macro()})


@app.route("/api/default-macro", methods=["POST"])
@login_required
@requires_output_storage
def api_default_macro_set():
    data = request.json or {}
    name = data.get("name")
    if name is not None and not isinstance(name, str):
        return jsonify({"error": "name must be a string or null"}), 400
    name = (name or "").strip() or None
    if name is not None and name not in load_macros():
        return jsonify({"error": "Macro not found"}), 404
    try:
        save_default_macro(name)
    except OSError as e:
        return jsonify({"error": f"Could not save default macro: {e}"}), 500
    return jsonify({"ok": True, "name": name})


# ---------------------------------------------------------------------------
# Last-sent workflow
# ---------------------------------------------------------------------------

@app.route("/api/last-sent-workflow")
@login_required
def api_last_sent_workflow():
    """Return the last workflow submitted to ComfyUI with all replacements applied."""
    record = get_last_sent_workflow()
    if record is None:
        return jsonify({"error": "No workflow has been submitted yet"}), 404
    return jsonify({
        "workflow": record["workflow"],
        "workflow_name": record["workflow_name"],
        "server": record["server"],
        "submitted_at": record["submitted_at"],
    })


# ---------------------------------------------------------------------------
# Health check
# ---------------------------------------------------------------------------

@app.route("/health")
def health():
    return jsonify({"status": "healthy"})


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000, debug=False)
