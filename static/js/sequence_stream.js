// Watching a server-driven run (/sequence, /video-sequence, batches) over its job
// stream. The server generates every shot and records it into the session; this draws
// it, so the run keeps going (and stays recoverable via /session-load) if the browser
// closes.
//
// Each shot is drawn in its OWN bubble — a "shell": a user line with the prompt, then a
// bot bubble with the live progress text, retry and cancel buttons, which on completion
// collapses to the image and a "Done" timer. The bubble the run started in is only the
// header (prompt-writing phase and terminal summary).

import { escapeHtml, isVideoUrl, llmReplyDetails, normalizeVideoMeta, runStagePrefix } from './utils.js';
import { state } from './state.js';
import { addMessage, scrollBottom } from './dom.js';
import { appendChatImage } from './media.js';
import { applyProgressTick, resetProgress } from './progress.js';
import { api, cancelJob, streamJob } from './api.js';

// The run this TAB is watching (started here, or reattached to) — {jobId, stream} or
// null. Lets /session-new detach or cancel it, and stop() know it is still the current one.
let activeSequenceRun = null;

export function detachActiveSequenceRun(opts = {}) {
  if (activeSequenceRun) {
    if (activeSequenceRun.stream) activeSequenceRun.stream.close();
    if (opts.cancel) {
      cancelJob(activeSequenceRun.jobId);
    }
    activeSequenceRun = null;
  }
  state.liveRunSession = null;
}

const DOTS = '<span></span><span></span><span></span>';

function runButton(className, title, text) {
  const btn = document.createElement('button');
  btn.className = className;
  btn.title = title;
  btn.textContent = text;
  return btn;
}

// The header bubble of a run, with a cancel button that is enabled once the job exists.
export function addRunHeader(text) {
  const statusBubble = addMessage('bot', `
    <div class="status-text">${text}</div>
    <div class="dots">${DOTS}</div>
  `);
  const cancelBtn = runButton('cancel-btn', 'Cancel this run', '✕');
  cancelBtn.disabled = true;
  statusBubble.appendChild(cancelBtn);
  return { statusBubble, cancelBtn };
}

function wireCancel(run, btn, statusText) {
  btn.disabled = false;
  btn.addEventListener('click', () => {
    btn.disabled = true;
    if (statusText) statusText.textContent = 'Cancelling…';
    cancelJob(run.jobId);
  });
}

// Retry just the current shot: abort the stuck generation and re-run the same prompt,
// keeping completed shots and the rest of the queue. The stream stays open — the server
// re-emits progress/image into the same shell, and the next progress event re-enables
// the button.
function wireRetry(run, btn, statusText) {
  btn.disabled = false;
  btn.addEventListener('click', () => {
    btn.disabled = true;
    if (statusText) statusText.textContent = 'Retrying…';
    api('/api/retry-shot/' + run.jobId, { method: 'POST' }).catch(() => {});
  });
}

// ---------------------------------------------------------------------------
// The per-shot shell
// ---------------------------------------------------------------------------

// An auto image2video stage (/video-sequence-auto) gets the same "Image2video:" line the
// 🎬 button writes. A batch step's `label` (e.g. " (2/5)") trails every status line of
// its shell, as runGeneration's label does.
function openShell(run, prompt, stage, label = '') {
  addMessage('user', runStagePrefix(stage) + escapeHtml(prompt || ''), prompt || '');
  const bubble = addMessage('bot', `
    <div class="status-text">Connecting…</div>
    <div class="dots">${DOTS}</div>
    <div class="progress-bar-wrap"><div class="progress-bar"></div></div>
    <div class="progress-caption"></div>
  `);
  const statusText = bubble.querySelector('.status-text');
  // Retry (⟳) goes in first, so it sits just left of the ✕.
  const retryBtn = runButton('retry-btn', 'Cancel this generation and retry it', '⟳');
  bubble.appendChild(retryBtn);
  wireRetry(run, retryBtn, statusText);
  const cancelBtn = runButton('cancel-btn', 'Cancel this run', '✕');
  bubble.appendChild(cancelBtn);
  wireCancel(run, cancelBtn, statusText);
  // The header's cancel button is now redundant, so cancellation stays by the shot.
  if (run.cancelBtn.parentNode) run.cancelBtn.remove();
  return {
    bubble, statusText, cancelBtn, retryBtn, label,
    dotsEl: bubble.querySelector('.dots'),
    barWrap: bubble.querySelector('.progress-bar-wrap'),
    captionEl: bubble.querySelector('.progress-caption'),
    startTime: Date.now(),
  };
}

function removeParts(shell, ...parts) {
  for (const part of parts) if (shell[part]) shell[part].remove();
}

function finishShellWithImage(shell, url) {
  removeParts(shell, 'dotsEl', 'barWrap', 'captionEl', 'cancelBtn', 'retryBtn');
  const elapsed = ((Date.now() - shell.startTime) / 1000).toFixed(1);
  if (shell.statusText) shell.statusText.textContent = `Done — 1 result in ${elapsed}s${shell.label || ''}`;
  appendChatImage(shell.bubble, url);
}

