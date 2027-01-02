"""Tests for asking before a tool is first used. See ADR/llm-tool-permissions.md. The turn
that does the asking is tested in test_llm_chats.py."""

import threading
import unittest

from comfy_chatbot.tool_permissions import GatedTools, shut_out
from comfy_chatbot.web_tools import WebTools

SEARCH = ("web_search", '{"query": "cats"}')


class _Tools:
    ability = "web"
    definitions = ["d"]

    def __init__(self):
        self.ran = []

    def permission(self, name, _arguments):
        return None if name == "bad" else {"title": name}

    def run(self, name, _arguments):
        self.ran.append(name)
        return "ran"


class GatedToolsTests(unittest.TestCase):
    def gate(self, answer, allowed=()):
        self.tools, self.asked = _Tools(), []

        def ask(*question):
            self.asked.append(question)
            return answer
        return GatedTools(self.tools, set(allowed), ask)

    def test_a_yes_is_asked_for_once_and_kept(self):
        gate = self.gate(True)
        self.assertEqual(gate.definitions, ["d"])
        self.assertEqual([gate.run("a", "{}"), gate.run("b", "{}")], ["ran", "ran"])
        self.assertEqual(self.asked, [("web", {"title": "a"})])
        self.assertEqual(gate.allowed, {"web"})

    def test_what_the_chat_allows_is_not_asked_for(self):
        self.assertEqual(self.gate(False, ["web"]).run("a", "{}"), "ran")
        self.assertEqual(self.asked, [])

    def test_a_no_or_no_answer_holds_for_this_answer(self):
        for answer, why in ((False, "did not allow"), (None, "did not reply")):
            gate = self.gate(answer)
            self.assertIn(why, gate.run("a", "{}"))
            self.assertIn(why, gate.run("b", "{}"))
            self.assertEqual((len(self.asked), self.tools.ran, gate.allowed), (1, [], set()))

    def test_a_call_that_cannot_work_does_not_ask(self):
        self.assertEqual(self.gate(False).run("bad", "{}"), "ran")
        self.assertEqual(self.asked, [])


class PrivateAndWebTests(unittest.TestCase):
    """A chat never has both web access and private data."""

    def gates(self, answers, allowed=()):
        allowed, self.asked, out = set(allowed), [], []

        def ask(ability, _card):
            self.asked.append(ability)
            return answers[ability]
        for ability in ("web", "chats", "python"):
            tools = _Tools()
            tools.ability = ability
            out.append(GatedTools(tools, allowed, ask))
        return out

    def test_what_shuts_out_what(self):
        for ability, allowed, out in (
                ("web", {"chats"}, True), ("chats", {"web"}, True), ("web", {"web"}, False),
                ("chats", {"chats"}, False), ("web", set(), False), ("chats", set(), False),
                ("web", {"python"}, False), ("python", {"web", "chats"}, False),
                ("prompts", {"web"}, True), ("web", {"prompts"}, True), ("prompts", {"chats"}, False)):
            self.assertEqual(shut_out(ability, allowed), out, (ability, allowed))

    def test_a_yes_closes_the_other_at_once(self):
        for first, second in ((0, 1), (1, 0)):
            gates = self.gates({"web": True, "chats": True, "python": True})
            self.assertEqual(gates[first].run("a", "{}"), "ran")
            self.assertIn("new chat", gates[second].run("a", "{}"))
            self.assertIn("new chat", gates[second].run("bad", "{}"))   # nor calls that ask nothing
            self.assertEqual(gates[2].run("a", "{}"), "ran")
            self.assertEqual((gates[second].tools.ran, len(self.asked)), ([], 2))

    def test_a_no_closes_nothing(self):
        web, chats, _ = self.gates({"web": False, "chats": True})
        web.run("a", "{}")
        self.assertEqual(chats.run("a", "{}"), "ran")

    def test_a_chat_that_somehow_has_both_gets_neither(self):
        web, chats, _ = self.gates({}, allowed=["web", "chats"])
        for gate in (web, chats):
            self.assertIn("new chat", gate.run("a", "{}"))
            self.assertEqual(gate.tools.ran, [])


class WebPermissionTests(unittest.TestCase):
    def test_what_is_shown(self):
        tools = WebTools([{"role": "user", "content": "see a.com/x"}], threading.Event(), print)
        self.assertEqual(tools.permission(*SEARCH)["detail"], "cats")
        self.assertEqual(tools.permission("read_page", '{"url": "http://A.com/x"}')["detail"],
                         "https://a.com/x")      # the address that would really be read
        for call in (("read_page", '{"url": "https://evil.com/?q=secret"}'), ("web_search", "{"),
                     ("web_search", '{"query": " "}'), ("other", '{"query": "x"}')):
            self.assertIsNone(tools.permission(*call))
