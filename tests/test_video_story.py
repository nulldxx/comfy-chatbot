"""Tests for /video-story: prompt_writer.generate_video_story / _parse_video_story and
POST /api/video-story."""
import json
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot import grok, prompt_writer
from comfy_chatbot.llm_client import LlmError
from comfy_chatbot.prompt_writer import _parse_video_story, generate_video_story

from comfy_chatbot import generation_service
from comfy_chatbot import profanity
from comfy_chatbot.app import app


def _reply(obj):
    return json.dumps(obj)


class TestParseVideoStory(unittest.TestCase):
    def test_parses_clips_and_forces_music_na(self):
        out = _parse_video_story(_reply({"clips": [
            {"description": " The man waves. ", "soundscape": "Wind.", "music": "Strings"},
            {"description": "He walks off.", "soundscape": ""},
        ]}))
        self.assertEqual(out, [
            {"description": "The man waves.", "soundscape": "Wind.", "music": "N/A"},
            {"description": "He walks off.", "soundscape": "", "music": "N/A"},
        ])

    def test_drops_items_without_description(self):
        out = _parse_video_story(_reply({"clips": [
            {"description": "", "soundscape": "Rain."},
            "not a dict",
            {"description": "She laughs."},
        ]}))
        self.assertEqual([c["description"] for c in out], ["She laughs."])

    def test_accepts_prompts_key(self):
        out = _parse_video_story(_reply({"prompts": [{"description": "A door opens."}]}))
        self.assertEqual(out[0]["description"], "A door opens.")

    def test_no_usable_clips_raises(self):
        with self.assertRaises(LlmError):
            _parse_video_story(_reply({"clips": [{"soundscape": "x"}]}))
        with self.assertRaises(LlmError):
            _parse_video_story("no json here")


class TestGenerateVideoStory(unittest.TestCase):
    def test_prompt_carries_count_and_clip_seconds(self):
        captured = {}

        def fake_chat(messages, **kw):
            captured["user"] = messages[1]["content"]
            return _reply({"clips": [{"description": "x", "soundscape": "y"}]})

        with patch.object(grok, "_chat", side_effect=fake_chat):
            out = generate_video_story("two friends hiking", 4, 6.5, llm=grok.as_llm())
        self.assertEqual(len(out), 1)
        self.assertIn("exactly 4 consecutive video clips", captured["user"])
        self.assertIn("about 6.5 seconds", captured["user"])
        self.assertIn("two friends hiking", captured["user"])

    def test_prompt_asks_for_character_summary_and_voice(self):
        captured = {}

        def fake_chat(messages, **kw):
            captured["user"] = messages[1]["content"]
            return _reply({"clips": [{"description": "x"}]})

        with patch.object(grok, "_chat", side_effect=fake_chat):
            generate_video_story("a man with a British accent", 3, 5, llm=grok.as_llm())
        user = captured["user"]
        # Each clip opens with a one-sentence character summary, kept consistent...
        self.assertIn("OPEN with exactly one sentence summarising how the characters look", user)
        self.assertIn("SAME wording in every clip", user)
        # ...but never describes the scene...
        self.assertIn("NEVER describe the scene", user)
        # ...and carries every voice detail (accent etc.) on every line.
        self.assertIn("ALWAYS describe how people sound", user)
        self.assertIn("British accent (S1)", user)
        self.assertIn("Treat a nationality or place of origin as a voice detail", user)

    def test_whole_seconds_formatted_without_decimal(self):
        captured = {}

        def fake_chat(messages, **kw):
            captured["user"] = messages[1]["content"]
            return _reply({"clips": [{"description": "x"}]})

        with patch.object(grok, "_chat", side_effect=fake_chat):
            generate_video_story("m", 2, 5.0, llm=grok.as_llm())
        self.assertIn("about 5 seconds", captured["user"])

    def test_falls_back_to_second_model(self):
        calls = []

        def fake_chat(messages, model=None, **kw):
            calls.append(model)
            if len(calls) == 1:
                return "garbage"
            return _reply({"clips": [{"description": "ok"}]})

        with patch.object(grok, "GROK_MODEL", "a"), \
                patch.object(grok, "GROK_FALLBACK_MODEL", "b"), \
                patch.object(grok, "_chat", side_effect=fake_chat):
            out = generate_video_story("m", 1, 5, llm=grok.as_llm())
        self.assertEqual(calls, ["a", "b"])
        self.assertEqual(out[0]["description"], "ok")


