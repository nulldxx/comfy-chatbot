"""Server-driven runs: video stories, sequences and batches."""

from flask import Blueprint, jsonify, request

import generation_service
import grok
import image_store
from generation_service import apply_sequence_replacements
from persistence import slugify
from routes import parsers
from routes.decorators import login_required

bp = Blueprint("runs", __name__)


VIDEO_STORY_MIN_SECONDS = 0.5
VIDEO_STORY_MAX_SECONDS = 60.0


@bp.route("/api/video-story", methods=["POST"])
@login_required
def api_video_story():
    """Ask Grok for a /video-story: `count` consecutive clip prompts, each picking up
    where the previous clip's last frame leaves off, sized to `clip_seconds`.

    Grok only — nothing is generated. Runs as a background job (two Grok attempts can
    outlast the gunicorn worker timeout); the terminal "done" event carries `items`.
    """
    data = request.get_json(force=True) or {}
    try:
        master, count, replacements = parsers.parse_sequence_request(data)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    raw = data.get("clip_seconds", 5)
    try:
        clip_seconds = float(raw)
    except (ValueError, TypeError):
        return jsonify({"error": "clip_seconds must be a number"}), 400
    if not (VIDEO_STORY_MIN_SECONDS <= clip_seconds <= VIDEO_STORY_MAX_SECONDS):
        return jsonify({"error": f"clip_seconds must be between {VIDEO_STORY_MIN_SECONDS:g} "
                                 f"and {VIDEO_STORY_MAX_SECONDS:g}"}), 400

    def job(emit):
        emit(f"Asking Grok for a {count}-clip story…")
        items = grok.generate_video_story(master, count, clip_seconds)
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
    try:
        master, count, replacements = parsers.parse_sequence_request(data)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400

    recording_name = slugify(data.get("recordingName") or "")
    if not recording_name:
        return jsonify({"error": "A recording session name is required"}), 400

    video = bool(data.get("video"))

    gen_settings, err = parsers.parse_gen_settings(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    # After the storage check: the auto-video references resolve to files under it.
    auto, err = parsers.parse_sequence_auto(data, video)
    if err:
        return err

    job_id = generation_service.start_sequence_run_job(
        master, count, replacements, video, recording_name, gen_settings, auto=auto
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
        return jsonify({"error": "Expected a JSON object"}), 400

    recording_name = slugify(data.get("recordingName") or "")
    if not recording_name:
        return jsonify({"error": "A recording session name is required"}), 400

    # Before parsing: the steps' images and references resolve to files under it.
    err = image_store.output_storage_error()
    if err:
        return err

    parsed, err = parsers.parse_batch_run(data)
    if err:
        return err
    steps, settings, auto, seed = parsed

    job_id = generation_service.start_batch_run_job(steps, settings, recording_name, auto=auto, seed=seed)
    return jsonify({"job_id": job_id})
