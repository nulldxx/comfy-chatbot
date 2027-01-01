"""Request parsers for the generation, sequence and batch routes.

Each returns the parsed value and raises ApiError for a bad request. The order the
routes call them in decides which fault is reported when a request has several.
"""

from comfy_chatbot import catalogue
from comfy_chatbot import config
from comfy_chatbot import profanity
from comfy_chatbot.generation_pipeline import (
    AutoUpscale, GenerationRequest, ReferenceSet, UpscaleSpec, VideoSpec)
from comfy_chatbot.generation_service import BATCH_STEP_KINDS
from comfy_chatbot.image_store import resolve_input_image, resolve_reference
from comfy_chatbot.llm_chats import MAX_ATTACHMENTS
from comfy_chatbot.persistence import slugify
from comfy_chatbot.services.errors import ApiError


def server_target(block):
    """(address, os) of the ComfyUI server a request names, else the configured one."""
    return (block.get("server") or config.COMFY_SERVER,
            block.get("server_os") or config.COMFY_SERVER_OS)


def pick_workflow(kind, wanted):
    """Resolve a requested template of a kind (a key of config.WORKFLOW_KINDS)."""
    entry = config.WORKFLOW_KINDS[kind]
    return catalogue.resolve_workflow(
        wanted or entry.default, catalogue.list_workflows(kind), entry.label)


def require_text(data, key, message):
    """A required string field, stripped."""
    value = (data.get(key) or "").strip()
    if not value:
        raise ApiError(message)
    return value


def require_prompt(data, missing="prompt is required"):
    """(prompt, loras) for a route whose prompt must survive removing its LoRA tags."""
    prompt, loras = catalogue.parse_loras_from_prompt(require_text(data, "prompt", missing))
    if not prompt:
        raise ApiError("Prompt is empty after removing LoRA tags")
    return prompt, loras


def require_image(data):
    """(safe_name, path) of the gallery image in ``data["image"]``."""
    return resolve_input_image(require_text(data, "image", "image is required"))


def parse_optional_int(raw, label, minimum=None):
    if raw is None:
        return None
    try:
        value = int(raw)
    except (ValueError, TypeError):
        raise ApiError(f"{label} must be an integer") from None
    if minimum is not None and value < minimum:
        raise ApiError(f"{label} must be >= {minimum}")
    return value


def parse_denoise(data):
    """The optional denoise param, or None."""
    raw_denoise = data.get("denoise")
    try:
        denoise = float(raw_denoise) if raw_denoise is not None else None
    except (TypeError, ValueError):
        raise ApiError("denoise must be a number") from None
    if denoise is not None and not (0.0 <= denoise <= 1.0):
        raise ApiError("denoise must be between 0.0 and 1.0")
    return denoise


def parse_steps(data):
    """An optional sampler-steps override. None means "leave the workflow's own"."""
    steps = data.get("steps")
    if steps is None:
        return None
    try:
        steps = int(steps)
        if steps < 1:
            raise ValueError
    except (ValueError, TypeError):
        raise ApiError("steps must be a positive integer") from None
    return steps


def parse_seed(data):
    """An optional reuse-seed, set by the client's /getseed command to reproduce the
    previous generation's seed. None means "randomize as usual".
    """
    seed = data.get("seed")
    if seed is None:
        return None
    try:
        seed = int(seed)
        if not (0 <= seed < 2**64):
            raise ValueError
    except (ValueError, TypeError):
        raise ApiError("seed must be an integer in [0, 2**64)") from None
    return seed


