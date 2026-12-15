// Generated media in the chat: the .img-wrap holding an image or video and the buttons
// laid over it. A new button is one entry in OVERLAY_ACTIONS (and its CSS position,
// which goes by class name). The jobs the buttons start live in chat.js and are handed
// over with initChatMedia.

import {
  escapeHtml, applyReplacements, deriveFaceDetailPrompt, isVideoUrl, i2vTooltip,
  videoStoryNext, COMFY_URL_DND_TYPE,
} from './utils.js';
import { state } from './state.js';
import {
  sendBtn, addMessage, createMediaElement, deleteImageFile, removeImageFromChat,
} from './dom.js';
import { showI2IDialog, showRegenDialog } from './dialogs.js';
import { openMaskEditor, openCropEditor } from './editors.js';
import { openMultiFaceEditor } from './facemulti.js';
import { api } from './api.js';

let deps = null;

// deps: scheduleRecordSave, extractLastFrame, runStoryNext, runVideoDoOver,
// runFaceDetail, runFaceDetailMulti, runFaceDetailSuper, runUpscale, runDoOver,
// runImage2Image, runInpaint, runRemove, startImage2VideoFor, openVideoMetaEditor,
// runDefaultMacroOnImage.
export function initChatMedia(chatDeps) { deps = chatDeps; }

const danger = html => addMessage('bot', `<span style="color:var(--danger)">${html}</span>`);

// ---------------------------------------------------------------------------
// Button states
// ---------------------------------------------------------------------------

const enable = btn => () => { btn.disabled = false; };

// Disables `btn` while `task` runs, then restores it however the task ended. A
// rejection with no reason is a cancelled dialog; anything else is logged.
export function whileDisabled(btn, task, restore = enable(btn)) {
  btn.disabled = true;
  return new Promise(resolve => resolve(task()))
    .finally(restore)
    .catch(err => { if (err !== undefined) console.error(err); });
}

// For a task whose success takes the button away: it is re-enabled only on failure.
export function restoreOnFailure(btn, task, onError = () => {}) {
  btn.disabled = true;
  return new Promise(resolve => resolve(task()))
    .catch(err => {
      btn.disabled = false;
      onError(err);
    });
}

const TRASH = '&#128465;&#xFE0E;';

function deleteMedia({ url, btn, kind }) {
  restoreOnFailure(btn, () => deleteImageFile(url).then(() => removeImageFromChat(url)), err => {
    btn.innerHTML = '&#9888;&#xFE0E;';
    btn.title = 'Delete failed: ' + err.message + ' — click to retry';
    setTimeout(() => {
      btn.innerHTML = TRASH;
      btn.title = `Delete ${kind}`;
    }, 3000);
  });
}

// ⏭ sits beside ✂ while a /video-story has a shot left; hidden otherwise.
function syncStoryNextButton(btn) {
  const next = videoStoryNext(state.videoStory);
  btn.style.display = next ? '' : 'none';
  if (!next) { btn.title = ''; return; }
  const d = (next.item.description || '').trim();
  const excerpt = d.length > 120 ? d.slice(0, 117) + '…' : d;
  btn.title = `Next story shot ${next.index + 1}/${state.videoStory.items.length}: cut the last frame and start it`
    + (excerpt ? ` — ${excerpt}` : '');
}

export function refreshStoryNextButtons() {
  document.querySelectorAll('.img-story-next').forEach(syncStoryNextButton);
}

// Hidden when there's no record of how the video was made (videos generated before
// videoSources existed, or uploads), like ⏭ with no story shot left.
function syncVideoRedoButton(btn) {
  const has = !!state.videoSources[btn.dataset.url];
  btn.hidden = !has;
  btn.disabled = !has;
  btn.title = 'Regenerate this video';
}

// 🎞 marks the image2video end frame; there is at most one.
function syncLastFrameButton(btn) {
  const url = btn.dataset.url;
  const active = state.lastFrameUrl !== null && url === state.lastFrameUrl;
  btn.classList.toggle('active', active);
  btn.title = active
    ? 'This image is the image2video end frame — click to unset'
    : 'Use this image as the image2video end frame (last frame)';
}

function refreshLastFrameButtons() {
  document.querySelectorAll('.img-lastframe').forEach(syncLastFrameButton);
}

// ---------------------------------------------------------------------------
// Click handlers longer than a line. Each gets {url, wrap, btn, kind, mask}.
// ---------------------------------------------------------------------------

function regenerateVideo({ url, wrap, btn }) {
  const src = state.videoSources[url];
  if (!src) return;
  // Leaving the slider at the default sends no override, so a session that never
  // set video steps keeps the template's own count.
  const defaultSteps = state.currentVideoSteps != null ? state.currentVideoSteps : 20;
  whileDisabled(btn, () => showRegenDialog(wrap, src.prompt || '', defaultSteps)
    .then(({ prompt, steps }) => {
      const override = (state.currentVideoSteps == null && steps === defaultSteps) ? null : steps;
      return deps.runVideoDoOver(url, wrap, prompt, override);
    }), () => syncVideoRedoButton(btn));
}

