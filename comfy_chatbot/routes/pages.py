"""The main page, the health check and the last-sent workflow."""

import secrets

from flask import Blueprint, jsonify, make_response, render_template

from comfy_chatbot import config
from comfy_chatbot.generation_service import get_last_sent_workflow
from comfy_chatbot.routes.decorators import login_required

bp = Blueprint("pages", __name__)


@bp.route("/")
@login_required
def index():
    return render_template(
        "index.html",
        default_server=config.COMFY_SERVER,
        default_server_os=config.COMFY_SERVER_OS,
        default_workflows={kind.key: kind.default for kind in config.WORKFLOW_KINDS.values()},
        build_version=config.BUILD_VERSION,
    )


@bp.route("/chat")
@login_required
def chat_app():
    """The LLM chats on their own, to install on a phone. See ADR/iphone-chat-app.md."""
    return render_template("chat.html", default_server=config.COMFY_SERVER)


@bp.route("/desktop")
@login_required
def desktop_app():
    """The LLM chats for the desktop client's small window. See ADR/desktop-chat-app.md."""
    nonce = secrets.token_urlsafe(16)
    response = make_response(render_template(
        "desktop.html", default_server=config.COMFY_SERVER, nonce=nonce))
    # Nothing on this page may reach past this server, whatever a model writes.
    response.headers["Content-Security-Policy"] = "; ".join((
        "default-src 'self'",
        f"script-src 'self' 'nonce-{nonce}'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' data: blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ))
    return response


@bp.route("/api/last-sent-workflow")
@login_required
def api_last_sent_workflow():
    """Return the last workflow submitted to ComfyUI with all replacements applied."""
    record = get_last_sent_workflow()
    if record is None:
        return jsonify({"error": "No workflow has been submitted yet"}), 404
    return jsonify({
        "workflow": record["workflow"],
        "workflow_name": record["workflow_name"],
        "server": record["server"],
        "submitted_at": record["submitted_at"],
    })


@bp.route("/health")
def health():
    return jsonify({"status": "healthy"})
