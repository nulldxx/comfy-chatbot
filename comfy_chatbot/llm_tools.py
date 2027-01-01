"""What the tools of an LLM chat have in common, and using several sets of them in one answer.
See ADR/llm-tool-sets.md.

Never log a tool's arguments or results: the log is not encrypted.
"""

import json
import logging

from comfy_chatbot.ComfyServer import JobCancelled

log = logging.getLogger("comfy_chatbot.app")


class ToolSet:
    """Some tools the user allows together, for one answer. A subclass has:

    - ``definitions``: the tools, as an OpenAI-style request describes them
    - ``ability``: the name a permission is saved under
    - ``instructions``: a paragraph for the system prompt
    - ``call(name, arguments)``: runs a tool and returns text for the model, or a list of
      basalt.text_part and basalt.media_part
    - ``card(name, arguments)``: what to show the user before the first call in a chat
      ({title, detail, note}), or None to go ahead without asking, as when
      call() would refuse anyway

    Both get the model's arguments as a dict, unchecked. ``steps`` records what was done, to be
    saved with the answer: dicts with a ``kind``, which STEP_KINDS in llm_chat.js draws.
    """

    definitions = []
    ability = instructions = ""

    def __init__(self, cancel_event, on_progress):
        self.cancel_event, self.on_progress = cancel_event, on_progress
        self.steps = []

    def names(self):
        return [d["function"]["name"] for d in self.definitions]

    @staticmethod
    def _parse(arguments):
        try:
            parsed = json.loads(arguments)
        except (ValueError, TypeError):
            return {}
        return parsed if isinstance(parsed, dict) else {}

    def permission(self, name, arguments):
        """The card for a call, or None. ``arguments`` is JSON from the model."""
        return self.card(name, self._parse(arguments)) if name in self.names() else None

    def run(self, name, arguments):
        """The result of a call, for the model. ``arguments`` is JSON from the model."""
        if self.cancel_event.is_set():
            raise JobCancelled()
        if name not in self.names():
            return f"Error: there is no tool called {name}"
        return self.call(name, self._parse(arguments))

    def discard(self):
        """The answer wasn't saved: delete whatever the calls stored."""

    def card(self, name, arguments):
        raise NotImplementedError

    def call(self, name, arguments):
        raise NotImplementedError


class ToolSets:
    """Several tool sets as the one that basalt.chat takes. ``gates`` are
    tool_permissions.GatedTools, one for each set, so that a no to one leaves the others.
    ``notes`` are further paragraphs for the system prompt."""

    def __init__(self, gates, notes=()):
        self.gates, self.notes = gates, notes
        self.definitions = [d for gate in gates for d in gate.definitions]
        self._owners = {name: gate for gate in gates for name in gate.tools.names()}
        if len(self._owners) != len(self.definitions):
            raise ValueError("Two tools have the same name")

    def run(self, name, arguments):
        """A call's result. A tool that breaks tells the model so, and the answer goes on."""
        gate = self._owners.get(name)
        if gate is None:
            return f"Error: there is no tool called {name}"
        try:
            return gate.run(name, arguments)
        except JobCancelled:
            raise
        except Exception as e:
            log.warning("The tool %s failed: %s", name, type(e).__name__)
            return f"Error: {name} failed"

    def discard(self):
        for gate in self.gates:
            gate.tools.discard()

    @property
    def called(self):
        return any(gate.called for gate in self.gates)

    @property
    def allowed(self):
        return set().union(*(gate.allowed for gate in self.gates))

    @property
    def instructions(self):
        return [*(gate.tools.instructions for gate in self.gates), *self.notes]

    @property
    def steps(self):
        return [step for gate in self.gates for step in gate.tools.steps]
