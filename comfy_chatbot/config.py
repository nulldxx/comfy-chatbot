import os
from dataclasses import dataclass
import subprocess
from pathlib import Path

def _resolve_build_version():
    v = os.environ.get('BUILD_VERSION', '')
    if v:
        return v
    try:
        result = subprocess.run(
            ['git', 'describe', '--tags', '--always', '--dirty'],
            capture_output=True, text=True, timeout=5,
            cwd=os.path.dirname(os.path.abspath(__file__)),
        )
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
    except Exception:
        pass
    return 'unknown'

BUILD_VERSION = _resolve_build_version()
USERNAME = os.environ.get('APP_USERNAME', 'user')
PASSWORD = os.environ.get('APP_PASSWORD', 'password')
SECRET_KEY = os.environ.get('SECRET_KEY', 'your-secret-key-change-this-in-production')

COMFY_SERVER = os.environ.get('COMFY_SERVER', '192.168.1.135:8000')
COMFY_SERVER_OS = os.environ.get('COMFY_SERVER_OS', 'unix')
# Read ComfyUI's WebSocket progress feed (ws://<COMFY_SERVER>/ws) so the UI can show
# a determinate progress bar. Set to '0' where a proxy in front of ComfyUI blocks
# WebSocket upgrades: generation is unaffected, the bar just stays indeterminate.
COMFY_WS_PROGRESS = os.environ.get('COMFY_WS_PROGRESS', '1') not in ('0', 'false', 'False', '')
COMFY_WORKFLOW_DIR = Path(os.environ.get('COMFY_WORKFLOW_DIR', '/app/workflows'))
COMFY_LORAS_FILE = Path(os.environ.get('COMFY_LORAS_FILE', '/app/workflows/loras-new.json'))


def _norm_workflow_default(raw):
    """Normalise a workflow env-default to the same relative, '/'-joined, no-.json
    form returned by list_workflow_names() — so a nested default like
    'flux/zit-face-detailer(.json)' matches a listed name."""
    if not raw:
        return None
    raw = raw.replace("\\", "/")
    return raw[:-5] if raw.endswith(".json") else raw


@dataclass(frozen=True)
class WorkflowKind:
    """One workflow family: the operation its templates serve.

    key        names the kind everywhere: its subdir of COMFY_WORKFLOW_DIR, the
               /api/workflow-variants/<key>/… URL and the client's descriptor
               (static/js/workflow_types.js — add a new kind there too)
    label      used in "Unknown <label> workflow" errors
    default    template used when a request names none; None = the first listed
    """
    key: str
    label: str
    directory: Path
    default: str | None

    @property
    def listing_url(self):
        return "/api/workflows" if self.key == "generation" else f"/api/{self.key}-workflows"


def _workflow_kind(key, label, default):
    return WorkflowKind(key, label, COMFY_WORKFLOW_DIR / key, default)


def _env_default(name):
    return _norm_workflow_default(os.environ.get(name))


# Each kind lives in its own subdir of the workflow folder (loras.json and
# servers.json stay in the folder root). The COMFY_*_WORKFLOW defaults accept a bare
# or nested name, with or without .json.
WORKFLOW_KINDS = {kind.key: kind for kind in (
    # Text to image: plain chat prompts.
    _workflow_kind("generation", "generation",
                   os.environ.get('COMFY_WORKFLOW', 'z_image_turbo_api')),
    # These re-work a source image, uploaded into <INPUT_IMAGE>, with <PROMPT> and
    # <lora:...> tags.
    _workflow_kind("facedetailer", "face-detailer", _env_default('COMFY_FACEDETAILER_WORKFLOW')),
    _workflow_kind("image2image", "image2image", _env_default('COMFY_IMAGE2IMAGE_WORKFLOW')),
    # Like those, but with no prompt or LoRA tags.
    _workflow_kind("upscaler", "upscaler", _env_default('COMFY_UPSCALER_WORKFLOW')),
    # <INPUT_IMAGE> plus <INPUT_MASK>; removal (e.g. LaMa) takes no <PROMPT>.
    _workflow_kind("inpainting", "inpainting", _env_default('COMFY_INPAINTING_WORKFLOW')),
    _workflow_kind("removal", "removal", _env_default('COMFY_REMOVAL_WORKFLOW')),
    # Video from a source image and an optional <PROMPT>; no LoRA or denoise.
    _workflow_kind("image2video", "image2video", _env_default('COMFY_IMAGE2VIDEO_WORKFLOW')),
    # Video from <PROMPT> alone: no <INPUT_IMAGE>. Used by /t2v.
    _workflow_kind("text2video", "text2video", _env_default('COMFY_TEXT2VIDEO_WORKFLOW')),
    # Upscales <INPUT_VIDEO> with the <UPSCALE_*> settings; no prompt.
    _workflow_kind("vid-upscaler", "video upscaler", _env_default('COMFY_VID_UPSCALER_WORKFLOW')),
)}

