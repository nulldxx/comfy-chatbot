// The image, video, denoise and iteration settings commands.

import { addMessage, scrollBottom } from '../dom.js';
import {
  escapeHtml, activeAccelerator, VIDEO_OPTIMIZATIONS, BASE_VIDEO_STEPS, fmtDuration, clampVideo,
  recomputeVideo, VIDEO_LIMITS, DEFAULT_VIDEO_SETTINGS, parseVideoSettingsArgs,
  videoSettingsCommandLine, VIDEO_SETTINGS_USAGE, parseImageSettingsArgs,
  imageSettingsCommandLine, IMAGE_SETTINGS_USAGE, IMAGE_SETTINGS_RESET, VIDEO_UPSCALE_MODELS,
  VIDEO_UPSCALE_FORMATS, VIDEO_UPSCALE_USAGE, DEFAULT_VIDEO_UPSCALE, clampVideoUpscale,
  setVideoUpscaleFormat, parseVideoUpscaleArgs, videoUpscaleCommandLine, videoUpscaleText,
} from '../utils.js';
import { copyText } from '../mediamenu.js';
import { state, RESOLUTION_PRESETS, DEFAULT_DENOISE, VIDEO_RESOLUTION_PRESETS } from '../state.js';

// Post what /video-settings now holds: the summary lines, then the same state as a
// command line a macro can replay. Shared by the panel's Apply and a flag run.
function reportVideoSettings() {
  const vs = state.currentVideoSettings;
  const stepsTxt = state.currentVideoSteps !== null
    ? `<strong style="color:var(--neon)">${state.currentVideoSteps}</strong>`
    : '<span style="color:var(--g-700)">workflow default</span>';
  addMessage('bot', `Video settings set — Duration <strong style="color:var(--neon)">${fmtDuration(vs.duration)}s</strong> · Frames <strong style="color:var(--neon)">${vs.frames}</strong> · FPS <strong style="color:var(--neon)">${vs.fps}</strong> · Resolution <strong style="color:var(--neon)">${vs.width}×${vs.height}</strong> · Audio <strong style="color:var(--neon)">${vs.audio !== false ? 'on' : 'off'}</strong> · Steps ${stepsTxt} <span style="color:var(--g-700)">(🔒 ${state.videoLock})</span>`);
  const off = VIDEO_OPTIMIZATIONS.filter(o => vs[o.stateKey] === false);
  addMessage('bot', off.length
    ? `Optimisations bypassed: <strong style="color:var(--neon)">${off.map(o => escapeHtml(o.label)).join(', ')}</strong>`
    : `All <strong style="color:var(--neon)">${VIDEO_OPTIMIZATIONS.length}</strong> optimisations on <span style="color:var(--g-700)">— fast preview quality</span>`);
  if (vs.autoUpscale === true) {
    addMessage('bot', `New videos are upscaled automatically and <strong>replaced</strong> by the result — ${videoUpscaleText(state.videoUpscale)}. Change it with <code>/video-upscale-settings</code>.`);
  }
  postMacroLine(videoSettingsCommandLine(vs, state.videoLock, state.currentVideoSteps));
}

// Post the image settings summary and the same state as a replayable command line.
function reportImageSettings() {
  const res = state.currentResolution;
  const resTxt = res
    ? `<strong style="color:var(--neon)">${res.width}×${res.height}</strong>`
    : '<span style="color:var(--g-700)">workflow default</span>';
  const stepsTxt = state.currentGenerationSteps !== null
    ? `<strong style="color:var(--neon)">${state.currentGenerationSteps}</strong>`
    : '<span style="color:var(--g-700)">workflow default</span>';
  addMessage('bot', `Image settings set — Resolution ${resTxt} · Steps ${stepsTxt}`);
  postMacroLine(imageSettingsCommandLine(res, state.currentGenerationSteps));
}

function reportVideoUpscaleSettings() {
  addMessage('bot', `Video upscale settings set — ${videoUpscaleText(state.videoUpscale)}`);
  postMacroLine(videoUpscaleCommandLine(state.videoUpscale));
}

