"""The Grok request for /sequence and /video-sequence keeps the whole master prompt."""

import unittest
from unittest.mock import patch

from comfy_chatbot import grok


class TestSequenceFidelity(unittest.TestCase):
    def _request(self, generate, master, count=15):
        with patch.object(grok, "_chat", return_value='{"prompts": ["x", {"prompt": "x"}]}') as chat:
            generate(master, count)
        return chat.call_args.args[0][1]["content"], chat.call_args.kwargs["max_tokens"]

    def test_long_master_is_sent_whole_with_a_bigger_reply_limit(self):
        master = "a red brass-buttoned coat, " * 300
        for generate in (grok.generate_prompt_sequence, grok.generate_video_prompt_sequence):
            with self.subTest(generate=generate.__name__):
                text, limit = self._request(generate, master)
                _, short_limit = self._request(generate, "a cat")
                self.assertIn(master, text)
                self.assertIn(grok._KEEP_EVERY_DETAIL, text)
                self.assertGreaterEqual(limit - short_limit, 15 * (len(master) // 4))


if __name__ == "__main__":
    unittest.main()
