"""Keeps what the user writes and uploads off unencrypted disks. See ADR/private-logs.md.

Docker stores the log outside the encrypted volumes, and request addresses hold chat names,
file names and search text.
"""

from io import BytesIO

from flask import Flask, Request, request


def loggable_path(uri):
    """The fixed start of a request's address: /api/chats/my-chat?q=x is /api/chats/…"""
    path, _, query = uri.partition("?")
    parts = path.split("/")                                 # "/api/chats/x" → "", api, chats, x
    keep = 3 if parts[1:2] == ["api"] else 2
    if len(parts) > keep:
        return "/".join([*parts[:keep], "…"])
    return path + ("?…" if query else "")


def forbid_storing(response):
    """Tell the browser to keep no copy of anything but the app's own static files, as its
    cache is as unencrypted as this disk. Registered as after_request."""
    if request.endpoint != "static":
        response.headers["Cache-Control"] = "no-store"
    return response


class PrivateRequest(Request):
    """Werkzeug puts an upload over 500 KB in a temporary file, which is on the container's
    disk. Every route reads the whole upload into memory anyway."""

    def _get_file_stream(self, *_args, **_kwargs):
        return BytesIO()


class PrivateFlask(Flask):
    request_class = PrivateRequest

    def log_exception(self, exc_info):
        self.logger.error("Exception on %s [%s]", loggable_path(request.path), request.method,
                          exc_info=exc_info)
