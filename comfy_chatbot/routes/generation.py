"""Routes that start a single generation job."""

from flask import Blueprint, jsonify, request, session

from comfy_chatbot import catalogue
from comfy_chatbot import character_sheet
from comfy_chatbot import config
from comfy_chatbot import generation_service
from comfy_chatbot import image_store
from comfy_chatbot.generation_pipeline import GenerationRequest
from comfy_chatbot.generation_service import get_last_seed
from comfy_chatbot.image_store import (
    resolve_draw_image, resolve_input_image, resolve_input_video, resolve_mask)
from comfy_chatbot.routes import parsers
from comfy_chatbot.routes.decorators import login_required, requires_output_storage
from comfy_chatbot.services.errors import ApiError

bp = Blueprint("generation", __name__)


def _rework_request(data, kind, prompt, loras, *, takes_denoise=True, **inputs):
    """A GenerationRequest for a route that runs a ``kind`` template over images."""
    workflow_name = parsers.pick_workflow(kind, data.get("workflow"))
    server_address, server_os = parsers.server_target(data)
    if takes_denoise:
        inputs["denoise"] = parsers.parse_denoise(data)
    return GenerationRequest(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS[kind].directory, **inputs,
    )


def _start(generation):
    return jsonify({"job_id": generation_service.start_generation_job(generation)})


@bp.route("/api/generate", methods=["POST"])
@login_required
def api_generate():
    data = request.get_json(force=True)
    prompt, loras = parsers.require_prompt(data)
    server_address, server_os = parsers.server_target(data)
    width = parsers.parse_optional_int(data.get("width"), "width")
    height = parsers.parse_optional_int(data.get("height"), "height")
    steps = parsers.parse_steps(data)
    seed = parsers.parse_seed(data)
    image_store.require_output_storage()

    # A do-over passes the image it replaces so the result can inherit its mtime
    # and keep its place in mtime-ordered reviews/slideshow.
    preserve_mtime_from = (data.get("preserve_mtime_from") or "").strip() or None

    entry = config.WORKFLOW_KINDS["generation"]
    job_id = generation_service.start_generation_job(GenerationRequest(
        prompt, loras, server_address, server_os, data.get("workflow") or entry.default,
        workflow_dir=entry.directory,
        width=width, height=height, steps=steps, preserve_mtime_from=preserve_mtime_from,
        seed=seed, track_seed=True,
    ))
    return jsonify({"job_id": job_id})


@bp.route("/api/last-seed", methods=["GET"])
@login_required
def api_last_seed():
    """Return the seed of the most recent t2i/i2v/t2v generation (or null).

    Backs the /getseed command: the client reads this, then sends it back as
    ``seed`` on the next generation so the run is reproduced. The seed is sent as
    a *string* because seeds range up to 2**64-1 and a JSON number would lose
    precision in the browser (JS Number is exact only below 2**53), which would
    silently change the seed on the round trip. parse_seed accepts the string.
    """
    seed = get_last_seed()
    return jsonify({"seed": str(seed) if seed is not None else None})


@bp.route("/api/face-detail", methods=["POST"])
@login_required
def api_face_detail():
    """Run a face-detailer workflow over a previously generated image.

    The workflow is loaded from the facedetailer/ subdir and supports the usual
    <PROMPT> and <lora:...> tags plus an <INPUT_IMAGE> placeholder, which is
    filled with the uploaded source image.

    An optional ``count`` (2–16) runs the detailer that many times ("super" mode),
    returning all the variations together for a client-side tile picker; absent or
    1 keeps the ordinary single-generation + before/after slider path.
    """
    data = request.get_json(force=True)
    prompt, loras = parsers.require_prompt(data)
    # Validated up front so an obviously-bad count fails fast, before any upload.
    count = parsers.parse_optional_int(data.get("count"), "count")
    if count is not None and not 1 <= count <= 16:
        raise ApiError("count must be between 1 and 16")
    safe, image_path = parsers.require_image(data)
    generation = _rework_request(data, "facedetailer", prompt, loras, input_image=image_path,
                                 preserve_mtime_from=safe)
    image_store.require_output_storage()

    if count and count > 1:
        return jsonify({"job_id": generation_service.start_face_detail_super_job(generation, count)})
    return _start(generation)


