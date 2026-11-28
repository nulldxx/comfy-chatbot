import {
  escapeHtml, parseJsonResponse, expandAliases, applyReplacements, upsertReplacement,
  isVideoUrl, fmtDuration, fmtUptime, clampVideo, recomputeVideo,
  splitWorkflowVariant, joinWorkflowVariant, workflowLabelHtml, expandWorkflowVariants,
  formatFscheckResult, DEFAULT_VIDEO_SETTINGS, VIDEO_LIMITS,
  COMFY_URL_DND_TYPE, VIDEO_OPTIMIZATIONS, BASE_VIDEO_STEPS,
  activeAccelerator, videoOptsPayload, normalizeVideoMeta,
  buildI2vSteps, buildFaceDetailSteps, videoStoryCount, videoClipSeconds,
} from './utils.js';
import { state, DEFAULT_DENOISE, RESOLUTION_PRESETS, VIDEO_RESOLUTION_PRESETS, newReferences, cloneReferences, REFERENCE_MAX_FILES, REFERENCE_TRACK_DEFAULT, countReferenceFiles, referenceSlotCost } from './state.js';
import { messagesEl, sendBtn, addMessage, clearBubble, scrollBottom, deleteImageFile, removeImageFromChat, inputEl } from './dom.js';
import { createSlideshow } from './slideshow.js';
import { renderReviewGrid, renderCompositeGrid, renderSequenceReview } from './grids.js';
import { renderArchiveBrowser } from './archive.js';
import { renderVideoStoryTable, notifyVideoStoryChanged } from './story.js';
import { openCharacterSheet, notifyCharacterSheetChanged } from './charsheet.js';
import { isPrivacyMode, setPrivacyMode } from './privacy.js';
import { renderPromptsEditor } from './prompts.js';

// Fetch the alternate models a workflow offers. `kind` names its directory family
// (see WORKFLOW_KIND_DIRS server-side); a workflow with no alternates — and any failure —
// yields [], so the caller just selects the workflow as it always did.
function fetchWorkflowVariants(kind, wf) {
  if (!kind) return Promise.resolve([]);
  return fetch(`/api/workflow-variants/${encodeURIComponent(kind)}/${wf.split('/').map(encodeURIComponent).join('/')}`)
    .then(r => r.json())
    .then(d => (Array.isArray(d.variants) ? d.variants : []))
    .catch(() => []);
}

// Render the model buttons for one workflow into `container`, calling back with the
// joined "workflow@model" wire name. The first alternate is the template's own default,
// so it is labelled as such and selects the bare name.
function renderVariantButtons(container, wf, variants, current, onPick) {
  const cur = splitWorkflowVariant(current || '');
  const inner = document.createElement('div');
  inner.className = 'sel-list';
  inner.style.marginTop = '0';
  variants.forEach((v, i) => {
    const wire = joinWorkflowVariant(wf, i === 0 ? null : v);
    // The default is stored bare, so it is current when the workflow matches and either
    // no model is pinned or the pinned one is the first alternate.
    const isCur = cur.name === wf && (i === 0 ? (!cur.variant || cur.variant === v) : cur.variant === v);
    const btn = document.createElement('button');
    btn.className = 'sel-btn' + (isCur ? ' current' : '');
    btn.innerHTML = escapeHtml(v)
      + (i === 0 ? ' <span style="color:var(--g-700);font-size:0.85em">(default)</span>' : '')
      + (isCur ? ' <span style="color:var(--neon)">\u2713</span>' : '');
    btn.addEventListener('click', () => onPick(wire));
    inner.appendChild(btn);
  });
  container.innerHTML = '';
  container.appendChild(inner);
}

function renderWorkflowPicker({ url, kind, title, loadingText, failLabel, emptyMsg, current, setMsg, onSelect }) {
  const bubble = addMessage('bot', `<div class="status-text">${loadingText}</div>`).parentElement.querySelector('.bubble');
  const done = wire => {
    onSelect(wire);
    bubble.innerHTML = `${setMsg} <strong style="color:var(--neon)">${workflowLabelHtml(wire)}</strong>`;
  };
  fetch(url).then(r => r.json()).then(workflows => {
    if (!workflows.length && emptyMsg) {
      bubble.innerHTML = emptyMsg;
      return;
    }
    const curName = splitWorkflowVariant(current || '').name;
    let html = `<strong>${title}</strong><div class="sel-list">`;
    workflows.forEach(wf => {
      const isCur = wf === curName;
      html += `<button class="sel-btn${isCur ? ' current' : ''}" data-wf="${escapeHtml(wf)}">
                 ${escapeHtml(wf)}${isCur ? ' <span style="color:var(--neon)">\u2713</span>' : ''}
               </button>`;
    });
    html += '</div>';
    bubble.innerHTML = html;
    bubble.querySelectorAll('.sel-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const wf = btn.dataset.wf;
        // A workflow offering several models drills down one more level; one that
        // doesn't is selected immediately, as before.
        bubble.innerHTML = '<div class="status-text">Loading models\u2026</div>';
        fetchWorkflowVariants(kind, wf).then(variants => {
          if (variants.length < 2) { done(wf); return; }
          bubble.innerHTML = `<strong>Select a model for ${escapeHtml(wf)}:</strong>`;
          const box = document.createElement('div');
          bubble.appendChild(box);
          renderVariantButtons(box, wf, variants, current, done);
          scrollBottom();
        });
      });
    });
    scrollBottom();
  }).catch(() => { bubble.innerHTML = `<span style="color:var(--danger)">Failed to load ${failLabel}.</span>`; });
}

// ---------------------------------------------------------------------------
// /references — reference-asset table (images/video/audio drop targets)
// ---------------------------------------------------------------------------

// Slots in display order. `key`/`index` locate the value in the matching
// state.references array; `kind` gates which media type each row accepts (drop +
// upload); `group` starts a labelled section; `tracks` marks a row whose one clip
// carries two selectable tracks. MiniMax H3 R2V: 9 images, 3 videos, 3 standalone
// audios — capped at REFERENCE_MAX_FILES total.
function buildReferenceSlots() {
  const slots = [];
  const push = (key, kind, count, labeller, noter, group, extra) => {
    for (let i = 0; i < count; i++) {
      slots.push({
        key, index: i, kind,
        label: labeller(i),
        note: noter(i),
        group: i === 0 ? group : undefined,
        ...(extra || {}),
      });
    }
  };
  push('images', 'image', 9,
    i => `Image ${i + 1}`,
    i => i === 0 ? 'LTX identity ref · MiniMax image 1' : `MiniMax image ${i + 1}`,
    'Images (up to 9)');
  push('videos', 'video', 3,
    i => `Video ${i + 1}`,
    () => 'MiniMax R2V — tick the tracks to use',
    'Videos (up to 3 — video / audio tracks)', { tracks: true });
  push('audios', 'audio', 3,
    i => `Audio ${i + 1}`,
    () => 'standalone reference audio',
    'Standalone audio (up to 3)');
  return slots;
}

const REFERENCE_SLOTS = buildReferenceSlots();

function refSlotGet(slot) {
  const r = state.references || (state.references = newReferences());
  const arr = r[slot.key];
  return (Array.isArray(arr) ? arr[slot.index] : null) || null;
}

function refSlotSet(slot, url) {
  const r = state.references || (state.references = newReferences());
  if (!Array.isArray(r[slot.key])) r[slot.key] = [];
  r[slot.key][slot.index] = url;
}

// Track flags for a video row, created on demand (both tracks on by default).
function refTracks(slot) {
  const r = state.references || (state.references = newReferences());
  if (!Array.isArray(r.videoTracks)) r.videoTracks = [];
  if (!r.videoTracks[slot.index]) r.videoTracks[slot.index] = { ...REFERENCE_TRACK_DEFAULT };
  return r.videoTracks[slot.index];
}

// Enable flag for a row, created on demand (on by default). A switched-off row keeps
// its URL and its track ticks but is charged nothing and sent as empty.
function refEnabled(slot) {
  const r = state.references || (state.references = newReferences());
  if (!r.enabled || typeof r.enabled !== 'object') r.enabled = {};
  if (!Array.isArray(r.enabled[slot.key])) r.enabled[slot.key] = [];
  const arr = r.enabled[slot.key];
  if (arr[slot.index] === undefined) arr[slot.index] = true;
  return arr[slot.index];
}

function refEnabledSet(slot, on) {
  refEnabled(slot);                                    // materialise the array
  state.references.enabled[slot.key][slot.index] = on;
}

// Three different edits can change what a row charges against the 12-file cap — filling
// it, ticking a track, switching it on — so they all price the change the same way:
// total, minus what this row costs now, plus what it would cost after. `next` overrides
// any of {url, enabled, tracks}; the rest is read from the row's current state.
function refWouldExceed(slot, next) {
  const url     = 'url'     in next ? next.url     : refSlotGet(slot);
  const enabled = 'enabled' in next ? next.enabled : refEnabled(slot);
  const tracks  = 'tracks'  in next ? next.tracks  : (slot.tracks ? refTracks(slot) : null);
  const now = referenceSlotCost(slot.key, refSlotGet(slot), refEnabled(slot),
                                slot.tracks ? refTracks(slot) : null);
  const after = referenceSlotCost(slot.key, url, enabled, tracks);
  return countReferenceFiles(state.references) - now + after > REFERENCE_MAX_FILES;
}

// Turn one track of a video slot on/off. Returns false if refused by the cap.
function refTrackSet(slot, track, on) {
  const t = refTracks(slot);
  if (refWouldExceed(slot, { tracks: { ...t, [track]: on } })) return false;
  t[track] = on;
  return true;
}

function renderReferencesTable() {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;margin-top:6px';

  const counter = document.createElement('div');
  counter.style.cssText = 'font-size:0.78rem;color:var(--g-400);margin-bottom:2px';
  const refreshCount = () => {
    const n = countReferenceFiles(state.references);
    counter.innerHTML = `<strong style="color:${n >= REFERENCE_MAX_FILES ? 'var(--neon-2)' : 'var(--neon)'}">${n}</strong>` +
      ` / ${REFERENCE_MAX_FILES} reference files used`;
  };
  wrap.appendChild(counter);

  REFERENCE_SLOTS.forEach(slot => {
    if (slot.group) {
      const hdr = document.createElement('div');
      hdr.style.cssText = 'font-size:0.74rem;color:var(--g-600);text-transform:uppercase;letter-spacing:.04em;margin-top:6px';
      hdr.textContent = slot.group;
      wrap.appendChild(hdr);
    }
    wrap.appendChild(buildReferenceRow(slot, refreshCount));
  });

  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:0.78rem;color:var(--g-700);margin-top:6px';
  hint.innerHTML = 'Drag a chat image/video onto a row, or drop a file from your desktop (click a row to browse). ' +
    'Images and videos can also come from the chat; standalone audio must be uploaded. Only <strong>Image 1</strong> ' +
    'is used by LTX face-ID (as the mandatory reference). A reference video counts once per track you tick — using ' +
    `both its video and its audio costs 2 of the ${REFERENCE_MAX_FILES}. Use the switch to park a reference: it keeps ` +
    'the file (and its track ticks) but is not sent and costs nothing, so you can swap sets without re-uploading.';
  wrap.appendChild(hint);

  refreshCount();
  const bubble = addMessage('bot', '<strong>References</strong> <span style="color:var(--g-700)">(image2video / text2video)</span>')
    .parentElement.querySelector('.bubble');
  bubble.appendChild(wrap);
  scrollBottom();
}

function buildReferenceRow(slot, onChange) {
  const notifyChange = () => { if (onChange) onChange(); };
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;align-items:center;gap:10px;font-size:0.85rem;color:var(--g-300)';

  const labelBox = document.createElement('div');
  labelBox.style.cssText = 'min-width:150px;display:flex;flex-direction:column;line-height:1.2';
  labelBox.innerHTML = `<span style="color:var(--g-400)">${escapeHtml(slot.label)}</span>` +
    `<span style="color:var(--g-700);font-size:0.72rem">${escapeHtml(slot.note)}</span>`;

  const zone = document.createElement('div');
  zone.style.cssText = 'flex:1;min-height:52px;border:1px dashed var(--g-800);border-radius:6px;' +
    'display:flex;align-items:center;gap:8px;padding:6px 8px;cursor:pointer;background:var(--g-950);transition:border-color .15s';

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = slot.kind + '/*';
  fileInput.style.display = 'none';

  const clearBtn = document.createElement('button');
  clearBtn.className = 'sel-btn';
  clearBtn.textContent = '✕';
  clearBtn.title = 'Clear this reference';
  clearBtn.style.cssText = 'flex:none;width:28px;padding:2px 0;font-size:0.9rem;line-height:1;color:var(--g-400)';

  // Enable switch: parks a reference without discarding it. Off costs nothing against
  // the 12-file budget and is sent as empty, so it is a real "not using this right now"
  // rather than a dimmed decoration. Meaningless on an empty row, so disabled there.
  const enableWrap = document.createElement('label');
  enableWrap.className = 'ref-switch';
  const enableInput = document.createElement('input');
  enableInput.type = 'checkbox';
  const enableKnob = document.createElement('span');
  enableKnob.className = 'ref-switch-track';
  enableWrap.appendChild(enableInput);
  enableWrap.appendChild(enableKnob);
  enableInput.addEventListener('change', () => {
    if (enableInput.checked && refWouldExceed(slot, { enabled: true })) {
      enableInput.checked = false;
      flashError(`Reference limit reached (${REFERENCE_MAX_FILES} files total)`);
      return;
    }
    refEnabledSet(slot, enableInput.checked);
    render();
    notifyChange();
  });

  // Video rows only: two checkboxes selecting which tracks of the one attached clip
  // are fed to the workflow, plus a caption spelling out what that costs against the
  // 12-file budget. Lives outside `zone` so ticking a box doesn't open the file picker.
  let trackBox = null;
  let trackInputs = null;
  let trackCaption = null;
  if (slot.tracks) {
    trackBox = document.createElement('div');
    trackBox.style.cssText = 'flex:none;display:flex;flex-direction:column;gap:2px;font-size:0.72rem;color:var(--g-400)';
    trackInputs = {};
    ['video', 'audio'].forEach(track => {
      const lbl = document.createElement('label');
      lbl.style.cssText = 'display:flex;align-items:center;gap:4px;cursor:pointer';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.style.cssText = 'margin:0;cursor:pointer';
      cb.addEventListener('change', () => {
        if (!refTrackSet(slot, track, cb.checked)) {
          cb.checked = !cb.checked;
          flashError(`Reference limit reached (${REFERENCE_MAX_FILES} files total)`);
          return;
        }
        syncTracks();
        notifyChange();
      });
      lbl.appendChild(cb);
      lbl.appendChild(document.createTextNode(track === 'video' ? '🎞 video' : '🔊 audio'));
      trackInputs[track] = cb;
      trackBox.appendChild(lbl);
    });
    trackCaption = document.createElement('span');
    trackCaption.style.cssText = 'font-size:0.68rem;color:var(--g-700)';
    trackBox.appendChild(trackCaption);
  }

  // Reflect the enable flag: the switch itself, the row's dimming, and whether the
  // track boxes can be reached at all (an off row feeds nothing, ticks or no ticks).
  function syncEnabled() {
    const url = refSlotGet(slot);
    const on = refEnabled(slot);
    enableInput.checked = on;
    enableInput.disabled = !url;
    enableWrap.title = !url ? 'Nothing to switch off'
      : (on ? 'Switch this reference off (kept, but not used or counted)'
            : 'Switch this reference back on');
    // "off" (switched out) and "inactive" (on, but a video with no track ticked) are
    // different states; off wins the dimming and the caption.
    const off = url && !on;
    labelBox.style.opacity = off ? '0.45' : '1';
    zone.style.opacity = off ? '0.45' : '1';
    return { url, on, off };
  }

  function syncTracks() {
    const { url, on, off } = syncEnabled();
    if (!slot.tracks) return;
    const t = refTracks(slot);
    ['video', 'audio'].forEach(track => {
      trackInputs[track].checked = !!t[track];
      trackInputs[track].disabled = !url || !on;
    });
    const n = (t.video ? 1 : 0) + (t.audio ? 1 : 0);
    const inactive = url && on && n === 0;
    trackCaption.textContent = !url ? '' : (off ? 'off' : (inactive ? 'inactive' : `${n} file${n === 1 ? '' : 's'}`));
    trackCaption.style.color = (off || inactive) ? 'var(--warn)' : 'var(--g-700)';
    if (!off) zone.style.opacity = inactive ? '0.5' : '1';
  }

  function flashMsg(msg, colour) {
    const prev = zone.style.borderColor;
    zone.style.borderColor = colour;
    zone.dataset.msg = msg;
    zone.dataset.msgColour = colour;
    render();
    setTimeout(() => {
      zone.style.borderColor = prev;
      delete zone.dataset.msg;
      delete zone.dataset.msgColour;
      render();
    }, 2500);
  }

  const flashError = msg => flashMsg(msg, 'var(--danger)');
  const flashNote  = msg => flashMsg(msg, 'var(--warn)');

  // render() = the dropzone contents plus the enable switch and, on a video row, the
  // track checkboxes. renderZone has early returns, so those refreshes can't just be
  // appended to it.
  function render() { renderZone(); syncTracks(); }

  function renderZone() {
    const url = refSlotGet(slot);
    zone.innerHTML = '';
    if (zone.dataset.msg) {
      const err = document.createElement('span');
      err.style.cssText = `color:${zone.dataset.msgColour || 'var(--danger)'};font-size:0.78rem`;
      err.textContent = '⚠ ' + zone.dataset.msg;
      zone.appendChild(err);
      clearBtn.style.visibility = url ? 'visible' : 'hidden';
      return;
    }
    if (!url) {
      const ph = document.createElement('span');
      ph.style.cssText = 'color:var(--g-700);font-size:0.78rem';
      ph.textContent = `Drop ${slot.kind} here…`;
      zone.appendChild(ph);
      clearBtn.style.visibility = 'hidden';
      return;
    }
    zone.appendChild(referencePreview(slot.kind, url));
    clearBtn.style.visibility = 'visible';
  }

  // Would setSlot(url) be accepted, and would it have to degrade the clip to fit?
  // Attaching a file is an unambiguous "I want this", so it switches a parked row back
  // on and is priced as enabled. acceptFile asks the same question *before* uploading,
  // which is why this is a predicate rather than logic inlined in setSlot.
  function fitCheck(url) {
    if (!url || !refWouldExceed(slot, { url, enabled: true })) return { ok: true };
    // A fresh video costs 2 (both tracks). With exactly one file left, take it
    // video-only rather than refusing — otherwise the last slot looks broken.
    const tracks = { video: true, audio: false };
    if (slot.tracks && !refWouldExceed(slot, { url, enabled: true, tracks })) {
      return { ok: true, tracks };
    }
    return { ok: false };
  }

  function setSlot(url) {
    const fit = fitCheck(url);
    if (!fit.ok) {
      flashError(`Reference limit reached (${REFERENCE_MAX_FILES} files total)`);
      return false;
    }
    refSlotSet(slot, url);
    if (url) refEnabledSet(slot, true);
    if (fit.tracks) {
      Object.assign(refTracks(slot), fit.tracks);
      flashNote('only 1 slot left — audio track off');
    }
    render();
    notifyChange();
    return true;
  }

  function acceptFile(file) {
    if (!file) return;
    const type = file.type || '';
    if (!type.startsWith(slot.kind + '/')) { flashError(`Expected a ${slot.kind} file`); return; }
    // Check the cap before uploading, so we don't push a file to the server we'd reject.
    if (!fitCheck('pending').ok) {
      flashError(`Reference limit reached (${REFERENCE_MAX_FILES} files total)`);
      return;
    }
    uploadReferenceFile(slot, file, url => setSlot(url), flashError);
  }

  zone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', e => { acceptFile(e.target.files[0]); e.target.value = ''; });

  zone.addEventListener('dragover', e => { e.preventDefault(); zone.style.borderColor = 'var(--neon-2)'; });
  zone.addEventListener('dragleave', () => { zone.style.borderColor = 'var(--g-800)'; });
  zone.addEventListener('drop', e => {
    e.preventDefault();
    zone.style.borderColor = 'var(--g-800)';
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) { acceptFile(files[0]); return; }
    const inAppUrl = e.dataTransfer.getData(COMFY_URL_DND_TYPE);
    if (!inAppUrl) return;
    const isVid = isVideoUrl(inAppUrl);
    if (slot.kind === 'image' && !isVid) { setSlot(inAppUrl); }
    else if (slot.kind === 'video' && isVid) { setSlot(inAppUrl); }
    else flashError(slot.kind === 'audio' ? 'Audio must be uploaded from a file' : `That isn't a ${slot.kind}`);
  });

  clearBtn.addEventListener('click', e => {
    e.stopPropagation();
    refSlotSet(slot, null);
    // An empty slot must never carry hidden state, so both flag sets go back to default.
    refEnabledSet(slot, true);
    if (slot.tracks) Object.assign(refTracks(slot), REFERENCE_TRACK_DEFAULT);
    render();
    notifyChange();
  });

  row.appendChild(labelBox);
  row.appendChild(zone);
  if (trackBox) row.appendChild(trackBox);
  row.appendChild(enableWrap);
  row.appendChild(clearBtn);
  row.appendChild(fileInput);
  render();
  return row;
}

function referencePreview(kind, url) {
  if (kind === 'image') {
    const img = document.createElement('img');
    img.src = url;
    img.style.cssText = 'max-width:56px;max-height:56px;border-radius:4px';
    return img;
  }
  if (kind === 'video') {
    const vid = document.createElement('video');
    vid.src = url;
    vid.muted = true;
    vid.preload = 'metadata';
    vid.style.cssText = 'max-width:80px;max-height:56px;border-radius:4px';
    return vid;
  }
  // audio — a small chip with the filename and a player
  const chip = document.createElement('div');
  chip.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0';
  const name = document.createElement('span');
  name.style.cssText = 'color:var(--g-400);font-size:0.78rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px';
  name.textContent = '🎵 ' + decodeURIComponent(url.split('/').pop());
  const audio = document.createElement('audio');
  audio.src = url;
  audio.controls = true;
  audio.style.cssText = 'height:30px;max-width:180px';
  chip.appendChild(name);
  chip.appendChild(audio);
  return chip;
}

function uploadReferenceFile(slot, file, onDone, onError) {
  const fd = new FormData();
  fd.append('file', file);
  let endpoint;
  if (slot.kind === 'image') {
    endpoint = '/api/import-image';        // images become reusable gallery media
  } else {
    fd.append('kind', slot.kind);
    endpoint = '/api/upload-reference';    // video/audio → persistent reference store
  }
  fetch(endpoint, { method: 'POST', body: fd })
    .then(r => r.json())
    .then(data => {
      if (data.error) throw new Error(data.error);
      onDone(data.url);
    })
    .catch(err => onError(err.message || 'Upload failed'));
}

