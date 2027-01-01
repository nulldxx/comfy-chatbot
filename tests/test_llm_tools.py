"""Tests for using several tool sets in one answer. See ADR/llm-tool-sets.md."""

import threading
import unittest

from comfy_chatbot.ComfyServer import JobCancelled
from comfy_chatbot.llm_tools import ToolSet, ToolSets
from comfy_chatbot.tool_permissions import GatedTools


class _Echo(ToolSet):
    """Tools that answer with their own name and arguments. "x_breaks" raises."""

    def __init__(self, ability, *names):
        super().__init__(threading.Event(), print)
        self.ability, self.instructions = ability, f"About {ability}."
        self.definitions = [{"type": "function", "function": {"name": name}} for name in names]

    def card(self, name, arguments):
        return {"title": name}

    def call(self, name, arguments):
        if name.endswith("breaks"):
            raise KeyError("private")
        self.steps.append({"kind": self.ability})
        return f"{name} {arguments}"


class ToolSetsTests(unittest.TestCase):
    def sets(self, allowed=("a", "b"), answers=None):
        self.a, self.b = _Echo("a", "a_one", "a_breaks"), _Echo("b", "b_one")
        self.asked = []

        def ask(ability, _card):
            self.asked.append(ability)
            return (answers or {}).get(ability)
        allowed = set(allowed)
        return ToolSets([GatedTools(s, allowed, ask) for s in (self.a, self.b)])

    def test_calls_reach_the_set_that_owns_them(self):
        tools = self.sets()
        self.assertEqual([d["function"]["name"] for d in tools.definitions], ["a_one", "a_breaks", "b_one"])
        self.assertEqual(tools.instructions, ["About a.", "About b."])
        self.assertFalse(tools.called)
        self.assertEqual(tools.run("b_one", '{"x": 1}'), "b_one {'x': 1}")
        self.assertEqual(tools.run("a_one", "{}"), "a_one {}")
        self.assertTrue(tools.called)
        self.assertEqual(tools.steps, [{"kind": "a"}, {"kind": "b"}])

    def test_nonsense_from_the_model(self):
        tools = self.sets()
        self.assertEqual(tools.run("rm", "{}"), "Error: there is no tool called rm")
        self.assertEqual(self.a.run("b_one", "{}"), "Error: there is no tool called b_one")
        self.assertIsNone(self.a.permission("b_one", "{}"))
        for arguments in ("{", "[1]", "3", "", None):
            self.assertEqual(tools.run("a_one", arguments), "a_one {}")

    def test_a_tool_that_breaks_does_not_end_the_answer(self):
        with self.assertLogs("comfy_chatbot.app", "WARNING") as logs:
            self.assertEqual(self.sets().run("a_breaks", "{}"), "Error: a_breaks failed")
        self.assertNotIn("private", logs.output[0])

    def test_cancelling_does(self):
        tools = self.sets()
        self.a.cancel_event.set()
        with self.assertRaises(JobCancelled):
            tools.run("a_one", "{}")

    def test_a_no_to_one_set_leaves_the_other(self):
        tools = self.sets(allowed=(), answers={"a": False, "b": True})
        self.assertIn("did not allow", tools.run("a_one", "{}"))
        self.assertEqual(tools.run("b_one", "{}"), "b_one {}")
        self.assertIn("did not allow", tools.run("a_one", "{}"))
        self.assertEqual((self.asked, tools.allowed), (["a", "b"], {"b"}))

    def test_two_tools_cannot_share_a_name(self):
        with self.assertRaises(ValueError):
            ToolSets([GatedTools(_Echo(x, "same"), set(), print) for x in "ab"])
