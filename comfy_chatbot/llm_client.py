"""
Asking an LLM for a reply in a given form, whichever model it is.

An Llm is anything with an ``ask``: a Basalt model (generation_service.sequence_llm) or Grok
(grok.as_llm). ask_for sends it a request and asks again when the reply is unusable.
See ADR/llm-reply-retries.md and ADR/split-grok-module.md.
"""

import logging
import re
from collections.abc import Callable
from dataclasses import dataclass

log = logging.getLogger(__name__)

# How many times a model is asked before an unusable reply fails the job.
LLM_ATTEMPTS = 3

# A reasoning model's thinking, which may itself contain braces.
_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)


class LlmError(Exception):
    """Raised when a model can't be asked, or its reply is unusable."""


class BadReplyError(LlmError):
    """The model answered, but not with what was asked for. ``reply`` is its full answer."""

    def __init__(self, message, reply):
        super().__init__(message)
        self.reply = reply or ""


class AskAgainError(LlmError):
    """``ask`` failed, but has something else to try if it is called again."""


@dataclass(frozen=True)
class Llm:
    """A model to ask. ``ask(system, user, max_tokens)`` returns its reply;
    ``notify(message)`` is told when it has to be asked again."""

    name: str
    ask: Callable[[str, str, int], str]
    notify: Callable[[str], None] = lambda message: None


def ask_for(parse, llm, system, user, max_tokens, label):
    """parse(reply) for the first usable reply, in up to LLM_ATTEMPTS tries.

    ``parse`` raises BadReplyError for a reply worth asking for again. Any other failure (the
    model can't be run, or a cancel) is the caller's exception and isn't retried, unless
    ``ask`` raises AskAgainError. ``label`` names the command in the log.
    """
    for attempt in range(1, LLM_ATTEMPTS + 1):
        if attempt > 1:
            llm.notify(f"{llm.name}'s reply wasn't usable — asking again ({attempt}/{LLM_ATTEMPTS})…")
        try:
            return parse(_THINK_RE.sub("", llm.ask(system, user, max_tokens) or ""))
        except (BadReplyError, AskAgainError) as e:
            log.warning("%s failed for %s (try %d): %s", llm.name, label, attempt, e)
            error = e
    if isinstance(error, BadReplyError):
        raise BadReplyError(f"{llm.name}: {error} (after {LLM_ATTEMPTS} attempts)", error.reply)
    raise error
