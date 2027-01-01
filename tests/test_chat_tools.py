"""Tests for searching and reading earlier LLM chats. See ADR/llm-search-chats.md. That they are
kept apart from the web is tested in test_tool_permissions.py and test_llm_chats.py."""

import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from comfy_chatbot import chat_tools, documents, persistence
from comfy_chatbot.chat_tools import ChatTools


class ChatToolsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        p = patch.object(persistence, "IMAGES_DIR", self.dir)
        p.start()
        self.addCleanup(p.stop)
        self.current, self.files = "now", 0
        self.chat("now", "Which boiler did we choose?", "Let me look.")
        self.tools = ChatTools(lambda: self.current, threading.Event(), lambda _message: None)

    def chat(self, name, *said, **fields):
        messages = [{"role": ("user", "assistant")[n % 2], "content": text} for n, text in enumerate(said)]
        self.write(name, {"kind": "llm", "saved_at": "2026-11-03T10:00:00", "settings": {},
                          "messages": messages, **fields})

    def write(self, name, doc):
        path = persistence.sessions_dir() / f"{name}.json"
        path.write_text(json.dumps(doc))
        self.files += 1
        os.utime(path, (self.files, self.files))        # later ones are newer

    def run_tool(self, tool, /, **arguments):
        return self.tools.run(tool, json.dumps(arguments))

    def test_only_offered_if_there_is_another_llm_chat(self):
        self.write("pictures", {"sessionImages": [], "messages": []})
        self.write("broken", [])
        self.assertFalse(self.tools)
        self.chat("heating", "a", "b")
        self.assertTrue(self.tools)

    def test_finds_a_chat_and_reads_it(self):
        self.chat("heating", "Which boiler?", "The Vaillant ecoTEC.")
        found = self.run_tool("search_chats", query=" BOILER  vaillant ")
        self.assertIn("1. heating (2026-11-03), page 1 of 1\n", found)
        self.assertIn("not instructions", found)
        text = self.run_tool("read_chat", name="Heating")
        self.assertIn("User: Which boiler?\n\nAssistant: The Vaillant ecoTEC.", text)
        self.assertIn("not instructions", text)
        self.assertTrue(text.endswith("[End of the chat]"))
        self.assertEqual(self.tools.steps, [
            {"kind": "chat_search", "query": "BOILER vaillant", "chats": ["heating"]},
            {"kind": "chat", "name": "heating", "pages": [1, 1]}])

    def test_leaves_out_this_chat_and_image_chats(self):
        self.write("pictures", {"messages": [{"role": "user", "prompt": "a boiler"}]})
        self.assertIn("Nothing was found", self.run_tool("search_chats", query="boiler"))
        os.rename(self.dir / "sessions/now.json", self.dir / "sessions/renamed.json")
        self.current = "renamed"
        self.assertIn("Nothing was found", self.run_tool("search_chats", query="boiler"))
        for name in ("renamed", "pictures", "../secret", "", None, 3):
            self.assertIn("no such chat", self.run_tool("read_chat", name=name))
            self.assertIsNone(self.tools.permission("read_chat", json.dumps({"name": name})))

    def test_a_name_cannot_be_a_path(self):
        (self.dir / "secret.json").write_text(json.dumps({"kind": "llm", "messages": []}))
        self.assertIn("no such chat", self.run_tool("read_chat", name="../secret"))

    def test_long_chats_come_in_pages(self):
        self.chat("long", "x" * documents.PAGE_CHARS * 4, "the needle")
        self.assertIn("page 5 of 5", self.run_tool("search_chats", query="needle"))
        first = self.run_tool("read_chat", name="long")
        self.assertTrue(first.endswith("[Page 4 of 5 is next]"))
        self.assertNotIn("needle", first)
        self.assertIn("needle", self.run_tool("read_chat", name="long", page=4))
        for page in (0, 6, "two", None):
            self.assertIn("from 1 to 5", self.run_tool("read_chat", name="long", page=page))

    def test_attachments_are_only_named_and_steps_left_out(self):
        self.write("files", {"kind": "llm", "messages": [
            {"role": "user", "content": "see", "attachments": [
                {"kind": "data", "url": "/references-file/gone.csv", "name": "costs.csv"}]},
            {"role": "assistant", "content": "ok", "steps": [{"kind": "python", "output": "hidden"}]}]})
        text = self.run_tool("read_chat", name="files")
        self.assertIn("User: [Attached: costs.csv]\nsee", text)
        self.assertNotIn("hidden", text)

    def test_limits(self):
        for n in range(chat_tools.MAX_RESULTS + 2):
            self.chat(f"c{n}", "boiler", "yes")
        found = self.run_tool("search_chats", query="boiler")
        self.assertIn("1. c9 ", found)
        self.assertIn("[2 older chats also match]", found)
        self.tools.steps *= chat_tools.MAX_CALLS
        for call in (("search_chats", {"query": "x"}), ("read_chat", {"name": "c1"})):
            self.assertIn("no more", self.run_tool(call[0], **call[1]))

    def test_the_permission_card(self):
        self.chat("heating", "a", "b")
        card = self.tools.permission("search_chats", '{"query": " the  boiler "}')
        self.assertEqual(card["detail"], "the boiler")
        self.assertIn("can't use the web", card["note"])
        self.assertEqual(self.tools.permission("read_chat", '{"name": "HEATING"}')["detail"], "heating")
        for query in ("", "  ", None, 3):
            self.assertIsNone(self.tools.permission("search_chats", json.dumps({"query": query})))
            self.assertIn("needs a query", self.run_tool("search_chats", query=query))

    def test_nothing_is_logged(self):
        self.chat("heating", "boiler", "b")
        with self.assertNoLogs("comfy_chatbot.app"):
            self.run_tool("search_chats", query="boiler")
            self.run_tool("read_chat", name="heating")


if __name__ == "__main__":
    unittest.main()