function showChatSummary() {
  const rows = [];

  const srvName  = state.currentServer ? state.currentServer.name    : DEFAULT_SERVER;
  const srvAddr  = state.currentServer ? state.currentServer.address : DEFAULT_SERVER;
  const srvOs    = state.currentServer ? state.currentServer.os      : DEFAULT_SERVER_OS;
  const srvLabel = state.currentServer
    ? `<span style="color:var(--neon)">${escapeHtml(srvName)}</span> <span style="color:var(--g-700)">(${escapeHtml(srvAddr)}, ${escapeHtml(srvOs)})</span>`
    : `<span style="color:var(--neon)">${escapeHtml(srvName)}</span> <span style="color:var(--g-700)">(default)</span>`;
  rows.push({ label: 'Server', value: srvLabel });

  const wfActive = state.currentWorkflow || DEFAULT_WORKFLOW;
  const wfLabel  = state.currentWorkflow
    ? `<span style="color:var(--neon)">${escapeHtml(wfActive)}</span>`
    : `<span style="color:var(--neon)">${escapeHtml(wfActive)}</span> <span style="color:var(--g-700)">(default)</span>`;
  rows.push({ label: 'Workflow', value: wfLabel });

  const faceWfActive = state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW;
  const faceWfLabel  = faceWfActive
    ? (state.currentFaceWorkflow
        ? `<span style="color:var(--neon)">${escapeHtml(faceWfActive)}</span>`
        : `<span style="color:var(--neon)">${escapeHtml(faceWfActive)}</span> <span style="color:var(--g-700)">(default)</span>`)
    : `<span style="color:var(--g-700)">not set</span>`;
  rows.push({ label: 'Face-detail workflow', value: faceWfLabel });

  const upWfActive = state.currentUpscaleWorkflow || DEFAULT_UPSCALE_WORKFLOW;
  const upWfLabel  = upWfActive
    ? (state.currentUpscaleWorkflow
        ? `<span style="color:var(--neon)">${escapeHtml(upWfActive)}</span>`
        : `<span style="color:var(--neon)">${escapeHtml(upWfActive)}</span> <span style="color:var(--g-700)">(default)</span>`)
    : `<span style="color:var(--g-700)">not set</span>`;
  rows.push({ label: 'Upscale workflow', value: upWfLabel });

  const i2iWfActive = state.currentImage2ImageWorkflow || DEFAULT_IMAGE2IMAGE_WORKFLOW;
  const i2iWfLabel  = i2iWfActive
    ? (state.currentImage2ImageWorkflow
        ? `<span style="color:var(--neon)">${escapeHtml(i2iWfActive)}</span>`
        : `<span style="color:var(--neon)">${escapeHtml(i2iWfActive)}</span> <span style="color:var(--g-700)">(default)</span>`)
    : `<span style="color:var(--g-700)">not set</span>`;
  rows.push({ label: 'Image2image workflow', value: i2iWfLabel });

  const i2vWfActive = state.currentImage2VideoWorkflow || DEFAULT_IMAGE2VIDEO_WORKFLOW;
  const i2vWfLabel  = i2vWfActive
    ? (state.currentImage2VideoWorkflow
        ? `<span style="color:var(--neon)">${escapeHtml(i2vWfActive)}</span>`
        : `<span style="color:var(--neon)">${escapeHtml(i2vWfActive)}</span> <span style="color:var(--g-700)">(default)</span>`)
    : `<span style="color:var(--g-700)">not set</span>`;
  rows.push({ label: 'Image2video workflow', value: i2vWfLabel });

  const t2vWfActive = state.currentText2VideoWorkflow || DEFAULT_TEXT2VIDEO_WORKFLOW;
  const t2vWfLabel  = t2vWfActive
    ? (state.currentText2VideoWorkflow
        ? `<span style="color:var(--neon)">${escapeHtml(t2vWfActive)}</span>`
        : `<span style="color:var(--neon)">${escapeHtml(t2vWfActive)}</span> <span style="color:var(--g-700)">(default)</span>`)
    : `<span style="color:var(--g-700)">not set</span>`;
  rows.push({ label: 'Text2video workflow', value: t2vWfLabel });

  rows.push({
    label: 'Text-to-video mode',
    value: state.t2vMode
      ? `<span style="color:var(--neon)">ON</span> <span style="color:var(--g-700)">— prompts generate video</span>`
      : `<span style="color:var(--g-700)">off</span>`,
  });

  rows.push({
    label: 'Privacy mode',
    value: isPrivacyMode()
      ? `<span style="color:var(--neon)">ON</span> <span style="color:var(--g-700)">— media hidden until hovered (this browser)</span>`
      : `<span style="color:var(--g-700)">off</span>`,
  });

  const inpaintWfActive = state.currentInpaintingWorkflow || DEFAULT_INPAINTING_WORKFLOW;
  const inpaintWfLabel  = inpaintWfActive
    ? (state.currentInpaintingWorkflow
        ? `<span style="color:var(--neon)">${escapeHtml(inpaintWfActive)}</span>`
        : `<span style="color:var(--neon)">${escapeHtml(inpaintWfActive)}</span> <span style="color:var(--g-700)">(default)</span>`)
    : `<span style="color:var(--g-700)">not set</span>`;
  rows.push({ label: 'Inpainting workflow', value: inpaintWfLabel });

  const removalWfActive = state.currentRemovalWorkflow || DEFAULT_REMOVAL_WORKFLOW;
  const removalWfLabel  = removalWfActive
    ? (state.currentRemovalWorkflow
        ? `<span style="color:var(--neon)">${escapeHtml(removalWfActive)}</span>`
        : `<span style="color:var(--neon)">${escapeHtml(removalWfActive)}</span> <span style="color:var(--g-700)">(default)</span>`)
    : `<span style="color:var(--g-700)">not set</span>`;
  rows.push({ label: 'Removal workflow', value: removalWfLabel });

  const resLabel = state.currentResolution
    ? `<span style="color:var(--neon)">${state.currentResolution.width}×${state.currentResolution.height}</span>`
    : `<span style="color:var(--g-700)">workflow default</span>`;
  rows.push({ label: 'Resolution', value: resLabel });

  rows.push({ label: 'Iterations', value: `<span style="color:var(--neon)">${state.iterations}</span>${state.iterations > 1 ? ' per prompt' : ''}` });

  if (state.currentGenerationSteps !== null) {
    rows.push({ label: 'Generation steps', value: `<span style="color:var(--neon)">${state.currentGenerationSteps}</span>` });
  }

  const DENOISE_LABELS = { face: 'Face-detailer', image2image: 'Image2image', inpaint: 'Inpainting', upscale: 'Upscale' };
  const denoiseOverrides = Object.entries(state.currentDenoise)
    .filter(([k, v]) => v !== DEFAULT_DENOISE[k])
    .map(([k, v]) => `${DENOISE_LABELS[k]}: <span style="color:var(--neon)">${v.toFixed(2)}</span>`)
    .join(' · ');
  if (denoiseOverrides) {
    rows.push({ label: 'Denoise overrides', value: denoiseOverrides });
  }

  const vs = state.currentVideoSettings;
  rows.push({
    label: 'Video settings',
    value: `<span style="color:var(--neon)">${fmtDuration(vs.duration)}s</span> · ` +
           `<span style="color:var(--neon)">${vs.frames}</span> frames · ` +
           `<span style="color:var(--neon)">${vs.fps}</span> fps · ` +
           `<span style="color:var(--neon)">${vs.width}×${vs.height}</span> · ` +
           `audio <span style="color:var(--neon)">${vs.audio !== false ? 'on' : 'off'}</span> ` +
           `<span style="color:var(--g-700)">(🔒 ${state.videoLock})</span>` +
           (state.currentVideoSteps !== null ? ` · steps <span style="color:var(--neon)">${state.currentVideoSteps}</span>` : ''),
  });
  // Read through the wire payload rather than the raw flags, so a pre-upgrade session
  // (where the absent 8-step flags read as on beside an explicit turbo) is summarised
  // as the single accelerator that will actually be used.
  const optsWire = videoOptsPayload(vs);
  const optsOn = VIDEO_OPTIMIZATIONS.filter(o => optsWire[o.key]);
  rows.push({
    label: 'Video optimisations',
    value: optsOn.length
      ? `<span style="color:var(--neon)">${optsOn.map(o => escapeHtml(o.label)).join('</span> · <span style="color:var(--neon)">')}</span>` +
        (optsOn.length < VIDEO_OPTIMIZATIONS.length
          ? ` <span style="color:var(--g-700)">(${VIDEO_OPTIMIZATIONS.length - optsOn.length} off)</span>` : '')
      : '<span style="color:var(--g-700)">all off</span>',
  });

  if (state.autoFaceDetail) {
    rows.push({ label: 'Auto face-detail', value: '<span style="color:var(--ok)">on</span>' });
  }

  if (state.autoVideoSequence) {
    rows.push({ label: 'Auto video-sequence', value: '<span style="color:var(--ok)">on</span> <span style="color:var(--g-700)">— every /video-sequence shot becomes a video</span>' });
  }

  if (state.videoStoryAuto) {
    rows.push({ label: 'Auto video-story', value: '<span style="color:var(--ok)">on</span> <span style="color:var(--g-700)">— ⏭ is pressed automatically while story shots remain</span>' });
  }

  if (state.lastFaceDetailPrompt) {
    rows.push({ label: 'Face-detail prompt', value: `<code>${escapeHtml(state.lastFaceDetailPrompt)}</code>` });
  }

  const multiFaces = state.faceMultiPrompts
    .map((p, i) => p ? `${i + 1}: <code>${escapeHtml(p)}</code>` : null)
    .filter(Boolean);
  if (multiFaces.length || state.faceMultiMargin !== 20) {
    rows.push({ label: 'Multi-face prompts', value: `${multiFaces.join(' · ') || '—'} <span style="color:var(--g-700)">(margin ${state.faceMultiMargin}px)</span>` });
  }

  // The metadata editor's Clone button pastes this; showing it makes the clone source
  // visible without opening the dialog.
  if (state.lastVideoMeta) {
    const m = state.lastVideoMeta;
    const vm = normalizeVideoMeta(m, m.prompt);
    const parts = [m.prompt, vm.description, vm.soundscape, vm.music].map(v => `<code>${escapeHtml(v || '—')}</code>`);
    rows.push({ label: 'Last video metadata', value: `prompt ${parts[0]} · description ${parts[1]} · soundscape ${parts[2]} · music ${parts[3]}` });
  }

  if (state.faceDetailReplacements.length) {
    const list = state.faceDetailReplacements
      .map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`)
      .join(', ');
    rows.push({ label: `Face-detail replacements (${state.faceDetailReplacements.length})`, value: list });
  }

  if (state.lastInpaintingPrompt) {
    rows.push({ label: 'Inpainting prompt', value: `<code>${escapeHtml(state.lastInpaintingPrompt)}</code>` });
  }

  if (state.extraPrompt) {
    rows.push({ label: 'Extra generation prompt', value: `<code>${escapeHtml(state.extraPrompt)}</code>` });
  }

  if (state.sequenceReplacements.length) {
    const list = state.sequenceReplacements
      .map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`)
      .join(', ');
    rows.push({ label: `Sequence replacements (${state.sequenceReplacements.length})`, value: list });
  }

  if (state.image2imageReplacements.length) {
    const list = state.image2imageReplacements
      .map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`)
      .join(', ');
    rows.push({ label: `Image2image replacements (${state.image2imageReplacements.length})`, value: list });
  }

  if (state.image2imageOverridePrompt) {
    rows.push({ label: 'Image2image override prompt', value: `<code>${escapeHtml(state.image2imageOverridePrompt)}</code>` });
  }

  if (state.image2videoReplacements.length) {
    const list = state.image2videoReplacements
      .map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`)
      .join(', ');
    rows.push({ label: `Image2video replacements (${state.image2videoReplacements.length})`, value: list });
  }

  if (state.image2videoOverridePrompt) {
    rows.push({ label: 'Image2video override prompt', value: `<code>${escapeHtml(state.image2videoOverridePrompt)}</code>` });
  }

  const aliasKeys = Object.keys(state.ALIASES).sort();
  if (aliasKeys.length) {
    const preview = aliasKeys.slice(0, 3).map(k => `<code>${escapeHtml(k)}</code>`).join(', ');
    const more = aliasKeys.length > 3 ? ` <span style="color:var(--g-700)">+${aliasKeys.length - 3} more</span>` : '';
    rows.push({ label: `Aliases (${aliasKeys.length})`, value: `${preview}${more} — <code>/alias-list</code> to see all` });
  }

  const macroKeys = Object.keys(state.MACROS).sort();
  if (macroKeys.length) {
    const preview = macroKeys.slice(0, 3).map(k => `<code>#${escapeHtml(k)}</code>`).join(', ');
    const more = macroKeys.length > 3 ? ` <span style="color:var(--g-700)">+${macroKeys.length - 3} more</span>` : '';
    rows.push({ label: `Macros (${macroKeys.length})`, value: `${preview}${more} — <code>/macro-list</code> to see all` });
  }

  rows.push({ label: 'Session images', value: `<span style="color:var(--neon)">${state.sessionImages.length}</span>` });

  const rowsHtml = rows
    .map(r => `<div style="font-size:0.85rem;color:var(--g-400)"><strong style="color:var(--g-300)">${r.label}:</strong> ${r.value}</div>`)
    .join('');
  addMessage('bot', `<strong>Session summary</strong><div class="sel-list" style="margin-top:10px;gap:4px">${rowsHtml}</div>`);
  scrollBottom();
}

// ---------------------------------------------------------------------------
// /jobs — server-side generation job tracker
// ---------------------------------------------------------------------------
//
// Generation threads run independently of the SSE connection that streams their
// progress; if the browser disconnects (phone loses signal, tab closed) the
// thread keeps running and writes the asset into IMAGES_DIR, but the user has
// no obvious way to find it later. /jobs hits GET /api/jobs (last 10 ComfyUI
// jobs newest-first) and renders a card for each with status, asset preview,
// and buttons to cancel/dismiss the job or pull a completed asset back into
// the current chat as a normal bot message.

const JOB_STATUS_LABELS = {
  pending:   { label: 'Queued',      color: 'var(--g-400)' },
  running:   { label: 'In progress', color: 'var(--info)' },
  done:      { label: 'Done',        color: 'var(--ok)' },
  error:     { label: 'Failed',      color: 'var(--danger)' },
  cancelled: { label: 'Cancelled',   color: 'var(--g-400)' },
};

function _fmtRelative(ts) {
  if (!ts) return '';
  const diff = (Date.now() / 1000) - ts;
  if (diff < 60) return `${Math.max(0, Math.round(diff))}s ago`;
  if (diff < 3600) return `${Math.round(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)}h ago`;
  return `${Math.round(diff / 86400)}d ago`;
}

function _isJobActive(job) {
  return job.status === 'pending' || job.status === 'running';
}

function renderJobsGrid(bubble, deps) {
  let refreshTimer = null;

  function stopAutoRefresh() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  }

  function scheduleAutoRefresh(jobs) {
    stopAutoRefresh();
    if (jobs.some(_isJobActive)) {
      refreshTimer = setTimeout(load, 5000);
    }
  }

  function load() {
    fetch('/api/jobs')
      .then(r => r.json())
      .then(jobs => {
        if (!Array.isArray(jobs)) throw new Error('Unexpected response');
        if (!jobs.length) {
          bubble.innerHTML = 'No tracked jobs — generate something first!';
          return;
        }
        bubble.innerHTML = '';
        const grid = document.createElement('div');
        grid.className = 'jobs-grid';
        jobs.forEach(job => grid.appendChild(buildJobCard(job)));
        bubble.appendChild(grid);
        scheduleAutoRefresh(jobs);
        scrollBottom();
      })
      .catch(err => {
        stopAutoRefresh();
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ Failed to load jobs: ${escapeHtml(err.message || err)}</span>`;
      });
  }

  function buildJobCard(job) {
    const card = document.createElement('div');
    card.className = 'job-card';

    const statusInfo = JOB_STATUS_LABELS[job.status] || { label: job.status, color: 'var(--g-400)' };
    const headerHtml = `
      <div class="job-card-header">
        <span class="job-status-badge" style="background:color-mix(in srgb, ${statusInfo.color} 12%, transparent);color:${statusInfo.color};border:1px solid color-mix(in srgb, ${statusInfo.color} 33%, transparent)">
          ${escapeHtml(statusInfo.label)}
        </span>
        <span class="job-card-kind" style="color:var(--g-400);font-size:0.78rem">${escapeHtml(job.kind || '')}</span>
        <span class="job-card-time" style="color:var(--g-700);font-size:0.75rem;margin-left:auto">${escapeHtml(_fmtRelative(job.started_at))}</span>
      </div>
    `;

    let previewHtml = '';
    const firstAsset = (job.assets || [])[0];
    if (firstAsset) {
      if (isVideoUrl(firstAsset)) {
        previewHtml = `<video class="job-card-preview" src="${escapeHtml(firstAsset)}" muted preload="metadata" playsinline></video>`;
      } else {
        previewHtml = `<img class="job-card-preview" src="${escapeHtml(firstAsset)}" alt="">`;
      }
    } else {
      previewHtml = `<div class="job-card-preview job-card-preview-empty"><div class="dots"><span></span><span></span><span></span></div></div>`;
    }

    const promptText = (job.summary || job.prompt || '(no prompt)');
    const truncated = promptText.length > 120 ? promptText.slice(0, 117) + '…' : promptText;
    const assetsHtml = (job.assets || []).length
      ? `<div class="job-card-assets">${(job.assets || []).map(a => `<code>${escapeHtml(a)}</code>`).join('<br>')}</div>`
      : '';
    const errorHtml = job.error
      ? `<div class="job-card-error" style="color:var(--danger);font-size:0.78rem;margin-top:4px">⚠ ${escapeHtml(job.error)}</div>`
      : '';

    card.innerHTML = `
      ${headerHtml}
      ${previewHtml}
      <div class="job-card-summary" style="font-size:0.82rem;color:var(--g-300);margin-top:6px">${escapeHtml(truncated)}</div>
      ${assetsHtml}
      ${errorHtml}
      <div class="job-card-actions" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px"></div>
    `;

    const actions = card.querySelector('.job-card-actions');

    if (_isJobActive(job)) {
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'sel-btn';
      cancelBtn.textContent = '✕ Cancel';
      cancelBtn.addEventListener('click', () => {
        cancelBtn.disabled = true;
        fetch('/api/cancel/' + encodeURIComponent(job.job_id), { method: 'POST' })
          .finally(() => setTimeout(load, 500));
      });
      actions.appendChild(cancelBtn);
    } else {
      const dismissBtn = document.createElement('button');
      dismissBtn.className = 'sel-btn';
      dismissBtn.textContent = '✕ Dismiss';
      dismissBtn.title = 'Remove from this list (does not delete the asset)';
      dismissBtn.addEventListener('click', () => {
        dismissBtn.disabled = true;
        fetch('/api/jobs/' + encodeURIComponent(job.job_id), { method: 'DELETE' })
          .finally(load);
      });
      actions.appendChild(dismissBtn);
    }

    if (job.status === 'done' && (job.assets || []).length) {
      const pullBtn = document.createElement('button');
      pullBtn.className = 'sel-btn';
      pullBtn.textContent = '⬇ Pull into chat';
      pullBtn.title = 'Insert the asset(s) as a new bot message in this chat';
      pullBtn.addEventListener('click', () => {
        pullBtn.disabled = true;
        pullAssetsIntoChat(job, deps);
      });
      actions.appendChild(pullBtn);
    }

    return card;
  }

  function pullAssetsIntoChat(job, deps) {
    const promptLine = job.prompt
      ? `<div style="color:var(--g-400);font-size:0.85rem;margin-bottom:6px">From job: <code>${escapeHtml(job.summary || job.prompt)}</code></div>`
      : '';
    const wrap = addMessage('bot', promptLine || '<div style="color:var(--g-400);font-size:0.85rem;margin-bottom:6px">Pulled in from /jobs</div>');
    (job.assets || []).forEach(url => {
      if (job.prompt) state.imagePrompts[url] = job.prompt;
      // Avoid double-adding if the user is pulling the same asset twice.
      if (state.sessionImages.indexOf(url) === -1) {
        state.sessionImages.push(url);
      }
      if (typeof deps.appendChatImage === 'function') {
        deps.appendChatImage(wrap, url);
      }
    });
    scrollBottom();
  }

  load();
}

// ---------------------------------------------------------------------------
// /server-status — ComfyUI + ComfyTray health, with remote start/stop
// ---------------------------------------------------------------------------
//
// Two independent readings per catalogue server, because not every server is
// managed by ComfyTray (see server_status.py):
//
//   * ComfyUI itself, probed directly — the one that decides whether a
//     generation would work right now, and answerable for every server.
//   * ComfyTray, probed on the same host at COMFY_TRAY_PORT. Present, so we can
//     offer Start/Stop; absent, so the server is "unmanaged" and gets none.
//
// The panel is also a superset of /server: each row can make its server the
// active one, so you can see a box is up and switch to it in one place.

const SRV_UP    = 'var(--ok)';
const SRV_DOWN  = 'var(--g-400)';
const SRV_ERR   = 'var(--danger)';

// How long to keep re-polling after a Start or Stop before giving up on the
// state ever settling. ComfyTray's start returns as soon as the process is
// spawned, so ComfyUI is not listening for some seconds afterwards; a cold
// start with models to load can take the best part of a minute.
const SRV_SETTLE_POLL_MS = 5000;
const SRV_SETTLE_MAX_MS  = 150000;

function srvDot(color) {
  return `<span class="srv-dot" style="background:${color}"></span>`;
}

// The ComfyUI line: the honest answer to "can I generate on this right now?".
function srvComfyLine(comfy) {
  if (comfy.reachable) {
    const ver = comfy.version ? ` <span style="color:var(--g-700)">v${escapeHtml(comfy.version)}</span>` : '';
    return `${srvDot(SRV_UP)}<span style="color:var(--g-300)">ComfyUI</span> <span style="color:${SRV_UP}">running</span>${ver}`;
  }
  const why = comfy.error ? ` <span style="color:var(--g-700)">(${escapeHtml(comfy.error)})</span>` : '';
  return `${srvDot(SRV_DOWN)}<span style="color:var(--g-300)">ComfyUI</span> <span style="color:${SRV_DOWN}">not responding</span>${why}`;
}

// The ComfyTray line. "No tray" is a normal, un-alarming state — plenty of
// servers are started by hand — so it is grey, not red.
function srvTrayLine(tray, trayPort) {
  if (!tray.reachable) {
    return `${srvDot(SRV_DOWN)}<span style="color:var(--g-300)">ComfyTray</span> ` +
           `<span style="color:${SRV_DOWN}">no tray on :${trayPort} — unmanaged</span>`;
  }
  const bits = [];
  if (tray.pid) bits.push(`pid ${tray.pid}`);
  const up = fmtUptime(tray.uptime_seconds);
  if (up) bits.push(`up ${up}`);
  const detail = bits.length ? ` <span style="color:var(--g-700)">· ${escapeHtml(bits.join(' · '))}</span>` : '';
  const state = tray.running
    ? `<span style="color:${SRV_UP}">ComfyUI running</span>`
    : `<span style="color:${SRV_DOWN}">ComfyUI stopped</span>`;
  return `${srvDot(SRV_UP)}<span style="color:var(--g-300)">ComfyTray</span> <span style="color:${SRV_UP}">up</span> · ${state}${detail}`;
}

function renderServerStatusGrid(bubble, deps) {
  let refreshTimer = null;
  // address -> epoch ms at which we stop waiting for that server to settle.
  const settling = new Map();
  // address -> a one-line note from the last action, shown until it settles.
  const notes = new Map();

  function stopAutoRefresh() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  }

  // A server is "settled" once ComfyUI's real reachability agrees with what the
  // tray says it is doing — which is the whole point of polling: the tray says
  // "running" the instant it spawns the process, minutes before a cold ComfyUI
  // is actually listening.
  function isSettled(server) {
    if (!server.tray.reachable) return true;
    return server.comfy.reachable === !!server.tray.running;
  }

  function scheduleAutoRefresh(servers) {
    stopAutoRefresh();
    const now = Date.now();
    let waiting = false;
    servers.forEach(s => {
      const until = settling.get(s.address);
      if (until === undefined) return;
      if (now > until || isSettled(s)) {
        settling.delete(s.address);
        notes.delete(s.address);
      } else {
        waiting = true;
      }
    });
    if (waiting) refreshTimer = setTimeout(load, SRV_SETTLE_POLL_MS);
  }

  function load() {
    fetch('/api/server-status')
      .then(parseJsonResponse)
      .then(data => {
        // parseJsonResponse hands back the body even on a non-2xx, so the error
        // has to be checked explicitly or a failure reads as "no servers".
        if (data && data.error) throw new Error(data.error);
        const servers = (data && data.servers) || [];
        clearBubble(bubble);
        bubble.appendChild(buildHeader());
        if (!servers.length) {
          const empty = document.createElement('div');
          empty.style.cssText = 'color:var(--g-400);margin-top:6px';
          empty.textContent = 'No servers configured — add one with /server-add.';
          bubble.appendChild(empty);
          return;
        }
        const list = document.createElement('div');
        list.className = 'srv-list';
        servers.forEach(s => list.appendChild(buildCard(s, data.tray_port)));
        bubble.appendChild(list);
        scheduleAutoRefresh(servers);
        scrollBottom();
      })
      .catch(err => {
        stopAutoRefresh();
        clearBubble(bubble);
        bubble.insertAdjacentHTML('beforeend',
          `<span style="color:${SRV_ERR}">⚠ Failed to load server status: ${escapeHtml(err.message || err)}</span>`);
      });
  }

  function buildHeader() {
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:8px';
    head.innerHTML = '<strong>ComfyUI servers</strong>';
    const refresh = document.createElement('button');
    refresh.className = 'sel-btn';
    refresh.style.marginLeft = 'auto';
    refresh.textContent = '↻ Refresh';
    refresh.addEventListener('click', () => { refresh.disabled = true; load(); });
    head.appendChild(refresh);
    return head;
  }

  function buildCard(server, trayPort) {
    const curAddr = state.currentServer ? state.currentServer.address : DEFAULT_SERVER;
    const isCur = server.address === curAddr;

    const card = document.createElement('div');
    card.className = 'srv-card' + (isCur ? ' current' : '');
    card.innerHTML = `
      <div class="srv-card-header">
        <strong style="color:var(--neon)">${escapeHtml(server.name)}</strong>
        <code style="color:var(--g-700);font-size:0.8rem">${escapeHtml(server.address)}</code>
        ${isCur ? '<span style="color:var(--neon);margin-left:auto">✓ current</span>' : ''}
      </div>
      <div class="srv-card-line">${srvComfyLine(server.comfy)}</div>
      <div class="srv-card-line">${srvTrayLine(server.tray, trayPort)}</div>
      <div class="srv-card-actions"></div>
    `;

    const note = notes.get(server.address);
    if (note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'srv-card-note';
      noteEl.innerHTML = note;
      card.querySelector('.srv-card-actions').before(noteEl);
    }

    const actions = card.querySelector('.srv-card-actions');

    // Power buttons exist only where a tray answered — an unmanaged server
    // cannot be driven from here, and offering a dead button would lie.
    if (server.tray.reachable) {
      const action = server.tray.running ? 'stop' : 'start';
      const btn = document.createElement('button');
      btn.className = 'sel-btn';
      btn.textContent = server.tray.running ? '■ Stop ComfyUI' : '▶ Start ComfyUI';
      btn.addEventListener('click', () => {
        btn.disabled = true;
        power(server, action);
      });
      actions.appendChild(btn);
    }

    actions.appendChild(buildAutoPurgeToggle(server));

    if (!isCur) {
      const useBtn = document.createElement('button');
      useBtn.className = 'sel-btn';
      useBtn.textContent = 'Use this server';
      useBtn.title = 'Make this the active server for generations (same as /server)';
      useBtn.addEventListener('click', () => {
        state.currentServer = { address: server.address, os: server.os || 'unix', name: server.name };
        deps.updateHeaderStatus();
        load();
      });
      actions.appendChild(useBtn);
    }

    return card;
  }

  // Per-server idle GPU purge (servers.json auto_purge, absent = on). Saved on
  // change; a failed save puts the box back so it never shows a state the
  // server does not have.
  function buildAutoPurgeToggle(server) {
    const label = document.createElement('label');
    label.className = 'srv-auto-purge';
    label.title = 'Free GPU memory on this server after it has been idle since its last generation';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = server.auto_purge !== false;
    const text = document.createElement('span');
    text.textContent = 'Auto-purge GPU memory';
    const err = document.createElement('span');
    err.className = 'srv-auto-purge-error';
    label.append(box, text, err);

    box.addEventListener('change', () => {
      const enabled = box.checked;
      box.disabled = true;
      err.textContent = '';
      fetch('/api/server-auto-purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server: server.address, enabled }),
      })
        .then(parseJsonResponse)
        .then(data => {
          if (data && data.error) throw new Error(data.error);
          server.auto_purge = enabled;
        })
        .catch(e => {
          box.checked = !enabled;
          err.textContent = `⚠ ${e.message || e}`;
        })
        .finally(() => { box.disabled = false; });
    });
    return label;
  }

  function power(server, action) {
    notes.set(server.address,
      `<span style="color:var(--info)">${action === 'start' ? 'Starting' : 'Stopping'} ComfyUI…</span>`);
    fetch('/api/server-power', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server: server.address, action }),
    })
      .then(parseJsonResponse)
      .then(data => {
        // Same here: a 502 carrying ComfyTray's own message arrives as a resolved
        // promise, so it must be turned into a rejection or it reads as success.
        if (data && data.error) throw new Error(data.error);
        const tray = (data && data.tray) || {};
        // Idempotent by design: "it was already in that state" is a success, and
        // saying so is more use than silently showing the same card again.
        if (tray.changed === false) {
          notes.set(server.address,
            `<span style="color:var(--g-400)">Already ${action === 'start' ? 'running' : 'stopped'}.</span>`);
        } else if (action === 'start') {
          // The tray returns the moment the process is spawned; ComfyUI will not
          // answer for a while yet, so say so rather than look hung.
          notes.set(server.address,
            '<span style="color:var(--info)">Started — waiting for ComfyUI to come up…</span>');
        } else {
          notes.set(server.address, '<span style="color:var(--info)">Stopping…</span>');
        }
        settling.set(server.address, Date.now() + SRV_SETTLE_MAX_MS);
      })
      .catch(err => {
        settling.delete(server.address);
        notes.set(server.address,
          `<span style="color:${SRV_ERR}">⚠ ${escapeHtml(err.message || err)}</span>`);
      })
      .finally(load);
  }

  load();
}

function renderMacroEditor(bubble, name, initialSteps, onCancel) {
  const steps = [...initialSteps];

  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px';

  const title = document.createElement('strong');
  title.innerHTML = `Macro: <code>#${escapeHtml(name)}</code>`;
  wrap.appendChild(title);

  const hint = document.createElement('div');
  hint.style.cssText = 'font-size:0.8rem;color:var(--g-600)';
  hint.innerHTML = 'Each step is a prompt or a /command, run in order when you type <code>#' + escapeHtml(name) + '</code>. Use <code>&lt;PARAM&gt;</code> in any step — it is replaced by the text after the macro name when invoked, e.g. <code>#' + escapeHtml(name) + ' my text</code>.';
  wrap.appendChild(hint);

  const stepsList = document.createElement('div');
  stepsList.className = 'sel-list';
  stepsList.style.cssText = 'gap:4px;margin-top:2px';

  function flushEdits() {
    stepsList.querySelectorAll('textarea.step-edit').forEach((ta, i) => {
      if (i < steps.length) steps[i] = ta.value;
    });
  }

  function autoResize(ta) {
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
  }

  function renderStepsList() {
    stepsList.innerHTML = '';
    if (!steps.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'color:var(--g-700);font-size:0.82rem;padding:4px 0';
      empty.textContent = 'No steps yet — add some below.';
      stepsList.appendChild(empty);
      return;
    }
    steps.forEach((step, i) => {
      const row = document.createElement('div');
      row.className = 'sel-row';
      row.style.alignItems = 'flex-start';

      const num = document.createElement('span');
      num.style.cssText = 'color:var(--g-700);font-size:0.78rem;min-width:18px;flex-shrink:0;padding-top:5px';
      num.textContent = (i + 1) + '.';

      const ta = document.createElement('textarea');
      ta.className = 'step-edit';
      ta.value = step;
      ta.rows = 1;
      ta.style.cssText = 'flex:1;min-width:0;font-size:0.82rem;color:var(--g-300);font-family:monospace;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;padding:3px 6px;resize:none;overflow:hidden';
      ta.addEventListener('input', () => autoResize(ta));
      setTimeout(() => autoResize(ta), 0);

      const removeBtn = document.createElement('button');
      removeBtn.className = 'sel-del-btn';
      removeBtn.innerHTML = '&#128465;&#xFE0E;';
      removeBtn.title = 'Remove step';
      removeBtn.style.cssText = 'flex-shrink:0;margin-top:2px';
      removeBtn.addEventListener('click', () => {
        flushEdits();
        steps.splice(i, 1);
        renderStepsList();
        scrollBottom();
      });

      row.appendChild(num);
      row.appendChild(ta);
      row.appendChild(removeBtn);
      stepsList.appendChild(row);
    });
  }
  renderStepsList();
  wrap.appendChild(stepsList);

  const addRow = document.createElement('div');
  addRow.style.cssText = 'display:flex;gap:6px;align-items:flex-end';

  const stepInput = document.createElement('textarea');
  stepInput.placeholder = 'Type a prompt or /command…';
  stepInput.rows = 2;
  stepInput.style.cssText = 'flex:1;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:4px 6px;font-size:0.82rem;resize:vertical;min-height:40px;font-family:inherit';

  const addBtn = document.createElement('button');
  addBtn.className = 'sel-btn';
  addBtn.textContent = 'Add';
  addBtn.style.cssText = 'flex:none;padding:4px 12px;font-size:0.82rem;align-self:flex-end';

  function addStep() {
    const val = stepInput.value.trim();
    if (!val) return;
    flushEdits();
    steps.push(val);
    stepInput.value = '';
    stepInput.style.height = 'auto';
    renderStepsList();
    scrollBottom();
  }

  addBtn.addEventListener('click', addStep);
  stepInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addStep(); }
  });

  addRow.appendChild(stepInput);
  addRow.appendChild(addBtn);
  wrap.appendChild(addRow);

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px;margin-top:2px';

  const saveBtn = document.createElement('button');
  saveBtn.className = 'sel-btn';
  saveBtn.textContent = 'Save';
  saveBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem';

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'sel-btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem;color:var(--g-400)';

  saveBtn.addEventListener('click', () => {
    flushEdits();
    const pendingStep = stepInput.value.trim();
    if (pendingStep) {
      steps.push(pendingStep);
      stepInput.value = '';
      renderStepsList();
    }
    if (!steps.length) {
      addMessage('bot', '<span style="color:var(--danger)">⚠ A macro needs at least one step.</span>');
      scrollBottom();
      return;
    }
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    fetch('/api/macros', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, steps }),
    })
    .then(parseJsonResponse)
    .then(data => {
      if (data.error) throw new Error(data.error);
      state.MACROS[name] = steps.slice();
      const verb = data.updated ? 'Updated' : 'Created';
      bubble.innerHTML = `${verb} macro <code>#${escapeHtml(name)}</code> — ${steps.length} step(s). Type <code>#${escapeHtml(name)}</code> to run it.`;
      scrollBottom();
    })
    .catch(err => {
      saveBtn.disabled = false;
      cancelBtn.disabled = false;
      addMessage('bot', `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`);
      scrollBottom();
    });
  });

  cancelBtn.addEventListener('click', () => {
    if (onCancel) {
      onCancel();
    } else {
      bubble.innerHTML = 'Macro creation cancelled.';
      scrollBottom();
    }
  });

  btnRow.appendChild(saveBtn);
  btnRow.appendChild(cancelBtn);
  wrap.appendChild(btnRow);

  bubble.appendChild(wrap);
  scrollBottom();
}

