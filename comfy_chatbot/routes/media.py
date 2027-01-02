"""Uploads (masks, images, references) and the ffmpeg video tools."""

import base64
import json
import subprocess
import uuid
from datetime import datetime
from pathlib import Path

from flask import Blueprint, jsonify, request, send_from_directory, session
from werkzeug.utils import secure_filename

from comfy_chatbot import config
from comfy_chatbot import attachments, documents, image_store, python_tools
from comfy_chatbot.image_store import MAX_MASK_BYTES, register_draw_token, register_mask_token
from comfy_chatbot.routes.decorators import login_required, requires_output_storage
from comfy_chatbot.services.errors import ApiError

bp = Blueprint("media", __name__)


@bp.route("/api/upload-mask", methods=["POST"])
@login_required
def api_upload_mask():
    """Accept a base64-encoded PNG mask from the browser and save it to MASKS_DIR.

    Returns a short-lived opaque token the client passes back in the /api/inpaint
    call. The token is bound to the uploading session user and consumed atomically
    on use, so it cannot be replayed or claimed by another session. Masks are stored
    outside IMAGES_DIR so they never appear in review grids or slideshow views.
    """
    data = request.get_json(force=True)
    b64 = (data.get("data") or "").strip()
    if not b64:
        return jsonify({"error": "data is required"}), 400
    if len(b64) > MAX_MASK_BYTES * 4 // 3 + 4:
        return jsonify({"error": "Mask too large (10 MB limit)"}), 413
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return jsonify({"error": "invalid base64"}), 400
    if len(raw) > MAX_MASK_BYTES:
        return jsonify({"error": "Mask too large (10 MB limit)"}), 413
    token = register_mask_token(session.get("user"), raw)
    return jsonify({"token": token})


@bp.route("/api/upload-inpaint-image", methods=["POST"])
@login_required
def api_upload_inpaint_image():
    """Accept a base64-encoded PNG (original image + the user's drawn hint) from the browser.

    Returns a short-lived opaque token the client passes back in the /api/inpaint call as
    `draw_token`. Same single-use, session-bound lifecycle as /api/upload-mask. Stored
    outside IMAGES_DIR so the temporary composite never appears in galleries; consumed and
    deleted once the inpaint job uploads it to ComfyUI.
    """
    data = request.get_json(force=True)
    b64 = (data.get("data") or "").strip()
    if not b64:
        return jsonify({"error": "data is required"}), 400
    _MAX_DRAW_BYTES = 50 * 1024 * 1024  # 50 MB decoded — matches /api/save-image
    if len(b64) > _MAX_DRAW_BYTES * 4 // 3 + 4:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return jsonify({"error": "invalid base64"}), 400
    if len(raw) > _MAX_DRAW_BYTES:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413
    token = register_draw_token(session.get("user"), raw)
    return jsonify({"token": token})


@bp.route("/api/save-image", methods=["POST"])
@login_required
def api_save_image():
    """Accept a base64-encoded PNG from the browser and save it to IMAGES_DIR.

    Used by the client-side selective-composite flow: after the user paints a mask
    over the face-detail result and the browser composites the two images, the
    resulting PNG is uploaded here so it gets a permanent /images/ URL and appears
    in review/slideshow views like any other generated image.
    """
    data = request.get_json(force=True)
    b64 = (data.get("data") or "").strip()
    if not b64:
        return jsonify({"error": "data is required"}), 400
    _MAX_COMPOSITE_BYTES = 50 * 1024 * 1024  # 50 MB decoded
    if len(b64) > _MAX_COMPOSITE_BYTES * 4 // 3 + 4:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return jsonify({"error": "invalid base64"}), 400
    if len(raw) > _MAX_COMPOSITE_BYTES:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"{timestamp}_composite_{uuid.uuid4().hex[:8]}.png"
    path = config.IMAGES_DIR / filename
    path.write_bytes(raw)
    return jsonify({"url": f"/images/{filename}"})


