// The /macro-create inline step editor.

import { escapeHtml, parseJsonResponse } from '../utils.js';
import { scrollBottom, addMessage } from '../dom.js';
import { state } from '../state.js';

export function renderMacroEditor(bubble, name, initialSteps, onCancel) {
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
