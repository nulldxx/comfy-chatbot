import os
import re
import json
import logging
import time
import uuid
import threading
from pathlib import Path
from datetime import datetime
from functools import partial
from dataclasses import replace

import requests
from werkzeug.utils import secure_filename

from comfy_chatbot import basalt, chat_tools, config, document_tools, gpu_engine, grok, image_tools, llm_chats, llm_tools, memory_store, prompt_tools, python_tools, tool_permissions, web_tools
from comfy_chatbot.config import (WORKFLOW_KINDS, IMAGES_DIR, AUTO_PURGE_SECONDS,
                    COMFY_WS_PROGRESS, VIDEO_EXTS, FACE_MULTI_INPUTS_DIR)
from comfy_chatbot.ComfyServer import ComfyServer, JobCancelled, JobRetry
from comfy_chatbot.comfy_progress import ProgressListener, node_titles_for, node_weights_for
from comfy_chatbot.catalogue import parse_loras_from_prompt, resolve_workflow_path, server_auto_purge_enabled
from comfy_chatbot.generation_pipeline import (GenerationRequest, ReferenceSet, VideoSpec,
                                 build_mapping, upload_inputs, edit_graph, collect_outputs)
from comfy_chatbot.persistence import append_session_image, append_session_note, rename_session
from comfy_chatbot.prompt_builders import apply_replacements, build_video_prompt, derive_face_detail_prompt
from comfy_chatbot.seed_store import forget as forget_seed
from comfy_chatbot.llm_client import BadReplyError, Llm, LlmError
from comfy_chatbot.prompt_writer import generate_prompt_sequence, generate_video_prompt_sequence
from comfy_chatbot.services.errors import ApiError

log = logging.getLogger("comfy_chatbot.app")

# In-memory job tracking. Each job record carries:
#   status:          "pending" | "running" | "done" | "error" | "cancelled"
#   kind:            "image" | "video" | "text" | "sequence" | "sequence-run" | "batch-run" | "task"
#   workflow_name:   filename of the workflow template (None for sequence jobs)
#   recording_name:  chat file a sequence-run/batch-run appends images to, or an LLM chat's
#                    turn its question and answer, and a proposed picture its files
#   proposal:        the id of the proposal a picture is made from, in an LLM chat
#   question:        the question of an LLM chat's turn
#   permission:      the open question to the user about a tool, in an LLM chat's turn
#   prompt:          user prompt (empty string for upscale/sequence)
#   summary:         short human label for /jobs cards
#   server:          ComfyUI server address (None for sequence jobs)
#   prompt_id:       ComfyUI prompt id once submitted (None otherwise)
#   started_at:      unix time when the job was created
#   finished_at:     unix time of terminal status (None while running)
#   images / assets: list of /images/... URLs produced (assets is the canonical name)
#   error:           string when status == "error"
#   cancel:          threading.Event the client can set via /api/cancel
#   events:          append-only list of JSON-encoded SSE messages (replay log)
#   cond:            threading.Condition used to notify SSE watchers of new events
#   session:         requests.Session for in-flight Grok calls (sequence jobs only)
jobs: dict = {}
jobs_lock = threading.Lock()

# The last workflow submitted to ComfyUI, stored after all placeholder
# substitution, LoRA stripping, resolution/steps overrides, and seed
# randomisation — i.e. exactly what was sent to the server.
_last_sent: dict | None = None
_last_sent_lock = threading.Lock()


def get_last_sent_workflow() -> dict | None:
    """Return a copy of the last submitted workflow record, or None."""
    with _last_sent_lock:
        return dict(_last_sent) if _last_sent is not None else None

# The seed used by the most recent primary generation (t2i / i2v / t2v). /getseed
# reads it via get_last_seed() so the next of those runs can reproduce it. None
# until the first such generation completes its seed step; not persisted.
_last_seed: int | None = None
_last_seed_lock = threading.Lock()


def get_last_seed() -> int | None:
    """Return the seed of the most recent tracked generation, or None."""
    with _last_seed_lock:
        return _last_seed


def set_last_seed(seed: int) -> None:
    """Record the seed of a tracked generation for later reuse via /getseed."""
    global _last_seed
    with _last_seed_lock:
        _last_seed = seed

# Cap how long a single ComfyUI poll loop will wait for completion. Long video
# renders can easily exceed 10 minutes, so we use 4 hours instead of the old
# 600s cap — cancellation via cancel_event keeps the loop responsive regardless.
COMFY_POLL_TIMEOUT_SECONDS = 4 * 60 * 60

# Eviction bounds for the jobs dict (see _evict_old_jobs). Terminal jobs older
# than the keep window are dropped; we always keep up to MAX_TERMINAL_JOBS most
# recent terminal jobs even if older than the window. Non-terminal jobs are
# never evicted automatically.
MAX_TERMINAL_JOBS = 50
TERMINAL_JOB_KEEP_SECONDS = 24 * 60 * 60
TERMINAL_STATUSES = ("done", "error", "cancelled")


class _JobChannel:
    """Append-only event log with a Condition for reattachable SSE streams.

    Replaces the per-job queue.Queue. send() appends the encoded event to the
    log and notifies all waiters; a new SSE connection can replay every event
    emitted so far and then block on next_after() for further events. This lets
    a returning client (whose browser dropped the original SSE) still see the
    terminal done/error/cancelled message — and the resulting asset URLs.
    """

    def __init__(self):
        self.events: list[str] = []
        self.cond = threading.Condition()
        self.closed = False

    def send(self, encoded: str):
        with self.cond:
            self.events.append(encoded)
            self.cond.notify_all()

    def close(self):
        with self.cond:
            self.closed = True
            self.cond.notify_all()

    def snapshot(self) -> list[str]:
        with self.cond:
            return list(self.events)

    def next_after(self, index: int, timeout: float):
        """Return (new_events_list, closed_flag) for events past ``index``.

        Blocks up to ``timeout`` seconds for at least one new event. Returns an
        empty list and the current closed flag on timeout — the caller treats
        that as a keep-alive opportunity.
        """
        with self.cond:
            if len(self.events) <= index and not self.closed:
                self.cond.wait(timeout=timeout)
            return list(self.events[index:]), self.closed


def _evict_old_jobs_locked():
    """Trim the jobs dict. Caller must hold jobs_lock.

    - Drops terminal jobs older than TERMINAL_JOB_KEEP_SECONDS.
    - If more than MAX_TERMINAL_JOBS terminal jobs remain, drops the oldest
      ones until the cap is met.
    - Never touches non-terminal jobs (pending/running) — they're live.
    """
    now = time.time()
    terminal = [
        (jid, rec) for jid, rec in jobs.items()
        if rec.get("status") in TERMINAL_STATUSES
    ]
    for jid, rec in terminal:
        finished = rec.get("finished_at") or rec.get("started_at") or now
        if now - finished > TERMINAL_JOB_KEEP_SECONDS:
            jobs.pop(jid, None)

    terminal = [
        (jid, rec) for jid, rec in jobs.items()
        if rec.get("status") in TERMINAL_STATUSES
    ]
    if len(terminal) > MAX_TERMINAL_JOBS:
        terminal.sort(key=lambda kv: kv[1].get("finished_at") or kv[1].get("started_at") or 0)
        for jid, _ in terminal[: len(terminal) - MAX_TERMINAL_JOBS]:
            jobs.pop(jid, None)


def _mark_terminal_locked(job_id: str, status: str, **extra):
    """Set terminal status + finished_at on a job. Caller must hold jobs_lock."""
    rec = jobs.get(job_id)
    if not rec:
        return
    rec["status"] = status
    rec["finished_at"] = time.time()
    for k, v in extra.items():
        rec[k] = v


def _build_summary(workflow_name: str | None, prompt: str, kind: str) -> str:
    """Short human-facing label for /jobs cards. Workflow basename + prompt prefix."""
    base = ""
    if workflow_name:
        base = Path(workflow_name).stem
    prompt_clean = (prompt or "").strip().replace("\n", " ")
    if len(prompt_clean) > 60:
        prompt_clean = prompt_clean[:57] + "…"
    label = base or kind
    if prompt_clean:
        return f"{label} · {prompt_clean}"
    return label

# Auto-purge: free GPU memory on a ComfyUI server after a period of idleness.
# Runs server-side so it fires even if the user closes their browser.
purge_state: dict = {}  # server_address -> {"timer": threading.Timer | None, "active": int}
purge_lock = threading.Lock()


# ---------------------------------------------------------------------------
# Auto-purge timers
# ---------------------------------------------------------------------------

def _auto_purge(server_address):
    with purge_lock:
        state = purge_state.get(server_address)
        if state:
            state["timer"] = None
    # Re-checked at fire time: the flag may have been switched off while the
    # timer was pending.
    if not server_auto_purge_enabled(server_address):
        print(f"Auto-purge skipped for {server_address}: disabled for this server", flush=True)
        return
    try:
        ComfyServer(server_address).free_memory()
        print(f"Auto-purged GPU memory on {server_address} after {AUTO_PURGE_SECONDS}s idle", flush=True)
    except Exception as e:
        print(f"Auto-purge failed for {server_address}: {e}", flush=True)


def _cancel_purge_timer_locked(state):
    if state["timer"] is not None:
        state["timer"].cancel()
        state["timer"] = None


def purge_generation_started(server_address):
    """Cancel any pending purge and mark a generation as running on this server."""
    with purge_lock:
        state = purge_state.setdefault(server_address, {"timer": None, "active": 0})
        _cancel_purge_timer_locked(state)
        state["active"] += 1


def purge_generation_finished(server_address):
    """Schedule a purge once the last running generation on this server ends,
    unless auto-purge is switched off for this server in servers.json."""
    enabled = server_auto_purge_enabled(server_address)  # file IO, kept outside the lock
    with purge_lock:
        state = purge_state.setdefault(server_address, {"timer": None, "active": 0})
        state["active"] = max(0, state["active"] - 1)
        if state["active"] == 0:
            _cancel_purge_timer_locked(state)
            if not enabled:
                return
            timer = threading.Timer(AUTO_PURGE_SECONDS, _auto_purge, args=(server_address,))
            timer.daemon = True
            timer.start()
            state["timer"] = timer