// The /video-upscale-settings panel. Edits a copy, which Apply stores.
function renderVideoUpscalePanel() {
  const work = { ...state.videoUpscale };
  const syncs = [];
  const refresh = () => syncs.forEach(sync => sync());

  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:6px';
  const fieldCss = 'background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);padding:2px 4px;font-size:0.85rem';

  const addRow = (label, hint, ...controls) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:0.85rem;color:var(--g-300)';
    const lbl = document.createElement('span');
    lbl.textContent = label + ':';
    lbl.style.cssText = 'min-width:92px;color:var(--g-400)';
    row.appendChild(lbl);
    controls.forEach(c => row.appendChild(c));
    if (hint) {
      const h = document.createElement('span');
      h.textContent = hint;
      h.style.cssText = 'color:var(--g-700);font-size:0.8rem';
      row.appendChild(h);
    }
    wrap.appendChild(row);
  };
  const mkSelect = (key, options, onPick) => {
    const sel = document.createElement('select');
    sel.style.cssText = fieldCss;
    options.forEach(o => {
      const opt = document.createElement('option');
      opt.value = o.key;
      opt.textContent = o.hint ? `${o.label} — ${o.hint}` : o.label;
      sel.appendChild(opt);
    });
    sel.addEventListener('change', () => { onPick(sel.value); refresh(); });
    syncs.push(() => { sel.value = work[key]; });
    return sel;
  };
  const mkNumber = key => {
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.style.cssText = fieldCss + ';width:58px;text-align:center';
    inp.addEventListener('change', () => {
      const v = parseFloat(inp.value);
      if (!isNaN(v)) work[key] = clampVideoUpscale(key, v);
      refresh();
    });
    syncs.push(() => { inp.value = String(work[key]); });
    return inp;
  };
  const mkButton = (text, onClick) => {
    const b = document.createElement('button');
    b.textContent = text;
    b.className = 'sel-btn';
    b.style.cssText = 'flex:none;padding:2px 8px;font-size:0.78rem;color:var(--g-400)';
    b.addEventListener('click', onClick);
    return b;
  };

  addRow('Model', '', mkSelect('model', VIDEO_UPSCALE_MODELS, v => { work.model = v; }));
  addRow('Short side', '', mkNumber('shortSide'),
    ...[720, 1080, 1440, 2160].map(n => mkButton(String(n), () => { work.shortSide = n; refresh(); })));
  addRow('Format', '', mkSelect('format', VIDEO_UPSCALE_FORMATS, v => setVideoUpscaleFormat(work, v)));
  addRow('Quality', '1–51, lower is better and larger; about 26 for AV1, 18 for H.264', mkNumber('quality'));
  addRow('Minimum FPS', 'slower videos are interpolated up to this; 0 keeps the frame rate', mkNumber('minFps'));

  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:8px;margin-top:4px';
  btnRow.appendChild(mkButton('Apply', () => {
    state.videoUpscale = { ...work };
    reportVideoUpscaleSettings();
  }));
  btnRow.appendChild(mkButton('Reset to defaults', () => {
    Object.assign(work, DEFAULT_VIDEO_UPSCALE);
    refresh();
  }));
  wrap.appendChild(btnRow);

  refresh();
  addMessage('bot', '<strong>Video upscale settings</strong>')
    .parentElement.querySelector('.bubble').appendChild(wrap);
  scrollBottom();
}

// "Macro: <line> 📋" — the settings just applied, as a command a macro can replay.
function postMacroLine(line) {
  const bubble = addMessage('bot', `Macro: <code class="settings-line">${escapeHtml(line)}</code> `)
    .parentElement.querySelector('.bubble');
  const copyBtn = document.createElement('button');
  copyBtn.textContent = '📋';
  copyBtn.title = 'Copy this command line';
  copyBtn.className = 'sel-btn';
  copyBtn.style.cssText = 'flex:none;padding:0 6px;font-size:0.85rem';
  copyBtn.addEventListener('click', () => copyText(line));
  bubble.appendChild(copyBtn);
  scrollBottom();
}