@bp.route("/api/face-detail-multi", methods=["POST"])
@login_required
def api_face_detail_multi():
    """Face-detail up to four user-masked faces, each with its own prompt.

    Body: ``{image, workflow?, denoise?, margin?, faces: [{mask, prompt}],
    server?, server_os?}`` where each ``mask`` is a token from
    /api/upload-mask. The job crops a square around each mask, details it with
    the face-detailer workflow, and composites the results into one image.
    See ADR/multi-face-detail.md.
    """
    data = request.get_json(force=True) or {}
    faces_in = data.get("faces")
    if not isinstance(faces_in, list) or not faces_in:
        raise ApiError("faces is required")
    if len(faces_in) > config.FACE_MULTI_MAX_FACES:
        raise ApiError(f"At most {config.FACE_MULTI_MAX_FACES} faces")

    parsed = []
    for i, face in enumerate(faces_in, 1):
        if not isinstance(face, dict):
            raise ApiError(f"Face {i} is malformed")
        raw_prompt = (face.get("prompt") or "").strip()
        prompt, loras = catalogue.parse_loras_from_prompt(raw_prompt)
        if not prompt:
            raise ApiError(f"Face {i} needs a prompt")
        token = parsers.require_text(face, "mask", f"Face {i} has no mask")
        parsed.append({"prompt": prompt, "loras": loras, "token": token})

    margin = parsers.parse_optional_int(data.get("margin", 20), "margin")
    if margin is None:
        raise ApiError("margin must be an integer")
    if not 0 <= margin <= config.FACE_MULTI_MAX_MARGIN:
        raise ApiError(f"margin must be between 0 and {config.FACE_MULTI_MAX_MARGIN}")

    _, image_path = parsers.require_image(data)
    shared = _rework_request(data, "facedetailer", "", [])
    image_store.require_output_storage()

    # Mask tokens are single-use, so they are resolved last: a request rejected
    # above can be fixed and resent with the same tokens.
    resolved = []
    try:
        for face in parsed:
            resolved.append({"prompt": face["prompt"], "loras": face["loras"],
                             "mask": resolve_mask(face["token"], session.get("user"))})
    except ApiError:
        for done in resolved:
            done["mask"].unlink(missing_ok=True)
        raise

    job_id = generation_service.start_face_detail_multi_job(shared, resolved, image_path, margin)
    return jsonify({"job_id": job_id})


def _cached_panel(url):
    """The file of an already-generated panel, or None if it must be generated."""
    if not url:
        return None
    try:
        return resolve_input_image(url)[1]
    except ApiError as e:
        if e.status != 404:
            raise
        return None                     # gone since — just regenerate it


@bp.route("/api/character-sheet", methods=["POST"])
@login_required
@requires_output_storage
def api_character_sheet():
    """Build a character sheet from one portrait with the image2image workflow.

    Body: ``{image, workflow?, panels: [{key, prompt, cached?}], compose,
    server?, server_os?}``. Each panel key names a slot in
    ``character_sheet.PANELS``; a panel with a ``cached`` gallery URL is reused
    rather than regenerated (a cached file that has since gone is regenerated).
    ``compose`` composites the sheet at the end; the table's per-panel ↺ sends
    one uncached panel with ``compose: false``. See ADR/character-sheet.md.
    """
    data = request.get_json(force=True) or {}
    panels_in = data.get("panels")
    if not isinstance(panels_in, list) or not panels_in:
        raise ApiError("panels is required")

    parsed, seen = [], set()
    for i, panel in enumerate(panels_in, 1):
        if not isinstance(panel, dict):
            raise ApiError(f"Panel {i} is malformed")
        key = panel.get("key")
        if key not in character_sheet.PANELS:
            raise ApiError(f"Unknown panel {key!r}")
        if key in seen:
            raise ApiError(f"Panel {key!r} given twice")
        seen.add(key)
        cached = _cached_panel((panel.get("cached") or "").strip())
        prompt, loras = catalogue.parse_loras_from_prompt((panel.get("prompt") or "").strip())
        if cached is None and not prompt:
            raise ApiError(f"{character_sheet.PANELS[key]['label']} needs a prompt")
        parsed.append({"key": key, "prompt": prompt, "loras": loras, "cached": cached})

    compose = bool(data.get("compose"))
    _, image_path = parsers.require_image(data)
    shared = _rework_request(data, "image2image", "", [], takes_denoise=False, denoise=1.0)
    job_id = generation_service.start_character_sheet_job(shared, image_path, parsed, compose)
    return jsonify({"job_id": job_id})