function faceDetail({ url, wrap, btn }) {
  const prompt = applyReplacements(state.lastFaceDetailPrompt || deriveFaceDetailPrompt(state.imagePrompts[url]), state.faceDetailReplacements);
  if (!prompt) {
    danger('No LoRA in this image’s prompt — set one with <code>/face-detail-prompt &lt;prompt&gt;</code>');
    return;
  }
  whileDisabled(btn, () => showI2IDialog(wrap, prompt, state.currentDenoise.face, 'Face detail', {
    extraAction: { label: '👥 Multiple faces…', title: 'Paint up to 4 faces and give each its own prompt' },
  })
    .then(({ prompt: dlgPrompt, denoise, extra }) => {
      if (extra) {
        return new Promise(closed => openMultiFaceEditor(url, {
          defaultPrompt: dlgPrompt,
          denoise,
          onApply: ({ faces, margin, denoise: d }) => deps.runFaceDetailMulti(faces, url, wrap, d, margin),
          onClose: closed,
          onSettingsChange: deps.scheduleRecordSave,
        }));
      }
      const run = state.faceSuperN > 1 ? deps.runFaceDetailSuper : deps.runFaceDetail;
      return run(dlgPrompt, url, wrap, denoise);
    }));
}

function upscale({ url, wrap, btn }) {
  whileDisabled(btn, () => showI2IDialog(wrap, '', state.currentDenoise.upscale, 'Upscale')
    .then(({ prompt, denoise }) => deps.runUpscale(url, wrap, denoise, prompt)));
}

function regenerate({ url, wrap, btn }) {
  const defaultSteps = state.currentGenerationSteps != null ? state.currentGenerationSteps : 20;
  whileDisabled(btn, () => showRegenDialog(wrap, state.imagePrompts[url] || '', defaultSteps)
    .then(({ prompt, steps }) => deps.runDoOver(url, wrap, prompt, steps)));
}

function imageToImage({ url, wrap, btn }) {
  let defaultPrompt = state.image2imageOverridePrompt;
  if (!defaultPrompt) {
    const orig = state.imagePrompts[url];
    if (!orig) {
      danger('No original prompt for this image — set one with <code>/image2image-set-prompt &lt;prompt&gt;</code>');
      return;
    }
    defaultPrompt = applyReplacements(orig, state.image2imageReplacements);
  }
  // The button stays live while the dialog is open; only the job disables it.
  showI2IDialog(wrap, defaultPrompt, state.currentDenoise.image2image)
    .then(({ prompt, denoise }) => whileDisabled(btn, () => {
      addMessage('user', 'Image2image: ' + escapeHtml(prompt), prompt);
      return deps.runImage2Image(prompt, url, wrap, denoise);
    }), () => {}); // cancelled
}

function crop({ url, btn }) {
  whileDisabled(btn, () => openCropEditor(url)
    .then(b64 => api('/api/save-image', { json: { data: b64 } }))
    .then(data => {
      state.sessionImages.push(data.url);
      if (state.imagePrompts[url]) state.imagePrompts[data.url] = state.imagePrompts[url];
      appendChatImage(addMessage('bot', ''), data.url);
      document.dispatchEvent(new CustomEvent('image-cropped', { detail: { url: data.url } }));
    })
    .catch(err => {
      if (err && err.cancelled) return;
      danger(`Crop failed: ${escapeHtml(err.message)}`);
    }));
}

function toggleLastFrame({ url }) {
  state.lastFrameUrl = (state.lastFrameUrl === url) ? null : url;
  refreshLastFrameButtons();
}

function reinpaint({ url, wrap, btn, mask }) {
  const denoise = mask.denoise != null ? mask.denoise : state.currentDenoise.inpaint;
  restoreOnFailure(btn, () => showI2IDialog(wrap, mask.prompt || '', denoise, 'Re-inpaint')
    .then(choice => api('/api/upload-mask', { json: { data: mask.maskB64 } })
      .then(data => {
        addMessage('user', `Inpaint: ${escapeHtml(choice.prompt || '')}`);
        deps.runInpaint(url, data.token, wrap, choice.prompt, choice.denoise, mask.maskB64);
      })),
  err => { if (err) danger(`⚠ Mask upload failed: ${escapeHtml(err.message)}`); });
}

// ---------------------------------------------------------------------------
// The overlay buttons, in DOM order
// ---------------------------------------------------------------------------
// cls       CSS class; chat.css positions the button by it
// media     which kinds of media get it
// icon      innerHTML
// title     tooltip: a string or ({url, kind}) => string
// holder    class of a shared container to sit in, instead of the .img-wrap itself
// when      ({url, mask}) => false leaves the button out
// sync      (btn) => set title/visibility from state, now and when it changes
// keyed     the button carries data-url, for a sync that depends on which media it is
// needsIdle ignore clicks while a job holds the send button
// onClick   ({url, wrap, btn, kind, mask}); a disabled button is never clicked

