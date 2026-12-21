"""Tests for /llm-chat: a conversation with an llm/ workflow. See ADR/llm-chat.md."""

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from comfy_chatbot import ComfyServer as comfy_server
from comfy_chatbot import generation_pipeline as gp
from comfy_chatbot import generation_service as gs
from comfy_chatbot.app import app
from tests.workflow_kinds import patch_workflow_dir

TEMPLATE = {
    "2": {"class_type": "LocalGGUFGenerate", "inputs": {
        "model": "default:1", "system_prompt": "Be nice.", "prompt": "<PROMPT>", "seed": 1}},
    "3": {"class_type": "ShowText", "inputs": {"text": ["2", 0]}},
}
TURNS = [{"role": "user", "content": "I'm Ann"},
         {"role": "assistant", "content": 'Hi "Ann"'},
         {"role": "user", "content": "who am I?\n<d>"}]
SYSTEM = {"role": "system", "content": "You are a pirate"}


class PipelineTests(unittest.TestCase):
    def _node(self, has_input=True, **fields):
        request = gs.llm_request(TURNS[-1]["content"], "box:1", "unix", "wf", **fields)
        mapping, server = {"PROMPT": request.prompt}, MagicMock()
        server.node_has_input.return_value = has_input
        text, quiet = json.dumps(TEMPLATE), lambda *a, **k: None
        plan = gp.upload_inputs(request, text, mapping, server, quiet)
        workflow, _ = gp.edit_graph(text, mapping, plan, request, None, server, quiet)
        self.server = server
        return workflow["2"]["inputs"]

    def test_the_conversation_reaches_the_node(self):
        for model, want in ((None, "default:1"), ("qwen:7b", "qwen:7b")):
            node = self._node(llm_messages=[SYSTEM, *TURNS], llm_model=model)
            self.assertEqual(json.loads(node["messages"]), [SYSTEM, *TURNS])
            self.assertEqual((node["model"], node["prompt"]), (want, TURNS[-1]["content"]))
        self.server.node_has_input.assert_called_once_with("LocalGGUFGenerate", "messages")

    def test_an_outdated_node_fails_rather_than_forgetting(self):
        with self.assertRaisesRegex(ValueError, "update local-gguf-llm"):
            self._node(has_input=False, llm_messages=TURNS)

    def test_a_one_shot_question_needs_no_messages_input(self):
        self.assertNotIn("messages", self._node(has_input=False, llm_model="m"))
        self.server.node_has_input.assert_not_called()


class NodeHasInputTests(unittest.TestCase):
    def test_only_a_yes_is_cached(self):
        server = comfy_server.ComfyServer("node-has-input:1")
        old = {"N": {"input": {"required": {"prompt": ["STRING"]}}}}
        new = {"N": {"input": {"required": {}, "optional": {"messages": ["STRING"]}}}}
        with patch.object(comfy_server.requests, "get") as get:
            get.return_value.json.side_effect = [{}, old, new]
            answers = [server.node_has_input("N", "messages") for _ in range(4)]
        self.assertEqual(answers, [False, False, True, True])


class RouteTests(unittest.TestCase):
    def setUp(self):
        app.testing = True
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        (Path(tmp.name) / "qwen.json").write_text(json.dumps(TEMPLATE))
        p = patch_workflow_dir("llm", Path(tmp.name))
        p.start()
        self.addCleanup(p.stop)

    def _turn(self, core, **body):
        with patch.object(gs, "_run_generation_core", side_effect=core) as run:
            resp = self.client.post("/api/llm-chat", json={
                "messages": TURNS, "workflow": "qwen", "server": "box:1", **body})
            self.assertEqual(resp.status_code, 200)
            job = gs.jobs[resp.get_json()["job_id"]]
            deadline = time.time() + 5
            while job["status"] not in gs.TERMINAL_STATUSES and time.time() < deadline:
                time.sleep(0.01)
        events = [json.loads(m) for m in job["channel"].snapshot()]
        return run.call_args.args[3], events, job

    def test_done_carries_what_the_turn_added(self):
        request, events, job = self._turn(["Ann"], system=" You are a pirate ", model="qwen:7b")
        self.assertEqual(request.llm_messages, [SYSTEM, *TURNS])
        self.assertEqual((request.prompt, request.llm_model, request.server_address),
                         (TURNS[-1]["content"], "qwen:7b", "box:1"))
        self.assertEqual(events[-1], {"type": "done", "text": "Ann", "messages": [
            {"role": "assistant", "content": "Ann"}]})
        self.assertEqual(job["server"], "box:1")        # /api/cancel needs it

    def test_without_a_system_prompt_the_workflows_own_is_left(self):
        self.assertEqual(self._turn(["ok"])[0].llm_messages, TURNS)

    def test_failure_and_cancel(self):
        self.assertEqual(self._turn(ValueError("boom"))[1][-1],
                         {"type": "error", "message": "boom"})
        self.assertEqual(self._turn(gs.JobCancelled())[2]["status"], "cancelled")


if __name__ == "__main__":
    unittest.main()