# /video-upscale-settings. The app's names for the TopazVideoUpscale node's choices, which
# go into <UPSCALE_MODEL> and <UPSCALE_FORMAT> word for word. Mirrored in utils.js.
VIDEO_UPSCALE_MODELS = {
    "rhea": "Rhea (detail, slow)",
    "proteus": "Proteus (general)",
    "iris": "Iris (faces)",
    "nyx": "Nyx (denoise)",
    "artemis": "Artemis (medium quality)",
}
# Keyed by the container, which also goes to the Save Video node: given another format
# than the upscaler wrote, it would encode the result again.
VIDEO_UPSCALE_FORMATS = {"webm": "WebM (AV1)", "mp4": "MP4 (H.264)"}


def _best_effort_mkdir(p):
    """mkdir -p that never raises. These dirs live on the encrypted output volume,
    which — once a login password is set — is deferred and NOT mounted at process
    start (see the lazy output mount). At import time /app/output is then the bare,
    root-owned bind mount and unwritable by appuser, so an eager mkdir would raise
    PermissionError and break the whole import (config is imported by both gunicorn
    and the entrypoint's deferral guard). The dirs are (re)created at point of use
    once the volume is mounted post-login, so a failure here is safe to swallow."""
    try:
        p.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass


IMAGES_DIR = Path(os.environ.get('COMFY_OUTPUT_DIR', '/tmp/comfy-images'))
_best_effort_mkdir(IMAGES_DIR)
# Temporary mask storage — kept separate from IMAGES_DIR so mask files never
# appear in review grids, slideshows, or bulk-delete/archive operations.
MASKS_DIR = IMAGES_DIR / '.masks'
_best_effort_mkdir(MASKS_DIR)
# Temporary inpaint source images — when the user draws on the image in the mask
# editor, the original + drawing are composited into a temporary source image used
# only for that one inpaint job. Kept out of IMAGES_DIR so it never appears in
# galleries; consumed and deleted once the job uploads it to ComfyUI.
INPAINT_INPUTS_DIR = IMAGES_DIR / '.inpaint-inputs'
_best_effort_mkdir(INPAINT_INPUTS_DIR)
# Per-face square crops for /api/face-detail-multi: written by the job, uploaded
# to ComfyUI as <INPUT_IMAGE>, then deleted. Dot-prefixed so galleries skip it.
FACE_MULTI_INPUTS_DIR = IMAGES_DIR / '.face-multi-inputs'
# Most faces one /api/face-detail-multi request may carry, and its margin range.
FACE_MULTI_MAX_FACES = 4
FACE_MULTI_MAX_MARGIN = 200
# Persistent reference assets (the /references table): desktop-uploaded reference
# videos and audio clips that aren't gallery media. Kept dot-prefixed so they never
# surface in review grids/slideshows/bulk-delete, but — unlike masks/inpaint inputs —
# these are NOT single-use: a reference is reused across many generations and must
# survive reload, so files here persist with stable /references-file/<name> URLs.
REFERENCES_DIR = IMAGES_DIR / '.references'
_best_effort_mkdir(REFERENCES_DIR)
# Per-image seed index (the right-click "Copy seed" menu item): a flat JSON map of
# output filename -> the seed that produced it, written by every generation. A single
# dot-prefixed FILE rather than a directory of sidecars, so it can't be mistaken for
# gallery media: select_images() filters on MEDIA_EXTS, so this is never listed by
# /api/images nor swept into an archive. See seed_store.py.
SEEDS_FILE = IMAGES_DIR / '.seeds.json'
# Cap on the number of remembered seeds. Past this the store drops entries whose
# image no longer exists, then oldest-first — so archiving (which moves files out of
# IMAGES_DIR) self-heals with no hook of its own.
SEED_STORE_MAX = 5000
# The /prompts tree editor's database: one XML document (<prompts><prompt name=…>…)
# on the encrypted output volume. Dot-prefixed so galleries and archives skip it.
# See prompt_store.py.
PROMPTS_FILE = IMAGES_DIR / '.prompts.xml'
# What the LLM chats remember about the user. See memory_store.py. All of it is sent with
# every question, hence the limits.
MEMORIES_FILE = IMAGES_DIR / '.memories.json'
MEMORY_MAX_ENTRIES = 100
MEMORY_MAX_CHARS = 300
PROMPTS_MAX_BYTES = 2 * 1024 * 1024

