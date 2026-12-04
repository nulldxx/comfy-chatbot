import {
  escapeHtml, parseJsonResponse, expandAliases, applyReplacements,
  deriveFaceDetailPrompt, isVideoUrl, DEFAULT_VIDEO_SETTINGS,
  buildVideoPrompt, i2vTooltip, normalizeVideoMeta, videoPromptOpts, COMFY_URL_DND_TYPE, videoOptsPayload,
  progressPercent, progressCaption, runStagePrefix, videoStoryNext, shouldAutoStoryNext,
  normalizeFaceMultiPrompts, clampFaceMultiMargin, normalizeCharacterSheet,
} from './utils.js';
import { state, DEFAULT_DENOISE, newReferences, cloneReferences, referenceSlotEnabled } from './state.js';
import {
  messagesEl, inputEl, sendBtn, slashAcEl,
  scrollBottom, addMessage, createMediaElement,
  deleteImageFile, removeImageFromChat,
} from './dom.js';
import { openLightbox, closeLightbox, navigateLightbox, isLightboxOpen, deleteCurrentLightboxImage } from './lightbox.js';
import {
  updateSlashAc, hideSlashAc, selectSlashAcItem, tryExpandAlias,
  renderSlashAc, getAcState, setAcFocused, tabCompleteSlashAc,
} from './autocomplete.js';
import { openMaskEditor, buildComparisonSlider, buildFaceSuperTiles, openCropEditor } from './editors.js';
import { openMultiFaceEditor } from './facemulti.js';
import { makeCommandHandler } from './commands.js';
import { initSidebar } from './sidebar.js';
import { initMediaMenu } from './mediamenu.js';
import { initPrivacyMode, isPrivacyMode } from './privacy.js';
import { renderVideoStoryTable } from './story.js';
import { renderCharacterSheetTable } from './charsheet.js';

// ---------------------------------------------------------------------------
// LoRA catalogue and alias catalogue — populated from server on load
// ---------------------------------------------------------------------------

fetch('/api/loras')
  .then(r => r.json())
  .then(data => {
    // Endpoint returns { loras: [...], error: str|null }.
    const loras = Array.isArray(data) ? data : (data.loras || []);
    state.LORAS = loras.map(entry => ({
      name:     entry.name,
      strength: entry.strength ?? 0.8,
      triggers: entry.triggers || '',
      label:    entry.name.split('/').pop().replace(/\.safetensors$/i, ''),
    }));
    if (data && data.error) {
      addMessage('bot', `<span style="color:var(--danger)">⚠ LoRA catalogue: ${escapeHtml(data.error)}</span>`);
    }
  })
  .catch(() => {});

// Aliases, macros and the default macro live on the encrypted output volume,
// which mounts lazily on a background thread *after* login (an e2fsck runs
// first, so it can take a while). Fetching them the moment the page loads was a
// race: the server answers 503 until the mount lands, and the page would come up
// with no macros until you signed out and back in. So wait for storage to report
// ready, then load. `storageReady` resolves true once the volume is there (or
// immediately when output encryption is disabled).
const STORAGE_POLL_MS  = 1000;
const STORAGE_MAX_POLLS = 600; // ~10 min: a big volume's e2fsck is not quick

function pollStorageReady(attempt, notify) {
  return fetch('/api/storage-status')
    .then(r => {
      // Followed a redirect to /login: the session went away (idle lockdown, or a
      // restart). Nothing here can recover it — reload onto the login form.
      if (r.redirected) { window.location.reload(); return false; }
      return r.json().then(s => (s && s.ready) ? true : retryStorage(attempt, notify));
    })
    .catch(() => retryStorage(attempt, notify));
}

function retryStorage(attempt, notify) {
  if (attempt === 0) notify();
  if (attempt >= STORAGE_MAX_POLLS) return false;
  return new Promise(res => setTimeout(res, STORAGE_POLL_MS))
    .then(() => pollStorageReady(attempt + 1, notify));
}

const storageReady = (() => {
  let waitEl = null;
  const notify = () => {
    if (waitEl) return;
    const bubble = addMessage('bot', '<span class="storage-wait">🔒 Unlocking encrypted '
                                   + 'storage — macros, aliases and saved chats will '
                                   + 'load shortly…</span>');
    waitEl = bubble.querySelector('.storage-wait');
  };
  return pollStorageReady(0, notify).then(ready => {
    if (waitEl) {
      waitEl.textContent = ready
        ? '🔓 Encrypted storage unlocked.'
        : '⚠ Encrypted storage did not come up — macros, aliases and saved chats are '
          + 'unavailable. Reload the page once it is mounted.';
    }
    return ready;
  });
})();

storageReady.then(ready => {
  if (!ready) return;

  fetch('/api/aliases')
    .then(r => r.json())
    .then(data => { if (data && typeof data === 'object') state.ALIASES = data; })
    .catch(() => {});

  fetch('/api/macros')
    .then(r => r.json())
    .then(data => { if (data && typeof data === 'object') state.MACROS = data; })
    .catch(() => {});

  fetch('/api/default-macro')
    .then(r => r.json())
    .then(data => { if (data && typeof data.name === 'string') state.defaultMacro = data.name; })
    .catch(() => {});
});

// ---------------------------------------------------------------------------
// Header status
// ---------------------------------------------------------------------------

function updateHeaderStatus() {
  const srv = state.currentServer  ? state.currentServer.name  : DEFAULT_SERVER;
  // In /t2v mode prompts go to the text2video workflow, so show that one — the
  // t2i workflow name would be actively misleading about what a prompt will do.
  const wf  = state.t2vMode
    ? (state.currentText2VideoWorkflow || DEFAULT_TEXT2VIDEO_WORKFLOW || 'text2video')
    : (state.currentWorkflow || DEFAULT_WORKFLOW);
  const mode = state.t2vMode ? '  ·  🎬 t2v' : '';
  const privacy = isPrivacyMode() ? '  ·  🙈 privacy' : '';
  document.getElementById('header-status').textContent = `${srv}  ·  ${wf}${mode}${privacy}`;
}
initPrivacyMode();
updateHeaderStatus();

// ---------------------------------------------------------------------------
// Always-on recording
// ---------------------------------------------------------------------------
// Recording is never off: every session auto-saves to a named session file. A
// fresh browser starts recording into a temporary name; /session-record renames
// it to something memorable, and /session-load recovers it later. Because the
// server-side sequence run also writes to this file, a large run started here
// survives the browser closing and is recoverable on return.

function newTempSessionName() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `temp-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`
       + `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
if (!state.recordingName) state.recordingName = newTempSessionName();

// On a fresh page load (e.g. after being logged out mid-run), a server-side
// sequence run may still be generating into its recording session. Without this
// the browser lands on an empty chat with no sign of it — you can't see the
// progress or cancel it. So on startup, adopt any still-running sequence run:
// load the session it's recording into (bringing back the images generated so
// far) which in turn reattaches to its live SSE stream (restoreSession →
// reattachLiveSequenceRun), restoring the "Queued…" progress and cancel button.
// The job kinds driven server-side into a recording session — a /sequence run or a
// batch (/iterations, /multi-prompt, /i2v <N>, …). Both stream through
// attachSequenceRunStream and are rejoined the same way.
function isLiveRunKind(kind) {
  return kind === 'sequence-run' || kind === 'batch-run';
}

function resumeRunningSequenceRunOnStartup() {
  fetch('/api/jobs')
    .then(r => r.json())
    .then(jobsList => {
      if (!Array.isArray(jobsList)) return;
      const job = jobsList.find(j =>
        isLiveRunKind(j.kind)
        && (j.status === 'pending' || j.status === 'running')
        && j.recording_name
      );
      if (!job) return;
      return fetch('/api/chats/' + encodeURIComponent(job.recording_name))
        .then(parseJsonResponse)
        .then(data => { if (data && !data.error) restoreSession(data); });
    })
    .catch(() => {});
}
// Gated on storage: the session it needs to load lives on the encrypted volume,
// so running this before the lazy mount lands would just 503.
storageReady.then(ready => { if (ready) resumeRunningSequenceRunOnStartup(); });

// ---------------------------------------------------------------------------
// Input: auto-resize + alias expansion + slash autocomplete
// ---------------------------------------------------------------------------

inputEl.addEventListener('input', () => {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
  tryExpandAlias();
  updateSlashAc();
});

// ---------------------------------------------------------------------------
// Keyboard handlers
// ---------------------------------------------------------------------------

document.addEventListener('keydown', e => {
  // While fullscreen, arrows browse the lightbox's collection, Delete removes
  // the image on screen and Escape closes it; swallow these so the slideshow
  // controller doesn't also react.
  if (isLightboxOpen()) {
    if (e.key === 'ArrowLeft')  { e.preventDefault(); navigateLightbox(-1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); navigateLightbox(1);  return; }
    if (e.key === 'Delete')     { e.preventDefault(); deleteCurrentLightboxImage(); return; }
    if (e.key === 'Escape')     { e.preventDefault(); closeLightbox();      return; }
    return;
  }
  if (!state.activeSlideshowCtrl) return;
  if (document.activeElement === inputEl) return;
  if (e.key === 'ArrowLeft')  { e.preventDefault(); state.activeSlideshowCtrl.navigate(-1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); state.activeSlideshowCtrl.navigate(1); }
  if (e.key === 'Delete')     { e.preventDefault(); state.activeSlideshowCtrl.deleteCurrent(); }
});

inputEl.addEventListener('keydown', e => {
  if (slashAcEl.classList.contains('open')) {
    const { acFocused, acMode, acMatches } = getAcState();
    if (e.key === 'Escape') { e.preventDefault(); hideSlashAc(); return; }
    if (e.key === 'Tab') {
      e.preventDefault();
      tabCompleteSlashAc();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setAcFocused(Math.min(acFocused + 1, acMatches.length - 1));
      renderSlashAc();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (acFocused <= 0) { setAcFocused(-1); renderSlashAc(); return; }
      setAcFocused(acFocused - 1);
      renderSlashAc();
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && (acFocused >= 0 || acMode === 'lora')) {
      e.preventDefault();
      selectSlashAcItem(acFocused >= 0 ? acFocused : 0);
      return;
    }
  }

  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); return; }

  if (e.key === 'ArrowUp') {
    if (state.history.length === 0) return;
    e.preventDefault();
    if (state.historyIdx === -1) state.savedDraft = inputEl.value;
    state.historyIdx = Math.min(state.historyIdx + 1, state.history.length - 1);
    inputEl.value = state.history[state.historyIdx];
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
    inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
    return;
  }

  if (e.key === 'ArrowDown') {
    if (state.historyIdx === -1) return;
    e.preventDefault();
    state.historyIdx--;
    inputEl.value = state.historyIdx === -1 ? state.savedDraft : state.history[state.historyIdx];
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
    inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
    return;
  }
});

sendBtn.addEventListener('click', sendMessage);

// Lightbox: click image to open, click close or outside to close
document.addEventListener('click', e => {
  if (e.target.tagName === 'IMG' && e.target.closest('.bubble')
      && !e.target.closest('.slideshow') && !e.target.closest('.review-grid')) {
    // Inline session image: browse the session collection. (Review-grid thumbs
    // handle their own open in grids.js so they browse that grid's list.)
    openLightbox(e.target.src, state.sessionImages);
  }
});
document.getElementById('lightbox-close').addEventListener('click', closeLightbox);
document.getElementById('lightbox').addEventListener('click', e => {
  if (e.target === document.getElementById('lightbox')) closeLightbox();
});

// Tap a user bubble to re-edit that prompt
messagesEl.addEventListener('click', e => {
  if (e.target.tagName === 'IMG') return;
  const bubble = e.target.closest('.message.user .bubble');
  if (!bubble || !bubble.dataset.prompt) return;
  const text = bubble.dataset.prompt;
  inputEl.value = text;
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
  state.historyIdx = -1;
  state.savedDraft = '';
  inputEl.focus();
  inputEl.setSelectionRange(text.length, text.length);
  inputEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

// ---------------------------------------------------------------------------
// Drag-and-drop image import
// ---------------------------------------------------------------------------

(function setupImageDrop() {
  const overlay = document.getElementById('drop-overlay');
  let dragDepth = 0;

  const hasFiles = e => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');

  document.addEventListener('dragenter', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    overlay.classList.add('open');
  });
  document.addEventListener('dragover', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('dragleave', e => {
    if (!hasFiles(e)) return;
    dragDepth--;
    if (dragDepth <= 0) { dragDepth = 0; overlay.classList.remove('open'); }
  });
  document.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    overlay.classList.remove('open');
    // A drop zone that already took the file (the /character-sheet input box) marks
    // the event so it isn't imported into the chat a second time.
    if (e.comfyDropHandled) return;
    const all = Array.from(e.dataTransfer.files || []);
    all.filter(f => f.type.startsWith('image/')).forEach(importDroppedImage);
    all.filter(isSettingsFile).forEach(importSettingsFile);
  });
})();

// A dropped/selected file is a settings file (macros/aliases/servers/session
// JSON, or a full backup zip) when its name or MIME type says so.
function isSettingsFile(file) {
  const name = (file.name || '').toLowerCase();
  const type = file.type || '';
  return name.endsWith('.json') || name.endsWith('.zip')
    || type === 'application/json' || type === 'application/zip'
    || type === 'application/x-zip-compressed';
}

// ---------------------------------------------------------------------------
// Clipboard paste (Ctrl+V) image import
// ---------------------------------------------------------------------------

document.addEventListener('paste', e => {
  const items = Array.from(e.clipboardData?.items || []);
  const imageItem = items.find(item => item.type.startsWith('image/'));
  if (!imageItem) return;
  e.preventDefault();
  const blob = imageItem.getAsFile();
  if (!blob) return;
  const ext = imageItem.type.split('/')[1] || 'png';
  const file = new File([blob], `pasted-image.${ext}`, { type: imageItem.type });
  importDroppedImage(file);
});

// ---------------------------------------------------------------------------
// File-picker attach button (mobile + desktop alternative to drag-and-drop)
// ---------------------------------------------------------------------------

(function setupAttachButton() {
  const btn   = document.getElementById('attach-btn');
  const input = document.getElementById('file-input');
  btn.addEventListener('click', () => input.click());
  input.addEventListener('change', e => {
    const file = e.target.files[0];
    if (file) {
      if (isSettingsFile(file)) importSettingsFile(file);
      else importDroppedImage(file);
    }
    e.target.value = '';  // reset so the same file can be re-selected
  });
})();

function importDroppedImage(file) {
  const bubble = addMessage('bot', `<div class="status-text">Importing <code>${escapeHtml(file.name)}</code>…</div>`);
  const fd = new FormData();
  fd.append('file', file);
  fetch('/api/import-image', { method: 'POST', body: fd })
    .then(r => r.json())
    .then(data => {
      if (data.error) throw new Error(data.error);
      bubble.innerHTML = '';
      state.sessionImages.push(data.url);
      appendChatImage(bubble, data.url);
      scrollBottom();
    })
    .catch(err => {
      bubble.innerHTML = `<span style="color:var(--danger)">⚠ Could not import image: ${escapeHtml(err.message)}</span>`;
    });
}

// Restore server-side settings from a dropped/selected file (a full backup zip,
// or a lone macros/aliases/servers/session JSON). We POST the raw file to detect
// what it is, offer to restore behind a y/n confirmation, then POST again with
// apply=1. Detection and restore both live server-side (see /api/settings-restore).
function importSettingsFile(file) {
  const bubble = addMessage('bot', `<div class="status-text">Inspecting <code>${escapeHtml(file.name)}</code>…</div>`);
  const detectFd = new FormData();
  detectFd.append('file', file);
  fetch('/api/settings-restore', { method: 'POST', body: detectFd })
    .then(r => r.json())
    .then(data => {
      if (data.error) throw new Error(data.error);
      const det = data.detected || {};
      if (det.kind === 'unknown' || !det.kind) {
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ <code>${escapeHtml(file.name)}</code> isn't a recognised settings backup.</span>`;
        scrollBottom();
        return;
      }
      const summary = det.summary || det.kind;
      let warn = '';
      if (det.kind === 'macros')  warn = ' This will replace all your macros.';
      else if (det.kind === 'aliases') warn = ' This will replace all your prompt aliases.';
      else if (det.kind === 'servers') warn = ' This will replace your server list.';
      else if (det.kind === 'backup')  warn = ' This will replace your macros, aliases, servers and (if included) /prompts database.';
      bubble.innerHTML = `Detected ${escapeHtml(summary)} in <code>${escapeHtml(file.name)}</code>.${escapeHtml(warn)}<br>Type <code>y</code> to restore or <code>n</code> to cancel.`;
      scrollBottom();
      state.pendingConfirm = (answer) => {
        if (!/^y(es)?$/i.test(answer)) {
          addMessage('bot', 'Restore cancelled.');
          return;
        }
        const applyBubble = addMessage('bot', '<div class="status-text">Restoring…</div>');
        const applyFd = new FormData();
        applyFd.append('file', file);
        applyFd.append('apply', '1');
        fetch('/api/settings-restore', { method: 'POST', body: applyFd })
          .then(r => r.json())
          .then(res => {
            if (res.error) throw new Error(res.error);
            const r = res.restored || {};
            const parts = [];
            if (r.macros != null)  parts.push(`${r.macros} macros`);
            if (r.aliases != null) parts.push(`${r.aliases} aliases`);
            if (r.servers != null) parts.push(`${r.servers} servers`);
            if (r.sessions && r.sessions.length) parts.push(`${r.sessions.length} sessions`);
            if (r.prompts != null) parts.push(`${r.prompts} prompts`);
            const kind = res.kind;
            const needsReload = kind === 'backup' || kind === 'servers' || kind === 'session';
            applyBubble.innerHTML =
              `✓ Restored ${escapeHtml(parts.join(', ') || 'settings')}.`
              + (needsReload ? '<br><span style="color:var(--g-400);font-size:0.85rem">Reload the page to pick up restored servers, and use <code>/chats</code> for restored chats.</span>' : '');
            scrollBottom();
          })
          .catch(err => {
            applyBubble.innerHTML = `<span style="color:var(--danger)">⚠ Restore failed: ${escapeHtml(err.message)}</span>`;
            scrollBottom();
          });
      };
    })
    .catch(err => {
      bubble.innerHTML = `<span style="color:var(--danger)">⚠ Could not read settings file: ${escapeHtml(err.message)}</span>`;
      scrollBottom();
    });
}

