"""What to generate (GenerationRequest) and the stages that turn it into files.

generation_service._run_generation_core runs the stages in order:

    build_mapping    text and numeric placeholders
    upload_inputs    source image, mask, references, last frame
    edit_graph       fill, parse, prune, convert, model / resolution / steps / seed
    (submit and poll, in generation_service)
    collect_outputs  download, rename, record seeds, preserve mtime
                     (or collect_text, for a workflow that answers in text)

Each stage takes its ComfyUI server and ``send(msg_type, **fields)`` callback as
arguments and touches no job state, so it can be tested without a server.
"""

import json
import os
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from werkzeug.utils import secure_filename

from comfy_chatbot.seed_store import record_seeds
from comfy_chatbot.workflow import (
    LORA_PLACEHOLDER_RE,
    apply_placeholders, find_placeholders, fill_lora_sentinels,
    strip_lora_nodes, strip_last_frame_guide, randomize_seeds, apply_seed,
    collect_seeds, lora_path_for_os,
    apply_resolution, apply_steps,
    bypass_optimisation_nodes,
    reference_sentinel, strip_reference_nodes,
    reference_marker, find_marked_node, drop_node_output_links,
    node_link_output_indices,
    select_model_variant,
)

REFERENCE_IMAGE_SLOTS = 9
REFERENCE_VIDEO_SLOTS = 3
REFERENCE_AUDIO_SLOTS = 3


# ---------------------------------------------------------------------------
# The request
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class VideoSpec:
    """The /video-settings placeholders. All None for a still."""

    duration: float | None = None
    frames: int | None = None
    fps: int | None = None
    width: int | None = None
    height: int | None = None

    @classmethod
    def from_settings(cls, settings):
        """From a parsed video-settings dict (routes.parsers.parse_video_settings' keys)."""
        return cls(settings.get("duration"), settings.get("frames"), settings.get("fps"),
                   settings.get("video_width"), settings.get("video_height"))

    def is_set(self):
        return any(v is not None for v in
                   (self.duration, self.frames, self.fps, self.width, self.height))


def _slots(values, count):
    out = tuple(values or ())[:count]
    return out + (None,) * (count - len(out))


@dataclass(frozen=True)
class ReferenceSet:
    """The /references slots as resolved Paths, None where empty.

    A reference video is one file with two tracks: ``videos[i]`` feeds its video track
    and ``video_audios[i]`` its audio track, so "both wanted" is the same Path in both.
    Any sequence (or None) is accepted and padded to the slot count.
    """

    images: tuple = ()
    videos: tuple = ()
    video_audios: tuple = ()
    audios: tuple = ()

    def __post_init__(self):
        for name, count in (("images", REFERENCE_IMAGE_SLOTS),
                            ("videos", REFERENCE_VIDEO_SLOTS),
                            ("video_audios", REFERENCE_VIDEO_SLOTS),
                            ("audios", REFERENCE_AUDIO_SLOTS)):
            object.__setattr__(self, name, _slots(getattr(self, name), count))


@dataclass(frozen=True)
class GenerationRequest:
    """One ComfyUI run. Use dataclasses.replace to vary it across a loop."""

    prompt: str
    loras: list                     # [(name, strength)]
    server_address: str
    server_os: str
    workflow_name: str              # may carry an "@model" suffix
    workflow_dir: Path | None = None        # None = the text-to-image dir
    # Graph overrides
    width: int | None = None
    height: int | None = None
    steps: int | None = None
    denoise: float | None = None
    out_width: int | None = None            # <WIDTH>/<HEIGHT>
    out_height: int | None = None
    disabled_optimizations: set | None = None
    # Seed
    seed: int | None = None                 # None = randomize
    track_seed: bool = False                # remember it for /getseed
    # Input and output files
    input_image: Path | None = None
    input_image_optional: bool = False      # bypass the <INPUT_IMAGE> loader if unset
    cleanup_input_image: bool = False       # delete input_image once uploaded
    input_mask: Path | None = None          # always deleted once uploaded
    input_last_frame: Path | None = None
    preserve_mtime_from: str | None = None  # gallery file whose mtime the output takes
    # Overrides for an llm/ workflow's model node (see _apply_llm_overrides)
    llm_model: str | None = None            # None = the template's own
    llm_system_prompt: str | None = None
    llm_min_tokens: int | None = None       # raises max_tokens, never lowers it
    llm_messages: list | None = None        # whole conversation; its last turn is `prompt`
    video: VideoSpec = field(default_factory=VideoSpec)
    references: ReferenceSet = field(default_factory=ReferenceSet)


