"""Tests for prompt_writer.py: the /video-sequence reply parsing and request."""
import os
import sys
import unittest
from unittest.mock import MagicMock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot.llm_client import Llm, LlmError
from comfy_chatbot.prompt_writer import _parse_video_prompts, generate_video_prompt_sequence


def _shot(prompt, description="", soundscape="", music="N/A"):
    return {"prompt": prompt, "description": description, "soundscape": soundscape, "music": music}


class ParseVideoPromptsTests(unittest.TestCase):
    def test_full_objects(self):
        content = (
            '{"prompts": ['
            '{"prompt": "a cat", "description": "it leaps", "soundscape": "a thud"},'
            '{"prompt": "a dog", "description": "it runs", "soundscape": "panting"}'
            ']}'
        )
        out = _parse_video_prompts(content)
        self.assertEqual(out, [
            _shot("a cat", "it leaps", "a thud"),
            _shot("a dog", "it runs", "panting"),
        ])

    def test_music_is_always_na(self):
        # Score is left to the user: any music the model volunteers is ignored.
        content = '{"music": "Low strings.", "prompts": [{"prompt": "a", "music": "Drums."}, {"prompt": "b"}]}'
        self.assertEqual([s["music"] for s in _parse_video_prompts(content)], ["N/A", "N/A"])

    def test_missing_description_and_soundscape_default_to_empty(self):
        self.assertEqual(_parse_video_prompts('{"prompts": [{"prompt": "a lone cat"}]}'), [_shot("a lone cat")])

    def test_non_string_fields_default(self):
        out = _parse_video_prompts('{"music": 3, "prompts": [{"prompt": "x", "description": 5, "soundscape": null}]}')
        self.assertEqual(out, [_shot("x")])

    def test_strips_whitespace(self):
        content = '{"prompts": [{"prompt": "  a cat  ", "description": " leaps ", "soundscape": " thud "}]}'
        self.assertEqual(_parse_video_prompts(content), [_shot("a cat", "leaps", "thud")])

    def test_items_without_prompt_are_skipped(self):
        content = '{"prompts": ["a string", {"description": "x"}, {"prompt": "", "description": "y"}, {"prompt": "ok"}]}'
        self.assertEqual(_parse_video_prompts(content), [_shot("ok")])

    def test_wrapped_in_stray_text(self):
        content = 'Sure! {"prompts": [{"prompt": "a cat"}]} hope that helps'
        self.assertEqual(_parse_video_prompts(content)[0]["prompt"], "a cat")

    def test_empty_list_raises(self):
        with self.assertRaises(LlmError):
            _parse_video_prompts('{"prompts": []}')

    def test_no_json_raises(self):
        with self.assertRaises(LlmError):
            _parse_video_prompts('I cannot help with that.')

    def test_invalid_json_raises(self):
        with self.assertRaises(LlmError):
            _parse_video_prompts('{"prompts": [bogus]}')

    def test_leaked_special_token_raises(self):
        with self.assertRaises(LlmError):
            _parse_video_prompts('{"prompts": [{"prompt": "a cat<|eos|>"}]}')


class GenerateVideoPromptSequenceTests(unittest.TestCase):
    def test_returns_parsed_objects(self):
        reply = '{"music": "N/A", "prompts": [{"prompt": "a cat", "description": "leaps", "soundscape": "thud"}]}'
        ask = MagicMock(return_value=reply)
        out = generate_video_prompt_sequence("a cat", 1, llm=Llm("m", ask))
        self.assertEqual(out, [_shot("a cat", "leaps", "thud")])
        ask.assert_called_once()

    def test_request_asks_for_the_h3_fields(self):
        reply = '{"prompts": [{"prompt": "a cat"}]}'
        ask = MagicMock(return_value=reply)
        generate_video_prompt_sequence("a busker on a bridge", 3, llm=Llm("m", ask))
        user = ask.call_args.args[1]
        self.assertIn("a busker on a bridge", user)
        self.assertIn("exactly 3", user)
        for needle in ('"description"', '"soundscape"', "<d>[English]", "(S1)",
                       "off-screen voiceover", "what happens next", "NEVER describe their appearance",
                       "ALWAYS describe how people sound", "British accent",
                       "Treat a nationality or place of origin as a voice detail"):
            self.assertIn(needle, user)
        self.assertNotIn('"action"', user)
        # The score is left to the user, so the model isn't asked for one.
        self.assertNotIn('"music"', user)
        # The old first-frame anchor made descriptions read like image prompts.
        self.assertNotIn("anchor the first frame", user)


if __name__ == "__main__":
    unittest.main()
