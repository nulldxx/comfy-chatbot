"""What the LLM chats remember about the user: a short list of facts, on the encrypted volume.
See ADR/llm-chat-memory.md.

    {"memories": [{"id", "text", "created", "updated"}]}

No in-memory cache, for the same reason as prompt_store: the volume mounts late. A file that
can't be read is an error, never an empty list, or the next write would destroy it.

Never log the text of a memory: the log is not encrypted.
"""

import json
import secrets
import threading
from datetime import datetime

from comfy_chatbot import config
from comfy_chatbot.persistence import atomic_write_json
from comfy_chatbot.services.errors import ApiError

_lock = threading.Lock()


def clean(text):
    """A memory's text on one line, or ApiError if it can't be one."""
    if not isinstance(text, str) or not text.strip():
        raise ApiError("A memory needs some text")
    text = " ".join(text.split())
    if len(text) > config.MEMORY_MAX_CHARS:
        raise ApiError(f"A memory is limited to {config.MEMORY_MAX_CHARS} characters")
    return text


def _valid(data):
    return (isinstance(data, dict) and isinstance(data.get("memories"), list)
            and all(isinstance(m, dict) and isinstance(m.get("id"), str)
                    and isinstance(m.get("text"), str) for m in data["memories"]))


def load():
    """The memories, oldest first."""
    try:
        data = json.loads(config.MEMORIES_FILE.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return []
    except (OSError, ValueError) as e:
        raise ApiError("The saved memories can't be read", 500) from e
    if not _valid(data):
        raise ApiError("The saved memories can't be read", 500)
    return data["memories"]


def _save(memories):
    atomic_write_json(config.MEMORIES_FILE, {"memories": memories})


def _now():
    return datetime.now().isoformat(timespec="seconds")


def _find(memories, ident, was):
    """The entry to change. ``was``, if given, is the text the caller believes it has."""
    entry = next((m for m in memories if m["id"] == ident), None)
    if entry is None:
        raise ApiError("That memory no longer exists", 404)
    if was is not None and entry["text"] != was:
        raise ApiError("That memory has changed since", 409)
    return entry


def _check_new(memories, text, entry=None):
    if any(m is not entry and m["text"].casefold() == text.casefold() for m in memories):
        raise ApiError("That is already remembered", 409)


def _add(memories, text):
    text = clean(text)
    _check_new(memories, text)
    if len(memories) >= config.MEMORY_MAX_ENTRIES:
        raise ApiError(f"Memory is full ({config.MEMORY_MAX_ENTRIES} entries). Delete some first.", 409)
    now = _now()
    entry = {"id": secrets.token_hex(6), "text": text, "created": now, "updated": now}
    memories.append(entry)
    return entry


def _update(memories, ident, text, was=None):
    text = clean(text)
    entry = _find(memories, ident, was)
    _check_new(memories, text, entry)
    entry.update(text=text, updated=_now())
    return entry


def _remove(memories, ident, was=None):
    entry = _find(memories, ident, was)
    memories.remove(entry)
    return entry


def _change(operation, *args):
    with _lock:
        memories = load()
        entry = operation(memories, *args)
        _save(memories)
    return entry


def add(text):
    return _change(_add, text)


def update(ident, text, was=None):
    return _change(_update, ident, text, was)


def remove(ident, was=None):
    return _change(_remove, ident, was)


def clear():
    """Forget everything, even a file that can't be read."""
    with _lock:
        _save([])


def apply(changes):
    """Make the changes of an LLM's check (llm_chats.parse_memory_reply), leaving out any that
    can't be made. Returns those that were: {op, id, text}, and for an update ``before``."""
    done = []
    with _lock:
        memories = load()
        # Removals first: they may make room.
        for change in sorted(changes, key=lambda c: c["op"] != "remove"):
            try:
                if change["op"] == "add":
                    entry, extra = _add(memories, change["text"]), {}
                elif change["op"] == "update":
                    extra = {"before": change["was"]}
                    entry = _update(memories, change["id"], change["text"], change["was"])
                else:
                    entry, extra = _remove(memories, change["id"], change["was"]), {}
            except ApiError:
                continue
            done.append({"op": change["op"], "id": entry["id"], "text": entry["text"], **extra})
        if done:
            _save(memories)
    return done


def parse_backup(data):
    """The memories in a backup's memories.json, or None if it isn't one."""
    return data["memories"] if _valid(data) else None


def replace(memories):
    """Store ``memories`` from parse_backup in place of what is there."""
    now = _now()
    kept = [{"id": m["id"], "text": m["text"], "created": m.get("created") or now,
             "updated": m.get("updated") or now} for m in memories]
    with _lock:
        _save(kept)
