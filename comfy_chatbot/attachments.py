"""Uploads for LLM chats that were never sent. See ADR/llm-unsent-attachments.md.

Files are uploaded when they are attached, before the question is sent, so one that is removed
again or forgotten belongs to no chat and would outlive them all.
"""

import logging
import threading
import time
from pathlib import Path

from comfy_chatbot import config, documents, generation_service, persistence

log = logging.getLogger("comfy_chatbot.app")

# In the name of every upload for an LLM chat. Others may be in the /references table of a chat
# that isn't saved yet.
MARK = "_attach_"
KEEP_SECONDS = 7 * 24 * 60 * 60         # a page may be left open with files attached
SWEEP_SECONDS = 24 * 60 * 60

_sweep_lock = threading.Lock()
_next_sweep = 0.0


def _in_use():
    """Names of the files that a chat has. Raises OSError or ValueError if a chat can't be read."""
    # The question being answered first: once it is no longer listed, its chat is saved.
    asked = generation_service.attachments_being_asked()
    return asked | persistence.attachments_in_use(strict=True)


def _delete(path):
    path.unlink(missing_ok=True)
    if path.suffix.lower() == ".pdf":
        documents.text_path(path).unlink(missing_ok=True)


def delete_unsent(name):
    """Delete an upload for an LLM chat unless a chat has it. Returns whether it was deleted."""
    path = config.REFERENCES_DIR / name
    if MARK not in name or not path.is_file():
        return False
    try:
        if name in _in_use():
            return False
        _delete(path)
    except (OSError, ValueError) as e:
        log.warning("Could not delete an unsent attachment: %s", type(e).__name__)
        return False
    return True


def _may_be_leftover(path, before):
    if not path.is_file() or path.stat().st_mtime > before:
        return False
    if path.name.lower().endswith(".pdf.txt") and path.with_suffix("").is_file():
        return False                    # goes with its PDF
    # Uploads from before MARK. The /references table stores only video and sound here.
    return MARK in path.name or path.suffix.lower() in config.IMAGE_EXTS | config.DATA_EXTS


def sweep_if_due():
    """Delete old files that no chat has, at most once a day. Never raises for a bad file."""
    global _next_sweep
    with _sweep_lock:
        if time.monotonic() < _next_sweep:
            return
        _next_sweep = time.monotonic() + SWEEP_SECONDS
    try:
        before = time.time() - KEEP_SECONDS
        old = [p for p in Path(config.REFERENCES_DIR).glob("*") if _may_be_leftover(p, before)]
        if not old:
            return
        in_use = _in_use()
        unused = [p for p in old if p.name not in in_use]
        for path in unused:
            _delete(path)
        if unused:
            log.info("Deleted %d attachments that were never sent", len(unused))
    except (OSError, ValueError) as e:
        log.warning("Could not clear out unsent attachments: %s", type(e).__name__)