def parse_video_settings(data):
    """Extract and validate the video settings from a JSON request dict.

    All values are optional; when present they fill the
    <DURATION>/<FRAMES>/<FPS> and <VIDEO_WIDTH>/<VIDEO_HEIGHT> placeholders in
    image2video workflows. The client (/video-settings) keeps duration/frames/fps
    mutually consistent (frames = duration × fps), so this only sanity-checks each
    value individually. Video resolution is kept distinct from the image-resolution
    path (width/height) since video models have very different size constraints.

    Returns a dict with keys duration, frames, fps, video_width, video_height.
    """
    def _pos_int(raw, label):
        value = int(raw) if raw is not None else None
        if value is not None and value < 1:
            raise ValueError(f"{label} must be a positive integer")
        return value

    try:
        raw_duration = data.get("duration")
        duration = float(raw_duration) if raw_duration is not None else None
    except (TypeError, ValueError):
        raise ApiError("duration must be a number") from None
    if duration is not None and duration <= 0:
        raise ApiError("duration must be positive")
    try:
        frames       = _pos_int(data.get("frames"),       "frames")
        fps          = _pos_int(data.get("fps"),          "fps")
        video_width  = _pos_int(data.get("video_width"),  "video_width")
        video_height = _pos_int(data.get("video_height"), "video_height")
    except (TypeError, ValueError) as e:
        msg = str(e) if str(e).endswith("positive integer") else "frames, fps and video resolution must be integers"
        raise ApiError(msg) from None
    return {
        "duration": duration, "frames": frames, "fps": fps,
        "video_width": video_width, "video_height": video_height,
    }


def parse_video_opts(data):
    """Extract the per-run optimisation toggles from a JSON request dict.

    The client (/video-settings) sends "video_opts" as {key: bool} over the keys in
    VIDEO_OPTIMIZATIONS. We return the set of keys that are switched OFF, because that
    is what the workflow layer acts on (bypass_optimisation_nodes removes those nodes).

    An absent "video_opts" therefore disables nothing and the template runs exactly as
    authored — which is what an older client, or a non-video job, should get.

    Returns the set of disabled keys.
    """
    raw = data.get("video_opts")
    if raw is None:
        return set()
    if not isinstance(raw, dict):
        raise ApiError("video_opts must be an object")
    unknown = sorted(set(raw) - set(config.VIDEO_OPTIMIZATIONS))
    if unknown:
        raise ApiError(f"unknown video optimisation(s): {', '.join(unknown)}")
    return {key for key, on in raw.items() if not on}


def _choice(block, key, choices, default):
    value = block.get(key, default)
    if not isinstance(value, str) or value not in choices:
        raise ApiError(f"{key} must be one of: {', '.join(choices)}")
    return value


def _number_between(block, key, low, high, default, kind):
    try:
        value = kind(block.get(key, default))
        in_range = low <= value <= high         # False for NaN too
    except (TypeError, ValueError, OverflowError):
        in_range = False
    if not in_range:
        raise ApiError(f"{key} must be a number between {low} and {high}")
    return value


def parse_upscale_settings(block):
    """The /video-upscale-settings values as an UpscaleSpec. The limits and defaults are
    the TopazVideoUpscale node's."""
    model = _choice(block, "model", config.VIDEO_UPSCALE_MODELS, "rhea")
    container = _choice(block, "format", config.VIDEO_UPSCALE_FORMATS, "webm")
    short_side = _number_between(block, "short_side", 256, 4320, 1080, int)
    if short_side % 2:
        raise ApiError("short_side must be even")
    return UpscaleSpec(
        model=config.VIDEO_UPSCALE_MODELS[model], short_side=short_side,
        quality=_number_between(block, "quality", 1, 51, 26, int),
        format=config.VIDEO_UPSCALE_FORMATS[container], container=container,
        min_fps=_number_between(block, "min_fps", 0, 120, 24, float),
    )


def parse_auto_upscale(block):
    """The optional ``autoUpscale`` block of a video request (sent while /video-settings
    has automatic upscaling on), or None."""
    raw = block.get("autoUpscale")
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ApiError("autoUpscale must be an object")
    return AutoUpscale(
        workflow_name=pick_workflow("vid-upscaler", raw.get("workflow")),
        workflow_dir=config.WORKFLOW_KINDS["vid-upscaler"].directory,
        spec=parse_upscale_settings(raw),
    )


