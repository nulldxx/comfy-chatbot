"""LLM chats: asking the next question and changing a chat's settings. They are listed,
loaded, renamed and deleted with the image chats (routes/gallery.py)."""

from flask import Blueprint, jsonify, request

from comfy_chatbot import generation_service, llm_chats
from comfy_chatbot.routes import parsers
from comfy_chatbot.routes.decorators import login_required, requires_output_storage
from comfy_chatbot.services.errors import ApiError

bp = Blueprint("llm_chats", __name__)


@bp.route("/api/llm-chats/<name>/turn", methods=["POST"])
@login_required
@requires_output_storage
def api_llm_chat_turn(name):
    """Ask the next question: ``text`` and/or ``attachments`` ({kind, url, name}).

    The job streams the answer as "delta" events ("reset" means it starts again) and saves
    both. "done" carries ``text``, ``name`` (the chat may have been given a title),
    ``stopped`` and, if the model used its tools, ``steps``
    (ToolSets.steps), and ``memory``, the changes made to what is remembered (memory_store.apply). The other
    fields are as for PATCH, and apply to a new chat.

    A "permission" event ({id, ability, title, detail, note}) means the model waits for the
    user to allow a tool; "permission_closed" ({id, allowed}) that it no longer does.
    """
    name = parsers.parse_chat_name(name)
    data = parsers.json_object(request)
    text = data.get("text") or ""
    if not isinstance(text, str):
        raise ApiError("text must be text")
    question = {"role": "user", "content": text.strip()}
    attachments = parsers.parse_attachments(data)
    if attachments:
        question["attachments"] = attachments
    elif not question["content"]:
        raise ApiError("A message is required")
    system, settings = parsers.parse_llm_chat_settings(data)
    llm_chats.check_attachments(attachments)
    server_address, _ = parsers.server_target(data)
    return jsonify({"job_id": generation_service.start_llm_chat_turn(
        name, question, system, settings, server_address)})


@bp.route("/api/llm-chats/<name>", methods=["PATCH"])
@login_required
@requires_output_storage
def api_llm_chat_settings(name):
    """Save a chat's ``system`` prompt, ``model`` (null = the default), server and
    ``memory`` (whether the chat uses and adds to what is remembered about the user; false if
    absent)."""
    name = parsers.parse_chat_name(name)
    system, settings = parsers.parse_llm_chat_settings(parsers.json_object(request))
    llm_chats.update_settings(name, system=system, settings=settings)
    return jsonify({"ok": True})


@bp.route("/api/llm-chats/<name>/images", methods=["POST"])
@login_required
@requires_output_storage
def api_llm_chat_image(name):
    """Make a picture that the model proposed: the ``id`` of its step, and the ``prompt``, which
    the user may have changed. This is the only thing that starts one. Returns an ordinary image
    job, whose "done" has the ``files`` added to the step."""
    name = parsers.parse_chat_name(name)
    data = parsers.json_object(request)
    proposal, prompt = data.get("id"), data.get("prompt")
    if not isinstance(proposal, str) or not isinstance(prompt, str) or not prompt.strip():
        raise ApiError("An id and a prompt are required")
    return jsonify({"job_id": generation_service.start_llm_image(
        name, proposal, prompt.strip())})


@bp.route("/api/tool-permission/<job_id>", methods=["POST"])
@login_required
def api_tool_permission(job_id):
    """Answer a turn's "permission" event: its ``id``, and ``allow``. A yes lasts for the life
    of the chat, a no for this answer. 409 if it is no longer waiting for one."""
    data = parsers.json_object(request)
    request_id, allow = data.get("id"), data.get("allow")
    if not isinstance(request_id, str) or not isinstance(allow, bool):
        raise ApiError("An id, and allow as true or false, are required")
    generation_service.answer_permission(job_id, request_id, allow)
    return jsonify({"ok": True})
