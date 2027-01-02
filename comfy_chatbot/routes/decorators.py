"""Decorators shared by the blueprints."""

import time
from functools import wraps

from flask import redirect, request, session, url_for

from comfy_chatbot import auth_store
from comfy_chatbot import idle_lock
from comfy_chatbot import image_store
from comfy_chatbot import remembered_logins
from comfy_chatbot.routes.sign_in import sign_in
from comfy_chatbot.services import auth_state
from comfy_chatbot.services.errors import ApiError

CHAT_LOGIN_COOKIE = "chat_login"

# The pages with only the LLM chats, by address: /chat for a phone, /desktop for the desktop
# client. Each remembers a login made there. See ADR/desktop-chat-app.md.
CHAT_PAGES = {"/chat": "pages.chat_app", "/desktop": "pages.desktop_app"}

# All that a login made at a chat page can use: what those pages call, and nothing else.
CHAT_ENDPOINTS = frozenset({
    *CHAT_PAGES.values(),
    "auth.api_logoff", "auth.api_storage_status",
    "gallery.api_chats_list", "gallery.api_chat_load", "gallery.api_chat_rename",
    "gallery.api_chat_delete", "gallery.api_chat_delete_preview", "gallery.serve_image",
    "jobs.api_cancel", "jobs.api_progress",
    "llm_chats.api_llm_chat_turn", "llm_chats.api_llm_chat_settings",
    "llm_chats.api_llm_chat_image", "llm_chats.api_tool_permission",
    "media.api_upload_reference", "media.api_attachment_delete", "media.serve_reference",
    "memories.api_memories", "memories.api_memory_add", "memories.api_memories_clear",
    "memories.api_memory_update", "memories.api_memory_delete",
    "servers.api_llm_models",
})


def _to_login():
    """The login page, which returns to a chat page if that is where the user was going."""
    return redirect(url_for("auth.login", next=request.path if request.path in CHAT_PAGES else None))


def _session_valid():
    if not session.get("authenticated"):
        return False
    # Once a UI password is set, the encrypted volumes derive their key from it,
    # and the process only holds that password after a login. A signed session
    # cookie survives a restart (it's signed with the stable SECRET_KEY), so an
    # "authenticated" request can arrive with no in-memory password — the volumes
    # are locked. Force a fresh login so the password is re-primed and the output
    # volume can be unlocked, matching the accepted "no access until login" posture.
    if auth_store.password_is_set() and auth_store.current_password() is None:
        return False
    # An idle lockdown bumps the auth epoch to revoke every outstanding cookie.
    # The check above already covers the password-is-set case, but in bootstrap
    # mode (no UI password yet) nothing else would expire the session. Cookies
    # issued before this feature shipped carry no epoch; default them to 0 (the
    # starting value) so they stay valid until the first lockdown.
    if session.get("auth_epoch", 0) != auth_state.current_auth_epoch():
        return False
    # A login made at a chat page ends at its limit even if the server never locked.
    return "chat_until" not in session or time.time() < session["chat_until"]


def _sign_in_from_cookie():
    """Open a chat page with the login it remembered. The limit stays as it was."""
    remembered = remembered_logins.recall(request.cookies.get(CHAT_LOGIN_COOKIE))
    if not remembered or not auth_store.verify_password(remembered[0]):
        return False
    password, expires = remembered
    sign_in(password, chat_until=expires)
    return True


def login_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not _session_valid() and not (
                request.endpoint in CHAT_PAGES.values() and _sign_in_from_cookie()):
            session.pop("authenticated", None)
            return _to_login()
        if "chat_until" in session and request.endpoint not in CHAT_ENDPOINTS:
            # Not a redirect for the API: a chat page answers that by reloading, which
            # would never end if something it calls were missing from CHAT_ENDPOINTS.
            if request.path.startswith("/api/"):
                raise ApiError("This sign-in only covers the LLM chats. "
                               "Reload the page to sign in.", 403)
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