def cancel_auto_purge(server_address):
    with purge_lock:
        state = purge_state.get(server_address)
        if state:
            _cancel_purge_timer_locked(state)


# ---------------------------------------------------------------------------
# Background generation thread
# ---------------------------------------------------------------------------

def _submit_and_poll(job_id, channel, cancel_event, retry_event, request, server,
                     workflow, send):
    """Submit the finished graph and wait for it; return ComfyUI's prompt data.

    Records what was sent (get_last_sent_workflow), writes jobs[job_id]["prompt_id"]
    so /api/cancel can interrupt the run, and turns poll_status's 2s heartbeat into
    "tick" events carrying the progress listener's latest snapshot.
    """
    if cancel_event.is_set():
        raise JobCancelled()

    global _last_sent
    with _last_sent_lock:
        _last_sent = {
            "workflow": workflow,
            "workflow_name": request.workflow_name,
            "server": request.server_address,
            "submitted_at": time.time(),
        }

    # Start reading ComfyUI's progress feed *before* submitting: it buffers nothing,
    # so a socket opened after the POST misses the opening messages. Pure telemetry —
    # a listener that can't connect just leaves the client's progress bar
    # indeterminate.
    listener = None
    if COMFY_WS_PROGRESS:
        try:
            listener = ProgressListener(request.server_address, server.client_id,
                                        node_titles_for(workflow), len(workflow),
                                        node_weights_for(workflow))
            listener.start()
        except Exception as e:                    # never cost the user an image
            print(f"[comfy-progress] listener unavailable: {e}")
            listener = None

    def progress(msg_str):
        if msg_str == ".":
            snap = listener.latest() if listener is not None else None
            channel.send(json.dumps({"type": "tick", **(snap or {})}))
        else:
            send("progress", message=msg_str)

    try:
        send("progress", message=f"Submitting to {request.server_address}...")
        prompt_id = server.submit_workflow(workflow)
        with jobs_lock:
            jobs[job_id]["prompt_id"] = prompt_id
        if listener is not None:
            listener.bind(prompt_id)
        send("progress", message=f"Queued (ID: {prompt_id[:8]}…) — generating")

        return server.poll_status(prompt_id, COMFY_POLL_TIMEOUT_SECONDS, progress,
                                  cancel_event=cancel_event, retry_event=retry_event)
    finally:
        # Cancel, retry, timeout and success all land here, so the reader thread
        # can't outlive the poll it was feeding.
        if listener is not None:
            listener.stop()


def _run_generation_core(job_id, channel, cancel_event, request, retry_event=None):
    """Run one GenerationRequest; shared by every job kind.

    Runs the generation_pipeline stages around _submit_and_poll, emitting progress on
    ``channel`` and honouring ``cancel_event``, and returns the list of ``/images/...``
    URLs. If Basalt has the GPU, it is unloaded first (gpu_engine). It
    brackets the auto-purge counters, but does NOT set terminal job status or close the
    channel — the caller owns the job lifecycle. Raises JobCancelled on cancellation and
    other exceptions on failure.
    """
    def send(msg_type, **kwargs):
        channel.send(json.dumps({"type": msg_type, **kwargs}))

    purge_generation_started(request.server_address)
    try:
        # Resolve and confine to the workflow dir: workflow_name is client-supplied (and
        # may name a subfolder), so a "../" can't be allowed to escape it. It may also
        # carry an "@model" suffix naming one of the template's alternate models.
        workflow_path, model_variant = resolve_workflow_path(
            request.workflow_dir or WORKFLOW_KINDS["generation"].directory, request.workflow_name)
        send("progress", message=f"Loading workflow: {workflow_path.name}")
        template = workflow_path.read_text()
        gpu_engine.ensure_comfy(request.server_address, cancel_event,
                                lambda message: send("progress", message=message))
        server = ComfyServer(request.server_address)

        mapping = build_mapping(request, template, send)
        plan = upload_inputs(request, template, mapping, server, send)
        workflow, seed = edit_graph(template, mapping, plan, request, model_variant,
                                    server, send)
        # Every job kind records the seed against its own output files, while only
        # primary generations (t2i / i2v / t2v) update the global that /getseed reads.
        if request.track_seed and seed is not None:
            set_last_seed(seed)

        prompt_data = _submit_and_poll(job_id, channel, cancel_event, retry_event,
                                       request, server, workflow, send)
        return collect_outputs(server, prompt_data, request, job_id, IMAGES_DIR, seed, send)
    finally:
        purge_generation_finished(request.server_address)


# ---------------------------------------------------------------------------
# LLM requests (Basalt)
# ---------------------------------------------------------------------------

def busy_job_on(host, exclude=None):
    """The summary of an unfinished ComfyUI job on ``host``, other than ``exclude``."""
    with jobs_lock:
        return next((job.get("summary") or job["kind"] for job_id, job in jobs.items()
                     if job_id != exclude and job.get("server")
                     and job.get("status") not in TERMINAL_STATUSES
                     and gpu_engine.host_of(job["server"]) == host), None)


def ask_basalt(job_id, server_address, model, messages, emit, on_progress=None):
    """Basalt's reply to ``messages``, as a step of an existing job.

    It runs on the ComfyUI server's host and is started if necessary. ``model`` None means
    its default. ``emit`` gets the engine's start-up messages, ``on_progress`` (default:
    the same) the model's.
    """
    with jobs_lock:
        cancel_event = jobs[job_id]["cancel"]
    host = gpu_engine.host_of(server_address)
    with gpu_engine.llm_session(host, lambda h: busy_job_on(h, exclude=job_id),
                                cancel_event, emit):
        model = model or basalt.list_models(host)["default"]
        if not model:
            raise basalt.BasaltError(f"Basalt on {host} has no usable models")
        return basalt.chat(host, model, messages, cancel_event, on_progress or emit)


def sequence_llm(job_id, choice, server_address, emit, cancel_event=None, session=None):
    """The llm_client.Llm for ``choice`` (from routes.parsers.parse_sequence_llm), asked as a
    step of an existing job: {model} is a Basalt model, with None for its default, and a
    ``choice`` of None is Grok. ``cancel_event`` and ``session`` are for Grok (grok.as_llm);
    a Basalt request is cancelled through the job.

    A Basalt model's own progress is dropped, so the job's "Asking <model>…" status stays up;
    only a retry replaces it.
    Its reply may use all the context there is, so the generators' token limits, which are
    set for Grok and leave no room for thinking, aren't passed on.
    """
    if choice is None:
        return grok.as_llm(cancel_event=cancel_event, session=session)

    def ask(system, user, _max_tokens):
        return ask_basalt(job_id, server_address, choice["model"], [
            {"role": "system", "content": system}, {"role": "user", "content": user},
        ], emit, on_progress=lambda message: None)

    name = choice["model"] or basalt.expected_default(gpu_engine.host_of(server_address))
    return Llm(name, ask, notify=emit)


def _error_event(error):
    """The fields of the "error" event for an exception. An unusable LLM reply goes with
    it in full, for the UI to fold out."""
    event = {"message": str(error)}
    if isinstance(error, BadReplyError):
        event["reply"] = error.reply
    return event


def start_llm_question_job(prompt, image, model, server_address):
    """Ask one question, optionally about an image file (/llm). "done" carries ``text``."""
    def ask(emit, job_id):
        return {"text": ask_basalt(job_id, server_address, model,
                                   [basalt.user_message(prompt, image)], emit)}

    return start_background_job(ask, kind="text", summary=_build_summary(None, prompt, "text"))


# ---------------------------------------------------------------------------
# LLM chats (llm_chats.py holds their files and messages)
# ---------------------------------------------------------------------------

DELTA_SECONDS = 0.1

# Held while checking that a chat has no turn running and starting one.
_llm_turn_lock = threading.Lock()


class _ReplyStream:
    """Sends an answer to the job's watchers as it is written, a few pieces at a time."""

    def __init__(self, channel):
        self.channel, self.text = channel, ""
        self.sent, self.last = 0, 0.0

    def add(self, piece):
        self.text += piece
        if time.monotonic() - self.last >= DELTA_SECONDS:
            self.flush()

    def flush(self):
        if self.sent < len(self.text):
            self.channel.send(json.dumps({"type": "delta", "text": self.text[self.sent:]}))
        self.sent, self.last = len(self.text), time.monotonic()

    def reset(self):
        self.text, self.sent = "", 0
        self.channel.send(json.dumps({"type": "reset"}))


def _active_turn_locked(name):
    """(job_id, job) of the turn being answered in an LLM chat. Caller holds jobs_lock."""
    return next(((job_id, job) for job_id, job in jobs.items()
                 if job.get("question") and job.get("recording_name") == name
                 and job["status"] not in TERMINAL_STATUSES), (None, None))


def new_llm_chats():
    """Documents, without messages, of the LLM chats whose first question is being
    answered. They have no file until it is."""
    with jobs_lock:
        fields = [{"kind": "llm", "recordingName": job["recording_name"], "messages": [],
                   **job["new_chat"]} for job in jobs.values()
                  if job.get("new_chat") and job["recording_name"]
                  and job["status"] not in TERMINAL_STATUSES]
    return {doc["recordingName"]: doc for doc in fields}


def answering_llm_chats():
    """The names of the LLM chats with a question being answered."""
    with jobs_lock:
        return {job["recording_name"] for job in jobs.values()
                if job.get("question") and job.get("recording_name")
                and job["status"] not in TERMINAL_STATUSES}


