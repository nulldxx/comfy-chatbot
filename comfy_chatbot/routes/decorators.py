"""Decorators shared by the blueprints."""

from functools import wraps

from flask import redirect, request, session, url_for

from comfy_chatbot import auth_store
from comfy_chatbot import idle_lock
from comfy_chatbot import image_store
from comfy_chatbot.services import auth_state


def _to_login():
    """The login page, which returns to /chat if that is where the user was going."""
    return redirect(url_for("auth.login", next="/chat" if request.path == "/chat" else None))


def login_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("authenticated"):
            return _to_login()
        # Once a UI password is set, the encrypted volumes derive their key from it,
        # and the process only holds that password after a login. A signed session
        # cookie survives a restart (it's signed with the stable SECRET_KEY), so an
        # "authenticated" request can arrive with no in-memory password — the volumes
        # are locked. Force a fresh login so the password is re-primed and the output
        # volume can be unlocked, matching the accepted "no access until login" posture.
        if auth_store.password_is_set() and auth_store.current_password() is None:
            session.pop("authenticated", None)
            return _to_login()
        # An idle lockdown bumps the auth epoch to revoke every outstanding cookie.
        # The check above already covers the password-is-set case, but in bootstrap
        # mode (no UI password yet) nothing else would expire the session. Cookies
        # issued before this feature shipped carry no epoch; default them to 0 (the
        # starting value) so they stay valid until the first lockdown.
        if session.get("auth_epoch", 0) != auth_state.current_auth_epoch():
            session.pop("authenticated", None)
            return _to_login()
        # Reset the idle clock. Done here rather than in a before_request hook so the
        # unauthenticated Docker healthcheck polling /health can never keep the
        # session alive forever.
        idle_lock.mark_activity()
        return f(*args, **kwargs)
    return decorated


def requires_output_storage(f):
    """Refuse a request that reads or writes persisted state while the encrypted
    output volume isn't mounted here.

    Everything the app persists — macros, aliases, saved chats,
    images — lives in IMAGES_DIR, which *is* the output volume's mountpoint. Once a
    UI password is set that volume mounts lazily on a background thread after login
    (see lazy_output_check_and_mount), so for the first seconds of a session the
    directory is an empty stand-in: a read would truthfully report "no macros" and a
    write would land on the container's writable layer only to vanish under the
    mount. Answering 503 instead lets the client poll /api/storage-status and retry
    once the volume is really there."""
    @wraps(f)
    def decorated(*args, **kwargs):
        image_store.require_output_storage()
        return f(*args, **kwargs)
    return decorated