def parse_video_params(block):
    """The video fields every route that renders video reads from one block: the
    /video-settings slots, the steps override, the optimisation bypasses and automatic
    upscaling.
    References are resolved separately, because routes check them at different points.
    """
    return {
        **parse_video_settings(block),
        # None leaves the workflow's own sampler steps; see workflow.apply_steps.
        "steps": parse_steps(block),
        # Empty runs the template's model chain as authored.
        "disabled_optimizations": parse_video_opts(block),
        "auto_upscale": parse_auto_upscale(block),
    }


def parse_video_request(data, kind, prompt, **inputs):
    """Everything /api/image2video and /api/text2video share, as a GenerationRequest.

    ``inputs`` carries what only image2video has: the source and end-frame images.
    """
    # The /references table: image slot 1 for the LTX face-ID templates, the rest for
    # MiniMax H3 R2V. See generation_pipeline for how each is filled or stripped.
    references = resolve_references(data)
    workflow_name = pick_workflow(kind, data.get("workflow"))
    server_address, server_os = server_target(data)
    params = parse_video_params(data)
    return GenerationRequest(
        prompt, [], server_address, server_os, workflow_name,
        workflow_dir=config.WORKFLOW_KINDS[kind].directory,
        steps=params["steps"], seed=parse_seed(data), track_seed=True,
        video=VideoSpec.from_settings(params),
        disabled_optimizations=params["disabled_optimizations"],
        auto_upscale=params["auto_upscale"],
        references=references, **inputs,
    )


def resolve_references(data):
    """Resolve the /references table payload into a ReferenceSet.

    The client sends a ``references`` object (MiniMax H3 R2V): ``images`` (up to 9
    gallery image URLs), ``videos`` (up to 3 gallery or uploaded /references-file video
    URLs), ``videoTracks`` (a {video, audio} flag pair per video slot) and ``audios``
    (up to 3 uploaded /references-file audio URLs). Each URL is resolved to a local Path
    with the extension class appropriate to its slot; missing/empty slots stay None and
    _run_generation_core fills or strips per the workflow's placeholders.

    A reference video is ONE file with two tracks, not two files: its URL is resolved
    once, as a video, and the same Path is written into ``videos`` and
    ``video_audios`` according to that slot's flags. Downstream, "the
    same Path in both" means the clip uploads to ComfyUI once and both tracks are used;
    one side None means only that track is wanted. A slot with both flags off is
    inactive and never resolved at all. An absent ``videoTracks`` key (a stale browser
    tab across a deploy) is read as video-track-only.

    A hard cap of REFERENCE_MAX_FILES files in total is enforced — the MiniMax H3 limit
    — rejecting the request rather than submitting an over-budget job. A video charges
    once per track it feeds, so a both-tracks clip costs 2.

    Returns a ReferenceSet.
    """
    refs = data.get("references") or {}
    slot_specs = [
        ("images", config.IMAGE_EXTS, 9),
        ("audios", config.AUDIO_EXTS, 3),
    ]
    videos_in = list((refs.get("videos") or [])[:3])
    tracks_in = refs.get("videoTracks")

    def _tracks(i, url):
        """(use_video, use_audio) for video slot i."""
        if not url:
            return False, False
        if not isinstance(tracks_in, list):
            return True, False                      # pre-checkbox client
        t = tracks_in[i] if i < len(tracks_in) and isinstance(tracks_in[i], dict) else {}
        return bool(t.get("video")), bool(t.get("audio"))

    total = sum(
        sum(1 for url in (refs.get(key) or [])[:cap] if url)
        for key, _, cap in slot_specs
    )
    total += sum(sum(_tracks(i, url)) for i, url in enumerate(videos_in))
    if total > config.REFERENCE_MAX_FILES:
        raise ApiError(f"Too many reference files ({total}); "
                       f"the limit is {config.REFERENCE_MAX_FILES} in total.")

    slots: dict[str, list] = {key: [None] * cap for key, _, cap in slot_specs}
    slots["videos"] = [None] * 3
    slots["video_audios"] = [None] * 3

    for key, exts, cap in slot_specs:
        for i, url in enumerate((refs.get(key) or [])[:cap]):
            if not url:
                continue
            slots[key][i] = resolve_reference(url, exts)

    for i, url in enumerate(videos_in):
        use_video, use_audio = _tracks(i, url)
        if not (use_video or use_audio):
            continue
        path = resolve_reference(url, config.VIDEO_EXTS)
        if use_video:
            slots["videos"][i] = path
        if use_audio:
            slots["video_audios"][i] = path

    return ReferenceSet(**slots)