# ---------------------------------------------------------------------------
# Stage 1: placeholder mapping
# ---------------------------------------------------------------------------

def _output_size(request):
    """The <WIDTH>/<HEIGHT> values: the requested size, else the source at 1 MP.

    1 MP is what an edit graph renders at by default, so the plain ✨ i2i button keeps
    working against a template that carries the tokens.
    """
    if request.out_width and request.out_height:
        return request.out_width, request.out_height
    if request.input_image is not None:
        try:
            from PIL import Image
            from comfy_chatbot.character_sheet import default_output_size
            with Image.open(request.input_image) as im:
                return default_output_size(*im.size)
        except Exception as e:            # unreadable: keep the 1 MP square
            print(f"[generation] could not size from source image: {e}")
    return 1024, 1024


def build_mapping(request, template, send):
    """The placeholders whose values need no upload."""
    mapping = {"PROMPT": request.prompt}
    for i, (name, strength) in enumerate(request.loras, start=1):
        lora_name = name if name.endswith('.safetensors') else f"{name}.safetensors"
        mapping[f"LORA_{i}_NAME"] = lora_path_for_os(lora_name, request.server_os)
        mapping[f"LORA_{i}_STRENGTH"] = strength
    if request.loras:
        names = ", ".join(f"{n} ({s})" for n, s in request.loras)
        send("progress", message=f"LoRAs: {names}")
    if request.denoise is not None:
        mapping["DENOISE"] = request.denoise

    # Video duration/frames/fps placeholders for image2video workflows. These are bare
    # numeric slots (like <DENOISE>); the UI keeps them mutually consistent
    # (frames = duration × fps) via /video-settings.
    video = request.video
    timing = {"DURATION": video.duration, "FRAMES": video.frames, "FPS": video.fps}
    mapping.update({k: v for k, v in timing.items() if v is not None})
    if any(v is not None for v in timing.values()):
        send("progress",
             message=f"Video: {video.frames} frames @ {video.fps} fps ({video.duration}s)")

    # Video resolution placeholders. Kept distinct from the image-resolution path
    # (apply_resolution) since video models have very different size constraints.
    if video.width is not None:
        mapping["VIDEO_WIDTH"] = video.width
    if video.height is not None:
        mapping["VIDEO_HEIGHT"] = video.height
    if video.width is not None and video.height is not None:
        send("progress", message=f"Video resolution {video.width}×{video.height}")

    # Output size placeholders for image2image edit graphs — /character-sheet asks for
    # a specific panel size. Filled only when the template has them.
    if "<WIDTH>" in template or "<HEIGHT>" in template:
        width, height = _output_size(request)
        mapping["WIDTH"] = int(width)
        mapping["HEIGHT"] = int(height)
        send("progress", message=f"Output size {width}×{height}")
    return mapping


# ---------------------------------------------------------------------------
# Stage 2: uploads
# ---------------------------------------------------------------------------

@dataclass
class UploadPlan:
    """The graph edits that follow from what was, and wasn't, uploaded."""

    ref_sentinels: set = field(default_factory=set)  # loaders to strip
    track_drops: list = field(default_factory=list)  # see _apply_track_drop
    strip_guide: bool = False                        # no end frame


def _upload_once(server, path, label, send, delete):
    send("progress", message=f"Uploading {label} to ComfyUI...")
    try:
        return server.upload_image(path)
    finally:
        if delete:
            try:
                path.unlink()
            except OSError:
                pass


