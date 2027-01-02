"""Asking the user before a model first uses an ability, such as the web, in an LLM chat.
See ADR/llm-tool-permissions.md."""

WEB = "web"
# Abilities that show the model private things from outside the chat. Web pages are untrusted, and
# could have the model put those in a search, so no chat ever has both. Each has the words for it
# in what the model is told about this.
PRIVATE = {"chats": "earlier chats", "prompts": "the prompt library"}


def shut_out(ability, allowed):
    """Whether ``ability`` is closed to a chat for good by what it already has (``allowed``)."""
    return WEB in allowed if ability in PRIVATE else ability == WEB and not PRIVATE.keys().isdisjoint(allowed)


class GatedTools:
    """A tool set (``tools``, an llm_tools.ToolSet) that runs a call only if the user allows
    its ability.

    ``allowed`` is the set of abilities the chat already has. All the gates of an answer share
    it, so that a yes to one closes those it shuts out. ``ask(ability, card)`` returns True,
    False, or None if nobody answered. A yes is added to ``allowed``; a no lasts as long as
    this object, which is one answer.
    """

    def __init__(self, tools, allowed, ask):
        self.tools, self.ask = tools, ask
        self.allowed = allowed
        self.definitions = tools.definitions
        self.called = False             # whether the model has used, or tried to use, a tool
        self._refusal = None

    def run(self, name, arguments):
        self.called = True
        ability = self.tools.ability
        if shut_out(ability, self.allowed):
            return ("Error: this chat can't have both web access and the user's private data, and it "
                    "already has the other. Don't try again. Tell the user that a new chat can do this.")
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