def parse_sequence_request(data, llm):
    """Validate a /sequence-style request, returning (master, count, replacements).

    ``llm`` is the parsed /llm model choice from ``parse_sequence_llm`` — None
    for Grok. The master prompt is the one thing here that leaves the box: it's
    posted verbatim to Grok, so it's what the optional profanity filter guards —
    but only for a Grok run. A local model never sees the prompt leave the
    appliance, so the check is skipped for those.
    """
    master = require_text(data, "prompt", "A master prompt is required")

    if llm is None:
        blocked = profanity.check(master)
        if blocked:
            raise ApiError(blocked)

    try:
        count = int(data.get("count", 15))
    except (ValueError, TypeError):
        count = 15
    count = max(1, min(count, 64))

    # Replacements arrive as a list of [from, to] pairs applied to each prompt
    # after it comes back from Grok.
    replacements = parse_replacement_pairs(data.get("replacements"))

    return master, count, replacements


def parse_llm_model(value):
    """A Basalt model's name, or None for "not picked"."""
    if value is None or value == "":
        return None
    if not isinstance(value, str) or not value.strip() or len(value) > 200 or not value.isprintable():
        raise ApiError("Invalid LLM model name")
    return value.strip()


def json_object(request):
    """The request's JSON body, which must be an object."""
    data = request.get_json(force=True)
    if not isinstance(data, dict):
        raise ApiError("The request must be a JSON object")
    return data


def parse_chat_name(name):
    if not name or slugify(name) != name:
        raise ApiError("Invalid chat name")
    return name


def parse_attachments(data):
    """The {kind, url, name} attachments of a question to an LLM chat."""
    items = data.get("attachments") or []
    if not isinstance(items, list) or len(items) > MAX_ATTACHMENTS:
        raise ApiError(f"attachments must be a list of at most {MAX_ATTACHMENTS} files")
    out = []
    for item in items:
        if not isinstance(item, dict) or not all(
                isinstance(item.get(key), str) for key in ("kind", "url", "name")):
            raise ApiError("Each attachment needs a kind, a url and a name")
        out.append({"kind": item["kind"], "url": item["url"], "name": item["name"][:200]})
    return out


def parse_llm_chat_settings(data):
    """(system prompt, settings to save) of an LLM chat."""
    system = data.get("system") or ""
    if not isinstance(system, str):
        raise ApiError("system must be text")
    server = {key: data.get(field) for key, field in (
        ("name", "server_name"), ("address", "server"), ("os", "server_os"))}
    if any(value is not None and not isinstance(value, str) for value in server.values()):
        raise ApiError("server must be text")
    web = data.get("web", False)
    if not isinstance(web, bool):
        raise ApiError("web must be true or false")
    memory = data.get("memory", False)
    if not isinstance(memory, bool):
        raise ApiError("memory must be true or false")
    return system.strip(), {"web": web, "memory": memory, "model": parse_llm_model(data.get("model")),
                            "server": server if server["address"] else None}


def parse_sequence_llm(data):
    """The /llm model choice in ``data["llm"]``: {model}, or None for Grok.

    Grok is deprecated and has to be named. With nothing picked the model is None, meaning
    Basalt's default, so a request that says nothing never leaves the box.
    """
    block = data.get("llm")
    if block is None:
        return {"model": None}
    if not isinstance(block, dict):
        raise ApiError("llm must be an object")
    model = parse_llm_model(block.get("model"))
    if model is not None and model.lower() == "grok":
        return None
    return {"model": model}


def parse_gen_settings(data):
    """Extract per-image generation settings for a sequence run from the request.

    Every prompt in the run is generated with these shared settings. Falls back to
    the server-configured defaults, mirroring api_generate.
    """
    settings = data.get("settings") or {}
    image = parse_image_settings(settings)
    server_address, server_os = server_target(settings)
    return {
        "server": server_address,
        "server_os": server_os,
        "workflow": settings.get("workflow") or config.WORKFLOW_KINDS["generation"].default,
        **image,
    }


