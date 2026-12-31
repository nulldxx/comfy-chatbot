"""Tests that names, searches and uploads stay off the unencrypted disk. See ADR/private-logs.md."""

import io
import runpy
import unittest
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from comfy_chatbot.app import app
from comfy_chatbot.privacy import loggable_path


class TestLoggablePath(unittest.TestCase):
    def test_keeps_only_the_fixed_part(self):
        for uri, shown in [
            ("/", "/"),
            ("/health", "/health"),
            ("/api/chats", "/api/chats"),
            ("/api/chats?q=secret", "/api/chats?…"),
            ("/api/chats/secret", "/api/chats/…"),
            ("/api/llm-chats/secret/turn", "/api/llm-chats/…"),
            ("/api/chats/secret?media=1", "/api/chats/…"),
            ("/images/secret.png", "/images/…"),
            ("/archive-file/secret/a.png", "/archive-file/…"),
        ]:
            self.assertEqual(loggable_path(uri), shown)

    def test_no_route_shows_its_arguments(self):
        for rule in app.url_map.iter_rules():
            fixed = rule.rule.split("<")[0]
            if fixed != rule.rule:
                self.assertTrue(loggable_path(fixed + "secret").endswith("/…"), rule.rule)


class TestLogs(unittest.TestCase):
    def test_a_crash_is_logged_without_the_address(self):
        with app.test_request_context("/api/chats/secret"), self.assertLogs(app.logger) as logs:
            app.log_exception((None, None, None))
        self.assertIn("/api/chats/…", logs.output[0])
        self.assertNotIn("secret", logs.output[0])

    def test_gunicorn_lines(self):
        try:
            from gunicorn.config import Config
        except ImportError:
            self.skipTest("gunicorn is not installed")
        from comfy_chatbot.gunicorn_logger import PrivateLogger

        settings = runpy.run_path(str(Path(__file__).parent.parent / "gunicorn.conf.py"))
        cfg = Config()
        for key in ("accesslog", "errorlog", "access_log_format", "logger_class"):
            cfg.set(key, settings[key])
        self.assertIs(cfg.logger_class, PrivateLogger)
        logger = PrivateLogger(cfg)
        environ = {"REQUEST_METHOD": "GET", "RAW_URI": "/api/chats?q=secret", "QUERY_STRING": "q=secret",
                   "PATH_INFO": "/api/chats", "SERVER_PROTOCOL": "HTTP/1.1",
                   "HTTP_REFERER": "http://box/?secret"}
        with patch.object(logger.access_log, "info") as info:
            logger.access(SimpleNamespace(status="200 OK", sent=1, headers=[]),
                          SimpleNamespace(headers=[]), environ, timedelta(0))
        line = info.call_args[0][0] % info.call_args[0][1]
        self.assertIn('"GET /api/chats?… HTTP/1.1" 200', line)
        self.assertNotIn("secret", line)
        with patch.object(logger.error_log, "exception") as exception:
            logger.exception("Error handling request %s", "/api/chats/secret")
        self.assertEqual(exception.call_args[0], ("Error handling request %s", "/api/chats/…"))


class TestUploads(unittest.TestCase):
    def test_a_large_upload_makes_no_temporary_file(self):
        big = b"x" * 2_000_000
        with app.test_request_context("/", method="POST", data={"file": (io.BytesIO(big), "a.mp4")}):
            from flask import request
            with patch("tempfile.TemporaryFile", side_effect=AssertionError), \
                    patch("tempfile.SpooledTemporaryFile", side_effect=AssertionError):
                stream = request.files["file"].stream
            self.assertIsInstance(stream, io.BytesIO)
            self.assertEqual(stream.read(), big)
