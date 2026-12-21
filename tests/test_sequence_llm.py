"""Tests for the LLM picked with /llm: a local model, run through an llm/ workflow, writing the
prompts Grok otherwise would. See ADR/sequence-llm.md and ADR/llm-picker.md."""

import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import requests

from comfy_chatbot import ComfyServer as comfy_server
from comfy_chatbot import generation_pipeline as gp
from comfy_chatbot import generation_service as gs
from comfy_chatbot import grok, image_store, profanity
from comfy_chatbot.app import app
from comfy_chatbot.grok import GrokError, LocalLlm
from tests.workflow_kinds import patch_workflow_dir

GOOD = '{"prompts": [{"prompt": "a cat", "description": "leaps", "soundscape": "thud"}]}'
STORY = '{"clips": [{"description": "a bird lands", "soundscape": "wind"}]}'
TEMPLATE = {
    "1": {"class_type": "LoadImage", "inputs": {"image": "<INPUT_IMAGE>"}},
    "2": {"class_type": "LocalGGUFGenerate", "inputs": {
        "model": "default:1", "system_prompt": "Be nice.", "prompt": "<PROMPT>",
        "max_tokens": 8192, "seed": 1, "image": ["1", 0]}},
    "3": {"class_type": "ShowText", "inputs": {"text": ["2", 0]}},
}


class OverrideTests(unittest.TestCase):
    def _node(self, template=TEMPLATE, **fields):
        request = gs.llm_request('say "hi"\n<d>', "box:1", "unix", "wf", **fields)
        mapping, server = {"PROMPT": request.prompt}, MagicMock()
        text = json.dumps(template)
        plan = gp.upload_inputs(request, text, mapping, server, lambda *a, **k: None)
        workflow, _ = gp.edit_graph(text, mapping, plan, request, None, server,
                                    lambda *a, **k: None)
        return workflow["2"]["inputs"]

    def test_model_system_prompt_and_tokens(self):
        node = self._node(llm_model="qwen:7b", llm_system_prompt="JSON only", llm_min_tokens=20000)
        self.assertEqual((node["model"], node["system_prompt"], node["max_tokens"]),
                         ("qwen:7b", "JSON only", 20000))

    def test_tokens_are_never_lowered(self):
        self.assertEqual(self._node(llm_model="m", llm_min_tokens=10)["max_tokens"], 8192)

    def test_without_a_model_the_template_is_kept(self):
        node = self._node()
        self.assertEqual((node["model"], node["system_prompt"]), ("default:1", "Be nice."))

    def test_a_workflow_with_no_model_input_fails(self):
        template = {"2": {"class_type": "X", "inputs": {"prompt": "<PROMPT>"}}}
        with self.assertRaisesRegex(ValueError, "qwen:7b"):
            self._node(template, llm_model="qwen:7b")


class LocalGeneratorTests(unittest.TestCase):
    def setUp(self):
        p = patch.object(grok, "_chat")
        self.chat = p.start()
        self.addCleanup(p.stop)

    def test_every_generator_asks_the_local_model_only(self):
        for generate, args, reply in (
                (grok.generate_prompt_sequence, ("x", 1), '{"prompts": ["a cat"]}'),
                (grok.generate_video_prompt_sequence, ("x", 1), GOOD),
                (grok.generate_video_story, ("x", 1, 5), STORY)):
            ask = MagicMock(return_value=reply)
            self.assertEqual(len(generate(*args, llm=LocalLlm("m", ask))), 1)
            system, user, max_tokens = ask.call_args.args
            self.assertIn("valid JSON", system)
            self.assertIn("Master prompt: x", user)
            self.assertGreater(max_tokens, 1024)
        self.chat.assert_not_called()

    def test_retries_once_and_ignores_thinking(self):
        ask = MagicMock(side_effect=["Sure!", "<think>{maybe}</think>\n```json\n" + GOOD + "\n```"])
        out = grok.generate_video_prompt_sequence("x", 1, llm=LocalLlm("m", ask))
        self.assertEqual(out[0]["prompt"], "a cat")

    def test_gives_up_naming_the_model_without_asking_grok(self):
        ask = MagicMock(return_value="no")
        with self.assertRaisesRegex(GrokError, "qwen:7b"):
            grok.generate_prompt_sequence("x", 1, llm=LocalLlm("qwen:7b", ask))
        self.assertEqual(ask.call_count, 2)
        self.chat.assert_not_called()

    def test_a_failure_to_run_is_not_retried(self):
        ask = MagicMock(side_effect=ValueError("model not found"))
        with self.assertRaisesRegex(ValueError, "model not found"):
            grok.generate_prompt_sequence("x", 1, llm=LocalLlm("m", ask))
        self.assertEqual(ask.call_count, 1)
        self.chat.assert_not_called()