@bp.route("/api/upscale", methods=["POST"])
@login_required
def api_upscale():
    """Run an upscaler workflow over a previously generated image.

    Like /api/face-detail this loads a workflow from the upscaler/ subdir and
    fills its <INPUT_IMAGE> placeholder with the uploaded source image — but it
    takes no prompt and no LoRA tags.
    """
    data = request.get_json(force=True)
    safe, image_path = parsers.require_image(data)
    generation = _rework_request(data, "upscaler", "", [], input_image=image_path,
                                 preserve_mtime_from=safe)
    image_store.require_output_storage()
    return _start(generation)


@bp.route("/api/video-upscale", methods=["POST"])
@login_required
def api_video_upscale():
    """Upscale a gallery video with a vid-upscaler workflow (/video-upscale).

    Body: ``{video, workflow?, model?, short_side?, quality?, format?, min_fps?}``. The
    result is a new video; the source is kept. See ADR/video-upscale.md.
    """
    data = request.get_json(force=True)
    _, video_path = resolve_input_video(parsers.require_text(data, "video", "video is required"))
    generation = _rework_request(data, "vid-upscaler", "", [], takes_denoise=False,
                                 input_video=video_path,
                                 upscale=parsers.parse_upscale_settings(data))
    image_store.require_output_storage()
    return _start(generation)


@bp.route("/api/image2image", methods=["POST"])
@login_required
def api_image2image():
    """Run an image2image workflow over a previously generated image.

    Like /api/face-detail this loads a workflow from the image2image/ subdir and
    fills its <INPUT_IMAGE> placeholder with the uploaded source image, plus the
    usual <PROMPT> and <lora:...> tags. Unlike face-detail the prompt is
    optional — the caller may re-run the workflow over the image with an empty
    prompt (e.g. when the original generation prompt isn't available).
    """
    data = request.get_json(force=True)
    prompt, loras = catalogue.parse_loras_from_prompt((data.get("prompt") or "").strip())
    safe, image_path = parsers.require_image(data)
    generation = _rework_request(data, "image2image", prompt, loras, input_image=image_path,
                                 preserve_mtime_from=safe)
    image_store.require_output_storage()
    return _start(generation)


@bp.route("/api/image2video", methods=["POST"])
@login_required
def api_image2video():
    """Run an image2video workflow over a previously generated image.

    Like /api/image2image this loads a workflow from the image2video/ subdir and
    fills its <INPUT_IMAGE> placeholder with the source image, plus an optional
    <PROMPT>. No LoRA or denoise support in this initial implementation.
    """
    data = request.get_json(force=True)
    prompt, _ = catalogue.parse_loras_from_prompt((data.get("prompt") or "").strip())
    _, image_path = parsers.require_image(data)

    # Optional end frame for first-frame/last-frame interpolation. When present the
    # i2v template's <INPUT_LAST_FRAME> guide is enabled; when absent the run is a
    # plain single-image image2video (see run_generation).
    last_frame_url = (data.get("last_frame") or "").strip()
    last_frame_path = resolve_input_image(last_frame_url)[1] if last_frame_url else None

    # Unlike image2image/upscale/face-detail, image2video does not replace its
    # source — the original image is kept alongside the new video — so the video
    # gets its own (newest) mtime rather than inheriting the source's position.
    generation = parsers.parse_video_request(
        data, "image2video", prompt,
        input_image=image_path, input_last_frame=last_frame_path)
    image_store.require_output_storage()
    return _start(generation)