@bp.route("/api/import-image", methods=["POST"])
@login_required
def api_import_image():
    """Accept an image file dragged into the browser and save it to IMAGES_DIR.

    Lets the user drop an image from outside the app into the current session; it
    gets a permanent /images/ URL and is treated like any other generated image
    (review grids, slideshow, do-over, etc.). The original file extension is
    preserved (restricted to the formats we serve) and the bytes are written
    verbatim — no re-encoding.
    """
    image_store.require_output_storage()
    if "file" not in request.files:
        return jsonify({"error": "No file provided"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "No file selected"}), 400
    ext = Path(f.filename).suffix.lower()
    if ext not in config.IMAGE_EXTS:
        return jsonify({"error": f"Unsupported image type '{ext}'"}), 400

    _MAX_IMPORT_BYTES = 50 * 1024 * 1024  # 50 MB
    raw = f.read()
    if not raw:
        return jsonify({"error": "Empty file"}), 400
    if len(raw) > _MAX_IMPORT_BYTES:
        return jsonify({"error": "Image too large (50 MB limit)"}), 413

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"{timestamp}_imported_{uuid.uuid4().hex[:8]}{ext}"
    path = config.IMAGES_DIR / filename
    try:
        path.write_bytes(raw)
    except OSError as e:
        return jsonify({"error": f"Could not save file: {e}"}), 500
    return jsonify({"url": f"/images/{filename}"})


# Reference assets accepted by kind. Images are imported into the gallery via
# /api/import-image instead (they're reusable gallery media); this endpoint is for
# reference VIDEO and AUDIO, which aren't gallery media and live in REFERENCES_DIR.
_REFERENCE_KIND_EXTS = {
    "image": config.IMAGE_EXTS,
    "video": config.VIDEO_EXTS,
    "audio": config.AUDIO_EXTS,
    "data": config.DATA_EXTS,           # for an LLM chat
}
_MAX_DATA_BYTES = 20 * 1024 * 1024


@bp.route("/api/upload-reference", methods=["POST"])
@login_required
@requires_output_storage
def api_upload_reference():
    """Store a desktop-dropped reference video/audio clip in REFERENCES_DIR.

    Powers the /references table's video and audio rows (MiniMax H3 R2V). Unlike the
    single-use mask/draw tokens, references are persistent and reusable: the file gets
    a stable /references-file/<name> URL that survives reload and drives many
    generations. Dot-prefixed REFERENCES_DIR keeps these out of galleries.
    """
    if "file" not in request.files:
        return jsonify({"error": "No file provided"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "No file selected"}), 400
    kind = (request.form.get("kind") or "").strip().lower()
    allowed = _REFERENCE_KIND_EXTS.get(kind)
    if allowed is None:
        return jsonify({"error": "kind must be one of image, video, audio, data"}), 400
    ext = Path(f.filename).suffix.lower()
    if ext not in allowed:
        return jsonify({"error": f"Unsupported {kind} type '{ext}'"}), 400
    if ext == ".xlsx" and not python_tools.available():
        raise ApiError("Spreadsheets need the Python sandbox, which is not set up")

    _MAX_REFERENCE_BYTES = 100 * 1024 * 1024  # 100 MB (reference clips can be large)
    raw = f.read()
    if not raw:
        return jsonify({"error": "Empty file"}), 400
    if len(raw) > _MAX_REFERENCE_BYTES:
        return jsonify({"error": "Reference too large (100 MB limit)"}), 413
    if kind == "data" and len(raw) > _MAX_DATA_BYTES:
        raise ApiError("Documents and data files are limited to 20 MB", 413)
    text = documents.extract_pdf(raw) if ext == ".pdf" else None

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    mark = attachments.MARK if request.form.get("for") == "llm-chat" else "_ref_"
    filename = f"{timestamp}{mark}{uuid.uuid4().hex[:8]}{ext}"
    path = config.REFERENCES_DIR / filename
    try:
        # Created here, not at import: REFERENCES_DIR lives under IMAGES_DIR on the
        # encrypted output volume, which isn't mounted at process start when the mount
        # is deferred (see config._best_effort_mkdir). The import-time mkdir either
        # failed or landed on the pre-mount stand-in dir, and the real volume mounted
        # over it — so without this every reference upload died with ENOENT.
        config.REFERENCES_DIR.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        if text is not None:
            documents.text_path(path).write_text(text, encoding="utf-8")
    except OSError as e:
        path.unlink(missing_ok=True)
        return jsonify({"error": f"Could not save file: {e}"}), 500
    return jsonify({"url": f"/references-file/{filename}"})


