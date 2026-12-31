"""Tests for who writes sequence and story prompts: a Basalt model, or Grok if it is named.
See ADR/deprecate-grok.md and ADR/sequence-llm.md."""

import json
import threading
import unittest
from unittest.mock import MagicMock, patch

import requests

from comfy_chatbot import generation_service as gs
from comfy_chatbot import grok, image_store, profanity, prompt_writer
from comfy_chatbot.app import app
from comfy_chatbot.llm_client import BadReplyError, Llm

GOOD = '{"prompts": [{"prompt": "a cat", "description": "leaps", "soundscape": "thud"}]}'
STORY = '{"clips": [{"description": "a bird lands", "soundscape": "wind"}]}'

class LocalGeneratorTests(unittest.TestCase):
    def setUp(self):
        p = patch.object(grok, "_chat")
        self.chat = p.start()
        self.addCleanup(p.stop)

    def test_every_generator_asks_the_local_model_only(self):
        for generate, args, reply in (
                (prompt_writer.generate_prompt_sequence, ("x", 1), '{"prompts": ["a cat"]}'),
                (prompt_writer.generate_video_prompt_sequence, ("x", 1), GOOD),
                (prompt_writer.generate_video_story, ("x", 1, 5), STORY)):
            ask = MagicMock(return_value=reply)
            self.assertEqual(len(generate(*args, llm=Llm("m", ask))), 1)
            system, user, max_tokens = ask.call_args.args
            self.assertIn("valid JSON", system)
            self.assertIn("Master prompt: x", user)
            self.assertGreater(max_tokens, 1024)
        self.chat.assert_not_called()

    def test_third_try_can_succeed_and_thinking_is_ignored(self):
        ask = MagicMock(side_effect=[
            "Sure!", '{"prompts": [', "<think>{maybe}</think>\n```json\n" + GOOD + "\n```"])
        notify = MagicMock()
        out = prompt_writer.generate_video_prompt_sequence("x", 1, llm=Llm("m", ask, notify))
        self.assertEqual(out[0]["prompt"], "a cat")
        self.assertEqual([c.args[0] for c in notify.call_args_list], [
            "m's reply wasn't usable — asking again (2/3)…",
            "m's reply wasn't usable — asking again (3/3)…"])

    def test_json_without_a_list_is_retried(self):
        for generate, args, reply in (
                (prompt_writer.generate_prompt_sequence, ("x", 1), '{"prompts": ["a cat"]}'),
                (prompt_writer.generate_video_prompt_sequence, ("x", 1), GOOD),
                (prompt_writer.generate_video_story, ("x", 1, 5), STORY)):
            ask = MagicMock(side_effect=['{"prompts": null}', reply])
            self.assertEqual(len(generate(*args, llm=Llm("m", ask))), 1)

    def test_gives_up_naming_the_model_without_asking_grok(self):
        last = '{"prompts": ["' + "z" * 1000
        ask = MagicMock(side_effect=["no", "no", last + '"}'])
        with self.assertRaisesRegex(BadReplyError, r"qwen:7b: .*invalid JSON.*after 3 attempts") as caught:
            prompt_writer.generate_prompt_sequence("x", 1, llm=Llm("qwen:7b", ask))
        self.assertEqual(ask.call_count, 3)
        self.assertEqual(caught.exception.reply, last + '"}')
        self.assertNotIn("zzz", str(caught.exception))
        self.chat.assert_not_called()

    def test_a_failure_to_run_is_not_retried(self):
        ask = MagicMock(side_effect=ValueError("model not found"))
        with self.assertRaisesRegex(ValueError, "model not found"):
            prompt_writer.generate_prompt_sequence("x", 1, llm=Llm("m", ask))
        self.assertEqual(ask.call_count, 1)
        self.chat.assert_not_called()


