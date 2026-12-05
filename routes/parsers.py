"""Request parsers for the generation, sequence and batch routes."""

from functools import partial

from flask import jsonify

import catalogue
import config
import profanity
from generation_pipeline import ReferenceSet
from generation_service import BATCH_STEP_KINDS
from image_store import resolve_input_image, resolve_reference


def parse_denoise(data):
    """Extract and validate the denoise param from a JSON request dict.

    Returns (denoise_float_or_None, None) on success, or (None, error_response) on failure.
    """
    raw_denoise = data.get("denoise")
    try:
        denoise = float(raw_denoise) if raw_denoise is not None else None
        if denoise is not None and not (0.0 <= denoise <= 1.0):
            return None, (jsonify({"error": "denoise must be between 0.0 and 1.0"}), 400)
    except (TypeError, ValueError):
        return None, (jsonify({"error": "denoise must be a number"}), 400)
    return denoise, None


def parse_steps(data):
    """Extract and validate an optional sampler-steps override from a request dict.

    Returns (steps_int_or_None, None) on success, or (None, error_response) on
    failure. None means "leave the workflow's own steps untouched".
    """
    steps = data.get("steps")
    if steps is None:
        return None, None
    try:
        steps = int(steps)
        if steps < 1:
            raise ValueError
    except (ValueError, TypeError):
        return None, (jsonify({"error": "steps must be a positive integer"}), 400)
    return steps, None


def parse_seed(data):
    """Extract and validate an optional reuse-seed from a request dict.

    Returns (seed_int_or_None, None) on success, or (None, error_response) on
    failure. None means "no pinned seed — randomize as usual". Set by the client's
    /getseed command to reproduce the previous generation's seed.
    """
    seed = data.get("seed")
    if seed is None:
        return None, None
    try:
        seed = int(seed)
        if not (0 <= seed < 2**64):
            raise ValueError
    except (ValueError, TypeError):
        return None, (jsonify({"error": "seed must be an integer in [0, 2**64)"}), 400)
    return seed, None


def parse_video_settings(data):
    """Extract and validate the video settings from a JSON request dict.

    All values are optional; when present they fill the
    <DURATION>/<FRAMES>/<FPS> and <VIDEO_WIDTH>/<VIDEO_HEIGHT> placeholders in
    image2video workflows. The client (/video-settings) keeps duration/frames/fps
    mutually consistent (frames = duration × fps), so this only sanity-checks each
    value individually. Video resolution is kept distinct from the image-resolution
    path (width/height) since video models have very different size constraints.

    Returns (settings_dict, None) on success, or (None, error_response) on failure.
    The dict has keys duration, frames, fps, video_width, video_height.
    """
    def _pos_int(raw, label):
        value = int(raw) if raw is not None else None
        if value is not None and value < 1:
            raise ValueError(f"{label} must be a positive integer")
        return value

    try:
        raw_duration = data.get("duration")
        duration = float(raw_duration) if raw_duration is not None else None
        if duration is not None and duration <= 0:
            return None, (jsonify({"error": "duration must be positive"}), 400)
    except (TypeError, ValueError):
        return None, (jsonify({"error": "duration must be a number"}), 400)
    try:
        frames       = _pos_int(data.get("frames"),       "frames")
        fps          = _pos_int(data.get("fps"),          "fps")
        video_width  = _pos_int(data.get("video_width"),  "video_width")
        video_height = _pos_int(data.get("video_height"), "video_height")
    except (TypeError, ValueError) as e:
        msg = str(e) if str(e).endswith("positive integer") else "frames, fps and video resolution must be integers"
        return None, (jsonify({"error": msg}), 400)
    return {
        "duration": duration, "frames": frames, "fps": fps,
        "video_width": video_width, "video_height": video_height,
    }, None