const failure = error => `<span style="color:var(--danger)">⚠ Generation failed: ${escapeHtml(error || 'unknown error')}</span>`;

function finishShellWithError(shell, error) {
  removeParts(shell, 'dotsEl', 'cancelBtn', 'retryBtn');
  if (shell.statusText) shell.statusText.textContent = '';
  shell.bubble.innerHTML += failure(error);
}

// A shot failed but the run is paused on it: keep the shell open without its spinner,
// show the failure, and leave ⟳ and ✕ live so the user can re-run once the server
// recovers.
function pauseShellOnFailure(shell, error) {
  if (shell.dotsEl) { shell.dotsEl.remove(); shell.dotsEl = null; }
  // The bar stays, but a retry restarts the graph from zero.
  resetProgress(shell.barWrap, shell.captionEl);
  if (shell.statusText) {
    shell.statusText.innerHTML = `<span style="color:var(--danger)">⚠ Generation failed: ${escapeHtml(error || 'unknown error')} — press ⟳ to retry</span>`;
  }
  if (shell.retryBtn) shell.retryBtn.disabled = false;
  if (shell.cancelBtn) shell.cancelBtn.disabled = false;
}

// A failure for a shot that began before we caught up, so it has no shell.
function addOrphanFailure(prompt, html) {
  addMessage('user', escapeHtml(prompt || ''), prompt || '');
  addMessage('bot', html);
}

// ---------------------------------------------------------------------------
// One function per event type. `run` is {jobId, statusBubble, statusText, cancelBtn,
// shell, caughtUp, onDone, onFail}.
// ---------------------------------------------------------------------------

// Tidies up once the stream has closed (a terminal event, or a lost connection).
function stop(run) {
  if (activeSequenceRun && activeSequenceRun.jobId === run.jobId) activeSequenceRun = null;
  state.liveRunSession = null;
  if (run.cancelBtn.parentNode) run.cancelBtn.remove();
  const { shell } = run;
  if (shell && shell.cancelBtn && shell.cancelBtn.parentNode) shell.cancelBtn.remove();
  if (shell && shell.retryBtn && shell.retryBtn.parentNode) shell.retryBtn.remove();
}

// The run ended without completing; `html` replaces the header, with `details` below it.
function abandon(run, html, reason, details = '') {
  stop(run);
  run.statusBubble.innerHTML = `<span style="color:var(--danger)">⚠ ${html}</span>${details}`;
  scrollBottom();
  if (run.onFail) run.onFail(reason);
}

function onCaughtUp(run) {
  run.caughtUp = true;
}

function onPrompts(run, msg) {
  const items = msg.prompts || [];
  state.lastSequence = msg.video
    ? { video: true,  items: items.map(s => ({ prompt: s.prompt || '', ...normalizeVideoMeta(s, s.prompt) })) }
    : { video: false, items: items.map(p => ({ prompt: p, ...normalizeVideoMeta(null) })) };
  if (run.statusText) run.statusText.textContent = `Got ${items.length} ${msg.video ? 'shot' : 'prompt'}(s) — generating one after another…`;
  scrollBottom();
}

function onDone(run, msg) {
  stop(run);
  const assets = msg.images || [];
  const nVideos = assets.filter(isVideoUrl).length;
  const counts = `${assets.length - nVideos} image(s)` + (nVideos ? `, ${nVideos} video(s)` : '');
  const what = msg.batch ? 'Batch' : 'Sequence';
  run.statusBubble.innerHTML = `<div class="status-text">${what} complete — ${counts}. Recorded to session <strong style="color:var(--neon)">${escapeHtml(state.recordingName || '')}</strong>.</div>`;
  scrollBottom();
  if (run.onDone) run.onDone(msg);
}

function onCancelled(run) {
  if (run.shell) {
    removeParts(run.shell, 'dotsEl', 'cancelBtn', 'retryBtn');
    if (run.shell.statusText) run.shell.statusText.textContent = 'Cancelled';
    run.shell = null;
  }
  abandon(run, 'Cancelled', 'Cancelled');
}

function onError(run, msg) {
  if (run.shell) {
    removeParts(run.shell, 'dotsEl', 'cancelBtn', 'retryBtn');
    run.shell = null;
  }
  abandon(run, escapeHtml(msg.message), msg.message, llmReplyDetails(msg.reply));
}

function onLost(run) {
  stop(run);
  if (run.onFail) run.onFail('Connection lost');
}

function onShot(run, msg) {
  run.shell = openShell(run, msg.prompt, msg.stage, msg.label || '');
  scrollBottom();
}

function onTick(run, msg) {
  if (run.shell) applyProgressTick(run.shell.barWrap, run.shell.captionEl, msg);
}

