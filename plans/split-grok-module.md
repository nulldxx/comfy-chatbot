# Plan: split `grok.py`

`grok.py` holds the prompt generators, the ask/retry loop and the x.ai client, though Grok is
deprecated and Basalt normally does the writing.

- `prompt_writer.py`: the three generators, their instructions and the reply parsers.
- `llm_client.py`: `Llm` (was `LocalLlm`), `LLM_ATTEMPTS`, one ask/retry loop, and the errors
  (`GrokError` becomes `LlmError`).
- `grok.py`: the x.ai call, its settings and its fallback model, offered as an `Llm`.

Generators always get an `llm`; `None` no longer means Grok below the routes. Saved chats, the
wire format and the environment variables don't change. Requests, retries, the fallback model and
cancelling must behave as before. First add a test that cancels a Grok request in flight.
