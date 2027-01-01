"""Logins the phone chat (/chat) remembers, so that it can unlock the server again after an
idle lock. See ADR/chat-remembered-login.md.

The password is split in two. The browser holds it XORed with a random pad and this process
holds the pad, so neither has the password on its own: a locked server still has forgotten it.
Pads are only ever in memory, each is used for one password, and a restart loses them.
"""

import secrets
import threading
import time

from comfy_chatbot import config

# Shorter passwords are padded to this, so that a token doesn't give away their length.
_MIN_BYTES = 64

_lock = threading.Lock()
_pads = {}          # id → (pad, expires)


def _xor(data, pad):
    return bytes(a ^ b for a, b in zip(data, pad, strict=True))


def _drop_expired():
    """Call with _lock held."""
    now = time.time()
    for ident in [i for i, (_, expires) in _pads.items() if expires <= now]:
        del _pads[ident]


def remember(password):
    """Returns (token, expires): the browser's half, and when it stops working."""
    data = password.encode("utf-8").ljust(_MIN_BYTES, b"\0")
    pad = secrets.token_bytes(len(data))
    ident = secrets.token_urlsafe(16)
    expires = time.time() + config.CHAT_LOGIN_SECONDS
    with _lock:
        _drop_expired()
        _pads[ident] = (pad, expires)
    return f"{ident}.{_xor(data, pad).hex()}", expires


def recall(token):
    """(password, expires) for a token, or None. The token comes from the browser and may have
    been altered, so the caller must still check the password."""
    ident, _, masked = (token or "").partition(".")
    with _lock:
        _drop_expired()
        pad, expires = _pads.get(ident, (None, None))
    if pad is None:
        return None
    try:
        # A wrong length, bad hex and bad UTF-8 are all ValueErrors.
        return _xor(bytes.fromhex(masked), pad).rstrip(b"\0").decode("utf-8"), expires
    except ValueError:
        return None


def forget_all():
    with _lock:
        _pads.clear()
