// The picker shared by the per-type workflow commands, with its model drill-down.

import {
  splitWorkflowVariant, joinWorkflowVariant, escapeHtml, workflowLabelHtml,
} from '../utils.js';
import { addMessage, scrollBottom } from '../dom.js';

// Fetch the alternate models a workflow offers. `kind` names its directory family
// (see WORKFLOW_KIND_DIRS server-side); a workflow with no alternates — and any failure —
// yields [], so the caller just selects the workflow as it always did.
export function fetchWorkflowVariants(kind, wf) {
  if (!kind) return Promise.resolve([]);
  return fetch(`/api/workflow-variants/${encodeURIComponent(kind)}/${wf.split('/').map(encodeURIComponent).join('/')}`)
    .then(r => r.json())
    .then(d => (Array.isArray(d.variants) ? d.variants : []))
    .catch(() => []);
}

// Render the model buttons for one workflow into `container`, calling back with the
// joined "workflow@model" wire name. The first alternate is the template's own default,
// so it is labelled as such and selects the bare name.
export function renderVariantButtons(container, wf, variants, current, onPick) {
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

export function renderWorkflowPicker({ url, kind, title, loadingText, failLabel, emptyMsg, current, setMsg, onSelect }) {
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