def parse_image_settings(block):
    """The still-image (t2i) settings shared by sequence and batch runs:
    {width, height, steps, extraPrompt}.
    """
    return {
        "width": parse_optional_int(block.get("width"), "width"),
        "height": parse_optional_int(block.get("height"), "height"),
        "steps": parse_optional_int(block.get("steps"), "steps", minimum=1),
        # Appended to every generated prompt server-side, matching the client's
        # runGeneration behaviour for a single prompt.
        "extraPrompt": (block.get("extraPrompt") or "").strip() or None,
    }


def parse_replacement_pairs(raw):
    """[from, to] pairs from a request, dropping malformed ones and empty froms."""
    return [
        (str(pair[0]), str(pair[1]))
        for pair in raw or []
        if isinstance(pair, (list, tuple)) and len(pair) == 2 and pair[0]
    ]


def parse_auto_face(data):
    """Validate an optional ``autoFaceDetail`` block (sent while /face-detail-auto is on).

    Shared by sequence and batch runs. Returns {"face": {...}} or {}.
    """
    face = data.get("autoFaceDetail")
    if not isinstance(face, dict):
        return {}
    return {"face": {
        "workflow": pick_workflow("facedetailer", face.get("workflow")),
        "workflow_dir": config.WORKFLOW_KINDS["facedetailer"].directory,
        "denoise": parse_denoise(face),
        "prompt": (face.get("prompt") or "").strip() or None,
        "replacements": parse_replacement_pairs(face.get("replacements")),
    }}


def parse_sequence_auto(data, video):
    """Validate a sequence run's optional per-shot follow-up passes.

    ``autoFaceDetail`` (sent while /face-detail-auto is on) face-details each still in
    place; ``autoVideo`` (sent while /video-sequence-auto is on) then image2videos it, and
    is ignored unless this is a /video-sequence run. The prompts themselves are built
    per shot on the job thread (prompt_builders), since Grok hasn't written them yet —
    everything else is validated here, so a bad setting is a 400 before Grok is called.

    Returns {"face": {...}?, "video": {...}?}.
    """
    auto = parse_auto_face(data)

    vid = data.get("autoVideo")
    if video and isinstance(vid, dict):
        auto["video"] = {
            "workflow": pick_workflow("image2video", vid.get("workflow")),
            "workflow_dir": config.WORKFLOW_KINDS["image2video"].directory,
            **parse_video_params(vid),
            "references": resolve_references(vid),
            "audio": vid.get("audio") is not False,
            "override_prompt": (vid.get("overridePrompt") or "").strip() or None,
            "replacements": parse_replacement_pairs(vid.get("replacements")),
        }

    return auto


def _batch_error(i, message):
    return ApiError(f"Step {i}: {message}")


def _parse_batch_video_meta(raw):
    """A step's source videoMeta, passed through for recording. The client sends
    state.imageVideoMeta as-is, which may still be the legacy {action, audio} shape —
    normalizeVideoMeta reads either on the way back — so only the type is enforced."""
    if not isinstance(raw, dict):
        return None
    return {str(k): str(v) if v is not None else "" for k, v in raw.items()}


