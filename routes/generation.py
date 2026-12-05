"""Routes that start a single generation job."""

from flask import Blueprint, jsonify, request, session

import catalogue
import character_sheet
import config
import generation_service
import image_store
from generation_pipeline import GenerationRequest, VideoSpec
from generation_service import get_last_seed
from image_store import resolve_draw_image, resolve_input_image, resolve_mask
from routes import parsers
from routes.decorators import login_required, requires_output_storage

bp = Blueprint("generation", __name__)


@bp.route("/api/generate", methods=["POST"])
@login_required
def api_generate():
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    if not raw_prompt:
        return jsonify({"error": "prompt is required"}), 400

    prompt, loras = catalogue.parse_loras_from_prompt(raw_prompt)
    if not prompt:
        return jsonify({"error": "Prompt is empty after removing LoRA tags"}), 400

    server_address = data.get("server") or config.COMFY_SERVER
    server_os      = data.get("server_os") or config.COMFY_SERVER_OS
    workflow_name  = data.get("workflow") or config.WORKFLOW_KINDS["generation"].default

    width  = data.get("width")
    height = data.get("height")
    if width is not None:
        try:
            width = int(width)
        except (ValueError, TypeError):
            return jsonify({"error": "width must be an integer"}), 400
    if height is not None:
        try:
            height = int(height)
        except (ValueError, TypeError):
            return jsonify({"error": "height must be an integer"}), 400

    steps, err = parsers.parse_steps(data)
    if err:
        return err

    seed, err = parsers.parse_seed(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    # A do-over passes the image it replaces so the result can inherit its mtime
    # and keep its place in mtime-ordered reviews/slideshow.
    preserve_mtime_from = (data.get("preserve_mtime_from") or "").strip() or None

    job_id = generation_service.start_generation_job(GenerationRequest(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["generation"].directory,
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
    raw_prompt = (data.get("prompt") or "").strip()
    if not raw_prompt:
        return jsonify({"error": "prompt is required"}), 400

    prompt, loras = catalogue.parse_loras_from_prompt(raw_prompt)
    if not prompt:
        return jsonify({"error": "Prompt is empty after removing LoRA tags"}), 400

    # Validated up front so an obviously-bad count fails fast, before any upload.
    count = data.get("count")
    if count is not None:
        try:
            count = int(count)
        except (TypeError, ValueError):
            return jsonify({"error": "count must be an integer"}), 400
        if count < 1 or count > 16:
            return jsonify({"error": "count must be between 1 and 16"}), 400

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    available = catalogue.list_workflows("facedetailer")
    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["facedetailer"].default, available, "face-detailer"
    )
    if err:
        return err

    server_address = data.get("server") or config.COMFY_SERVER
    server_os      = data.get("server_os") or config.COMFY_SERVER_OS
    denoise, err = parsers.parse_denoise(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    generation = GenerationRequest(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["facedetailer"].directory, input_image=image_path,
        preserve_mtime_from=safe, denoise=denoise,
    )
    if count and count > 1:
        job_id = generation_service.start_face_detail_super_job(generation, count)
    else:
        job_id = generation_service.start_generation_job(generation)
    return jsonify({"job_id": job_id})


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
        return jsonify({"error": "faces is required"}), 400
    if len(faces_in) > config.FACE_MULTI_MAX_FACES:
        return jsonify({"error": f"At most {config.FACE_MULTI_MAX_FACES} faces"}), 400

    parsed = []
    for i, face in enumerate(faces_in, 1):
        if not isinstance(face, dict):
            return jsonify({"error": f"Face {i} is malformed"}), 400
        raw_prompt = (face.get("prompt") or "").strip()
        prompt, loras = catalogue.parse_loras_from_prompt(raw_prompt)
        if not prompt:
            return jsonify({"error": f"Face {i} needs a prompt"}), 400
        token = (face.get("mask") or "").strip()
        if not token:
            return jsonify({"error": f"Face {i} has no mask"}), 400
        parsed.append({"prompt": prompt, "loras": loras, "token": token})

    margin = data.get("margin", 20)
    try:
        margin = int(margin)
    except (TypeError, ValueError):
        return jsonify({"error": "margin must be an integer"}), 400
    if margin < 0 or margin > config.FACE_MULTI_MAX_MARGIN:
        return jsonify({"error": f"margin must be between 0 and {config.FACE_MULTI_MAX_MARGIN}"}), 400

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["facedetailer"].default,
        catalogue.list_workflows("facedetailer"), "face-detailer",
    )
    if err:
        return err

    denoise, err = parsers.parse_denoise(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    # Mask tokens are single-use, so they are resolved last: a request rejected
    # above can be fixed and resent with the same tokens.
    resolved = []
    for face in parsed:
        mask_path, err = resolve_mask(face["token"], session.get("user"))
        if err:
            for done in resolved:
                done["mask"].unlink(missing_ok=True)
            return err
        resolved.append({"prompt": face["prompt"], "loras": face["loras"], "mask": mask_path})

    shared = GenerationRequest(
        "", [], data.get("server") or config.COMFY_SERVER,
        data.get("server_os") or config.COMFY_SERVER_OS, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["facedetailer"].directory, denoise=denoise,
    )
    job_id = generation_service.start_face_detail_multi_job(shared, resolved, image_path, margin)
    return jsonify({"job_id": job_id})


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
        return jsonify({"error": "panels is required"}), 400

    parsed, seen = [], set()
    for i, panel in enumerate(panels_in, 1):
        if not isinstance(panel, dict):
            return jsonify({"error": f"Panel {i} is malformed"}), 400
        key = panel.get("key")
        if key not in character_sheet.PANELS:
            return jsonify({"error": f"Unknown panel {key!r}"}), 400
        if key in seen:
            return jsonify({"error": f"Panel {key!r} given twice"}), 400
        seen.add(key)
        cached = None
        cached_url = (panel.get("cached") or "").strip()
        if cached_url:
            _, cached, err = resolve_input_image(cached_url)
            if err:
                if err[1] != 404:
                    return err
                cached = None           # gone since — just regenerate it
        prompt, loras = catalogue.parse_loras_from_prompt((panel.get("prompt") or "").strip())
        if cached is None and not prompt:
            label = character_sheet.PANELS[key]["label"]
            return jsonify({"error": f"{label} needs a prompt"}), 400
        parsed.append({"key": key, "prompt": prompt, "loras": loras, "cached": cached})

    compose = bool(data.get("compose"))

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    _, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["image2image"].default,
        catalogue.list_workflows("image2image"), "image2image",
    )
    if err:
        return err

    shared = GenerationRequest(
        "", [], data.get("server") or config.COMFY_SERVER,
        data.get("server_os") or config.COMFY_SERVER_OS, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["image2image"].directory, denoise=1.0,
    )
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

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    available = catalogue.list_workflows("upscaler")
    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["upscaler"].default, available, "upscaler"
    )
    if err:
        return err

    server_address = data.get("server") or config.COMFY_SERVER
    server_os      = data.get("server_os") or config.COMFY_SERVER_OS
    denoise, err = parsers.parse_denoise(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    job_id = generation_service.start_generation_job(GenerationRequest(
        "", [], server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["upscaler"].directory, input_image=image_path,
        preserve_mtime_from=safe, denoise=denoise,
    ))
    return jsonify({"job_id": job_id})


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
    raw_prompt = (data.get("prompt") or "").strip()
    prompt, loras = catalogue.parse_loras_from_prompt(raw_prompt)

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    available = catalogue.list_workflows("image2image")
    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["image2image"].default, available, "image2image"
    )
    if err:
        return err

    server_address = data.get("server") or config.COMFY_SERVER
    server_os      = data.get("server_os") or config.COMFY_SERVER_OS
    denoise, err = parsers.parse_denoise(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    job_id = generation_service.start_generation_job(GenerationRequest(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["image2image"].directory, input_image=image_path,
        preserve_mtime_from=safe, denoise=denoise,
    ))
    return jsonify({"job_id": job_id})


@bp.route("/api/image2video", methods=["POST"])
@login_required
def api_image2video():
    """Run an image2video workflow over a previously generated image.

    Like /api/image2image this loads a workflow from the image2video/ subdir and
    fills its <INPUT_IMAGE> placeholder with the source image, plus an optional
    <PROMPT>. No LoRA or denoise support in this initial implementation.
    """
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    prompt, _ = catalogue.parse_loras_from_prompt(raw_prompt)

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    _, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    # Optional end frame for first-frame/last-frame interpolation. When present the
    # i2v template's <INPUT_LAST_FRAME> guide is enabled; when absent the run is a
    # plain single-image image2video (see run_generation).
    last_frame_url = (data.get("last_frame") or "").strip()
    last_frame_path = None
    if last_frame_url:
        _, last_frame_path, err = resolve_input_image(last_frame_url)
        if err:
            return err

    # Reference assets from the /references table (image slots for the LTX face-ID
    # <REFERENCE_IMAGE_1>, plus the MiniMax H3 R2V video/audio slots). See run_generation
    # for how each is filled or stripped per the workflow's placeholders.
    references, err = parsers.resolve_references(data)
    if err:
        return err

    available = catalogue.list_workflows("image2video")
    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["image2video"].default, available, "image2video"
    )
    if err:
        return err

    server_address = data.get("server") or config.COMFY_SERVER
    server_os      = data.get("server_os") or config.COMFY_SERVER_OS

    vs, err = parsers.parse_video_settings(data)
    if err:
        return err
    assert vs is not None  # err is None here, so vs is populated

    # Optional steps override (from /video-settings). None = leave the workflow's
    # own sampler steps untouched; applied via apply_steps to every sampler node.
    steps, err = parsers.parse_steps(data)
    if err:
        return err

    # Per-run optimisation bypasses (also from /video-settings). Empty = run the
    # template's model chain as authored; see workflow.bypass_optimisation_nodes.
    disabled_opts, err = parsers.parse_video_opts(data)
    if err:
        return err

    seed, err = parsers.parse_seed(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    # Unlike image2image/upscale/face-detail, image2video does not replace its
    # source — the original image is kept alongside the new video — so the video
    # gets its own (newest) mtime rather than inheriting the source's position.
    job_id = generation_service.start_generation_job(GenerationRequest(
        prompt, [], server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["image2video"].directory, input_image=image_path,
        input_last_frame=last_frame_path,
        steps=steps, seed=seed, track_seed=True,
        video=VideoSpec.from_settings(vs),
        disabled_optimizations=disabled_opts,
        references=references,
    ))
    return jsonify({"job_id": job_id})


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
    raw_prompt = (data.get("prompt") or "").strip()
    if not raw_prompt:
        return jsonify({"error": "Prompt is required"}), 400
    prompt, _ = catalogue.parse_loras_from_prompt(raw_prompt)

    # Reference assets (see api_image2video). A text2video template using
    # <REFERENCE_IMAGE_1> has no source image to fall back on, so it needs one supplied.
    references, err = parsers.resolve_references(data)
    if err:
        return err

    available = catalogue.list_workflows("text2video")
    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["text2video"].default, available, "text2video"
    )
    if err:
        return err

    server_address = data.get("server") or config.COMFY_SERVER
    server_os      = data.get("server_os") or config.COMFY_SERVER_OS

    vs, err = parsers.parse_video_settings(data)
    if err:
        return err
    assert vs is not None  # err is None here, so vs is populated

    # Optional steps override (from /video-settings); see api_image2video.
    steps, err = parsers.parse_steps(data)
    if err:
        return err

    disabled_opts, err = parsers.parse_video_opts(data)
    if err:
        return err

    seed, err = parsers.parse_seed(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    job_id = generation_service.start_generation_job(GenerationRequest(
        prompt, [], server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["text2video"].directory,
        steps=steps, seed=seed, track_seed=True,
        video=VideoSpec.from_settings(vs),
        disabled_optimizations=disabled_opts,
        references=references,
    ))
    return jsonify({"job_id": job_id})


@bp.route("/api/inpaint", methods=["POST"])
@login_required
def api_inpaint():
    """Run an inpainting workflow over a previously generated image using a painted mask.

    Requires both an <INPUT_IMAGE> (the source image) and an <INPUT_MASK> (a B&W PNG
    where white = inpaint area) placeholder in the workflow template, plus the usual
    <PROMPT> / <lora:...> tags. The mask should be uploaded first via /api/upload-mask.
    """
    data = request.get_json(force=True)
    raw_prompt = (data.get("prompt") or "").strip()
    if not raw_prompt:
        return jsonify({"error": "inpainting prompt is required"}), 400
    prompt, loras = catalogue.parse_loras_from_prompt(raw_prompt)
    if not prompt:
        return jsonify({"error": "Prompt is empty after removing LoRA tags"}), 400

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    mask_token = (data.get("mask") or "").strip()
    if not mask_token:
        return jsonify({"error": "mask is required"}), 400
    mask_path, err = resolve_mask(mask_token, session.get("user"))
    if err:
        return err

    # Optional drawn-hint composite (original image + the user's pen strokes). When
    # present it becomes the ComfyUI INPUT_IMAGE in place of the original, while the
    # original `safe` filename is still used for preserve_mtime_from so the result
    # sorts/replaces correctly in the gallery. The temp file is consumed once.
    draw_token = (data.get("draw_token") or "").strip()
    draw_path = None
    if draw_token:
        draw_path, err = resolve_draw_image(draw_token, session.get("user"))
        if err:
            return err

    available = catalogue.list_workflows("inpainting")
    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["inpainting"].default, available, "inpainting"
    )
    if err:
        return err

    server_address = data.get("server") or config.COMFY_SERVER
    server_os      = data.get("server_os") or config.COMFY_SERVER_OS
    denoise, err = parsers.parse_denoise(data)
    if err:
        return err

    err = image_store.output_storage_error()
    if err:
        return err

    job_id = generation_service.start_generation_job(GenerationRequest(
        prompt, loras, server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["inpainting"].directory,
        input_image=draw_path or image_path, input_mask=mask_path,
        preserve_mtime_from=safe,
        denoise=denoise,
        cleanup_input_image=draw_path is not None,
    ))
    return jsonify({"job_id": job_id})


@bp.route("/api/remove", methods=["POST"])
@login_required
def api_remove():
    """Run an object-removal workflow (e.g. LaMa) over a previously generated image.

    Like /api/inpaint but without a required prompt — removal models fill in the
    background from context alone, so <PROMPT> is absent from the workflow template.
    """
    data = request.get_json(force=True)

    image_url = (data.get("image") or "").strip()
    if not image_url:
        return jsonify({"error": "image is required"}), 400
    safe, image_path, err = resolve_input_image(image_url)
    if err:
        return err

    mask_token = (data.get("mask") or "").strip()
    if not mask_token:
        return jsonify({"error": "mask is required"}), 400
    mask_path, err = resolve_mask(mask_token, session.get("user"))
    if err:
        return err

    available = catalogue.list_workflows("removal")
    workflow_name, err = catalogue.resolve_workflow(
        data.get("workflow") or config.WORKFLOW_KINDS["removal"].default, available, "removal"
    )
    if err:
        return err

    server_address = data.get("server") or config.COMFY_SERVER
    server_os      = data.get("server_os") or config.COMFY_SERVER_OS

    err = image_store.output_storage_error()
    if err:
        return err

    job_id = generation_service.start_generation_job(GenerationRequest(
        "", [], server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS["removal"].directory,
        input_image=image_path, input_mask=mask_path,
        preserve_mtime_from=safe,
    ))
    return jsonify({"job_id": job_id})