// Resolves to the new still's URL, or null if the cut failed (the bubble says why).
function extractLastFrame(url) {
  const bubble = addMessage('bot', '<div class="status-text">Cutting last frame…</div>');
  return fetch('/api/extract-last-frame', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  })
    .then(r => r.json())
    .then(data => {
      if (data.error) throw new Error(data.error);
      bubble.innerHTML = '';
      if (state.imageVideoMeta[url]) state.imageVideoMeta[data.url] = { ...state.imageVideoMeta[url] };
      if (state.imagePrompts[url]) state.imagePrompts[data.url] = state.imagePrompts[url];
      state.sessionImages.push(data.url);
      appendChatImage(bubble, data.url);
      scrollBottom();
      return data.url;
    })
    .catch(err => {
      bubble.innerHTML = `<span style="color:var(--danger)">⚠ Could not cut last frame: ${escapeHtml(err.message)}</span>`;
      return null;
    });
}

// ---------------------------------------------------------------------------
// /video-story ⏭ — cut the last frame, give it the next story shot, start the video
// ---------------------------------------------------------------------------

function storyNextTitle() {
  const next = videoStoryNext(state.videoStory);
  if (!next) return '';
  const d = (next.item.description || '').trim();
  const excerpt = d.length > 120 ? d.slice(0, 117) + '…' : d;
  return `Next story shot ${next.index + 1}/${state.videoStory.items.length}: cut the last frame and start it` +
    (excerpt ? ` — ${excerpt}` : '');
}

function syncStoryNextButton(btn) {
  const next = videoStoryNext(state.videoStory);
  btn.style.display = next ? '' : 'none';
  btn.title = storyNextTitle();
}

function refreshStoryNextButtons() {
  document.querySelectorAll('.img-story-next').forEach(syncStoryNextButton);
}

document.addEventListener('video-story-changed', () => {
  refreshStoryNextButtons();
  scheduleRecordSave();
});

// /character-sheet: a structural change (new panel, source, reset) or a prompt edit.
document.addEventListener('character-sheet-changed', () => scheduleRecordSave());
document.addEventListener('character-sheet-edited', () => scheduleRecordSave());