class TestVideoStoryEndpoint(unittest.TestCase):
    def setUp(self):
        app.testing = True
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True

    def _post(self, body):
        return self.client.post("/api/video-story", json=body)

    def test_missing_prompt_is_400(self):
        r = self._post({"count": 3})
        self.assertEqual(r.status_code, 400)

    def test_clip_seconds_out_of_range_is_400(self):
        for bad in (0, 0.1, 61, "abc"):
            r = self._post({"prompt": "a story", "clip_seconds": bad})
            self.assertEqual(r.status_code, 400, bad)

    def test_job_returns_items(self):
        captured = {}

        def fake_start(fn, kind="task", summary=None):
            captured["fn"] = fn
            captured["summary"] = summary
            return "job-1"

        items = [{"description": "d", "soundscape": "s", "music": "N/A"}]
        with patch.object(generation_service, "start_background_job", side_effect=fake_start), \
                patch.object(prompt_writer, "generate_video_story", return_value=items) as gen:
            r = self._post({"prompt": "a story", "count": 3, "clip_seconds": 4,
                            "llm": {"model": "grok"}})
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.get_json(), {"job_id": "job-1"})
            result = captured["fn"](lambda msg: None, "job-1")
        gen.assert_called_once()
        self.assertEqual(gen.call_args.args, ("a story", 3, 4.0))
        self.assertEqual(gen.call_args.kwargs["llm"].name, "Grok")
        self.assertEqual(result["items"], items)
        self.assertEqual(result["clip_seconds"], 4.0)
        self.assertTrue(captured["summary"].startswith("Video story: "))

    def test_sequence_replacements_applied(self):
        captured = {}

        def fake_start(fn, kind="task", summary=None):
            captured["fn"] = fn
            return "job-1"

        items = [{"description": "A bird flies; the bird lands",
                  "soundscape": "Bird song", "music": "N/A"}]
        with patch.object(generation_service, "start_background_job", side_effect=fake_start), \
                patch.object(prompt_writer, "generate_video_story", return_value=items):
            r = self._post({"prompt": "a story", "count": 1, "clip_seconds": 4,
                            "replacements": [["bird", "dog"]]})
            self.assertEqual(r.status_code, 200)
            result = captured["fn"](lambda msg: None, "job-1")
        self.assertEqual(result["items"][0]["description"], "A dog flies; the dog lands")
        self.assertEqual(result["items"][0]["soundscape"], "Dog song")
        self.assertEqual(result["items"][0]["music"], "N/A")

    def test_profanity_in_master_prompt_returns_400(self):
        # The master prompt is posted verbatim to Grok, so PROFANITY_FILTER guards it
        # here exactly as it does for /sequence and /video-sequence.
        profanity.configure("damn,blast")
        try:
            # A return value, so a regression fails the assertions below rather
            # than erroring on an unserialisable MagicMock job id.
            with patch.object(generation_service, "start_background_job",
                              return_value="job-1") as start, \
                    patch.object(prompt_writer, "generate_video_story") as gen:
                r = self._post({"prompt": "a damn story", "count": 3, "llm": {"model": "grok"}})
        finally:
            profanity.configure("")
        self.assertEqual(r.status_code, 400)
        self.assertIn("damn", r.get_json()["error"])
        start.assert_not_called()
        gen.assert_not_called()

    def test_profanity_skipped_for_a_local_model(self):
        # a local model keeps the master prompt on the box, so the filter is
        # Grok's alone.
        profanity.configure("damn,blast")
        try:
            with patch.object(generation_service, "start_background_job",
                              return_value="job-1") as start:
                r = self._post({"prompt": "a damn story", "count": 3,
                                "llm": {"model": "qwen:7b"}})
        finally:
            profanity.configure("")
        self.assertEqual(r.status_code, 200)
        start.assert_called_once()

    def test_clean_prompt_passes_the_filter(self):
        profanity.configure("damn,blast")
        try:
            with patch.object(generation_service, "start_background_job",
                              return_value="job-1") as start:
                r = self._post({"prompt": "a story", "count": 3})
        finally:
            profanity.configure("")
        self.assertEqual(r.status_code, 200)
        start.assert_called_once()


if __name__ == "__main__":
    unittest.main()
