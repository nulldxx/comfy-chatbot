"""Tests for /api/llm, /api/llm-chat and /api/llm-models. See ADR/basalt-llm.md."""

import json
import threading
import time
import unittest
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

from comfy_chatbot import basalt, gpu_engine
from comfy_chatbot import generation_service as gs
from comfy_chatbot.app import app

TURNS = [{"role": "user", "content": "I'm Ann"},
         {"role": "assistant", "content": 'Hi "Ann"'},
         {"role": "user", "content": "who am I?\n<d>"}]
SYSTEM = {"role": "system", "content": "You are a pirate"}


class RouteTests(unittest.TestCase):
    def setUp(self):
        app.testing = True
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True

    def _post(self, url, chat, **body):
        """Post to a route with Basalt answering ``chat``; (chat's call, events, job)."""
        with patch.object(gpu_engine, "llm_session", return_value=nullcontext()) as session, \
                patch.object(basalt, "list_models", return_value={"default": "first"}), \
                patch.object(basalt, "chat", side_effect=chat) as call:
            resp = self.client.post(url, json={"server": "box:1", **body})
            self.assertEqual(resp.status_code, 200)
            job = gs.jobs[resp.get_json()["job_id"]]
            deadline = time.time() + 5
            while job["status"] not in gs.TERMINAL_STATUSES and time.time() < deadline:
                time.sleep(0.01)
        self.assertEqual(session.call_args.args[0], "box")
        return call.call_args.args, [json.loads(m) for m in job["channel"].snapshot()], job

    def test_a_turn_sends_everything_and_returns_what_it_added(self):
        args, events, job = self._post("/api/llm-chat", ["Ann"], messages=TURNS,
                                       system=" You are a pirate ", model="Qwen3.8-27B")
        self.assertEqual(args[:3], ("box", "Qwen3.8-27B", [SYSTEM, *TURNS]))
        self.assertEqual(events[-1], {"type": "done", "text": "Ann", "messages": [
            {"role": "assistant", "content": "Ann"}]})
        self.assertEqual(job["kind"], "text")           # /jobs leaves these out

    def test_no_system_prompt_and_no_model(self):
        args, _, _ = self._post("/api/llm-chat", ["ok"], messages=TURNS)
        self.assertEqual(args[:3], ("box", "first", TURNS))

    def test_failure_and_cancel(self):
        _, events, _ = self._post("/api/llm-chat", basalt.BasaltError("boom"), messages=TURNS)
        self.assertEqual(events[-1], {"type": "error", "message": "boom"})
        _, _, job = self._post("/api/llm-chat", gs.JobCancelled(), messages=TURNS)
        self.assertEqual(job["status"], "cancelled")

    def test_a_question_goes_as_typed(self):
        args, events, _ = self._post("/api/llm", ["hi"], prompt="what is <lora:x:1>?", model="m")
        self.assertEqual(args[1:3], ("m", [{"role": "user", "content": "what is <lora:x:1>?"}]))
        self.assertEqual(events[-1]["text"], "hi")

    def test_a_question_about_an_image(self):
        with patch("comfy_chatbot.routes.parsers.resolve_input_image",
                   return_value=("a.png", Path("/g/a.png"))), \
                patch.object(basalt, "user_message", return_value={"role": "user"}) as message:
            args, _, _ = self._post("/api/llm", ["a cat"], prompt="what?", image="/images/a.png")
        message.assert_called_once_with("what?", Path("/g/a.png"))
        self.assertEqual(args[2], [{"role": "user"}])

    def test_models_are_listed_from_the_servers_host(self):
        listing = {"models": ["m"], "default": "m", "running": False}
        with patch.object(basalt, "list_models", return_value=listing) as models:
            resp = self.client.get("/api/llm-models", query_string={"server": "box:1"})
        self.assertEqual(resp.get_json(), listing)
        models.assert_called_once_with("box")


class BusyJobTests(unittest.TestCase):
    def test_only_other_unfinished_comfyui_jobs_on_the_host_count(self):
        def job(server, status="running"):
            return {"server": server, "status": status, "kind": "image", "summary": server,
                    "cancel": threading.Event()}
        jobs = {"me": job("box:1"), "old": job("box:1", "done"), "far": job("other:1"),
                "text": job(None)}
        with patch.object(gs, "jobs", jobs):
            self.assertIsNone(gs.busy_job_on("box", exclude="me"))
            self.assertEqual(gs.busy_job_on("box"), "box:1")


if __name__ == "__main__":
    unittest.main()