@bp.route("/api/attachments/<filename>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_attachment_delete(filename):
    """Delete a file that was attached to an LLM chat but not sent. One that a chat has is kept."""
    if secure_filename(filename) != filename:
        raise ApiError("Invalid filename")
    return jsonify({"ok": True, "deleted": attachments.delete_unsent(filename)})


@bp.route("/references-file/<filename>")
@login_required
@requires_output_storage
def serve_reference(filename):
    """Serve a reference asset from REFERENCES_DIR (see /api/upload-reference).

    Only media is ever shown. The rest is downloaded, as an SVG, say, that a model's code made
    could otherwise run script as this app.
    """
    response = send_from_directory(str(config.REFERENCES_DIR), filename)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    if Path(filename).suffix.lower() not in config.MEDIA_EXTS | config.AUDIO_EXTS:
        # Without a name, so that the page's link can give it its own.
        response.headers["Content-Disposition"] = "attachment"
    return response


@bp.route("/api/extract-last-frame", methods=["POST"])
@login_required
def api_extract_last_frame():
    """Extract the final frame of a generated video and save it as a PNG.

    Powers the scissors (✂) overlay on video results: it pulls the last frame
    out of the clip with ffmpeg, writes it to IMAGES_DIR with a permanent
    /images/ URL, and the browser drops it at the bottom of the chat like any
    other generated image. This enables last-frame video continuity — the
    extracted frame can be edited, do-over'd, or fed back into image2video to
    continue the sequence while processing the frames in between.
    """
    image_store.require_output_storage()
    data = request.get_json(force=True)
    url = (data.get("url") or "").strip()
    if not url:
        return jsonify({"error": "url is required"}), 400

    filename = url.rsplit("/", 1)[-1]
    safe = secure_filename(filename)
    if not safe or safe != filename:
        return jsonify({"error": "Invalid filename"}), 400
    src = config.IMAGES_DIR / safe
    if src.suffix.lower() not in config.VIDEO_EXTS:
        return jsonify({"error": "Not a video"}), 400
    if not src.is_file():
        return jsonify({"error": "Video not found"}), 404

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    out_name = f"{timestamp}_lastframe_{uuid.uuid4().hex[:8]}.png"
    out_path = config.IMAGES_DIR / out_name
    # -sseof -1 seeks to ~1s before the end (cheap — ffmpeg only decodes the
    # tail); -update 1 rewrites the single output file for every decoded frame,
    # so the file left behind is the very last frame of the clip.
    cmd = [
        "ffmpeg", "-nostdin", "-y", "-sseof", "-1", "-i", str(src),
        "-update", "1", "-q:v", "2", str(out_path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=60)
    except FileNotFoundError:
        return jsonify({"error": "ffmpeg is not available"}), 500
    except subprocess.TimeoutExpired:
        out_path.unlink(missing_ok=True)
        return jsonify({"error": "Frame extraction timed out"}), 500
    if proc.returncode != 0 or not out_path.is_file():
        out_path.unlink(missing_ok=True)
        detail = proc.stderr.decode("utf-8", "replace").strip()[-300:]
        return jsonify({"error": f"Could not extract frame: {detail}"}), 500
    return jsonify({"url": f"/images/{out_name}"})


def _probe_video_info(path):
    """Return {width, height, has_audio, duration} for a video via ffprobe.

    Any field that cannot be determined is None. Used to normalise clips to a
    common resolution and to drive audio handling (fades + silent fill) before
    concatenation; if ffprobe is missing or fails the caller falls back to
    joining clips as a silent montage.
    """
    info = {"width": None, "height": None, "has_audio": False, "duration": None}
    cmd = [
        "ffprobe", "-v", "error", "-show_streams", "-show_format",
        "-of", "json", str(path),
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=30)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return info
    if proc.returncode != 0:
        return info
    try:
        data = json.loads(proc.stdout.decode("utf-8", "replace") or "{}")
    except ValueError:
        return info
    for stream in data.get("streams", []):
        codec_type = stream.get("codec_type")
        if codec_type == "video" and info["width"] is None:
            try:
                info["width"] = int(stream["width"])
                info["height"] = int(stream["height"])
            except (KeyError, ValueError, TypeError):
                pass
        elif codec_type == "audio":
            info["has_audio"] = True
    try:
        info["duration"] = float(data.get("format", {}).get("duration"))
    except (TypeError, ValueError):
        pass
    return info


@bp.route("/api/composite-videos", methods=["POST"])
@login_required
def api_composite_videos():
    """Concatenate several session videos into one, in the given order.

    Powers /video-splice: the browser sends an ordered list of
    /images/ video URLs; ffmpeg concatenates them (re-encoding to the first
    clip's resolution so clips of differing sizes still join cleanly) and the
    result is written to IMAGES_DIR and dropped at the bottom of the chat.

    Audio is preserved: each clip's audio is faded in at its start and out at
    its end so the joins are gentle, and clips that have no audio are backed
    by matching silence so the streams line up. If no clip carries audio (or
    durations are unknown) the output is a silent montage.
    """
    image_store.require_output_storage()
    data = request.get_json(force=True)
    urls = data.get("urls") or []
    if not isinstance(urls, list) or len(urls) < 2:
        return jsonify({"error": "Need at least two videos to composite"}), 400

    srcs = []
    for url in urls:
        filename = str(url).rsplit("/", 1)[-1]
        safe = secure_filename(filename)
        if not safe or safe != filename:
            return jsonify({"error": f"Invalid filename: {filename}"}), 400
        src = config.IMAGES_DIR / safe
        if src.suffix.lower() not in config.VIDEO_EXTS:
            return jsonify({"error": f"Not a video: {filename}"}), 400
        if not src.is_file():
            return jsonify({"error": f"Video not found: {filename}"}), 404
        srcs.append(src)

    n = len(srcs)
    infos = [_probe_video_info(s) for s in srcs]

    # Normalise every clip to the first video's resolution; the concat filter
    # requires matching dimensions, so clips of differing sizes are scaled.
    first = infos[0]
    scale = (
        f"scale={first['width']}:{first['height']},"
        if first["width"] and first["height"]
        else ""
    )

    # Include audio only when at least one clip carries it and every clip's
    # duration is known — silent fill and fade-out timing both need durations.
    keep_audio = any(i["has_audio"] for i in infos) and all(
        i["duration"] for i in infos
    )

    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    out_name = f"{timestamp}_composite_{uuid.uuid4().hex[:8]}.mp4"
    out_path = config.IMAGES_DIR / out_name

    cmd = ["ffmpeg", "-nostdin", "-y"]
    for src in srcs:
        cmd += ["-i", str(src)]

    parts = [f"[{i}:v]{scale}setsar=1,format=yuv420p[v{i}]" for i in range(n)]

    if keep_audio:
        # Clips without their own audio get a silent track of matching length,
        # added as extra lavfi inputs after the real clips (indices n, n+1, …).
        fade = 0.5
        audio_label = {}
        extra_idx = n
        for i, info in enumerate(infos):
            dur = info["duration"]
            fd = min(fade, dur / 2)
            if info["has_audio"]:
                chain = (
                    f"[{i}:a]aformat=sample_rates=44100:channel_layouts=stereo,"
                    f"afade=t=in:st=0:d={fd:.3f},"
                    f"afade=t=out:st={dur - fd:.3f}:d={fd:.3f}[a{i}]"
                )
                parts.append(chain)
                audio_label[i] = f"[a{i}]"
            else:
                cmd += [
                    "-f", "lavfi", "-t", f"{dur:.3f}",
                    "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
                ]
                parts.append(f"[{extra_idx}:a]aformat=sample_rates=44100:"
                             f"channel_layouts=stereo[a{i}]")
                audio_label[i] = f"[a{i}]"
                extra_idx += 1
        concat_inputs = "".join(f"[v{i}]{audio_label[i]}" for i in range(n))
        parts.append(f"{concat_inputs}concat=n={n}:v=1:a=1[outv][outa]")
        tail = [
            "-map", "[outv]", "-map", "[outa]",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
            str(out_path),
        ]
    else:
        concat_inputs = "".join(f"[v{i}]" for i in range(n))
        parts.append(f"{concat_inputs}concat=n={n}:v=1:a=0[outv]")
        tail = ["-map", "[outv]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                str(out_path)]

    cmd += ["-filter_complex", ";".join(parts)] + tail
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=600)
    except FileNotFoundError:
        return jsonify({"error": "ffmpeg is not available"}), 500
    except subprocess.TimeoutExpired:
        out_path.unlink(missing_ok=True)
        return jsonify({"error": "Compositing timed out"}), 500
    if proc.returncode != 0 or not out_path.is_file():
        out_path.unlink(missing_ok=True)
        detail = proc.stderr.decode("utf-8", "replace").strip()[-300:]
        return jsonify({"error": f"Could not composite videos: {detail}"}), 500
    return jsonify({"url": f"/images/{out_name}"})
