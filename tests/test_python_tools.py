"""Tests for the Python tool of LLM chats, against a stand-in for the sandbox. The real one is
checked by test-docker/test-sandbox.sh. See ADR/llm-run-python.md."""

import base64
import json
import socket
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from comfy_chatbot import config, python_tools
from comfy_chatbot.ComfyServer import JobCancelled
from comfy_chatbot.python_tools import PythonError, PythonTools

REPLY = {"output": "4\n", "exit_code": 0, "timed_out": False, "files": [], "skipped": []}


class _Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "python.sock"
        self.cancel, self.seen = threading.Event(), []
        for p in (patch.object(config, "PYTHON_SANDBOX_SOCKET", str(self.path)),
                  patch.object(python_tools, "START_SECONDS", 0.5)):
            p.start()
            self.addCleanup(p.stop)

    def sandbox(self, reply, delay=0.0):
        """Answer one run with ``reply``: a dict, bytes, or a function of the connection."""
        def serve():
            time.sleep(delay)
            with socket.socket(socket.AF_UNIX) as listener:
                listener.bind(str(self.path))
                listener.listen(1)
                listener.settimeout(5)
                connection, _ = listener.accept()
                self.path.unlink()
            with connection, connection.makefile("rb") as f:
                self.seen.append(json.loads(f.readline()))
                if callable(reply):
                    reply(connection)
                else:
                    connection.sendall(reply if isinstance(reply, bytes)
                                       else json.dumps(reply).encode() + b"\n")
        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 5)


class RunTests(_Fixture):
    def test_files_go_both_ways_and_a_restart_is_waited_for(self):
        source = self.path.parent / "in"
        source.write_bytes(b"\x00a")
        self.sandbox({**REPLY, "files": [{"name": "o.csv", "data": "AGI="}]}, delay=0.2)
        result = python_tools.run("2+2", {"a.csv": source}, self.cancel)
        self.assertEqual(result, {"output": "4\n", "failed": False, "timed_out": False,
                                  "files": [("o.csv", b"\x00b")], "skipped": []})
        self.assertEqual(self.seen, [{"code": "2+2", "timeout": 30, "files": [
            {"name": "a.csv", "data": base64.b64encode(b"\x00a").decode()}]}])

    def test_no_sandbox(self):
        with self.assertRaisesRegex(PythonError, "not running"):
            python_tools.run("1", {}, self.cancel)
        self.assertFalse(python_tools._sandbox_lock.locked())

    def test_bad_replies(self):
        for reply, message in ((b"", "too much memory"), (b"[]\n", "properly"), (b"{\n", "properly"),
                               ({**REPLY, "files": [{"name": "a", "data": "*"}]}, "properly"),
                               (b"x" * 5000, "properly")):
            with self.subTest(reply=reply), patch.object(python_tools, "MAX_REPLY_BYTES", 1000):
                self.sandbox(reply)
                with self.assertRaisesRegex(PythonError, message):
                    python_tools.run("1", {}, self.cancel)

    def test_cancelling_hangs_up(self):
        hung_up = threading.Event()

        def wait(connection):
            self.cancel.set()
            connection.settimeout(5)
            if connection.recv(1) == b"":
                hung_up.set()
        self.sandbox(wait)
        with self.assertRaises(JobCancelled):
            python_tools.run("1", {}, self.cancel)
        self.assertTrue(hung_up.wait(5))

    def test_a_wait_for_another_run_can_be_cancelled(self):
        threading.Timer(0.1, self.cancel.set).start()
        with python_tools._sandbox_lock, self.assertRaises(JobCancelled):
            python_tools.run("1", {}, self.cancel)


class ToolTests(_Fixture):
    def setUp(self):
        super().setUp()
        self.tools = PythonTools([], self.cancel, lambda _message: None)

    def call(self, code="1"):
        return self.tools.run("run_python", json.dumps({"code": code}))

    def test_what_the_model_is_told(self):
        for reply, told, error in (
                (REPLY, "4", None),
                ({**REPLY, "output": ""}, "Nothing was printed.", None),
                ({**REPLY, "output": "Oops", "exit_code": 1},
                 "The code ended with an error.\n\nOops", "ended with an error"),
                ({**REPLY, "exit_code": None, "timed_out": True},
                 "The code stopped after 30 seconds.\n\n4", "stopped after 30 seconds")):
            with self.subTest(told=told):
                self.sandbox(reply)
                self.assertEqual(self.call(), told)
                self.assertEqual(self.tools.steps[-1].get("error"), error)

    def test_limits_and_the_card(self):
        self.assertEqual(self.tools.permission("run_python", '{"code": "x = 1"}')["detail"], "x = 1")
        for arguments in ("{}", '{"code": 3}', '{"code": " "}',
                          json.dumps({"code": "x" * 20_001})):
            self.assertIsNone(self.tools.permission("run_python", arguments))
            self.assertIn("Error: ", self.tools.run("run_python", arguments))
        with patch.object(python_tools, "run", side_effect=PythonError("no")) as run:
            results = [self.call() for _ in range(7)]
        self.assertEqual(run.call_count, 6)
        self.assertEqual(results[5:], ["Error: no", "Error: no more runs are allowed for this question"])

    def test_off_unless_set_up(self):
        self.assertTrue(python_tools.available())
        with patch.object(config, "PYTHON_SANDBOX_SOCKET", ""):
            self.assertFalse(python_tools.available())


if __name__ == "__main__":
    unittest.main()