@bp.route("/api/text2video", methods=["POST"])
@login_required
def api_text2video():
    """Run a text2video workflow from a prompt alone — no source image.

    This is /api/image2video minus the image plumbing. Templates live in the
    text2video/ subdir and carry no <INPUT_IMAGE>, so nothing needs uploading or
    stripping — the video comes from <PROMPT> plus the /video-settings slots.
    An optional <REFERENCE_IMAGE_1> is still supported (set via /references) for
    identity-preserving models; there's no first-frame to fall back on here, so a
    template using it needs a reference image supplied.
    """
    data = request.get_json(force=True)
    raw_prompt = parsers.require_text(data, "prompt", "Prompt is required")
    prompt, _ = catalogue.parse_loras_from_prompt(raw_prompt)
    generation = parsers.parse_video_request(data, "text2video", prompt)
    image_store.require_output_storage()
    return _start(generation)


@bp.route("/api/llm", methods=["POST"])
@login_required
def api_llm():
    """Answer a prompt in text. The "done" event carries ``text``.

    The prompt goes to the model as typed, LoRA tags and all. Nothing is written to the
    gallery, so this doesn't need the output volume. ``model`` is the one picked with a
    bare /llm; without it Basalt's default answers. ``image`` is an optional gallery image.
    """
    data = request.get_json(force=True)
    prompt = parsers.require_text(data, "prompt", "prompt is required")
    image_path = parsers.require_image(data)[1] if data.get("image") else None
    model = parsers.parse_llm_model(data.get("model"))
    server_address, _ = parsers.server_target(data)
    return jsonify({"job_id": generation_service.start_llm_question_job(
        prompt, image_path, model, server_address)})


@bp.route("/api/llm-chat", methods=["POST"])
@login_required
def api_llm_chat():
    """The next turn of an /llm-chat conversation. The "done" event carries ``messages``,
    what the turn added, and ``text``, the reply.

    The server keeps nothing between turns: ``messages`` is the whole conversation, ending
    with the new question. ``system`` applies to all of it.
    """
    data = request.get_json(force=True)
    messages = parsers.parse_chat_messages(data)
    system = data.get("system") or ""
    if not isinstance(system, str):
        raise ApiError("system must be text")
    model = parsers.parse_llm_model(data.get("model"))
    server_address, _ = parsers.server_target(data)
    return jsonify({"job_id": generation_service.start_llm_chat_turn(
        messages, system.strip(), model, server_address)})


@bp.route("/api/inpaint", methods=["POST"])
@login_required
def api_inpaint():
    """Run an inpainting workflow over a previously generated image using a painted mask.

    Requires both an <INPUT_IMAGE> (the source image) and an <INPUT_MASK> (a B&W PNG
    where white = inpaint area) placeholder in the workflow template, plus the usual
    <PROMPT> / <lora:...> tags. The mask should be uploaded first via /api/upload-mask.
    """
    data = request.get_json(force=True)
    prompt, loras = parsers.require_prompt(data, "inpainting prompt is required")
    safe, image_path = parsers.require_image(data)
    mask_path = resolve_mask(
        parsers.require_text(data, "mask", "mask is required"), session.get("user"))

    # Optional drawn-hint composite (original image + the user's pen strokes). When
    # present it becomes the ComfyUI INPUT_IMAGE in place of the original, while the
    # original `safe` filename is still used for preserve_mtime_from so the result
    # sorts/replaces correctly in the gallery. The temp file is consumed once.
    draw_token = (data.get("draw_token") or "").strip()
    draw_path = resolve_draw_image(draw_token, session.get("user")) if draw_token else None

    generation = _rework_request(
        data, "inpainting", prompt, loras,
        input_image=draw_path or image_path, input_mask=mask_path,
        preserve_mtime_from=safe, cleanup_input_image=draw_path is not None)
    image_store.require_output_storage()
    return _start(generation)


@bp.route("/api/remove", methods=["POST"])
@login_required
def api_remove():
    """Run an object-removal workflow (e.g. LaMa) over a previously generated image.

    Like /api/inpaint but without a required prompt — removal models fill in the
    background from context alone, so <PROMPT> is absent from the workflow template.
    """
    data = request.get_json(force=True)
    safe, image_path = parsers.require_image(data)
    mask_path = resolve_mask(
        parsers.require_text(data, "mask", "mask is required"), session.get("user"))
    generation = _rework_request(
        data, "removal", "", [], takes_denoise=False, input_image=image_path,
        input_mask=mask_path, preserve_mtime_from=safe)
    image_store.require_output_storage()
    return _start(generation)