export const OVERLAY_ACTIONS = [
  { cls: 'img-del', media: ['image', 'video'], icon: TRASH, title: ({ kind }) => `Delete ${kind}`,
    onClick: deleteMedia },

  { cls: 'img-cut', media: ['video'], holder: 'img-topleft', icon: '&#9986;&#xFE0E;',
    title: 'Cut last frame into the chat as an image',
    onClick: ({ url, btn }) => whileDisabled(btn, () => deps.extractLastFrame(url)) },
  { cls: 'img-story-next', media: ['video'], holder: 'img-topleft', icon: '&#9197;&#xFE0E;',
    sync: syncStoryNextButton,
    onClick: ({ url, btn }) => deps.runStoryNext(url, btn) },
  // ↺ follows ⏭ (or ✂ when ⏭ is hidden), 5px along via the holder's gap.
  { cls: 'img-video-redo', media: ['video'], holder: 'img-topleft', icon: '&#x21BA;&#xFE0E;',
    keyed: true, sync: syncVideoRedoButton, needsIdle: true, onClick: regenerateVideo },

  { cls: 'img-face', media: ['image'], icon: '&#128100;&#xFE0E;', title: 'Run face detail',
    needsIdle: true, onClick: faceDetail },
  { cls: 'img-up', media: ['image'], icon: '↑', title: 'Upscale image',
    needsIdle: true, onClick: upscale },
  { cls: 'img-redo', media: ['image'], icon: '&#x21BA;&#xFE0E;', title: 'Regenerate this image',
    needsIdle: true, onClick: regenerate },
  { cls: 'img-i2i', media: ['image'], icon: '&#127912;&#xFE0E;', title: 'Image to image',
    needsIdle: true, onClick: imageToImage },
  { cls: 'img-inpaint', media: ['image'], icon: '🩹', title: 'Inpaint',
    needsIdle: true,
    onClick: ({ url, wrap }) => openMaskEditor(url, wrap, { onInpaint: deps.runInpaint, onRemove: deps.runRemove }) },
  { cls: 'img-crop', media: ['image'], icon: '&#9986;&#xFE0E;', title: 'Crop image',
    needsIdle: true, onClick: crop },
  { cls: 'img-i2v', media: ['image'], icon: '&#127916;&#xFE0E;',
    title: ({ url }) => i2vTooltip(state.imageVideoMeta[url]),
    onClick: ({ url, btn }) => deps.startImage2VideoFor(url, btn) },
  { cls: 'img-lastframe', media: ['image'], icon: '&#127902;&#xFE0E;',
    keyed: true, sync: syncLastFrameButton, onClick: toggleLastFrame },
  { cls: 'img-edit-meta', media: ['image'], icon: '&#9998;&#xFE0E;',
    title: 'Edit metadata (prompt / action / audio)',
    onClick: ({ url, wrap }) => deps.openVideoMetaEditor(url, wrap) },
  { cls: 'img-macro', media: ['image'], icon: '🤖', title: 'Run default macro on this image',
    needsIdle: true,
    onClick: ({ url, btn }) => whileDisabled(btn, () => deps.runDefaultMacroOnImage(url)) },
  { cls: 'img-reinpaint', media: ['image'], icon: '&#x21BB;&#xFE0E;',
    title: 'Re-run inpaint with the same mask',
    when: ({ mask }) => !!mask, needsIdle: true, onClick: reinpaint },
];

function makeOverlayButton(action, context) {
  const btn = document.createElement('button');
  btn.className = action.cls;
  btn.innerHTML = action.icon;
  if (action.title) {
    btn.title = typeof action.title === 'function' ? action.title(context) : action.title;
  }
  if (action.keyed) btn.dataset.url = context.url;
  if (action.sync) action.sync(btn);
  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (btn.disabled || (action.needsIdle && sendBtn.disabled)) return;
    action.onClick({ ...context, btn });
  });
  return btn;
}

function addOverlayButtons(wrap, url, kind) {
  const context = { url, wrap, kind, mask: state.imageMasks[url] };
  const holders = new Map();
  for (const action of OVERLAY_ACTIONS) {
    if (!action.media.includes(kind) || (action.when && !action.when(context))) continue;
    let parent = wrap;
    if (action.holder) {
      parent = holders.get(action.holder);
      if (!parent) {
        parent = document.createElement('div');
        parent.className = action.holder;
        holders.set(action.holder, parent);
        wrap.appendChild(parent);
      }
    }
    parent.appendChild(makeOverlayButton(action, context));
  }
}

// Renders a generated image or video, with its buttons, into `container`.
export function appendChatImage(container, url) {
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

  wrap.appendChild(media);
  addOverlayButtons(wrap, url, isVideoUrl(url) ? 'video' : 'image');
  container.appendChild(wrap);
  deps.scheduleRecordSave();
  return wrap;
}