# Archive config — the /archive-* commands copy images into an encrypted volume
# and then delete the originals (move semantics). The container is unprivileged
# and can't mount the volume itself, so it asks a root host agent (shipped as the
# archive-agent .deb) to run zuluCrypt-cli over a Unix socket. The volume is
# encrypted with SECRET_KEY (the deployment's single secret) and is auto-created
# on first archive if the file is absent; the passphrase is sent to the agent per
# request — the agent never stores it. The agent mounts on the host at a directory
# bind-mounted into the container (with rshared propagation) as ARCHIVE_MOUNT_DIR.
ARCHIVE_VOLUME = os.environ.get('ARCHIVE_VOLUME', '')          # host path to encrypted volume
ARCHIVE_SIZE = os.environ.get('ARCHIVE_SIZE', '20G')           # size of the volume auto-created on first archive
ARCHIVE_AGENT_SOCKET = os.environ.get('ARCHIVE_AGENT_SOCKET', '/run/archive-agent.sock')
ARCHIVE_MOUNT_DIR = Path(os.environ.get('ARCHIVE_MOUNT_DIR', '/app/archive'))
# Marker file the agent writes at the volume root on mount. We refuse to delete
# originals unless this is visible here — proof the encrypted volume actually
# propagated into the container and we're not writing to plain disk. Keep in
# sync with MARKER_NAME in packaging/agent/archive-agent.
ARCHIVE_MARKER = '.comfy-archive'

# /archive-explore browses the archive over many requests (a listing, every
# thumbnail, every slide of a slideshow), so it holds the volume open on a lease
# rather than mounting per request. This is how long the volume stays mounted after
# the last browse request before archive_browse's watchdog closes it again — short
# enough that a forgotten tab doesn't leave the archive decrypted all day, long
# enough to sit and look at pictures. 0 disables the auto-close, leaving the volume
# open until the Close button, an archive op or the idle lockdown shuts it.
ARCHIVE_BROWSE_TIMEOUT_SECONDS = int(
    os.environ.get('ARCHIVE_BROWSE_TIMEOUT_SECONDS', '600'))

# Live-output encryption (opt-in). When OUTPUT_VOLUME is set, the container
# entrypoint asks the host agent to create-if-missing + mount a LUKS volume at
# IMAGES_DIR before serving, and to unmount it on stop — so generated images are
# encrypted at rest whenever the container isn't running. We refuse to generate
# if the mount marker isn't visible here (the agent drops it on mount, same as
# the archive flow): proof the encrypted volume actually propagated in, so a
# bind/propagation failure never silently writes plaintext images to disk.
OUTPUT_VOLUME = os.environ.get('OUTPUT_VOLUME', '')   # host path to the output volume
OUTPUT_MARKER = ARCHIVE_MARKER                        # same marker file the agent drops
# Size of the output volume auto-created on first mount (mirrors ARCHIVE_SIZE).
OUTPUT_SIZE = os.environ.get('OUTPUT_SIZE', '20G')
# Optional distinct passphrase for the output volume. When unset the volume is keyed
# on SECRET_KEY (the deployment's single secret). Once a UI login password is set the
# volume is re-keyed to a password-derived passphrase (see crypto_key); this value is
# only the FIRST-migration/bootstrap key for the output volume.
OUTPUT_PASSWORD = os.environ.get('OUTPUT_PASSWORD', '')