class RunTests(unittest.TestCase):
    """run_sequence_run with a Basalt model."""

    def _run(self, answer, model="qwen:7b"):
        job_id = "seq-llm"
        channel = gs._JobChannel()
        gs.jobs[job_id] = {"channel": channel, "cancel": threading.Event(),
                           "retry": threading.Event(), "session": None, "server": None,
                           "recording_name": "r", "kind": "sequence-run"}
        self.addCleanup(gs.jobs.pop, job_id, None)
        settings = {"server": "box:1", "server_os": "unix", "workflow": "t2i"}
        with patch.object(gs, "ask_basalt", side_effect=answer) as ask, \
                patch.object(gs, "_run_generation_core", return_value=["/images/a.png"]) as run, \
                patch.object(gs, "append_session_image"), \
                patch.object(grok, "_chat") as chat:
            gs.run_sequence_run(job_id, "x", 1, [], True, settings, llm={"model": model})
        chat.assert_not_called()
        self.run_core = run
        return ask, [json.loads(m) for m in channel.snapshot()], gs.jobs[job_id]["status"]

    def test_writes_the_shots_then_renders_them(self):
        def answer(*_args, on_progress):
            on_progress("Thinking…")
            return GOOD
        ask, events, status = self._run(answer)
        self.assertEqual(status, "done")
        self.assertEqual(ask.call_args.args[:3], ("seq-llm", "box:1", "qwen:7b"))
        self.assertEqual([m["role"] for m in ask.call_args.args[3]], ["system", "user"])
        self.run_core.assert_called_once()
        self.assertEqual(events[0]["message"], "Asking qwen:7b for 1 shot(s)…")
        # The model's own progress stays out of the run's status line.
        self.assertEqual(events[1]["type"], "prompts")

    def test_with_nothing_picked_basalts_default_writes_them(self):
        with patch.object(gs.basalt, "expected_default", return_value="gemma4-x"):
            ask, events, status = self._run([GOOD], model=None)
        self.assertEqual(status, "done")
        self.assertIsNone(ask.call_args.args[2])
        self.assertEqual(events[0]["message"], "Asking gemma4-x for 1 shot(s)…")

    def test_cancel_and_failure(self):
        self.assertEqual(self._run(gs.JobCancelled())[2], "cancelled")
        _, events, status = self._run(ValueError("model not found"))
        self.assertEqual((status, events[-1]["message"]), ("error", "model not found"))
        self.assertNotIn("reply", events[-1])

    def test_an_unusable_reply_is_sent_in_full(self):
        _, events, status = self._run(["no", "no", "bad " * 200])
        self.assertEqual(status, "error")
        self.assertEqual([e["message"] for e in events[1:3]], [
            "qwen:7b's reply wasn't usable — asking again (2/3)…",
            "qwen:7b's reply wasn't usable — asking again (3/3)…"])
        self.assertEqual(events[-1]["reply"], "bad " * 200)
        self.assertNotIn("bad bad", gs.jobs["seq-llm"]["error"])


class GrokRunTests(unittest.TestCase):
    """run_sequence_run with Grok, down to the HTTP session."""

    def _run(self, post):
        job_id = "seq-grok"
        channel = gs._JobChannel()
        self.cancel = threading.Event()
        self.session = MagicMock()
        self.session.post.side_effect = post
        gs.jobs[job_id] = {"channel": channel, "cancel": self.cancel,
                           "retry": threading.Event(), "session": self.session, "server": None,
                           "recording_name": "r", "kind": "sequence-run"}
        self.addCleanup(gs.jobs.pop, job_id, None)
        settings = {"server": "box:1", "server_os": "unix", "workflow": "t2i"}
        with patch.object(grok, "GROK_API_KEY", "k"), \
                patch.object(grok, "GROK_MODEL", "primary"), \
                patch.object(grok, "GROK_FALLBACK_MODEL", "fallback"), \
                patch.object(gs, "ask_basalt") as basalt, \
                patch.object(gs, "_run_generation_core", return_value=["/images/a.png"]), \
                patch.object(gs, "append_session_image"):
            gs.run_sequence_run(job_id, "x", 1, [], False, settings, llm=None)
        basalt.assert_not_called()
        return [json.loads(m) for m in channel.snapshot()], gs.jobs[job_id]["status"]

    def test_cancelling_a_request_in_flight_cancels_the_run(self):
        def post(*_args, **_kwargs):
            self.cancel.set()  # /api/cancel sets this, then closes the session
            raise requests.ConnectionError("session closed")
        _, status = self._run(post)
        self.assertEqual(status, "cancelled")
        self.assertEqual(self.session.post.call_count, 1)

    def test_the_fallback_model_answers_when_the_primary_is_down(self):
        good = MagicMock(status_code=200)
        good.json.return_value = {"choices": [{"message": {"content": '{"prompts": ["a cat"]}'}}]}
        events, status = self._run([MagicMock(status_code=500, text="down"), good])
        self.assertEqual(status, "done")
        self.assertEqual([c.kwargs["json"]["model"] for c in self.session.post.call_args_list],
                         ["primary", "fallback"])
        self.assertEqual([e["type"] for e in events[:2]], ["progress", "prompts"])
        self.assertEqual(events[0]["message"], "Asking Grok for 1 prompt(s)…")