export function makeCommandHandler(deps) {
  // Reset all per-tab state and start recording into a fresh temporary chat.
  // This is the logic behind the sidebar's "new chat" button (sidebar.js calls
  // deps.newChat()); it used to also back the removed /chat-new slash command.
  // Defined inside makeCommandHandler so it closes over the `deps` param.
  function newChat() {
    state.history.length = 0;
    state.historyIdx = -1;
    state.savedDraft = '';
    state.sessionImages.length = 0;
    for (const k of Object.keys(state.imagePrompts)) delete state.imagePrompts[k];
    for (const k of Object.keys(state.imageVideoMeta)) delete state.imageVideoMeta[k];
    for (const k of Object.keys(state.videoSources)) delete state.videoSources[k];
    state.lastSequence = null;
    state.videoStory = null;
    document.dispatchEvent(new CustomEvent('video-story-changed'));
    state.characterSheet = null;
    notifyCharacterSheetChanged();
    state.fauxFullscreenEls.clear();
    document.body.style.overflow = '';
    state.currentServer = null;
    state.currentWorkflow = null;
    state.currentFaceWorkflow = null;
    state.currentUpscaleWorkflow = null;
    state.currentImage2ImageWorkflow = null;
    state.currentImage2VideoWorkflow = null;
    state.currentText2VideoWorkflow = null;
    state.t2vMode = false;
    state.currentInpaintingWorkflow = null;
    state.lastFaceDetailPrompt = null;
    state.lastVideoMeta = null;
    state.lastInpaintingPrompt = null;
    state.extraPrompt = null;
    state.currentResolution = { width: 1365, height: 768 };
    state.currentGenerationSteps = null;
    state.currentDenoise = { ...DEFAULT_DENOISE };
    state.currentVideoSettings = { ...DEFAULT_VIDEO_SETTINGS };
    state.videoLock = 'fps';
    state.currentVideoSteps = null;
    // One-shot seed pin (/getseed, or the right-click "Copy seed"): a new chat is a
    // clean slate, and a pin left over from the previous one would silently
    // reproduce its image here. restoreSession clears it for the same reason.
    state.reuseSeed = null;
    state.iterations = 1;
    state.iterationsFromSequence = false;
    state.sequenceReplacements = [];
    state.image2imageReplacements = [];
    state.image2imageOverridePrompt = null;
    state.image2videoReplacements = [];
    state.image2videoOverridePrompt = null;
    state.references = newReferences();
    state.faceDetailReplacements = [];
    state.faceSuperN = 1;
    state.faceMultiPrompts = [null, null, null, null];
    state.faceMultiMargin = 20;
    state.autoFaceDetail = false;
    state.autoVideoSequence = false;
    state.videoStoryAuto = false;
    // Recording is always on: start the new chat recording into a fresh
    // temporary name rather than continuing to append to the previous one.
    // Detach (without cancelling) any sequence run this tab was watching —
    // the server-side job keeps running and appending to its own chat,
    // recoverable later via the sidebar, but this tab stops rendering its
    // events into the fresh chat we're about to build.
    deps.detachActiveSequenceRun();
    state.recordingName = deps.newTempSessionName();
    messagesEl.innerHTML = '';
    deps.updateHeaderStatus();
    addMessage('bot', 'New chat started. Describe the image you\'d like to generate.');
    document.dispatchEvent(new CustomEvent('chats-changed'));
  }

  // Persist the default macro server-side so it survives a reload. Pass null to
  // clear it. Fire-and-forget: the in-memory state.defaultMacro is the source of
  // truth for this session; persistence just makes it stick to the next one.
  function persistDefaultMacro(name) {
    fetch('/api/default-macro', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name || null }),
    }).catch(() => {});
  }

  // /face-detail <N> and /face-detail-session: one server-side batch of face-detail
  // steps. Images with no derivable face prompt are skipped with one warning, where the
  // old promise chain warned once per image.
  function runFaceDetailBatch(images) {
    const { steps, skippedVideos, noPrompt } = buildFaceDetailSteps(images, state);
    if (skippedVideos) {
      addMessage('bot', `Skipping ${skippedVideos} video(s) — face-detail needs a still image.`);
    }
    if (noPrompt) {
      addMessage('bot', `<span style="color:var(--danger)">No LoRA in ${noPrompt === 1 ? 'this image\'s prompt' : `${noPrompt} images' prompts`} — set one with <code>/face-detail-prompt &lt;prompt&gt;</code></span>`);
    }
    return deps.runBatchJob(steps);
  }

  function runDefaultMacroOnImage(url) {
    if (!state.defaultMacro) {
      addMessage('bot', '<span style="color:var(--danger)">⚠ No default macro set — use <code>/macro-set-default</code> to choose one.</span>');
      return Promise.resolve();
    }
    const name = state.defaultMacro;
    const macroSteps = state.MACROS[name];
    if (!macroSteps || !macroSteps.length) {
      state.defaultMacro = null;
      persistDefaultMacro(null);
      addMessage('bot', `<span style="color:var(--danger)">⚠ Default macro <code>#${escapeHtml(name)}</code> no longer exists — use <code>/macro-set-default</code> to choose a new one.</span>`);
      return Promise.resolve();
    }
    if (sendBtn.disabled) return Promise.resolve();
    addMessage('user', `🤖 #${escapeHtml(name)}`, null);
    sendBtn.disabled = true;
    // Slash commands like /i2i and /upscale always operate on the last
    // entry in sessionImages. Move the target URL to the end so they pick the
    // right image instead of whatever was generated most recently.
    const sidx = state.sessionImages.indexOf(url);
    if (sidx !== -1 && sidx !== state.sessionImages.length - 1) {
      state.sessionImages.splice(sidx, 1);
      state.sessionImages.push(url);
    }
    return (async () => {
      for (const rawStep of macroSteps) {
        const step = rawStep.replace(/<PARAM>/gi, url);
        if (step.startsWith('/')) {
          await handleSlashCommand(step);
        } else {
          const prompt = expandAliases(step, state.ALIASES);
          addMessage('user', escapeHtml(prompt), prompt);
          const ok = await deps.runGeneration(prompt, '');
          if (!ok) break;
        }
      }
      sendBtn.disabled = false;
    })();
  }

  // Single source of truth for the /workflows table. Each entry maps a workflow
  // "type" (an operation) to its listing endpoint and the client-side selection
  // it drives. Lives inside makeCommandHandler so set() can call deps.updateHeaderStatus.
  const WORKFLOW_TYPES = [
    { label: 'Text → image',  url: '/api/workflows', kind: 'generation',
      get: () => state.currentWorkflow,            def: () => DEFAULT_WORKFLOW,
      set: wf => { state.currentWorkflow = wf; deps.updateHeaderStatus(); } },
    { label: 'Image → image', url: '/api/image2image-workflows', kind: 'image2image',
      get: () => state.currentImage2ImageWorkflow, def: () => DEFAULT_IMAGE2IMAGE_WORKFLOW,
      set: wf => { state.currentImage2ImageWorkflow = wf; } },
    { label: 'Image → video', url: '/api/image2video-workflows', kind: 'image2video',
      get: () => state.currentImage2VideoWorkflow, def: () => DEFAULT_IMAGE2VIDEO_WORKFLOW,
      set: wf => { state.currentImage2VideoWorkflow = wf; } },
    { label: 'Text → video',  url: '/api/text2video-workflows', kind: 'text2video',
      get: () => state.currentText2VideoWorkflow,  def: () => DEFAULT_TEXT2VIDEO_WORKFLOW,
      set: wf => { state.currentText2VideoWorkflow = wf; deps.updateHeaderStatus(); } },
    { label: 'Face-detail',   url: '/api/facedetailer-workflows', kind: 'facedetailer',
      get: () => state.currentFaceWorkflow,        def: () => DEFAULT_FACE_WORKFLOW,
      set: wf => { state.currentFaceWorkflow = wf; } },
    { label: 'Upscale',       url: '/api/upscaler-workflows', kind: 'upscaler',
      get: () => state.currentUpscaleWorkflow,     def: () => DEFAULT_UPSCALE_WORKFLOW,
      set: wf => { state.currentUpscaleWorkflow = wf; } },
    { label: 'Inpaint',       url: '/api/inpainting-workflows', kind: 'inpainting',
      get: () => state.currentInpaintingWorkflow,  def: () => DEFAULT_INPAINTING_WORKFLOW,
      set: wf => { state.currentInpaintingWorkflow = wf; } },
    { label: 'Removal',       url: '/api/removal-workflows', kind: 'removal',
      get: () => state.currentRemovalWorkflow,     def: () => DEFAULT_REMOVAL_WORKFLOW,
      set: wf => { state.currentRemovalWorkflow = wf; } },
  ];

  // Render the /workflows table: one row per type showing its current selection.
  // Clicking a row expands the available workflows for that type inline; picking
  // one collapses the row and updates its shown value live. Mirrors
  // renderWorkflowPicker's fetch + .sel-btn + current-tick pattern.
  function renderWorkflowsTable() {
    const bubble = addMessage('bot',
      '<strong>Workflow types</strong> <span style="color:var(--g-700);font-size:0.8rem">— click a row to switch</span>')
      .parentElement.querySelector('.bubble');
    const list = document.createElement('div');
    list.className = 'sel-list';
    bubble.appendChild(list);

    const rows = [];

    function valueHtml(t) {
      const cur = t.get();
      const active = cur || t.def();
      if (!active) return '<span style="color:var(--g-700)">not set</span>';
      const suffix = cur ? '' : ' <span style="color:var(--g-700)">(default)</span>';
      return `<span style="color:var(--neon)">${workflowLabelHtml(active)}</span>${suffix}`;
    }

    function collapse(row) {
      row.choices.style.display = 'none';
      row.caret.textContent = '▸';
    }

    function pick(row, wire) {
      row.type.set(wire);
      row.valueEl.innerHTML = valueHtml(row.type);
      collapse(row);
    }

    // Level 3: the models one workflow offers. Reached only when it declares more than
    // one; a "‹ back" button returns to the workflow list without changing the pick.
    function renderVariants(row, wf, variants) {
      row.choices.innerHTML = '';
      const back = document.createElement('button');
      back.className = 'sel-btn';
      back.innerHTML = '<span style="color:var(--g-600)">‹ back</span> '
        + `<strong style="color:var(--g-300)">${escapeHtml(wf)}</strong>`;
      back.addEventListener('click', () => renderChoices(row, row.workflows));
      row.choices.appendChild(back);
      const box = document.createElement('div');
      row.choices.appendChild(box);
      renderVariantButtons(box, wf, variants, row.type.get() || row.type.def(),
                           wire => pick(row, wire));
      scrollBottom();
    }

    function renderChoices(row, workflows) {
      const t = row.type;
      if (!workflows.length) {
        row.choices.innerHTML = '<span style="color:var(--g-400);font-size:0.85rem">No workflows available — add one to the matching workflows folder.</span>';
        return;
      }
      const cur = splitWorkflowVariant(t.get() || t.def() || '').name;
      row.choices.innerHTML = '';
      const inner = document.createElement('div');
      inner.className = 'sel-list';
      inner.style.marginTop = '0';
      workflows.forEach(wf => {
        const isCur = wf === cur;
        const btn = document.createElement('button');
        btn.className = 'sel-btn' + (isCur ? ' current' : '');
        btn.innerHTML = escapeHtml(wf) + (isCur ? ' <span style="color:var(--neon)">✓</span>' : '');
        btn.addEventListener('click', () => {
          // A workflow offering alternate models drills down one more level; one that
          // doesn't is picked outright, as before. Variants are cached per workflow
          // alongside row.workflows so re-opening the row costs no extra fetch.
          const cached = row.variants[wf];
          if (cached) {
            if (cached.length < 2) pick(row, wf);
            else renderVariants(row, wf, cached);
            return;
          }
          btn.innerHTML = escapeHtml(wf) + ' <span style="color:var(--g-600)">…</span>';
          fetchWorkflowVariants(t.kind, wf).then(variants => {
            row.variants[wf] = variants;
            if (variants.length < 2) pick(row, wf);
            else renderVariants(row, wf, variants);
          });
        });
        inner.appendChild(btn);
      });
      row.choices.appendChild(inner);
    }

    function loadChoices(row) {
      row.choices.innerHTML = '<div class="status-text">Loading…</div>';
      fetch(row.type.url).then(r => r.json()).then(workflows => {
        row.workflows = workflows;
        renderChoices(row, workflows);
      }).catch(() => {
        row.choices.innerHTML = '<span style="color:var(--danger)">Failed to load workflows.</span>';
      });
    }

    WORKFLOW_TYPES.forEach(t => {
      const header = document.createElement('button');
      header.className = 'sel-btn';
      header.innerHTML =
        '<span class="wf-caret" style="display:inline-block;width:1em;color:var(--g-600)">▸</span>' +
        `<strong style="color:var(--g-300)">${escapeHtml(t.label)}</strong> ` +
        '<span class="wf-value"></span>';
      const caret = header.querySelector('.wf-caret');
      const valueEl = header.querySelector('.wf-value');
      valueEl.innerHTML = valueHtml(t);

      const choices = document.createElement('div');
      choices.style.display = 'none';
      choices.style.margin = '2px 0 6px 1.4em';

      const row = { type: t, header, caret, valueEl, choices, workflows: null, variants: {} };
      rows.push(row);

      header.addEventListener('click', () => {
        const isOpen = choices.style.display !== 'none';
        rows.forEach(r => { if (r !== row) collapse(r); });
        if (isOpen) { collapse(row); return; }
        choices.style.display = 'block';
        caret.textContent = '▾';
        if (row.workflows) renderChoices(row, row.workflows);
        else loadChoices(row);
      });

      list.appendChild(header);
      list.appendChild(choices);
    });

    scrollBottom();
  }

  // Declarative registry backing the /settings launcher menu. Each item runs an
  // existing command: mode 'run' executes it inline (its own editor/picker
  // renders in a new bubble below); mode 'insert' prefills the input box for
  // commands that take an argument and shouldn't be run bare (/generation-add-prompt
  // bare CLEARS; /iterations bare only prints its value).
  const SETTINGS_MENU = [
    { group: 'Generation', items: [
      { label: 'Image settings (resolution & steps)', cmd: '/image-settings',        mode: 'run'    },
      { label: 'Video settings (duration/fps/res)',   cmd: '/video-settings',        mode: 'run'    },
      { label: 'Denoise defaults',                    cmd: '/denoise',               mode: 'run'    },
      { label: 'Iterations per prompt',               cmd: '/iterations',            mode: 'insert' },
      { label: 'Add-prompt (append to every gen)',    cmd: '/generation-add-prompt', mode: 'insert' },
      { label: 'Text-to-video mode (toggle)',         cmd: '/t2v',                   mode: 'run'    },
      { label: 'Privacy mode (toggle)',               cmd: '/privacy',               mode: 'run'    },
      { label: 'References (images/video/audio)',     cmd: '/references',            mode: 'run'    },
    ]},
    { group: 'Workflows & server', items: [
      { label: 'Workflows (all types)',               cmd: '/workflows',             mode: 'run'    },
      { label: 'ComfyUI server',                      cmd: '/server',                mode: 'run'    },
      { label: 'Server status (start/stop ComfyUI)',  cmd: '/server-status',         mode: 'run'    },
    ]},
    { group: 'Manage settings', items: [
      { label: 'Chat summary (view active settings)', cmd: '/chat-summary',          mode: 'run'    },
      { label: 'Save settings snapshot',              cmd: '/settings-save',         mode: 'run'    },
      { label: 'Restore last snapshot',               cmd: '/settings-restore',      mode: 'run'    },
      { label: 'Backup settings (ZIP)',               cmd: '/settings-backup',       mode: 'run'    },
      { label: 'Change login password',               cmd: '/change-password',       mode: 'run'    },
      { label: 'Lock & sign out',                     cmd: '/logoff',                mode: 'run'    },
    ]},
  ];

  // Render the /settings menu: grouped rows, each a .sel-btn that launches an
  // existing settings command. Mirrors renderWorkflowsTable's bubble + .sel-list
  // house style.
  function renderSettingsMenu() {
    const bubble = addMessage('bot',
      '<strong>Settings</strong> <span style="color:var(--g-700);font-size:0.8rem">— pick one to configure</span>')
      .parentElement.querySelector('.bubble');
    const list = document.createElement('div');
    list.className = 'sel-list';
    SETTINGS_MENU.forEach(section => {
      const h = document.createElement('div');
      h.style.cssText = 'color:var(--g-600);font-size:0.75rem;margin:6px 0 2px;text-transform:uppercase;letter-spacing:0.05em';
      h.textContent = section.group;
      list.appendChild(h);
      section.items.forEach(item => {
        const btn = document.createElement('button');
        btn.className = 'sel-btn';
        btn.innerHTML = `${escapeHtml(item.label)} ` +
          `<span style="color:var(--g-700);font-size:0.8rem">${escapeHtml(item.cmd)}</span>`;
        btn.addEventListener('click', () => {
          if (item.mode === 'insert') { inputEl.value = item.cmd + ' '; inputEl.focus(); }
          else handleSlashCommand(item.cmd);
        });
        list.appendChild(btn);
      });
    });
    bubble.appendChild(list);
    scrollBottom();
  }

  // Render the /change-password inline form: current / new / confirm password
  // fields plus a submit button, posting to /api/change-password. Matches the
  // dark-theme input + .sel-btn house style used by the settings editors.
  function renderChangePasswordForm() {
    const bubble = addMessage('bot',
      '<strong>Change login password</strong> ' +
      '<span style="color:var(--g-700);font-size:0.8rem">— stored securely, survives restarts</span>')
      .parentElement.querySelector('.bubble');

    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:6px;max-width:320px';

    const inputStyle = 'background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;' +
      'color:var(--g-100);padding:4px 6px;font-size:0.85rem';
    const mkField = (labelText, placeholder) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;flex-direction:column;gap:2px';
      const lbl = document.createElement('label');
      lbl.textContent = labelText;
      lbl.style.cssText = 'color:var(--g-400);font-size:0.78rem';
      const inp = document.createElement('input');
      inp.type = 'password';
      inp.autocomplete = 'off';
      inp.placeholder = placeholder;
      inp.style.cssText = inputStyle;
      row.appendChild(lbl); row.appendChild(inp);
      wrap.appendChild(row);
      return inp;
    };

    const currentInp = mkField('Current password', 'current password');
    const newInp     = mkField('New password', 'at least 8 characters');
    const confirmInp = mkField('Confirm new password', 'repeat new password');

    const status = document.createElement('div');
    status.style.cssText = 'font-size:0.8rem;min-height:1.1em';

    const submit = document.createElement('button');
    submit.className = 'sel-btn';
    submit.textContent = 'Update password';
    submit.style.cssText = 'align-self:flex-start;padding:4px 12px';

    const doSubmit = () => {
      const current = currentInp.value;
      const nw = newInp.value;
      const confirm = confirmInp.value;
      if (nw.length < 8) {
        status.style.color = 'var(--danger)';
        status.textContent = 'New password must be at least 8 characters.';
        return;
      }
      if (nw !== confirm) {
        status.style.color = 'var(--danger)';
        status.textContent = 'New password and confirmation do not match.';
        return;
      }
      submit.disabled = true;
      status.style.color = 'var(--g-400)';
      status.textContent = 'Updating…';
      fetch('/api/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current, new: nw, confirm }),
      })
        .then(r => r.json().then(d => ({ ok: r.ok, d })))
        .then(({ ok, d }) => {
          if (ok && d.ok) {
            wrap.remove();
            const ok2 = document.createElement('div');
            ok2.style.cssText = 'color:var(--ok);font-size:0.85rem;margin-top:6px';
            ok2.textContent = '✓ Password changed. It takes effect at your next login.';
            bubble.appendChild(ok2);
            // First time a password is set, the server re-keys the encrypted volumes
            // and returns a one-time recovery passphrase — the ONLY way back into the
            // archive if the password is forgotten. It is never stored server-side, so
            // show it once and tell the user to save it offline.
            if (d.recovery) {
              const rec = document.createElement('div');
              rec.style.cssText = 'margin-top:10px;padding:10px;border:1px solid var(--warn);' +
                'border-radius:6px;background:var(--g-900);max-width:420px';
              const hdr = document.createElement('div');
              hdr.style.cssText = 'color:var(--warn);font-size:0.82rem;font-weight:600;margin-bottom:6px';
              hdr.textContent = '⚠ Recovery key — store this offline now';
              const body = document.createElement('div');
              body.style.cssText = 'color:var(--g-300);font-size:0.78rem;margin-bottom:8px';
              body.textContent = 'This is the only way to recover the encrypted archive if ' +
                'you forget your password. It is shown once and is not stored on the server.';
              const key = document.createElement('code');
              key.style.cssText = 'display:block;user-select:all;word-break:break-all;' +
                'background:var(--g-950);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);' +
                'padding:6px 8px;font-size:0.82rem';
              key.textContent = d.recovery;
              const copy = document.createElement('button');
              copy.className = 'sel-btn';
              copy.textContent = 'Copy';
              copy.style.cssText = 'margin-top:8px;padding:3px 12px';
              copy.addEventListener('click', () => {
                navigator.clipboard.writeText(d.recovery).then(() => {
                  copy.textContent = 'Copied ✓';
                }).catch(() => { copy.textContent = 'Copy failed'; });
              });
              rec.appendChild(hdr); rec.appendChild(body);
              rec.appendChild(key); rec.appendChild(copy);
              bubble.appendChild(rec);
            }
          } else {
            submit.disabled = false;
            status.style.color = 'var(--danger)';
            status.textContent = (d && d.error) || 'Could not change password.';
          }
          scrollBottom();
        })
        .catch(() => {
          submit.disabled = false;
          status.style.color = 'var(--danger)';
          status.textContent = 'Network error — please try again.';
        });
    };

    submit.addEventListener('click', doSubmit);
    confirmInp.addEventListener('keydown', e => { if (e.key === 'Enter') doSubmit(); });

    wrap.appendChild(submit);
    wrap.appendChild(status);
    bubble.appendChild(wrap);
    currentInp.focus();
    scrollBottom();
  }

  function handleSlashCommand(raw) {
    const parts = raw.trim().split(/\s+/);
    const cmd   = parts[0].toLowerCase();

    const gridRunners = {
      runFaceDetail:      deps.runFaceDetail,
      runUpscale:         deps.runUpscale,
      runImage2Image:     deps.runImage2Image,
      runDoOver:          deps.runDoOver,
      runImage2Video:     deps.runImage2Video,
      runInpaint:         deps.runInpaint,
      runDefaultMacro:    runDefaultMacroOnImage,
    };

    if (cmd === '/multi-prompt') {
      const lines = raw.slice('/multi-prompt'.length).split('\n').map(l => l.trim()).filter(Boolean);
      if (!lines.length) {
        addMessage('user', escapeHtml(raw), null);
        addMessage('bot', '<span style="color:var(--danger)">⚠ Paste line-separated prompts after <code>/multi-prompt</code> (use Shift+Enter between lines)</span>');
        return;
      }
      // One server-side batch: each line's shot writes its own user line.
      return deps.runBatchJob(lines.map((prompt, i) => ({
        kind: 't2i', prompt: expandAliases(prompt, state.ALIASES),
        ...(lines.length > 1 ? { label: ` (${i + 1}/${lines.length})` } : {}),
      })));
    }

    if (cmd === '/sequence') {
      const master = expandAliases(raw.slice('/sequence'.length).trim(), state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!master) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a master prompt, e.g. <code>/sequence a woman practising yoga at sunrise</code></span>');
        return;
      }
      const count = state.iterations === 1 ? 15 : state.iterations;
      state.iterationsFromSequence = true;
      sendBtn.disabled = true;
      // The whole run is driven server-side (/api/sequence-run): it expands the
      // master prompt and generates every image, appending each to the recording
      // session so the run survives the browser closing. We just watch it stream.
      return (async () => {
        await deps.runSequenceRunJob(master, count, { video: false });
        sendBtn.disabled = false;
      })();
    }

    if (cmd === '/video-sequence') {
      const master = expandAliases(raw.slice('/video-sequence'.length).trim(), state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!master) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a master prompt, e.g. <code>/video-sequence a woman dancing in the rain</code></span>');
        return;
      }
      const count = state.iterations === 1 ? 15 : state.iterations;
      state.iterationsFromSequence = true;
      sendBtn.disabled = true;
      // Server-driven like /sequence, but Grok also returns per-shot action/audio,
      // stored as videoMeta against each still so it can later become a video.
      return (async () => {
        await deps.runSequenceRunJob(master, count, { video: true });
        sendBtn.disabled = false;
      })();
    }

    if (cmd === '/character-sheet') {
      addMessage('user', escapeHtml(raw), raw);
      openCharacterSheet(deps);
      return;
    }

    if (cmd === '/video-story') {
      const master = expandAliases(raw.slice('/video-story'.length).trim(), state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!master) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a story prompt, e.g. <code>/video-story two friends get lost hiking and find a hidden lake</code></span>');
        return;
      }
      const count = videoStoryCount(state.iterations);
      const clipSeconds = videoClipSeconds(state.currentVideoSettings) || 5;
      const bubble = addMessage('bot', `<div class="status-text">Writing a ${count}-clip story…</div>`);
      return fetch('/api/video-story', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: master, count, clip_seconds: clipSeconds,
          replacements: state.sequenceReplacements,
        }),
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => new Promise((resolve, reject) => {
          if (!ok || data.error || !data.job_id) throw new Error(data.error || 'Could not start the story');
          const es = new EventSource(`/api/progress/${data.job_id}`);
          es.onmessage = e => {
            const msg = JSON.parse(e.data);
            if (msg.type === 'progress') {
              bubble.innerHTML = `<div class="status-text">${escapeHtml(msg.message)}</div>`;
              scrollBottom();
            } else if (msg.type === 'done') {
              es.close();
              resolve(msg);
            } else if (msg.type === 'error') {
              es.close();
              reject(new Error(msg.message || 'unknown error'));
            }
          };
          es.onerror = () => { es.close(); reject(new Error('Lost connection to the story job.')); };
        }))
        .then(msg => {
          state.videoStory = {
            master,
            clipSeconds: Number(msg.clip_seconds) || clipSeconds,
            items: (msg.items || []).map(it => ({
              description: it.description || '', soundscape: it.soundscape || '', music: it.music || 'N/A',
            })),
            cursor: -1,
          };
          renderVideoStoryTable(bubble);
          notifyVideoStoryChanged();
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ Video story failed: ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
    }

    if (cmd === '/video-story-review') {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.videoStory) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ No video story in this chat — use <code>/video-story &lt;prompt&gt;</code> first.</span>');
        return;
      }
      renderVideoStoryTable(addMessage('bot', ''));
      return;
    }

    if (cmd === '/video-story-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.videoStory = null;
      notifyVideoStoryChanged();
      addMessage('bot', 'Video story cleared.');
      return;
    }

    if (cmd === '/video-story-auto') {
      addMessage('user', escapeHtml(raw), raw);
      state.videoStoryAuto = !state.videoStoryAuto;
      addMessage('bot', state.videoStoryAuto
        ? 'Auto video-story <b>on</b> — whenever a video finishes and the <code>/video-story</code> has a shot left after the cursor, ⏭ is pressed for you, so the story runs clip after clip. Press ⏭ on a video (or 🎬 the opening still) to start. Stops at the last row, on a failed or cancelled clip, or when toggled off.'
        : 'Auto video-story <b>off</b> — the current clip finishes, but no further shots start.');
      deps.updateHeaderStatus();
      document.dispatchEvent(new CustomEvent('video-story-changed'));
      return;
    }

    if (cmd === '/video-sequence-auto') {
      addMessage('user', escapeHtml(raw), raw);
      state.autoVideoSequence = true;
      addMessage('bot', 'Auto video-sequence enabled — each <code>/video-sequence</code> shot is now turned into a video as soon as its still is ready, using the current image2video workflow, <code>/video-settings</code> and <code>/references</code>' +
        (state.autoFaceDetail ? ' (after the auto face-detail pass).' : '.'));
      return;
    }

    if (cmd === '/video-sequence-auto-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.autoVideoSequence = false;
      addMessage('bot', 'Auto video-sequence disabled.');
      return;
    }

    if (cmd === '/sequence-review') {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.lastSequence || !state.lastSequence.items.length) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ No sequence has been run yet — use <code>/sequence</code> or <code>/video-sequence</code> first.</span>');
        return;
      }
      const bubble = addMessage('bot', '');
      renderSequenceReview(bubble, state.lastSequence, { runGeneration: deps.runGeneration });
      return;
    }

    if (cmd === '/sequence-replacement-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.sequenceReplacements = [];
      addMessage('bot', 'Sequence replacements cleared.');
      return;
    }

    if (cmd === '/sequence-replacement') {
      addMessage('user', escapeHtml(raw), raw);
      if (!parts[1]) {
        if (!state.sequenceReplacements.length) {
          addMessage('bot', `No sequence replacements set.<br>Usage: <code>/sequence-replacement &lt;from&gt; &lt;to&gt;</code> — the first word is the text to find, the rest is what to replace it with. Matching is case-insensitive and preserves the matched case (<code>bird</code>→<code>dog</code>, <code>Bird</code>→<code>Dog</code>). Applied to every prompt <code>/sequence</code>, <code>/video-sequence</code> and <code>/video-story</code> get back from Grok. Afterwards any repeated <code>&lt;…&gt;</code> tag (e.g. a LoRA tag the replacement added on every match) is kept only at its first occurrence.<br><code>/sequence-replacement-reset</code> removes them all.`);
        } else {
          const list = state.sequenceReplacements.map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`).join('<br>');
          addMessage('bot', `<strong>Sequence replacements:</strong><br>${list}<br><br><code>/sequence-replacement-reset</code> removes them all.`);
        }
        return;
      }
      const from = parts[1];
      const to   = parts.slice(2).join(' ');
      if (!to) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a from and a to value, e.g. <code>/sequence-replacement woman elegant woman in a red dress</code></span>');
        return;
      }
      const prevSeq = upsertReplacement(state.sequenceReplacements, from, to, true);
      addMessage('bot', prevSeq === null
        ? `Replacement added: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>. Applied to every prompt from <code>/sequence</code>.`
        : `Replacement updated: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code> (was <code>${escapeHtml(prevSeq)}</code>). Applied to every prompt from <code>/sequence</code>.`);
      return;
    }

    if (cmd === '/i2i-replacement') {
      addMessage('user', escapeHtml(raw), raw);
      if (!parts[1]) {
        if (!state.image2imageReplacements.length) {
          addMessage('bot', `No image2image replacements set.<br>Usage: <code>/i2i-replacement &lt;from&gt; &lt;to&gt;</code> — the first word is the text to find, the rest is what to replace it with. Applied to the original generation prompt when <code>/i2i</code> is run with no prompt.<br><code>/i2i-replacement-reset</code> removes them all.`);
        } else {
          const list = state.image2imageReplacements.map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`).join('<br>');
          addMessage('bot', `<strong>Image2image replacements:</strong><br>${list}<br><br><code>/i2i-replacement-reset</code> removes them all.`);
        }
        return;
      }
      const from = parts[1];
      const to   = parts.slice(2).join(' ');
      if (!to) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a from and a to value, e.g. <code>/i2i-replacement Dog Cat</code></span>');
        return;
      }
      const prevI2i = upsertReplacement(state.image2imageReplacements, from, to);
      addMessage('bot', prevI2i === null
        ? `Replacement added: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>. Applied to the original generation prompt when <code>/i2i</code> runs with no prompt.`
        : `Replacement updated: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code> (was <code>${escapeHtml(prevI2i)}</code>). Applied to the original generation prompt when <code>/i2i</code> runs with no prompt.`);
      return;
    }

    if (cmd === '/i2i-replacement-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.image2imageReplacements = [];
      addMessage('bot', 'Image2image replacements cleared.');
      return;
    }

    if (cmd === '/face-detail-replacement') {
      addMessage('user', escapeHtml(raw), raw);
      if (!parts[1]) {
        if (!state.faceDetailReplacements.length) {
          addMessage('bot', `No face-detail replacements set.<br>Usage: <code>/face-detail-replacement &lt;from&gt; &lt;to&gt;</code> — the first word is the text to find, the rest is what to replace it with. Applied to each face-detail prompt before it is run.<br><code>/face-detail-replacement-reset</code> removes them all.`);
        } else {
          const list = state.faceDetailReplacements.map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`).join('<br>');
          addMessage('bot', `<strong>Face-detail replacements:</strong><br>${list}<br><br><code>/face-detail-replacement-reset</code> removes them all.`);
        }
        return;
      }
      const from = parts[1];
      const to   = parts.slice(2).join(' ');
      if (!to) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a from and a to value, e.g. <code>/face-detail-replacement Dog Cat</code></span>');
        return;
      }
      const prevFd = upsertReplacement(state.faceDetailReplacements, from, to);
      addMessage('bot', prevFd === null
        ? `Replacement added: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>. Applied to each face-detail prompt before it is run.`
        : `Replacement updated: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code> (was <code>${escapeHtml(prevFd)}</code>). Applied to each face-detail prompt before it is run.`);
      return;
    }

    if (cmd === '/face-detail-replacement-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.faceDetailReplacements = [];
      addMessage('bot', 'Face-detail replacements cleared.');
      return;
    }

    if (cmd === '/face-detail-auto') {
      addMessage('user', escapeHtml(raw), raw);
      state.autoFaceDetail = true;
      addMessage('bot', 'Auto face-detail enabled — a face-detailing pass now runs automatically on each new generation (images with no <code>&lt;lora:…&gt;</code> tag are left as-is).');
      return;
    }

    if (cmd === '/face-detail-auto-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.autoFaceDetail = false;
      addMessage('bot', 'Auto face-detail disabled.');
      return;
    }

    if (cmd === '/i2i-set-prompt') {
      addMessage('user', escapeHtml(raw), raw);
      const override = raw.slice('/i2i-set-prompt'.length).trim();
      if (!override) {
        if (state.image2imageOverridePrompt) {
          addMessage('bot', `Current image2image override prompt: <code>${escapeHtml(state.image2imageOverridePrompt)}</code><br>Usage: <code>/i2i-set-prompt &lt;prompt&gt;</code> — overrides the per-image original prompt when <code>/i2i</code> (or the 🎨 button) runs without its own prompt. <code>/i2i-set-prompt-reset</code> clears it.`);
        } else {
          addMessage('bot', 'No image2image override prompt set.<br>Usage: <code>/i2i-set-prompt &lt;prompt&gt;</code> — overrides the per-image original prompt when <code>/i2i</code> (or the 🎨 button) runs without its own prompt. Useful after a <code>/review</code> when the original prompts aren\'t available.');
        }
        return;
      }
      state.image2imageOverridePrompt = override;
      addMessage('bot', `Image2image override prompt set: <code>${escapeHtml(override)}</code>. It will be used by <code>/i2i</code> and the 🎨 button until cleared with <code>/i2i-set-prompt-reset</code>.`);
      return;
    }

    if (cmd === '/i2i-set-prompt-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.image2imageOverridePrompt = null;
      addMessage('bot', 'Image2image override prompt cleared.');
      return;
    }

    if (cmd === '/i2i-workflow') {
      const wfArg = raw.slice('/i2i-workflow'.length).trim();
      if (wfArg) {
        addMessage('user', escapeHtml(raw), raw);
        state.currentImage2ImageWorkflow = wfArg;
        addMessage('bot', `Image2image workflow set to <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
        return;
      }
      renderWorkflowPicker({
        url: '/api/image2image-workflows', kind: 'image2image',
        title: 'Select an image2image workflow:',
        loadingText: 'Loading image2image workflows…',
        failLabel: 'image2image workflows',
        emptyMsg: 'No image2image workflows available — add one to the <code>image2image/</code> folder.',
        current: state.currentImage2ImageWorkflow || DEFAULT_IMAGE2IMAGE_WORKFLOW,
        setMsg: 'Image2image workflow set to',
        onSelect: wf => { state.currentImage2ImageWorkflow = wf; },
      });
      return;
    }

    if (cmd === '/i2i-workflow-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.currentImage2ImageWorkflow = null;
      addMessage('bot', 'Image2image workflow reset to default.');
      return;
    }

    if (cmd === '/i2v-replacement') {
      addMessage('user', escapeHtml(raw), raw);
      if (!parts[1]) {
        if (!state.image2videoReplacements.length) {
          addMessage('bot', `No image2video replacements set.<br>Usage: <code>/i2v-replacement &lt;from&gt; &lt;to&gt;</code> — the first word is the text to find, the rest is what to replace it with. Applied to the original generation prompt when <code>/i2v</code> is run with no prompt.<br><code>/i2v-replacement-reset</code> removes them all.`);
        } else {
          const list = state.image2videoReplacements.map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`).join('<br>');
          addMessage('bot', `<strong>Image2video replacements:</strong><br>${list}<br><br><code>/i2v-replacement-reset</code> removes them all.`);
        }
        return;
      }
      const from = parts[1];
      const to   = parts.slice(2).join(' ');
      if (!to) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a from and a to value, e.g. <code>/i2v-replacement Dog Cat</code></span>');
        return;
      }
      const prevI2v = upsertReplacement(state.image2videoReplacements, from, to);
      addMessage('bot', prevI2v === null
        ? `Replacement added: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>. Applied to the original generation prompt when <code>/i2v</code> runs with no prompt.`
        : `Replacement updated: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code> (was <code>${escapeHtml(prevI2v)}</code>). Applied to the original generation prompt when <code>/i2v</code> runs with no prompt.`);
      return;
    }

    if (cmd === '/i2v-replacement-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.image2videoReplacements = [];
      addMessage('bot', 'Image2video replacements cleared.');
      return;
    }

    if (cmd === '/i2v-set-prompt') {
      addMessage('user', escapeHtml(raw), raw);
      const override = raw.slice('/i2v-set-prompt'.length).trim();
      if (!override) {
        if (state.image2videoOverridePrompt) {
          addMessage('bot', `Current image2video override prompt: <code>${escapeHtml(state.image2videoOverridePrompt)}</code><br>Usage: <code>/i2v-set-prompt &lt;prompt&gt;</code> — overrides the per-image original prompt when <code>/i2v</code> (or the 🎬 button) runs without its own prompt. <code>/i2v-set-prompt-reset</code> clears it.`);
        } else {
          addMessage('bot', 'No image2video override prompt set.<br>Usage: <code>/i2v-set-prompt &lt;prompt&gt;</code> — overrides the per-image original prompt when <code>/i2v</code> (or the 🎬 button) runs without its own prompt. Useful after a <code>/review</code> when the original prompts aren\'t available.');
        }
        return;
      }
      state.image2videoOverridePrompt = override;
      addMessage('bot', `Image2video override prompt set: <code>${escapeHtml(override)}</code>. It will be used by <code>/i2v</code> and the 🎬 button until cleared with <code>/i2v-set-prompt-reset</code>.`);
      return;
    }

    if (cmd === '/i2v-set-prompt-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.image2videoOverridePrompt = null;
      addMessage('bot', 'Image2video override prompt cleared.');
      return;
    }

    if (cmd === '/references') {
      addMessage('user', escapeHtml(raw), raw);
      renderReferencesTable();
      return;
    }

    if (cmd === '/prompts') {
      addMessage('user', escapeHtml(raw), raw);
      renderPromptsEditor();
      return;
    }

    if (cmd === '/getseed') {
      addMessage('user', escapeHtml(raw), raw);
      fetch('/api/last-seed')
        .then(r => r.json())
        .then(data => {
          if (data.seed == null) {
            addMessage('bot', 'No seed remembered yet — generate an image or video (t2i, i2v or t2v) first, then run <code>/getseed</code>.');
            return;
          }
          state.reuseSeed = data.seed;
          addMessage('bot', `🎲 The next generation (t2i, i2v or t2v) will reuse seed <code>${data.seed}</code>. It reverts to random seeds afterwards.`);
        })
        .catch(() => addMessage('bot', '<span style="color:var(--danger)">⚠ Could not fetch the last seed.</span>'));
      return;
    }

    if (cmd === '/getseed-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.reuseSeed = null;
      addMessage('bot', 'Seed reuse cleared — the next generation uses a fresh random seed.');
      return;
    }

    if (cmd === '/i2v-workflow') {
      const wfArg = raw.slice('/i2v-workflow'.length).trim();
      if (wfArg) {
        addMessage('user', escapeHtml(raw), raw);
        state.currentImage2VideoWorkflow = wfArg;
        addMessage('bot', `Image2video workflow set to <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
        return;
      }
      renderWorkflowPicker({
        url: '/api/image2video-workflows', kind: 'image2video',
        title: 'Select an image2video workflow:',
        loadingText: 'Loading image2video workflows…',
        failLabel: 'image2video workflows',
        emptyMsg: 'No image2video workflows available — add one to the <code>image2video/</code> folder.',
        current: state.currentImage2VideoWorkflow || DEFAULT_IMAGE2VIDEO_WORKFLOW,
        setMsg: 'Image2video workflow set to',
        onSelect: wf => { state.currentImage2VideoWorkflow = wf; },
      });
      return;
    }

    if (cmd === '/i2v-workflow-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.currentImage2VideoWorkflow = null;
      addMessage('bot', 'Image2video workflow reset to default.');
      return;
    }

    if (cmd === '/t2v') {
      addMessage('user', escapeHtml(raw), raw);
      state.t2vMode = !state.t2vMode;
      deps.updateHeaderStatus();
      if (state.t2vMode) {
        const t2vWf = state.currentText2VideoWorkflow || DEFAULT_TEXT2VIDEO_WORKFLOW;
        const vs = state.currentVideoSettings;
        addMessage('bot', `Text-to-video mode <strong style="color:var(--neon)">ON</strong> — prompts now generate video with <strong style="color:var(--neon)">${escapeHtml(t2vWf || 'the first text2video workflow')}</strong> (${vs.frames} frames @ ${vs.fps} fps, ${vs.width}×${vs.height}). Change it with <code>/t2v-workflow</code> or <code>/video-settings</code>; type <code>/t2v</code> again to turn it off.`);
      } else {
        addMessage('bot', 'Text-to-video mode <strong>OFF</strong> — prompts generate images again.');
      }
      return;
    }

    if (cmd === '/privacy') {
      addMessage('user', escapeHtml(raw), raw);
      setPrivacyMode(!isPrivacyMode());
      deps.updateHeaderStatus();
      if (isPrivacyMode()) {
        addMessage('bot', 'Privacy mode <strong style="color:var(--neon)">ON</strong> — images and videos are hidden until you hover over them. Remembered in this browser only; type <code>/privacy</code> again to turn it off.');
      } else {
        addMessage('bot', 'Privacy mode <strong>OFF</strong> — images and videos are shown again.');
      }
      return;
    }

    if (cmd === '/t2v-workflow') {
      const wfArg = raw.slice('/t2v-workflow'.length).trim();
      if (wfArg) {
        addMessage('user', escapeHtml(raw), raw);
        state.currentText2VideoWorkflow = wfArg;
        deps.updateHeaderStatus();
        addMessage('bot', `Text2video workflow set to <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
        return;
      }
      renderWorkflowPicker({
        url: '/api/text2video-workflows', kind: 'text2video',
        title: 'Select a text2video workflow:',
        loadingText: 'Loading text2video workflows…',
        failLabel: 'text2video workflows',
        emptyMsg: 'No text2video workflows available — add one to the <code>text2video/</code> folder.',
        current: state.currentText2VideoWorkflow || DEFAULT_TEXT2VIDEO_WORKFLOW,
        setMsg: 'Text2video workflow set to',
        onSelect: wf => { state.currentText2VideoWorkflow = wf; deps.updateHeaderStatus(); },
      });
      return;
    }

    if (cmd === '/t2v-workflow-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.currentText2VideoWorkflow = null;
      deps.updateHeaderStatus();
      addMessage('bot', 'Text2video workflow reset to default.');
      return;
    }

    if (cmd === '/i2v') {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No image from this session for image2video — generate one first.');
        return;
      }
      const i2vArg = raw.slice('/i2v'.length).trim();
      if (i2vArg !== '' && !/^\d+$/.test(i2vArg)) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ <code>/i2v</code> takes only a number (how many recent images to process). To use a custom prompt, set one with <code>/i2v-set-prompt &lt;prompt&gt;</code> first.</span>');
        return;
      }
      const i2vN = i2vArg !== '' ? parseInt(i2vArg, 10) : 1;
      if (i2vN < 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/i2v</code> or <code>/i2v &lt;N&gt;</code></span>');
        return;
      }
      // Built up front and run as one server-side batch, so the chain survives the tab
      // closing. As before, the chain stops at the first image with no prompt source.
      const { steps: i2vSteps, skippedVideos: i2vVideos, missingPrompt } =
        buildI2vSteps(state.sessionImages.slice(-i2vN), state);
      if (i2vVideos) {
        addMessage('bot', `Skipping ${i2vVideos} video(s) — image2video needs a still image.`);
      }
      if (missingPrompt) {
        addMessage('bot', '<span style="color:var(--danger)">No original prompt for this image — set one with <code>/i2v-set-prompt &lt;prompt&gt;</code></span>'
          + (i2vSteps.length ? ` Running the ${i2vSteps.length} before it.` : ''));
      }
      return deps.runBatchJob(i2vSteps);
    }

    if (cmd === '/inpaint-workflow') {
      const wfArg = raw.slice('/inpaint-workflow'.length).trim();
      if (wfArg) {
        addMessage('user', escapeHtml(raw), raw);
        state.currentInpaintingWorkflow = wfArg;
        addMessage('bot', `Inpainting workflow set to <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
        return;
      }
      renderWorkflowPicker({
        url: '/api/inpainting-workflows', kind: 'inpainting',
        title: 'Select an inpainting workflow:',
        loadingText: 'Loading inpainting workflows…',
        failLabel: 'inpainting workflows',
        emptyMsg: 'No inpainting workflows available — add one to the <code>inpainting/</code> folder.',
        current: state.currentInpaintingWorkflow || DEFAULT_INPAINTING_WORKFLOW,
        setMsg: 'Inpainting workflow set to',
        onSelect: wf => { state.currentInpaintingWorkflow = wf; },
      });
      return;
    }

    if (cmd === '/inpaint-workflow-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.currentInpaintingWorkflow = null;
      addMessage('bot', 'Inpainting workflow reset to default.');
      return;
    }

    if (cmd === '/inpainting-prompt') {
      const prompt = raw.slice('/inpainting-prompt'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!prompt) {
        state.lastInpaintingPrompt = null;
        addMessage('bot', 'Inpainting prompt cleared — the 🩹 button will show an error until a new one is set.');
        return;
      }
      state.lastInpaintingPrompt = prompt;
      addMessage('bot', `Inpainting prompt set — the 🩹 button will use <code>${escapeHtml(prompt)}</code>.`);
      return;
    }

    if (cmd === '/generation-add-prompt') {
      const prompt = raw.slice('/generation-add-prompt'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!prompt) {
        state.extraPrompt = null;
        addMessage('bot', 'Extra generation prompt cleared — prompts are sent as typed.');
        return;
      }
      state.extraPrompt = prompt;
      addMessage('bot', `Extra generation prompt set — <code>${escapeHtml(prompt)}</code> will be appended to every image generation (LoRA tags included).`);
      return;
    }

    if (cmd === '/removal-workflow') {
      const wfArg = raw.slice('/removal-workflow'.length).trim();
      if (wfArg) {
        addMessage('user', escapeHtml(raw), raw);
        state.currentRemovalWorkflow = wfArg;
        addMessage('bot', `Removal workflow set to <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
        return;
      }
      renderWorkflowPicker({
        url: '/api/removal-workflows', kind: 'removal',
        title: 'Select a removal workflow:',
        loadingText: 'Loading removal workflows…',
        failLabel: 'removal workflows',
        emptyMsg: 'No removal workflows available — add one to the <code>removal/</code> folder.',
        current: state.currentRemovalWorkflow || DEFAULT_REMOVAL_WORKFLOW,
        setMsg: 'Removal workflow set to',
        onSelect: wf => { state.currentRemovalWorkflow = wf; },
      });
      return;
    }

    if (cmd === '/removal-workflow-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.currentRemovalWorkflow = null;
      addMessage('bot', 'Removal workflow reset to default.');
      return;
    }

    if (cmd === '/upscale-workflow') {
      const wfArg = raw.slice('/upscale-workflow'.length).trim();
      if (wfArg) {
        addMessage('user', escapeHtml(raw), raw);
        state.currentUpscaleWorkflow = wfArg;
        addMessage('bot', `Upscale workflow set to <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
        return;
      }
      renderWorkflowPicker({
        url: '/api/upscaler-workflows', kind: 'upscaler',
        title: 'Select an upscaler workflow:',
        loadingText: 'Loading upscaler workflows…',
        failLabel: 'upscaler workflows',
        emptyMsg: 'No upscaler workflows available — add one to the <code>upscaler/</code> folder.',
        current: state.currentUpscaleWorkflow || DEFAULT_UPSCALE_WORKFLOW,
        setMsg: 'Upscale workflow set to',
        onSelect: wf => { state.currentUpscaleWorkflow = wf; },
      });
      return;
    }

    if (cmd === '/upscale-workflow-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.currentUpscaleWorkflow = null;
      addMessage('bot', 'Upscale workflow reset to default.');
      return;
    }

    if (cmd === '/i2i') {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No image from this session for image2image — generate one first.');
        return;
      }
      const i2iArg = raw.slice('/i2i'.length).trim();
      if (i2iArg !== '' && !/^\d+$/.test(i2iArg)) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ <code>/i2i</code> takes only a number (how many recent images to process). To use a custom prompt, set one with <code>/i2i-set-prompt &lt;prompt&gt;</code> first.</span>');
        return;
      }
      const i2iN = i2iArg !== '' ? parseInt(i2iArg, 10) : 1;
      if (i2iN < 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/i2i</code> or <code>/i2i &lt;N&gt;</code></span>');
        return;
      }
      const i2iTargets = state.sessionImages.slice(-i2iN);
      let i2iChain = Promise.resolve();
      let i2iAborted = false;
      i2iTargets.forEach(img => {
        i2iChain = i2iChain.then(() => {
          if (i2iAborted) return;
          let prompt;
          if (state.image2imageOverridePrompt) {
            prompt = state.image2imageOverridePrompt;
          } else {
            const orig = state.imagePrompts[img];
            if (!orig) {
              i2iAborted = true;
              addMessage('bot', '<span style="color:var(--danger)">No original prompt for this image — set one with <code>/i2i-set-prompt &lt;prompt&gt;</code></span>');
              return;
            }
            prompt = applyReplacements(orig, state.image2imageReplacements);
          }
          addMessage('user', 'Image2image: ' + escapeHtml(prompt), prompt);
          return deps.runImage2Image(prompt, img);
        });
      });
      return i2iChain;
    }

    if (cmd === '/t2i-workflow-iterate') {
      const master = raw.slice('/t2i-workflow-iterate'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!master) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a prompt, e.g. <code>/t2i-workflow-iterate a cat astronaut</code> — then tick the workflows to run it against</span>');
        return;
      }
      const bubble = addMessage('bot', '<div class="status-text">Loading workflows…</div>').parentElement.querySelector('.bubble');
      fetch('/api/workflows').then(r => r.json()).then(workflows => {
        if (!workflows.length) {
          bubble.innerHTML = 'No workflows available.';
          return null;
        }
        // Each workflow may offer several models; ask for them all at once so the
        // list can show one tick box per model. A failure yields [] (bare workflow).
        bubble.innerHTML = '<div class="status-text">Loading models\u2026</div>';
        return Promise.all(workflows.map(wf => fetchWorkflowVariants('generation', wf)))
          .then(variants => ({ workflows, variants }));
      }).then(loaded => {
        if (!loaded) return;
        const entries = expandWorkflowVariants(loaded.workflows, loaded.variants);
        const rowStyle = 'display:flex;align-items:center;gap:8px;font-size:0.9rem;color:var(--g-300);cursor:pointer';
        let html = `<strong>Run against which workflows?</strong>
          <div style="font-size:0.8rem;color:var(--g-400);margin:4px 0 8px">Prompt: <code>${escapeHtml(master)}</code></div>
          <div class="sel-list">`;
        entries.forEach((e, i) => {
          if (e.model === null) {
            html += `<label class="wfi-row" style="${rowStyle}">
                       <input type="checkbox" class="wfi-check" value="${escapeHtml(e.wire)}" id="wfi-${i}">
                       ${escapeHtml(e.workflow)}
                     </label>`;
            return;
          }
          // A multi-model workflow: a header naming it, then an indented row per model.
          if (e.isDefault) {
            html += `<div class="wfi-group" style="font-size:0.9rem;color:var(--g-300)">${escapeHtml(e.workflow)}</div>`;
          }
          html += `<label class="wfi-row" style="${rowStyle};padding-left:22px">
                     <input type="checkbox" class="wfi-check" value="${escapeHtml(e.wire)}" data-label="${escapeHtml(`${e.workflow}@${e.model}`)}" id="wfi-${i}">
                     ${escapeHtml(e.model)}${e.isDefault ? ' <span style="color:var(--g-700);font-size:0.85em">(default)</span>' : ''}
                   </label>`;
        });
        html += `</div>
          <button class="sel-btn wfi-go" style="margin-top:10px">Generate</button>`;
        bubble.innerHTML = html;

        const goBtn = bubble.querySelector('.wfi-go');
        goBtn.addEventListener('click', () => {
          // The label names the model even for a default (bare-wire) pick, so runs of
          // the same workflow are distinguishable in the chat.
          const selected = [...bubble.querySelectorAll('.wfi-check:checked')]
            .map(c => ({ wire: c.value, label: c.dataset.label || c.value }));
          if (!selected.length) {
            if (!bubble.querySelector('.wfi-warn')) {
              const warn = document.createElement('div');
              warn.className = 'wfi-warn';
              warn.style.cssText = 'color:var(--danger);font-size:0.82rem;margin-top:6px';
              warn.textContent = '⚠ Tick at least one workflow.';
              bubble.appendChild(warn);
            }
            return;
          }
          bubble.querySelectorAll('.wfi-check, .wfi-go').forEach(el => { el.disabled = true; });
          const warn = bubble.querySelector('.wfi-warn');
          if (warn) warn.remove();
          bubble.insertAdjacentHTML('beforeend',
            `<div class="status-text" style="margin-top:8px">Generating <strong style="color:var(--neon)">${selected.length}</strong> run(s)…</div>`);

          deps.runBatchJob(selected.map((sel, i) => ({
            kind: 't2i', prompt: master, workflow: sel.wire,
            label: ` — ${sel.label} (${i + 1}/${selected.length})`,
          })));
        });
        scrollBottom();
      }).catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">Failed to load workflows.</span>'; });
      return;
    }

    if (cmd === '/face-detail-prompt') {
      const prompt = raw.slice('/face-detail-prompt'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!prompt) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a prompt, e.g. <code>/face-detail-prompt a clear, detailed face &lt;lora:name:strength&gt;</code></span>');
        return;
      }
      if (!/<lora:[^>]+>/i.test(prompt)) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ <code>/face-detail-prompt</code> needs a LoRA tag in the prompt, e.g. <code>/face-detail-prompt a clear, detailed face &lt;lora:name:strength&gt;</code> — type <code>/lora</code> to find one.</span>');
        return;
      }
      state.lastFaceDetailPrompt = prompt;
      addMessage('bot', `Face-detail prompt set — the face icons will use <code>${escapeHtml(prompt)}</code>.`);
      return;
    }

    if (cmd === '/face-detail-prompt-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.lastFaceDetailPrompt = null;
      addMessage('bot', 'Face-detail prompt cleared — the face icons will derive a prompt from each image again.');
      return;
    }

    if (cmd === '/upscale') {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No image from this session to upscale — generate one first.');
        return;
      }
      const upscaleArg = raw.slice('/upscale'.length).trim();
      const upscaleN = upscaleArg ? parseInt(upscaleArg, 10) : 1;
      if (isNaN(upscaleN) || upscaleN < 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/upscale</code> or <code>/upscale &lt;N&gt;</code> — upscale the last N images</span>');
        return;
      }
      const upscaleTargets = state.sessionImages.slice(-upscaleN);
      let upscaleChain = Promise.resolve();
      upscaleTargets.forEach(img => { upscaleChain = upscaleChain.then(() => deps.runUpscale(img)); });
      return upscaleChain;
    }

    if (cmd === '/face-detail-session') {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session to face-detail — generate some first.');
        return;
      }
      return runFaceDetailBatch(state.sessionImages.slice());
    }

    if (cmd === '/face-detail') {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No image from this session to face-detail — generate one first.');
        return;
      }
      const fdArg = raw.slice('/face-detail'.length).trim();
      const fdN = fdArg ? parseInt(fdArg, 10) : 1;
      if (isNaN(fdN) || fdN < 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/face-detail</code> or <code>/face-detail &lt;N&gt;</code> — face-detail the last N images</span>');
        return;
      }
      return runFaceDetailBatch(state.sessionImages.slice(-fdN));
    }

    if (cmd === '/face-detail-super') {
      addMessage('user', escapeHtml(raw), raw);
      const fsArg = raw.slice('/face-detail-super'.length).trim();
      const fsN = fsArg ? parseInt(fsArg, 10) : NaN;
      if (isNaN(fsN) || fsN < 1 || fsN > 16 || String(fsN) !== fsArg) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/face-detail-super &lt;N&gt;</code> — make the face icon produce N (2–16) detailer variations with a tile picker; <code>/face-detail-super 1</code> restores the normal before/after slider</span>');
        return;
      }
      state.faceSuperN = fsN;
      if (fsN === 1) {
        addMessage('bot', 'Face detail restored to single-pass before/after mode.');
      } else {
        addMessage('bot', `Face icon now runs <b>${fsN}</b> detailer variations and shows a tile picker. Use <code>/face-detail-super 1</code> to go back to the normal slider.`);
      }
      return;
    }

    addMessage('user', escapeHtml(raw), raw);

    if (cmd === '/help') {
      const filter   = raw.slice('/help'.length).trim();
      const filterLc = filter.toLowerCase();

      const helpEntries = [
        { sig: '/alias-create <word> <expansion>', desc: 'create or update a text alias; typing the word in a prompt and pressing space expands it immediately', notes: 'e.g. <code>/alias-create prophoto "Professional Photo, Medium format look"</code> &nbsp;·&nbsp; quotes are optional' },
        { sig: '/alias-list', desc: 'list all defined aliases' },
        { sig: '/archive-all [name]', desc: 'archive every image and video in the output folder into the encrypted volume (asks y/n first; optional folder name)', notes: 'needs the <code>archive-agent</code> running on the host and <code>ARCHIVE_*</code> set on the server' },
        { sig: '/archive-explore', desc: 'browse the encrypted archive in the chat — click a folder to open it, &#9654; Slideshow plays every image and video in it (and below), &#128465; deletes one', notes: 'needs the <code>archive-agent</code> running on the host &nbsp;&middot;&nbsp; the volume is mounted while you browse and closes itself when idle; <em>Close archive</em> does it now (<code>/fscheck</code> needs it closed) &nbsp;&middot;&nbsp; deletes are permanent — the archive is the last copy' },
        { sig: '/archive-session [name]', desc: 'copy this session\'s images and videos into the encrypted volume, then remove the originals (optional folder name, e.g. <code>/archive-session man walking on beach</code>) — files are renumbered <code>man-walking-on-beach001.png</code>, <code>…002.png</code> in session order' },
        { sig: '/archive-today [name]', desc: 'archive images and videos generated today into the encrypted volume (optional folder name)' },
        { sig: '/clear', desc: 'clear the visible chat while keeping settings, prompt history (up-arrow recall) and session images (<code>/review-session</code>)' },
        { sig: '/delete', desc: 'delete the last image' },
        { sig: '/delete-all', desc: 'delete every image in the output folder (asks y/n first)' },
        { sig: '/delete-session', desc: 'delete all images from this session (chat + output folder)' },
        { sig: '/delete-today', desc: 'delete every image generated today (asks y/n first)' },
        { sig: '/denoise', desc: 'set the default denoise strength for this session for face-detail, image2image, inpainting and upscale (sliders; Reset restores defaults 0.35 / 0.30 / 0.45 / 0.15)', notes: 'session-only; snapshotted by <code>/settings-save</code> and shown under <code>/settings</code>' },
        { sig: '/face-detail [N]', desc: 'run face-detail over the last N images (default 1); uses <code>/face-detail-prompt</code> override or derives from each image\'s prompt', notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry' },
        { sig: '/face-detail-super <N>', desc: 'put the face (&#128100;) icon into N-variation mode: it runs the detailer N (2–16) times and shows a tile picker cropped to the face; pick the best one. <code>/face-detail-super 1</code> restores the normal before/after slider' },
        { sig: '/face-detail-prompt <prompt>', desc: 'set the prompt the per-image face (&#128100;) icons use; otherwise each icon derives one from that image\'s own prompt (needs a <code>&lt;lora:…&gt;</code> tag)' },
        { sig: '/face-detail-prompt-reset', desc: 'clear that override so the face icons derive a prompt from each image again' },
        { sig: '/face-detail-replacement <from> <to>', desc: 'find→replace applied to every face-detail prompt (override or derived) before it is run (no args lists them)' },
        { sig: '/face-detail-replacement-reset', desc: 'clear all face-detail replacements' },
        { sig: '/face-detail-auto', desc: 'automatically run a face-detail pass on every new generation, <code>/sequence</code> and <code>/video-sequence</code> shots included (silently replaces the image; skips prompts with no <code>&lt;lora:…&gt;</code> tag and videos)' },
        { sig: '/face-detail-auto-reset', desc: 'stop auto-running face-detail on new generations' },
        { sig: '/face-detail-session', desc: 'face-detail every image from this session, one after another', notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry' },
        { sig: '/face-detail-workflow [name]', desc: 'choose which face-detailer workflow the face icons use (no arg = picker)' },
        { sig: '/face-detail-workflow-reset', desc: 'reset the face-detailer workflow to its default' },
        { sig: '/fscheck', desc: 'check and auto-repair the encrypted volumes (archive checked now; output volume checked at container startup)', notes: 'needs the <code>archive-agent</code> running on the host; runs <code>e2fsck -fy</code>' },
        { sig: '/generation-add-prompt <prompt>', desc: 'silently append extra text to every image generation prompt before it is sent (may include <code>&lt;lora:…&gt;</code> tags); no args clears it', notes: 'applies only to base image generation, not face-detail/upscale/inpaint/image2image/image2video; saved with the session' },
        { sig: '/help', desc: 'show this message' },
        { sig: '/i2i [N]', desc: 're-run an image2image workflow over the last N images (default 1), each from its own original prompt, or the override prompt if set' },
        { sig: '/i2i-replacement <from> <to>', desc: 'find→replace applied to the original prompt when <code>/i2i</code> runs with no override (no args lists them)' },
        { sig: '/i2i-replacement-reset', desc: 'clear all image2image replacements' },
        { sig: '/i2i-set-prompt <prompt>', desc: 'override prompt used by <code>/i2i</code> and the 🎨 button instead of each image\'s original prompt (handy after a <code>/review</code>); no args shows it' },
        { sig: '/i2i-set-prompt-reset', desc: 'clear the override prompt' },
        { sig: '/character-sheet', desc: 'build a 3840×2160 character sheet (portrait, front/side/rear full body, three expressions) from one head-and-shoulders portrait, using the image2image workflow', notes: 'drag a chat image or drop a desktop file into the top box &nbsp;·&nbsp; prompts are editable &nbsp;·&nbsp; ↺ on a panel re-runs just that panel &nbsp;·&nbsp; Generate reuses every panel already made and re-composites the sheet &nbsp;·&nbsp; the i2i template needs <code>&lt;WIDTH&gt;</code>/<code>&lt;HEIGHT&gt;</code> for the panel shapes &nbsp;·&nbsp; saved with the chat' },
        { sig: '/i2i-workflow [name]', desc: 'choose which image2image workflow <code>/i2i</code> uses (no arg = picker)' },
        { sig: '/i2i-workflow-reset', desc: 'reset the image2image workflow to its default' },
        { sig: '/i2v [N]', desc: 'run an image2video workflow over the last N images (default 1), each from its own original prompt or the override prompt if set', notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry' },
        { sig: '/i2v-replacement <from> <to>', desc: 'find→replace applied to the original prompt when <code>/i2v</code> runs with no override (no args lists them)' },
        { sig: '/i2v-replacement-reset', desc: 'clear all image2video replacements' },
        { sig: '/i2v-set-prompt <prompt>', desc: 'override prompt used by <code>/i2v</code> and the 🎬 button instead of each image\'s original prompt; no args shows it' },
        { sig: '/i2v-set-prompt-reset', desc: 'clear the override prompt' },
        { sig: '/references', desc: 'open the reference-asset table — drag chat images/videos or drop desktop image/video/audio files into the slots', notes: 'up to 9 reference images + 3 videos (tick the video and/or audio track of each) + 3 standalone audios, capped at 12 files in total (MiniMax H3 R2V) &nbsp;·&nbsp; each row has an on/off switch — off keeps the file but sends nothing and costs nothing &nbsp;·&nbsp; a video costs one file per ticked track &nbsp;·&nbsp; LTX face-ID uses only Image&nbsp;1 (its mandatory reference) &nbsp;·&nbsp; images and videos can be chat media or uploads, standalone audio must be uploaded &nbsp;·&nbsp; persists with the chat session and the <code>/settings-save</code> stack' },
        { sig: '/i2v-workflow [name]', desc: 'choose which image2video workflow <code>/i2v</code> uses (no arg = picker)' },
        { sig: '/i2v-workflow-reset', desc: 'reset the image2video workflow to its default' },
        { sig: '/image-settings', desc: 'set resolution &amp; generation steps for image generation', notes: 'resolution presets: ipad, hd, fhd, square, phone &nbsp;·&nbsp; ⇄ swaps W/H &nbsp;·&nbsp; tick <em>Use workflow default</em> to ignore the override &nbsp;·&nbsp; steps does not affect face-detail, upscale, image2image or image2video' },
        { sig: '/inpaint-workflow [name]', desc: 'choose which inpainting workflow the 🩹 button uses (no arg = picker)' },
        { sig: '/inpaint-workflow-reset', desc: 'reset the inpainting workflow to its default' },
        { sig: '/inpainting-prompt <prompt>', desc: 'set the prompt used by the 🩹 inpaint button; no args clears it' },
        { sig: '/getseed', desc: 'reuse the seed from the last t2i/i2v/t2v generation on the next such run, to reproduce or tweak it', notes: 'one-shot: reverts to random seeds after the next generation &nbsp;·&nbsp; <code>/getseed-reset</code> cancels a pending reuse &nbsp;·&nbsp; to take the seed of a <em>specific</em> image rather than the most recent one, right-click it and choose <em>Copy seed</em>' },
        { sig: '/iterations <n>', desc: 'generate n images per prompt (default 1)', notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry' },
        { sig: '/jobs', desc: 'grid of the last 10 server-side jobs with status, cancel, and a button to pull the asset into the current chat (useful if the connection dropped mid-render)' },
        { sig: '/last-sent', desc: 'show the last workflow submitted to ComfyUI with all replacements applied — downloadable as JSON' },
        { sig: '/logoff', desc: 'lock the appliance now: close the encrypted volumes, forget the login password and sign out (the header <em>Sign out</em> link does the same)', notes: 'refuses while a generation is still running; log back in to unlock \u2014 the volumes take a few seconds to remount' },
        { sig: '/lora', desc: 'fuzzy-find a LoRA to insert (works anywhere in a prompt)' },
        { sig: '/macro-create <name>', desc: 'open an inline editor to define a named macro — a sequence of prompts and/or /commands run in order', notes: 'invoke the macro later by typing <code>#name</code> — e.g. <code>/macro-create warmup</code> then <code>#warmup</code><br>re-run <code>/macro-create name</code> to edit an existing macro' },
        { sig: '/macro-list', desc: 'list all defined macros with a delete button for each' },
        { sig: '/macro-set-default', desc: 'choose a default macro for the 🤖 button on images — clicking 🤖 runs that macro with the image URL substituted for <code>&lt;PARAM&gt;</code>', notes: 'pass a name (e.g. <code>/macro-set-default warmup</code>) to set it directly without the picker' },
        { sig: '/multi-prompt', desc: 'generate images for multiple prompts; paste one prompt per line (Shift+Enter between lines)', notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry' },
        { sig: '/privacy', desc: 'toggle privacy mode — covers every image and video in the chat and its grids with an opaque panel that lifts while the mouse is over it; type it again to turn it off', notes: 'remembered per browser, not per chat &nbsp;·&nbsp; the lightbox and slideshow are not masked &nbsp;·&nbsp; on touch screens a tap reveals an item' },
        { sig: '/prompts', desc: 'open the prompt database — a tree of named prompts whose structure you build yourself (location, camera-angle, shots…), stored as XML on the encrypted volume', notes: 'right-click a node: Add, Duplicate, Copy (XML), Cut, Paste, Copy text, Rename, Delete &nbsp;·&nbsp; right-click empty space to add a prompt &nbsp;·&nbsp; double-click a leaf to edit its text (Enter saves, Shift+Enter new line) &nbsp;·&nbsp; text only on leaf nodes &nbsp;·&nbsp; drag rows to reorder or move them into other nodes; drop one on the chat box to insert its text &nbsp;·&nbsp; Ctrl+C / Ctrl+X / Ctrl+V on the focused tree copy, cut and paste XML; external XML must escape <code>&lt;</code> in text as <code>&amp;lt;</code>' },
        { sig: '/purge', desc: 'free GPU memory on the active ComfyUI server' },
        { sig: '/review <n>', desc: 'grid of the last N images, oldest first' },
        { sig: '/review-all', desc: 'grid of every image, oldest first (tap to view, trash to delete)' },
        { sig: '/review-session', desc: 'grid of this session\'s images' },
        { sig: '/review-today', desc: 'grid of today\'s images, oldest first' },
        { sig: '/removal-workflow [name]', desc: 'choose which object-removal workflow the removal button uses (no arg = picker)' },
        { sig: '/removal-workflow-reset', desc: 'reset the removal workflow to its default' },
        { sig: '/sequence <master prompt>', desc: 'ask Grok to expand a master prompt into a sequence of prompts, then generate an image for each one after another', notes: 'count comes from <code>/iterations</code> (or 15 if iterations is 1) &nbsp;·&nbsp; needs <code>XAI_API_KEY</code> set on the server' },
        { sig: '/sequence-replacement <from> <to>', desc: 'find→replace applied to each Grok prompt — <code>/sequence</code>, <code>/video-sequence</code> and <code>/video-story</code> (no args lists them)' },
        { sig: '/sequence-replacement-reset', desc: 'clear all sequence replacements' },
        { sig: '/sequence-review', desc: 'show the last sequence\'s prompts (with action/audio for a video sequence) in a grid; press ▶ on a row to generate that prompt' },
        { sig: '/server', desc: 'choose a ComfyUI server' },
        { sig: '/server-add <name> <host:port:os>', desc: 'add a server', notes: 'OS types: <code>unix</code> (Linux/macOS) &nbsp;·&nbsp; <code>windows</code> (Windows path separators)<br>e.g. <code>/server-add mordor mordor:8000:windows</code><br>e.g. <code>/server-add mybox 192.168.1.50:8188:unix</code>' },
        { sig: '/server-status', desc: 'health of every configured server — whether ComfyUI is running, and whether ComfyTray is there to start/stop it remotely', notes: 'ComfyUI is probed directly, so its state is reported for every server &nbsp;·&nbsp; <strong>ComfyTray</strong> (<code>COMFY_TRAY_PORT</code>, default <code>8765</code>, same host as ComfyUI) is what supplies the ▶/■ buttons; a server without one reads <em>unmanaged</em> and can only be reported on &nbsp;·&nbsp; starting is asynchronous — the panel keeps polling until ComfyUI actually answers &nbsp;·&nbsp; each row can also make its server the active one, like <code>/server</code> &nbsp;·&nbsp; <strong>Auto-purge GPU memory</strong> (on by default) frees that server\'s GPU memory once it has been idle for <code>AUTO_PURGE_SECONDS</code> after a generation; untick it to keep models loaded' },
        { sig: '/settings', desc: 'open a menu of all configuration commands (image/video settings, denoise, iterations, workflows, server, save/restore/backup)' },
        { sig: '/chat-summary', desc: 'show a summary of all active settings (server, workflow, resolution, replacements, etc.)' },
        { sig: '/settings-backup', desc: 'download a ZIP of all server-side settings for backup — macros, prompt aliases, saved sessions and the server catalogue (<code>servers.json</code>)', notes: 'server-side files only; per-tab generation settings live in a saved session' },
        { sig: '/settings-save', desc: 'push a snapshot of all generation settings (workflows, resolution, denoise, video settings, override prompts, replacements) onto an in-memory stack; pair with <code>/settings-restore</code> to bracket a macro so it leaves settings unchanged' },
        { sig: '/settings-restore', desc: 'pop and reapply the most recent <code>/settings-save</code> snapshot; warns if the stack is empty; stack-based so nested macros work correctly without cross-contaminating each other' },
        { sig: '/slideshow <n>', desc: 'browse the last N images, oldest first' },
        { sig: '/slideshow-all', desc: 'browse every image, oldest first' },
        { sig: '/slideshow-reverse', desc: 'browse every image, newest first' },
        { sig: '/slideshow-session', desc: 'browse this session\'s images', notes: '← → keys on desktop &nbsp;·&nbsp; Del deletes the current image &nbsp;·&nbsp; swipe left/right on mobile &nbsp;·&nbsp; auto-advances every 3s' },
        { sig: '/slideshow-today', desc: 'browse today\'s images, oldest first' },
        { sig: '/video-splice', desc: 'drag this session\'s videos into order, tick which to include, then press ✓ to join them into one clip' },
        { sig: '/upscale [N]', desc: 'run an upscaler workflow over the last N generated images (default 1, no prompt needed)' },
        { sig: '/upscale-workflow [name]', desc: 'choose which upscaler workflow the <code>/upscale</code> command and ⬆ button use (no arg = picker)' },
        { sig: '/upscale-workflow-reset', desc: 'reset the upscaler workflow to its default' },
        { sig: '/video-sequence <master prompt>', desc: 'like <code>/sequence</code>, but Grok also writes a MiniMax H3 video description &amp; soundscape per shot, plus one background score for the run; turning an image into a video assembles them into an H3 prompt (<code>integrated_multimodal_description</code> / <code>overall_soundscape</code> / <code>non_diegetic_music</code>), with the first-and-last-frame instruction when a 🎞️ end frame is set' },
        { sig: '/video-story <prompt>', desc: 'Grok writes one continuous story as <code>/iterations</code> video clips (5 if unset), each picking up where the last clip ends and sized to the <code>/video-settings</code> length; shows an editable table — click a row to make it the current shot, ➕/🗑 under the table insert a blank shot after it or delete it, 📋 on a row copies it for the metadata editor\'s Clone button, and ⏭ on a video cuts its last frame and starts the next shot' },
        { sig: '/video-story-review', desc: 'show the current video story table again' },
        { sig: '/video-story-reset', desc: 'clear the video story (hides the ⏭ buttons)' },
        { sig: '/video-story-auto', desc: 'toggle (default off): when a video finishes and the story has a shot left after the cursor, press its ⏭ automatically — runs the whole story clip after clip; stops at the last row or on a failed/cancelled clip' },
        { sig: '/video-sequence-auto', desc: 'turn every <code>/video-sequence</code> shot into a video automatically as soon as its still is ready (after <code>/face-detail-auto</code>, if on); runs server-side, so it carries on if the browser closes' },
        { sig: '/video-sequence-auto-reset', desc: 'stop auto-running image2video on <code>/video-sequence</code> shots' },
        { sig: '/video-settings', desc: 'set video duration, frames, fps, resolution &amp; audio for image2video', notes: 'lock one value (🔒); editing either of the other two keeps <code>frames = duration × fps</code> &nbsp;·&nbsp; only one lock at a time &nbsp;·&nbsp; resolution presets: 360p, 540p, 720p, 1080p, square, phone &nbsp;·&nbsp; ⇄ swaps W/H &nbsp;·&nbsp; resolution is separate from <code>/image-settings</code> (videos have different constraints) &nbsp;·&nbsp; steps overrides the video workflow&rsquo;s sampler steps (tick <em>Use workflow default</em> to leave them alone) &nbsp;·&nbsp; untick Audio for a silent clip (<code>overall_soundscape</code> &amp; <code>non_diegetic_music</code> sent as N/A) &nbsp;·&nbsp; the five <em>Optimisations</em> boxes bypass the matching <code>[opt:&hellip;]</code> nodes in the video workflow (all on = fast, lower-quality preview) &nbsp;·&nbsp; ticking <em>Turbo 4-step LoRA</em> sets Steps to 4, unticking it returns them to the workflow default' },
        { sig: '/t2i-workflow [name]', desc: 'choose an image generation workflow template (no arg = picker)' },
        { sig: '/t2i-workflow-iterate <prompt>', desc: 'tick several image generation workflows (or models within one), then run the prompt against each one', notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry' },
        { sig: '/t2i-workflow-reset', desc: 'reset the main generation workflow to its default' },
        { sig: '/t2v', desc: 'toggle text-to-video mode — while on, a plain prompt generates a video with the text2video workflow instead of an image; type it again to turn it off', notes: 'uses <code>/video-settings</code> for duration/fps/resolution &nbsp;·&nbsp; also applies to <code>#macro</code> steps, but <em>not</em> to <code>/sequence-run</code> or <code>/multi-prompt</code>' },
        { sig: '/t2v-workflow [name]', desc: 'choose which text2video workflow <code>/t2v</code> uses (no arg = picker)' },
        { sig: '/t2v-workflow-reset', desc: 'reset the text2video workflow to its default' },
        { sig: '/workflows', desc: 'table of every workflow type and its current selection; click a row to switch it inline' },
      ];

      function hlHtml(html, term) {
        if (!term) return html;
        const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(esc, 'gi');
        return html.replace(/(<[^>]*>)|([^<]+)/g, (_m, tag, text) =>
          tag ? tag : text.replace(re, t => `<span style="color:var(--danger);font-weight:bold">${t}</span>`)
        );
      }

      function stripTags(html) {
        return (html || '').replace(/<[^>]*>/g, ' ').replace(/&[^;]+;/g, ' ');
      }

      const matched = helpEntries.filter(e => {
        if (!filterLc) return true;
        return (e.sig + ' ' + stripTags(e.desc) + ' ' + stripTags(e.notes || '')).toLowerCase().includes(filterLc);
      });

      const rows = matched.map(e => {
        const sigHtml  = hlHtml(escapeHtml(e.sig), filter);
        const descHtml = hlHtml(e.desc, filter);
        const inner = e.notes
          ? `<code>${sigHtml}</code> — ${descHtml}<div style="margin-top:2px;color:var(--g-700);font-size:0.78rem">${hlHtml(e.notes, filter)}</div>`
          : `<code>${sigHtml}</code> — ${descHtml}`;
        return `<div style="font-size:0.85rem;color:var(--g-400)">${inner}</div>`;
      }).join('\n          ');

      const title = filter
        ? `<strong>Commands matching "${escapeHtml(filter)}"</strong> <span style="font-size:0.8rem;color:var(--g-600)">(${matched.length} of ${helpEntries.length})</span>`
        : '<strong>Available commands</strong>';

      const body = matched.length
        ? rows
        : `<div style="color:var(--g-600);font-size:0.85rem">No commands matched "${escapeHtml(filter)}"</div>`;

      addMessage('bot', `
        ${title}
        <div class="sel-list" style="margin-top:10px;gap:4px">
          ${body}
        </div>
        ${!filter ? `<div style="margin-top:10px;font-size:0.8rem;color:var(--g-700)">
          Include LoRAs in any prompt with <code>&lt;lora:name:strength&gt;</code>,
          or type <code>/lora</code> while writing a prompt to search for one
        </div>` : ''}
      `);
      return;
    }

    if (cmd === '/server') {
      const bubble = addMessage('bot', '<div class="status-text">Loading servers…</div>').parentElement.querySelector('.bubble');
      fetch('/api/servers').then(r => r.json()).then(servers => {
        const curAddr = state.currentServer ? state.currentServer.address : DEFAULT_SERVER;
        let html = '<strong>Select a server:</strong><div class="sel-list">';
        servers.forEach(s => {
          const addr = `${s.host}:${s.port}`;
          const isCur = addr === curAddr;
          html += `<button class="sel-btn${isCur ? ' current' : ''}"
                     data-addr="${addr}" data-os="${s.os || 'unix'}" data-name="${s.name}">
                     ${escapeHtml(s.name)} <span style="color:var(--g-700);font-size:0.8em">${addr}</span>
                     ${isCur ? ' <span style="color:var(--neon)">✓</span>' : ''}
                   </button>`;
        });
        html += '</div>';
        bubble.innerHTML = html;
        bubble.querySelectorAll('.sel-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            state.currentServer = { address: btn.dataset.addr, os: btn.dataset.os, name: btn.dataset.name };
            bubble.innerHTML = `Server set to <strong style="color:var(--neon)">${escapeHtml(state.currentServer.name)}</strong> <span style="color:var(--g-700)">(${state.currentServer.address})</span>`;
            deps.updateHeaderStatus();
          });
        });
        scrollBottom();
      }).catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">Failed to load servers.</span>'; });
      return;
    }

    if (cmd === '/server-status') {
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Probing servers…</div>');
      renderServerStatusGrid(bubble, deps);
      return;
    }

    if (cmd === '/workflows') {
      addMessage('user', escapeHtml(raw), raw);
      renderWorkflowsTable();
      return;
    }

    if (cmd === '/settings') {
      renderSettingsMenu();
      return;
    }

    if (cmd === '/change-password') {
      renderChangePasswordForm();
      return;
    }

    if (cmd === '/t2i-workflow') {
      const wfArg = raw.slice('/t2i-workflow'.length).trim();
      if (wfArg) {
        addMessage('user', escapeHtml(raw), raw);
        state.currentWorkflow = wfArg;
        deps.updateHeaderStatus();
        addMessage('bot', `Workflow set to <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
        return;
      }
      renderWorkflowPicker({
        url: '/api/workflows', kind: 'generation',
        title: 'Select a workflow:',
        loadingText: 'Loading workflows…',
        failLabel: 'workflows',
        current: state.currentWorkflow || DEFAULT_WORKFLOW,
        setMsg: 'Workflow set to',
        onSelect: wf => { state.currentWorkflow = wf; deps.updateHeaderStatus(); },
      });
      return;
    }

    if (cmd === '/t2i-workflow-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.currentWorkflow = null;
      deps.updateHeaderStatus();
      addMessage('bot', 'Workflow reset to default.');
      return;
    }

    if (cmd === '/face-detail-workflow') {
      const wfArg = raw.slice('/face-detail-workflow'.length).trim();
      if (wfArg) {
        addMessage('user', escapeHtml(raw), raw);
        state.currentFaceWorkflow = wfArg;
        addMessage('bot', `Face-detailer workflow set to <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
        return;
      }
      renderWorkflowPicker({
        url: '/api/facedetailer-workflows', kind: 'facedetailer',
        title: 'Select a face-detailer workflow:',
        loadingText: 'Loading face-detailer workflows…',
        failLabel: 'face-detailer workflows',
        emptyMsg: 'No face-detailer workflows available — add one to the <code>facedetailer/</code> folder.',
        current: state.currentFaceWorkflow || DEFAULT_FACE_WORKFLOW,
        setMsg: 'Face-detailer workflow set to',
        onSelect: wf => { state.currentFaceWorkflow = wf; },
      });
      return;
    }

    if (cmd === '/face-detail-workflow-reset') {
      addMessage('user', escapeHtml(raw), raw);
      state.currentFaceWorkflow = null;
      addMessage('bot', 'Face-detailer workflow reset to default.');
      return;
    }

    if (cmd === '/server-add') {
      const name = parts[1];
      const connStr = parts[2];
      if (!name || !connStr) {
        addMessage('bot', `Usage: <code>/server-add &lt;name&gt; &lt;host:port:os&gt;</code><br>
          e.g. <code>/server-add mordor mordor:8000:windows</code>`);
        return;
      }
      const connParts = connStr.split(':');
      if (connParts.length !== 3) {
        addMessage('bot', `<span style="color:var(--danger)">⚠ Expected <code>host:port:os</code> — e.g. <code>mordor:8000:windows</code></span>`);
        return;
      }
      const [host, portStr, os] = connParts;
      const port = parseInt(portStr, 10);
      if (!host || isNaN(port) || !os) {
        addMessage('bot', `<span style="color:var(--danger)">⚠ Invalid format. Expected <code>host:port:os</code></span>`);
        return;
      }
      fetch('/api/add-server', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, host, port, os }),
      })
      .then(r => r.json())
      .then(data => {
        if (data.error) throw new Error(data.error);
        addMessage('bot', `Server <strong style="color:var(--neon)">${escapeHtml(data.name)}</strong> added (<code>${escapeHtml(data.host)}:${data.port}</code>, OS: <code>${escapeHtml(data.os)}</code>).<br>Use <code>/server</code> to select it.`);
      })
      .catch(err => addMessage('bot', `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`));
      return;
    }

    if (cmd === '/slideshow-session') {
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session yet — generate some first!');
        return;
      }
      const bubble = addMessage('bot', '');
      state.activeSlideshowCtrl = createSlideshow(bubble, state.sessionImages.slice());
      return;
    }

    if (cmd === '/slideshow') {
      const n = parseInt(parts[1], 10);
      if (!Number.isInteger(n) || n < 1) {
        addMessage('bot', 'Usage: <code>/slideshow &lt;n&gt;</code> — browse the last N images, oldest first.');
        return;
      }
      const bubble = addMessage('bot', '<div class="status-text">Loading images…</div>');
      fetch('/api/images')
        .then(r => r.json())
        .then(images => {
          if (!images.length) {
            bubble.innerHTML = 'No images yet — generate some first!';
            return;
          }
          state.activeSlideshowCtrl = createSlideshow(bubble, images.slice(0, n).reverse());
        })
        .catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">⚠ Failed to load images.</span>'; });
      return;
    }

    if (cmd === '/slideshow-all' || cmd === '/slideshow-today' || cmd === '/slideshow-reverse') {
      const todayOnly = cmd === '/slideshow-today';
      const reverse   = cmd === '/slideshow-reverse';
      const bubble = addMessage('bot', '<div class="status-text">Loading images…</div>');
      fetch(todayOnly ? '/api/images?filter=today' : '/api/images')
        .then(r => r.json())
        .then(images => {
          if (!images.length) {
            bubble.innerHTML = todayOnly
              ? 'No images generated today — try <code>/slideshow-all</code> for all images.'
              : 'No images yet — generate some first!';
            return;
          }
          if (!reverse) images = images.slice().reverse();
          state.activeSlideshowCtrl = createSlideshow(bubble, images);
        })
        .catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">⚠ Failed to load images.</span>'; });
      return;
    }

    if (cmd === '/review-session') {
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session yet — generate some first!');
        return;
      }
      const bubble = addMessage('bot', '');
      renderReviewGrid(bubble, state.sessionImages.slice(), {
        ...gridRunners,
        onReorder: (urls) => { state.sessionImages.splice(0, state.sessionImages.length, ...urls); },
      });
      return;
    }

    if (cmd === '/video-splice') {
      const videos = state.sessionImages.filter(isVideoUrl);
      if (videos.length < 2) {
        addMessage('bot', videos.length
          ? 'Only one video in this session — generate at least two to splice.'
          : 'No videos from this session yet — generate some with image2video first!');
        return;
      }
      const bubble = addMessage('bot', '');
      renderCompositeGrid(bubble, videos, { compositeVideos: deps.compositeVideos });
      return;
    }

    if (cmd === '/review') {
      const n = parseInt(parts[1], 10);
      if (!Number.isInteger(n) || n < 1) {
        addMessage('bot', 'Usage: <code>/review &lt;n&gt;</code> — grid of the last N images, oldest first.');
        return;
      }
      const bubble = addMessage('bot', '<div class="status-text">Loading images…</div>');
      fetch('/api/images')
        .then(r => r.json())
        .then(images => {
          if (!images.length) {
            bubble.innerHTML = 'No images yet — generate some first!';
            return;
          }
          renderReviewGrid(bubble, images.slice(0, n).reverse(), gridRunners);
        })
        .catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">⚠ Failed to load images.</span>'; });
      return;
    }

    if (cmd === '/review-all' || cmd === '/review-today') {
      const todayOnly = cmd === '/review-today';
      const bubble = addMessage('bot', '<div class="status-text">Loading images…</div>');
      fetch(todayOnly ? '/api/images?filter=today' : '/api/images')
        .then(r => r.json())
        .then(images => {
          if (!images.length) {
            bubble.innerHTML = todayOnly
              ? 'No images generated today — try <code>/review-all</code> for every image.'
              : 'No images yet — generate some first!';
            return;
          }
          renderReviewGrid(bubble, images.slice().reverse(), gridRunners);
        })
        .catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">⚠ Failed to load images.</span>'; });
      return;
    }

    if (cmd === '/jobs') {
      const bubble = addMessage('bot', '<div class="status-text">Loading jobs…</div>');
      renderJobsGrid(bubble, deps);
      return;
    }

    if (cmd === '/last-sent') {
      const bubble = addMessage('bot', '<div class="status-text">Fetching last-sent workflow…</div>').parentElement.querySelector('.bubble');
      fetch('/api/last-sent-workflow')
        .then(r => r.json())
        .then(data => {
          if (data.error) throw new Error(data.error);
          const ts = data.submitted_at ? new Date(data.submitted_at * 1000).toLocaleString() : 'unknown';
          const nodeCount = Object.keys(data.workflow || {}).length;
          const pretty = JSON.stringify(data.workflow, null, 2);
          const blob = new Blob([pretty], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const filename = (data.workflow_name || 'workflow').replace(/\.json$/, '') + '_sent.json';
          bubble.innerHTML = `
            <div style="margin-bottom:8px">
              <strong>Last-sent workflow</strong>
              <span style="color:var(--g-700);font-size:0.8rem;margin-left:8px">${escapeHtml(data.workflow_name || '?')} · ${nodeCount} node(s) · ${escapeHtml(ts)}</span>
            </div>
            <a href="${escapeHtml(url)}" download="${escapeHtml(filename)}"
               style="display:inline-block;margin-bottom:10px;padding:4px 12px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--neon);font-size:0.82rem;text-decoration:none">
              ⬇ Download ${escapeHtml(filename)}
            </a>
            <pre style="background:var(--g-950);border:1px solid var(--g-900);border-radius:4px;padding:8px;font-size:0.72rem;color:var(--g-400);max-height:320px;overflow:auto;white-space:pre;margin:0">${escapeHtml(pretty.slice(0, 8000))}${pretty.length > 8000 ? '\n… (truncated — download for full JSON)' : ''}</pre>
          `;
          scrollBottom();
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
      return;
    }

    if (cmd === '/settings-backup') {
      const bubble = addMessage('bot', '<div class="status-text">Building settings backup…</div>').parentElement.querySelector('.bubble');
      let filename = 'comfy-settings-backup.zip';
      fetch('/api/settings-backup')
        .then(res => {
          if (!res.ok) {
            return res.json().then(d => { throw new Error(d.error || ('HTTP ' + res.status)); });
          }
          const cd = res.headers.get('Content-Disposition') || '';
          const m = cd.match(/filename="?([^"]+)"?/);
          if (m) filename = m[1];
          return res.blob();
        })
        .then(blob => {
          const url = URL.createObjectURL(blob);
          const kb = (blob.size / 1024).toFixed(1);
          bubble.innerHTML = `
            <div style="margin-bottom:8px">
              <strong>Settings backup ready</strong>
              <span style="color:var(--g-700);font-size:0.8rem;margin-left:8px">${escapeHtml(kb)} KB · macros, aliases, sessions, servers</span>
            </div>
            <a href="${escapeHtml(url)}" download="${escapeHtml(filename)}"
               style="display:inline-block;padding:4px 12px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--neon);font-size:0.82rem;text-decoration:none">
              ⬇ Download ${escapeHtml(filename)}
            </a>`;
          scrollBottom();
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
      return;
    }

    if (cmd === '/delete') {
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session left to delete.');
        return;
      }
      const url = state.sessionImages[state.sessionImages.length - 1];
      const bubble = addMessage('bot', '<div class="status-text">Deleting…</div>');
      deleteImageFile(url).then(() => {
        removeImageFromChat(url);
        bubble.innerHTML = 'Deleted 1 image.';
        scrollBottom();
      }).catch(err => {
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`;
        scrollBottom();
      });
      return;
    }

    if (cmd === '/delete-session') {
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session left to delete.');
        return;
      }
      const targets = [...state.sessionImages];
      const bubble = addMessage('bot', '<div class="status-text">Deleting…</div>');
      Promise.allSettled(targets.map(url =>
        deleteImageFile(url).then(() => removeImageFromChat(url))
      )).then(results => {
        const failed = results.filter(r => r.status === 'rejected');
        const ok = results.length - failed.length;
        if (!failed.length) {
          state.history.length = 0;
          state.historyIdx = -1;
          state.savedDraft = '';
          state.fauxFullscreenEls.clear();
          document.body.style.overflow = '';
          messagesEl.innerHTML = '';
          addMessage('bot', 'Chat cleared. Describe the image you\'d like to generate.');
        } else {
          bubble.innerHTML = `Deleted ${ok} image(s). <span style="color:var(--danger)">⚠ ${failed.length} failed: ${escapeHtml(failed[0].reason.message)}</span>`;
          scrollBottom();
        }
      });
      return;
    }

    if (cmd === '/delete-today') {
      addMessage('bot', 'This deletes <strong>every</strong> image generated today, not just this session\'s. Type <code>y</code> to confirm or <code>n</code> to cancel.');
      state.pendingConfirm = (answer) => {
        if (!/^y(es)?$/i.test(answer)) {
          addMessage('bot', 'Cancelled — no images deleted.');
          return;
        }
        const bubble = addMessage('bot', '<div class="status-text">Deleting today\'s images…</div>').parentElement.querySelector('.bubble');
        fetch('/api/images?filter=today')
          .then(r => r.json())
          .then(images => {
            if (!images.length) {
              bubble.innerHTML = 'No images generated today.';
              return;
            }
            return Promise.allSettled(images.map(url =>
              deleteImageFile(url).then(() => removeImageFromChat(url))
            )).then(results => {
              const failed = results.filter(r => r.status === 'rejected');
              const ok = results.length - failed.length;
              if (failed.length) {
                bubble.innerHTML = `Deleted ${ok} image(s) generated today. <span style="color:var(--danger)">⚠ ${failed.length} failed: ${escapeHtml(failed[0].reason.message)}</span>`;
              } else {
                bubble.innerHTML = `Deleted ${ok} image(s) generated today.`;
              }
              scrollBottom();
            });
          })
          .catch(err => {
            bubble.innerHTML = `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`;
            scrollBottom();
          });
      };
      return;
    }

    if (cmd === '/delete-all') {
      addMessage('bot', 'This deletes <strong>every</strong> image in the output folder, not just this session\'s. Type <code>y</code> to confirm or <code>n</code> to cancel.');
      state.pendingConfirm = (answer) => {
        if (!/^y(es)?$/i.test(answer)) {
          addMessage('bot', 'Cancelled — no images deleted.');
          return;
        }
        const bubble = addMessage('bot', '<div class="status-text">Deleting all images…</div>').parentElement.querySelector('.bubble');
        fetch('/api/images', { method: 'DELETE' })
          .then(r => r.json().then(data => ({ ok: r.ok, data })))
          .then(({ ok, data }) => {
            if (!ok || data.error) throw new Error(data.error || 'Delete failed');
            state.history.length = 0;
            state.historyIdx = -1;
            state.savedDraft = '';
            state.sessionImages.length = 0;
            state.fauxFullscreenEls.clear();
            document.body.style.overflow = '';
            messagesEl.innerHTML = '';
            addMessage('bot', `Deleted ${data.deleted} image(s) from the output folder.`);
          })
          .catch(err => {
            bubble.innerHTML = `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`;
            scrollBottom();
          });
      };
      return;
    }

    if (cmd === '/fscheck') {
      const bubble = addMessage('bot', '<div class="status-text">Checking filesystems…</div>').parentElement.querySelector('.bubble');
      const toneColor = { ok: 'var(--ok)', warn: 'var(--warn)', error: 'var(--danger)', muted: 'var(--g-400)' };
      const renderRow = (label, result) => {
        const f = formatFscheckResult(result);
        const color = toneColor[f.tone] || toneColor.muted;
        return `<div><span style="color:${color}">${f.icon}</span> <strong>${escapeHtml(label)}</strong> — <span style="color:${color}">${escapeHtml(f.label)}</span></div>`;
      };
      fetch('/api/fscheck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || data.error || !data.job_id) throw new Error(data.error || 'Could not start filesystem check');
          const es = new EventSource(`/api/progress/${data.job_id}`);
          es.onmessage = e => {
            const msg = JSON.parse(e.data);
            if (msg.type === 'progress') {
              bubble.innerHTML = `<div class="status-text">${escapeHtml(msg.message)}</div>`;
              scrollBottom();
            } else if (msg.type === 'done') {
              es.close();
              bubble.innerHTML =
                '<div style="margin-bottom:4px"><strong>Filesystem check</strong></div>' +
                renderRow('Output volume', msg.output) +
                renderRow('Archive volume', msg.archive);
              scrollBottom();
            } else if (msg.type === 'error') {
              es.close();
              bubble.innerHTML = `<span style="color:var(--danger)">⚠ Filesystem check failed: ${escapeHtml(msg.message || 'unknown error')}</span>`;
              scrollBottom();
            }
          };
          es.onerror = () => {
            es.close();
            bubble.innerHTML = '<span style="color:var(--danger)">⚠ Lost connection to the filesystem check.</span>';
            scrollBottom();
          };
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
      return;
    }

    if (cmd === '/archive-explore') {
      renderArchiveBrowser(addMessage('bot', ''));
      return;
    }

    if (cmd === '/archive-session') {
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session to archive.');
        return;
      }
      const name = raw.trim().slice(parts[0].length).trim();
      const targets = [...state.sessionImages];
      const filenames = targets.map(url => decodeURIComponent(url.split('/').pop()));
      const bubble = addMessage('bot', '<div class="status-text">Archiving…</div>').parentElement.querySelector('.bubble');
      fetch('/api/archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'session', filenames, name }),
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || data.error) throw new Error(data.error || 'Archive failed');
          targets.forEach(removeImageFromChat);
          bubble.innerHTML = `Archived ${data.archived} image(s) to <code>${escapeHtml(data.folder)}</code> on the encrypted volume.`;
          scrollBottom();
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ Archive failed: ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
      return;
    }

    if (cmd === '/archive-today') {
      const name = raw.trim().slice(parts[0].length).trim();
      const bubble = addMessage('bot', '<div class="status-text">Archiving today\'s images…</div>').parentElement.querySelector('.bubble');
      fetch('/api/archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'today', name }),
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || data.error) throw new Error(data.error || 'Archive failed');
          if (!data.archived) {
            bubble.innerHTML = 'No images generated today to archive.';
            scrollBottom();
            return;
          }
          state.history.length = 0;
          state.historyIdx = -1;
          state.savedDraft = '';
          state.sessionImages.length = 0;
          state.fauxFullscreenEls.clear();
          document.body.style.overflow = '';
          messagesEl.innerHTML = '';
          addMessage('bot', `Archived ${data.archived} image(s) generated today to <code>${escapeHtml(data.folder)}</code> on the encrypted volume.`);
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ Archive failed: ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
      return;
    }

    if (cmd === '/archive-all') {
      const name = raw.trim().slice(parts[0].length).trim();
      addMessage('bot', 'This archives <strong>every</strong> image in the output folder to the encrypted volume and then <strong>removes the originals</strong>. Type <code>y</code> to confirm or <code>n</code> to cancel.');
      state.pendingConfirm = (answer) => {
        if (!/^y(es)?$/i.test(answer)) {
          addMessage('bot', 'Cancelled — nothing archived.');
          return;
        }
        const bubble = addMessage('bot', '<div class="status-text">Archiving all images…</div>').parentElement.querySelector('.bubble');
        fetch('/api/archive', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'all', name }),
        })
          .then(r => r.json().then(data => ({ ok: r.ok, data })))
          .then(({ ok, data }) => {
            if (!ok || data.error) throw new Error(data.error || 'Archive failed');
            state.history.length = 0;
            state.historyIdx = -1;
            state.savedDraft = '';
            state.sessionImages.length = 0;
            state.fauxFullscreenEls.clear();
            document.body.style.overflow = '';
            messagesEl.innerHTML = '';
            addMessage('bot', `Archived ${data.archived} image(s) from the output folder to <code>${escapeHtml(data.folder)}</code> on the encrypted volume.`);
          })
          .catch(err => {
            bubble.innerHTML = `<span style="color:var(--danger)">⚠ Archive failed: ${escapeHtml(err.message)}</span>`;
            scrollBottom();
          });
      };
      return;
    }

    if (cmd === '/clear') {
      state.fauxFullscreenEls.clear();
      document.body.style.overflow = '';
      messagesEl.innerHTML = '';
      addMessage('bot', 'Chat cleared. Settings, prompt history and session images preserved — describe the image you\'d like to generate.');
      return;
    }

    if (cmd === '/chat-summary') {
      showChatSummary();
      return;
    }

    if (cmd === '/settings-save') {
      addMessage('user', escapeHtml(raw), raw);
      state.settingsStack.push({
        workflow:                  state.currentWorkflow,
        faceWorkflow:              state.currentFaceWorkflow,
        upscaleWorkflow:           state.currentUpscaleWorkflow,
        image2imageWorkflow:       state.currentImage2ImageWorkflow,
        image2videoWorkflow:       state.currentImage2VideoWorkflow,
        text2videoWorkflow:        state.currentText2VideoWorkflow,
        t2vMode:                   state.t2vMode,
        inpaintingWorkflow:        state.currentInpaintingWorkflow,
        removalWorkflow:           state.currentRemovalWorkflow,
        resolution:                state.currentResolution ? { ...state.currentResolution } : null,
        generationSteps:           state.currentGenerationSteps,
        iterations:                state.iterations,
        currentDenoise:            { ...state.currentDenoise },
        videoSettings:             { ...state.currentVideoSettings },
        videoLock:                 state.videoLock,
        videoSteps:                state.currentVideoSteps,
        sequenceReplacements:      state.sequenceReplacements.slice(),
        image2imageReplacements:   state.image2imageReplacements.slice(),
        image2imageOverridePrompt: state.image2imageOverridePrompt,
        image2videoReplacements:   state.image2videoReplacements.slice(),
        image2videoOverridePrompt: state.image2videoOverridePrompt,
        references:                cloneReferences(state.references),
        faceDetailReplacements:    state.faceDetailReplacements.slice(),
        faceSuperN:                state.faceSuperN,
        faceMultiPrompts:          state.faceMultiPrompts.slice(),
        faceMultiMargin:           state.faceMultiMargin,
        autoFaceDetail:            state.autoFaceDetail,
        autoVideoSequence:         state.autoVideoSequence,
        videoStoryAuto:            state.videoStoryAuto,
        lastFaceDetailPrompt:      state.lastFaceDetailPrompt,
        lastVideoMeta:             state.lastVideoMeta,
        lastInpaintingPrompt:      state.lastInpaintingPrompt,
        extraPrompt:               state.extraPrompt,
      });
      addMessage('bot', `Settings snapshot saved (stack depth: ${state.settingsStack.length}).`);
      return;
    }

    if (cmd === '/settings-restore') {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.settingsStack.length) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Nothing to restore — settings stack is empty.</span>');
        return;
      }
      const s = state.settingsStack.pop();
      state.currentWorkflow             = s.workflow;
      state.currentFaceWorkflow         = s.faceWorkflow;
      state.currentUpscaleWorkflow      = s.upscaleWorkflow;
      state.currentImage2ImageWorkflow  = s.image2imageWorkflow;
      state.currentImage2VideoWorkflow  = s.image2videoWorkflow;
      state.currentText2VideoWorkflow   = s.text2videoWorkflow;
      // Guarded: a snapshot pushed before /t2v existed has no key, and treating
      // that as `undefined` would silently disable the mode on restore.
      if (s.t2vMode !== undefined) state.t2vMode = s.t2vMode;
      state.currentInpaintingWorkflow   = s.inpaintingWorkflow;
      state.currentRemovalWorkflow      = s.removalWorkflow;
      state.currentResolution           = s.resolution;
      state.currentGenerationSteps      = s.generationSteps;
      state.iterations                  = s.iterations;
      state.currentDenoise              = { ...DEFAULT_DENOISE, ...s.currentDenoise };
      state.currentVideoSettings        = { ...DEFAULT_VIDEO_SETTINGS, ...s.videoSettings };
      state.videoLock                   = s.videoLock;
      if (s.videoSteps !== undefined) state.currentVideoSteps = s.videoSteps;
      state.sequenceReplacements        = s.sequenceReplacements;
      state.image2imageReplacements     = s.image2imageReplacements;
      state.image2imageOverridePrompt   = s.image2imageOverridePrompt;
      state.image2videoReplacements     = s.image2videoReplacements;
      state.image2videoOverridePrompt   = s.image2videoOverridePrompt;
      // Guarded: snapshots pushed before /references existed have no key — leave the
      // current references untouched rather than clobbering them to empty.
      if (s.references !== undefined) state.references = cloneReferences(s.references);
      state.faceDetailReplacements      = s.faceDetailReplacements;
      if (s.faceSuperN !== undefined) state.faceSuperN = s.faceSuperN;
      // Guarded: snapshots pushed before the multi-face editor existed have no key.
      if (s.faceMultiPrompts !== undefined) state.faceMultiPrompts = s.faceMultiPrompts.slice();
      if (s.faceMultiMargin !== undefined) state.faceMultiMargin = s.faceMultiMargin;
      state.autoFaceDetail              = s.autoFaceDetail;
      // Guarded: snapshots pushed before /video-sequence-auto existed have no key.
      if (s.autoVideoSequence !== undefined) state.autoVideoSequence = s.autoVideoSequence;
      // Guarded: snapshots pushed before /video-story-auto existed have no key.
      if (s.videoStoryAuto !== undefined) state.videoStoryAuto = s.videoStoryAuto;
      state.lastFaceDetailPrompt        = s.lastFaceDetailPrompt;
      // Guarded: snapshots pushed before the Clone button existed have no key.
      if (s.lastVideoMeta !== undefined) state.lastVideoMeta = s.lastVideoMeta;
      state.lastInpaintingPrompt        = s.lastInpaintingPrompt;
      state.extraPrompt                 = s.extraPrompt;
      deps.updateHeaderStatus();
      addMessage('bot', `Settings restored from snapshot (stack depth: ${state.settingsStack.length}).`);
      return;
    }

    if (cmd === '/purge') {
      const bubble = addMessage('bot', '<div class="status-text">Freeing GPU memory…</div><div class="dots"><span></span><span></span><span></span></div>').parentElement.querySelector('.bubble');
      const server = state.currentServer ? state.currentServer.address : null;
      fetch('/api/purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(server ? { server } : {}),
      })
      .then(r => r.json())
      .then(data => {
        if (data.error) throw new Error(data.error);
        bubble.innerHTML = 'GPU memory freed.';
        scrollBottom();
      })
      .catch(err => {
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ Purge failed: ${escapeHtml(err.message)}</span>`;
        scrollBottom();
      });
      return;
    }

    if (cmd === '/logoff') {
      const bubble = addMessage('bot', '<div class="status-text">Locking the appliance\u2026</div>').parentElement.querySelector('.bubble');
      fetch('/api/logoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || !data.ok) throw new Error(data.error || 'Could not lock the appliance.');
          bubble.innerHTML = '<span style="color:var(--ok)">\u2713</span> Volumes closed \u2014 signing out\u2026';
          scrollBottom();
          window.location.href = '/login';
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">\u26a0 ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
      return;
    }

    if (cmd === '/lora') {
      addMessage('bot', 'Type <code>/lora</code> followed by a search term while writing a prompt, then pick a LoRA from the list — it inserts a <code>&lt;lora:name:strength&gt;</code> tag at the cursor.');
      return;
    }

    if (cmd === '/image-settings') {
      addMessage('user', escapeHtml(raw), raw);
      const DEFAULT_RES = { width: 1365, height: 768 };
      const work = {
        width:  state.currentResolution ? state.currentResolution.width  : DEFAULT_RES.width,
        height: state.currentResolution ? state.currentResolution.height : DEFAULT_RES.height,
        useDefaultRes: !state.currentResolution,
        steps: state.currentGenerationSteps !== null ? state.currentGenerationSteps : 20,
        useDefaultSteps: state.currentGenerationSteps === null,
      };

      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:6px';

      const resRow = document.createElement('div');
      resRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--g-300);flex-wrap:wrap';
      const resLbl = document.createElement('span');
      resLbl.textContent = 'Resolution:';
      resLbl.style.cssText = 'min-width:92px;color:var(--g-400)';
      const mkDim = key => {
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.style.cssText = 'width:62px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:2px 4px;font-size:0.85rem;text-align:center';
        inp.addEventListener('change', () => {
          const v = parseInt(inp.value, 10);
          if (!isNaN(v)) work[key] = Math.min(8192, Math.max(64, v));
          inp.value = String(work[key]);
          work.useDefaultRes = false;
          defaultResBox.checked = false;
        });
        return inp;
      };
      const widthInp  = mkDim('width');
      const heightInp = mkDim('height');
      const times = document.createElement('span');
      times.textContent = '×';
      times.style.color = 'var(--g-700)';
      const flipBtn = document.createElement('button');
      flipBtn.textContent = '⇄';
      flipBtn.className = 'sel-btn';
      flipBtn.title = 'Swap width and height';
      flipBtn.style.cssText = 'flex:none;width:30px;padding:2px 0;font-size:0.95rem;line-height:1';
      const refreshRes = () => { widthInp.value = String(work.width); heightInp.value = String(work.height); };
      flipBtn.addEventListener('click', () => {
        [work.width, work.height] = [work.height, work.width];
        work.useDefaultRes = false;
        defaultResBox.checked = false;
        refreshRes();
      });
      resRow.appendChild(resLbl); resRow.appendChild(widthInp); resRow.appendChild(times);
      resRow.appendChild(heightInp); resRow.appendChild(flipBtn);
      wrap.appendChild(resRow);

      const presetRow = document.createElement('div');
      presetRow.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:0.8rem;flex-wrap:wrap;padding-left:100px';
      const setRes = (w, h) => {
        work.width = w; work.height = h;
        work.useDefaultRes = false;
        defaultResBox.checked = false;
        refreshRes();
      };
      const mkPreset = (label, onClick) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.className = 'sel-btn';
        b.style.cssText = 'flex:none;padding:2px 8px;font-size:0.78rem;color:var(--g-400)';
        b.addEventListener('click', onClick);
        return b;
      };
      Object.entries(RESOLUTION_PRESETS).forEach(([key, p]) => {
        presetRow.appendChild(mkPreset(key, () => setRes(p.width, p.height)));
      });
      presetRow.appendChild(mkPreset('phone', () => {
        const dpr  = window.devicePixelRatio || 1;
        const snap = v => Math.round(v / 8) * 8;
        const physW = snap(window.screen.width  * dpr);
        const physH = snap(window.screen.height * dpr);
        setRes(Math.min(physW, physH), Math.max(physW, physH));
      }));
      wrap.appendChild(presetRow);

      const defaultResRow = document.createElement('label');
      defaultResRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.82rem;color:var(--g-300);cursor:pointer;padding-left:100px';
      const defaultResBox = document.createElement('input');
      defaultResBox.type = 'checkbox';
      defaultResBox.checked = work.useDefaultRes;
      defaultResBox.style.cssText = 'width:14px;height:14px;accent-color:var(--neon-2);cursor:pointer';
      defaultResBox.addEventListener('change', () => { work.useDefaultRes = defaultResBox.checked; });
      const defaultResLbl = document.createElement('span');
      defaultResLbl.innerHTML = 'Use workflow default <span style="color:var(--g-700)">— ignore the resolution above</span>';
      defaultResRow.appendChild(defaultResBox); defaultResRow.appendChild(defaultResLbl);
      wrap.appendChild(defaultResRow);

      const stepsRow = document.createElement('div');
      stepsRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--g-300);margin-top:4px';
      const stepsLbl = document.createElement('span');
      stepsLbl.textContent = 'Steps:';
      stepsLbl.style.cssText = 'min-width:92px;color:var(--g-400)';
      const stepsSlider = document.createElement('input');
      stepsSlider.type = 'range';
      stepsSlider.min = '1'; stepsSlider.max = '100'; stepsSlider.step = '1';
      stepsSlider.value = String(work.steps);
      stepsSlider.style.cssText = 'width:130px;accent-color:var(--neon-2);cursor:pointer';
      const stepsInp = document.createElement('input');
      stepsInp.type = 'text';
      stepsInp.value = String(work.steps);
      stepsInp.style.cssText = 'width:52px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:2px 4px;font-size:0.85rem;text-align:center';
      const onStepsEdit = v => {
        const n = parseInt(v, 10);
        if (isNaN(n)) { stepsInp.value = String(work.steps); return; }
        work.steps = Math.min(200, Math.max(1, n));
        stepsInp.value = String(work.steps);
        stepsSlider.value = String(Math.min(100, work.steps));
        work.useDefaultSteps = false;
        defaultStepsBox.checked = false;
      };
      stepsSlider.addEventListener('input', () => onStepsEdit(stepsSlider.value));
      stepsInp.addEventListener('change', () => onStepsEdit(stepsInp.value));
      stepsRow.appendChild(stepsLbl); stepsRow.appendChild(stepsSlider); stepsRow.appendChild(stepsInp);
      wrap.appendChild(stepsRow);

      const defaultStepsRow = document.createElement('label');
      defaultStepsRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.82rem;color:var(--g-300);cursor:pointer;padding-left:100px';
      const defaultStepsBox = document.createElement('input');
      defaultStepsBox.type = 'checkbox';
      defaultStepsBox.checked = work.useDefaultSteps;
      defaultStepsBox.style.cssText = 'width:14px;height:14px;accent-color:var(--neon-2);cursor:pointer';
      defaultStepsBox.addEventListener('change', () => { work.useDefaultSteps = defaultStepsBox.checked; });
      const defaultStepsLbl = document.createElement('span');
      defaultStepsLbl.innerHTML = 'Use workflow default <span style="color:var(--g-700)">— does not affect face-detail, upscale, image2image or image2video</span>';
      defaultStepsRow.appendChild(defaultStepsBox); defaultStepsRow.appendChild(defaultStepsLbl);
      wrap.appendChild(defaultStepsRow);

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;margin-top:4px';
      const applyBtn = document.createElement('button');
      applyBtn.textContent = 'Apply';
      applyBtn.className = 'sel-btn';
      applyBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem';
      const resetBtn = document.createElement('button');
      resetBtn.textContent = 'Reset to defaults';
      resetBtn.className = 'sel-btn';
      resetBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem;color:var(--g-400)';
      applyBtn.addEventListener('click', () => {
        state.currentResolution = work.useDefaultRes ? null : { width: work.width, height: work.height };
        state.currentGenerationSteps = work.useDefaultSteps ? null : work.steps;
        const resTxt = state.currentResolution
          ? `<strong style="color:var(--neon)">${state.currentResolution.width}×${state.currentResolution.height}</strong>`
          : '<span style="color:var(--g-700)">workflow default</span>';
        const stepsTxt = state.currentGenerationSteps !== null
          ? `<strong style="color:var(--neon)">${state.currentGenerationSteps}</strong>`
          : '<span style="color:var(--g-700)">workflow default</span>';
        addMessage('bot', `Image settings set — Resolution ${resTxt} · Steps ${stepsTxt}`);
        scrollBottom();
      });
      resetBtn.addEventListener('click', () => {
        work.width = DEFAULT_RES.width; work.height = DEFAULT_RES.height;
        work.useDefaultRes = false;
        work.steps = 20; work.useDefaultSteps = true;
        defaultResBox.checked = false;
        defaultStepsBox.checked = true;
        stepsSlider.value = String(work.steps);
        stepsInp.value = String(work.steps);
        refreshRes();
      });
      btnRow.appendChild(applyBtn);
      btnRow.appendChild(resetBtn);
      wrap.appendChild(btnRow);

      refreshRes();
      const bubble = addMessage('bot', '<strong>Image settings</strong> <span style="color:var(--g-700)">(image generation)</span>').parentElement.querySelector('.bubble');
      bubble.appendChild(wrap);
      scrollBottom();
      return;
    }

    if (cmd === '/iterations') {
      if (!parts[1]) {
        addMessage('bot', `Each prompt currently generates <strong style="color:var(--neon)">${state.iterations}</strong> image(s).<br>Usage: <code>/iterations &lt;n&gt;</code> — e.g. <code>/iterations 8</code>`);
        return;
      }
      const n = parseInt(parts[1], 10);
      if (isNaN(n) || n < 1 || n > 64) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Iterations must be a number between 1 and 64.</span>');
        return;
      }
      state.iterations = n;
      state.iterationsFromSequence = false;
      addMessage('bot', `Each prompt will now generate <strong style="color:var(--neon)">${state.iterations}</strong> image(s)${n > 1 ? ', one after another' : ''}.`);
      return;
    }

    if (cmd === '/denoise') {
      addMessage('user', escapeHtml(raw), raw);
      const DENOISE_ROWS = [
        { key: 'face',        label: 'Face-detailer' },
        { key: 'image2image', label: 'Image2image'   },
        { key: 'inpaint',     label: 'Inpainting'    },
        { key: 'upscale',     label: 'Upscale'       },
      ];
      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:6px';
      const sliders = {};
      const inputs  = {};
      DENOISE_ROWS.forEach(({ key, label }) => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--g-300)';
        const lbl = document.createElement('span');
        lbl.textContent = label + ':';
        lbl.style.cssText = 'min-width:110px;color:var(--g-400)';
        const sl = document.createElement('input');
        sl.type = 'range'; sl.min = '0.01'; sl.max = '1'; sl.step = '0.01';
        sl.value = state.currentDenoise[key].toFixed(2);
        sl.style.cssText = 'width:130px;accent-color:var(--neon-2);cursor:pointer';
        const inp = document.createElement('input');
        inp.type = 'text'; inp.value = state.currentDenoise[key].toFixed(2);
        inp.style.cssText = 'width:44px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:2px 4px;font-size:0.85rem;text-align:center';
        sl.addEventListener('input', () => { inp.value = parseFloat(sl.value).toFixed(2); });
        inp.addEventListener('change', () => {
          let v = parseFloat(inp.value);
          if (isNaN(v)) v = state.currentDenoise[key];
          v = Math.min(1, Math.max(0.01, Math.round(v * 100) / 100));
          inp.value = v.toFixed(2);
          sl.value  = v.toFixed(2);
        });
        sliders[key] = sl; inputs[key] = inp;
        row.appendChild(lbl); row.appendChild(sl); row.appendChild(inp);
        wrap.appendChild(row);
      });
      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;margin-top:4px';
      const applyBtn = document.createElement('button');
      applyBtn.textContent = 'Apply';
      applyBtn.className = 'sel-btn';
      applyBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem';
      const resetBtn = document.createElement('button');
      resetBtn.textContent = 'Reset to defaults';
      resetBtn.className = 'sel-btn';
      resetBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem;color:var(--g-400)';
      applyBtn.addEventListener('click', () => {
        DENOISE_ROWS.forEach(({ key }) => {
          state.currentDenoise[key] = parseFloat(sliders[key].value);
        });
        const summary = DENOISE_ROWS.map(({ key, label }) =>
          `${label}: <strong style="color:var(--neon)">${state.currentDenoise[key].toFixed(2)}</strong>`).join(' · ');
        addMessage('bot', `Denoise defaults set — ${summary}`);
        scrollBottom();
      });
      resetBtn.addEventListener('click', () => {
        state.currentDenoise = { ...DEFAULT_DENOISE };
        DENOISE_ROWS.forEach(({ key }) => {
          sliders[key].value = DEFAULT_DENOISE[key].toFixed(2);
          inputs[key].value  = DEFAULT_DENOISE[key].toFixed(2);
        });
        addMessage('bot', 'Denoise defaults reset to: Face-detailer <strong style="color:var(--neon)">0.35</strong> · Image2image <strong style="color:var(--neon)">0.30</strong> · Inpainting <strong style="color:var(--neon)">0.45</strong> · Upscale <strong style="color:var(--neon)">0.15</strong>');
        scrollBottom();
      });
      btnRow.appendChild(applyBtn);
      btnRow.appendChild(resetBtn);
      wrap.appendChild(btnRow);
      const bubble = addMessage('bot', '<strong>Denoise defaults</strong>').parentElement.querySelector('.bubble');
      bubble.appendChild(wrap);
      scrollBottom();
      return;
    }

    if (cmd === '/video-settings') {
      addMessage('user', escapeHtml(raw), raw);
      const VIDEO_ROWS = [
        { key: 'duration', label: 'Duration (s)' },
        { key: 'frames',   label: 'Frames'       },
        { key: 'fps',      label: 'FPS'          },
      ];
      const work    = { ...state.currentVideoSettings };
      let   lockSel = state.videoLock;
      // Collapse a pre-upgrade session's stacked accelerators (see activeAccelerator)
      // down to the one in force, so the ticks below match what is actually sent.
      const collapseAccels = () => {
        const winner = activeAccelerator(work);
        VIDEO_OPTIMIZATIONS.forEach(o => {
          if (o.steps && (!winner || o.steps !== winner.steps)) work[o.stateKey] = false;
        });
      };
      collapseAccels();
      // Steps override is kept out of `work` (which is spread wholesale into
      // state.currentVideoSettings on Apply) — it has its own state field.
      // With an accelerator LoRA on and no explicit override the template's baked-in
      // steps are wrong for it, so the panel opens pre-filled at that LoRA's count.
      const accelSteps = () => {
        const accel = activeAccelerator(work);
        return { steps: accel ? accel.steps : BASE_VIDEO_STEPS, useDefault: !accel };
      };
      const stepsWork = state.currentVideoSteps !== null
        ? { steps: state.currentVideoSteps, useDefault: false }
        : accelSteps();
      const els = {};

      const wrap = document.createElement('div');
      wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:6px';

      function refresh() {
        VIDEO_ROWS.forEach(({ key }) => {
          const locked = lockSel === key;
          const { lockBtn, slider, input } = els[key];
          lockBtn.textContent = locked ? '🔒' : '🔓';
          lockBtn.title = locked ? `${key} is locked — drag the others` : `lock ${key}`;
          slider.disabled = locked;
          input.disabled  = locked;
          slider.style.opacity = locked ? '0.35' : '';
          slider.value = String(work[key]);
          input.value  = key === 'duration' ? fmtDuration(work[key]) : String(work[key]);
        });
      }

      function onEdit(key, rawVal) {
        const v = parseFloat(rawVal);
        if (isNaN(v)) { refresh(); return; }
        work[key] = clampVideo(key, v);
        recomputeVideo(work, lockSel, key);
        refresh();
      }

      VIDEO_ROWS.forEach(({ key, label }) => {
        const lim = VIDEO_LIMITS[key];
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--g-300)';

        const lockBtn = document.createElement('button');
        lockBtn.className = 'sel-btn';
        lockBtn.style.cssText = 'flex:none;width:30px;padding:2px 0;font-size:0.95rem;line-height:1';
        lockBtn.addEventListener('click', () => {
          if (lockSel === key) return;
          lockSel = key;
          refresh();
        });

        const lbl = document.createElement('span');
        lbl.textContent = label + ':';
        lbl.style.cssText = 'min-width:92px;color:var(--g-400)';

        const slider = document.createElement('input');
        slider.type = 'range';
        slider.min = String(lim.min); slider.max = String(lim.max);
        slider.step = key === 'duration' ? '0.1' : '1';
        slider.style.cssText = 'width:130px;accent-color:var(--neon-2);cursor:pointer';
        slider.addEventListener('input', () => onEdit(key, slider.value));

        const input = document.createElement('input');
        input.type = 'text';
        input.style.cssText = 'width:52px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:2px 4px;font-size:0.85rem;text-align:center';
        input.addEventListener('change', () => onEdit(key, input.value));

        els[key] = { lockBtn, slider, input };
        row.appendChild(lockBtn); row.appendChild(lbl); row.appendChild(slider); row.appendChild(input);
        wrap.appendChild(row);
      });

      const resRow = document.createElement('div');
      resRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--g-300)';
      const resLbl = document.createElement('span');
      resLbl.textContent = 'Resolution:';
      resLbl.style.cssText = 'min-width:92px;color:var(--g-400)';
      const mkDim = key => {
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.style.cssText = 'width:58px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:2px 4px;font-size:0.85rem;text-align:center';
        inp.addEventListener('change', () => {
          const v = parseFloat(inp.value);
          if (!isNaN(v)) work[key] = clampVideo(key, v);
          inp.value = String(work[key]);
        });
        return inp;
      };
      const widthInp  = mkDim('width');
      const heightInp = mkDim('height');
      const times = document.createElement('span');
      times.textContent = '×';
      times.style.color = 'var(--g-700)';
      const flipBtn = document.createElement('button');
      flipBtn.textContent = '⇄';
      flipBtn.className = 'sel-btn';
      flipBtn.title = 'Swap width and height';
      flipBtn.style.cssText = 'flex:none;width:30px;padding:2px 0;font-size:0.95rem;line-height:1';
      const refreshRes = () => { widthInp.value = String(work.width); heightInp.value = String(work.height); };
      flipBtn.addEventListener('click', () => { [work.width, work.height] = [work.height, work.width]; refreshRes(); });
      resRow.appendChild(resLbl); resRow.appendChild(widthInp); resRow.appendChild(times);
      resRow.appendChild(heightInp); resRow.appendChild(flipBtn);
      wrap.appendChild(resRow);
      refreshRes();

      const presetRow = document.createElement('div');
      presetRow.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:0.8rem;flex-wrap:wrap;padding-left:100px';
      const setRes = (w, h) => {
        work.width  = clampVideo('width',  w);
        work.height = clampVideo('height', h);
        refreshRes();
      };
      const mkPreset = (label, onClick) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.className = 'sel-btn';
        b.style.cssText = 'flex:none;padding:2px 8px;font-size:0.78rem;color:var(--g-400)';
        b.addEventListener('click', onClick);
        return b;
      };
      Object.entries(VIDEO_RESOLUTION_PRESETS).forEach(([key, p]) => {
        presetRow.appendChild(mkPreset(key, () => setRes(p.width, p.height)));
      });
      presetRow.appendChild(mkPreset('phone', () => {
        const dpr  = window.devicePixelRatio || 1;
        const snap = v => Math.round(v / 16) * 16;
        const physW = snap(window.screen.width  * dpr);
        const physH = snap(window.screen.height * dpr);
        setRes(Math.min(physW, physH), Math.max(physW, physH));
      }));
      wrap.appendChild(presetRow);

      // Every boolean row goes through one factory, and every box it makes is
      // registered in `boxes` so Reset can re-sync them all — forgetting one is how a
      // stale tick survives a Reset.
      const boxes = [];
      const mkCheckbox = (key, labelHtml, onToggle) => {
        const row = document.createElement('label');
        row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--g-300);cursor:pointer';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = work[key] !== false;
        box.style.cssText = 'width:15px;height:15px;accent-color:var(--neon-2);cursor:pointer';
        box.addEventListener('change', () => {
          work[key] = box.checked;
          if (onToggle) onToggle(box.checked);
        });
        const lbl = document.createElement('span');
        lbl.innerHTML = labelHtml;
        row.appendChild(box); row.appendChild(lbl);
        boxes.push({ key, box });
        wrap.appendChild(row);
        return box;
      };

      mkCheckbox('audio', 'Audio <span style="color:var(--g-700)">— off asks for a silent clip (soundscape &amp; music sent as N/A)</span>');

      const stepsRow = document.createElement('div');
      stepsRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--g-300);margin-top:4px';
      const stepsLbl = document.createElement('span');
      stepsLbl.textContent = 'Steps:';
      stepsLbl.style.cssText = 'min-width:92px;color:var(--g-400)';
      const stepsSlider = document.createElement('input');
      stepsSlider.type = 'range';
      stepsSlider.min = '1'; stepsSlider.max = '100'; stepsSlider.step = '1';
      stepsSlider.value = String(stepsWork.steps);
      stepsSlider.style.cssText = 'width:130px;accent-color:var(--neon-2);cursor:pointer';
      const stepsInp = document.createElement('input');
      stepsInp.type = 'text';
      stepsInp.value = String(stepsWork.steps);
      stepsInp.style.cssText = 'width:52px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:2px 4px;font-size:0.85rem;text-align:center';
      // Sync all three steps controls from stepsWork. Shared by manual edits, the
      // Turbo checkbox and Reset, so they cannot drift apart.
      const refreshSteps = () => {
        stepsInp.value = String(stepsWork.steps);
        stepsSlider.value = String(Math.min(100, stepsWork.steps));
        defaultStepsBox.checked = stepsWork.useDefault;
      };
      const onStepsEdit = v => {
        const n = parseInt(v, 10);
        if (isNaN(n)) { stepsInp.value = String(stepsWork.steps); return; }
        stepsWork.steps = Math.min(200, Math.max(1, n));
        stepsWork.useDefault = false;
        refreshSteps();
      };
      stepsSlider.addEventListener('input', () => onStepsEdit(stepsSlider.value));
      stepsInp.addEventListener('change', () => onStepsEdit(stepsInp.value));
      stepsRow.appendChild(stepsLbl); stepsRow.appendChild(stepsSlider); stepsRow.appendChild(stepsInp);
      wrap.appendChild(stepsRow);

      const defaultStepsRow = document.createElement('label');
      defaultStepsRow.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.82rem;color:var(--g-300);cursor:pointer;padding-left:100px';
      const defaultStepsBox = document.createElement('input');
      defaultStepsBox.type = 'checkbox';
      defaultStepsBox.checked = stepsWork.useDefault;
      defaultStepsBox.style.cssText = 'width:14px;height:14px;accent-color:var(--neon-2);cursor:pointer';
      defaultStepsBox.addEventListener('change', () => { stepsWork.useDefault = defaultStepsBox.checked; });
      const defaultStepsLbl = document.createElement('span');
      defaultStepsLbl.innerHTML = 'Use workflow default <span style="color:var(--g-700)">— ignore the steps above</span>';
      defaultStepsRow.appendChild(defaultStepsBox); defaultStepsRow.appendChild(defaultStepsLbl);
      wrap.appendChild(defaultStepsRow);

      const optsHdr = document.createElement('div');
      optsHdr.style.cssText = 'font-size:0.82rem;color:var(--g-400);margin-top:8px';
      optsHdr.innerHTML = 'Optimisations <span style="color:var(--g-700)">— trade quality for speed; the accelerator LoRAs are mutually exclusive</span>';
      wrap.appendChild(optsHdr);
      VIDEO_OPTIMIZATIONS.forEach(({ stateKey, label, steps, hint: optHint }) => {
        const labelHtml = escapeHtml(label) +
          (optHint ? ` <span style="color:var(--g-700)">— ${escapeHtml(optHint)}</span>` : '');
        // An accelerator carries its step count with it: the LoRA at the template's
        // baked-in steps is wasted work, and the template's steps without the LoRA
        // is mush. An explicit steps edit afterwards still wins.
        mkCheckbox(stateKey, labelHtml, steps ? on => {
          if (on) {
            // Accelerators of a different step count cannot be stacked with this one.
            VIDEO_OPTIMIZATIONS.forEach(o => {
              if (!o.steps || o.stateKey === stateKey || o.steps === steps) return;
              work[o.stateKey] = false;
              const reg = boxes.find(b => b.key === o.stateKey);
              if (reg) reg.box.checked = false;
            });
          }
          Object.assign(stepsWork, accelSteps());
          refreshSteps();
        } : null);
      });

      const hint = document.createElement('div');
      hint.style.cssText = 'font-size:0.78rem;color:var(--g-700);margin-top:2px';
      hint.innerHTML = 'Lock one value (🔒), then drag or type the others — the third follows so that <code>frames = duration × fps</code>.';
      wrap.appendChild(hint);

      const btnRow = document.createElement('div');
      btnRow.style.cssText = 'display:flex;gap:8px;margin-top:4px';
      const applyBtn = document.createElement('button');
      applyBtn.textContent = 'Apply';
      applyBtn.className = 'sel-btn';
      applyBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem';
      const resetBtn = document.createElement('button');
      resetBtn.textContent = 'Reset to defaults';
      resetBtn.className = 'sel-btn';
      resetBtn.style.cssText = 'flex:none;padding:4px 14px;font-size:0.85rem;color:var(--g-400)';
      applyBtn.addEventListener('click', () => {
        state.currentVideoSettings = { ...work };
        state.videoLock = lockSel;
        state.currentVideoSteps = stepsWork.useDefault ? null : stepsWork.steps;
        const stepsTxt = state.currentVideoSteps !== null
          ? `<strong style="color:var(--neon)">${state.currentVideoSteps}</strong>`
          : '<span style="color:var(--g-700)">workflow default</span>';
        addMessage('bot', `Video settings set — Duration <strong style="color:var(--neon)">${fmtDuration(work.duration)}s</strong> · Frames <strong style="color:var(--neon)">${work.frames}</strong> · FPS <strong style="color:var(--neon)">${work.fps}</strong> · Resolution <strong style="color:var(--neon)">${work.width}×${work.height}</strong> · Audio <strong style="color:var(--neon)">${work.audio !== false ? 'on' : 'off'}</strong> · Steps ${stepsTxt} <span style="color:var(--g-700)">(🔒 ${lockSel})</span>`);
        const off = VIDEO_OPTIMIZATIONS.filter(o => work[o.stateKey] === false);
        addMessage('bot', off.length
          ? `Optimisations bypassed: <strong style="color:var(--neon)">${off.map(o => escapeHtml(o.label)).join(', ')}</strong>`
          : `All <strong style="color:var(--neon)">${VIDEO_OPTIMIZATIONS.length}</strong> optimisations on <span style="color:var(--g-700)">— fast preview quality</span>`);
        scrollBottom();
      });
      resetBtn.addEventListener('click', () => {
        Object.assign(work, DEFAULT_VIDEO_SETTINGS);
        lockSel = 'fps';
        boxes.forEach(({ key, box }) => { box.checked = work[key] !== false; });
        // Defaults have an accelerator on, so the steps override follows it.
        Object.assign(stepsWork, accelSteps());
        refreshSteps();
        refreshRes();
        refresh();
      });
      btnRow.appendChild(applyBtn);
      btnRow.appendChild(resetBtn);
      wrap.appendChild(btnRow);

      refresh();
      const bubble = addMessage('bot', '<strong>Video settings</strong> <span style="color:var(--g-700)">(image2video)</span>').parentElement.querySelector('.bubble');
      bubble.appendChild(wrap);
      scrollBottom();
      return;
    }

    if (cmd === '/alias-create') {
      const argStr = raw.slice('/alias-create'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!argStr) {
        addMessage('bot', 'Usage: <code>/alias-create &lt;word&gt; &lt;expansion&gt;</code><br>' +
          'e.g. <code>/alias-create prophoto "Professional Photo, Medium format look"</code><br>' +
          'Quotes around the expansion are optional but useful when it contains special characters.');
        return;
      }
      const spaceIdx = argStr.indexOf(' ');
      if (spaceIdx === -1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a word and an expansion — e.g. <code>/alias-create prophoto "Professional Photo, Medium format look"</code></span>');
        return;
      }
      const aliasFrom = argStr.slice(0, spaceIdx);
      let aliasTo = argStr.slice(spaceIdx + 1).trim();
      if ((aliasTo.startsWith('"') && aliasTo.endsWith('"')) ||
          (aliasTo.startsWith("'") && aliasTo.endsWith("'"))) {
        aliasTo = aliasTo.slice(1, -1).trim();
      } else if (aliasTo.startsWith('"') || aliasTo.startsWith("'")) {
        aliasTo = aliasTo.slice(1).trim();
      }
      if (!aliasTo) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Expansion cannot be empty.</span>');
        return;
      }
      const bubble = addMessage('bot', '<div class="status-text">Saving alias…</div>').parentElement.querySelector('.bubble');
      fetch('/api/aliases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: aliasFrom, to: aliasTo }),
      })
      .then(parseJsonResponse)
      .then(data => {
        if (data.error) throw new Error(data.error);
        state.ALIASES[aliasFrom] = aliasTo;
        const verb = data.updated ? 'Updated' : 'Created';
        bubble.innerHTML = `${verb} alias: <code>${escapeHtml(aliasFrom)}</code> → <code>${escapeHtml(aliasTo)}</code>`;
        scrollBottom();
      })
      .catch(err => {
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
        scrollBottom();
      });
      return;
    }

    if (cmd === '/alias-list') {
      addMessage('user', escapeHtml(raw), raw);
      const entries = Object.entries(state.ALIASES).sort(([a], [b]) => a.localeCompare(b));
      if (!entries.length) {
        addMessage('bot', 'No aliases defined. Use <code>/alias-create &lt;word&gt; &lt;expansion&gt;</code> to create one.');
        return;
      }
      const bubble = addMessage('bot', '').parentElement.querySelector('.bubble');
      const header = document.createElement('strong');
      header.textContent = `Aliases (${entries.length}):`;
      const selList = document.createElement('div');
      selList.className = 'sel-list';
      selList.style.cssText = 'margin-top:8px;gap:4px';

      entries.forEach(([k, v]) => {
        const row = document.createElement('div');
        row.className = 'sel-row';

        const label = document.createElement('div');
        label.style.cssText = 'font-size:0.85rem;color:var(--g-400);flex:1;min-width:0;overflow-wrap:break-word';
        label.innerHTML = `<code>${escapeHtml(k)}</code> → <code>${escapeHtml(v)}</code>`;

        const delBtn = document.createElement('button');
        delBtn.className = 'sel-del-btn';
        delBtn.title = 'Delete alias';
        delBtn.innerHTML = '&#128465;&#xFE0E;';
        delBtn.addEventListener('click', e => {
          e.stopPropagation();
          delBtn.disabled = true;
          delBtn.style.opacity = '0.4';
          fetch('/api/aliases/' + encodeURIComponent(k), { method: 'DELETE' })
          .then(parseJsonResponse)
          .then(data => {
            if (data.error) throw new Error(data.error);
            delete state.ALIASES[k];
            row.remove();
            if (!selList.querySelector('.sel-row')) {
              bubble.innerHTML = 'No aliases defined. Use <code>/alias-create &lt;word&gt; &lt;expansion&gt;</code> to create one.';
            } else {
              header.textContent = `Aliases (${selList.querySelectorAll('.sel-row').length}):`;
            }
            scrollBottom();
          })
          .catch(err => {
            delBtn.disabled = false;
            delBtn.style.opacity = '';
            addMessage('bot', `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`);
            scrollBottom();
          });
        });

        row.appendChild(label);
        row.appendChild(delBtn);
        selList.appendChild(row);
      });

      bubble.appendChild(header);
      bubble.appendChild(selList);
      scrollBottom();
      return;
    }

    if (cmd === '/macro-create') {
      addMessage('user', escapeHtml(raw), raw);
      const macroName = parts[1];
      if (!macroName) {
        addMessage('bot', 'Usage: <code>/macro-create &lt;name&gt;</code> — opens an editor to define the macro steps.<br>' +
          'e.g. <code>/macro-create mymacro</code><br>' +
          'Run the macro later by typing <code>#mymacro</code>.');
        return;
      }
      if (macroName.includes('/')) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Macro name cannot contain slashes.</span>');
        return;
      }
      const bubble = addMessage('bot', '').parentElement.querySelector('.bubble');
      renderMacroEditor(bubble, macroName, state.MACROS[macroName] || []);
      return;
    }

    if (cmd === '/macro-list') {
      addMessage('user', escapeHtml(raw), raw);
      const entries = Object.entries(state.MACROS).sort(([a], [b]) => a.localeCompare(b));
      if (!entries.length) {
        addMessage('bot', 'No macros defined. Use <code>/macro-create &lt;name&gt;</code> to create one.');
        return;
      }
      const bubble = addMessage('bot', '').parentElement.querySelector('.bubble');
      const header = document.createElement('strong');
      header.textContent = `Macros (${entries.length}):`;
      const selList = document.createElement('div');
      selList.className = 'sel-list';
      selList.style.cssText = 'margin-top:8px;gap:4px';

      entries.forEach(([name, macroStepList]) => {
        const row = document.createElement('div');
        row.className = 'sel-row';

        const label = document.createElement('div');
        label.style.cssText = 'font-size:0.85rem;color:var(--g-400);flex:1;min-width:0;overflow-wrap:break-word';
        label.innerHTML = `<code>#${escapeHtml(name)}</code> <span style="color:var(--g-700)">— ${macroStepList.length} step(s)</span>`;

        const editBtn = document.createElement('button');
        editBtn.className = 'sel-del-btn';
        editBtn.title = 'Edit macro';
        editBtn.innerHTML = '&#9999;&#xFE0E;';
        editBtn.addEventListener('click', e => {
          e.stopPropagation();
          const savedChildren = Array.from(bubble.childNodes).map(n => n.cloneNode(true));
          bubble.innerHTML = '';
          renderMacroEditor(bubble, name, state.MACROS[name] || [], () => {
            bubble.innerHTML = '';
            savedChildren.forEach(n => bubble.appendChild(n));
            scrollBottom();
          });
        });

        const cloneBtn = document.createElement('button');
        cloneBtn.className = 'sel-del-btn';
        cloneBtn.title = 'Clone macro';
        cloneBtn.innerHTML = '&#128203;&#xFE0E;';
        cloneBtn.addEventListener('click', e => {
          e.stopPropagation();
          if (row.nextElementSibling?.classList.contains('clone-input-row')) return;
          const inputRow = document.createElement('div');
          inputRow.className = 'clone-input-row';
          inputRow.style.cssText = 'display:flex;gap:6px;padding:4px 6px;align-items:center';
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.placeholder = 'New macro name…';
          inp.value = name + '-copy';
          inp.style.cssText = 'flex:1;min-width:0;background:var(--g-900);color:var(--g-200);border:1px solid var(--g-800);border-radius:4px;padding:3px 6px;font-size:0.8rem';
          const okBtn = document.createElement('button');
          okBtn.className = 'sel-del-btn';
          okBtn.textContent = 'Clone';
          okBtn.style.cssText = 'font-size:0.75rem;padding:2px 8px';
          const cancelClone = document.createElement('button');
          cancelClone.className = 'sel-del-btn';
          cancelClone.textContent = 'Cancel';
          cancelClone.style.cssText = 'font-size:0.75rem;padding:2px 8px';
          const doClone = () => {
            const newName = inp.value.trim();
            if (!newName) { inp.focus(); return; }
            if (newName === name) {
              inp.style.borderColor = 'var(--danger)';
              inp.title = 'Choose a different name';
              inp.focus();
              return;
            }
            okBtn.disabled = true;
            cancelClone.disabled = true;
            const steps = state.MACROS[name] || [];
            fetch('/api/macros', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: newName, steps }),
            })
            .then(parseJsonResponse)
            .then(data => {
              if (data.error) throw new Error(data.error);
              state.MACROS[newName] = steps.slice();
              inputRow.remove();
              // Insert a new row for the clone directly after this one
              const cloneRow = document.createElement('div');
              cloneRow.className = 'sel-row';
              const cloneLabel = document.createElement('div');
              cloneLabel.style.cssText = label.style.cssText;
              cloneLabel.innerHTML = `<code>#${escapeHtml(newName)}</code> <span style="color:var(--g-700)">— ${steps.length} step(s)</span>`;
              cloneRow.appendChild(cloneLabel);
              cloneRow.appendChild(cloneBtn.cloneNode(true));
              row.insertAdjacentElement('afterend', cloneRow);
              header.textContent = `Macros (${selList.querySelectorAll('.sel-row').length}):`;
              scrollBottom();
            })
            .catch(err => {
              okBtn.disabled = false;
              cancelClone.disabled = false;
              inp.style.borderColor = 'var(--danger)';
              inp.title = escapeHtml(err.message);
            });
          };
          okBtn.addEventListener('click', e => { e.stopPropagation(); doClone(); });
          cancelClone.addEventListener('click', e => { e.stopPropagation(); inputRow.remove(); });
          inp.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); doClone(); }
            if (e.key === 'Escape') { e.preventDefault(); inputRow.remove(); }
          });
          inputRow.appendChild(inp);
          inputRow.appendChild(okBtn);
          inputRow.appendChild(cancelClone);
          row.insertAdjacentElement('afterend', inputRow);
          inp.select();
          scrollBottom();
        });

        const delBtn = document.createElement('button');
        delBtn.className = 'sel-del-btn';
        delBtn.title = 'Delete macro';
        delBtn.innerHTML = '&#128465;&#xFE0E;';
        delBtn.addEventListener('click', e => {
          e.stopPropagation();
          delBtn.disabled = true;
          delBtn.style.opacity = '0.4';
          fetch('/api/macros/' + encodeURIComponent(name), { method: 'DELETE' })
          .then(parseJsonResponse)
          .then(data => {
            if (data.error) throw new Error(data.error);
            delete state.MACROS[name];
            // The server clears a default pointing at the deleted macro; mirror
            // that in memory so the 🤖 button doesn't reference a ghost.
            if (state.defaultMacro === name) state.defaultMacro = null;
            row.remove();
            if (!selList.querySelector('.sel-row')) {
              bubble.innerHTML = 'No macros defined. Use <code>/macro-create &lt;name&gt;</code> to create one.';
            } else {
              header.textContent = `Macros (${selList.querySelectorAll('.sel-row').length}):`;
            }
            scrollBottom();
          })
          .catch(err => {
            delBtn.disabled = false;
            delBtn.style.opacity = '';
            addMessage('bot', `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`);
            scrollBottom();
          });
        });

        row.appendChild(label);
        row.appendChild(editBtn);
        row.appendChild(cloneBtn);
        row.appendChild(delBtn);
        selList.appendChild(row);
      });

      bubble.appendChild(header);
      bubble.appendChild(selList);
      scrollBottom();
      return;
    }

    if (cmd === '/macro-set-default') {
      addMessage('user', escapeHtml(raw), raw);
      const entries = Object.entries(state.MACROS).sort(([a], [b]) => a.localeCompare(b));
      if (!entries.length) {
        addMessage('bot', 'No macros defined. Use <code>/macro-create &lt;name&gt;</code> to create one.');
        return;
      }
      // Optional name argument: set the default directly without showing the picker.
      // A leading # (how macros are invoked) is accepted and stripped.
      const arg = parts.slice(1).join(' ').replace(/^#/, '').trim();
      if (arg) {
        if (!Object.prototype.hasOwnProperty.call(state.MACROS, arg)) {
          addMessage('bot', `<span style="color:var(--danger)">⚠ Macro <code>#${escapeHtml(arg)}</code> does not exist — use <code>/macro-list</code> to see defined macros.</span>`);
          return;
        }
        state.defaultMacro = arg;
        persistDefaultMacro(arg);
        addMessage('bot', `Default macro set to <code>#${escapeHtml(arg)}</code> — the 🤖 button on images will now run it.`);
        return;
      }
      const bubble = addMessage('bot', '').parentElement.querySelector('.bubble');
      const header = document.createElement('strong');
      header.textContent = 'Select default macro for the 🤖 button:';
      const selList = document.createElement('div');
      selList.className = 'sel-list';
      selList.style.cssText = 'margin-top:8px;gap:4px';

      entries.forEach(([name, macroStepList]) => {
        const isCur = name === state.defaultMacro;
        const btn = document.createElement('button');
        btn.className = 'sel-btn' + (isCur ? ' current' : '');
        btn.innerHTML = `<code>#${escapeHtml(name)}</code> <span style="color:var(--g-700)">— ${macroStepList.length} step(s)</span>${isCur ? ' <span style="color:var(--neon)">✓</span>' : ''}`;
        btn.addEventListener('click', () => {
          state.defaultMacro = name;
          persistDefaultMacro(name);
          bubble.innerHTML = `Default macro set to <code>#${escapeHtml(name)}</code> — the 🤖 button on images will now run it.`;
          scrollBottom();
        });
        selList.appendChild(btn);
      });

      if (state.defaultMacro) {
        const clearBtn = document.createElement('button');
        clearBtn.className = 'sel-btn';
        clearBtn.style.cssText = 'color:var(--danger);margin-top:4px';
        clearBtn.textContent = '✕ Clear default macro';
        clearBtn.addEventListener('click', () => {
          state.defaultMacro = null;
          persistDefaultMacro(null);
          bubble.innerHTML = 'Default macro cleared — the 🤖 button will show an error until a new one is set.';
          scrollBottom();
        });
        selList.appendChild(clearBtn);
      }

      bubble.appendChild(header);
      bubble.appendChild(selList);
      scrollBottom();
      return;
    }

    addMessage('bot', `Unknown command <code>${escapeHtml(cmd)}</code> — type <code>/help</code> for available commands.`);
  }

  return { handleSlashCommand, runDefaultMacroOnImage, newChat };
}