def parse_video_opts(data):
    """Extract the per-run optimisation toggles from a JSON request dict.

    The client (/video-settings) sends "video_opts" as {key: bool} over the keys in
    VIDEO_OPTIMIZATIONS. We return the set of keys that are switched OFF, because that
    is what the workflow layer acts on (bypass_optimisation_nodes removes those nodes).

    An absent "video_opts" therefore disables nothing and the template runs exactly as
    authored — which is what an older client, or a non-video job, should get.

    Returns (disabled_set, None) on success, or (None, error_response) on failure.
    """
    raw = data.get("video_opts")
    if raw is None:
        return set(), None
    if not isinstance(raw, dict):
        return None, (jsonify({"error": "video_opts must be an object"}), 400)
    unknown = sorted(set(raw) - set(config.VIDEO_OPTIMIZATIONS))
    if unknown:
        return None, (jsonify({
            "error": f"unknown video optimisation(s): {', '.join(unknown)}"
        }), 400)
    return {key for key, on in raw.items() if not on}, None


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
    — returning a 400 rather than submitting an over-budget job. A video charges once
    per track it feeds, so a both-tracks clip costs 2.

    Returns (ReferenceSet, None) on success or (None, error_response) on failure.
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
        return None, (jsonify({
            "error": f"Too many reference files ({total}); "
                     f"the limit is {config.REFERENCE_MAX_FILES} in total."
        }), 400)

    slots: dict[str, list] = {key: [None] * cap for key, _, cap in slot_specs}
    slots["videos"] = [None] * 3
    slots["video_audios"] = [None] * 3

    for key, exts, cap in slot_specs:
        for i, url in enumerate((refs.get(key) or [])[:cap]):
            if not url:
                continue
            path, err = resolve_reference(url, exts)
            if err:
                return None, err
            slots[key][i] = path

    for i, url in enumerate(videos_in):
        use_video, use_audio = _tracks(i, url)
        if not (use_video or use_audio):
            continue
        path, err = resolve_reference(url, config.VIDEO_EXTS)
        if err:
            return None, err
        if use_video:
            slots["videos"][i] = path
        if use_audio:
            slots["video_audios"][i] = path

    return ReferenceSet(**slots), None


def parse_sequence_request(data):
    """Validate a /sequence-style request, returning (master, count, replacements).

    Raises ValueError with a user-facing message if the master prompt is missing.
    """
    master = (data.get("prompt") or "").strip()
    if not master:
        raise ValueError("A master prompt is required")

    # The master prompt is the one thing here that leaves the box — it's posted
    # verbatim to Grok — so it's what the optional profanity filter guards.
    blocked = profanity.check(master)
    if blocked:
        raise ValueError(blocked)

    try:
        count = int(data.get("count", 15))
    except (ValueError, TypeError):
        count = 15
    count = max(1, min(count, 64))

    # Replacements arrive as a list of [from, to] pairs applied to each prompt
    # after it comes back from Grok.
    replacements = parse_replacement_pairs(data.get("replacements"))

    return master, count, replacements


def parse_gen_settings(data):
    """Extract per-image generation settings for a sequence run from the request.

    Every prompt in the run is generated with these shared settings. Falls back to
    the server-configured defaults, mirroring api_generate. Returns
    (settings_dict, None) or (None, error_response).
    """
    settings = data.get("settings") or {}
    image, err = parse_image_settings(settings)
    if err:
        return None, err
    return {
        "server": settings.get("server") or config.COMFY_SERVER,
        "server_os": settings.get("server_os") or config.COMFY_SERVER_OS,
        "workflow": settings.get("workflow") or config.WORKFLOW_KINDS["generation"].default,
        **image,
    }, None


def parse_image_settings(block):
    """The still-image (t2i) settings shared by sequence and batch runs.

    Returns ({width, height, steps, extraPrompt}, None) or (None, error_response).
    """
    def _opt_int(raw, label, minimum=None):
        if raw is None:
            return None, None
        try:
            value = int(raw)
        except (ValueError, TypeError):
            return None, (jsonify({"error": f"{label} must be an integer"}), 400)
        if minimum is not None and value < minimum:
            return None, (jsonify({"error": f"{label} must be >= {minimum}"}), 400)
        return value, None

    width,  err = _opt_int(block.get("width"),  "width")
    if err:
        return None, err
    height, err = _opt_int(block.get("height"), "height")
    if err:
        return None, err
    steps,  err = _opt_int(block.get("steps"),  "steps", minimum=1)
    if err:
        return None, err

    return {
        "width": width,
        "height": height,
        "steps": steps,
        # Appended to every generated prompt server-side, matching the client's
        # runGeneration behaviour for a single prompt.
        "extraPrompt": (block.get("extraPrompt") or "").strip() or None,
    }, None


