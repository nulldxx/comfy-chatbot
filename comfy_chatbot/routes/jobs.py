"""Watching and managing jobs."""

import json

from flask import Blueprint, Response, jsonify

from comfy_chatbot import generation_service
from comfy_chatbot.ComfyServer import ComfyServer
from comfy_chatbot.routes.decorators import login_required

bp = Blueprint("jobs", __name__)


@bp.route("/api/cancel/<job_id>", methods=["POST"])
@login_required
def api_cancel(job_id):
    with generation_service.jobs_lock:
        job = generation_service.jobs.get(job_id)
    if not job:
        return jsonify({"error": "Job not found"}), 404

    job["cancel"].set()

    # ComfyUI job: tell the server to interrupt the running prompt.
    prompt_id = job.get("prompt_id")
    if prompt_id:
        try:
            ComfyServer(job["server"]).interrupt(prompt_id)
        except Exception as e:
            # Best-effort: the poll loop still aborts via the cancel event.
            print(f"Interrupt failed for {job['server']}/{prompt_id}: {e}", flush=True)

    # Grok sequence job: close the HTTP session to abort the in-flight request.
    session = job.get("session")
    if session is not None:
        try:
            session.close()
        except Exception as e:
            # Best-effort: the worker still aborts via the cancel event.
            print(f"Closing Grok session failed for {job_id}: {e}", flush=True)

    return jsonify({"ok": True})


@bp.route("/api/retry-shot/<job_id>", methods=["POST"])
@login_required
def api_retry_shot(job_id):
    """Retry the current shot of a sequence run without cancelling the run.

    Trips the job's retry event (which the poll loop checks, so it fires within
    ~2s even when ComfyUI is unreachable) and best-effort interrupts the stuck
    ComfyUI prompt so run_sequence_run re-runs the same prompt. Unlike
    /api/cancel, it leaves the cancel event and Grok session untouched.
    """
    with generation_service.jobs_lock:
        job = generation_service.jobs.get(job_id)
    if not job:
        return jsonify({"error": "Job not found"}), 404

    retry = job.get("retry")
    if retry is None:
        return jsonify({"error": "Job does not support shot retry"}), 400
    retry.set()

    # Free the in-flight ComfyUI prompt so the poll returns promptly.
    prompt_id = job.get("prompt_id")
    if prompt_id:
        try:
            ComfyServer(job["server"]).interrupt(prompt_id)
        except Exception as e:
            # Best-effort: the poll loop still aborts via the retry event.
            print(f"Interrupt failed for {job['server']}/{prompt_id}: {e}", flush=True)

    return jsonify({"ok": True})


@bp.route("/api/progress/<job_id>")
@login_required
def api_progress(job_id):
    with generation_service.jobs_lock:
        job = generation_service.jobs.get(job_id)
    if not job:
        return jsonify({"error": "Job not found"}), 404

    channel = job["channel"]

    def event_stream():
        # Replay everything emitted so far. A returning client (browser dropped
        # the original SSE, phone lost signal, etc.) gets the full history
        # including the terminal done/error/cancelled event and its asset URLs.
        cached = channel.snapshot()
        # Ticks are volatile progress state, not history: a long render emits one
        # every 2s, so replaying them all would send thousands of superseded
        # events (and, now that a tick carries a percentage the client draws,
        # thousands of pointless DOM writes). Only the newest one still means
        # anything.
        # (The cheap substring test gates the parse, so a prompt that happens to
        # contain the literal text still gets classified correctly.)
        def _is_tick(m):
            if '"type": "tick"' not in m:
                return False
            try:
                return json.loads(m).get("type") == "tick"
            except ValueError:
                return False

        ticks = [i for i, m in enumerate(cached) if _is_tick(m)]
        stale = set(ticks[:-1])
        for i, msg in enumerate(cached):
            if i in stale:
                continue
            yield f"data: {msg}\n\n"
        idx = len(cached)

        # Boundary marker: everything above was replayed backlog, everything
        # below is live. A reattaching sequence-run client uses this to tell
        # already-persisted history (which it renders from the loaded session)
        # from genuinely new events, so it doesn't rebuild per-shot bubbles for
        # shots it has already drawn. Harmless/ignored by other job types.
        yield f"data: {json.dumps({'type': 'caught_up'})}\n\n"

        # If the job already finished before we arrived, stop after replay.
        with generation_service.jobs_lock:
            status = (generation_service.jobs.get(job_id) or {}).get("status")
        if status in ("done", "error", "cancelled"):
            return

        # Stream further events, sending a keep-alive ping every 25s.
        while True:
            new_events, closed = channel.next_after(idx, timeout=25)
            if new_events:
                for msg in new_events:
                    yield f"data: {msg}\n\n"
                idx += len(new_events)
                last = json.loads(new_events[-1])
                if last.get("type") in ("done", "error", "cancelled"):
                    break
            else:
                if closed:
                    break
                yield f"data: {json.dumps({'type': 'ping'})}\n\n"

    return Response(
        event_stream(),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@bp.route("/api/jobs")
@login_required
def api_jobs():
    """Return the last 10 ComfyUI generation jobs the server is/was running.

    Grok prompt-sequence jobs (kind == "sequence", expansion-only, not
    long-running) are excluded. "sequence-run" jobs (the server-driven
    expand-and-generate loop behind /api/sequence-run) and "batch-run" jobs (the
    step list behind /api/batch-run) ARE included, both so they're
    visible/cancellable in the /jobs recovery UI and so the client's
    reattachLiveSequenceRun can find a still-running one by recording_name after
    a /session-load. Newest first.
    """
    with generation_service.jobs_lock:
        items = []
        for job_id, rec in generation_service.jobs.items():
            if rec.get("kind") not in ("image", "video", "sequence-run", "batch-run"):
                continue
            items.append({
                "job_id": job_id,
                "status": rec.get("status"),
                "kind": rec.get("kind"),
                "workflow_name": rec.get("workflow_name"),
                "summary": rec.get("summary"),
                "prompt": rec.get("prompt"),
                "started_at": rec.get("started_at"),
                "finished_at": rec.get("finished_at"),
                "assets": list(rec.get("assets") or rec.get("images") or []),
                "error": rec.get("error"),
                "server": rec.get("server"),
                "recording_name": rec.get("recording_name"),
            })
    items.sort(key=lambda r: r.get("started_at") or 0, reverse=True)
    return jsonify(items[:10])


@bp.route("/api/jobs/<job_id>", methods=["DELETE"])
@login_required
def api_dismiss_job(job_id):
    """Remove a finished job from the tracked list. Does not delete its asset."""
    with generation_service.jobs_lock:
        rec = generation_service.jobs.get(job_id)
        if not rec:
            return jsonify({"error": "Job not found"}), 404
        if rec.get("status") not in ("done", "error", "cancelled"):
            return jsonify({"error": "Job is still running"}), 409
        generation_service.jobs.pop(job_id, None)
    return jsonify({"dismissed": job_id})