class RunTests(unittest.TestCase):
    """run_sequence_run with a local model."""

    LLM = {"model": "qwen:7b", "workflow": "wf"}

    def _run(self, core):
        job_id = "seq-llm"
        channel = gs._JobChannel()
        gs.jobs[job_id] = {"channel": channel, "cancel": threading.Event(),
                           "retry": threading.Event(), "session": None, "server": None,
                           "recording_name": "r", "kind": "sequence-run"}
        self.addCleanup(gs.jobs.pop, job_id, None)
        settings = {"server": "box:1", "server_os": "unix", "workflow": "t2i"}
        with patch.object(gs, "_run_generation_core", side_effect=core) as run, \
                patch.object(gs, "append_session_image"), \
                patch.object(grok, "_chat") as chat:
            gs.run_sequence_run(job_id, "x", 1, [], True, settings, llm=self.LLM)
        chat.assert_not_called()
        return run, [json.loads(m) for m in channel.snapshot()], gs.jobs[job_id]["status"]

    def test_writes_the_shots_then_renders_them(self):
        def core(_job, channel, _cancel, request, collect=None, **_):
            channel.send(json.dumps({"type": "progress", "message": "noise"}))
            return GOOD if collect else ["/images/a.png"]
        run, events, status = self._run(core)
        self.assertEqual(status, "done")
        request = run.call_args_list[0].args[3]
        self.assertEqual((request.llm_model, request.server_address, request.workflow_name),
                         ("qwen:7b", "box:1", "wf"))
        self.assertEqual(events[0]["message"], "Asking qwen:7b for 1 shot(s)…")
        # The LLM workflow's own progress stays out of the run's status line.
        self.assertEqual(events[1]["type"], "prompts")

    def test_cancel_and_failure(self):
        self.assertEqual(self._run(gs.JobCancelled())[2], "cancelled")
        _, events, status = self._run(ValueError("model not found"))
        self.assertEqual((status, events[-1]["message"]), ("error", "model not found"))


class ModelListTests(unittest.TestCase):
    def setUp(self):
        app.testing = True
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        (self.dir / "qwen.json").write_text(json.dumps(TEMPLATE))
        get = patch.object(comfy_server.requests, "get")
        for p in (patch_workflow_dir("llm", self.dir), get):
            started = p.start()
            self.addCleanup(p.stop)
        self.get = started

    def _models(self, spec=None, **query):
        self.get.return_value.json.return_value = {
            "LocalGGUFGenerate": {"input": {"required": {"model": spec}}}} if spec else {}
        return self.client.get("/api/llm-models", query_string={"workflow": "qwen", **query})

    def test_both_ways_a_node_declares_its_choices(self):
        for spec in ([["a:1", "b:2"], {"default": "a:1"}], ["COMBO", {"options": ["a:1", "b:2"]}]):
            self.assertEqual(self._models(spec, server="box:1").get_json(),
                             {"models": ["a:1", "b:2"], "default": "default:1"})
        self.assertEqual(self.get.call_args.args[0],
                         "http://box:1/object_info/LocalGGUFGenerate")

    def test_an_unknown_node_or_a_free_text_model_lists_nothing(self):
        for spec in (None, ["STRING", {}]):
            self.assertEqual(self._models(spec).get_json()["models"], [])

    def test_an_unreachable_server_is_502(self):
        self.get.side_effect = requests.exceptions.ConnectionError("no")
        resp = self._models(server="box:1")
        self.assertEqual(resp.status_code, 502)
        self.assertIn("box:1", resp.get_json()["error"])

    def test_a_workflow_with_no_model_to_change_is_400(self):
        (self.dir / "fixed.json").write_text(
            json.dumps({"2": {"class_type": "X", "inputs": {"prompt": "<PROMPT>"}}}))
        (self.dir / "broken.json").write_text("{")
        for name in ("fixed", "broken", "missing"):
            self.assertEqual(self._models(workflow=name).status_code, 400, name)


