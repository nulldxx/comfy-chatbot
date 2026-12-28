"""Client for Basalt, the LLM server ComfyTray runs beside ComfyUI. See ADR/basalt-llm.md.

Basalt speaks the OpenAI API on BASALT_PORT of the ComfyUI host. It loads models on demand
and requests wait for that, so a caller only needs the port to be answering
(gpu_engine.llm_session sees to it).
"""

import base64
import http.client
import json
import logging
import mimetypes
import os
import threading
from pathlib import Path

import requests

from comfy_chatbot import config
from comfy_chatbot.ComfyServer import JobCancelled

log = logging.getLogger("comfy_chatbot.app")

CONNECT_TIMEOUT = 5
UNLOAD_TIMEOUT = 30
# Longest silence allowed mid-request. Streams send a keep-alive every 10s, but a request
# for a model Basalt hasn't checked yet can wait a minute before the first byte.
READ_TIMEOUT = 120
# A reply cut off sooner than this ran out of context, so older turns are dropped.
MIN_REPLY_TOKENS = 2048

_models_lock = threading.Lock()


class BasaltError(Exception):
    """Basalt refused a request or failed to answer it."""


class _ContextFull(BasaltError):
    pass


def state(host, timeout=None):
    """"loaded", "loading" or "idle" (no model until the next request), or None if Basalt
    isn't taking requests. It answers 503 while it is still reading its configuration.
    """
    timeout = config.SERVER_PROBE_TIMEOUT if timeout is None else timeout
    try:
        response = requests.get(f"http://{host}:{config.BASALT_PORT}/health", timeout=timeout)
        data = response.json()
    except (requests.exceptions.RequestException, ValueError):
        return None
    if (response.status_code != 200 or not isinstance(data, dict)
            or data.get("service") != "basalt"):
        return None
    if data.get("loading") or data.get("swap"):
        return "loading"
    return "loaded" if data.get("loaded") or data.get("loaded_models") else "idle"


def is_up(host):
    """Whether Basalt is taking requests, with or without a model loaded."""
    return state(host) is not None


def unload(host):
    """Free the GPU: unload every model, leaving Basalt up to reload one on request.

    Returns whether nothing is loaded any more. False means a request or a load is under
    way, or Basalt didn't answer, so try again.
    """
    base = f"http://{host}:{config.BASALT_PORT}"
    try:
        response = requests.get(f"{base}/v1/models", timeout=config.SERVER_PROBE_TIMEOUT)
        response.raise_for_status()
        held = [row["id"] for row in response.json()["data"]
                if (row.get("status") or {}).get("value") in ("loaded", "loading")]
        # A list, so that one busy model doesn't keep the others loaded.
        return all([requests.post(f"{base}/v1/unload", json={"model": name},
                                  timeout=UNLOAD_TIMEOUT).status_code == 200 for name in held])
    except (requests.exceptions.RequestException, ValueError, KeyError, TypeError, AttributeError):
        return False


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------

def _models_file():
    return config.COMFY_WORKFLOW_DIR / ".basalt-models.json"


def _remembered():
    try:
        data = json.loads(_models_file().read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _remember(host, models):
    with _models_lock:
        known = _remembered()
        if known.get(host) == models:
            return
        known[host] = models
        path = _models_file()
        tmp = path.with_name(path.name + ".tmp")
        try:
            tmp.write_text(json.dumps(known, indent=2))
            os.replace(tmp, path)
        except OSError as e:
            log.warning("Could not remember Basalt's models: %s", e)


def _default_model(models, loaded=()):
    """The model that answers when none is picked: BASALT_DEFAULT_MODEL, exactly or as the
    start of a name, else a loaded one, else the first."""
    wanted = config.BASALT_DEFAULT_MODEL
    if wanted in models:
        return wanted
    matches = [name for name in models if wanted and name.startswith(wanted)]
    return next(iter(matches or loaded or models), None)


def expected_default(host):
    """The default model's likely name, from memory, for messages shown before Basalt is up."""
    return _default_model(_remembered().get(host) or []) or config.BASALT_DEFAULT_MODEL


def list_models(host):
    """{models, default, running}. While Basalt is down these are the models it had last time."""
    try:
        response = requests.get(f"http://{host}:{config.BASALT_PORT}/v1/models",
                                timeout=config.SERVER_PROBE_TIMEOUT)
        response.raise_for_status()
        rows = [(row["id"], (row.get("status") or {}).get("value"))
                for row in response.json()["data"]]
    except (requests.exceptions.RequestException, ValueError, KeyError, TypeError, AttributeError):
        models = _remembered().get(host) or []
        return {"models": models, "default": _default_model(models), "running": False}
    models = [name for name, status in rows if status != "failed"]
    if models:
        _remember(host, models)
    loaded = [name for name, status in rows if status in ("loaded", "loading")]
    return {"models": models, "default": _default_model(models, loaded), "running": True}


# ---------------------------------------------------------------------------
# Chat
# ---------------------------------------------------------------------------

def user_message(text, image=None):
    """A user turn, with an optional image file. Basalt won't fetch a URL for a remote
    client, so the image travels inline."""
    if image is None:
        return {"role": "user", "content": text}
    path = Path(image)
    mime = mimetypes.guess_type(path.name)[0] or "image/png"
    data = base64.b64encode(path.read_bytes()).decode()
    return {"role": "user", "content": [
        {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}},
        {"type": "text", "text": text}]}