async function runStoryNext(videoUrl, btn) {
  if (sendBtn.disabled) {
    addMessage('bot', '<span style="color:var(--danger)">Busy — wait for the current generation to finish.</span>');
    scrollBottom();
    return;
  }
  const story = state.videoStory;
  const next = videoStoryNext(story);
  if (!next) return;
  // An automatic press (/video-story-auto) has no button: disable the video's own ⏭ so
  // a manual click can't fire the same shot a second time.
  if (!btn) {
    const wrap = [...document.querySelectorAll('.img-wrap')]
      .find(w => { const v = w.querySelector('video'); return v && v.getAttribute('src') === videoUrl; });
    btn = wrap ? wrap.querySelector('.img-story-next') : null;
  }
  if (btn) btn.disabled = true;
  try {
    const stillUrl = await extractLastFrame(videoUrl);
    // The story may have been reset or replaced while the frame was being cut.
    if (!stillUrl || state.videoStory !== story) return;
    // Overwrites the metadata extractLastFrame copied over from the video. If the video
    // then fails, the still keeps this shot, so 🎬 / Start retries it without skipping.
    state.imageVideoMeta[stillUrl] = { ...next.item };
    story.cursor = next.index;
    document.dispatchEvent(new CustomEvent('video-story-changed'));
    const run = startImage2VideoFor(stillUrl, null);
    if (run) await run;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Video / image metadata editor (pencil overlay on generated images)
// ---------------------------------------------------------------------------

function openVideoMetaEditor(url, wrap) {
  // Normalised, so an image carrying the Wan-era { action, audio } opens with those
  // folded into the H3 fields and is saved back in the new shape.
  const meta = normalizeVideoMeta(state.imageVideoMeta[url], state.imagePrompts[url]);

  const box = document.createElement('div');
  box.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:6px';

  const mkRow = (label, value, placeholder, multiline) => {
    const row = document.createElement('div');
    row.style.cssText = `display:flex;${multiline ? 'align-items:flex-start' : 'align-items:center'};gap:8px;font-size:0.85rem;color:var(--g-300)`;
    const lbl = document.createElement('span');
    lbl.textContent = label + ':';
    lbl.style.cssText = `min-width:84px;color:var(--g-400)${multiline ? ';padding-top:4px' : ''}`;
    const input = document.createElement(multiline ? 'textarea' : 'input');
    if (!multiline) input.type = 'text';
    input.value = value || '';
    input.placeholder = placeholder;
    input.style.cssText = `flex:1;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:4px 6px;font-size:0.85rem${multiline ? ';resize:vertical;min-height:48px;font-family:inherit' : ''}`;
    row.appendChild(lbl); row.appendChild(input);
    box.appendChild(row);
    return input;
  };

  const promptInput = mkRow('Prompt', state.imagePrompts[url], 'image generation prompt', true);
  // Explains the dimmed Prompt row: buildVideoPrompt only falls back to the still
  // prompt when there is no description, so a filled description makes it unused
  // for the video. Still editable — the prompt also drives re-generation and face-detail.
  const promptNote = document.createElement('div');
  promptNote.textContent = 'Not used for the video — the Description below replaces it. Clear the Description to fall back to this prompt.';
  promptNote.style.cssText = 'margin:-4px 0 0 92px;font-size:0.75rem;color:var(--g-600);font-style:italic';
  box.appendChild(promptNote);
  const descriptionInput = mkRow('Description', meta.description, 'what happens next — action, reaction, speech as (S1) says: <d>[English] …</d>', true);
  const soundscapeInput  = mkRow('Soundscape',  meta.soundscape,  'ambient & physical sound (no dialogue or music)', true);
  const musicInput       = mkRow('Music',       meta.music,       'background score, or N/A');

  const syncPromptUse = () => {
    const unused = descriptionInput.value.trim() !== '';
    promptInput.parentElement.style.opacity = unused ? '0.45' : '';
    promptInput.title = unused ? 'Not used for the video while the Description has text' : '';
    promptNote.style.display = unused ? '' : 'none';
  };
  descriptionInput.addEventListener('input', syncPromptUse);
  syncPromptUse();

  const refreshTooltip = () => {
    const i2v = wrap && wrap.querySelector('.img-i2v');
    if (i2v) i2v.title = i2vTooltip(state.imageVideoMeta[url]);
  };

  // Write the edited values back onto the image's state. Shared by Apply and Start.
  const commitMeta = () => {
    const prompt      = promptInput.value.trim();
    const description = descriptionInput.value.trim();
    const soundscape  = soundscapeInput.value.trim();
    const music       = musicInput.value.trim();
    if (prompt) state.imagePrompts[url] = prompt; else delete state.imagePrompts[url];
    if (description || soundscape || music) {
      state.imageVideoMeta[url] = { description, soundscape, music };
    } else {
      delete state.imageVideoMeta[url];
    }
    refreshTooltip();
    return { prompt, description, soundscape, music };
  };

  // Clone — refill the three video fields from the last video that was actually generated
  // (state.lastVideoMeta, recorded in runImage2Video). It only fills the inputs; nothing
  // is committed until Apply or Start, so a cloned prompt that doesn't suit this image
  // can be edited or simply ignored.
  const cloneBtn = document.createElement('button');
  cloneBtn.className = 'sel-btn';
  cloneBtn.textContent = '📋';
  cloneBtn.style.cssText = 'flex:none;padding:2px 8px;font-size:0.85rem;line-height:1.2';
  if (state.lastVideoMeta) {
    cloneBtn.title = 'Clone the last metadata used for a video';
    cloneBtn.addEventListener('click', () => {
      const last = state.lastVideoMeta || {};
      const lastMeta = normalizeVideoMeta(last, last.prompt);
      // Video fields only: the still prompt belongs to this image (re-generation,
      // face-detail), so cloning another video's metadata must not replace it.
      descriptionInput.value = lastMeta.description;
      soundscapeInput.value  = lastMeta.soundscape;
      musicInput.value       = lastMeta.music;
      syncPromptUse();
      descriptionInput.focus();
    });
  } else {
    cloneBtn.disabled = true;
    cloneBtn.title = 'No video generated yet in this chat';
    cloneBtn.style.opacity = '0.4';
  }

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px;margin-top:4px';
  const applyBtn = document.createElement('button');
  applyBtn.textContent = 'Apply';
  applyBtn.className = 'sel-btn';
  applyBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem';
  const startBtn = document.createElement('button');
  startBtn.textContent = 'Start';
  startBtn.title = 'Apply the metadata and start the image2video job';
  startBtn.className = 'sel-btn';
  startBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem;color:var(--neon)';
  const clearBtn = document.createElement('button');
  clearBtn.textContent = 'Clear';
  clearBtn.className = 'sel-btn';
  clearBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem;color:var(--g-400)';

  applyBtn.addEventListener('click', () => {
    const { prompt, description, soundscape, music } = commitMeta();
    const shown = v => `<strong style="color:var(--neon)">${escapeHtml(v || '—')}</strong>`;
    addMessage('bot', `Metadata set — Prompt ${shown(prompt)} · Description ${shown(description)} · Soundscape ${shown(soundscape)} · Music ${shown(music)}.`);
    scrollBottom();
  });
  startBtn.addEventListener('click', () => {
    if (startBtn.disabled) return;
    if (sendBtn.disabled) {
      addMessage('bot', '<span style="color:var(--danger)">Busy — wait for the current generation to finish.</span>');
      scrollBottom();
      return;
    }
    commitMeta();
    startBtn.disabled = true;
    const run = startImage2VideoFor(url, wrap && wrap.querySelector('.img-i2v'));
    if (run) run.finally(() => { startBtn.disabled = false; });
    else startBtn.disabled = false;
    scrollBottom();
  });
  clearBtn.addEventListener('click', () => {
    delete state.imagePrompts[url];
    delete state.imageVideoMeta[url];
    refreshTooltip();
    addMessage('bot', 'Metadata cleared.');
    scrollBottom();
  });
  btnRow.appendChild(applyBtn);
  btnRow.appendChild(startBtn);
  btnRow.appendChild(clearBtn);
  box.appendChild(btnRow);

  const bubble = addMessage('bot', '');
  // Header row rather than an absolutely-positioned icon: addMessage already parks its
  // ✕ dismiss button at top:6px/right:6px, so the padding-right reserves that corner and
  // nothing shifts when the ✕ fades in on hover.
  const header = document.createElement('div');
  header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding-right:26px';
  const title = document.createElement('div');
  title.innerHTML = '<strong>Edit metadata</strong> <span style="color:var(--g-700)">(still prompt · image2video description / sound)</span>';
  header.appendChild(title);
  header.appendChild(cloneBtn);
  bubble.appendChild(header);
  bubble.appendChild(box);
  scrollBottom();
}

// ---------------------------------------------------------------------------
// Image2image pre-run dialog
// ---------------------------------------------------------------------------

// `extraAction` ({label, title}) adds a third button; clicking it resolves with
// `extra: true` so the caller can hand the prompt/denoise to another screen.
function showI2IDialog(wrap, defaultPrompt, defaultDenoise, titleText = 'Image to image', { extraAction = null } = {}) {
  return new Promise((resolve, reject) => {
    const overlay = document.createElement('div');
    overlay.className = 'img-i2i-dialog';

    const card = document.createElement('div');
    card.className = 'img-i2i-dialog-card';

    const title = document.createElement('div');
    title.className = 'img-i2i-dialog-title';
    title.textContent = titleText;

    const promptLabel = document.createElement('label');
    promptLabel.className = 'img-i2i-dialog-label';
    promptLabel.textContent = 'Prompt';

    const promptEl = document.createElement('textarea');
    promptEl.className = 'img-i2i-dialog-prompt';
    promptEl.value = defaultPrompt;

    const denoiseLabel = document.createElement('label');
    denoiseLabel.className = 'img-i2i-dialog-label';
    denoiseLabel.textContent = 'Denoise';

    const denoiseRow = document.createElement('div');
    denoiseRow.className = 'img-i2i-dialog-denoise-row';

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'img-i2i-dialog-slider';
    slider.min = '0'; slider.max = '1'; slider.step = '0.01';
    slider.value = String(defaultDenoise);

    const denoiseVal = document.createElement('span');
    denoiseVal.className = 'img-i2i-dialog-denoise-val';
    denoiseVal.textContent = defaultDenoise.toFixed(2);

    slider.addEventListener('input', () => {
      denoiseVal.textContent = parseFloat(slider.value).toFixed(2);
    });

    denoiseRow.append(slider, denoiseVal);

    const actions = document.createElement('div');
    actions.className = 'img-i2i-dialog-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'img-i2i-dialog-btn';
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';

    const okBtn = document.createElement('button');
    okBtn.className = 'img-i2i-dialog-btn img-i2i-dialog-btn-ok';
    okBtn.type = 'button';
    okBtn.textContent = 'OK';

    const dismiss = () => overlay.remove();

    cancelBtn.addEventListener('click', () => { dismiss(); reject(); });
    okBtn.addEventListener('click', () => {
      dismiss();
      resolve({ prompt: promptEl.value.trim(), denoise: parseFloat(slider.value) });
    });
    promptEl.addEventListener('keydown', e => {
      if (e.key === 'Escape') { dismiss(); reject(); }
    });

    if (extraAction) {
      const extraBtn = document.createElement('button');
      extraBtn.className = 'img-i2i-dialog-btn img-i2i-dialog-btn-extra';
      extraBtn.type = 'button';
      extraBtn.textContent = extraAction.label;
      if (extraAction.title) extraBtn.title = extraAction.title;
      extraBtn.addEventListener('click', () => {
        dismiss();
        resolve({ prompt: promptEl.value.trim(), denoise: parseFloat(slider.value), extra: true });
      });
      actions.append(extraBtn);
    }
    actions.append(cancelBtn, okBtn);
    card.append(title, promptLabel, promptEl, denoiseLabel, denoiseRow, actions);
    overlay.appendChild(card);
    wrap.appendChild(overlay);

    promptEl.focus();
    promptEl.setSelectionRange(promptEl.value.length, promptEl.value.length);
  });
}

// ---------------------------------------------------------------------------
// Regenerate pre-run dialog (prompt + steps)
// ---------------------------------------------------------------------------

function showRegenDialog(wrap, defaultPrompt, defaultSteps) {
  return new Promise((resolve, reject) => {
    const overlay = document.createElement('div');
    overlay.className = 'img-i2i-dialog';

    const card = document.createElement('div');
    card.className = 'img-i2i-dialog-card';

    const title = document.createElement('div');
    title.className = 'img-i2i-dialog-title';
    title.textContent = 'Regenerate';

    const promptLabel = document.createElement('label');
    promptLabel.className = 'img-i2i-dialog-label';
    promptLabel.textContent = 'Prompt';

    const promptEl = document.createElement('textarea');
    promptEl.className = 'img-i2i-dialog-prompt';
    promptEl.value = defaultPrompt;

    const stepsLabel = document.createElement('label');
    stepsLabel.className = 'img-i2i-dialog-label';
    stepsLabel.textContent = 'Steps';

    const stepsRow = document.createElement('div');
    stepsRow.className = 'img-i2i-dialog-denoise-row';

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'img-i2i-dialog-slider';
    slider.min = '1'; slider.max = '150'; slider.step = '1';
    slider.value = String(defaultSteps);

    const stepsVal = document.createElement('span');
    stepsVal.className = 'img-i2i-dialog-denoise-val';
    stepsVal.textContent = String(defaultSteps);

    slider.addEventListener('input', () => {
      stepsVal.textContent = slider.value;
    });

    stepsRow.append(slider, stepsVal);

    const actions = document.createElement('div');
    actions.className = 'img-i2i-dialog-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'img-i2i-dialog-btn';
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';

    const okBtn = document.createElement('button');
    okBtn.className = 'img-i2i-dialog-btn img-i2i-dialog-btn-ok';
    okBtn.type = 'button';
    okBtn.textContent = 'OK';

    const dismiss = () => overlay.remove();

    cancelBtn.addEventListener('click', () => { dismiss(); reject(); });
    okBtn.addEventListener('click', () => {
      dismiss();
      resolve({ prompt: promptEl.value.trim(), steps: parseInt(slider.value, 10) });
    });
    promptEl.addEventListener('keydown', e => {
      if (e.key === 'Escape') { dismiss(); reject(); }
    });

    actions.append(cancelBtn, okBtn);
    card.append(title, promptLabel, promptEl, stepsLabel, stepsRow, actions);
    overlay.appendChild(card);
    wrap.appendChild(overlay);

    promptEl.focus();
    promptEl.setSelectionRange(promptEl.value.length, promptEl.value.length);
  });
}

// ---------------------------------------------------------------------------
// Runner functions (face-detail, upscale, image2image, image2video, inpaint, do-over)
// ---------------------------------------------------------------------------

function runFaceDetail(prompt, image, imgWrap, denoiseOverride) {
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  return runGeneration(prompt, '', null, {
    face: { image, workflow: state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW, denoiseOverride },
    sliderReplace: imgWrap || null,
  })
    .finally(() => { sendBtn.disabled = false; });
}

// Multi-face face-detail: `faces` is [{mask: token, prompt}] from the 👥
// editor. The server crops, details and recomposites each face, returning one
// image, which lands in the same before/after slider as a plain face-detail.
function runFaceDetailMulti(faces, image, imgWrap, denoise, margin) {
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  const summary = faces.map((f, i) => `${i + 1}: ${f.prompt}`).join(' · ');
  addMessage('user', `Multi-face detail: ${escapeHtml(summary)}`, null, { scroll: !imgWrap });
  return runGeneration(summary, '', null, {
    faceMulti: { image, workflow: state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW, denoise, margin, faces },
    sliderReplace: imgWrap || null,
  })
    .finally(() => { sendBtn.disabled = false; });
}

// /character-sheet's 👤: the same dialog and face-detail job as a chat image's 👤, but
// the result comes back to the table, which compares it in the panel's own cell.
// `dialogHost` hosts the dialog overlay, `anchor` places the progress bubble, and
// `promptFrom` is a fallback URL whose prompt yields the default face prompt (panels
// have none of their own; the sheet's source portrait may). Resolves with
// {oldUrl, newUrl}, or null when cancelled or failed; `onStart` fires once the job is
// launched (after the dialog's OK).
function charsheetFaceDetail(url, { dialogHost, anchor, promptFrom, onStart } = {}) {
  if (sendBtn.disabled) {
    addMessage('bot', '<span style="color:var(--danger)">Wait for the running job to finish</span>');
    return Promise.resolve(null);
  }
  const genPrompt = state.imagePrompts[url] || (promptFrom ? state.imagePrompts[promptFrom] : null);
  const prompt = applyReplacements(state.lastFaceDetailPrompt || deriveFaceDetailPrompt(genPrompt) || '', state.faceDetailReplacements);
  return showI2IDialog(dialogHost, prompt, state.currentDenoise.face, 'Face detail')
    .then(({ prompt: dlgPrompt, denoise }) => {
      if (!dlgPrompt) {
        addMessage('bot', '<span style="color:var(--danger)">Face detail needs a prompt</span>');
        return null;
      }
      state.iterationsFromSequence = false;
      sendBtn.disabled = true;
      if (onStart) onStart();
      return new Promise(resolve => {
        runGeneration(dlgPrompt, '', null, {
          face: { image: url, workflow: state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW, denoiseOverride: denoise },
          compareInPlace: { anchor, onResult: (oldUrl, newUrl) => resolve({ oldUrl, newUrl }) },
        })
          .then(ok => { if (!ok) resolve(null); })
          .finally(() => { sendBtn.disabled = false; });
      });
    }, () => null);
}

// Super face-detail: run the detailer N times (state.faceSuperN) on the same
// image and present the variations as a tile picker (superTileReplace) instead
// of a single before/after slider.
function runFaceDetailSuper(prompt, image, imgWrap, denoiseOverride) {
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  return runGeneration(prompt, '', null, {
    face: { image, workflow: state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW, denoiseOverride, count: state.faceSuperN },
    superTileReplace: imgWrap || null,
  })
    .finally(() => { sendBtn.disabled = false; });
}

// Auto face-detail: like runFaceDetail but silently replaces the original
// image in place (replaceWrap) instead of showing a comparison slider.
function runAutoFaceDetail(prompt, image, imgWrap) {
  return runGeneration(prompt, '', null, {
    face: { image, workflow: state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW },
    replaceWrap: imgWrap,
    preserveMtimeFrom: image,
  });
}

function runUpscale(image, imgWrap, denoiseOverride, prompt) {
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  return runGeneration(prompt || '', '', null, {
    upscale: { image, workflow: state.currentUpscaleWorkflow || DEFAULT_UPSCALE_WORKFLOW, denoiseOverride },
    sliderReplace: imgWrap || null,
  })
    .finally(() => { sendBtn.disabled = false; });
}

function runImage2Image(prompt, image, imgWrap, denoiseOverride) {
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  return runGeneration(prompt, '', null, {
    image2image: { image, workflow: state.currentImage2ImageWorkflow || DEFAULT_IMAGE2IMAGE_WORKFLOW, denoiseOverride },
    sliderReplace: imgWrap || null,
  })
    .finally(() => { sendBtn.disabled = false; });
}

// Build the image2video prompt for `url` from its stored prompt/metadata and launch
// the job. Shared by the 🎬 overlay button and the metadata editor's Start button;
// `btn`, when given, is disabled for the duration of the run. Returns the run promise,
// or null when nothing was started (busy, or no prompt to work from).
function startImage2VideoFor(url, btn) {
  if (sendBtn.disabled) return null;
  let prompt;
  if (state.image2videoOverridePrompt) {
    prompt = state.image2videoOverridePrompt;
  } else {
    const orig = state.imagePrompts[url];
    const meta = state.imageVideoMeta[url];
    if (!orig && !normalizeVideoMeta(meta).description) {
      addMessage('bot', '<span style="color:var(--danger)">No original prompt for this image — set one with <code>/image2video-set-prompt &lt;prompt&gt;</code></span>');
      return null;
    }
    const base = orig ? applyReplacements(orig, state.image2videoReplacements) : '';
    prompt = buildVideoPrompt(base, meta, videoPromptOpts(state, url));
  }
  if (btn) btn.disabled = true;
  addMessage('user', 'Image2video: ' + escapeHtml(prompt), prompt);
  return runImage2Video(prompt, url).finally(() => { if (btn) btn.disabled = false; });
}

function runImage2Video(prompt, image) {
  state.iterationsFromSequence = false;
  // Remember what this video was made from, for the metadata editor's Clone button.
  // Every i2v launch funnels through here (the 🎬 overlay and Start buttons, the review
  // grid's 🎬, the /i2v command), so this is the one place that needs to record it. The
  // stored fields go in raw, not buildVideoPrompt's assembled output — cloning that back
  // into the dialog would nest one instruction line and field set inside another.
  const srcPrompt = state.imagePrompts[image] || '';
  const srcMeta = normalizeVideoMeta(state.imageVideoMeta[image], srcPrompt);
  if (srcPrompt || srcMeta.description || srcMeta.soundscape || srcMeta.music) {
    state.lastVideoMeta = { prompt: srcPrompt, ...srcMeta };
  }
  sendBtn.disabled = true;
  const lastFrame = (state.lastFrameUrl && state.lastFrameUrl !== image) ? state.lastFrameUrl : null;
  let videoUrl = null;
  return runGeneration(prompt, '', null, {
    image2video: {
      image, lastFrame,
      references: referencesForRun(image),
      workflow: state.currentImage2VideoWorkflow || DEFAULT_IMAGE2VIDEO_WORKFLOW,
    },
    onResult: urls => { videoUrl = (urls || []).find(isVideoUrl) || null; },
  })
    .finally(() => { sendBtn.disabled = false; })
    .then(ok => {
      // /video-story-auto: press ⏭ on the new video. Scheduled rather than awaited, so
      // this run's promise settles (and its button re-enables) before the next starts,
      // and the chain doesn't nest one promise inside another per clip.
      if (shouldAutoStoryNext({ auto: state.videoStoryAuto, story: state.videoStory, ok, url: videoUrl })) {
        setTimeout(() => runStoryNext(videoUrl, null), 0);
      }
      return ok;
    });
}

// Build the references payload for a video run. Slot 1 keeps the historic behaviour
// of suppressing a reference that is the triggered image itself (the backend then
// falls back to the source image); the other slots pass straight through. Returns
// null when nothing is pinned, so the payload key is omitted entirely.
//
// A switched-off row is masked to null here rather than being described on the wire:
// the server has no notion of a parked reference, and an off row is meant to behave
// in every way like an empty one.
function referencesForRun(triggerImage) {
  const r = state.references || newReferences();
  const on = (key, i) => referenceSlotEnabled(r, key, i);
  const images = (r.images || []).map(
    (u, i) => (u && u !== triggerImage && on('images', i)) ? u : null);
  // A video contributes its video and/or audio track; with both boxes unticked (or the
  // row switched off) the clip is inactive, so send null and let the backend strip its
  // loader node.
  const srcVideos = (r.videos || []).slice();
  const videoTracks = srcVideos.map((url, i) => {
    const t = (r.videoTracks || [])[i] || {};
    const live = !!url && on('videos', i);
    return { video: !!(live && t.video), audio: !!(live && t.audio) };
  });
  const videos = srcVideos.map(
    (url, i) => (videoTracks[i].video || videoTracks[i].audio) ? url : null);
  const audios = (r.audios || []).map((u, i) => (u && on('audios', i)) ? u : null);
  const out = { images, videos, videoTracks, audios };
  const any = images.some(Boolean) || videos.some(Boolean) || audios.some(Boolean);
  return any ? out : null;
}

// Text-to-video (/t2v mode): a plain prompt with no source image at all. Unlike
// runImage2Video this doesn't touch sendBtn — its callers (the sendMessage loop,
// the macro loop) already own the button for the whole run.
function runText2Video(prompt, label) {
  state.iterationsFromSequence = false;
  return runGeneration(prompt, label || '', null, {
    text2video: {
      references: referencesForRun(null),
      workflow: state.currentText2VideoWorkflow || DEFAULT_TEXT2VIDEO_WORKFLOW,
    },
  });
}

function runInpaint(image, mask, imgWrap, prompt, denoise, maskB64, drawToken) {
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  return runGeneration(prompt || '', '', null, {
    inpaint: { image, mask, workflow: state.currentInpaintingWorkflow || DEFAULT_INPAINTING_WORKFLOW, denoise, maskB64, prompt, drawToken },
    sliderReplace: imgWrap || null,
  })
    .finally(() => { sendBtn.disabled = false; });
}

function runRemove(image, mask, imgWrap, _prompt, _denoise, maskB64) {
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  return runGeneration('', '', null, {
    removal: { image, mask, workflow: state.currentRemovalWorkflow || DEFAULT_REMOVAL_WORKFLOW, maskB64 },
    sliderReplace: imgWrap || null,
  })
    .finally(() => { sendBtn.disabled = false; });
}

function runDoOver(url, imgWrap, promptOverride, stepsOverride) {
  const prompt = promptOverride != null ? promptOverride : (state.imagePrompts[url] || '');
  const videoMeta = state.imageVideoMeta[url] || null;
  return runGeneration(prompt, '', null, { replaceWrap: imgWrap, preserveMtimeFrom: url, videoMeta, stepsOverride });
}

// ↺ on a video: re-run the i2v/t2v job that made it (state.videoSources) with the
// current video workflow, /video-settings and references, replacing it in place —
// the video counterpart of runDoOver. The end frame is the one it was made with,
// not whatever 🎞️ is set now.
function runVideoDoOver(url, wrap, prompt, stepsOverride) {
  const src = state.videoSources[url];
  if (!src) return Promise.resolve(false);
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  const opts = src.kind === 't2v'
    ? { text2video: {
          references: referencesForRun(null),
          workflow: state.currentText2VideoWorkflow || DEFAULT_TEXT2VIDEO_WORKFLOW,
        } }
    : { image2video: {
          image: src.image, lastFrame: src.lastFrame || null,
          references: referencesForRun(src.image),
          workflow: state.currentImage2VideoWorkflow || DEFAULT_IMAGE2VIDEO_WORKFLOW,
        } };
  return runGeneration(prompt, '', null, { ...opts, replaceWrap: wrap, stepsOverride })
    .finally(() => { sendBtn.disabled = false; });
}

// Hidden when there's no record of how the video was made (videos generated before
// videoSources existed, or uploads), like ⏭ with no story shot left.
function syncVideoRedoButton(btn) {
  const has = !!state.videoSources[btn.dataset.url];
  btn.hidden = !has;
  btn.disabled = !has;
  btn.title = 'Regenerate this video';
}

// ---------------------------------------------------------------------------
// Last-frame toggle (🎞 button for image2video end-frame interpolation)
// ---------------------------------------------------------------------------

function lastFrameButtonTitle(url) {
  return url === state.lastFrameUrl
    ? 'This image is the image2video end frame — click to unset'
    : 'Use this image as the image2video end frame (last frame)';
}

function refreshLastFrameButtons() {
  document.querySelectorAll('.img-lastframe').forEach(b => {
    b.classList.toggle('active', state.lastFrameUrl !== null && b.dataset.url === state.lastFrameUrl);
    b.title = lastFrameButtonTitle(b.dataset.url);
  });
}

function makeLastFrameButton(url, extraClass) {
  const btn = document.createElement('button');
  btn.className = 'img-lastframe' + (extraClass ? ' ' + extraClass : '');
  btn.dataset.url = url;
  btn.innerHTML = '&#127902;&#xFE0E;';
  btn.title = lastFrameButtonTitle(url);
  if (url === state.lastFrameUrl) btn.classList.add('active');
  btn.addEventListener('click', e => {
    e.stopPropagation();
    state.lastFrameUrl = (state.lastFrameUrl === url) ? null : url;
    refreshLastFrameButtons();
  });
  return btn;
}

// ---------------------------------------------------------------------------
// appendChatImage — renders a generated image/video with its action buttons
// ---------------------------------------------------------------------------

function appendChatImage(container, url) {
  container.classList.add('has-media');

  const wrap = document.createElement('div');
  wrap.className = 'img-wrap';

  const media = createMediaElement(url, { autoplay: true });

  // Make chat media draggable into the /references table. The custom MIME type is
  // read by the table's drop targets; the global file-drop overlay only reacts to
  // the 'Files' type, so an in-app drag never triggers it.
  media.setAttribute('draggable', 'true');
  media.addEventListener('dragstart', e => {
    e.dataTransfer.setData(COMFY_URL_DND_TYPE, url);
    e.dataTransfer.effectAllowed = 'copy';
  });

  if (isVideoUrl(url)) {
    const del = document.createElement('button');
    del.className = 'img-del';
    del.title = 'Delete video';
    del.innerHTML = '&#128465;&#xFE0E;';
    del.addEventListener('click', e => {
      e.stopPropagation();
      if (del.disabled) return;
      del.disabled = true;
      deleteImageFile(url)
        .then(() => removeImageFromChat(url))
        .catch(err => {
          del.disabled = false;
          del.innerHTML = '&#9888;&#xFE0E;';
          del.title = 'Delete failed: ' + err.message + ' — click to retry';
          setTimeout(() => {
            del.innerHTML = '&#128465;&#xFE0E;';
            del.title = 'Delete video';
          }, 3000);
        });
    });

    const cut = document.createElement('button');
    cut.className = 'img-cut';
    cut.title = 'Cut last frame into the chat as an image';
    cut.innerHTML = '&#9986;&#xFE0E;';
    cut.addEventListener('click', e => {
      e.stopPropagation();
      if (cut.disabled) return;
      cut.disabled = true;
      extractLastFrame(url).finally(() => { cut.disabled = false; });
    });

    // ⏭ sits beside ✂ while a /video-story has a shot left; hidden otherwise.
    const storyNext = document.createElement('button');
    storyNext.className = 'img-story-next';
    storyNext.innerHTML = '&#9197;&#xFE0E;';
    syncStoryNextButton(storyNext);
    storyNext.addEventListener('click', e => {
      e.stopPropagation();
      if (storyNext.disabled) return;
      runStoryNext(url, storyNext);
    });

    // ↺ follows ⏭ (or ✂ when ⏭ is hidden), 5px along via the holder's gap.
    const vredo = document.createElement('button');
    vredo.className = 'img-video-redo';
    vredo.dataset.url = url;
    vredo.innerHTML = '&#x21BA;&#xFE0E;';
    syncVideoRedoButton(vredo);
    vredo.addEventListener('click', e => {
      e.stopPropagation();
      const src = state.videoSources[url];
      if (vredo.disabled || sendBtn.disabled || !src) return;
      vredo.disabled = true;
      // Leaving the slider at the default sends no override, so a session that never
      // set video steps keeps the template's own count.
      const defaultSteps = state.currentVideoSteps != null ? state.currentVideoSteps : 20;
      showRegenDialog(wrap, src.prompt || '', defaultSteps)
        .then(({ prompt, steps }) => {
          const override = (state.currentVideoSteps == null && steps === defaultSteps) ? null : steps;
          runVideoDoOver(url, wrap, prompt, override).finally(() => syncVideoRedoButton(vredo));
        })
        .catch(() => syncVideoRedoButton(vredo));
    });

    const topLeft = document.createElement('div');
    topLeft.className = 'img-topleft';
    topLeft.appendChild(cut);
    topLeft.appendChild(storyNext);
    topLeft.appendChild(vredo);

    wrap.appendChild(media);
    wrap.appendChild(del);
    wrap.appendChild(topLeft);
    container.appendChild(wrap);
    scheduleRecordSave();
    return;
  }

  const img = media;

  const face = document.createElement('button');
  face.className = 'img-face';
  face.title = 'Run face detail';
  face.innerHTML = '&#128100;&#xFE0E;';
  face.addEventListener('click', e => {
    e.stopPropagation();
    if (face.disabled || sendBtn.disabled) return;
    const prompt = applyReplacements(state.lastFaceDetailPrompt || deriveFaceDetailPrompt(state.imagePrompts[url]), state.faceDetailReplacements);
    if (!prompt) {
      addMessage('bot', '<span style="color:var(--danger)">No LoRA in this image’s prompt — set one with <code>/face-detail-prompt &lt;prompt&gt;</code></span>');
      return;
    }
    face.disabled = true;
    showI2IDialog(wrap, prompt, state.currentDenoise.face, 'Face detail', {
      extraAction: { label: '👥 Multiple faces…', title: 'Paint up to 4 faces and give each its own prompt' },
    })
      .then(({ prompt: dlgPrompt, denoise, extra }) => {
        if (extra) {
          openMultiFaceEditor(url, {
            defaultPrompt: dlgPrompt,
            denoise,
            onApply: ({ faces, margin, denoise: d }) => runFaceDetailMulti(faces, url, wrap, d, margin),
            onClose: () => { face.disabled = false; },
            onSettingsChange: scheduleRecordSave,
          });
          return;
        }
        const run = state.faceSuperN > 1
          ? runFaceDetailSuper(dlgPrompt, url, wrap, denoise)
          : runFaceDetail(dlgPrompt, url, wrap, denoise);
        run.finally(() => { face.disabled = false; });
      })
      .catch(() => { face.disabled = false; });
  });

  const up = document.createElement('button');
  up.className = 'img-up';
  up.title = 'Upscale image';
  up.textContent = '↑';
  up.addEventListener('click', e => {
    e.stopPropagation();
    if (up.disabled || sendBtn.disabled) return;
    up.disabled = true;
    showI2IDialog(wrap, '', state.currentDenoise.upscale, 'Upscale')
      .then(({ prompt, denoise }) => {
        runUpscale(url, wrap, denoise, prompt).finally(() => { up.disabled = false; });
      })
      .catch(() => { up.disabled = false; });
  });

  const del = document.createElement('button');
  del.className = 'img-del';
  del.title = 'Delete image';
  del.innerHTML = '&#128465;&#xFE0E;';
  del.addEventListener('click', e => {
    e.stopPropagation();
    if (del.disabled) return;
    del.disabled = true;
    deleteImageFile(url)
      .then(() => removeImageFromChat(url))
      .catch(err => {
        del.disabled = false;
        del.innerHTML = '&#9888;&#xFE0E;';
        del.title = 'Delete failed: ' + err.message + ' — click to retry';
        setTimeout(() => {
          del.innerHTML = '&#128465;&#xFE0E;';
          del.title = 'Delete image';
        }, 3000);
      });
  });

  const redo = document.createElement('button');
  redo.className = 'img-redo';
  redo.title = 'Regenerate this image';
  redo.innerHTML = '&#x21BA;&#xFE0E;';
  redo.addEventListener('click', e => {
    e.stopPropagation();
    if (redo.disabled || sendBtn.disabled) return;
    redo.disabled = true;
    const defaultPrompt = state.imagePrompts[url] || '';
    const defaultSteps = state.currentGenerationSteps != null ? state.currentGenerationSteps : 20;
    showRegenDialog(wrap, defaultPrompt, defaultSteps)
      .then(({ prompt, steps }) => {
        runDoOver(url, wrap, prompt, steps).finally(() => { redo.disabled = false; });
      })
      .catch(() => { redo.disabled = false; });
  });

  const i2i = document.createElement('button');
  i2i.className = 'img-i2i';
  i2i.title = 'Image to image';
  i2i.innerHTML = '&#127912;&#xFE0E;';
  i2i.addEventListener('click', e => {
    e.stopPropagation();
    if (i2i.disabled || sendBtn.disabled) return;
    let defaultPrompt;
    if (state.image2imageOverridePrompt) {
      defaultPrompt = state.image2imageOverridePrompt;
    } else {
      const orig = state.imagePrompts[url];
      if (!orig) {
        addMessage('bot', '<span style="color:var(--danger)">No original prompt for this image — set one with <code>/image2image-set-prompt &lt;prompt&gt;</code></span>');
        return;
      }
      defaultPrompt = applyReplacements(orig, state.image2imageReplacements);
    }
    showI2IDialog(wrap, defaultPrompt, state.currentDenoise.image2image)
      .then(({ prompt, denoise }) => {
        i2i.disabled = true;
        addMessage('user', 'Image2image: ' + escapeHtml(prompt), prompt);
        runImage2Image(prompt, url, wrap, denoise).finally(() => { i2i.disabled = false; });
      })
      .catch(() => {}); // cancelled
  });

  const inpaintBtn = document.createElement('button');
  inpaintBtn.className = 'img-inpaint';
  inpaintBtn.title = 'Inpaint';
  inpaintBtn.textContent = '🩹';
  inpaintBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (inpaintBtn.disabled || sendBtn.disabled) return;
    openMaskEditor(url, wrap, { onInpaint: runInpaint, onRemove: runRemove });
  });

  const cropBtn = document.createElement('button');
  cropBtn.className = 'img-crop';
  cropBtn.title = 'Crop image';
  cropBtn.innerHTML = '&#9986;&#xFE0E;';
  cropBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (cropBtn.disabled || sendBtn.disabled) return;
    cropBtn.disabled = true;
    openCropEditor(url)
      .then(b64 => fetch('/api/save-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: b64 }),
      }).then(r => r.json()))
      .then(data => {
        if (data.error) throw new Error(data.error);
        const newUrl = data.url;
        state.sessionImages.push(newUrl);
        if (state.imagePrompts[url]) state.imagePrompts[newUrl] = state.imagePrompts[url];
        const bubble = addMessage('bot', '');
        bubble.innerHTML = '';
        appendChatImage(bubble, newUrl);
      })
      .catch(err => {
        if (err && err.cancelled) return;
        addMessage('bot', `<span style="color:var(--danger)">Crop failed: ${escapeHtml(err.message)}</span>`);
      })
      .finally(() => { cropBtn.disabled = false; });
  });

  const i2v = document.createElement('button');
  i2v.className = 'img-i2v';
  i2v.title = i2vTooltip(state.imageVideoMeta[url]);
  i2v.innerHTML = '&#127916;&#xFE0E;';
  i2v.addEventListener('click', e => {
    e.stopPropagation();
    if (i2v.disabled) return;
    startImage2VideoFor(url, i2v);
  });

  const editMeta = document.createElement('button');
  editMeta.className = 'img-edit-meta';
  editMeta.title = 'Edit metadata (prompt / action / audio)';
  editMeta.innerHTML = '&#9998;&#xFE0E;';
  editMeta.addEventListener('click', e => {
    e.stopPropagation();
    openVideoMetaEditor(url, wrap);
  });

  const lastframe = makeLastFrameButton(url);

  const macroBtn = document.createElement('button');
  macroBtn.className = 'img-macro';
  macroBtn.title = 'Run default macro on this image';
  macroBtn.textContent = '🤖';
  macroBtn.addEventListener('click', e => {
    e.stopPropagation();
    if (macroBtn.disabled || sendBtn.disabled) return;
    macroBtn.disabled = true;
    runDefaultMacroOnImage(url).finally(() => { macroBtn.disabled = false; });
  });

  wrap.appendChild(img);
  wrap.appendChild(del);
  wrap.appendChild(face);
  wrap.appendChild(up);
  wrap.appendChild(redo);
  wrap.appendChild(i2i);
  wrap.appendChild(inpaintBtn);
  wrap.appendChild(cropBtn);
  wrap.appendChild(i2v);
  wrap.appendChild(lastframe);
  wrap.appendChild(editMeta);
  wrap.appendChild(macroBtn);

  const maskCtx = state.imageMasks[url];
  if (maskCtx) {
    const reinpaint = document.createElement('button');
    reinpaint.className = 'img-reinpaint';
    reinpaint.title = 'Re-run inpaint with the same mask';
    reinpaint.innerHTML = '&#x21BB;&#xFE0E;';
    reinpaint.addEventListener('click', e => {
      e.stopPropagation();
      if (reinpaint.disabled || sendBtn.disabled) return;
      reinpaint.disabled = true;
      showI2IDialog(wrap, maskCtx.prompt || '', maskCtx.denoise != null ? maskCtx.denoise : state.currentDenoise.inpaint, 'Re-inpaint')
        .then(({ prompt, denoise }) => {
          fetch('/api/upload-mask', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: maskCtx.maskB64 }),
          })
          .then(r => r.json())
          .then(data => {
            if (data.error) throw new Error(data.error);
            addMessage('user', `Inpaint: ${escapeHtml(prompt || '')}`);
            runInpaint(url, data.token, wrap, prompt, denoise, maskCtx.maskB64);
          })
          .catch(err => {
            reinpaint.disabled = false;
            addMessage('bot', `<span style="color:var(--danger)">⚠ Mask upload failed: ${escapeHtml(err.message)}</span>`);
          });
        })
        .catch(() => { reinpaint.disabled = false; });
    });
    wrap.appendChild(reinpaint);
  }

  container.appendChild(wrap);
  scheduleRecordSave();
  return wrap;
}

