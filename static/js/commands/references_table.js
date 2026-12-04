// The /references table.

import {
  state, newReferences, REFERENCE_TRACK_DEFAULT, referenceSlotCost, countReferenceFiles,
  REFERENCE_MAX_FILES,
} from '../state.js';
import { addMessage, scrollBottom } from '../dom.js';
import { escapeHtml, COMFY_URL_DND_TYPE, isVideoUrl } from '../utils.js';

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

export function renderReferencesTable() {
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
