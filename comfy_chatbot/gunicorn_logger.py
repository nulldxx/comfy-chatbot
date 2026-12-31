"""Gunicorn's logger, with request addresses cut down. Set in gunicorn.conf.py."""

from gunicorn.glogging import Logger

from comfy_chatbot.privacy import loggable_path


class PrivateLogger(Logger):
    def atoms(self, resp, req, environ, request_time):
        atoms = super().atoms(resp, req, environ, request_time)
        atoms["r"] = " ".join([environ["REQUEST_METHOD"], loggable_path(environ["RAW_URI"]),
                               environ["SERVER_PROTOCOL"]])
        return atoms

    def exception(self, msg, *args, **kwargs):
        # "Error handling request %s", with the address
        args = [loggable_path(a) if isinstance(a, str) and a.startswith("/") else a for a in args]
        super().exception(msg, *args, **kwargs)