# Filesystem check (/fscheck). e2fsck can only run on an unmounted volume, so the
# output volume — mounted for the container's whole life — is checked at startup
# (before mount, in the entrypoint) rather than on demand; the archive volume
# (normally unmounted) is checked live. The output check's result is written here
# by the entrypoint's `agent_client check-output` and read back by /api/fscheck.
# This path must be a plain container path OUTSIDE IMAGES_DIR (the check runs
# before the output volume is mounted, so a path on it would be shadowed).
OUTPUT_FSCHECK_RESULT = Path(os.environ.get('OUTPUT_FSCHECK_RESULT', '/tmp/comfy-output-fscheck.json'))
# Client-side timeout (seconds) for a fsck request to the agent. Must exceed the
# agent's own e2fsck ceiling (E2FSCK_TIMEOUT_SECONDS = 900) so the agent returns
# its result before the socket read gives up.
FSCK_TIMEOUT = int(os.environ.get('FSCK_TIMEOUT', '1200'))

# Still-image outputs (and acceptable inputs), rendered in the browser via <img>.
# Animated GIF/WebP also live here — they play natively in an <img>.
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
# True video outputs (e.g. from a VHS_VideoCombine node), rendered via <video>.
VIDEO_EXTS = {".mp4", ".webm"}
# Any output file we'll serve/list/delete — image or video.
MEDIA_EXTS = IMAGE_EXTS | VIDEO_EXTS
# Reference audio clips accepted by the /references table (MiniMax H3 R2V). Not
# gallery media — only ever uploaded to REFERENCES_DIR and fed into a workflow.
AUDIO_EXTS = {".mp3", ".wav", ".flac", ".m4a", ".ogg", ".aac"}
# Documents, data and source files that can be attached to an LLM chat. All but .pdf and
# .xlsx are read as plain text. Mirrored as DATA_EXTS in static/js/llm_chat.js.
DATA_EXTS = {
    ".pdf", ".csv", ".tsv", ".json", ".txt", ".md", ".xlsx", ".log", ".xml", ".yaml", ".yml",
    ".toml", ".ini", ".html", ".css", ".js", ".ts", ".py", ".sh", ".ps1", ".sql", ".c", ".h",
    ".cpp", ".cs", ".java", ".go", ".rs", ".rb", ".php",
}
# MiniMax H3's total reference-file budget. A reference video charges once per track
# fed to the workflow, so a clip contributing both its video and its audio costs 2.
# Mirrored client-side as REFERENCE_MAX_FILES in static/js/state.js.
REFERENCE_MAX_FILES = 12
# Most steps one /api/batch-run may carry. Generous, so /face-detail-session over a
# long chat still fits in one run, while still bounding a runaway request.
BATCH_MAX_STEPS = 500
# Bypassable optimisations in the video workflows, toggled per run from /video-settings.
# Each key names a "[opt:<key>] ..." marked node in the template (see
# workflow.bypass_optimisation_nodes); a key absent from a template just bypasses
# nothing. Mirrored client-side as VIDEO_OPTIMIZATIONS in static/js/utils.js, which
# also decides which of them are mutually-exclusive accelerator LoRAs — the server
# takes the client's word for that and only validates the key names.
VIDEO_OPTIMIZATIONS = ("turbo", "accel8fl", "accel8ref", "cache", "sage", "sol",
                       "kitchen", "spectrum")
# Optional profanity filter: a comma-separated list of banned words. Unset or
# empty (the default) disables it. Only the master prompt of /sequence,
# /video-sequence and /video-story is checked — and only for a Grok run,
# since those are the commands that send a user's words off the appliance to a
# third-party LLM; a Basalt model, the default, keeps them here. Parsing and matching live
# in profanity.py.
PROFANITY_FILTER = os.environ.get('PROFANITY_FILTER', '')

AUTO_PURGE_SECONDS = int(os.environ.get('AUTO_PURGE_SECONDS', '300'))

# Idle session lock: after this many seconds with no authenticated request and no
# running job, log everyone off, forget the in-memory login password and close the
# encrypted volumes (see idle_lock.py and services.lockdown.idle_lock_down). Logging back in
# re-opens the output volume via the existing lazy-mount path. 0 disables.
IDLE_TIMEOUT_SECONDS = int(os.environ.get('IDLE_TIMEOUT_SECONDS', '7200'))