def _upload_references(references, template, mapping, server, send, plan):
    """Fill the <REFERENCE_*> tokens the template actually contains.

      <REFERENCE_IMAGE_1>  — the mandatory primary reference, with the LTX face-ID
          FALLBACK: the pinned image when supplied, else the triggered source image
          (its first frame); a text2video run with neither raises a clear error.
      <REFERENCE_IMAGE_2..9>, <REFERENCE_VIDEO_1..3>, <REFERENCE_AUDIO_1..3>
          — optional: uploaded when supplied, else sentinel-filled and their loader
          nodes stripped after JSON parse (an unfilled non-LoRA placeholder is
          otherwise a hard error), so a MiniMax graph can run on any subset.
      <REFERENCE_VIDEO_AUDIO_1..3>  — the AUDIO TRACK of reference video n, never a
          separately uploaded file. Only meaningful in the two-node convention (see
          _upload_reference_video).
    """
    cache = {}

    def fill(token, path, label, *, image1=False):
        if f"<{token}>" not in template:
            return
        if path is not None:
            if str(path) not in cache:
                send("progress", message=f"Uploading {label} to ComfyUI...")
                cache[str(path)] = server.upload_media(path)
            mapping[token] = cache[str(path)]
        elif image1:
            fallback = mapping.get("INPUT_IMAGE")
            if not fallback:
                raise ValueError(f"This workflow needs a <{token}> — add one with /references")
            mapping[token] = fallback
        else:
            sentinel = reference_sentinel(token)
            mapping[token] = sentinel
            plan.ref_sentinels.add(sentinel)

    for i, path in enumerate(references.images, 1):
        fill(f"REFERENCE_IMAGE_{i}", path, f"reference image {i}", image1=i == 1)
    for i, (vpath, apath) in enumerate(zip(references.videos, references.video_audios,
                                           strict=True), 1):
        _upload_reference_video(i, vpath, apath, template, mapping, fill, plan)
    for i, path in enumerate(references.audios, 1):
        fill(f"REFERENCE_AUDIO_{i}", path, f"reference audio {i}")


def _upload_reference_video(slot, vpath, apath, template, mapping, fill, plan):
    """One reference video slot; its two tracks are chosen by the /references boxes.

    Two template conventions are supported:
      two-node — the template also carries <REFERENCE_VIDEO_AUDIO_n>, on a second
          loader pointed at the same clip. Each token stands alone, so the plain
          sentinel + strip_reference_nodes path handles an unwanted track.
      one-node (the documented convention) — a single VHS Load Video node holds
          <REFERENCE_VIDEO_n> and drives both an IMAGE and an AUDIO consumer input.
          The node must load the file whenever EITHER track is wanted, so an unwanted
          track is removed by dropping that output's links after the graph is parsed
          (plan.track_drops), not by removing the node.
    """
    vtok, atok = f"REFERENCE_VIDEO_{slot}", f"REFERENCE_VIDEO_AUDIO_{slot}"
    if f"<{atok}>" in template or (vpath is None and apath is None):
        fill(vtok, vpath, f"reference video {slot}")
        fill(atok, apath, f"reference video {slot} audio track")
        return
    fill(vtok, vpath or apath, f"reference video {slot}")
    # Both wanted, or the template has no such slot: nothing to disconnect.
    if (vpath is not None and apath is not None) or vtok not in mapping:
        return
    # Exactly one track wanted: mark the node so we can find it unambiguously after
    # parsing, then write the uploaded filename back into it.
    marker = reference_marker(vtok)
    plan.track_drops.append({
        "slot": slot, "marker": marker, "filename": mapping[vtok],
        "want_video": vpath is not None, "want_audio": apath is not None,
    })
    mapping[vtok] = marker