// ---------------------------------------------------------------------------
// compositeVideos — joins an ordered list of video URLs into one clip
// ---------------------------------------------------------------------------

function compositeVideos(orderedUrls) {
  const bubble = addMessage('bot', '<div class="status-text">Compositing videos…</div>');
  return fetch('/api/composite-videos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls: orderedUrls }),
  })
    .then(parseJsonResponse)
    .then(data => {
      if (data.error) throw new Error(data.error);
      bubble.innerHTML = '';
      state.sessionImages.push(data.url);
      appendChatImage(bubble, data.url);
      scrollBottom();
    })
    .catch(err => {
      bubble.innerHTML = `<span style="color:var(--danger)">⚠ Could not composite videos: ${escapeHtml(err.message)}</span>`;
    });
}

// ---------------------------------------------------------------------------
// Session save / restore
// ---------------------------------------------------------------------------

function captureSessionMessages() {
  const messages = [];
  messagesEl.querySelectorAll('.message').forEach(msg => {
    const role = msg.classList.contains('user') ? 'user' : 'bot';
    const bubble = msg.querySelector('.bubble');
    if (!bubble) return;
    if (role === 'user') {
      const prompt = bubble.dataset.prompt;
      if (prompt) messages.push({ role: 'user', prompt });
    } else {
      const images = [...bubble.querySelectorAll('.img-wrap img, .img-wrap video')].map(m => m.getAttribute('src'));
      if (images.length) {
        const statusEl = bubble.querySelector('.status-text');
        const text = statusEl ? statusEl.textContent.trim() : '';
        messages.push({ role: 'bot', images, text });
      }
    }
  });
  return messages;
}

