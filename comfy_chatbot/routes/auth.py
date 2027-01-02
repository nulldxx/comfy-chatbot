"""Login, logout, lockdown and the password change."""

from flask import (
    Blueprint,
    current_app,
    jsonify,
    redirect,
    render_template,
    request,
    session,
    url_for,
)

from comfy_chatbot import auth_store
from comfy_chatbot import config
from comfy_chatbot import image_store
from comfy_chatbot import remembered_logins
from comfy_chatbot.routes.decorators import CHAT_LOGIN_COOKIE, CHAT_PAGES, login_required
from comfy_chatbot.routes.sign_in import sign_in
from comfy_chatbot.services import lockdown, rekey, volumes

bp = Blueprint("auth", __name__)

# Where a login may lead. Anything else in ?next= could send the user to another site.
LOGIN_TARGETS = ("/", *CHAT_PAGES)


@bp.route("/login", methods=["GET", "POST"])
def login():
    if request.method == "POST":
        password = request.form.get("password")
        if request.form.get("username") == config.USERNAME and auth_store.verify_password(password):
            target = request.args.get("next")
            if target in CHAT_PAGES:
                token, expires = remembered_logins.remember(password)
                sign_in(password, chat_until=expires)
                response = redirect(target)
                # The path keeps it from the main page and the API: only opening that page uses it.
                response.set_cookie(CHAT_LOGIN_COOKIE, token, path=target, httponly=True,
                                    samesite="Lax", max_age=config.CHAT_LOGIN_SECONDS)
                return response
            sign_in(password)
            return redirect(target if target in LOGIN_TARGETS else url_for("pages.index"))
        return render_template("login.html", error="Invalid username or password")
    return render_template("login.html")


@bp.route("/logout")
def logout():
    """Sign out and lock the appliance — the no-JS/bookmark route to the same thing
    /api/logoff does (the header link and the /logoff command go through the API so
    they can show a refusal in the chat).

    This used to pop the cookie and nothing else, leaving both volumes mounted and the
    password in memory: it looked like it secured the box and didn't. Now a sign-out
    always locks, and when it can't (a job running, or the archive busy) it refuses and
    sends the user back rather than signing them out of a still-open appliance."""
    if not session.get("authenticated"):
        return redirect(url_for("auth.login"))
    if lockdown.logoff_refusal() or not lockdown.lock_down():
        return redirect(url_for("pages.index"))
    session.pop("authenticated", None)
    current_app.logger.info("logoff requested — closed the encrypted volumes")
    return redirect(url_for("auth.login"))


@bp.route("/api/logoff", methods=["POST"])
@login_required
def api_logoff():
    """Lock the appliance on demand: close the encrypted volumes, forget the login
    password and revoke every session cookie. The same thing the idle timeout does,
    without the wait.

    Refuses (409) rather than half-doing it, in both directions: while a job is
    running, and while an archive/fsck/mount holds a lock. A sign-out that leaves the
    volumes open is the exact trap this endpoint exists to remove, so on refusal the
    session is deliberately left signed in."""
    busy = lockdown.logoff_refusal()
    if busy:
        return jsonify({"error": busy}), 409
    if not lockdown.lock_down():
        return jsonify({"error": "The archive is busy right now — "
                                 "try again in a moment."}), 409
    session.pop("authenticated", None)
    current_app.logger.info("logoff requested — closed the encrypted volumes")
    return jsonify({"ok": True})


@bp.route("/api/change-password", methods=["POST"])
@login_required
def change_password():
    data = request.get_json(silent=True) or {}
    current = data.get("current") or ""
    new = data.get("new") or ""
    confirm = data.get("confirm") or ""

    if not auth_store.verify_password(current):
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
    ok, err, recovery = rekey.rekey_and_commit(current, new)
    if not ok:
        status = 409 if err == volumes.HOST_MOUNT_BUSY else 500
        return jsonify({"ok": False, "error": err}), status
    remembered_logins.forget_all()

    # Session stays authenticated; the in-memory password is updated so the volumes
    # stay unlocked. `recovery` (first migration only) is returned once — the UI shows
    # it and it is never stored server-side.
    resp: dict = {"ok": True}
    if recovery:
        resp["recovery"] = recovery
    return jsonify(resp)


@bp.route("/api/storage-status")
@login_required
def api_storage_status():
    """Whether the encrypted output volume holding macros/aliases/chats/images is
    mounted and readable. Polled by the UI at page load because the mount happens
    lazily after login, and every persistence endpoint 503s until it lands."""
    return jsonify({
        "encrypted": bool(config.OUTPUT_VOLUME),
        "ready": image_store.output_storage_ready(),
    })
