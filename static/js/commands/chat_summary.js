// The /chat-summary bubble.

import { state, DEFAULT_DENOISE } from '../state.js';
import {
  escapeHtml, fmtDuration, videoOptsPayload, VIDEO_OPTIMIZATIONS, normalizeVideoMeta,
} from '../utils.js';
import { isPrivacyMode } from '../privacy.js';
import { addMessage, scrollBottom } from '../dom.js';

export function showChatSummary() {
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