def attachments_being_asked():
    """Names of the files attached to the questions being answered, which no chat has yet."""
    with jobs_lock:
        return {item["url"].rsplit("/", 1)[-1] for job in jobs.values()
                if job.get("question") and job["status"] not in TERMINAL_STATUSES
                for item in job["question"].get("attachments") or []}


def active_llm_turn(name):
    """{job_id, question} of the turn being answered in an LLM chat, or None."""
    with jobs_lock:
        job_id, job = _active_turn_locked(name)
        return {"job_id": job_id, "question": job["question"]} if job else None


def _image_jobs_locked(name):
    """[(job_id, job)] of the pictures being made for an LLM chat. Caller holds jobs_lock."""
    return [(job_id, job) for job_id, job in jobs.items()
            if job.get("proposal") and job["recording_name"] == name
            and job["status"] not in TERMINAL_STATUSES]


def active_llm_images(name):
    """[{job_id, id, prompt}] of the pictures being made for an LLM chat. ``id`` is the
    proposal's, and ``prompt`` is as the user left it: the chat has it once the picture is made."""
    with jobs_lock:
        return [{"job_id": job_id, "id": job["proposal"], "prompt": job["prompt"]}
                for job_id, job in _image_jobs_locked(name)]


def drop_llm_jobs(name):
    """Stop the chat's turn and pictures, if any, without saving them: it is being deleted."""
    with jobs_lock:
        _, turn = _active_turn_locked(name)
        pictures = [job for _, job in _image_jobs_locked(name)]
        for job in [*([turn] if turn else []), *pictures]:
            job["recording_name"] = None
            job["cancel"].set()
    for job in pictures:
        if job["prompt_id"]:
            try:
                ComfyServer(job["server"]).interrupt(job["prompt_id"])
            except (requests.exceptions.RequestException, RuntimeError) as e:
                log.info("Could not interrupt a picture: %s", type(e).__name__)


def _save_llm_turn(job_id, messages, system, settings, allowed):
    """Save to whatever the chat is called by now. Under jobs_lock, like
    append_image_to_recording, so that a rename or a deletion can't come in between. Returns
    whether it was saved: a deleted chat isn't."""
    with jobs_lock:
        name = jobs[job_id]["recording_name"]
        if name:
            llm_chats.append_turn(name, messages, system=system, settings=settings,
                                  allowed=allowed)
        return bool(name)


def _name_llm_chat(job_id, title):
    """Give a chat that has a made-up name a title. Returns its name either way."""
    with jobs_lock:
        name = jobs[job_id]["recording_name"]
    if not title or not name or not llm_chats.is_temporary(name):
        return name
    for n in range(1, 100):
        wanted = title if n == 1 else f"{title}-{n}"
        try:
            rename_and_retarget_session(name, wanted)
            return wanted
        except FileExistsError:
            continue
        except OSError:             # renamed or deleted by the user meanwhile
            break
    with jobs_lock:
        return jobs[job_id]["recording_name"]


def _ask_permission(job_id, emit, ability, card):
    """Have the user decide whether the model may use ``ability`` in the chat of this turn.
    True is saved with the chat. None means nobody answered in time."""
    asked = {"id": str(uuid.uuid4()), "answered": threading.Event(), "allow": None}
    with jobs_lock:
        job = jobs[job_id]
        job["permission"] = asked
    job["channel"].send(json.dumps({"type": "permission", "id": asked["id"],
                                    "ability": ability, **card}))
    emit("Waiting for your permission…")
    deadline = time.monotonic() + config.TOOL_PERMISSION_TIMEOUT
    try:
        while not asked["answered"].wait(0.2) and time.monotonic() < deadline:
            if job["cancel"].is_set():
                raise JobCancelled()
    finally:
        with jobs_lock:
            job["permission"] = None
            if asked["allow"] and job["recording_name"]:
                try:
                    llm_chats.allow(job["recording_name"], ability)
                except (ApiError, OSError) as e:    # it is saved with the answer as well
                    log.warning("Could not save a tool permission yet: %s", type(e).__name__)
        job["channel"].send(json.dumps({"type": "permission_closed", "id": asked["id"],
                                        "allowed": bool(asked["allow"])}))
    emit("Asking…")
    return asked["allow"]


def answer_permission(job_id, request_id, allow):
    """The user's answer to _ask_permission. The first one counts."""
    with jobs_lock:
        if job_id not in jobs:
            raise ApiError("Job not found", 404)
        asked = jobs[job_id].get("permission")
        if not asked or asked["id"] != request_id or asked["answered"].is_set():
            raise ApiError("This is no longer waiting for an answer", 409)
        asked["allow"] = allow
        asked["answered"].set()


def _known_memories(settings):
    """The memories for a chat's next answer, or None if it doesn't use memory."""
    if not settings["memory"]:
        return None
    try:
        return memory_store.load()
    except ApiError as e:           # the panel says so; an answer needn't wait for it
        log.warning("Answering without memory: %s", e)
        return None


def _update_memories(job_id, host, model, messages, memories, emit):
    """Have the model note what the newest of ``messages`` says about the user. Returns the
    changes made. The answer is already saved, so nothing that goes wrong here may fail the job."""
    with jobs_lock:
        job = jobs[job_id]
    emit("Updating memory…")
    try:
        reply = basalt.chat(host, model, llm_chats.memory_request(messages, memories),
                            job["cancel"], reasoning_effort="none", max_tokens=600)
        if job["cancel"].is_set():
            return []
        return memory_store.apply(llm_chats.parse_memory_reply(reply, memories))
    except (basalt.BasaltError, JobCancelled, ApiError, OSError) as e:
        log.info("Could not update the memories: %s", type(e).__name__)
        return []


def _llm_tools(job_id, messages, allowed, cancel_event, emit):
    """The tools for a chat's next answer, or None if none are set up. Each set that
    needs permission asks for itself before its first use."""
    def current():
        with jobs_lock:
            return jobs[job_id]["recording_name"]

    allowed, sets, notes = set(allowed), [], []
    images = image_tools.ImageTools(messages, cancel_event, emit)
    if images:
        sets.append(images)
    reader = document_tools.DocumentTools(messages, cancel_event, emit)
    if reader:
        sets.append(reader)
    web = [web_tools.WebTools(messages, cancel_event, emit)] if web_tools.available() else []
    chats = chat_tools.ChatTools(current, cancel_event, emit)
    private = [s for s in (chats, prompt_tools.PromptTools(cancel_event, emit)) if s]
    offered = [s for s in [*web, *private] if not tool_permissions.shut_out(s.ability, allowed)]
    sets += offered
    if web and private:
        what = " and ".join(tool_permissions.PRIVATE[s.ability] for s in private)
        closed = [s for s in [*web, *private] if s not in offered]
        lost = "the web" if closed == web else what if offered else "either"
        notes.append(
            f"To keep the user's data private, a chat can use either the web or {what}, never both. " + (
                f"This chat can't use {lost}. If the user needs that, tell them to start a new chat."
                if closed else
                "Using one here closes the other for good, so choose what the question needs."))
    if python_tools.available():
        sets.append(python_tools.PythonTools(messages, cancel_event, emit))
    return llm_tools.ToolSets([
        tool_permissions.GatedTools(s, allowed, partial(_ask_permission, job_id, emit))
        for s in sets], notes) if sets else None


def _wait_for_images(job_id, emit):
    """Let the pictures being made for a turn's chat finish: until then ComfyUI has the GPU and
    llm_session would refuse. Call it before llm_session, which a picture waits for in turn."""
    told = False
    while True:
        with jobs_lock:
            job = jobs[job_id]
            name = job["recording_name"]
            if not (name and _image_jobs_locked(name)):
                return
        if not told:
            emit("Waiting for the picture to finish…")
            told = True
        if job["cancel"].wait(0.2):
            raise JobCancelled()


def start_llm_chat_turn(name, question, system, settings, server_address):
    """Answer ``question``, a message as llm_chats stores them, in the chat ``name``.

    A failed turn saves nothing. A stopped one saves what was written, if anything.
    """
    def history(job):
        """(messages, allowed), read as late as possible so that a picture is among them."""
        with jobs_lock:
            current = job["recording_name"]
        saved = current and llm_chats.load(current)
        return ([*(saved["messages"] if saved else []), question],
                saved.get("allowed", []) if saved else [])

    def turn(emit, job_id):
        with jobs_lock:
            job = jobs[job_id]
        cancel_event, reply = job["cancel"], _ReplyStream(job["channel"])
        host = gpu_engine.host_of(server_address)
        title = llm_chats.fallback_title(question["content"])
        _wait_for_images(job_id, emit)
        messages, allowed = history(job)
        with gpu_engine.llm_session(host, lambda h: busy_job_on(h, exclude=job_id),
                                    cancel_event, emit):
            model = settings["model"] or basalt.list_models(host)["chat_default"]
            if not model:
                raise basalt.BasaltError(f"Basalt on {host} has no usable models")

            tools = _llm_tools(job_id, messages, allowed, cancel_event, emit)
            memories = _known_memories(settings)

            def ask(earlier_media, tools):
                return basalt.chat(
                    host, model,
                    llm_chats.basalt_messages(system, messages, earlier_media, memories or (),
                                              tools.instructions if tools else (), calls=bool(tools)),
                    cancel_event, emit, reply.add, reply.reset, tools=tools)

            stopped = kept = False
            try:
                try:
                    # Basalt may refuse because the model was changed for one that can't read older
                    # media, or because it can't use tools. Without those it can still answer.
                    tries = [(True, tools)]
                    if llm_chats.has_earlier_media(messages):
                        tries.append((False, tools))
                    if tools:
                        tries.append((tries[-1][0], None))
                    for n, attempt in enumerate(tries, 1):
                        try:
                            text = ask(*attempt)
                            break
                        except basalt.RefusedError as e:
                            if n == len(tries) or (tries[n][1] is None and tools and tools.called):
                                raise
                            if tools and tries[n][1] is None:
                                log.warning("Basalt refused an LLM chat's tools; asking without them")
                                tools.went_without(str(e))
                    if attempt[1]:
                        tools.check_answer(text)
                except JobCancelled:
                    text, stopped = reply.text.strip(), True
                    if not text:
                        raise
                reply.flush()

                steps = {"steps": tools.steps} if tools and tools.steps else {}
                answer = {"role": "assistant", "content": text, **steps,
                          **({"stopped": True} if stopped else {})}
                kept = _save_llm_turn(job_id, [question, answer], system, settings,
                                      tools.allowed if tools else ())
            finally:
                if tools and not kept:
                    tools.discard()

            changes = []
            if memories is not None and question["content"] and not stopped:
                changes = _update_memories(job_id, host, model, messages, memories, emit)

            with jobs_lock:
                current = job["recording_name"]
            if current and llm_chats.is_temporary(current) and not stopped:
                emit("Naming the chat…")
                try:
                    title = llm_chats.title_slug(basalt.chat(
                        host, model, llm_chats.title_request(question["content"], text),
                        cancel_event, reasoning_effort="none", max_tokens=40)) or title
                except (basalt.BasaltError, JobCancelled) as e:
                    log.info("Could not ask for a chat title: %s", e)
        return {"text": text, "stopped": stopped, **steps,
                **({"memory": changes} if changes else {}), "name": _name_llm_chat(job_id, title)}

    with _llm_turn_lock:
        if active_llm_turn(name):
            raise ApiError("This chat is still being answered", 409)
        saved = llm_chats.load(name)
        if saved:
            llm_chats.update_settings(name, system=system, settings=settings)
        return start_background_job(
            turn, kind="text", summary=_build_summary(None, question["content"], "text"),
            recording_name=name, question=question,
            new_chat=None if saved else {"system": system, "settings": settings})