def _error(detail, status=None):
    """The exception for an error body, or for the error event of a started stream."""
    error = detail.get("error") if isinstance(detail, dict) else None
    message = error.get("message") if isinstance(error, dict) else error
    message = str(message or f"Basalt returned HTTP {status}")
    if status in (None, 400) and "context" in message.lower():
        return _ContextFull(message)
    return BasaltError(message)


def _events(response, cancel_event):
    """The JSON events of a chat stream. Every line, keep-alives too, is a chance to cancel."""
    while True:
        if cancel_event.is_set():
            raise JobCancelled()
        line = response.readline()
        if not line:
            raise BasaltError("Basalt closed the connection before finishing its answer")
        if not line.startswith(b"data:"):
            continue
        data = line[5:].strip()
        if data == b"[DONE]":
            return
        event = json.loads(data)
        if event.get("error"):
            raise _error(event)
        yield event


def _ask(host, model, messages, cancel_event, on_progress):
    """One request. Returns (text, ran_out), ran_out meaning the context left little room."""
    body = json.dumps({"model": model, "messages": messages, "stream": True,
                       "max_tokens": 0})            # 0 = whatever the context leaves
    # http.client rather than requests, whose line iterator holds back short chunks.
    connection = http.client.HTTPConnection(host, config.BASALT_PORT, timeout=CONNECT_TIMEOUT)
    try:
        connection.connect()
        connection.sock.settimeout(READ_TIMEOUT)
        connection.request("POST", "/v1/chat/completions", body.encode(),
                           {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            try:
                detail = json.loads(response.read())
            except ValueError:
                detail = None
            if response.status == 404:
                raise BasaltError(f"Basalt has no model called {model}. Pick one with /llm.")
            raise _error(detail, response.status)

        parts, phase, finish, used = [], None, None, None
        for event in _events(response, cancel_event):
            used = (event.get("usage") or {}).get("completion_tokens", used)
            for choice in event.get("choices") or []:
                delta = choice.get("delta") or {}
                finish = choice.get("finish_reason") or finish
                now = ("Writing the answer…" if delta.get("content")
                       else "Thinking…" if delta.get("reasoning_content") else phase)
                if now != phase:
                    phase = now
                    on_progress(now)
                parts.append(delta.get("content") or "")
    except (OSError, http.client.HTTPException, ValueError) as e:
        if cancel_event.is_set():
            raise JobCancelled() from e
        raise BasaltError(f"Lost contact with Basalt on {host}:{config.BASALT_PORT}: {e}") from e
    finally:
        connection.close()
    ran_out = finish == "length" and used is not None and used < MIN_REPLY_TOKENS
    return "".join(parts).strip(), ran_out


def _drop_oldest(messages, exchanges):
    """``messages`` without its oldest ``exchanges`` question-and-answer pairs, or None if
    only the system prompt and the new question are left."""
    system = [m for m in messages[:1] if m["role"] == "system"]
    turns = messages[len(system):]
    questions = [i for i, m in enumerate(turns) if m["role"] == "user"]
    if len(questions) < 2:
        return None
    return system + turns[questions[min(exchanges, len(questions) - 1)]:]


def chat(host, model, messages, cancel_event, on_progress=lambda message: None):
    """The model's reply to ``messages`` (OpenAI-style turns, ending with a question).

    A conversation too long for the context loses its oldest turns until it fits.
    """
    drop = 1
    while True:
        try:
            text, ran_out = _ask(host, model, messages, cancel_event, on_progress)
            full = None
        except _ContextFull as e:
            text, ran_out, full = "", True, e
        shorter = _drop_oldest(messages, drop) if ran_out else None
        if shorter is None:
            break
        messages, drop = shorter, drop * 2
        on_progress("The conversation is too long for the model: forgetting its oldest turns…")
    if full is not None:
        raise full
    if not text:
        raise BasaltError(f"{model} returned no text")
    return text
