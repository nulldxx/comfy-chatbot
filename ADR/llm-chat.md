# ADR: `/llm-chat`, a conversation with the local LLM

> **Superseded by `ADR/llm-chats.md`**: LLM chats are their own type, and `/llm-chat` is gone.
>
> The conversation now goes to Basalt rather than a ComfyUI node: see `ADR/basalt-llm.md`. The
> client-held conversation, the stateless server and `/quit` still hold.

## Context

`/llm` answers one question at a time. A conversation needs the earlier turns and one system
prompt throughout, but `LocalGGUFGenerate` took a single system prompt and user prompt. Tools,
such as the LLM creating images itself, may follow, so the design should not block them.

## Decision

- **The node takes the conversation.** `LocalGGUFGenerate` (repo `nulldxx/local-gguf-llm`) has
  an optional `messages` input, a JSON list of OpenAI-style turns, used instead of `prompt`.
  Pasting a transcript into the prompt would have needed no node change, but models follow it
  less reliably and it can't carry tool calls.
- **Templates are unchanged.** The app adds `messages` to the node holding the prompt.
- **An outdated node is an error.** ComfyUI drops undeclared inputs silently, so the model
  would answer without its memory. The app asks `/object_info` first and caches only a yes.
- **The client holds the conversation; the server is stateless.** `state.llmChat` is saved
  with the session, and each turn posts all of it.
- **A turn returns the messages it added**, which the client appends without reading them. A
  turn that uses tools can loop inside its job (`start_llm_chat_turn`) and return calls,
  results and reply, with no change to the client's state or the wire format. The node would
  also have to accept `tools` and return the calls.
- **A mode, ended by `/quit`.** Plain messages go to the LLM ahead of `/t2v` and
  `/iterations`. Slash commands work as usual, and macro steps still generate, as they were
  written to.
- **Only answered turns join the context**, so a failed message can be sent again. An answer
  goes to the conversation it was asked in, even if another has been opened since.
- **The node drops the oldest turns when the context is full**, retrying when `llama-server`
  answers `exceed_context_size_error`. The server counts the tokens, so nothing is estimated.

## Consequences

- Every ComfyUI host needs the updated node for `/llm-chat`. `/llm` works with either.
- Dismissing a bubble hides it; the model still remembers the turn.
- Forgetting old turns is logged by ComfyUI but not shown in the chat.

## Not covered

Tools, images in a conversation, streaming the answer, editing or regenerating a turn, and
recovering an answer if the tab closes while it is being written.