def _save_llm_images(prompt, job_id, urls):
    """Save a proposal's finished pictures to whatever the chat is called by now, under jobs_lock
    like _save_llm_turn. They are deleted if the chat was."""
    with jobs_lock:
        job = jobs[job_id]
        name = job["recording_name"]
        files = llm_chats.add_images(name, job["proposal"], prompt, urls) if name else None
    if files is None:
        for url in urls:
            _discard_gallery_file(url)
        raise JobCancelled()
    return {"files": files}


def start_llm_image(name, proposal_id, prompt):
    """Make the picture that the model proposed in the chat ``name``, with ``prompt``. Returns
    the job's id. Its "done" event has ``files``, which are saved with the chat by then."""
    with _llm_turn_lock:
        doc = llm_chats.load(name)
        step = doc and llm_chats.find_proposal(doc, proposal_id)
        if not step:
            raise ApiError("This picture is no longer in the chat", 404)
        if any(image["id"] == proposal_id for image in active_llm_images(name)):
            raise ApiError("This picture is already being made", 409)
        server = (doc.get("settings") or {}).get("server") or {}
        request = image_tools.request_for(
            step, prompt, server.get("address") or config.COMFY_SERVER,
            server.get("os") or config.COMFY_SERVER_OS)
        return start_generation_job(request, save=partial(_save_llm_images, prompt),
                                    recording_name=name, proposal=proposal_id, prompt=prompt)


def _upscale_request(auto, url, server_address, server_os):
    """The run that upscales the gallery video ``url`` as an AutoUpscale asks. The result
    takes its file time, so it keeps its place in the gallery."""
    path = _gallery_path(url)
    return GenerationRequest("", [], server_address, server_os, auto.workflow_name,
                             workflow_dir=auto.workflow_dir, input_video=path,
                             upscale=auto.spec, preserve_mtime_from=path.name)


def _auto_upscale(urls, request, core, send):
    """Replace the videos among a finished run's ``urls`` with upscaled ones.

    The render is already paid for, so a failed or cancelled upscale keeps the original
    and never fails the job. Returns (urls, extra fields for the "done" event): a
    ``warning`` to show, and ``stopped`` when the user cancelled, so that nothing
    chained to this run starts.
    """
    out, extra = [], {}
    for url in urls:
        if extra or not _is_video_url(url):
            out.append(url)
            continue
        send("progress", message="Upscaling the video…")
        try:
            upscaled = core(_upscale_request(
                request.auto_upscale, url, request.server_address, request.server_os))
        except JobCancelled:
            extra = {"warning": "Upscale cancelled; kept the original video.", "stopped": True}
            out.append(url)
        except Exception as e:
            extra = {"warning": f"Upscale failed; kept the original video. {e}"}
            out.append(url)
        else:
            _discard_gallery_file(url)
            out.extend(upscaled)
    return out, extra


def run_generation(job_id, request, save=None):
    """Run one generation as its own tracked job, then its automatic upscale if it has one.
    ``save(job_id, urls)`` is called with the results, and returns more fields for "done".

    Thin wrapper over _run_generation_core: reads the job's channel/cancel from the
    record, runs the core pipeline, and owns the terminal lifecycle (mark
    done/cancelled/error, close the channel). External behaviour is unchanged.
    """
    with jobs_lock:
        channel = jobs[job_id]["channel"]
        cancel_event = jobs[job_id]["cancel"]
        jobs[job_id]["status"] = "running"

    def send(msg_type, **kwargs2):
        channel.send(json.dumps({"type": msg_type, **kwargs2}))

    try:
        image_urls = _run_generation_core(job_id, channel, cancel_event, request)
        extra = {}
        if request.auto_upscale is not None:
            image_urls, extra = _auto_upscale(
                image_urls, request,
                partial(_run_generation_core, job_id, channel, cancel_event), send)
        if save is not None:
            extra = {**extra, **save(job_id, image_urls)}
        with jobs_lock:
            _mark_terminal_locked(job_id, "done", images=image_urls, assets=image_urls)
        send("done", images=image_urls, **extra)
    except JobCancelled:
        with jobs_lock:
            _mark_terminal_locked(job_id, "cancelled")
        send("cancelled", message="Cancelled")
    except Exception as e:
        with jobs_lock:
            _mark_terminal_locked(job_id, "error", error=str(e))
        send("error", message=str(e))
    finally:
        channel.close()


def start_generation_job(request, save=None, **fields):
    """Create a tracked job and spawn its generation thread; return the job_id. ``save`` is
    run_generation's, and ``fields`` are added to the job's record.

    The /jobs view classifies the job as a video when any video setting is present, or
    its source is one.
    """
    job_id = str(uuid.uuid4())
    kind = "video" if request.video.is_set() or request.input_video else "image"
    summary = _build_summary(request.workflow_name, request.prompt, kind)
    with jobs_lock:
        jobs[job_id] = {
            "status": "pending",
            "channel": _JobChannel(),
            "images": [],
            "assets": [],
            "cancel": threading.Event(),
            "server": request.server_address,
            "prompt_id": None,
            "kind": kind,
            "workflow_name": request.workflow_name,
            "prompt": request.prompt,
            "summary": summary,
            "started_at": time.time(),
            "finished_at": None,
            "error": None,
            **fields,
        }
        _evict_old_jobs_locked()

    t = threading.Thread(target=run_generation, args=(job_id, request, save), daemon=True)
    t.start()
    return job_id


def run_face_detail_super(job_id, request, count):
    """Run the face-detailer ``count`` times over the same source image.

    Each pass calls _run_generation_core with identical inputs; the only thing
    that varies is the seed (randomize_seeds gives every submission a fresh one),
    so the result is ``count`` variations of the same detailed face. All the URLs
    are collected and returned together in the terminal ``done`` event, where the
    client renders them as a tile picker. Mirrors run_generation's lifecycle
    ownership but loops instead of running once.
    """
    with jobs_lock:
        channel = jobs[job_id]["channel"]
        cancel_event = jobs[job_id]["cancel"]
        jobs[job_id]["status"] = "running"

    def send(msg_type, **kwargs2):
        channel.send(json.dumps({"type": msg_type, **kwargs2}))

    all_urls = []
    try:
        for i in range(1, count + 1):
            if cancel_event.is_set():
                raise JobCancelled()
            send("progress", message=f"Detail {i}/{count}…")
            urls = _run_generation_core(job_id, channel, cancel_event, request)
            all_urls.extend(urls)
        with jobs_lock:
            _mark_terminal_locked(job_id, "done", images=all_urls, assets=all_urls)
        send("done", images=all_urls)
    except JobCancelled:
        with jobs_lock:
            _mark_terminal_locked(job_id, "cancelled", images=all_urls, assets=all_urls)
        send("cancelled", message="Cancelled")
    except Exception as e:
        with jobs_lock:
            _mark_terminal_locked(job_id, "error", error=str(e), images=all_urls, assets=all_urls)
        send("error", message=str(e))
    finally:
        channel.close()


def start_face_detail_super_job(request, count):
    """Create a tracked N-variation face-detail job; return its job_id.

    Sibling of start_generation_job for the /face-detail-super path: the record
    is identical (an image job) but the thread runs run_face_detail_super, which
    loops ``count`` times and returns all the variations at once.
    """
    job_id = str(uuid.uuid4())
    summary = _build_summary(request.workflow_name, request.prompt, "image")
    with jobs_lock:
        jobs[job_id] = {
            "status": "pending",
            "channel": _JobChannel(),
            "images": [],
            "assets": [],
            "cancel": threading.Event(),
            "server": request.server_address,
            "prompt_id": None,
            "kind": "image",
            "workflow_name": request.workflow_name,
            "prompt": request.prompt,
            "summary": summary,
            "started_at": time.time(),
            "finished_at": None,
            "error": None,
        }
        _evict_old_jobs_locked()

    t = threading.Thread(target=run_face_detail_super, args=(job_id, request, count),
                         daemon=True)
    t.start()
    return job_id


