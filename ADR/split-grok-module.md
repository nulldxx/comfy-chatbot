# ADR: `grok.py` split by job

## Context

`grok.py` held the prompt generators, the ask/retry loop and the x.ai client. Grok is
deprecated, and Basalt normally does the writing, yet Grok was the built-in path (`llm=None`)
with a retry loop of its own.

## Decision

- **`prompt_writer.py`**: the three generators, their instructions and the reply parsers.
- **`llm_client.py`**: `Llm` (a name and an `ask`), the errors, and `ask_for`, the only retry loop.
- **`grok.py`**: the x.ai call and its settings. `as_llm()` offers it as an ordinary `Llm`.
- **Generators always get an `llm`.** A choice of `None` still means Grok on the way in
  (`parse_sequence_llm`); `generation_service.sequence_llm` turns it into an `Llm`.
- **Grok's fallback model is `as_llm`'s business.** The first ask goes to the primary and later
  ones to the fallback. `AskAgainError` lets an API error on the primary earn that second ask,
  where any other failure to run a model ends the job.

## Consequences

- Removing Grok means deleting `grok.py`, the `None` choice and its entry in the picker.
- A Grok run that fails on three bad replies now reads like any other:
  "Grok: … (after 3 attempts)". Nothing else changed for the user.
