"""Asking the user before a model first uses an ability, such as the web, in an LLM chat.
See ADR/llm-tool-permissions.md."""


class GatedTools:
    """A tool set for basalt.chat that runs a call only if the user allows its ability.

    ``tools`` has ``definitions`` and ``run``, as basalt.chat wants them, and also ``ability``,
    the name a permission is saved under, and ``permission(name, arguments)``: what to show the
    user ({title, detail, note}), or None for a call that will only be answered with an error.

    ``allowed`` holds the abilities the chat already has. ``ask(ability, card)`` returns True,
    False, or None if nobody answered. A yes is added to ``allowed``; a no lasts as long as
    this object, which is one answer.
    """

    def __init__(self, tools, allowed, ask):
        self.tools, self.ask = tools, ask
        self.allowed = set(allowed)
        self.definitions = tools.definitions
        self.called = False             # whether the model has used, or tried to use, a tool
        self._refusal = None

    def run(self, name, arguments):
        self.called = True
        ability = self.tools.ability
        if ability not in self.allowed:
            card = self.tools.permission(name, arguments)
            if card is not None:
                if self._refusal is None:
                    answer = self.ask(ability, card)
                    if answer:
                        self.allowed.add(ability)
                    else:
                        self._refusal = ("The user did not allow this" if answer is False else
                                         "The user was asked to allow this but did not reply")
                if self._refusal is not None:
                    return (f"Error: {self._refusal}. Don't try again. Answer from what you "
                            "know, and say what you could not check.")
        return self.tools.run(name, arguments)
