"""Starting a session, for the login form and for a login the phone chat remembered."""

from flask import session

from comfy_chatbot import auth_store
from comfy_chatbot import idle_lock
from comfy_chatbot.services import auth_state, volumes


def sign_in(password, chat_until=None):
    """Sign this browser in with a password that has been checked. With chat_until (a time)
    the session opens only the phone chat, and ends then."""
    session["authenticated"] = True
    session["auth_epoch"] = auth_state.current_auth_epoch()
    if chat_until is None:
        session.pop("chat_until", None)
    else:
        session["chat_until"] = chat_until
    # Hold the plaintext in memory (never persisted) so the encrypted volumes
    # can be unlocked with the password-derived passphrase, and unlock the
    # output volume now if it was deferred at startup (see lazy_output_check_and_mount).
    auth_store.set_session_password(password)
    # Restart the idle clock (and start the watchdog, which must be created
    # post-fork — gunicorn preloads the app).
    idle_lock.mark_activity()
    volumes.start_lazy_output_mount()
