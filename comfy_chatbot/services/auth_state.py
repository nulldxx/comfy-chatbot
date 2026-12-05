"""Auth state shared by the routes and the lockdown: the session epoch and the
volume passphrase."""

import threading

from comfy_chatbot import auth_store
from comfy_chatbot import config
from comfy_chatbot.crypto_key import effective_passphrase as _effective_passphrase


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
        config.SECRET_KEY, auth_store.password_is_set(), auth_store.current_password()
    )


def bootstrap_passphrase(target):
    """The pre-migration passphrase a volume was originally keyed with — used as the
    'old' key the very first time a password is set. The output volume may have a
    distinct OUTPUT_PASSWORD; everything else was keyed on SECRET_KEY."""
    if target == "output":
        return config.OUTPUT_PASSWORD or config.SECRET_KEY
    return config.SECRET_KEY
