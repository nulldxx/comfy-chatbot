import secrets
import uuid
import threading
from pathlib import Path
from datetime import datetime
from werkzeug.utils import secure_filename

from comfy_chatbot.config import (
    IMAGES_DIR, MASKS_DIR, INPAINT_INPUTS_DIR, REFERENCES_DIR,
    IMAGE_EXTS, MEDIA_EXTS, VIDEO_EXTS, OUTPUT_VOLUME, OUTPUT_MARKER,
)
from comfy_chatbot.services.errors import ApiError

# Mask token registry: opaque token → (session_user, Path). Single-use; consumed atomically on /api/inpaint.
mask_tokens: dict = {}
mask_tokens_lock = threading.Lock()

# Drawn-input token registry: opaque token → (session_user, Path). Same single-use
# lifecycle as mask_tokens; consumed atomically on /api/inpaint when the user drew
# a hint onto the image.
draw_tokens: dict = {}
draw_tokens_lock = threading.Lock()

MAX_MASK_BYTES = 10 * 1024 * 1024  # 10 MB decoded


def register_mask_token(user, image_bytes):
    """Save mask bytes to MASKS_DIR and return an opaque single-use token."""
    # Created here, not at import: MASKS_DIR lives on the encrypted output volume,
    # which isn't mounted at process start when the mount is deferred (see config).
    MASKS_DIR.mkdir(parents=True, exist_ok=True)
    mask_path = MASKS_DIR / f"mask_{uuid.uuid4().hex}.png"
    mask_path.write_bytes(image_bytes)
    token = secrets.token_urlsafe(32)
    with mask_tokens_lock:
        mask_tokens[token] = (user, mask_path)
    return token


def register_draw_token(user, image_bytes):
    """Save drawn-input bytes to INPAINT_INPUTS_DIR and return an opaque single-use token."""
    # Created here, not at import: see register_mask_token (deferred output volume).
    INPAINT_INPUTS_DIR.mkdir(parents=True, exist_ok=True)
    draw_path = INPAINT_INPUTS_DIR / f"draw_{uuid.uuid4().hex}.png"
    draw_path.write_bytes(image_bytes)
    token = secrets.token_urlsafe(32)
    with draw_tokens_lock:
        draw_tokens[token] = (user, draw_path)
    return token


def _consume_token(registry, lock, token, user, missing):
    """Atomically consume a single-use upload token and return its file.

    Pops under lock so concurrent calls with the same token cannot both succeed, and
    checks that the token belongs to the requesting session user.
    """
    with lock:
        entry = registry.pop(token, None)
    if entry is None or entry[0] != user or not entry[1].is_file():
        raise ApiError(missing, 404)
    return entry[1]


def resolve_mask(token, user):
    """Consume a mask token, returning the mask's path."""
    return _consume_token(mask_tokens, mask_tokens_lock, token, user, "Mask not found")


def resolve_draw_image(token, user):
    """Consume a drawn-input token, returning the composite's path."""
    return _consume_token(draw_tokens, draw_tokens_lock, token, user, "Drawn image not found")


def _resolve_gallery_file(url, kind, allowed_exts):
    filename = url.rsplit("/", 1)[-1]
    safe = secure_filename(filename)
    if not safe or safe != filename:
        raise ApiError(f"Invalid {kind} filename")
    if Path(safe).suffix.lower() not in allowed_exts:
        raise ApiError(f"Source {kind} must be a supported {kind} type")
    path = IMAGES_DIR / safe
    if not path.is_file():
        raise ApiError(f"Source {kind} not found", 404)
    return safe, path


def resolve_input_image(image_url):
    """Return (safe_name, path) for a gallery image URL."""
    return _resolve_gallery_file(image_url, "image", IMAGE_EXTS)


def resolve_input_video(video_url):
    """Return (safe_name, path) for a gallery video URL."""
    return _resolve_gallery_file(video_url, "video", VIDEO_EXTS)


def resolve_reference(url, allowed_exts):
    """Resolve a /references table slot URL to a local Path.

    Accepts either a gallery URL (``/images/<name>``, for chat images/videos pinned
    as references) or a reference-store URL (``/references-file/<name>``, for
    desktop-uploaded reference videos/audio). Validates the filename and that its
    suffix is in ``allowed_exts`` (the caller passes IMAGE_EXTS / VIDEO_EXTS /
    AUDIO_EXTS per slot type). Generalises resolve_input_image for the multi-media,
    multi-directory reference case.
    """
    url = (url or "").strip()
    if not url:
        raise ApiError("Empty reference URL")
    if url.startswith("/references-file/"):
        base = REFERENCES_DIR
    elif url.startswith("/images/"):
        base = IMAGES_DIR
    else:
        raise ApiError(f"Unrecognised reference URL: {url}")
    filename = url.rsplit("/", 1)[-1]
    safe = secure_filename(filename)
    if not safe or safe != filename:
        raise ApiError("Invalid reference filename")
    if Path(safe).suffix.lower() not in allowed_exts:
        raise ApiError(f"Reference has an unsupported type: {safe}")
    path = base / safe
    if not path.is_file():
        raise ApiError("Reference file not found", 404)
    return path


def save_reference(data, ext):
    """Keep ``data`` in the reference store under a made-up name. Returns its URL."""
    name = f"{datetime.now():%Y%m%d_%H%M%S}_ref_{uuid.uuid4().hex[:8]}{ext}"
    REFERENCES_DIR.mkdir(parents=True, exist_ok=True)
    (REFERENCES_DIR / name).write_bytes(data)
    return f"/references-file/{name}"


def delete_references(urls):
    """Delete files that save_reference stored."""
    for url in urls:
        try:
            (REFERENCES_DIR / url.rsplit("/", 1)[-1]).unlink(missing_ok=True)
        except OSError:
            continue


def select_images(scope, filenames=None):
    """Resolve an archive/listing scope to a list of media Paths in IMAGES_DIR.

    Covers both images and videos (MEDIA_EXTS) so archiving sweeps up generated
    clips as well as stills.

    - "all"     -> every media file.
    - "today"   -> media whose mtime is today (mirrors the /api/images filter).
    - "session" -> the supplied filenames, validated like api_delete_image.
    Raises ValueError on an unknown scope or an invalid session filename.
    """
    if not IMAGES_DIR.is_dir():
        return []
    if scope == "session":
        selected = []
        for name in (filenames or []):
            safe = secure_filename(name)
            if not safe or safe != name:
                raise ValueError(f"Invalid filename: {name}")
            path = IMAGES_DIR / safe
            if path.suffix.lower() not in MEDIA_EXTS:
                raise ValueError(f"Invalid filename: {name}")
            if path.is_file():
                selected.append(path)
        return selected
    files = [p for p in IMAGES_DIR.iterdir() if p.suffix.lower() in MEDIA_EXTS]
    if scope == "today":
        today = datetime.now().date()
        files = [
            p for p in files
            if datetime.fromtimestamp(p.stat().st_mtime).date() == today
        ]
    elif scope != "all":
        raise ValueError(f"Unknown scope: {scope}")
    return files


def output_storage_ready():
    """False when live-output encryption is enabled (OUTPUT_VOLUME set) but the
    encrypted volume isn't mounted here."""
    return not OUTPUT_VOLUME or (IMAGES_DIR / OUTPUT_MARKER).exists()


def require_output_storage():
    """Refuse (503) to start work that would write images to plain disk."""
    if not output_storage_ready():
        raise ApiError("Encrypted output volume is not mounted; "
                       "refusing to write images to plain disk.", 503)
