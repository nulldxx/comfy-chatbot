"""What the tools of an LLM chat have in common, and using several sets of them in one answer.
See ADR/llm-tool-sets.md.

Never log a tool's arguments or results: the log is not encrypted.
"""

import json
import logging
import re

from comfy_chatbot.ComfyServer import JobCancelled

log = logging.getLogger("comfy_chatbot.app")

# How much of what the model sent is kept with a failed call.
MAX_SENT_CHARS = 1000


def failed_step(tool, error, sent=""):
    """A step for a call that came to nothing, so that the user can see why."""
    return {"kind": "failed", "tool": str(tool)[:100], "error": error, "sent": str(sent or "")[:MAX_SENT_CHARS]}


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
    ``failures`` gets a failed_step for each call whose result starts with "Error" and that
    added no step of its own.
    """

    definitions = []
    ability = instructions = ""

    def __init__(self, cancel_event, on_progress):
        self.cancel_event, self.on_progress = cancel_event, on_progress
        self.steps, self.failures = [], []

    def names(self):
        return [d["function"]["name"] for d in self.definitions]

    @staticmethod
    def _parse(arguments):
        try:
            parsed = json.loads(arguments)
        except (ValueError, TypeError):
            return {}
        return parsed if isinstance(parsed, dict) else {}

    @staticmethod
    def _is_object(arguments):
        try:
            return isinstance(json.loads(arguments), dict)
        except (ValueError, TypeError):
            return False

    def permission(self, name, arguments):
        """The card for a call, or None. ``arguments`` is JSON from the model."""
        return self.card(name, self._parse(arguments)) if name in self.names() else None

    def run(self, name, arguments):
        """The result of a call, for the model. ``arguments`` is JSON from the model."""
        if self.cancel_event.is_set():
            raise JobCancelled()
        if name not in self.names():
            return f"Error: there is no tool called {name}"
        before = len(self.steps)
        result = self.call(name, self._parse(arguments))
        if isinstance(result, str) and result.startswith("Error") and len(self.steps) == before:
            if arguments and not self._is_object(arguments):
                result += ". The arguments were not a valid JSON object"
            log.warning("A model's call to %s was refused", name)
            self.failures.append(failed_step(name, result.removeprefix("Error: "), arguments))
        return result

    def claims(self, _text):
        """Whether an answer says that a tool of this set was used, when none was called."""
        return False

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
        self._failures, self._tried = [], set()
        self.definitions = [d for gate in gates for d in gate.definitions]
        self._owners = {name: gate for gate in gates for name in gate.tools.names()}
        if len(self._owners) != len(self.definitions):
            raise ValueError("Two tools have the same name")

    def run(self, name, arguments):
        """A call's result. A tool that breaks tells the model so, and the answer goes on."""
        self._tried.add(name)
        gate = self._owners.get(name)
        if gate is None:
            self.failed(name, "there is no such tool in this answer", arguments)
            return f"Error: there is no tool called {name}"
        try:
            return gate.run(name, arguments)
        except JobCancelled:
            raise
        except Exception as e:
            log.warning("The tool %s failed: %s", name, type(e).__name__)
            self.failed(name, f"the tool broke ({type(e).__name__})", arguments)
            return f"Error: {name} failed"

    def failed(self, name, error, sent=""):
        """Record for the user that a call came to nothing."""
        self._failures.append(failed_step(name, error, sent))

    def went_without(self, error):
        """Record that the answer was written without any tools, as the model refused them."""
        self._failures.append({"kind": "no_tools", "error": error})

    def _written(self, text, loosely=True):
        """The tools whose calls are written out in ``text`` and were never made. Only what looks
        like a call counts, as an answer may well mention a tool."""
        return [name for name in sorted(self._owners.keys() - self._tried)
                if re.search(rf'"name"\s*:\s*"{name}"|<function={name}\b'
                             + (rf"|\b{name}\s*[({{]" if loosely else ""), text)]

    def _claimed(self, text):
        """The sets that ``text`` says were used, though none of their tools was called."""
        return [gate.tools for gate in self.gates
                if self._tried.isdisjoint(gate.tools.names()) and gate.tools.claims(text)]

    def missed(self, text, thoughts=""):
        """What to tell the model if its answer lacks a call that it seems to think it made, or None."""
        names = [*self._written(text), *self._written(thoughts, loosely=False),
                 *(name for tools in self._claimed(text) for name in tools.names())]
        if not names:
            return None
        return (f"[Your first try at this answer was discarded: it relied on {' or '.join(dict.fromkeys(names))}, "
                "but you made no tool call, so nothing happened. If you meant to, make the call now. "
                "Otherwise answer without saying that you did.]")

    def check_answer(self, text):
        """Record the calls that the final answer lacks: see ``missed``."""
        written = self._written(text)
        for name in written:
            self.failed(name, "the model wrote the call in its answer instead of making it")
        for tools in self._claimed(text):
            if not set(written) & set(tools.names()):
                self.failed(tools.names()[-1], "the model said it had done this, but never made the call")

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
        return [*(step for gate in self.gates for step in gate.tools.steps),
                *(step for gate in self.gates for step in gate.tools.failures), *self._failures]
