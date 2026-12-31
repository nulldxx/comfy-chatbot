"""Tests for grok.py: the fallback model and cancelling (with the HTTP _chat call mocked)."""
import threading
import unittest
from unittest.mock import patch

from comfy_chatbot import grok
from comfy_chatbot.llm_client import LlmError
from comfy_chatbot.prompt_writer import generate_video_prompt_sequence


class GrokLlmTests(unittest.TestCase):
    def test_falls_back_to_second_model_on_corrupt_first(self):
        good = '{"prompts": [{"prompt": "a cat"}]}'
        with patch.object(grok, "GROK_MODEL", "primary"), \
             patch.object(grok, "GROK_FALLBACK_MODEL", "fallback"), \
             patch.object(grok, "_chat", side_effect=[LlmError("boom"), good]) as mock_chat:
            out = generate_video_prompt_sequence("a cat", 1, llm=grok.as_llm())
        self.assertEqual(out[0]["prompt"], "a cat")
        self.assertEqual(mock_chat.call_count, 2)

    def test_bad_replies_earn_a_third_try_but_api_errors_do_not(self):
        good = '{"prompts": [{"prompt": "a cat"}]}'
        with patch.object(grok, "GROK_MODEL", "primary"), \
             patch.object(grok, "GROK_FALLBACK_MODEL", "fallback"):
            with patch.object(grok, "_chat", side_effect=["no", "no", good]) as mock_chat:
                generate_video_prompt_sequence("a cat", 1, llm=grok.as_llm())
            self.assertEqual([c.kwargs["model"] for c in mock_chat.call_args_list],
                             ["primary", "fallback", "fallback"])
            with patch.object(grok, "_chat", side_effect=LlmError("down")) as mock_chat:
                with self.assertRaisesRegex(LlmError, "down"):
                    generate_video_prompt_sequence("a cat", 1, llm=grok.as_llm())
            self.assertEqual(mock_chat.call_count, 2)

    def test_set_cancel_event_stops_before_calling_grok(self):
        cancel = threading.Event()
        cancel.set()
        with patch.object(grok, "_chat") as mock_chat:
            with self.assertRaises(LlmError):
                generate_video_prompt_sequence("a cat", 1, llm=grok.as_llm(cancel_event=cancel))
        mock_chat.assert_not_called()

    def test_cancel_event_stops_fallback_attempt(self):
        # First model fails; a cancel between attempts must prevent the fallback
        # call rather than firing a second request.
        cancel = threading.Event()

        def boom(*a, **k):
            cancel.set()  # cancelled while the first attempt is in flight
            raise LlmError("boom")

        with patch.object(grok, "GROK_MODEL", "primary"), \
             patch.object(grok, "GROK_FALLBACK_MODEL", "fallback"), \
             patch.object(grok, "_chat", side_effect=boom) as mock_chat:
            with self.assertRaises(LlmError):
                generate_video_prompt_sequence("a cat", 1, llm=grok.as_llm(cancel_event=cancel))
        self.assertEqual(mock_chat.call_count, 1)


if __name__ == "__main__":
    unittest.main()
