"""Server-driven runs: video stories, sequences and batches."""

from flask import Blueprint, jsonify, request

from comfy_chatbot import generation_service
from comfy_chatbot import image_store
from comfy_chatbot import prompt_writer
from comfy_chatbot.generation_service import apply_sequence_replacements
from comfy_chatbot.persistence import slugify
from comfy_chatbot.routes import parsers
from comfy_chatbot.routes.decorators import login_required
from comfy_chatbot.services.errors import ApiError

bp = Blueprint("runs", __name__)


VIDEO_STORY_MIN_SECONDS = 0.5
VIDEO_STORY_MAX_SECONDS = 60.0


def _recording_name(data):
    name = slugify(data.get("recordingName") or "")
    if not name:
        raise ApiError("A recording session name is required")
    return name


@bp.route("/api/video-story", methods=["POST"])
@login_required
def api_video_story():
    """Ask an LLM for a /video-story: `count` consecutive clip prompts, each picking up
    where the previous clip's last frame leaves off, sized to `clip_seconds`.

    ``llm: {model}`` names the Basalt model to ask, on the host of ``server``; without it
    Basalt's default is used. The model "grok" is Grok, which is deprecated.

    Text only — nothing is generated. Runs as a background job (two attempts can
    outlast the gunicorn worker timeout); the terminal "done" event carries `items`.
    """
    data = request.get_json(force=True) or {}
    # Parsed first: parse_sequence_request needs the choice to know whether the
    # profanity filter guards the master prompt (Grok) or not (a local model).
    llm = parsers.parse_sequence_llm(data)
    master, count, replacements = parsers.parse_sequence_request(data, llm)

    raw = data.get("clip_seconds", 5)
    try:
        clip_seconds = float(raw)
    except (ValueError, TypeError):
        raise ApiError("clip_seconds must be a number") from None
    if not (VIDEO_STORY_MIN_SECONDS <= clip_seconds <= VIDEO_STORY_MAX_SECONDS):
        raise ApiError(f"clip_seconds must be between {VIDEO_STORY_MIN_SECONDS:g} "
                       f"and {VIDEO_STORY_MAX_SECONDS:g}")

    server_address, _ = parsers.server_target(data)

    def job(emit, job_id):
        writer = generation_service.sequence_llm(job_id, llm, server_address, emit)
        emit(f"Asking {writer.name} for a {count}-clip story…")
        items = prompt_writer.generate_video_story(master, count, clip_seconds, llm=writer)
        # /sequence-replacement applies here exactly as it does to /video-sequence
        # shots (run_sequence_run). Music is always N/A, so only these two fields.
        for item in items:
            for key in ("description", "soundscape"):
                item[key] = apply_sequence_replacements(item.get(key, ""), replacements)
        return {"items": items, "master": master, "clip_seconds": clip_seconds}

    summary = "Video story: " + (master[:60] + ("…" if len(master) > 60 else ""))
    job_id = generation_service.start_background_job(job, kind="task", summary=summary)
    return jsonify({"job_id": job_id})


@bp.route("/api/sequence-run", methods=["POST"])
@login_required
def api_sequence_run():
    """Drive a whole /sequence (or /video-sequence) run server-side.

    Expands the master prompt AND generates every image on the server, appending
    each finished image to the <recordingName> chat file as it lands. The run
    therefore survives the browser closing and is recoverable via the sidebar.
    Returns a job_id the client watches over /api/progress/<job_id>; each image
    arrives as an SSE "image" event.
    """
    data = request.get_json(force=True)
    # Parsed first: parse_sequence_request needs the choice to know whether the
    # profanity filter guards the master prompt (Grok) or not (a local model).
    llm = parsers.parse_sequence_llm(data)
    master, count, replacements = parsers.parse_sequence_request(data, llm)
    recording_name = _recording_name(data)
    video = bool(data.get("video"))

    gen_settings = parsers.parse_gen_settings(data)
    image_store.require_output_storage()

    # After the storage check: the auto-video references resolve to files under it.
    auto = parsers.parse_sequence_auto(data, video)

    job_id = generation_service.start_sequence_run_job(
        master, count, replacements, video, recording_name, gen_settings, auto=auto, llm=llm
    )
    return jsonify({"job_id": job_id})


@bp.route("/api/batch-run", methods=["POST"])
@login_required
def api_batch_run():
    """Run a list of generation steps server-side, one after another.

    Backs the commands that used to loop in the browser (/iterations, /multi-prompt,
    /t2i-workflow-iterate, /i2v <N>, /face-detail <N>, /face-detail-session, and a plain
    prompt under /face-detail-auto). Like /api/sequence-run the run survives the browser
    closing and appends every result to <recordingName>; the client watches
    /api/progress/<job_id>.
    """
    data = request.get_json(force=True)
    if not isinstance(data, dict):
        raise ApiError("Expected a JSON object")

    recording_name = _recording_name(data)

    # Before parsing: the steps' images and references resolve to files under it.
    image_store.require_output_storage()

    steps, settings, auto, seed = parsers.parse_batch_run(data)

    job_id = generation_service.start_batch_run_job(steps, settings, recording_name, auto=auto, seed=seed)
    return jsonify({"job_id": job_id})