# ---------------------------------------------------------------------------
# Multi-face face-detail (/api/face-detail-multi)
# ---------------------------------------------------------------------------
#
# The user paints up to four face masks, each with its own prompt. For each
# face we cut a square (mask bbox + margin) out of the working image, upscale
# it, run the face-detailer over just that square, then paste the result back
# with a feathered margin. One final composite is saved; the per-face ComfyUI
# outputs are intermediates and are deleted. See ADR/multi-face-detail.md.

def run_face_detail_multi(job_id, request, faces, image_path, margin):
    """Detail each face in ``faces`` (``[{prompt, loras, mask: Path}]``) over
    ``image_path`` and emit a single composited image in ``done``. ``request`` holds
    the settings every face shares."""
    from comfy_chatbot import face_multi
    from PIL import Image

    with jobs_lock:
        channel = jobs[job_id]["channel"]
        cancel_event = jobs[job_id]["cancel"]
        jobs[job_id]["status"] = "running"

    def send(msg_type, **kwargs2):
        channel.send(json.dumps({"type": msg_type, **kwargs2}))

    intermediates = []
    crops = []
    final_urls = []
    try:
        with Image.open(image_path) as src:
            working = src.convert("RGB")
        width, height = working.size
        plans = []
        for face in faces:
            with Image.open(face["mask"]) as m:
                mask = m.convert("L")
            if mask.size != working.size:
                mask = mask.resize(working.size, Image.Resampling.NEAREST)
            bbox = face_multi.mask_bbox(mask)
            if bbox is None:
                continue
            plans.append((face, bbox, face_multi.square_box(bbox, margin, width, height)))
        if not plans:
            raise ValueError("No painted faces to detail")

        total = len(plans)
        FACE_MULTI_INPUTS_DIR.mkdir(parents=True, exist_ok=True)
        for i, (face, bbox, box) in enumerate(plans, 1):
            if cancel_event.is_set():
                raise JobCancelled()
            send("progress", message=f"Face {i}/{total}…")
            crop_path = FACE_MULTI_INPUTS_DIR / f"face_{uuid.uuid4().hex}.png"
            crops.append(crop_path)
            face_multi.prepare_crop(working, box).save(crop_path)
            urls = _run_generation_core(job_id, channel, cancel_event, replace(
                request, prompt=face["prompt"], loras=face["loras"],
                input_image=crop_path, cleanup_input_image=True,
            ))
            intermediates.extend(urls)
            stills = [u for u in urls if not _is_video_url(u)]
            if not stills:
                raise RuntimeError(f"Face {i}: the face-detailer returned no image")
            with Image.open(_gallery_path(stills[0])) as out:
                processed = out.convert("RGB")
            face_multi.paste_back(working, processed, box,
                                  face_multi.feather_alpha(box, bbox))

        name = (f"{datetime.now().strftime('%Y%m%d_%H%M%S')}"
                f"_facemulti_{uuid.uuid4().hex[:8]}.png")
        dest = IMAGES_DIR / name
        working.save(dest)
        try:
            st = Path(image_path).stat()
            os.utime(dest, (st.st_atime, st.st_mtime))
        except OSError:
            pass
        final_urls = [f"/images/{name}"]
        with jobs_lock:
            _mark_terminal_locked(job_id, "done", images=final_urls, assets=final_urls)
        send("done", images=final_urls)
    except JobCancelled:
        with jobs_lock:
            _mark_terminal_locked(job_id, "cancelled", images=[], assets=[])
        send("cancelled", message="Cancelled")
    except Exception as e:
        with jobs_lock:
            _mark_terminal_locked(job_id, "error", error=str(e), images=[], assets=[])
        send("error", message=str(e))
    finally:
        for url in intermediates:
            _discard_gallery_file(url)
        for path in crops + [face["mask"] for face in faces]:
            try:
                Path(path).unlink(missing_ok=True)
            except OSError:
                pass
        channel.close()


def start_face_detail_multi_job(request, faces, image_path, margin):
    """Create a tracked multi-face face-detail job; return its job_id."""
    job_id = str(uuid.uuid4())
    label = " | ".join(f["prompt"] for f in faces)
    summary = _build_summary(request.workflow_name, label, "image")
    with jobs_lock:
        jobs[job_id] = {
            "status": "pending",
            "channel": _JobChannel(),
            "images": [],
            "assets": [],
            "cancel": threading.Event(),
            "server": request.server_address,
            "prompt_id": None,
            "kind": "image",
            "workflow_name": request.workflow_name,
            "prompt": label,
            "summary": summary,
            "started_at": time.time(),
            "finished_at": None,
            "error": None,
        }
        _evict_old_jobs_locked()

    t = threading.Thread(target=run_face_detail_multi,
                         args=(job_id, request, faces, image_path, margin), daemon=True)
    t.start()
    return job_id


# ---------------------------------------------------------------------------
# Character sheet (/character-sheet)
# ---------------------------------------------------------------------------
#
# Up to seven image2image runs over one portrait, each at its own panel size
# (<WIDTH>/<HEIGHT>), composited onto a white 3840×2160 sheet. Panels the client
# already has (``cached``) are reused, so a regenerated panel can be folded into
# a fresh sheet without re-running the rest. Unlike face-multi, the per-panel
# outputs are KEPT: they are the cache. See ADR/character-sheet.md.

def run_character_sheet(job_id, request, source, panels, compose):
    """Generate the uncached ``panels`` (``[{key, prompt, loras, cached}]``)
    from ``source``, emitting a ``panel`` event for each, then composite the
    sheet when ``compose`` is set. ``request`` holds the settings every panel
    shares."""
    from comfy_chatbot import character_sheet

    with jobs_lock:
        channel = jobs[job_id]["channel"]
        cancel_event = jobs[job_id]["cancel"]
        jobs[job_id]["status"] = "running"

    def send(msg_type, **kwargs2):
        channel.send(json.dumps({"type": msg_type, **kwargs2}))

    results = {}            # key -> /images/ URL, cached and new
    try:
        todo = [p for p in panels if p.get("cached") is None]
        for p in panels:
            if p.get("cached") is not None:
                results[p["key"]] = f"/images/{Path(p['cached']).name}"
        total = len(todo)
        for i, p in enumerate(todo, 1):
            if cancel_event.is_set():
                raise JobCancelled()
            spec = character_sheet.PANELS[p["key"]]
            send("progress", message=f"Panel {i}/{total} — {spec['label']}…")
            send("panel_start", key=p["key"])
            w, h = spec["size"]
            urls = _run_generation_core(job_id, channel, cancel_event, replace(
                request, prompt=p["prompt"], loras=p["loras"],
                input_image=source, out_width=w, out_height=h,
            ))
            stills = [u for u in urls if not _is_video_url(u)]
            if not stills:
                raise RuntimeError(f"{spec['label']}: the workflow returned no image")
            for extra in urls:              # a multi-output graph: keep only the first still
                if extra != stills[0]:
                    _discard_gallery_file(extra)
            results[p["key"]] = stills[0]
            with jobs_lock:
                jobs[job_id]["assets"].append(stills[0])
            send("panel", key=p["key"], url=stills[0])

        final = []
        if compose:
            if cancel_event.is_set():
                raise JobCancelled()
            send("progress", message="Compositing character sheet…")
            sheet = character_sheet.compose_sheet(
                {k: _gallery_path(u) for k, u in results.items()})
            name = (f"{datetime.now().strftime('%Y%m%d_%H%M%S')}"
                    f"_charsheet_{uuid.uuid4().hex[:8]}.png")
            sheet.save(IMAGES_DIR / name)
            final = [f"/images/{name}"]
        with jobs_lock:
            assets = jobs[job_id]["assets"] + final
            _mark_terminal_locked(job_id, "done", images=final, assets=assets)
        send("done", images=final, panels=results)
    except JobCancelled:
        with jobs_lock:
            _mark_terminal_locked(job_id, "cancelled")
        send("cancelled", message="Cancelled", panels=results)
    except Exception as e:
        with jobs_lock:
            _mark_terminal_locked(job_id, "error", error=str(e))
        send("error", message=str(e), panels=results)
    finally:
        channel.close()


def start_character_sheet_job(request, source, panels, compose):
    """Create a tracked character-sheet job; return its job_id."""
    job_id = str(uuid.uuid4())
    label = "Character sheet" if compose else \
        "Character sheet panel: " + ", ".join(p["key"] for p in panels)
    summary = _build_summary(request.workflow_name, label, "image")
    with jobs_lock:
        jobs[job_id] = {
            "status": "pending",
            "channel": _JobChannel(),
            "images": [],
            "assets": [],
            "cancel": threading.Event(),
            "server": request.server_address,
            "prompt_id": None,
            "kind": "image",
            "workflow_name": request.workflow_name,
            "prompt": label,
            "summary": summary,
            "started_at": time.time(),
            "finished_at": None,
            "error": None,
        }
        _evict_old_jobs_locked()

    t = threading.Thread(target=run_character_sheet,
                         args=(job_id, request, source, panels, compose), daemon=True)
    t.start()
    return job_id


# ---------------------------------------------------------------------------
# Prompt-sequence jobs
# ---------------------------------------------------------------------------
#
# A /sequence (or /video-sequence) call makes one potentially-slow request
# to an LLM. Rather than block the request thread until it returns, we run
# it as a tracked job — exactly like a ComfyUI generation — so the client can
# watch it over SSE and cancel it with the same ✕ button. Cancellation sets
# the job's cancel event and closes its requests.Session, which aborts a call to Grok.

def case_preserving_replace(text, src, dst):
    """Replace every occurrence of ``src`` in ``text`` case-insensitively, adapting
    the replacement's case to the matched text: an ALL-CAPS match yields an
    all-caps replacement, a Capitalised match yields a capitalised replacement,
    otherwise the replacement is used exactly as written. E.g. with src "bird"
    and dst "dog": "bird"→"dog", "Bird"→"Dog", "BIRD"→"DOG"."""
    if not src:
        return text

    def repl(m):
        matched = m.group(0)
        if matched.isupper():
            return dst.upper()
        if matched[:1].isupper():
            return dst[:1].upper() + dst[1:]
        return dst

    return re.sub(re.escape(src), repl, text, flags=re.IGNORECASE)