def upload_inputs(request, template, mapping, server, send):
    """Upload the run's files, add their names to ``mapping`` and return an UploadPlan."""
    plan = UploadPlan()
    if request.input_image is not None:
        if request.input_image_optional and "<INPUT_IMAGE>" not in template:
            raise ValueError("This workflow can't take an image: it has no <INPUT_IMAGE>")
        # A drawn-hint composite is a single-use temp file; normal gallery source
        # images (cleanup_input_image=False) are left in place.
        mapping["INPUT_IMAGE"] = _upload_once(
            server, request.input_image, "source image", send, request.cleanup_input_image)
    elif request.input_image_optional and "<INPUT_IMAGE>" in template:
        # Bypassed like an unused reference slot: the loader is stripped after parsing.
        sentinel = reference_sentinel("INPUT_IMAGE")
        mapping["INPUT_IMAGE"] = sentinel
        plan.ref_sentinels.add(sentinel)
    if request.input_mask is not None:
        mapping["INPUT_MASK"] = _upload_once(server, request.input_mask, "mask", send, True)

    _upload_references(request.references, template, mapping, server, send, plan)

    # First-frame/last-frame conditioning (image2video). The template carries an
    # LTXVAddGuide node (frame_idx=-1) that conditions the model on an end frame. When
    # one is supplied we upload it and set strength 1.0; when absent we strip the whole
    # guide chain instead of relying on strength=0.0, because LTXVAddGuide at zero
    # still embeds the guide image into the latent at the last position, which causes a
    # snap-back transition at the end of the video.
    if "<INPUT_LAST_FRAME>" in template:
        if request.input_last_frame is not None:
            send("progress", message="Uploading last frame to ComfyUI...")
            mapping["INPUT_LAST_FRAME"] = server.upload_image(request.input_last_frame)
            mapping["LAST_FRAME_STRENGTH"] = 1.0
        else:
            # Dummy values so the template parses as valid JSON; nodes removed later.
            mapping["INPUT_LAST_FRAME"] = mapping.get("INPUT_IMAGE", "")
            mapping["LAST_FRAME_STRENGTH"] = 0.0
            plan.strip_guide = True
    return plan


# ---------------------------------------------------------------------------
# Stage 3: the graph
# ---------------------------------------------------------------------------

def _parse_graph(template, mapping, send):
    """Substitute the placeholders, parse, and drop the LoRA loaders left unused."""
    filled = apply_placeholders(template, mapping)

    # Checked on the template, not the filled text: the user's own words may look like a
    # placeholder ("explain <HTML>").
    remaining = [t for t in find_placeholders(template) if t[1:-1] not in mapping]
    lora_unfilled = [t for t in remaining if LORA_PLACEHOLDER_RE.fullmatch(t)]
    other_unfilled = [t for t in remaining if not LORA_PLACEHOLDER_RE.fullmatch(t)]
    if other_unfilled:
        raise ValueError(f"Unfilled workflow placeholders: {', '.join(other_unfilled)}")
    if lora_unfilled:
        filled = fill_lora_sentinels(filled)

    try:
        workflow = json.loads(filled)
    except json.JSONDecodeError as e:
        raise ValueError(f"Workflow is not valid JSON after substitution: {e}") from e

    if lora_unfilled:
        workflow, removed = strip_lora_nodes(workflow)
        if removed:
            send("progress", message=f"Skipping {len(removed)} unused LoRA node(s)")
    return workflow


def _apply_track_drop(workflow, drop, server, send):
    """Disconnect the unwanted track of a single-node reference video loader.

    ``drop`` is one entry of UploadPlan.track_drops: the marker substituted for
    <REFERENCE_VIDEO_n>, the real uploaded filename, and which of the two tracks the
    user ticked. We find the marked node, restore the filename into it, then delete the
    consumer links coming out of the track that wasn't wanted — the node itself stays,
    because it still has to load the clip for the track that was.

    Which output index carries which medium comes from the server's declared output
    types; if that lookup fails we fall back to classifying by the consumer's input
    name. If neither can tell them apart we raise rather than submit a graph that does
    the opposite of what was ticked (an invisible failure the user only sees after
    paying for a render).
    """
    node_id, key = find_marked_node(workflow, drop["marker"])
    if node_id is None:
        return
    workflow[node_id]["inputs"][key] = drop["filename"]
    class_type = workflow[node_id].get("class_type", "?")
    dropping = "audio" if not drop["want_audio"] else "video"

    outputs = []
    try:
        outputs = server.get_node_output_types(class_type)
    except Exception as e:                                    # transport/parse failure
        print(f"[track-drop] /object_info lookup for {class_type} failed: {e}")

    if outputs:
        audio_idx = [i for i, t in enumerate(outputs) if str(t).upper() == "AUDIO"]
        other_idx = [i for i, t in enumerate(outputs) if str(t).upper() != "AUDIO"]
    else:
        audio_idx, other_idx = node_link_output_indices(workflow, node_id)
        # Inconclusive: the node drives links, but every one of them landed on the
        # side we mean to keep, so we can't tell which carries the track to remove.
        if (audio_idx or other_idx) and not (audio_idx if dropping == "audio" else other_idx):
            raise ValueError(
                f"Can't honour the {dropping}-track setting for reference video "
                f"{drop['slot']}: node class {class_type} declares no AUDIO output and "
                f"its consumer inputs aren't named distinguishably. Re-tick both boxes, "
                f"or use a template with a separate "
                f"<REFERENCE_VIDEO_AUDIO_{drop['slot']}> loader."
            )

    removed = drop_node_output_links(
        workflow, node_id, audio_idx if dropping == "audio" else other_idx)
    if removed:
        send("progress",
             message=f"Reference video {drop['slot']}: {dropping} track disconnected")