def parse_replacement_pairs(raw):
    """[from, to] pairs from a request, dropping malformed ones and empty froms."""
    return [
        (str(pair[0]), str(pair[1]))
        for pair in raw or []
        if isinstance(pair, (list, tuple)) and len(pair) == 2 and pair[0]
    ]


def parse_auto_face(data):
    """Validate an optional ``autoFaceDetail`` block (sent while /face-detail-auto is on).

    Shared by sequence and batch runs. Returns ({"face": {...}} or {}, None) or
    (None, error_response).
    """
    face = data.get("autoFaceDetail")
    if not isinstance(face, dict):
        return {}, None
    workflow_name, err = catalogue.resolve_workflow(
        face.get("workflow") or config.WORKFLOW_KINDS["facedetailer"].default,
        catalogue.list_workflows("facedetailer"), "face-detailer",
    )
    if err:
        return None, err
    denoise, err = parse_denoise(face)
    if err:
        return None, err
    return {"face": {
        "workflow": workflow_name,
        "workflow_dir": config.WORKFLOW_KINDS["facedetailer"].directory,
        "denoise": denoise,
        "prompt": (face.get("prompt") or "").strip() or None,
        "replacements": parse_replacement_pairs(face.get("replacements")),
    }}, None


def parse_sequence_auto(data, video):
    """Validate a sequence run's optional per-shot follow-up passes.

    ``autoFaceDetail`` (sent while /face-detail-auto is on) face-details each still in
    place; ``autoVideo`` (sent while /video-sequence-auto is on) then image2videos it, and
    is ignored unless this is a /video-sequence run. The prompts themselves are built
    per shot on the job thread (prompt_builders), since Grok hasn't written them yet —
    everything else is validated here, so a bad setting is a 400 before Grok is called.

    Returns ({"face": {...}?, "video": {...}?}, None) or (None, error_response).
    """
    auto, err = parse_auto_face(data)
    if err:
        return None, err

    vid = data.get("autoVideo")
    if video and isinstance(vid, dict):
        workflow_name, err = catalogue.resolve_workflow(
            vid.get("workflow") or config.WORKFLOW_KINDS["image2video"].default,
            catalogue.list_workflows("image2video"), "image2video",
        )
        if err:
            return None, err
        vs, err = parse_video_settings(vid)
        if err:
            return None, err
        assert vs is not None  # err is None here, so vs is populated
        steps, err = parse_steps(vid)
        if err:
            return None, err
        disabled_opts, err = parse_video_opts(vid)
        if err:
            return None, err
        references, err = resolve_references(vid)
        if err:
            return None, err
        auto["video"] = {
            "workflow": workflow_name,
            "workflow_dir": config.WORKFLOW_KINDS["image2video"].directory,
            **vs,
            "steps": steps,
            "disabled_optimizations": disabled_opts,
            "references": references,
            "audio": vid.get("audio") is not False,
            "override_prompt": (vid.get("overridePrompt") or "").strip() or None,
            "replacements": parse_replacement_pairs(vid.get("replacements")),
        }

    return auto, None


