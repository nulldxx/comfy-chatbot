"""The main page, the health check and the last-sent workflow."""

from flask import Blueprint, jsonify, render_template

import config
from generation_service import get_last_sent_workflow
from routes.decorators import login_required

bp = Blueprint("pages", __name__)


@bp.route("/")
@login_required
def index():
    return render_template(
        "index.html",
        default_server=config.COMFY_SERVER,
        default_server_os=config.COMFY_SERVER_OS,
        default_workflow=config.COMFY_WORKFLOW,
        default_face_workflow=config.COMFY_FACEDETAILER_WORKFLOW,
        default_upscale_workflow=config.COMFY_UPSCALER_WORKFLOW,
        default_image2image_workflow=config.COMFY_IMAGE2IMAGE_WORKFLOW,
        default_inpainting_workflow=config.COMFY_INPAINTING_WORKFLOW,
        default_image2video_workflow=config.COMFY_IMAGE2VIDEO_WORKFLOW,
        default_text2video_workflow=config.COMFY_TEXT2VIDEO_WORKFLOW,
        default_removal_workflow=config.COMFY_REMOVAL_WORKFLOW,
        build_version=config.BUILD_VERSION,
    )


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