class RouteTests(unittest.TestCase):
    def setUp(self):
        app.testing = True
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        (Path(tmp.name) / "qwen.json").write_text("{}")
        for p in (patch_workflow_dir("llm", Path(tmp.name)),
                  patch.object(image_store, "require_output_storage")):
            p.start()
            self.addCleanup(p.stop)

    def _sequence(self, **body):
        with patch.object(gs, "start_sequence_run_job", return_value="j") as start:
            resp = self.client.post("/api/sequence-run", json={
                "prompt": "pets", "recordingName": "r", **body})
        return resp, start

    def test_sequence_run_passes_the_choice_on(self):
        _, start = self._sequence(llm={"model": "qwen2.5-coder:7b", "workflow": "qwen"})
        self.assertEqual(start.call_args.kwargs["llm"],
                         {"model": "qwen2.5-coder:7b", "workflow": "qwen"})

    def test_grok_is_the_default(self):
        for body in ({}, {"llm": None}, {"llm": {}}, {"llm": {"model": "Grok"}}):
            _, start = self._sequence(**body)
            self.assertIsNone(start.call_args.kwargs["llm"])

    def test_bad_choices_are_400(self):
        for llm in ("qwen", {"model": 3}, {"model": "a\nb"}, {"model": "x" * 201},
                    {"model": "m", "workflow": "nope"}):
            resp, start = self._sequence(llm=llm)
            self.assertEqual(resp.status_code, 400, llm)
            start.assert_not_called()

    def test_word_filter_skips_a_local_model(self):
        # A local model never ships the master prompt off the box, so
        # PROFANITY_FILTER only guards a Grok run.
        profanity.configure("pets")
        self.addCleanup(profanity.configure, "")
        resp, start = self._sequence(llm={"model": "m"})
        self.assertEqual(resp.status_code, 200)
        start.assert_called_once()

    def test_word_filter_still_blocks_a_grok_run(self):
        profanity.configure("pets")
        self.addCleanup(profanity.configure, "")
        resp, start = self._sequence()
        self.assertEqual(resp.status_code, 400)
        self.assertIn("pets", resp.get_json()["error"])
        start.assert_not_called()

    def test_video_story_runs_under_its_own_job(self):
        def core(job_id, _channel, _cancel, request, collect=None):
            self.assertEqual(gs.jobs[job_id]["server"], "box:1")
            self.assertEqual((request.llm_model, request.server_address), ("qwen:7b", "box:1"))
            return STORY
        with patch.object(gs, "_run_generation_core", side_effect=core), \
                patch.object(grok, "_chat") as chat:
            job_id = self.client.post("/api/video-story", json={
                "prompt": "a story", "count": 1, "server": "box:1",
                "llm": {"model": "qwen:7b"}}).get_json()["job_id"]
            self.addCleanup(gs.jobs.pop, job_id, None)
            index, events = 0, []
            while not events or events[-1]["type"] not in ("done", "error"):
                events = [json.loads(m) for m in gs.jobs[job_id]["channel"].snapshot()]
                index += 1
                self.assertLess(index, 500)
                threading.Event().wait(0.01)
        chat.assert_not_called()
        self.assertEqual(events[0]["message"], "Asking qwen:7b for a 1-clip story…")
        self.assertEqual(events[-1]["items"][0]["description"], "a bird lands")

    def test_llm_route_takes_the_model(self):
        with patch.object(gs, "start_generation_job", return_value="j") as start:
            for body, want in (({"model": "qwen:7b"}, "qwen:7b"), ({}, None)):
                self.client.post("/api/llm", json={"prompt": "hi", **body})
                self.assertEqual(start.call_args.args[0].llm_model, want)


if __name__ == "__main__":
    unittest.main()