export const generationSettingsCommands = [
  {
    name: '/image-settings',
    usage: '/image-settings [-flag value …]',
    summary: 'set image resolution & generation steps (panel, or flags)',
    args: '',
    help: 'set resolution &amp; generation steps for image generation — with no arguments opens a panel; with flags (e.g. <code>/image-settings -steps 30</code>) changes just those values, no panel, so macros can use it',
    notes: 'resolution presets: ipad, hd, fhd, square, phone &nbsp;·&nbsp; ⇄ swaps W/H &nbsp;·&nbsp; tick <em>Use workflow default</em> to ignore the override &nbsp;·&nbsp; steps does not affect face-detail, upscale, image2image or image2video &nbsp;·&nbsp; <strong>flags</strong>: <code>-size WxH|default</code> (64–8192), <code>-steps n|default</code> (1–200), <code>-reset</code> (the panel&rsquo;s Reset: 1365×768, workflow-default steps, then the other flags) &nbsp;·&nbsp; a bad flag changes nothing &nbsp;·&nbsp; Apply (or a flag run) prints the full state as an <code>/image-settings</code> line with 📋, ready to paste into a macro',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      // With flags, change just those values and skip the panel (usable from a macro).
      if (parts.length > 1) {
        const res = parseImageSettingsArgs(parts.slice(1), {
          resolution: state.currentResolution, steps: state.currentGenerationSteps,
        });
        if (res.error) {
          addMessage('bot', `<span style="color:var(--danger)">⚠ ${escapeHtml(res.error)} — nothing changed.</span><br>Usage: <code>${escapeHtml(IMAGE_SETTINGS_USAGE)}</code>`);
          return;
        }
        state.currentResolution = res.resolution;
        state.currentGenerationSteps = res.steps;
        reportImageSettings();
        return;
      }
      const DEFAULT_RES = IMAGE_SETTINGS_RESET;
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
        reportImageSettings();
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
    },
  },
  {
    name: '/iterations',
    usage: '/iterations <n>',
    summary: 'set images generated per prompt',
    args: ' ',
    help: 'generate n images per prompt (default 1)',
    notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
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
    },
  },
  {
    name: '/denoise',
    usage: '/denoise',
    summary: 'set denoise defaults for face-detail, image2image, inpainting, upscale',
    args: '',
    help: 'set the default denoise strength for this session for face-detail, image2image, inpainting and upscale (sliders; Reset restores defaults 0.35 / 0.30 / 0.45 / 0.15)',
    notes: 'session-only; snapshotted by <code>/settings-save</code> and shown under <code>/settings</code>',
    run({ raw }) {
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
    },
  },
  {
    name: '/video-upscale-settings',
    usage: '/video-upscale-settings [-flag value …]',
    summary: 'set the model, size, quality, format & minimum fps for video upscaling (panel, or flags)',
    args: '',
    help: 'set the model, size, quality, format &amp; minimum frame rate used by <code>/video-upscale</code> and automatic upscaling — with no arguments opens a panel; with flags changes just those values, so macros can use it',
    notes: 'the short side is the shorter edge of the result: 1080 turns 960×540 into 1920×1080, and shrinks anything already larger &nbsp;·&nbsp; changing the format moves the quality to suit it &nbsp;·&nbsp; <strong>flags</strong>: <code>-model rhea|proteus|iris|nyx|artemis</code>, <code>-size n</code>, <code>-quality n</code>, <code>-format webm|mp4</code>, <code>-fps n</code> (0 = never interpolate), <code>-reset</code> &nbsp;·&nbsp; a bad flag changes nothing',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      if (parts.length === 1) {
        renderVideoUpscalePanel();
        return;
      }
      const res = parseVideoUpscaleArgs(parts.slice(1), state.videoUpscale);
      if (res.error) {
        addMessage('bot', `<span style="color:var(--danger)">⚠ ${escapeHtml(res.error)} — nothing changed.</span><br>Usage: <code>${escapeHtml(VIDEO_UPSCALE_USAGE)}</code>`);
        return;
      }
      state.videoUpscale = res.settings;
      reportVideoUpscaleSettings();
    },
  },
  {
    name: '/video-settings',
    usage: '/video-settings [-flag value …]',
    summary: 'set video duration, frames, fps, resolution, audio, steps & optimisations (panel, or flags)',
    args: '',
    help: 'set video duration, frames, fps, resolution, audio, steps &amp; optimisations for image2video/text2video — with no arguments opens a panel; with flags (e.g. <code>/video-settings -steps 25</code>) changes just those values, no panel, so macros can use it',
    notes: 'lock one value (🔒); editing either of the other two keeps <code>frames = duration × fps</code> &nbsp;·&nbsp; only one lock at a time &nbsp;·&nbsp; resolution presets: 360p, 540p, 720p, 1080p, square, phone &nbsp;·&nbsp; ⇄ swaps W/H &nbsp;·&nbsp; resolution is separate from <code>/image-settings</code> (videos have different constraints) &nbsp;·&nbsp; steps overrides the video workflow&rsquo;s sampler steps (tick <em>Use workflow default</em> to leave them alone) &nbsp;·&nbsp; untick Audio for a silent clip (<code>overall_soundscape</code> &amp; <code>non_diegetic_music</code> sent as N/A) &nbsp;·&nbsp; <em>Upscale automatically</em> replaces each new video with an upscaled one, using <code>/video-upscale-settings</code> &nbsp;·&nbsp; the <em>Optimisations</em> boxes bypass the matching <code>[opt:&hellip;]</code> nodes in the video workflow &nbsp;·&nbsp; ticking an accelerator LoRA sets Steps to its count (4 or 8) and unticks accelerators of a different count; unticking the last returns them to the workflow default &nbsp;·&nbsp; <strong>flags</strong>: <code>-steps n|default</code>, <code>-duration s</code>, <code>-frames n</code>, <code>-fps n</code> (all three are taken as given; fewer re-derive the third against the lock), <code>-lock duration|frames|fps</code>, <code>-size WxH</code>, <code>-audio on|off</code>, <code>-upscale on|off</code>, <code>-reset</code> (start from the defaults), and <code>-turbo -accel8fl -accel8ref -cache -sage -sol -kitchen -spectrum on|off</code>; accelerators behave as in the panel, and an explicit <code>-steps</code> wins &nbsp;·&nbsp; a bad flag changes nothing &nbsp;·&nbsp; Apply (or a flag run) prints the full state as a <code>/video-settings</code> line with 📋, ready to paste into a macro',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      // With flags, change just those values and skip the panel (usable from a macro).
      if (parts.length > 1) {
        const res = parseVideoSettingsArgs(parts.slice(1), {
          settings: state.currentVideoSettings, lock: state.videoLock, steps: state.currentVideoSteps,
        });
        if (res.error) {
          addMessage('bot', `<span style="color:var(--danger)">⚠ ${escapeHtml(res.error)} — nothing changed.</span><br>Usage: <code>${escapeHtml(VIDEO_SETTINGS_USAGE)}</code>`);
          return;
        }
        state.currentVideoSettings = res.settings;
        state.videoLock = res.lock;
        state.currentVideoSteps = res.steps;
        reportVideoSettings();
        return;
      }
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
      // An absent flag means on, except for automatic upscaling.
      const isOn = key => (key === 'autoUpscale' ? work[key] === true : work[key] !== false);
      const mkCheckbox = (key, labelHtml, onToggle) => {
        const row = document.createElement('label');
        row.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:0.85rem;color:var(--g-300);cursor:pointer';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = isOn(key);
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
      mkCheckbox('autoUpscale', 'Upscale automatically <span style="color:var(--g-700)">— replaces each new video with an upscaled one (<code>/video-upscale-settings</code>)</span>');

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
        reportVideoSettings();
      });
      resetBtn.addEventListener('click', () => {
        Object.assign(work, DEFAULT_VIDEO_SETTINGS);
        lockSel = 'fps';
        boxes.forEach(({ key, box }) => { box.checked = isOn(key); });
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
    },
  },
];