def _prune_graph(workflow, plan, disabled_optimizations, server, send):
    """Node removal and rewiring. All of it needs the API format as authored, so it
    runs before the UI->API conversion."""
    if plan.strip_guide:
        strip_last_frame_guide(workflow)
        send("progress", message="Last-frame guide stripped (no end frame)")

    if plan.ref_sentinels:
        workflow, removed = strip_reference_nodes(workflow, plan.ref_sentinels)
        if removed:
            send("progress", message=f"Skipping {len(removed)} unused input node(s)")

    # After strip_reference_nodes, so an inactive slot's loader is already gone.
    for drop in plan.track_drops:
        _apply_track_drop(workflow, drop, server, send)

    # /video-settings bypasses: drop the "[opt:<key>]" marked nodes the user switched
    # off, rewiring the model chain around them.
    if disabled_optimizations:
        workflow, bypassed = bypass_optimisation_nodes(workflow, disabled_optimizations)
        if bypassed:
            send("progress", message=f"Bypassing optimisation(s): {', '.join(sorted(bypassed))}")
    return workflow


def _apply_llm_overrides(workflow, request, server, send):
    """Set the model, system prompt, reply length and conversation on the node that takes
    the prompt.

    Only literal inputs the node already has are changed, apart from ``messages``, which
    templates don't carry. A picked model or a conversation that has nowhere to go is an
    error, rather than an answer from some other model or one that has forgotten the chat.
    """
    prompt_nodes = [node for node in workflow.values()
                    if isinstance(node, dict)
                    and (node.get("inputs") or {}).get("prompt") == request.prompt]
    nodes = [node["inputs"] for node in prompt_nodes]

    def has_text(inputs, key):
        return isinstance(inputs.get(key), str)

    if request.llm_model:
        targets = [inputs for inputs in nodes if has_text(inputs, "model")]
        if not targets:
            raise ValueError("This LLM workflow has no model input next to its <PROMPT>, "
                             f"so it can't run {request.llm_model}")
        for inputs in targets:
            inputs["model"] = request.llm_model
        send("progress", message=f"Model: {request.llm_model}")
    for inputs in nodes:
        if request.llm_system_prompt and has_text(inputs, "system_prompt"):
            inputs["system_prompt"] = request.llm_system_prompt
        if request.llm_min_tokens and isinstance(inputs.get("max_tokens"), int):
            inputs["max_tokens"] = max(inputs["max_tokens"], request.llm_min_tokens)

    if request.llm_messages:
        # ComfyUI drops inputs a node doesn't declare without a word, so ask first.
        targets = [node for node in prompt_nodes
                   if server.node_has_input(node.get("class_type", ""), "messages")]
        if not targets:
            raise ValueError("This LLM workflow's node can't hold a conversation: it has no "
                             "messages input. If it is LocalGGUFGenerate, update "
                             "local-gguf-llm on this server and restart ComfyUI.")
        for node in targets:
            node["inputs"]["messages"] = json.dumps(request.llm_messages)


