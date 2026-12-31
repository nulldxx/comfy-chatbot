"""The LLM request for /sequence and /video-sequence keeps the whole master prompt."""

import unittest
from unittest.mock import MagicMock

from comfy_chatbot import prompt_writer
from comfy_chatbot.llm_client import Llm


class TestSequenceFidelity(unittest.TestCase):
    def _request(self, generate, master, count=15):
        ask = MagicMock(return_value='{"prompts": ["x", {"prompt": "x"}]}')
        generate(master, count, llm=Llm("m", ask))
        _, user, max_tokens = ask.call_args.args
        return user, max_tokens

    def test_long_master_is_sent_whole_with_a_bigger_reply_limit(self):
        master = "a red brass-buttoned coat, " * 300
        for generate in (prompt_writer.generate_prompt_sequence, prompt_writer.generate_video_prompt_sequence):
            with self.subTest(generate=generate.__name__):
                text, limit = self._request(generate, master)
                _, short_limit = self._request(generate, "a cat")
                self.assertIn(master, text)
                self.assertIn(prompt_writer._KEEP_EVERY_DETAIL, text)
                self.assertGreaterEqual(limit - short_limit, 15 * (len(master) // 4))

    def test_every_generator_asks_for_xml_to_be_expanded(self):
        reply = '{"prompts": ["x", {"prompt": "x", "description": "x"}]}'
        for generate, extra in ((prompt_writer.generate_prompt_sequence, ()),
                                (prompt_writer.generate_video_prompt_sequence, ()),
                                (prompt_writer.generate_video_story, (5,))):
            with self.subTest(generate=generate.__name__):
                ask = MagicMock(return_value=reply)
                generate("<prompt><hair>red</hair></prompt>", 1, *extra, llm=Llm("m", ask))
                text = ask.call_args.args[1]
                self.assertIn(prompt_writer._EXPAND_XML, text)
                # Asking for any <...> tag to be copied is what left the XML in.
                self.assertNotIn("any <...> tag", text)


if __name__ == "__main__":
    unittest.main()