def parse_batch_run(data):
    """Validate a /api/batch-run request into (steps, settings, auto, seed).

    Every step is resolved here — workflow against its kind's allowlist, input images
    to Paths, prompts checked non-empty — and each settings block is validated only if
    a step needs it, so a bad request is a 400 before any job starts. See
    generation_service.run_batch_run for how the resolved shapes are consumed.

    Returns (steps, settings, auto, seed).
    """
    raw_steps = data.get("steps")
    if not isinstance(raw_steps, list) or not raw_steps:
        raise ApiError("steps must be a non-empty list")
    if len(raw_steps) > config.BATCH_MAX_STEPS:
        raise ApiError(
            f"Too many steps ({len(raw_steps)}); the limit is {config.BATCH_MAX_STEPS}.")

    settings_in = data.get("settings") or {}
    if not isinstance(settings_in, dict):
        raise ApiError("settings must be an object")
    kinds = set()
    for i, step in enumerate(raw_steps, start=1):
        if not isinstance(step, dict) or step.get("kind") not in BATCH_STEP_KINDS:
            kind = step.get("kind") if isinstance(step, dict) else None
            raise _batch_error(i, f"unknown step kind: {kind}")
        kinds.add(step["kind"])

    t2i_in = settings_in.get("t2i") or {}
    video_in = settings_in.get("video") or {}
    face_in = settings_in.get("face") or {}
    server_address, server_os = server_target(settings_in)
    settings = {"server": server_address, "server_os": server_os}

    if "t2i" in kinds:
        settings["t2i"] = parse_image_settings(t2i_in)

    if kinds & {"t2v", "i2v"}:
        settings["video"] = {**parse_video_params(video_in),
                             "references": resolve_references(video_in)}

    if "face-detail" in kinds:
        settings["face"] = {"denoise": parse_denoise(face_in)}

    # Each step kind's workflow kind and requested default, and the allowlists, listed
    # once per request rather than per step. t2i isn't allowlisted, matching
    # /api/generate and /api/sequence-run.
    workflow_kinds = {
        "t2i": ("generation", t2i_in.get("workflow")),
        "t2v": ("text2video", video_in.get("t2vWorkflow")),
        "i2v": ("image2video", video_in.get("i2vWorkflow")),
        "face-detail": ("facedetailer", face_in.get("workflow")),
    }
    available = {kind: catalogue.list_workflows(workflow_kinds[kind][0])
                 for kind in kinds - {"t2i"}}

    steps = []
    for i, raw in enumerate(raw_steps, start=1):
        kind = raw["kind"]
        prompt = str(raw.get("prompt") or "").strip()
        workflow_kind, default_wf = workflow_kinds[kind]
        entry = config.WORKFLOW_KINDS[workflow_kind]
        wanted = str(raw.get("workflow") or "").strip() or default_wf or entry.default
        workflow_name = wanted
        if kind != "t2i":
            workflow_name = catalogue.resolve_workflow(wanted, available[kind], entry.label)

        clean, _ = catalogue.parse_loras_from_prompt(prompt)
        if kind in ("t2i", "face-detail", "t2v") and not prompt:
            raise _batch_error(i, "prompt is required")
        if kind in ("t2i", "face-detail") and not clean:
            raise _batch_error(i, "prompt is empty after removing LoRA tags")

        step = {"kind": kind, "prompt": prompt, "workflow": workflow_name,
                "workflow_dir": entry.directory,
                "label": str(raw.get("label") or "")[:200]}

        if kind in ("i2v", "face-detail"):
            image_url = str(raw.get("image") or "").strip()
            if not image_url:
                raise _batch_error(i, "image is required")
            safe, image_path = resolve_input_image(image_url)
            step["input_image"] = image_path
            # The URLs, not just the Paths, so a video's ↺ can re-run it (videoSources).
            step["image_url"] = image_url
            step["source_prompt"] = str(raw.get("sourcePrompt") or "")
            step["video_meta"] = _parse_batch_video_meta(raw.get("videoMeta"))
            if kind == "face-detail":
                step["preserve_mtime_from"] = safe
            else:
                step["input_last_frame"] = None
                last_frame_url = str(raw.get("last_frame") or "").strip()
                if last_frame_url:
                    _, step["input_last_frame"] = resolve_input_image(last_frame_url)
                    step["last_frame_url"] = last_frame_url
        steps.append(step)

    auto = parse_auto_face(data) if "t2i" in kinds else {}
    seed = parse_seed(data)

    # What the session file stores as its settings on first write — JSON-safe, and the
    # same shape a sequence run stores.
    settings["record"] = {
        "server": settings["server"], "server_os": settings["server_os"],
        "workflow": t2i_in.get("workflow") or config.WORKFLOW_KINDS["generation"].default,
        **(settings.get("t2i") or {}),
    }
    return steps, settings, auto, seed