def _batch_error(i, message):
    return jsonify({"error": f"Step {i}: {message}"}), 400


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

    Returns ((steps, settings, auto, seed), None) or (None, error_response).
    """
    raw_steps = data.get("steps")
    if not isinstance(raw_steps, list) or not raw_steps:
        return None, (jsonify({"error": "steps must be a non-empty list"}), 400)
    if len(raw_steps) > config.BATCH_MAX_STEPS:
        return None, (jsonify({
            "error": f"Too many steps ({len(raw_steps)}); the limit is {config.BATCH_MAX_STEPS}."
        }), 400)

    settings_in = data.get("settings") or {}
    if not isinstance(settings_in, dict):
        return None, (jsonify({"error": "settings must be an object"}), 400)
    kinds = set()
    for i, step in enumerate(raw_steps, start=1):
        if not isinstance(step, dict) or step.get("kind") not in BATCH_STEP_KINDS:
            kind = step.get("kind") if isinstance(step, dict) else None
            return None, _batch_error(i, f"unknown step kind: {kind}")
        kinds.add(step["kind"])

    t2i_in = settings_in.get("t2i") or {}
    video_in = settings_in.get("video") or {}
    face_in = settings_in.get("face") or {}
    settings = {
        "server": settings_in.get("server") or config.COMFY_SERVER,
        "server_os": settings_in.get("server_os") or config.COMFY_SERVER_OS,
    }

    if "t2i" in kinds:
        image, err = parse_image_settings(t2i_in)
        if err:
            return None, err
        settings["t2i"] = image

    if kinds & {"t2v", "i2v"}:
        vs, err = parse_video_settings(video_in)
        if err:
            return None, err
        assert vs is not None  # err is None here, so vs is populated
        video_steps, err = parse_steps(video_in)
        if err:
            return None, err
        disabled_opts, err = parse_video_opts(video_in)
        if err:
            return None, err
        references, err = resolve_references(video_in)
        if err:
            return None, err
        settings["video"] = {**vs, "steps": video_steps,
                             "disabled_optimizations": disabled_opts,
                             "references": references}

    if "face-detail" in kinds:
        denoise, err = parse_denoise(face_in)
        if err:
            return None, err
        settings["face"] = {"denoise": denoise}

    # Each kind's allowlist and default, listed once per request rather than per step.
    workflow_kinds = {
        # t2i isn't allowlisted, matching /api/generate and /api/sequence-run.
        "t2i": (None, t2i_in.get("workflow") or config.WORKFLOW_KINDS["generation"].default, config.WORKFLOW_KINDS["generation"].directory, "t2i"),
        "t2v": (partial(catalogue.list_workflows, "text2video"), video_in.get("t2vWorkflow") or config.WORKFLOW_KINDS["text2video"].default,
                config.WORKFLOW_KINDS["text2video"].directory, "text2video"),
        "i2v": (partial(catalogue.list_workflows, "image2video"), video_in.get("i2vWorkflow") or config.WORKFLOW_KINDS["image2video"].default,
                config.WORKFLOW_KINDS["image2video"].directory, "image2video"),
        "face-detail": (partial(catalogue.list_workflows, "facedetailer"), face_in.get("workflow") or config.WORKFLOW_KINDS["facedetailer"].default,
                        config.WORKFLOW_KINDS["facedetailer"].directory, "face-detailer"),
    }
    available = {kind: lister() for kind, (lister, *_rest) in workflow_kinds.items()
                 if kind in kinds and lister is not None}

    steps = []
    for i, raw in enumerate(raw_steps, start=1):
        kind = raw["kind"]
        prompt = str(raw.get("prompt") or "").strip()
        lister, default_wf, workflow_dir, label = workflow_kinds[kind]
        wanted = str(raw.get("workflow") or "").strip() or default_wf
        if lister is None:
            workflow_name = wanted
        else:
            workflow_name, err = catalogue.resolve_workflow(wanted, available[kind], label)
            if err:
                return None, err

        clean, _ = catalogue.parse_loras_from_prompt(prompt)
        if kind in ("t2i", "face-detail", "t2v") and not prompt:
            return None, _batch_error(i, "prompt is required")
        if kind in ("t2i", "face-detail") and not clean:
            return None, _batch_error(i, "prompt is empty after removing LoRA tags")

        step = {"kind": kind, "prompt": prompt, "workflow": workflow_name,
                "workflow_dir": workflow_dir,
                "label": str(raw.get("label") or "")[:200]}

        if kind in ("i2v", "face-detail"):
            image_url = str(raw.get("image") or "").strip()
            if not image_url:
                return None, _batch_error(i, "image is required")
            safe, image_path, err = resolve_input_image(image_url)
            if err:
                return None, err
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
                    _, last_frame_path, err = resolve_input_image(last_frame_url)
                    if err:
                        return None, err
                    step["input_last_frame"] = last_frame_path
                    step["last_frame_url"] = last_frame_url
        steps.append(step)

    auto, err = parse_auto_face(data) if "t2i" in kinds else ({}, None)
    if err:
        return None, err

    seed, err = parse_seed(data)
    if err:
        return None, err

    # What the session file stores as its settings on first write — JSON-safe, and the
    # same shape a sequence run stores.
    settings["record"] = {
        "server": settings["server"], "server_os": settings["server_os"],
        "workflow": workflow_kinds["t2i"][1],
        **(settings.get("t2i") or {}),
    }
    return (steps, settings, auto, seed), None