// ---------------------------------------------------------------------------
// Session recording — auto-save after each image arrives
// ---------------------------------------------------------------------------

let recordSaveTimer = null;

function scheduleRecordSave() {
  if (!state.recordingName) return;
  // While a server-side sequence run is writing to this session, let it be the
  // sole writer — a full-doc overwrite here would clobber its incremental appends.
  if (state.liveRunSession) return;
  clearTimeout(recordSaveTimer);
  recordSaveTimer = setTimeout(doRecordSave, 1500);
}

// Dismissing a chat item removes its .message node; persist the removal so a
// dismissed user prompt does not reappear when the session is reloaded.
document.addEventListener('message-dismissed', scheduleRecordSave);

// Save now rather than after the debounce. A server-side run becomes the sole
// writer of the session the moment it starts and only appends its own shots, so
// anything still unsaved — the /sequence (or batch) command line that started it,
// an image whose debounced save hasn't fired — would otherwise never reach disk.
// Always resolves; a failed save must not stop the run.
function flushRecordSave() {
  clearTimeout(recordSaveTimer);
  return doRecordSave();
}

function doRecordSave() {
  if (!state.recordingName) return Promise.resolve();
  if (state.liveRunSession) return Promise.resolve();
  return fetch('/api/chats', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: state.recordingName,
      recordingName: state.recordingName,
      settings: {
        server: state.currentServer,
        workflow: state.currentWorkflow,
        faceWorkflow: state.currentFaceWorkflow,
        upscaleWorkflow: state.currentUpscaleWorkflow,
        image2imageWorkflow: state.currentImage2ImageWorkflow,
        image2videoWorkflow: state.currentImage2VideoWorkflow,
        text2videoWorkflow: state.currentText2VideoWorkflow,
        t2vMode: state.t2vMode,
        inpaintingWorkflow: state.currentInpaintingWorkflow,
        removalWorkflow: state.currentRemovalWorkflow,
        resolution: state.currentResolution,
        generationSteps: state.currentGenerationSteps,
        iterations: state.iterations,
        sequenceReplacements: state.sequenceReplacements.slice(),
        image2imageReplacements: state.image2imageReplacements.slice(),
        image2imageOverridePrompt: state.image2imageOverridePrompt,
        image2videoReplacements: state.image2videoReplacements.slice(),
        image2videoOverridePrompt: state.image2videoOverridePrompt,
        references: cloneReferences(state.references),
        faceDetailReplacements: state.faceDetailReplacements.slice(),
        faceSuperN: state.faceSuperN,
        faceMultiPrompts: state.faceMultiPrompts.slice(),
        faceMultiMargin: state.faceMultiMargin,
        autoFaceDetail: state.autoFaceDetail,
        autoVideoSequence: state.autoVideoSequence,
        videoStoryAuto: state.videoStoryAuto,
        lastFaceDetailPrompt: state.lastFaceDetailPrompt,
        lastVideoMeta: state.lastVideoMeta,
        lastInpaintingPrompt: state.lastInpaintingPrompt,
        extraPrompt: state.extraPrompt,
        currentDenoise: { ...state.currentDenoise },
        videoSettings: { ...state.currentVideoSettings },
        videoLock: state.videoLock,
        videoSteps: state.currentVideoSteps,
      },
      sessionImages: state.sessionImages.slice(),
      imagePrompts: Object.assign({}, state.imagePrompts),
      imageVideoMeta: Object.assign({}, state.imageVideoMeta),
      videoSources: Object.assign({}, state.videoSources),
      lastSequence: state.lastSequence,
      videoStory: state.videoStory,
      characterSheet: state.characterSheet,
      promptHistory: state.history.slice(),
      messages: captureSessionMessages(),
    }),
  })
    .then(() => { document.dispatchEvent(new CustomEvent('chats-changed')); })
    .catch(() => {});
}

function restoreSession(data) {
  // If this tab is currently watching a sequence run (started here, or a prior
  // reattach), detach from it before wiping the chat/state below — otherwise its
  // SSE handler keeps firing into the session we're about to load into.
  detachActiveSequenceRun();
  clearTimeout(recordSaveTimer);
  state.recordingName = null;
  state.liveRunSession = null;
  state.history.length = 0;
  state.historyIdx = -1;
  state.savedDraft = '';
  state.sessionImages.length = 0;
  for (const k of Object.keys(state.imagePrompts)) delete state.imagePrompts[k];
  for (const k of Object.keys(state.imageVideoMeta)) delete state.imageVideoMeta[k];
  for (const k of Object.keys(state.videoSources)) delete state.videoSources[k];
  state.lastSequence = null;
  state.videoStory = null;
  state.characterSheet = null;
  state.references = newReferences();
  state.reuseSeed = null;
  state.fauxFullscreenEls.clear();
  document.body.style.overflow = '';
  messagesEl.innerHTML = '';

  const s = data.settings || {};
  if (s.server              !== undefined) state.currentServer             = s.server;
  if (s.workflow            !== undefined) state.currentWorkflow           = s.workflow;
  if (s.faceWorkflow        !== undefined) state.currentFaceWorkflow       = s.faceWorkflow;
  if (s.upscaleWorkflow     !== undefined) state.currentUpscaleWorkflow    = s.upscaleWorkflow;
  if (s.image2imageWorkflow !== undefined) state.currentImage2ImageWorkflow = s.image2imageWorkflow;
  if (s.image2videoWorkflow !== undefined) state.currentImage2VideoWorkflow = s.image2videoWorkflow;
  if (s.text2videoWorkflow  !== undefined) state.currentText2VideoWorkflow  = s.text2videoWorkflow;
  // Default OFF (rather than the guarded style) so loading a pre-/t2v session
  // can't leave the mode on from whatever the previous chat had.
  state.t2vMode = (s.t2vMode !== undefined) ? !!s.t2vMode : false;
  if (s.inpaintingWorkflow  !== undefined) state.currentInpaintingWorkflow  = s.inpaintingWorkflow;
  if (s.removalWorkflow     !== undefined) state.currentRemovalWorkflow     = s.removalWorkflow;
  if (s.resolution          !== undefined) state.currentResolution         = s.resolution;
  if (s.generationSteps     !== undefined) state.currentGenerationSteps    = s.generationSteps;
  if (s.iterations          !== undefined) state.iterations                = s.iterations;
  if (s.sequenceReplacements    !== undefined) state.sequenceReplacements    = s.sequenceReplacements;
  if (s.image2imageReplacements !== undefined) state.image2imageReplacements = s.image2imageReplacements;
  if (s.image2imageOverridePrompt !== undefined) state.image2imageOverridePrompt = s.image2imageOverridePrompt;
  if (s.image2videoReplacements !== undefined) state.image2videoReplacements = s.image2videoReplacements;
  if (s.image2videoOverridePrompt !== undefined) state.image2videoOverridePrompt = s.image2videoOverridePrompt;
  // references replaced the old single refImageUrl; fall back to it for old sessions.
  if (s.references !== undefined) state.references = cloneReferences(s.references);
  else if (s.refImageUrl) state.references = cloneReferences({ images: [s.refImageUrl] });
  if (s.faceDetailReplacements  !== undefined) state.faceDetailReplacements  = s.faceDetailReplacements;
  state.faceSuperN = (s.faceSuperN !== undefined) ? s.faceSuperN : 1;
  // Always reset first, so an older chat with no key doesn't inherit the
  // previous chat's per-face prompts.
  state.faceMultiPrompts = normalizeFaceMultiPrompts(s.faceMultiPrompts);
  state.faceMultiMargin = clampFaceMultiMargin(s.faceMultiMargin);
  if (s.autoFaceDetail          !== undefined) state.autoFaceDetail          = s.autoFaceDetail;
  // Default OFF, like t2vMode: a mode that queues a video per shot mustn't leak in
  // from whatever the previous chat had.
  state.autoVideoSequence = !!s.autoVideoSequence;
  // Default OFF too: it launches renders by itself.
  state.videoStoryAuto = !!s.videoStoryAuto;
  if (s.lastFaceDetailPrompt    !== undefined) state.lastFaceDetailPrompt    = s.lastFaceDetailPrompt;
  if (s.lastVideoMeta           !== undefined) state.lastVideoMeta           = s.lastVideoMeta;
  if (s.lastInpaintingPrompt    !== undefined) state.lastInpaintingPrompt    = s.lastInpaintingPrompt;
  if (s.extraPrompt             !== undefined) state.extraPrompt             = s.extraPrompt;
  if (s.currentDenoise          !== undefined) state.currentDenoise          = { ...DEFAULT_DENOISE, ...s.currentDenoise };
  if (s.videoSettings           !== undefined) state.currentVideoSettings    = { ...DEFAULT_VIDEO_SETTINGS, ...s.videoSettings };
  if (s.videoLock               !== undefined) state.videoLock               = s.videoLock;
  if (s.videoSteps              !== undefined) state.currentVideoSteps        = s.videoSteps;
  state.iterationsFromSequence = false;
  updateHeaderStatus();

  for (const url of (data.sessionImages || [])) state.sessionImages.push(url);
  Object.assign(state.imagePrompts, data.imagePrompts || {});
  Object.assign(state.imageVideoMeta, data.imageVideoMeta || {});
  Object.assign(state.videoSources, data.videoSources || {});
  state.lastSequence = data.lastSequence || null;
  state.videoStory = data.videoStory || null;
  state.characterSheet = data.characterSheet ? normalizeCharacterSheet(data.characterSheet) : null;
  for (const entry of (data.promptHistory || [])) state.history.push(entry);

  const validImages = new Set(data.sessionImages || []);
  for (const msg of (data.messages || [])) {
    if (msg.role === 'user') {
      addMessage('user', escapeHtml(msg.prompt), msg.prompt);
    } else if (msg.role === 'bot' && ((msg.images && msg.images.length) || msg.text)) {
      // Text-only bot messages with no images (e.g. a persisted sequence-run
      // failure note from append_session_note) still render, matching
      // load_session's server-side filter which keeps them too.
      const bubble = addMessage('bot', msg.text ? `<div class="status-text">${escapeHtml(msg.text)}</div>` : '');
      (msg.images || []).forEach(url => { if (validImages.has(url)) appendChatImage(bubble, url); });
      if (!bubble.querySelector('.img-wrap') && !bubble.textContent.trim()) {
        bubble.parentElement.remove();
      }
    }
  }

  // The /video-story table isn't a persisted message — only state.videoStory is — so
  // redraw it at the end of the restored chat rather than leaving the story invisible.
  if (state.videoStory && Array.isArray(state.videoStory.items)) {
    renderVideoStoryTable(addMessage('bot', ''));
  }
  // Likewise the /character-sheet table: only its state is persisted.
  if (state.characterSheet) {
    renderCharacterSheetTable(addMessage('bot', ''), { appendChatImage, charsheetFaceDetail });
  }

  if (data.recordingName) {
    state.recordingName = data.recordingName;
    addMessage('bot', `Recording resumed — auto-saving to session <strong style="color:var(--neon)">${escapeHtml(data.recordingName)}</strong>.`);
    scrollBottom();
  } else {
    // Keep recording always-on even for a legacy/temp-less save.
    state.recordingName = newTempSessionName();
  }

  // If a server-side sequence run (started in another tab, or before a reload)
  // is still writing to the session we just loaded, rejoin its SSE stream so
  // state.liveRunSession is correctly set again and this tab keeps rendering new
  // images live instead of only seeing what was persisted up to the last append.
  reattachLiveSequenceRun(state.recordingName);
}

// ---------------------------------------------------------------------------
// sendMessage
// ---------------------------------------------------------------------------

