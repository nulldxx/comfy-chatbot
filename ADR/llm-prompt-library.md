# ADR: read the prompt library from an LLM chat

The reading half of issue #36. Builds on `ADR/llm-search-chats.md` and `ADR/prompt-tree-editor.md`.

## Context

An LLM chat is a good place to work on a prompt, but the model couldn't see the `/prompts` database, so
prompts had to be copied in by hand.

## Decision

- **Two tools, `find_prompts` and `read_prompt`** (`prompt_tools.py`), under one permission, `prompts`.
  They are offered only if the library has a prompt. `find_prompts` without a query lists all names, as
  the user may not know the words either.
- **The library is private**, so it follows the rule of `ADR/llm-search-chats.md`: a chat has either the
  web or private data, never both. The library and earlier chats can be used in the same chat.
- **`PRIVATE` now maps each private ability to words for it**, from which `_llm_tools` makes the note that
  tells the model the rule.
- **A prompt reads as the editor's Copy gives it**: disabled nodes left out, enum references replaced by
  what they pick, no ids, `<lora:…>` tags as written. The tags are kept, as they say what each text is.
- **`prompt_store.readable` does this on the server**, where there was no `resolveNode`. Both sides run
  the cases in `tests/prompt_resolve_cases.json`, so that they stay the same.
- **The library is read once an answer.** A name that isn't there gets no permission card, so nothing
  that appears between the card and the call may be read.
- **Names needn't be unique**: prompts with the same one are read together.
- A library that can't be read or isn't valid is left out of the answer. The editor explains what is wrong.

## Consequences

- A chat that has used the web has to be replaced by a new one to read prompts, and the other way round.
  Both permission cards say so.
- Every answer in an app with saved prompts carries two more tools and their instructions.

## Limits

- Words are matched exactly, and all of them must be there.
- A yes covers the whole library, and can't be taken back within the chat.
- Of an enum reference, the model sees only what is picked. The other choices are in the prompt that
  holds the list.

## Not covered

Saving a prompt from a chat, the other half of #36.
