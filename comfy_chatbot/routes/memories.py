"""What the LLM chats remember about the user (memory_store.py)."""

from flask import Blueprint, jsonify, request

from comfy_chatbot import config, memory_store
from comfy_chatbot.routes import parsers
from comfy_chatbot.routes.decorators import login_required, requires_output_storage

bp = Blueprint("memories", __name__)


@bp.route("/api/memories")
@login_required
@requires_output_storage
def api_memories():
    return jsonify({"memories": memory_store.load(), "max_entries": config.MEMORY_MAX_ENTRIES,
                    "max_chars": config.MEMORY_MAX_CHARS})


@bp.route("/api/memories", methods=["POST"])
@login_required
@requires_output_storage
def api_memory_add():
    return jsonify(memory_store.add(parsers.json_object(request).get("text")))


@bp.route("/api/memories", methods=["DELETE"])
@login_required
@requires_output_storage
def api_memories_clear():
    memory_store.clear()
    return jsonify({"ok": True})


@bp.route("/api/memories/<ident>", methods=["PUT"])
@login_required
@requires_output_storage
def api_memory_update(ident):
    """Change a memory to ``text``. With ``was``, only if that is still its text (else 409)."""
    data = parsers.json_object(request)
    return jsonify(memory_store.update(ident, data.get("text"), data.get("was")))


@bp.route("/api/memories/<ident>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_memory_delete(ident):
    """Forget a memory. ``was`` is as for PUT."""
    data = parsers.json_object(request) if request.data else {}
    memory_store.remove(ident, data.get("was"))
    return jsonify({"ok": True})