function sendMessage() {
  let raw = inputEl.value.trim();

  if (state.pendingConfirm) {
    if (!raw) return;
    inputEl.value = '';
    inputEl.style.height = 'auto';
    state.historyIdx = -1;
    state.savedDraft = '';
    addMessage('user', escapeHtml(raw), null);
    const cb = state.pendingConfirm;
    state.pendingConfirm = null;
    cb(raw);
    return;
  }

  if (!raw && state.history.length) raw = state.history[0];
  if (!raw || sendBtn.disabled) return;

  if (raw.startsWith('#')) {
    const rawContent = raw.slice(1).trim();
    const spaceIdx = rawContent.indexOf(' ');
    const macroName = spaceIdx === -1 ? rawContent : rawContent.slice(0, spaceIdx);
    const macroParam = spaceIdx === -1 ? '' : rawContent.slice(spaceIdx + 1).trim();
    inputEl.value = '';
    inputEl.style.height = 'auto';
    if (state.history[0] !== raw) state.history.unshift(raw);
    state.historyIdx = -1;
    state.savedDraft = '';
    const macroSteps = state.MACROS[macroName];
    if (!macroSteps || !macroSteps.length) {
      addMessage('bot', `<span style="color:var(--danger)">⚠ No macro named <code>#${escapeHtml(macroName)}</code> — use <code>/macro-list</code> to see macros or <code>/macro-create ${escapeHtml(macroName)}</code> to create one.</span>`);
      return;
    }
    if (!macroParam && macroSteps.some(s => /<PARAM>/i.test(s))) {
      addMessage('bot', `<span style="color:var(--danger)">⚠ <code>#${escapeHtml(macroName)}</code> requires a parameter — e.g. <code>#${escapeHtml(macroName)} your text here</code></span>`);
      return;
    }
    addMessage('user', `#${escapeHtml(macroName)}${macroParam ? ' ' + escapeHtml(macroParam) : ''}`, raw);
    sendBtn.disabled = true;
    (async () => {
      for (const rawStep of macroSteps) {
        const step = macroParam ? rawStep.replace(/<PARAM>/gi, macroParam) : rawStep;
        if (step.startsWith('/')) {
          await handleSlashCommand(step);
        } else {
          const prompt = expandAliases(step, state.ALIASES);
          addMessage('user', escapeHtml(prompt), prompt);
          const ok = state.t2vMode ? await runText2Video(prompt, '')
                                   : await runGeneration(prompt, '');
          if (!ok) break;
        }
      }
      sendBtn.disabled = false;
    })();
    return;
  }

  if (raw.startsWith('/')) {
    inputEl.value = '';
    inputEl.style.height = 'auto';
    if (state.history[0] !== raw) state.history.unshift(raw);
    state.historyIdx = -1;
    state.savedDraft = '';
    handleSlashCommand(raw);
    return;
  }

  if (state.history[0] !== raw) state.history.unshift(raw);
  state.historyIdx = -1;
  state.savedDraft = '';

  if (state.iterationsFromSequence) {
    state.iterations = 1;
    state.iterationsFromSequence = false;
  }

  raw = expandAliases(raw, state.ALIASES);

  inputEl.value = '';
  inputEl.style.height = 'auto';

  // Several iterations, or a generate-then-face-detail chain, run as one server-side
  // batch so they survive the tab closing. Each shot writes its own user line.
  const n = state.iterations;
  if (n > 1 || (state.autoFaceDetail && !state.t2vMode)) {
    const kind = state.t2vMode ? 't2v' : 't2i';
    const steps = Array.from({ length: n }, (_, i) => ({
      kind, prompt: raw, ...(n > 1 ? { label: ` (${i + 1}/${n})` } : {}),
    }));
    runBatchJob(steps);
    return;
  }

  addMessage('user', escapeHtml(raw), raw);
  sendBtn.disabled = true;

  (async () => {
    for (let i = 0; i < state.iterations; i++) {
      const label = state.iterations > 1 ? ` (${i + 1}/${state.iterations})` : '';
      const ok = state.t2vMode ? await runText2Video(raw, label)
                               : await runGeneration(raw, label);
      if (!ok) break;
    }
    sendBtn.disabled = false;
  })();
}

// ---------------------------------------------------------------------------
// Generation progress bar
// ---------------------------------------------------------------------------
// The server folds ComfyUI's WebSocket feed into the {type:"tick"} SSE event it
// was already sending every 2s (comfy_progress.py). Both the main generation
// bubble and each sequence-run shot shell carry a .progress-bar-wrap and a
// .progress-caption, so both drive them through these two.

// Switch a bar out of its indeterminate marquee and set it to a real width.
// .determinate is what kills the CSS animation. A run whose ComfyUI feed never
// connected sends bare ticks with no percentage, so the marquee simply stays.
function applyProgressTick(barWrap, captionEl, msg) {
  const pct = progressPercent(msg);
  if (barWrap && pct !== null) {
    const bar = barWrap.querySelector('.progress-bar');
    barWrap.classList.add('determinate');
    if (bar) bar.style.width = pct + '%';
  }
  if (captionEl) {
    const caption = progressCaption(msg);
    if (caption) captionEl.textContent = caption;
  }
}

// Back to the marquee: used when a shot is about to be re-run, where leaving the
// bar parked at the failed attempt's percentage would be a lie.
function resetProgress(barWrap, captionEl) {
  if (barWrap) {
    barWrap.classList.remove('determinate');
    const bar = barWrap.querySelector('.progress-bar');
    if (bar) bar.style.width = '';
  }
  if (captionEl) captionEl.textContent = '';
}

// ---------------------------------------------------------------------------
// runSequenceRunJob — server-driven sequence run over SSE
// ---------------------------------------------------------------------------
// This hands the whole run to the server via /api/sequence-run: the server
// expands the master prompt AND generates every image, appending each to
// the recording session file. We just watch /api/progress/<job_id> and render
// each image as its "image" event arrives — so the run keeps going (and stays
// recoverable via /session-load) even if the browser closes mid-run.

// Tracks the sequence-run this TAB is currently watching (started here, or
// reattached to after a /session-load) — { jobId, es } or null. Lets other code
// (e.g. /session-new) detach/cancel it without reaching into a closure, and lets
// a stray SSE handler know it's still the authoritative one (see stop() below).
let activeSequenceRun = null;

function detachActiveSequenceRun(opts = {}) {
  if (activeSequenceRun) {
    if (activeSequenceRun.es) activeSequenceRun.es.close();
    if (opts.cancel) {
      fetch('/api/cancel/' + activeSequenceRun.jobId, { method: 'POST' }).catch(() => {});
    }
    activeSequenceRun = null;
  }
  state.liveRunSession = null;
}