# How long the phone chat (/chat) remembers a login, from when the password was typed.
# See remembered_logins.py.
CHAT_LOGIN_SECONDS = 24 * 60 * 60

# ComfyTray REST API (github.com/nulldxx/comfy-tray). A tray app that runs ComfyUI
# headless and exposes /api/status, /api/start and /api/stop so it can be driven
# without reaching the tray menu. It listens on the *same host* as ComfyUI but a
# different port, so one global port covers every entry in servers.json; a server
# with no tray answering there is simply "unmanaged" and gets no start/stop buttons.
# See server_status.py and app.api_server_status.
COMFY_TRAY_PORT = int(os.environ.get('COMFY_TRAY_PORT', '8765'))
# Liveness probes for /server-status. Short, because the panel probes every server
# and the whole point is a quick answer; a slow host reads as down, which is true
# enough for "can I generate on it right now?".
SERVER_PROBE_TIMEOUT = float(os.environ.get('SERVER_PROBE_TIMEOUT', '2.5'))
# Start/stop. Matches ComfyTray's own 15s socket timeout (ApiServer.SocketTimeout),
# so we never wait past the point it would answer. Well inside gunicorn's 120s.
SERVER_POWER_TIMEOUT = float(os.environ.get('SERVER_POWER_TIMEOUT', '15'))

# Basalt, the LLM server behind /llm. Like the tray, it is looked for on the ComfyUI host,
# and it is ComfyTray that starts it. See basalt.py and gpu_engine.py.
BASALT_PORT = int(os.environ.get('BASALT_PORT', '8080'))
# The model used when a chat hasn't picked one: a name, or the start of one.
BASALT_DEFAULT_MODEL = os.environ.get('BASALT_DEFAULT_MODEL', 'gemma4')
# The same, for LLM chats. If the server doesn't have it they use the one above.
BASALT_CHAT_MODEL = os.environ.get('BASALT_CHAT_MODEL', 'qwen4-unbound')
# SearXNG, which searches the web for LLM chats, once the user allows it in a chat. Empty
# means the models aren't offered the web. See web_tools.py.
SEARXNG_URL = os.environ.get('SEARXNG_URL', '').rstrip('/')
# An HTTP proxy, such as a VPN's, that the pages LLM chats read are fetched through:
# http://host:port. Their names are looked up through it too. Empty does both directly.
# SearXNG has its own setting for searches.
WEB_PROXY = os.environ.get('WEB_PROXY', '').strip()
# The socket of the sandbox that runs Python for LLM chats, once the user allows it in a chat.
# Empty means the models aren't offered Python. See python_tools.py.
PYTHON_SANDBOX_SOCKET = os.environ.get('PYTHON_SANDBOX_SOCKET', '').strip()
# The pictures an LLM chat proposes (image_tools.py). The workflows are names as in
# WORKFLOW_KINDS, perhaps with an "@model", and blank uses the default of their kind. The LoRA
# tags, such as "<lora:name:1>", are added to the prompt of every new picture, but not to edits.
LLM_IMAGE_WORKFLOW = os.environ.get('LLM_IMAGE_WORKFLOW', '').strip()
LLM_IMAGE_LORAS = os.environ.get('LLM_IMAGE_LORAS', '').strip()
LLM_EDIT_WORKFLOW = os.environ.get('LLM_EDIT_WORKFLOW', '').strip()
# How long a question to the user about a tool stays open before it counts as a no. The wait
# keeps ComfyUI off the GPU and the idle lock from running.
TOOL_PERMISSION_TIMEOUT = 300
# How long a job waits for an engine to answer after asking for it. Neither includes
# loading a model.
BASALT_START_TIMEOUT = float(os.environ.get('BASALT_START_TIMEOUT', '180'))
COMFY_START_TIMEOUT = float(os.environ.get('COMFY_START_TIMEOUT', '180'))
# Handing the GPU over: how long an engine gets to unload its models before it is stopped
# instead, and how much of the card must be free for ComfyUI to count as unloaded.
ENGINE_UNLOAD_TIMEOUT = float(os.environ.get('ENGINE_UNLOAD_TIMEOUT', '20'))
GPU_FREE_FRACTION = float(os.environ.get('GPU_FREE_FRACTION', '0.8'))