def _apply_overrides(workflow, request, model_variant, server, send):
    """Model, resolution, steps and seed, on an API-format graph. Mutates it."""
    # Alternate models: a loader may name several interchangeable checkpoints as a
    # comma-separated list, one of which the "@model" suffix picked. Run
    # unconditionally so the list is always collapsed to a single name — ComfyUI would
    # choke on the comma. Only rewrites an input string, so running it after the
    # conversion means it works for UI-format templates too.
    chosen = select_model_variant(workflow, model_variant)
    if chosen and model_variant:
        send("progress", message=f"Model: {chosen[0]}")

    if request.llm_model or request.llm_messages:
        _apply_llm_overrides(workflow, request, server, send)

    if request.width and request.height:
        apply_resolution(workflow, request.width, request.height)
        send("progress", message=f"Resolution set to {request.width}×{request.height}")

    if request.steps is not None:
        apply_steps(workflow, request.steps)
        send("progress", message=f"Steps set to {request.steps}")

    # Reuse a pinned seed (from /getseed, or the right-click "Copy seed" menu item) if
    # one was passed, otherwise randomize.
    if request.seed is not None:
        if apply_seed(workflow, request.seed):
            send("progress", message=f"Reusing seed {request.seed}")
    elif randomize_seeds(workflow):
        send("progress", message="Randomized seed values")


def edit_graph(template, mapping, plan, request, model_variant, server, send):
    """Turn a template into the graph to submit; return ``(workflow, seed)``.

    ``server`` is only asked about node classes (single-track reference videos, LLM
    conversations) and to convert a UI-format workflow. ``seed`` is None for a graph with no seed input.
    The order matters: pruning, then conversion, then the overrides.
    """
    workflow = _parse_graph(template, mapping, send)
    workflow = _prune_graph(workflow, plan, request.disabled_optimizations, server, send)
    if "nodes" in workflow:
        send("progress", message="Converting UI-format workflow to API format...")
        workflow = server.convert_ui_to_api_format(workflow)
    _apply_overrides(workflow, request, model_variant, server, send)
    used = collect_seeds(workflow)
    return workflow, used[0] if used else None


# ---------------------------------------------------------------------------
# Stage 5: outputs
# ---------------------------------------------------------------------------

def _copy_mtime(images_dir, source, dest_paths):
    """Give a replacement (do-over, face-detail, upscale) its source's mtime, so
    mtime-ordered views (/review-all, /review-today, the slideshow) keep its place."""
    name = secure_filename(Path(source).name)
    path = images_dir / name
    if not (name and path.is_file()):
        return
    stat = path.stat()
    for dest in dest_paths:
        try:
            os.utime(dest, (stat.st_atime, stat.st_mtime))
        except OSError:
            pass


def collect_outputs(server, prompt_data, request, job_id, images_dir, seed, send):
    """Download a finished prompt's files into the gallery; return their URLs."""
    send("progress", message="Downloading images...")
    images = server.get_output_images(prompt_data)
    if not images:
        raise ValueError("No images produced by workflow")

    # Download to a temp dir, then rename each file with a timestamp prefix
    tmp_dir = images_dir / job_id
    tmp_dir.mkdir(parents=True, exist_ok=True)
    downloaded = server.download_images(images, tmp_dir)

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    dest_paths = []
    for fp in downloaded:
        fp = Path(fp)
        dest = images_dir / f"{timestamp}_{fp.name}"
        fp.rename(dest)
        dest_paths.append(dest)
    tmp_dir.rmdir()

    # Remember which seed made these files, for the right-click "Copy seed" menu item.
    # Best-effort: a failure here must never fail the generation.
    record_seeds([p.name for p in dest_paths], seed)

    if request.preserve_mtime_from:
        _copy_mtime(images_dir, request.preserve_mtime_from, dest_paths)

    return [f"/images/{p.name}" for p in dest_paths]


def collect_text(prompt_data):
    """The answer of a finished text workflow: its text output nodes' contents.

    Raises if the run failed (ComfyUI files a failed prompt with empty outputs, so
    poll_status returns it like any other) or produced no text.
    """
    status = prompt_data.get("status") or {}
    if status.get("status_str") == "error":
        for name, detail in status.get("messages") or []:
            if name == "execution_error":
                raise ValueError(f"{detail.get('node_type', 'Workflow')} failed: "
                                 f"{detail.get('exception_message', 'unknown error').strip()}")
        raise ValueError("The workflow failed in ComfyUI")

    parts = []
    for output in (prompt_data.get("outputs") or {}).values():
        text = output.get("text") or []
        parts.extend([text] if isinstance(text, str) else [str(t) for t in text])
    answer = "\n\n".join(p.strip() for p in parts if p.strip())
    if not answer:
        raise ValueError("The workflow returned no text")
    return answer