// Wires an EventSource for a sequence-run job onto statusBubble/cancelBtn,
// dispatching on every event type the run emits. Shared by runSequenceRunJob
// (a freshly-started run) and reattachLiveSequenceRun (rejoining one still in
// progress after /session-load or on startup).
//
// Each shot is drawn in its OWN bubble — a "shell" — matching the old
// client-driven loop: a user line with the prompt, then a bot bubble that shows
// the live "Queued (ID:…)"/progress text plus a cancel button, and on completion
// collapses to the image with a "Done — 1 result in Xs" timer in its border. The
// top statusBubble is only the run header (Grok phase + terminal summary).
//
// `replay`: a reattaching client's fresh EventSource replays the job's full
// event backlog (_JobChannel). With replay=true we suppress rendering until the
// server's `caught_up` marker, because restoreSession already drew the persisted
// shots — replaying them would duplicate images/failures and flash empty shells.
// A freshly-started run (replay=false) treats everything as live from the start.
function attachSequenceRunStream(jobId, statusBubble, cancelBtn, { onDone, onFail, replay = false } = {}) {
  const statusText = statusBubble.querySelector('.status-text');
  activeSequenceRun = { jobId, es: null };

  let caughtUp = !replay;   // when false, we're still replaying backlog
  let shell = null;         // the currently-open per-shot bubble, or null

  const wireCancel = btn => {
    btn.disabled = false;
    btn.addEventListener('click', () => {
      btn.disabled = true;
      if (btn.__statusText) btn.__statusText.textContent = 'Cancelling…';
      fetch('/api/cancel/' + jobId, { method: 'POST' }).catch(() => {});
    });
  };

  // Retry just the current shot: abort the stuck generation and re-run the same
  // prompt, keeping completed shots and the remaining queue. Does NOT stop the
  // SSE stream — the server re-emits progress/image into the same bubble. The
  // button is re-enabled when the next progress event for its shell arrives.
  const wireRetry = btn => {
    btn.disabled = false;
    btn.addEventListener('click', () => {
      btn.disabled = true;
      if (btn.__statusText) btn.__statusText.textContent = 'Retrying…';
      fetch('/api/retry-shot/' + jobId, { method: 'POST' }).catch(() => {});
    });
  };

  cancelBtn.__statusText = statusText;
  wireCancel(cancelBtn);

  // Opens a fresh per-shot bubble (user line + bot status bubble with its own
  // dots and cancel button) and starts its generation timer. An auto image2video
  // stage (/video-sequence-auto) gets the same "Image2video:" line the 🎬 button writes.
  // A batch step's `label` (e.g. " (2/5)", " — workflow (1/3)") trails every status
  // line of its shell, as runGeneration's label does.
  const openShell = (prompt, stage, label = '') => {
    addMessage('user', runStagePrefix(stage) + escapeHtml(prompt || ''), prompt || '');
    const bubble = addMessage('bot', `
      <div class="status-text">Connecting…</div>
      <div class="dots"><span></span><span></span><span></span></div>
      <div class="progress-bar-wrap"><div class="progress-bar"></div></div>
      <div class="progress-caption"></div>
    `);
    const shellStatusText = bubble.querySelector('.status-text');
    // Retry button (⟳) sits just left of the cancel button; appended first so
    // flex-ordering / float places it before the ✕.
    const rb = document.createElement('button');
    rb.className = 'retry-btn';
    rb.title = 'Cancel this generation and retry it';
    rb.textContent = '⟳';
    rb.__statusText = shellStatusText;
    bubble.appendChild(rb);
    wireRetry(rb);
    const cb = document.createElement('button');
    cb.className = 'cancel-btn';
    cb.title = 'Cancel this run';
    cb.textContent = '✕';
    cb.__statusText = shellStatusText;
    bubble.appendChild(cb);
    wireCancel(cb);
    // The run header's cancel button is now redundant — the open shell carries
    // its own — so drop it, keeping cancellation next to the active shot.
    if (cancelBtn.parentNode) cancelBtn.remove();
    return {
      bubble,
      statusText: shellStatusText,
      dotsEl: bubble.querySelector('.dots'),
      barWrap: bubble.querySelector('.progress-bar-wrap'),
      captionEl: bubble.querySelector('.progress-caption'),
      cancelBtn: cb,
      retryBtn: rb,
      startTime: Date.now(),
      label,
    };
  };

  const finishShellWithImage = (sh, url) => {
    if (sh.dotsEl) sh.dotsEl.remove();
    if (sh.barWrap) sh.barWrap.remove();
    if (sh.captionEl) sh.captionEl.remove();
    if (sh.cancelBtn) sh.cancelBtn.remove();
    if (sh.retryBtn) sh.retryBtn.remove();
    const elapsed = ((Date.now() - sh.startTime) / 1000).toFixed(1);
    if (sh.statusText) sh.statusText.textContent = `Done — 1 result in ${elapsed}s${sh.label || ''}`;
    appendChatImage(sh.bubble, url);
  };

  const finishShellWithError = (sh, error) => {
    if (sh.dotsEl) sh.dotsEl.remove();
    if (sh.cancelBtn) sh.cancelBtn.remove();
    if (sh.retryBtn) sh.retryBtn.remove();
    if (sh.statusText) sh.statusText.textContent = '';
    sh.bubble.innerHTML += `<span style="color:var(--danger)">⚠ Generation failed: ${escapeHtml(error || 'unknown error')}</span>`;
  };

  // A shot failed but the run is paused on it — keep the bubble open with its
  // spinner gone, show the failure, and leave the ⟳ retry (and ✕ cancel) live
  // so the user can re-run once the server recovers.
  const pauseShellOnFailure = (sh, error) => {
    if (sh.dotsEl) { sh.dotsEl.remove(); sh.dotsEl = null; }
    // The shell stays open for ⟳, so keep the bar — but a retry restarts the
    // graph from zero, and leaving it parked at 70% would be a lie.
    resetProgress(sh.barWrap, sh.captionEl);
    if (sh.statusText) {
      sh.statusText.innerHTML = `<span style="color:var(--danger)">⚠ Generation failed: ${escapeHtml(error || 'unknown error')} — press ⟳ to retry</span>`;
    }
    if (sh.retryBtn) sh.retryBtn.disabled = false;
    if (sh.cancelBtn) sh.cancelBtn.disabled = false;
  };

  const es = new EventSource(`/api/progress/${jobId}`);
  activeSequenceRun.es = es;

  const stop = () => {
    es.close();
    if (activeSequenceRun && activeSequenceRun.jobId === jobId) activeSequenceRun = null;
    state.liveRunSession = null;
    if (cancelBtn.parentNode) cancelBtn.remove();
    if (shell && shell.cancelBtn && shell.cancelBtn.parentNode) shell.cancelBtn.remove();
    if (shell && shell.retryBtn && shell.retryBtn.parentNode) shell.retryBtn.remove();
  };

  es.onmessage = e => {
    const msg = JSON.parse(e.data);

    if (msg.type === 'caught_up') {
      caughtUp = true;
      return;
    }

    if (msg.type === 'prompts') {
      const items = msg.prompts || [];
      state.lastSequence = msg.video
        ? { video: true,  items: items.map(s => ({ prompt: s.prompt || '', ...normalizeVideoMeta(s, s.prompt) })) }
        : { video: false, items: items.map(p => ({ prompt: p, ...normalizeVideoMeta(null) })) };
      if (statusText) statusText.textContent = `Grok returned ${items.length} ${msg.video ? 'shot' : 'prompt'}(s) — generating one after another…`;
      scrollBottom();
      return;
    }

    // Terminal events always render (even during replay) so a reattaching
    // client sees the run's final state.
    if (msg.type === 'done') {
      stop();
      const assets = msg.images || [];
      const nVideos = assets.filter(isVideoUrl).length;
      const counts = `${assets.length - nVideos} image(s)` + (nVideos ? `, ${nVideos} video(s)` : '');
      const what = msg.batch ? 'Batch' : 'Sequence';
      statusBubble.innerHTML = `<div class="status-text">${what} complete — ${counts}. Recorded to session <strong style="color:var(--neon)">${escapeHtml(state.recordingName || '')}</strong>.</div>`;
      scrollBottom();
      if (onDone) onDone(msg);
      return;
    }
    if (msg.type === 'cancelled') {
      if (shell) { if (shell.dotsEl) shell.dotsEl.remove(); if (shell.cancelBtn) shell.cancelBtn.remove(); if (shell.retryBtn) shell.retryBtn.remove(); if (shell.statusText) shell.statusText.textContent = 'Cancelled'; shell = null; }
      stop();
      statusBubble.innerHTML = `<span style="color:var(--danger)">⚠ Cancelled</span>`;
      scrollBottom();
      if (onFail) onFail('Cancelled');
      return;
    }
    if (msg.type === 'error') {
      if (shell) { if (shell.dotsEl) shell.dotsEl.remove(); if (shell.cancelBtn) shell.cancelBtn.remove(); if (shell.retryBtn) shell.retryBtn.remove(); shell = null; }
      stop();
      statusBubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(msg.message)}</span>`;
      scrollBottom();
      if (onFail) onFail(msg.message);
      return;
    }

    // Per-shot events are suppressed while replaying backlog — restoreSession
    // already drew those shots from the persisted session.
    if (!caughtUp) return;

    if (msg.type === 'shot') {
      shell = openShell(msg.prompt, msg.stage, msg.label || '');
      scrollBottom();
    } else if (msg.type === 'tick') {
      if (shell) applyProgressTick(shell.barWrap, shell.captionEl, msg);
    } else if (msg.type === 'progress') {
      if (shell && shell.statusText) {
        shell.statusText.textContent = msg.message + (shell.label || '');
        // A progress event means the (possibly retried) generation is live
        // again — re-enable retry and restore the spinner if a prior failure
        // had paused the shell.
        if (shell.retryBtn) shell.retryBtn.disabled = false;
        if (shell.cancelBtn) shell.cancelBtn.disabled = false;
        if (!shell.dotsEl) {
          const dots = document.createElement('div');
          dots.className = 'dots';
          dots.innerHTML = '<span></span><span></span><span></span>';
          shell.statusText.insertAdjacentElement('afterend', dots);
          shell.dotsEl = dots;
        }
      } else if (statusText) {
        statusText.textContent = msg.message;
      }
      scrollBottom();
    } else if (msg.type === 'image') {
      const url = msg.url;
      if (state.sessionImages.indexOf(url) === -1) {
        state.sessionImages.push(url);
        if (msg.prompt) state.imagePrompts[url] = msg.prompt;
        if (msg.videoMeta) state.imageVideoMeta[url] = msg.videoMeta;
        if (msg.videoSource) state.videoSources[url] = msg.videoSource;
        // As runImage2Video does, remember what a video was made from for the
        // metadata editor's Clone button.
        if (msg.stage === 'image2video') {
          const srcMeta = normalizeVideoMeta(msg.videoMeta, msg.prompt || '');
          if (msg.prompt || srcMeta.description || srcMeta.soundscape || srcMeta.music) {
            state.lastVideoMeta = { prompt: msg.prompt || '', ...srcMeta };
          }
        }
        if (shell) {
          finishShellWithImage(shell, url);
          shell = null;
        } else {
          // Fallback: the shot began before we caught up (reattached mid-shot),
          // so there's no open shell — render the image standalone.
          addMessage('user', escapeHtml(msg.prompt || ''), msg.prompt || '');
          const bubble = addMessage('bot', '');
          appendChatImage(bubble, url);
        }
        scrollBottom();
      }
    } else if (msg.type === 'shot_failed') {
      // Retryable pause: the shot failed but the run is waiting on this shot.
      // Keep the bubble open with its ⟳ retry live; don't null `shell` or advance.
      if (shell) {
        pauseShellOnFailure(shell, msg.error);
      } else {
        // Reattached mid-shot with no open shell — render a standalone notice.
        addMessage('user', escapeHtml(msg.prompt || ''), msg.prompt || '');
        addMessage('bot', `<span style="color:var(--danger)">⚠ Generation failed: ${escapeHtml(msg.error || 'unknown error')} — press ⟳ to retry</span>`);
      }
      scrollBottom();
    } else if (msg.type === 'failed') {
      // Legacy non-fatal failure event (older jobs / replay): render and advance.
      if (shell) {
        finishShellWithError(shell, msg.error);
        shell = null;
      } else {
        addMessage('user', escapeHtml(msg.prompt || ''), msg.prompt || '');
        addMessage('bot', `<span style="color:var(--danger)">⚠ Generation failed: ${escapeHtml(msg.error || 'unknown error')}</span>`);
      }
      scrollBottom();
    }
  };
  es.onerror = () => { stop(); if (onFail) onFail('Connection lost'); };
}

function runSequenceRunJob(master, count, opts = {}) {
  const video = !!opts.video;
  return new Promise(resolve => {
    const statusBubble = addMessage('bot', `
      <div class="status-text">Asking Grok for ${count} ${video ? 'shot' : 'prompt'}(s)…</div>
      <div class="dots"><span></span><span></span><span></span></div>
    `);
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'cancel-btn';
    cancelBtn.title = 'Cancel this run';
    cancelBtn.textContent = '✕';
    cancelBtn.disabled = true;
    statusBubble.appendChild(cancelBtn);

    flushRecordSave().then(() => fetch('/api/sequence-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: master,
        count,
        video,
        replacements: state.sequenceReplacements,
        recordingName: state.recordingName,
        settings: {
          workflow: state.currentWorkflow,
          server: state.currentServer ? state.currentServer.address : null,
          server_os: state.currentServer ? state.currentServer.os : null,
          width: state.currentResolution ? state.currentResolution.width : null,
          height: state.currentResolution ? state.currentResolution.height : null,
          steps: state.currentGenerationSteps,
          extraPrompt: state.extraPrompt,
        },
        // Follow-up passes run per shot on the server, so they survive the tab
        // closing: face-detail first (it takes precedence), then image2video.
        ...autoFaceDetailPayload(),
        ...(video && state.autoVideoSequence ? {
          autoVideo: {
            workflow: state.currentImage2VideoWorkflow || DEFAULT_IMAGE2VIDEO_WORKFLOW,
            duration: state.currentVideoSettings.duration,
            frames: state.currentVideoSettings.frames,
            fps: state.currentVideoSettings.fps,
            video_width: state.currentVideoSettings.width,
            video_height: state.currentVideoSettings.height,
            video_opts: videoOptsPayload(state.currentVideoSettings),
            ...(state.currentVideoSteps !== null ? { steps: state.currentVideoSteps } : {}),
            references: referencesForRun(null),
            audio: state.currentVideoSettings.audio !== false,
            overridePrompt: state.image2videoOverridePrompt || null,
            replacements: state.image2videoReplacements,
          },
        } : {}),
      }),
    }))
    .then(parseJsonResponse)
    .then(data => {
      if (data.error) throw new Error(data.error);

      // The server is now the sole writer of this session file — suppress the
      // client's own auto-save for its duration (see scheduleRecordSave).
      state.liveRunSession = state.recordingName;
      attachSequenceRunStream(data.job_id, statusBubble, cancelBtn, {
        onDone: () => resolve(true),
        onFail: () => resolve(false),
      });
    })
    .catch(err => {
      if (cancelBtn.parentNode) cancelBtn.remove();
      statusBubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
      resolve(false);
    });
  });
}

// The /face-detail-auto block a server-driven run carries: the pass runs per still on
// the job thread, deriving each prompt there (prompt_builders.py).
function autoFaceDetailPayload() {
  if (!state.autoFaceDetail) return {};
  return {
    autoFaceDetail: {
      workflow: state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW,
      prompt: state.lastFaceDetailPrompt || null,
      replacements: state.faceDetailReplacements,
      denoise: state.currentDenoise.face,
    },
  };
}

// ---------------------------------------------------------------------------
// runBatchJob — a list of generation steps run server-side over SSE
// ---------------------------------------------------------------------------
// The commands that used to loop here (/iterations, /multi-prompt,
// /t2i-workflow-iterate, /i2v <N>, /face-detail <N>, /face-detail-session, and a plain
// prompt under /face-detail-auto) build `steps` and post them once to /api/batch-run.
// The server runs them in order and records each result into the session, so the chain
// survives the tab closing; this tab renders it exactly like a sequence run.
//
// Each step is {kind: 't2i'|'t2v'|'i2v'|'face-detail', prompt, …} (see
// app._parse_batch_run). Settings are snapshotted now, per kind. Resolves true when the
// batch completes, false on cancel/error — so a macro awaiting a command waits for it.
function runBatchJob(steps) {
  if (!steps.length) return Promise.resolve(false);
  state.iterationsFromSequence = false;
  sendBtn.disabled = true;
  const vs = state.currentVideoSettings;
  // /getseed pins the batch's first t2i/t2v/i2v step, and is consumed once accepted.
  const seedToUse = state.reuseSeed != null ? state.reuseSeed : null;
  return new Promise(resolve => {
    const statusBubble = addMessage('bot', `
      <div class="status-text">Starting ${steps.length} step(s)…</div>
      <div class="dots"><span></span><span></span><span></span></div>
    `);
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'cancel-btn';
    cancelBtn.title = 'Cancel this run';
    cancelBtn.textContent = '✕';
    cancelBtn.disabled = true;
    statusBubble.appendChild(cancelBtn);

    flushRecordSave().then(() => fetch('/api/batch-run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordingName: state.recordingName,
        steps,
        settings: {
          server: state.currentServer ? state.currentServer.address : null,
          server_os: state.currentServer ? state.currentServer.os : null,
          t2i: {
            workflow: state.currentWorkflow,
            width: state.currentResolution ? state.currentResolution.width : null,
            height: state.currentResolution ? state.currentResolution.height : null,
            steps: state.currentGenerationSteps,
            extraPrompt: state.extraPrompt,
          },
          video: {
            i2vWorkflow: state.currentImage2VideoWorkflow || DEFAULT_IMAGE2VIDEO_WORKFLOW,
            t2vWorkflow: state.currentText2VideoWorkflow || DEFAULT_TEXT2VIDEO_WORKFLOW,
            duration: vs.duration, frames: vs.frames, fps: vs.fps,
            video_width: vs.width, video_height: vs.height,
            video_opts: videoOptsPayload(vs),
            ...(state.currentVideoSteps !== null ? { steps: state.currentVideoSteps } : {}),
            // Slot 1 is dropped server-side for an i2v step whose source it is, as
            // referencesForRun(image) does for a single run.
            references: referencesForRun(null),
          },
          face: {
            workflow: state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW,
            denoise: state.currentDenoise.face,
          },
        },
        ...autoFaceDetailPayload(),
        ...(seedToUse != null ? { seed: seedToUse } : {}),
      }),
    }))
    .then(parseJsonResponse)
    .then(data => {
      if (data.error) throw new Error(data.error);
      if (seedToUse != null && state.reuseSeed === seedToUse) state.reuseSeed = null;
      // The server is now the sole writer of this session file (see scheduleRecordSave).
      state.liveRunSession = state.recordingName;
      attachSequenceRunStream(data.job_id, statusBubble, cancelBtn, {
        onDone: () => { sendBtn.disabled = false; resolve(true); },
        onFail: () => { sendBtn.disabled = false; resolve(false); },
      });
    })
    .catch(err => {
      if (cancelBtn.parentNode) cancelBtn.remove();
      statusBubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
      sendBtn.disabled = false;
      resolve(false);
    });
  });
}

// Looks for a still-running server-side sequence run recording into
// `recordingName` (via /api/jobs) and, if found, rejoins its SSE stream so a
// /session-load into a session another tab/session left running keeps updating
// live instead of going stale until the run finishes. See attachSequenceRunStream
// for how already-persisted images are deduped against the just-restored session.
function reattachLiveSequenceRun(recordingName) {
  if (!recordingName) return;
  fetch('/api/jobs')
    .then(r => r.json())
    .then(jobsList => {
      if (!Array.isArray(jobsList)) return;
      const job = jobsList.find(j =>
        isLiveRunKind(j.kind)
        && (j.status === 'pending' || j.status === 'running')
        && j.recording_name === recordingName
      );
      if (!job) return;

      state.liveRunSession = recordingName;
      const statusBubble = addMessage('bot', `
        <div class="status-text">Reattached to a run still in progress…</div>
        <div class="dots"><span></span><span></span><span></span></div>
      `);
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'cancel-btn';
      cancelBtn.title = 'Cancel this run';
      cancelBtn.textContent = '✕';
      cancelBtn.disabled = true;
      statusBubble.appendChild(cancelBtn);
      attachSequenceRunStream(job.job_id, statusBubble, cancelBtn, { replay: true });
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// runGeneration — the core generation loop
// ---------------------------------------------------------------------------

function runGeneration(raw, label, workflowOverride, opts = {}) {
  return new Promise(resolve => {
  const face = opts.face || null;
  const faceMulti = opts.faceMulti || null;
  const upscale = opts.upscale || null;
  const image2image = opts.image2image || null;
  const image2video = opts.image2video || null;
  const text2video = opts.text2video || null;
  const inpaint = opts.inpaint || null;
  const removal = opts.removal || null;
  const videoMeta = opts.videoMeta || null;
  const replaceWrap = opts.replaceWrap || null;
  const sliderReplace = opts.sliderReplace || null;
  const superTileReplace = opts.superTileReplace || null;
  // {anchor, onResult(oldUrl, newUrl)}: hand a single result back to the caller to
  // compare wherever it likes (the /character-sheet table) instead of in the chat.
  const compareInPlace = opts.compareInPlace || null;
  const preserveMtimeFrom = opts.preserveMtimeFrom || null;
  const stepsOverride = opts.stepsOverride != null ? opts.stepsOverride : null;
  const onResult = typeof opts.onResult === 'function' ? opts.onResult : null;
  const inPlaceWrap = sliderReplace || superTileReplace || replaceWrap || (compareInPlace && compareInPlace.anchor);
  // text2video counts as a "job" despite having no source image: that keeps the
  // still-image params (width/height/steps/extraPrompt) and the auto-face-detail
  // pass off a video run, exactly as for image2video.
  const job = face || faceMulti || upscale || image2image || image2video || text2video || inpaint || removal;
  const endpoint = face ? '/api/face-detail'
                 : faceMulti ? '/api/face-detail-multi'
                 : upscale ? '/api/upscale'
                 : image2image ? '/api/image2image'
                 : image2video ? '/api/image2video'
                 : text2video ? '/api/text2video'
                 : inpaint ? '/api/inpaint'
                 : removal ? '/api/remove'
                 : '/api/generate';
  const botBubble = addMessage('bot', `
    <div class="status-text" id="status-line">Connecting…${label}</div>
    <div class="dots"><span></span><span></span><span></span></div>
    <div class="progress-bar-wrap"><div class="progress-bar"></div></div>
    <div class="progress-caption"></div>
  `, null, { scroll: !(inPlaceWrap && inPlaceWrap.parentNode) });

  const statusLine = botBubble.querySelector('#status-line');
  const dotsEl     = botBubble.querySelector('.dots');
  const barWrap    = botBubble.querySelector('.progress-bar-wrap');
  const captionEl  = botBubble.querySelector('.progress-caption');

  const startTime = Date.now();

  if (inPlaceWrap && inPlaceWrap.parentNode) {
    const srcMessage = inPlaceWrap.closest('.message');
    if (srcMessage) srcMessage.after(botBubble.parentElement);
    inPlaceWrap.scrollIntoView({ block: 'center' });
  }

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'cancel-btn';
  cancelBtn.title = 'Cancel this job';
  cancelBtn.textContent = '✕';
  cancelBtn.disabled = true;
  botBubble.appendChild(cancelBtn);

  const wf = job ? job.workflow : (workflowOverride || state.currentWorkflow);
  const finalPrompt = (!job && state.extraPrompt)
    ? `${raw} ${state.extraPrompt}`.trim()
    : raw;
  // Seed reuse (/getseed) applies only to the three primary generation modes —
  // a plain t2i run (!job), image2video, or text2video — matching what set the
  // remembered seed. It is one-shot: cleared once this request is accepted.
  const primaryGen = !job || image2video || text2video;
  const seedToUse = (primaryGen && state.reuseSeed != null) ? state.reuseSeed : null;
  fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      prompt: finalPrompt,
      ...(state.currentServer ? { server: state.currentServer.address, server_os: state.currentServer.os } : {}),
      ...(wf ? { workflow: wf } : {}),
      ...(!job && state.currentResolution ? { width: state.currentResolution.width, height: state.currentResolution.height } : {}),
      ...(!job && (stepsOverride != null || state.currentGenerationSteps !== null) ? { steps: stepsOverride != null ? stepsOverride : state.currentGenerationSteps } : {}),
      ...(job ? { image: job.image } : {}),
      ...(inpaint ? { mask: inpaint.mask } : {}),
      ...(inpaint && inpaint.drawToken ? { draw_token: inpaint.drawToken } : {}),
      ...(removal ? { mask: removal.mask } : {}),
      ...(face        ? { denoise: face.denoiseOverride != null ? face.denoiseOverride : state.currentDenoise.face } : {}),
      ...(face && face.count ? { count: face.count } : {}),
      ...(faceMulti ? { denoise: faceMulti.denoise, margin: faceMulti.margin, faces: faceMulti.faces } : {}),
      ...(upscale     ? { denoise: upscale.denoiseOverride != null ? upscale.denoiseOverride : state.currentDenoise.upscale } : {}),
      ...(image2image ? { denoise: image2image.denoiseOverride != null ? image2image.denoiseOverride : state.currentDenoise.image2image } : {}),
      ...(image2video || text2video ? { duration: state.currentVideoSettings.duration, frames: state.currentVideoSettings.frames, fps: state.currentVideoSettings.fps, video_width: state.currentVideoSettings.width, video_height: state.currentVideoSettings.height } : {}),
      ...(image2video || text2video ? { video_opts: videoOptsPayload(state.currentVideoSettings) } : {}),
      ...((image2video || text2video) && (stepsOverride != null || state.currentVideoSteps !== null) ? { steps: stepsOverride != null ? stepsOverride : state.currentVideoSteps } : {}),
      ...(image2video && image2video.lastFrame ? { last_frame: image2video.lastFrame } : {}),
      ...(image2video && image2video.references ? { references: image2video.references } : {}),
      ...(text2video && text2video.references ? { references: text2video.references } : {}),
      ...(inpaint ? { denoise: inpaint.denoise != null ? inpaint.denoise : state.currentDenoise.inpaint } : {}),
      ...(preserveMtimeFrom ? { preserve_mtime_from: preserveMtimeFrom } : {}),
      ...(seedToUse != null ? { seed: seedToUse } : {}),
    }),
  })
  .then(r => r.json())
  .then(data => {
    if (data.error) throw new Error(data.error);
    // One-shot: the pinned seed has now been consumed by an accepted request.
    if (seedToUse != null && state.reuseSeed === seedToUse) state.reuseSeed = null;

    cancelBtn.disabled = false;
    cancelBtn.addEventListener('click', () => {
      cancelBtn.disabled = true;
      statusLine.textContent = 'Cancelling…' + label;
      fetch('/api/cancel/' + data.job_id, { method: 'POST' }).catch(() => {});
    });

    const es = new EventSource(`/api/progress/${data.job_id}`);

    es.onmessage = e => {
      const msg = JSON.parse(e.data);

      if (msg.type === 'progress') {
        statusLine.textContent = msg.message + label;
        if (!inPlaceWrap) scrollBottom();

      } else if (msg.type === 'tick') {
        applyProgressTick(barWrap, captionEl, msg);

      } else if (msg.type === 'done') {
        es.close();
        dotsEl.remove();
        barWrap.remove();
        captionEl.remove();
        cancelBtn.remove();
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        statusLine.textContent = `Done — ${msg.images.length} result(s) in ${elapsed}s${label}`;
        // A text2video job has no source image to inherit a prompt from — the
        // typed prompt IS the origin, and without this the video would be stored
        // with an empty one (breaking /do-over, /i2v and the metadata editor).
        const originPrompt = text2video ? (raw || '')
                           : job ? (state.imagePrompts[job.image] || '')
                           : (raw || '');
        const originVideoMeta = videoMeta || (job && !text2video ? state.imageVideoMeta[job.image] : null);
        // What a video was made from, so its ↺ button can re-run it.
        const videoSource = image2video
          ? { kind: 'i2v', prompt: raw || '', image: image2video.image,
              ...(image2video.lastFrame ? { lastFrame: image2video.lastFrame } : {}) }
          : text2video ? { kind: 't2v', prompt: raw || '' } : null;

        if (compareInPlace && msg.images.length === 1) {
          botBubble.parentElement.remove();
          compareInPlace.onResult(job.image, msg.images[0]);
          resolve(true);
          return;
        }

        if (superTileReplace && superTileReplace.parentNode && msg.images.length >= 1) {
          const oldUrl = superTileReplace.querySelector('img').getAttribute('src');
          const results = msg.images.slice();
          // Keep the picked variation in place of the original (inherits its
          // prompt + gallery slot); delete the original and the losers.
          const onPick = (pickedUrl, tileEl) => {
            deleteImageFile(oldUrl).catch(() => {});
            results.forEach(u => { if (u !== pickedUrl) deleteImageFile(u).catch(() => {}); });
            const idx = state.sessionImages.indexOf(oldUrl);
            if (idx !== -1) state.sessionImages.splice(idx, 1, pickedUrl);
            else state.sessionImages.push(pickedUrl);
            delete state.imagePrompts[oldUrl];
            delete state.imageVideoMeta[oldUrl];
            delete state.imageMasks[oldUrl];
            if (originPrompt) state.imagePrompts[pickedUrl] = originPrompt;
            if (originVideoMeta) state.imageVideoMeta[pickedUrl] = originVideoMeta;
            const tmp = document.createElement('div');
            appendChatImage(tmp, pickedUrl);
            tileEl.replaceWith(tmp.firstChild);
          };
          // Reject all N variations and restore the untouched original.
          const onKeepOriginal = tileEl => {
            results.forEach(u => deleteImageFile(u).catch(() => {}));
            const tmp = document.createElement('div');
            appendChatImage(tmp, oldUrl);
            tileEl.replaceWith(tmp.firstChild);
          };
          superTileReplace.replaceWith(buildFaceSuperTiles(oldUrl, results, { onPick, onKeepOriginal }));
          botBubble.parentElement.remove();
          resolve(true);
          return;
        }

        if (sliderReplace && sliderReplace.parentNode && msg.images.length === 1) {
          const oldUrl = sliderReplace.querySelector('img').getAttribute('src');
          const newUrl = msg.images[0];
          const onAccept = sliderEl => {
            deleteImageFile(oldUrl).catch(() => {});
            const idx = state.sessionImages.indexOf(oldUrl);
            if (idx !== -1) state.sessionImages.splice(idx, 1, newUrl);
            else state.sessionImages.push(newUrl);
            delete state.imagePrompts[oldUrl];
            delete state.imageVideoMeta[oldUrl];
            if (originPrompt) state.imagePrompts[newUrl] = originPrompt;
            if (originVideoMeta) state.imageVideoMeta[newUrl] = originVideoMeta;
            delete state.imageMasks[oldUrl];
            if (inpaint && inpaint.maskB64) {
              state.imageMasks[newUrl] = { maskB64: inpaint.maskB64, prompt: inpaint.prompt, denoise: inpaint.denoise };
            }
            if (removal && removal.maskB64) {
              state.imageMasks[newUrl] = { maskB64: removal.maskB64, isRemoval: true };
            }
            const tmp = document.createElement('div');
            appendChatImage(tmp, newUrl);
            sliderEl.replaceWith(tmp.firstChild);
          };
          const onReject = sliderEl => {
            deleteImageFile(newUrl).catch(() => {});
            if (inpaint && inpaint.maskB64) {
              state.imageMasks[oldUrl] = { maskB64: inpaint.maskB64, prompt: inpaint.prompt, denoise: inpaint.denoise };
            }
            if (removal && removal.maskB64) {
              state.imageMasks[oldUrl] = { maskB64: removal.maskB64, isRemoval: true };
            }
            const tmp = document.createElement('div');
            appendChatImage(tmp, oldUrl);
            sliderEl.replaceWith(tmp.firstChild);
          };
          const onComposite = (face || faceMulti) ? (compositeUrl, sliderEl) => {
            deleteImageFile(oldUrl).catch(() => {});
            deleteImageFile(newUrl).catch(() => {});
            const idx = state.sessionImages.indexOf(oldUrl);
            if (idx !== -1) state.sessionImages.splice(idx, 1, compositeUrl);
            else state.sessionImages.push(compositeUrl);
            delete state.imagePrompts[oldUrl];
            delete state.imageMasks[oldUrl];
            delete state.imageVideoMeta[oldUrl];
            if (originPrompt) state.imagePrompts[compositeUrl] = originPrompt;
            if (originVideoMeta) state.imageVideoMeta[compositeUrl] = originVideoMeta;
            const tmp = document.createElement('div');
            appendChatImage(tmp, compositeUrl);
            sliderEl.replaceWith(tmp.firstChild);
          } : null;
          const onBoth = sliderEl => {
            state.sessionImages.push(newUrl);
            if (originPrompt) state.imagePrompts[newUrl] = originPrompt;
            if (originVideoMeta) state.imageVideoMeta[newUrl] = originVideoMeta;
            if (inpaint && inpaint.maskB64) {
              state.imageMasks[newUrl] = { maskB64: inpaint.maskB64, prompt: inpaint.prompt, denoise: inpaint.denoise };
            }
            if (removal && removal.maskB64) {
              state.imageMasks[newUrl] = { maskB64: removal.maskB64, isRemoval: true };
            }
            const tmp = document.createElement('div');
            appendChatImage(tmp, oldUrl);
            sliderEl.replaceWith(tmp.firstChild);
            const newBubble = addMessage('bot', '');
            appendChatImage(newBubble, newUrl);
          };
          sliderReplace.replaceWith(buildComparisonSlider(oldUrl, newUrl, onAccept, onReject, onComposite, onBoth));
          botBubble.parentElement.remove();
          resolve(true);
          return;
        }

        const autoPasses = [];
        msg.images.forEach((url, i) => {
          if (originPrompt) state.imagePrompts[url] = originPrompt;
          if (originVideoMeta) state.imageVideoMeta[url] = originVideoMeta;
          if (videoSource && isVideoUrl(url)) state.videoSources[url] = videoSource;
          if (inpaint && inpaint.maskB64) {
            state.imageMasks[url] = { maskB64: inpaint.maskB64, prompt: inpaint.prompt, denoise: inpaint.denoise };
          }
          if (i === 0 && replaceWrap && replaceWrap.parentNode) {
            // 'video' too: a video's ↺ replaces it in place just as an image's does.
            const oldImg = replaceWrap.querySelector('img, video');
            const oldSrc = oldImg ? oldImg.getAttribute('src') : null;
            if (oldSrc) {
              deleteImageFile(oldSrc).catch(() => {});
              delete state.imagePrompts[oldSrc];
              delete state.imageVideoMeta[oldSrc];
              delete state.videoSources[oldSrc];
            }
            const oldIdx = oldSrc ? state.sessionImages.indexOf(oldSrc) : -1;
            if (oldIdx !== -1) state.sessionImages.splice(oldIdx, 1, url);
            else state.sessionImages.push(url);
            const tmp = document.createElement('div');
            appendChatImage(tmp, url);
            replaceWrap.replaceWith(tmp.firstChild);
          } else {
            state.sessionImages.push(url);
            const wrap = appendChatImage(botBubble, url);
            // Auto face-detail: only for fresh (non-job) still-image generations,
            // and only when a face prompt can be derived (needs a <lora:…> tag).
            // Only macro steps still reach this: a typed prompt with the pass on
            // runs as a server-side batch instead (runBatchJob), which applies the
            // same pass on the job thread.
            if (!job && state.autoFaceDetail && !isVideoUrl(url)) {
              const fp = applyReplacements(
                state.lastFaceDetailPrompt || deriveFaceDetailPrompt(state.imagePrompts[url]),
                state.faceDetailReplacements);
              if (fp) autoPasses.push({ url, wrap, prompt: fp });
            }
          }
        });
        if (replaceWrap && msg.images.length === 1) {
          botBubble.parentElement.remove();
        } else {
          scrollBottom();
        }
        if (onResult) onResult(msg.images.slice());
        if (autoPasses.length) {
          // Run the queued face-detail passes one after another, then resolve —
          // keeps the sendMessage iterations loop sequential and settles this
          // generation's promise only once the detailed images are in place.
          // Re-stamp the status line with the aggregate wall-clock time so the
          // bubble reflects both the generation and the face-detail pass.
          (async () => {
            for (const p of autoPasses) await runAutoFaceDetail(p.prompt, p.url, p.wrap);
            const total = ((Date.now() - startTime) / 1000).toFixed(1);
            statusLine.textContent = `Done — ${msg.images.length} result(s) in ${total}s (incl. face-detail)${label}`;
            resolve(true);
          })();
        } else {
          resolve(true);
        }

      } else if (msg.type === 'cancelled') {
        es.close();
        dotsEl.remove();
        barWrap.remove();
        captionEl.remove();
        cancelBtn.remove();
        statusLine.textContent = 'Cancelled' + label;
        if (!inPlaceWrap) scrollBottom();
        resolve(false);

      } else if (msg.type === 'error') {
        es.close();
        dotsEl.remove();
        barWrap.remove();
        captionEl.remove();
        cancelBtn.remove();
        statusLine.textContent = '';
        botBubble.innerHTML += `<span style="color:var(--danger)">⚠ ${escapeHtml(msg.message)}</span>`;
        if (!inPlaceWrap) scrollBottom();
        resolve(false);
      }
    };

    es.onerror = () => {
      es.close();
      if (dotsEl.parentNode) dotsEl.remove();
      if (barWrap.parentNode) barWrap.remove();
      if (captionEl.parentNode) captionEl.remove();
      cancelBtn.remove();
      botBubble.innerHTML += `<span style="color:var(--danger)">⚠ Connection lost — check server logs.</span>`;
      resolve(false);
    };
  })
  .catch(err => {
    if (dotsEl.parentNode) dotsEl.remove();
    if (barWrap.parentNode) barWrap.remove();
    if (captionEl.parentNode) captionEl.remove();
    cancelBtn.remove();
    statusLine.textContent = '';
    botBubble.innerHTML += `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
    resolve(false);
  });
  });
}