class RouteTests(unittest.TestCase):
    def setUp(self):
        app.testing = True
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True
        p = patch.object(image_store, "require_output_storage")
        p.start()
        self.addCleanup(p.stop)

    def _sequence(self, **body):
        with patch.object(gs, "start_sequence_run_job", return_value="j") as start:
            resp = self.client.post("/api/sequence-run", json={
                "prompt": "pets", "recordingName": "r", **body})
        return resp, start

    def test_sequence_run_passes_the_choice_on(self):
        # A page loaded before an upgrade still sends a workflow.
        _, start = self._sequence(llm={"model": "Qwen3.8-27B", "workflow": "qwen"})
        self.assertEqual(start.call_args.kwargs["llm"], {"model": "Qwen3.8-27B"})

    def test_basalts_default_is_used_unless_grok_is_named(self):
        for body in ({}, {"llm": None}, {"llm": {}}, {"llm": {"model": ""}}):
            _, start = self._sequence(**body)
            self.assertEqual(start.call_args.kwargs["llm"], {"model": None})
        _, start = self._sequence(llm={"model": "Grok"})
        self.assertIsNone(start.call_args.kwargs["llm"])

    def test_bad_choices_are_400(self):
        for llm in ("qwen", {"model": 3}, {"model": "a\nb"}, {"model": "x" * 201}):
            resp, start = self._sequence(llm=llm)
            self.assertEqual(resp.status_code, 400, llm)
            start.assert_not_called()

    def test_word_filter_skips_a_local_model(self):
        # A local model never ships the master prompt off the box, so
        # PROFANITY_FILTER only guards a Grok run.
        profanity.configure("pets")
        self.addCleanup(profanity.configure, "")
        for body in ({}, {"llm": {"model": "m"}}):
            resp, start = self._sequence(**body)
            self.assertEqual(resp.status_code, 200)
            start.assert_called_once()

    def test_word_filter_still_blocks_a_grok_run(self):
        profanity.configure("pets")
        self.addCleanup(profanity.configure, "")
        resp, start = self._sequence(llm={"model": "grok"})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("pets", resp.get_json()["error"])
        start.assert_not_called()

    def _story(self, reply):
        with patch.object(gs, "ask_basalt", return_value=reply) as ask, \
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
        return job_id, ask, events

    def test_video_story_sends_an_unusable_reply(self):
        _, ask, events = self._story("sorry")
        self.assertEqual(ask.call_count, 3)
        self.assertEqual((events[-1]["type"], events[-1]["reply"]), ("error", "sorry"))

    def test_video_story_runs_under_its_own_job(self):
        job_id, ask, events = self._story(STORY)
        self.assertEqual(ask.call_args.args[:3], (job_id, "box:1", "qwen:7b"))
        self.assertEqual(events[0]["message"], "Asking qwen:7b for a 1-clip story…")
        self.assertEqual(events[-1]["items"][0]["description"], "a bird lands")


if __name__ == "__main__":
    unittest.main()
