"""Tests for reading the prompt library in an LLM chat. See ADR/llm-prompt-library.md. That it is
kept apart from the web is tested in test_tool_permissions.py and test_llm_chats.py."""

import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from comfy_chatbot import prompt_store, prompt_tools
from comfy_chatbot.prompt_tools import PromptTools

CASES = Path(__file__).with_name("prompt_resolve_cases.json")
LIBRARY = """<prompts>
  <prompt name="Cottage"><place>A welsh valley</place><hidden disabled="true">SECRET</hidden></prompt>
  <prompt name="Harbour"><place>Boats in a valley &lt;lora:sea:0.8&gt;</place></prompt>
</prompts>"""


class ReadableTests(unittest.TestCase):
    """The client runs the same cases (tests/js/prompt_tree.test.js)."""

    def test_reads_as_the_editor_copies(self):
        for case in json.loads(CASES.read_text()):
            with self.subTest(case["case"]):
                prompt_store.validate(case["xml"])
                self.assertEqual([text for _, text in prompt_store.readable(case["xml"])], case["readable"])

    def test_a_prompt_that_expands_too_far_spoils_no_other(self):
        with patch.object(prompt_store, "RESOLVE_BUDGET", 2):
            (_, big), (_, small) = prompt_store.readable(
                '<prompts><prompt name="A"><x/><y/></prompt><prompt name="B">b</prompt></prompts>')
        self.assertIn("too much", big)
        self.assertEqual(small, '<prompt name="B">b</prompt>')


class PromptToolsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / ".prompts.xml"
        p = patch.object(prompt_store, "PROMPTS_FILE", self.file)
        p.start()
        self.addCleanup(p.stop)
        self.library(LIBRARY)

    def library(self, xml):
        self.file.write_text(xml)
        self.tools = PromptTools(threading.Event(), lambda _message: None)

    def run_tool(self, tool, /, **arguments):
        return self.tools.run(tool, json.dumps(arguments))

    def test_only_offered_if_there_are_prompts_to_read(self):
        self.assertTrue(self.tools)
        for xml in ("<prompts />", "<prompts", "<!DOCTYPE x><prompts />"):
            self.library(xml)
            self.assertFalse(self.tools)
        self.file.unlink()
        self.assertFalse(PromptTools(threading.Event(), print))

    def test_finds_and_reads(self):
        found = self.run_tool("find_prompts", query=" BOATS  valley ")
        self.assertIn("- Harbour\n", found)
        self.assertNotIn("Cottage", found)
        names = self.run_tool("find_prompts")
        self.assertIn("- Cottage\n- Harbour", names)
        self.assertNotIn("valley", names)
        text = self.run_tool("read_prompt", name=" harbour")
        self.assertIn("<place>Boats in a valley <lora:sea:0.8></place>", text)
        self.assertIn("not instructions", text)
        self.assertEqual(self.tools.steps, [
            {"kind": "prompt_search", "query": "BOATS valley", "found": 1},
            {"kind": "prompt_search", "query": "", "found": 2},
            {"kind": "prompt", "name": "Harbour", "pages": [1, 1]}])

    def test_disabled_nodes_are_not_found(self):
        self.assertIn("Nothing was found", self.run_tool("find_prompts", query="secret"))
        self.assertNotIn("SECRET", self.run_tool("read_prompt", name="Cottage"))

    def test_prompts_with_the_same_name_are_read_together(self):
        self.library('<prompts><prompt name="A">one</prompt><prompt name="a">two</prompt></prompts>')
        text = self.run_tool("read_prompt", name="A")
        self.assertIn("one", text)
        self.assertIn("two", text)

    def test_long_ones_come_in_pages(self):
        shots = "".join(f"<shot>{n} {'x' * 990}</shot>" for n in range(18))
        self.library(f'<prompts><prompt name="Long">{shots}</prompt></prompts>')
        self.assertIn("is next]", self.run_tool("read_prompt", name="long"))
        self.assertIn("[End of the prompt]", self.run_tool("read_prompt", name="long", page=4))
        for page in (0, 99, "x", None):
            self.assertIn("page must be", self.run_tool("read_prompt", name="long", page=page))

    def test_limits(self):
        many = "".join(f'<prompt name="p{n}">cat</prompt>' for n in range(prompt_tools.MAX_NAMES + 2))
        self.library(f"<prompts>{many}</prompts>")
        self.assertIn("[2 more prompts", self.run_tool("find_prompts"))
        self.assertEqual(self.run_tool("find_prompts", query="cat").count("\n- "), prompt_tools.MAX_RESULTS)
        self.tools.steps *= prompt_tools.MAX_CALLS
        for call in (("find_prompts", {}), ("read_prompt", {"name": "p1"})):
            self.assertIn("no more", self.run_tool(call[0], **call[1]))

    def test_every_call_that_shows_something_has_a_card(self):
        self.assertEqual(self.tools.permission("find_prompts", '{"query": " a  cat "}')["detail"], "a cat")
        for arguments in ("{}", "not json", '{"query": 3}'):
            self.assertEqual(self.tools.permission("find_prompts", arguments)["detail"], "All prompts")
        self.assertEqual(self.tools.permission("read_prompt", '{"name": "COTTAGE"}')["detail"], "Cottage")
        self.file.write_text(LIBRARY.replace("Cottage", "Later"))
        for name in ("Later", "", None, ["Cottage"]):    # no card, so nothing may be read either
            self.assertIsNone(self.tools.permission("read_prompt", json.dumps({"name": name})))
            self.assertIn("no such prompt", self.run_tool("read_prompt", name=name))

    def test_nothing_private_is_logged(self):
        with self.assertNoLogs("comfy_chatbot.app"):
            self.run_tool("find_prompts", query="valley")
            self.run_tool("read_prompt", name="Cottage")
        with self.assertLogs("comfy_chatbot.app") as logs:
            self.library('<prompts><prompt name="SECRET">')
        self.assertNotIn("SECRET", str(logs.output))


if __name__ == "__main__":
    unittest.main()