# An angle-bracket tag (<lora:name:0.8>, <PROMPT> …) plus the whitespace and at
# most one comma separating it from what came before, so dropping a duplicate
# doesn't leave ", ," or a double space behind.
_ANGLE_TAG_RE = re.compile(r"(\s*,?\s*)(<[^<>]+>)")


def dedupe_angle_tags(text):
    """Drop every repeat of a ``<…>`` tag, keeping its first occurrence.

    Tags match when their contents are equal ignoring case and surrounding
    whitespace — ``<lora:a:1>`` and ``<LORA:a:1>`` are the same tag, but
    ``<lora:a:1>`` and ``<lora:a:0.8>`` are not. A /sequence-replacement whose
    "to" carries a LoRA tag adds it on every match, and LLMs often repeat the
    subject several times per prompt."""
    if not text or "<" not in text:
        return text
    seen = set()

    def repl(m):
        key = m.group(2)[1:-1].strip().lower()
        if key in seen:
            return ""
        seen.add(key)
        return m.group(0)

    return _ANGLE_TAG_RE.sub(repl, text)


def apply_sequence_replacements(text, replacements):
    """/sequence-replacement: every pair via case_preserving_replace, then a
    dedupe pass so a tag the replacements introduced appears only once."""
    if not replacements:
        return text
    for src, dst in replacements:
        text = case_preserving_replace(text, src, dst)
    return dedupe_angle_tags(text)


# ---------------------------------------------------------------------------
# Server-side sequence runs
# ---------------------------------------------------------------------------
#
# A sequence *run* drives the whole loop server-side in one job: expand the
# master prompt via an LLM, then generate each image sequentially on this thread
# via _run_generation_core, appending every finished image to the recording
# chat file. Because the loop and the persistence live on the server, a run
# keeps going — and stays recoverable via /chats — after the browser
# disconnects. A connected browser watches the same job over SSE and sees each
# image arrive through an "image" event.

# The fields of one /video-sequence shot (see prompt_writer.generate_video_prompt_sequence).
# Everything but the still prompt is the image's videoMeta, from which the client
# assembles the MiniMax H3 image2video prompt (buildVideoPrompt in utils.js).
VIDEO_META_KEYS = ("description", "soundscape", "music")
VIDEO_SHOT_KEYS = ("prompt",) + VIDEO_META_KEYS


def _gallery_path(url):
    """The IMAGES_DIR path behind an /images/... URL this run produced."""
    return IMAGES_DIR / secure_filename(url.rsplit("/", 1)[-1])


def _is_video_url(url):
    return Path(url).suffix.lower() in VIDEO_EXTS


def _discard_gallery_file(url):
    """Delete a file superseded by its face-detailed or upscaled version, as the client's
    in-place auto face-detail does. Best-effort: a leftover file costs nothing."""
    path = _gallery_path(url)
    try:
        path.unlink(missing_ok=True)
        forget_seed(path.name)
    except OSError:
        pass


class _StepRunner:
    """The per-shot machinery a server-driven run is built from.

    Shared by run_sequence_run and run_batch_run: both are "a list of ComfyUI stages
    on one job thread, each result recorded into the chat session". It owns the job's
    channel and cancel/retry events, the pause-on-failure retry loop (run_stage), the
    persist-and-stream step (record), the terminal bookkeeping (finish), and the
    generate → auto face-detail → auto image2video chain for a still (run_still).
    """

    def __init__(self, job_id, gen_settings, server, server_os, face_auto=None, video_auto=None):
        with jobs_lock:
            rec = jobs[job_id]
            self.channel = rec["channel"]
            self.cancel_event = rec["cancel"]
            self.retry_event = rec["retry"]
            rec["status"] = "running"
        self.job_id = job_id
        # Persisted with the session on its first recorded asset, so JSON-safe only.
        self.gen_settings = gen_settings
        self.server = server
        self.server_os = server_os
        self.face_auto = face_auto
        self.video_auto = video_auto
        self.all_urls = []
        self.failed = []

    def send(self, msg_type, **kwargs):
        self.channel.send(json.dumps({"type": msg_type, **kwargs}))

    def check_cancel(self):
        if self.cancel_event.is_set():
            raise JobCancelled()

    def request(self, prompt, loras, workflow, **fields):
        """A GenerationRequest against this run's server."""
        return GenerationRequest(prompt, loras, self.server, self.server_os, workflow,
                                 **fields)

    def core(self, request):
        """One _run_generation_core call under this run's job and events."""
        return _run_generation_core(self.job_id, self.channel, self.cancel_event,
                                    request, retry_event=self.retry_event)

    def run_stage(self, i, total, fail_prompt, progress_msg, retry_msg, fn, stage=None):
        """Run one ComfyUI stage of shot ``i`` until it succeeds or the run is cancelled.

        The user can abort a stuck/failed stage (via /api/retry-shot, which trips
        retry_event) to re-run it without losing completed shots or the remaining
        queue. A failed attempt pauses here — waiting for a retry or a whole-run
        cancel — rather than advancing, so the user stays in control. Only this
        stage re-runs: a failed face-detail or video doesn't regenerate its still.
        """
        tag = {"stage": stage} if stage else {}
        while True:
            self.check_cancel()
            self.retry_event.clear()
            self.send("progress", message=progress_msg)
            try:
                return fn()
            except JobCancelled:
                raise
            except JobRetry:
                self.send("progress", message=retry_msg)
                continue
            except Exception as e:
                # Persist and surface the failure, then pause until the user
                # retries (retry_event) or cancels the whole run (cancel_event).
                error = f"{stage}: {e}" if stage else str(e)
                self.failed.append({"index": i, "prompt": fail_prompt, "error": error, **tag})
                try:
                    append_failure_to_recording(self.job_id, fail_prompt, error)
                except Exception:
                    pass
                self.send("shot_failed", prompt=fail_prompt, error=error, index=i, total=total, **tag)
                while not self.retry_event.is_set():
                    self.check_cancel()
                    time.sleep(0.25)
                # Retry requested: drop this failure from the record (it will be
                # re-attempted) and loop.
                self.failed[:] = [f for f in self.failed
                                  if (f.get("index"), f.get("stage")) != (i, stage)]

    def record(self, url, prompt, video_meta, i, total, message_prompt=None, stage=None,
               video_source=None):
        """Persist one finished asset to the session and stream it to the browser.

        ``video_source`` (videos only) is what the asset was generated from, kept so
        the video's ↺ button can re-run it — see persistence.append_session_image.
        """
        self.all_urls.append(url)
        try:
            append_image_to_recording(
                self.job_id, url, prompt, video_meta, self.gen_settings,
                message_prompt=message_prompt, video_source=video_source,
            )
        except Exception as e:
            self.send("progress", message=f"Warning: could not persist to session: {e}")
        self.send("image", url=url, prompt=prompt, videoMeta=video_meta, index=i, total=total,
                  **({"stage": stage} if stage else {}),
                  **({"videoSource": video_source} if video_source else {}))

    def record_videos(self, urls, prompt, video_meta, i, total, auto_upscale=None,
                      message_prompt=None, **fields):
        """Record a shot's ``urls``, upscaling each video first if ``auto_upscale`` is set.

        The upscaled video replaces the original before anything is recorded. A cancel
        during it records the original. ``fields`` go to record().
        """
        for url in urls:
            finals = [url]
            if auto_upscale is not None and _is_video_url(url):
                try:
                    finals = self.run_stage(
                        i, total, message_prompt or prompt,
                        f"Upscaling {i}/{total}…", f"Retrying upscale {i}/{total}…",
                        partial(self.core, _upscale_request(
                            auto_upscale, url, self.server, self.server_os)),
                        stage="video-upscale",
                    )
                except JobCancelled:
                    self.record(url, prompt, video_meta, i, total,
                                message_prompt=message_prompt, **fields)
                    raise
                _discard_gallery_file(url)
            for final in finals:
                self.record(final, prompt, video_meta, i, total,
                            message_prompt=message_prompt, **fields)

    def run_still(self, i, total, item_prompt, video_meta, urls):
        """Record freshly generated ``urls`` for shot ``i``, running the auto passes.

        Auto face-detail replaces the still before anything is recorded, so the session
        and the video stage only ever see the detailed image. Like the client's pass it
        is skipped when no face prompt can be derived (the prompt has no <lora:…> tag).
        Auto image2video then runs on each recorded still.
        """
        face_auto, video_auto = self.face_auto, self.video_auto
        for url in urls:
            stills = [url]
            face_prompt, face_loras = "", []
            if face_auto and not _is_video_url(url):
                fp = apply_replacements(
                    face_auto["prompt"] or derive_face_detail_prompt(item_prompt),
                    face_auto["replacements"],
                )
                if fp:
                    face_prompt, face_loras = parse_loras_from_prompt(fp)
            if face_auto and face_prompt:
                try:
                    detailed = self.run_stage(
                        i, total, item_prompt,
                        f"Face-detailing {i}/{total}…", f"Retrying face-detail {i}/{total}…",
                        partial(self.core, self.request(
                            face_prompt, face_loras, face_auto["workflow"],
                            workflow_dir=face_auto["workflow_dir"],
                            input_image=_gallery_path(url),
                            preserve_mtime_from=_gallery_path(url).name,
                            denoise=face_auto["denoise"],
                        )),
                        stage="face-detail",
                    )
                except JobCancelled:
                    # Keep the undetailed still rather than orphaning it.
                    self.record(url, item_prompt, video_meta, i, total)
                    raise
                if detailed:
                    _discard_gallery_file(url)
                    stills = detailed

            for still in stills:
                self.record(still, item_prompt, video_meta, i, total)
                if not video_auto or _is_video_url(still):
                    continue
                # The prompt the 🎬 button would build (startImage2VideoFor), minus
                # the 🎞️ end frame: every shot starts from its own still.
                v_prompt = video_auto["override_prompt"] or build_video_prompt(
                    apply_replacements(item_prompt, video_auto["replacements"]),
                    video_meta, audio=video_auto["audio"],
                )
                v_clean, _ = parse_loras_from_prompt(v_prompt)
                self.send("shot", index=i, total=total, prompt=v_prompt,
                          videoMeta=video_meta, stage="image2video")
                videos = self.run_stage(
                    i, total, v_prompt,
                    f"Image2video {i}/{total}…", f"Retrying image2video {i}/{total}…",
                    partial(self.core, self.request(
                        v_clean, [], video_auto["workflow"],
                        workflow_dir=video_auto["workflow_dir"],
                        input_image=_gallery_path(still),
                        steps=video_auto["steps"],
                        video=VideoSpec.from_settings(video_auto),
                        disabled_optimizations=video_auto["disabled_optimizations"],
                        references=video_auto["references"],
                    )),
                    stage="image2video",
                )
                # Stored against the still's prompt and meta, as runImage2Video
                # stores a video; the user line shows the prompt it ran with.
                self.record_videos(
                    videos, item_prompt, video_meta, i, total, video_auto.get("auto_upscale"),
                    message_prompt=v_prompt, stage="image2video",
                    video_source={"kind": "i2v", "prompt": v_prompt, "image": still})

    def finish(self, status, error=None, **done_extra):
        """Mark the job terminal and emit the matching SSE event. ``error`` is the exception."""
        extra = {"images": self.all_urls, "assets": self.all_urls, "failed": self.failed}
        with jobs_lock:
            if status == "error":
                _mark_terminal_locked(self.job_id, status, error=str(error), **extra)
            else:
                _mark_terminal_locked(self.job_id, status, **extra)
        if status == "done":
            self.send("done", images=self.all_urls, failed=self.failed, **done_extra)
        elif status == "cancelled":
            self.send("cancelled", message="Cancelled")
        else:
            self.send("error", **_error_event(error))


