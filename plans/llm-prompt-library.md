# Let the model read the prompt library (#36, the reading half)

## Context

An LLM chat is a good place to work on a prompt, but it can't see the `/prompts` database. The user has
to copy prompts in by hand.

After this, the model can look through the library and read a prompt, once the user allows it. It can't
change anything: #36's `save_prompt` isn't part of this.

## Design

- **`PromptTools` (`prompt_tools.py`), ability `prompts`**, modelled on `ChatTools`. Offered only if the
  library has a prompt.
  - `find_prompts(query)`: names and extracts. Without a query, the names of all.
  - `read_prompt(name, page=1)`: the prompt as XML.
- **A prompt reads as the editor's Copy gives it**: disabled nodes left out, enum references replaced by
  the picked value, no ids, `<lora:…>` unescaped. `resolveNode` is client-side only, so
  `prompt_store.readable` is its counterpart. Both run the cases in `tests/prompt_resolve_cases.json`.
- **The library is private**, so `prompts` joins `PRIVATE`: a chat has the web, or private data, never
  both. Earlier chats and the library can be used together. The note to the model and the web card's text
  now cover both.
- **The library is read once an answer**, so that what the card was shown for is what is read.
- Steps `prompt_search` and `prompt`, drawn by `STEP_KINDS`.

## Verification

Tests for the store, the tools, the rule through real turns, and the rows; lint; the Jest suite. By hand,
on the real models: "use my prompt about …" asks, then reads the right one; ordinary questions don't.