// ---------------------------------------------------------------------------
// Wire up the command handler (after all deps are defined)
// ---------------------------------------------------------------------------

const { handleSlashCommand, runDefaultMacroOnImage, newChat } = makeCommandHandler({
  runGeneration,
  runFaceDetail,
  runUpscale,
  runImage2Image,
  runImage2Video,
  runInpaint,
  runDoOver,
  captureSessionMessages,
  restoreSession,
  updateHeaderStatus,
  compositeVideos,
  runSequenceRunJob,
  runBatchJob,
  detachActiveSequenceRun,
  newTempSessionName,
  appendChatImage,
  charsheetFaceDetail,
});

// Route the header "Sign out" link through /logoff rather than letting it navigate
// straight to GET /logout. Both close the encrypted volumes, but going via the command
// means a refusal ("2 job(s) still running") lands as a chat message the user is
// already looking at, instead of a silent bounce back to the page.
const signOutEl = document.getElementById('sign-out');
if (signOutEl) {
  signOutEl.addEventListener('click', (e) => {
    e.preventDefault();
    handleSlashCommand('/logoff');
  });
}

// Mount the expandable chat sidebar (collapsed by default). It reuses the
// command handler and restoreSession, so it must init after both are defined.
initSidebar({
  newChat,
  restoreSession,
  getRecordingName: () => state.recordingName,
  setRecordingName: (n) => { state.recordingName = n; },
});

// Reclaim the right-click menu over generated images and videos (Save / Copy /
// Copy seed). One delegated listener on document — see mediamenu.js.
initMediaMenu();