def run_sequence_run(job_id, master, count, replacements, video, gen_settings, auto=None,
                     llm=None):
    """Expand ``master`` via ``llm`` (see sequence_llm; None = Grok), then render every shot on this thread.

    Each shot is up to three ComfyUI stages: generate the still; face-detail it in
    place when ``auto["face"]`` is set (/face-detail-auto); then, for a /video-sequence
    with ``auto["video"]`` set (/video-sequence-auto), image2video the result. See
    routes.parsers.parse_sequence_auto for the shape of ``auto``.
    """
    with jobs_lock:
        session = jobs[job_id]["session"]
    run = _StepRunner(
        job_id, gen_settings, gen_settings["server"], gen_settings["server_os"],
        face_auto=(auto or {}).get("face"),
        video_auto=(auto or {}).get("video") if video else None,
    )
    send = run.send
    out = []

    try:
        run.check_cancel()

        writer = sequence_llm(job_id, llm, run.server,
                              lambda message: send("progress", message=message),
                              cancel_event=run.cancel_event, session=session)
        send("progress", message=f"Asking {writer.name} for {count} {'shot' if video else 'prompt'}(s)…")

        if video:
            shots = generate_video_prompt_sequence(master, count, llm=writer)
            for shot in shots:
                item = {key: apply_sequence_replacements(shot.get(key, ""), replacements)
                        for key in VIDEO_SHOT_KEYS}
                out.append(item)
        else:
            prompts = generate_prompt_sequence(master, count, llm=writer)
            for p in prompts:
                out.append(apply_sequence_replacements(p, replacements))

        # Let a connected browser render the plan (also drives /sequence-review).
        send("prompts", prompts=out, video=video)

        extra_prompt = (gen_settings.get("extraPrompt") or "").strip()
        total = len(out)
        for i, item in enumerate(out, start=1):
            run.check_cancel()

            if video:
                item_prompt = item.get("prompt", "")
                video_meta = {key: item.get(key, "") for key in VIDEO_META_KEYS}
            else:
                item_prompt = item
                video_meta = None
            if not item_prompt:
                continue

            clean_prompt, loras = parse_loras_from_prompt(item_prompt)
            if not clean_prompt:
                send("progress", message=f"Shot {i}/{total}: empty after LoRA tags, skipping")
                continue
            # extraPrompt is appended for generation only, matching the client's
            # old runGeneration behaviour — the stored/displayed prompt (used for
            # append_image_to_recording and the "image" event below) stays the
            # original item_prompt, without the suffix.
            gen_prompt = f"{clean_prompt} {extra_prompt}".strip() if extra_prompt else clean_prompt

            # Announce the start of this shot so the attached client can open a
            # fresh per-shot bubble (with its own status line, retry/cancel buttons
            # and generation timer) before the "Generating…"/"Queued…" progress and
            # the final image arrive. Carries the original prompt (pre-extra) and
            # video meta so the bubble's user line matches the "image" event.
            # Emitted once, before the retry loop, so the client keeps the same
            # per-shot bubble across any retries.
            send("shot", index=i, total=total, prompt=item_prompt, videoMeta=video_meta)

            urls = run.run_stage(
                i, total, item_prompt, f"Generating {i}/{total}…", f"Retrying {i}/{total}…",
                partial(run.core, run.request(
                    gen_prompt, loras, gen_settings["workflow"],
                    workflow_dir=WORKFLOW_KINDS["generation"].directory,
                    width=gen_settings.get("width"),
                    height=gen_settings.get("height"),
                    steps=gen_settings.get("steps"),
                )),
            )
            run.run_still(i, total, item_prompt, video_meta, urls)

        run.finish("done", prompts=out, video=video)

    except JobCancelled:
        run.finish("cancelled")
    except LlmError as e:
        # A cancel during the Grok call closes the session, surfacing as a
        # LlmError from the aborted request — report it as a cancellation.
        if run.cancel_event.is_set():
            run.finish("cancelled")
        else:
            run.finish("error", error=e)
    except Exception as e:
        run.finish("error", error=e)
    finally:
        run.channel.close()
        try:
            session.close()
        except Exception:
            pass


def start_sequence_run_job(master, count, replacements, video, recording_name, gen_settings,
                           auto=None, llm=None):
    """Create a tracked server-side sequence run; return its job_id.

    The record carries both a requests.Session (so /api/cancel can abort the Grok
    call) and, once generation starts, a prompt_id/server (so /api/cancel can
    interrupt the in-flight ComfyUI job). recording_name is the session file the
    run appends each image to; it may be retargeted mid-run by
    rename_and_retarget_session (see append_image_to_recording).
    """
    summary = _build_summary(None, master, "video-sequence-run" if video else "sequence-run")
    return _start_run_job(
        run_sequence_run, (master, count, replacements, video, gen_settings, auto, llm),
        kind="sequence-run", recording_name=recording_name, server=gen_settings.get("server"),
        workflow_name=gen_settings.get("workflow"), prompt=master, summary=summary,
        session=requests.Session(),
    )


def _start_run_job(target, args, *, kind, recording_name, server, workflow_name, prompt,
                   summary, session=None):
    """Create the job record a _StepRunner-driven run needs and start its thread."""
    job_id = str(uuid.uuid4())
    with jobs_lock:
        jobs[job_id] = {
            "status": "pending",
            "channel": _JobChannel(),
            "images": [],
            "assets": [],
            "cancel": threading.Event(),
            "retry": threading.Event(),
            "server": server,
            "prompt_id": None,
            "session": session,
            "recording_name": recording_name,
            "kind": kind,
            "workflow_name": workflow_name,
            "prompt": prompt,
            "summary": summary,
            "started_at": time.time(),
            "finished_at": None,
            "error": None,
        }
        _evict_old_jobs_locked()

    t = threading.Thread(target=target, args=(job_id, *args), daemon=True)
    t.start()
    return job_id


# ---------------------------------------------------------------------------
# Server-side batch runs
# ---------------------------------------------------------------------------
#
# The commands that used to loop in the browser — /iterations, /multi-prompt,
# /t2i-workflow-iterate, /i2v <N>, /face-detail <N>, /face-detail-session and a plain
# prompt under /face-detail-auto — post their whole step list to /api/batch-run
# instead. Same guarantees as a sequence run: the chain survives the tab closing and
# every result is recorded into the chat session from this thread.
#
# Steps arrive fully resolved by routes.parsers.parse_batch_run: workflow + workflow_dir, input
# image Paths, and the user-facing prompt. Only the auto face-detail pass on a t2i
# step builds its prompt here, since its image doesn't exist until the step runs.

BATCH_STEP_KINDS = ("t2i", "t2v", "i2v", "face-detail")
# Kinds whose generation is a "primary" one — the ones /getseed pins and tracks.
BATCH_PRIMARY_KINDS = ("t2i", "t2v", "i2v")
# The "stage" a step's shot/image events carry, which picks the client's user-line
# label. A t2i step has none, exactly like a sequence-run still.
BATCH_STAGE_FOR_KIND = {"t2i": None, "t2v": "text2video", "i2v": "image2video",
                        "face-detail": "face-detail"}


def _batch_step_references(refs, input_image):
    """The references for one i2v step, with image slot 1 dropped when it is the step's
    own source image — so the <INPUT_IMAGE> fallback applies, exactly as the client's
    referencesForRun(image) suppresses it for a single run."""
    if input_image is not None and refs.images[0] == input_image:
        return replace(refs, images=(None, *refs.images[1:]))
    return refs


