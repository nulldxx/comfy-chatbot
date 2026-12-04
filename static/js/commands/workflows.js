// Workflow selection commands and the /workflows table.

import { state } from '../state.js';
import { addMessage, scrollBottom } from '../dom.js';
import { workflowLabelHtml, escapeHtml, splitWorkflowVariant } from '../utils.js';
import {
  renderVariantButtons, fetchWorkflowVariants, renderWorkflowPicker,
} from './workflow_picker.js';

// Single source of truth for the /workflows table. Each entry maps a workflow
// "type" (an operation) to its listing endpoint and the client-side selection
// it drives. A function of deps so set() can call deps.updateHeaderStatus.
const workflowTypes = deps => [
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
function renderWorkflowsTable(deps) {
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

  workflowTypes(deps).forEach(t => {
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

export const workflowsCommands = [
  {
    name: '/i2i-workflow',
    usage: '/i2i-workflow [name]',
    summary: 'choose an image2image workflow (no arg = picker)',
    args: ' ',
    help: 'choose which image2image workflow <code>/i2i</code> uses (no arg = picker)',
    run({ raw }) {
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
    },
  },
  {
    name: '/i2i-workflow-reset',
    usage: '/i2i-workflow-reset',
    summary: 'reset the image2image workflow to its default',
    args: '',
    help: 'reset the image2image workflow to its default',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.currentImage2ImageWorkflow = null;
      addMessage('bot', 'Image2image workflow reset to default.');
    },
  },
  {
    name: '/i2v-workflow',
    usage: '/i2v-workflow [name]',
    summary: 'choose an image2video workflow (no arg = picker)',
    args: ' ',
    help: 'choose which image2video workflow <code>/i2v</code> uses (no arg = picker)',
    run({ raw }) {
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
    },
  },
  {
    name: '/i2v-workflow-reset',
    usage: '/i2v-workflow-reset',
    summary: 'reset the image2video workflow to its default',
    args: '',
    help: 'reset the image2video workflow to its default',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.currentImage2VideoWorkflow = null;
      addMessage('bot', 'Image2video workflow reset to default.');
    },
  },
  {
    name: '/t2v-workflow',
    usage: '/t2v-workflow [name]',
    summary: 'choose a text2video workflow (no arg = picker)',
    args: ' ',
    help: 'choose which text2video workflow <code>/t2v</code> uses (no arg = picker)',
    run({ raw, deps }) {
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
    },
  },
  {
    name: '/t2v-workflow-reset',
    usage: '/t2v-workflow-reset',
    summary: 'reset the text2video workflow to its default',
    args: '',
    help: 'reset the text2video workflow to its default',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      state.currentText2VideoWorkflow = null;
      deps.updateHeaderStatus();
      addMessage('bot', 'Text2video workflow reset to default.');
    },
  },
  {
    name: '/inpaint-workflow',
    usage: '/inpaint-workflow [name]',
    summary: 'choose an inpainting workflow (no arg = picker)',
    args: ' ',
    help: 'choose which inpainting workflow the 🩹 button uses (no arg = picker)',
    run({ raw }) {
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
    },
  },
  {
    name: '/inpaint-workflow-reset',
    usage: '/inpaint-workflow-reset',
    summary: 'reset the inpainting workflow to its default',
    args: '',
    help: 'reset the inpainting workflow to its default',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.currentInpaintingWorkflow = null;
      addMessage('bot', 'Inpainting workflow reset to default.');
    },
  },
  {
    name: '/removal-workflow',
    usage: '/removal-workflow [name]',
    summary: 'choose an object-removal workflow (no arg = picker)',
    args: ' ',
    help: 'choose which object-removal workflow the removal button uses (no arg = picker)',
    run({ raw }) {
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
    },
  },
  {
    name: '/removal-workflow-reset',
    usage: '/removal-workflow-reset',
    summary: 'reset the removal workflow to its default',
    args: '',
    help: 'reset the removal workflow to its default',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.currentRemovalWorkflow = null;
      addMessage('bot', 'Removal workflow reset to default.');
    },
  },
  {
    name: '/upscale-workflow',
    usage: '/upscale-workflow [name]',
    summary: 'choose an upscaler workflow (no arg = picker)',
    args: ' ',
    help: 'choose which upscaler workflow the <code>/upscale</code> command and ⬆ button use (no arg = picker)',
    run({ raw }) {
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
    },
  },
  {
    name: '/upscale-workflow-reset',
    usage: '/upscale-workflow-reset',
    summary: 'reset the upscaler workflow to its default',
    args: '',
    help: 'reset the upscaler workflow to its default',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.currentUpscaleWorkflow = null;
      addMessage('bot', 'Upscale workflow reset to default.');
    },
  },
  {
    name: '/workflows',
    usage: '/workflows',
    summary: 'table of every workflow type & its current selection; click a row to switch',
    args: '',
    help: 'table of every workflow type and its current selection; click a row to switch it inline',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      addMessage('user', escapeHtml(raw), raw);
      renderWorkflowsTable(deps);
    },
  },
  {
    name: '/t2i-workflow',
    usage: '/t2i-workflow [name]',
    summary: 'choose an image generation workflow template (no arg = picker)',
    args: ' ',
    help: 'choose an image generation workflow template (no arg = picker)',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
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
    },
  },
  {
    name: '/t2i-workflow-reset',
    usage: '/t2i-workflow-reset',
    summary: 'reset the main generation workflow to its default',
    args: '',
    help: 'reset the main generation workflow to its default',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      addMessage('user', escapeHtml(raw), raw);
      state.currentWorkflow = null;
      deps.updateHeaderStatus();
      addMessage('bot', 'Workflow reset to default.');
    },
  },
  {
    name: '/face-detail-workflow',
    usage: '/face-detail-workflow [name]',
    summary: 'choose a face-detailer workflow (no arg = picker)',
    args: ' ',
    help: 'choose which face-detailer workflow the face icons use (no arg = picker)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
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
    },
  },
  {
    name: '/face-detail-workflow-reset',
    usage: '/face-detail-workflow-reset',
    summary: 'reset the face-detailer workflow to its default',
    args: '',
    help: 'reset the face-detailer workflow to its default',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      addMessage('user', escapeHtml(raw), raw);
      state.currentFaceWorkflow = null;
      addMessage('bot', 'Face-detailer workflow reset to default.');
    },
  },
];
