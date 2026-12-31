"""
Grok (x.ai), over its OpenAI-compatible chat-completions API.

Grok is deprecated: it is asked only when a chat has picked it. as_llm() is all the rest of
the app needs. See ADR/deprecate-grok.md.

Grok is configured entirely via environment variables (see docker-compose.yml):
    XAI_API_KEY   — Grok API key (only needed if Grok is picked with /llm)
    GROK_MODEL    — model name (default: grok-4-1-fast-non-reasoning)
    GROK_BASE_URL — API base URL (default: https://api.x.ai/v1)
"""

import os

import requests

from comfy_chatbot.llm_client import AskAgainError, Llm, LlmError

GROK_BASE_URL = os.environ.get("GROK_BASE_URL", "https://api.x.ai/v1")
GROK_MODEL = os.environ.get("GROK_MODEL", "grok-4-1-fast-non-reasoning")
# The primary model occasionally serves corrupt output, leaking <|eos|> tokens into broken
# JSON. Every try after the first uses this one instead. Each job starts with the primary
# again, so the app goes back to it as soon as it recovers.
GROK_FALLBACK_MODEL = os.environ.get("GROK_FALLBACK_MODEL", "grok-4-1-fast-reasoning")
GROK_API_KEY = os.environ.get("XAI_API_KEY", "")


# Keep this safely below gunicorn's worker `timeout` (120s). If the HTTP call
# is allowed to run as long as the worker timeout, a slow Grok response races
# the worker kill and the client receives a non-JSON body (gunicorn error page)
# instead of a clean {"error": ...} — surfacing as a "JSON.parse: unexpected
# character at line 1 column 1" in the browser.
def _chat(messages, temperature=0.8, timeout=90, max_tokens=None, model=None, session=None):
    if not GROK_API_KEY:
        raise LlmError("Grok is not configured — set XAI_API_KEY in the environment.")
    payload = {"model": model or GROK_MODEL, "messages": messages, "temperature": temperature}
    if max_tokens is not None:
        payload["max_tokens"] = max_tokens
    # When a session is supplied the caller can abort an in-flight request from
    # another thread by closing it (see the /sequence cancel path); a bare
    # requests.post() cannot be interrupted that way.
    http = session or requests
    try:
        resp = http.post(
            f"{GROK_BASE_URL}/chat/completions",
            headers={
                "Authorization": f"Bearer {GROK_API_KEY}",
                "Content-Type": "application/json",
            },
            json=payload,
            timeout=timeout,
        )
    except requests.RequestException as e:
        raise LlmError(f"Could not reach Grok API: {e}") from e

    if resp.status_code != 200:
        raise LlmError(f"Grok API error {resp.status_code}: {resp.text[:300]}")

    try:
        return resp.json()["choices"][0]["message"]["content"]
    except (KeyError, IndexError, ValueError) as e:
        raise LlmError(f"Unexpected Grok API response: {e}") from e


def as_llm(cancel_event=None, session=None):
    """Grok as an Llm, for one job: the first ask goes to the primary model and any later one
    to the fallback. An API error on the primary asks to be called again.

    Pass `session` (a requests.Session) and `cancel_event` (a threading.Event) to make it
    cancellable: closing the session aborts the request in flight, and a set event stops
    another being sent.
    """
    models = [GROK_MODEL]
    if GROK_FALLBACK_MODEL and GROK_FALLBACK_MODEL != GROK_MODEL:
        models.append(GROK_FALLBACK_MODEL)

    def ask(system, user, max_tokens):
        if cancel_event is not None and cancel_event.is_set():
            raise LlmError("Cancelled")
        has_fallback = len(models) > 1
        model = models.pop(0) if has_fallback else models[0]
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
        try:
            return _chat(messages, max_tokens=max_tokens, model=model, session=session)
        except LlmError as e:
            if has_fallback:
                raise AskAgainError(str(e)) from e
            raise

    return Llm("Grok", ask)