def run_batch_run(job_id, steps, settings, auto=None, seed=None):
    """Run ``steps`` in order on this thread, recording every result to the session.

    ``settings`` carries server/server_os, the per-kind setting blocks ("t2i", "video",
    "face") and "record" (the JSON-safe snapshot persisted with the session). ``seed``
    pins the first primary (t2i/t2v/i2v) step, as a /getseed on the first run would.
    See routes.parsers.parse_batch_run for the step shapes.
    """
    t2i = settings.get("t2i") or {}
    video = settings.get("video") or {}
    face = settings.get("face") or {}
    run = _StepRunner(
        job_id, settings.get("record") or {}, settings["server"], settings["server_os"],
        face_auto=(auto or {}).get("face"),
    )
    send = run.send
    extra_prompt = (t2i.get("extraPrompt") or "").strip()
    seed_left = seed
    total = len(steps)

    try:
        for i, step in enumerate(steps, start=1):
            run.check_cancel()
            kind = step["kind"]
            prompt = step.get("prompt") or ""
            label = step.get("label") or ""
            step_seed = None
            if kind in BATCH_PRIMARY_KINDS and seed_left is not None:
                step_seed, seed_left = seed_left, None

            stage = BATCH_STAGE_FOR_KIND[kind]
            send("shot", index=i, total=total, prompt=prompt,
                 videoMeta=step.get("video_meta"),
                 **({"stage": stage} if stage else {}),
                 **({"label": label} if label else {}))
            progress_msg, retry_msg = f"Generating {i}/{total}…", f"Retrying {i}/{total}…"

            if kind == "t2i":
                clean, loras = parse_loras_from_prompt(prompt)
                gen_prompt = f"{clean} {extra_prompt}".strip() if extra_prompt else clean
                urls = run.run_stage(
                    i, total, prompt, progress_msg, retry_msg,
                    partial(run.core, run.request(
                        gen_prompt, loras, step["workflow"],
                        workflow_dir=step["workflow_dir"],
                        width=t2i.get("width"), height=t2i.get("height"),
                        steps=t2i.get("steps"),
                        seed=step_seed, track_seed=True,
                    )),
                )
                run.run_still(i, total, prompt, None, urls)

            elif kind in ("t2v", "i2v"):
                clean, _ = parse_loras_from_prompt(prompt)
                input_image = step.get("input_image")
                refs = video.get("references") or ReferenceSet()
                image_fields = {}
                if kind == "i2v":
                    image_fields = {"input_image": input_image,
                                    "input_last_frame": step.get("input_last_frame")}
                    refs = _batch_step_references(refs, input_image)
                urls = run.run_stage(
                    i, total, prompt, progress_msg, retry_msg,
                    partial(run.core, run.request(
                        clean, [], step["workflow"],
                        workflow_dir=step["workflow_dir"],
                        steps=video.get("steps"), seed=step_seed, track_seed=True,
                        video=VideoSpec.from_settings(video),
                        disabled_optimizations=video.get("disabled_optimizations") or set(),
                        references=refs, **image_fields,
                    )),
                )
                auto_upscale = video.get("auto_upscale")
                if kind == "i2v":
                    # Stored against the source image's prompt and meta, as
                    # runImage2Video stores a video; the user line is the i2v prompt.
                    source = {"kind": "i2v", "prompt": prompt, "image": step.get("image_url")}
                    if step.get("last_frame_url"):
                        source["lastFrame"] = step["last_frame_url"]
                    run.record_videos(
                        urls, step.get("source_prompt") or "", step.get("video_meta"),
                        i, total, auto_upscale, message_prompt=prompt, stage=stage,
                        video_source=source if source["image"] else None)
                else:
                    run.record_videos(urls, prompt, None, i, total, auto_upscale, stage=stage,
                                      video_source={"kind": "t2v", "prompt": prompt})

            elif kind == "face-detail":
                clean, loras = parse_loras_from_prompt(prompt)
                urls = run.run_stage(
                    i, total, prompt, progress_msg, retry_msg,
                    partial(run.core, run.request(
                        clean, loras, step["workflow"],
                        workflow_dir=step["workflow_dir"],
                        input_image=step["input_image"],
                        preserve_mtime_from=step.get("preserve_mtime_from"),
                        denoise=face.get("denoise"),
                    )),
                )
                # A new image alongside its source (as /face-detail <N> always showed
                # it), inheriting the source's prompt and meta.
                for url in urls:
                    run.record(url, step.get("source_prompt") or "", step.get("video_meta"),
                               i, total, message_prompt=prompt, stage=stage)

            else:  # validated in routes.parsers.parse_batch_run; defensive only
                raise ValueError(f"Unknown batch step kind: {kind}")

        run.finish("done", batch=True)

    except JobCancelled:
        run.finish("cancelled")
    except Exception as e:
        run.finish("error", error=e)
    finally:
        run.channel.close()


def start_batch_run_job(steps, settings, recording_name, auto=None, seed=None):
    """Create a tracked server-side batch run; return its job_id."""
    first = steps[0] if steps else {}
    summary = _build_summary(first.get("workflow"), first.get("prompt") or "", "batch-run")
    if len(steps) > 1:
        summary = f"{summary} (+{len(steps) - 1} more)"
    return _start_run_job(
        run_batch_run, (steps, settings, auto, seed),
        kind="batch-run", recording_name=recording_name, server=settings.get("server"),
        workflow_name=first.get("workflow"), prompt=first.get("prompt") or "",
        summary=summary,
    )


def append_image_to_recording(job_id, url, prompt, video_meta, settings, message_prompt=None,
                              video_source=None):
    """Append one image to whatever session this job is currently recording to.

    Reads jobs[job_id]["recording_name"] and performs the append to persistence
    in the SAME jobs_lock critical section as rename_and_retarget_session's file
    move + retarget, so the two can never interleave: a rename can't complete
    with a job's append landing on the just-vacated old filename (or vice versa).
    A no-op if the job has no recording_name (shouldn't normally happen).
    """
    with jobs_lock:
        rec = jobs.get(job_id)
        name = rec.get("recording_name") if rec else None
        if name:
            extra = {"message_prompt": message_prompt} if message_prompt else {}
            if video_source:
                extra["video_source"] = video_source
            append_session_image(name, url, prompt, video_meta, settings=settings, **extra)


def append_failure_to_recording(job_id, prompt, error_text):
    """Record a failed shot (no image) against whatever session this job is
    recording to, under the same jobs_lock-guarded pattern as
    append_image_to_recording — see its docstring for why."""
    with jobs_lock:
        rec = jobs.get(job_id)
        name = rec.get("recording_name") if rec else None
        if name:
            append_session_note(name, prompt, f"⚠ Generation failed: {error_text}")


def rename_and_retarget_session(src, dst):
    """Rename a session file and repoint any live job recording to it — atomically.

    Called by /api/sessions/rename. Holds jobs_lock across the file rename itself
    (rename_session, which internally takes persistence's sessions_write_lock) so
    it can't interleave with append_image_to_recording/append_failure_to_recording,
    which read a job's recording_name and perform their persistence call under the
    same lock. This closes two bugs the naive "retarget then rename" ordering had:
    a live run's append landing on a filename mid-rename (TOCTOU), and a FAILED
    rename (destination already exists) still permanently repointing the job
    before the failure was known.

    Raises FileExistsError if dst already exists (no job is retargeted in that
    case — the exception propagates before the loop below runs). Raises
    FileNotFoundError if src has no file yet (a temp session with no images
    written) — any live job is still retargeted in that case, since there's
    nothing on disk to conflict with; the exception is only informational for
    the caller (a temp session with no file is a normal, harmless case to rename).
    """
    with jobs_lock:
        try:
            rename_session(src, dst)
            missing = False
        except FileNotFoundError:
            missing = True
        for rec in jobs.values():
            if rec.get("status") not in TERMINAL_STATUSES and rec.get("recording_name") == src:
                rec["recording_name"] = dst
    if missing:
        raise FileNotFoundError(src)


# ---------------------------------------------------------------------------
# Generic background jobs
# ---------------------------------------------------------------------------
#
# For maintenance operations (e.g. /fscheck) that are too slow for the request
# thread but aren't ComfyUI generations. Reuses the same _JobChannel + SSE
# plumbing, so /api/progress/<job_id> streams them unchanged. The job's "kind"
# keeps it out of the /api/jobs recovery view (which is image/video only).

def run_background_job(job_id, fn):
    with jobs_lock:
        channel = jobs[job_id]["channel"]
        jobs[job_id]["status"] = "running"

    def send(msg_type, **kwargs):
        channel.send(json.dumps({"type": msg_type, **kwargs}))

    try:
        result = fn(lambda message: send("progress", message=message), job_id)
        with jobs_lock:
            _mark_terminal_locked(job_id, "done")
        send("done", **(result or {}))
    except JobCancelled:
        with jobs_lock:
            _mark_terminal_locked(job_id, "cancelled")
        send("cancelled", message="Cancelled")
    except Exception as e:
        with jobs_lock:
            _mark_terminal_locked(job_id, "error", error=str(e))
        send("error", **_error_event(e))
    finally:
        channel.close()


def start_background_job(fn, kind="task", summary=None, **fields):
    """Run fn(emit, job_id) on a daemon thread as a tracked job; return its job_id.

    fn receives an ``emit(message)`` callable to push progress lines, and may
    return a dict whose keys are merged into the terminal ``done`` SSE event (so
    the client can render structured results). Any exception becomes an ``error``
    event. Streamable at /api/progress/<job_id> like any generation job. ``fields`` are
    added to the job's record.
    """
    job_id = str(uuid.uuid4())
    with jobs_lock:
        jobs[job_id] = {
            "status": "pending",
            "channel": _JobChannel(),
            "images": [],
            "assets": [],
            "cancel": threading.Event(),
            "server": None,
            "prompt_id": None,
            "kind": kind,
            "workflow_name": None,
            "prompt": "",
            "summary": summary or kind,
            "started_at": time.time(),
            "finished_at": None,
            "error": None,
            **fields,
        }
        _evict_old_jobs_locked()

    t = threading.Thread(target=run_background_job, args=(job_id, fn), daemon=True)
    t.start()
    return job_id