function onProgress(run, msg) {
  const { shell } = run;
  if (shell && shell.statusText) {
    shell.statusText.textContent = msg.message + (shell.label || '');
    // The (possibly retried) generation is live again: re-enable retry and restore
    // the spinner if a failure had paused the shell.
    if (shell.retryBtn) shell.retryBtn.disabled = false;
    if (shell.cancelBtn) shell.cancelBtn.disabled = false;
    if (!shell.dotsEl) {
      const dots = document.createElement('div');
      dots.className = 'dots';
      dots.innerHTML = DOTS;
      shell.statusText.insertAdjacentElement('afterend', dots);
      shell.dotsEl = dots;
    }
  } else if (run.statusText) {
    run.statusText.textContent = msg.message;
  }
  scrollBottom();
}

// Files a shot's result in the chat's state, with what it was made from.
function recordShotResult(msg) {
  const { url } = msg;
  state.sessionImages.push(url);
  if (msg.prompt) state.imagePrompts[url] = msg.prompt;
  if (msg.videoMeta) state.imageVideoMeta[url] = msg.videoMeta;
  if (msg.videoSource) state.videoSources[url] = msg.videoSource;
  // As runImage2Video does, remember what a video was made from for the metadata
  // editor's Clone button.
  if (msg.stage === 'image2video') {
    const meta = normalizeVideoMeta(msg.videoMeta, msg.prompt || '');
    if (msg.prompt || meta.description || meta.soundscape || meta.music) {
      state.lastVideoMeta = { prompt: msg.prompt || '', ...meta };
    }
  }
}

function onImage(run, msg) {
  if (state.sessionImages.includes(msg.url)) return;
  recordShotResult(msg);
  if (run.shell) {
    finishShellWithImage(run.shell, msg.url);
    run.shell = null;
  } else {
    // The shot began before we caught up (reattached mid-shot): draw it standalone.
    addMessage('user', escapeHtml(msg.prompt || ''), msg.prompt || '');
    appendChatImage(addMessage('bot', ''), msg.url);
  }
  scrollBottom();
}

// Retryable pause: the run is waiting on this shot, so keep its shell and don't advance.
function onShotFailed(run, msg) {
  if (run.shell) {
    pauseShellOnFailure(run.shell, msg.error);
  } else {
    addOrphanFailure(msg.prompt, `<span style="color:var(--danger)">⚠ Generation failed: ${escapeHtml(msg.error || 'unknown error')} — press ⟳ to retry</span>`);
  }
  scrollBottom();
}

// Legacy non-fatal failure (older jobs, replay): show it and move on.
function onFailed(run, msg) {
  if (run.shell) {
    finishShellWithError(run.shell, msg.error);
    run.shell = null;
  } else {
    addOrphanFailure(msg.prompt, failure(msg.error));
  }
  scrollBottom();
}

// Terminal events and the replay marker are always handled, so a reattaching client
// sees the run's final state.
const RUN_EVENTS = {
  caught_up: onCaughtUp,
  prompts: onPrompts,
  done: onDone,
  cancelled: onCancelled,
  error: onError,
  lost: onLost,
};

// Per-shot events are skipped while replaying a backlog.
const SHOT_EVENTS = {
  shot: onShot,
  tick: onTick,
  progress: onProgress,
  image: onImage,
  shot_failed: onShotFailed,
  failed: onFailed,
};

// Draws the run `jobId` under `statusBubble`. With `replay` (rejoining a run) per-shot
// rendering waits for the `caught_up` marker, because restoreSession already drew the
// persisted shots; a freshly started run is live from the start.
export function attachSequenceRunStream(jobId, statusBubble, cancelBtn, { onDone, onFail, replay = false } = {}) {
  const run = {
    jobId, statusBubble, cancelBtn, onDone, onFail,
    statusText: statusBubble.querySelector('.status-text'),
    shell: null,
    caughtUp: !replay,
  };
  activeSequenceRun = { jobId, stream: null };
  wireCancel(run, cancelBtn, run.statusText);

  const handlers = {};
  for (const [type, handle] of Object.entries(RUN_EVENTS)) {
    handlers[type] = msg => handle(run, msg);
  }
  for (const [type, handle] of Object.entries(SHOT_EVENTS)) {
    handlers[type] = msg => { if (run.caughtUp) handle(run, msg); };
  }
  activeSequenceRun.stream = streamJob(jobId, handlers);
}

// The job kinds driven server-side into a recording session: a /sequence run or a
// batch (/iterations, /multi-prompt, /i2v <N>, …).
export function isLiveRunKind(kind) {
  return kind === 'sequence-run' || kind === 'batch-run';
}

// Rejoins a run still recording into `recordingName`, so loading a session another tab
// left running keeps updating. Images already restored are skipped by onImage.
export function reattachLiveSequenceRun(recordingName) {
  if (!recordingName) return;
  api('/api/jobs')
    .then(jobsList => {
      if (!Array.isArray(jobsList)) return;
      const job = jobsList.find(j =>
        isLiveRunKind(j.kind)
        && (j.status === 'pending' || j.status === 'running')
        && j.recording_name === recordingName
      );
      if (!job) return;

      state.liveRunSession = recordingName;
      const { statusBubble, cancelBtn } = addRunHeader('Reattached to a run still in progress…');
      attachSequenceRunStream(job.job_id, statusBubble, cancelBtn, { replay: true });
    })
    .catch(() => {});
}
