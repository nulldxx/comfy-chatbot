// Workflow selection commands and the /workflows table.

import { state, activeWorkflow } from '../state.js';
import { WORKFLOW_TYPES, listingUrl } from '../workflow_types.js';
import { addMessage, scrollBottom } from '../dom.js';
import { workflowLabelHtml, escapeHtml, splitWorkflowVariant, explicitWorkflowName } from '../utils.js';
import { copyText } from '../mediamenu.js';
import {
  renderVariantButtons, fetchWorkflowVariants, renderWorkflowPicker,
} from './workflow_picker.js';
import { api } from '../api.js';

// Select a template for one kind; null goes back to the server default. The header
// shows the t2i or t2v workflow, so it is refreshed after any change.
function selectWorkflow(type, wire, deps) {
  state[type.field] = wire;
  deps.updateHeaderStatus();
}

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
    const cur = state[t.field];
    const active = activeWorkflow(t.kind);
    if (!active) return '<span style="color:var(--g-700)">not set</span>';
    const suffix = cur ? '' : ' <span style="color:var(--g-700)">(default)</span>';
    return `<span style="color:var(--neon)">${workflowLabelHtml(active)}</span>${suffix}`;
  }

  function collapse(row) {
    row.choices.style.display = 'none';
    row.caret.textContent = '▸';
  }

  function pick(row, wire) {
    selectWorkflow(row.type, wire, deps);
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
    renderVariantButtons(box, wf, variants, activeWorkflow(row.type.kind),
                         wire => pick(row, wire));
    scrollBottom();
  }

  function renderChoices(row, workflows) {
    const t = row.type;
    if (!workflows.length) {
      row.choices.innerHTML = '<span style="color:var(--g-400);font-size:0.85rem">No workflows available — add one to the matching workflows folder.</span>';
      return;
    }
    const cur = splitWorkflowVariant(activeWorkflow(t.kind) || '').name;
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
    api(listingUrl(row.type.kind)).then(workflows => {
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
      `<strong style="color:var(--g-300)">${escapeHtml(t.tableLabel)}</strong> ` +
      '<span class="wf-value"></span>';
    const caret = header.querySelector('.wf-caret');
    const valueEl = header.querySelector('.wf-value');
    valueEl.innerHTML = valueHtml(t);

    const choices = document.createElement('div');
    choices.style.display = 'none';
    choices.style.margin = '2px 0 6px 1.4em';

    const row = { type: t, header, caret, valueEl, choices, workflows: null, variants: {} };
    rows.push(row);

    // 📋 copies the current pick as "workflow@model" for a macro (e.g.
    // `/i2v-workflow <paste>`). Its own button beside the row, not inside it: a button
    // can't nest in a button. A bare pick is the default model, which needs the
    // variant list to name; fetched on click and cached with the row's others.
    const copyBtn = document.createElement('button');
    copyBtn.className = 'sel-rename-btn';
    copyBtn.textContent = '📋';
    copyBtn.title = `Copy the ${t.tableLabel} selection as workflow@model`;
    copyBtn.addEventListener('click', () => {
      const wire = activeWorkflow(t.kind);
      if (!wire) return;
      const { name } = splitWorkflowVariant(wire);
      const cached = row.variants[name];
      (cached ? Promise.resolve(cached) : fetchWorkflowVariants(t.kind, name).then(v => {
        row.variants[name] = v;
        return v;
      }))
        .then(variants => copyText(explicitWorkflowName(wire, variants)))
        .then(() => { copyBtn.textContent = '✓'; }, () => { copyBtn.textContent = '⚠'; })
        .then(() => setTimeout(() => { copyBtn.textContent = '📋'; }, 1200));
    });
    const line = document.createElement('div');
    line.className = 'sel-row';
    line.appendChild(header);
    line.appendChild(copyBtn);

    header.addEventListener('click', () => {
      const isOpen = choices.style.display !== 'none';
      rows.forEach(r => { if (r !== row) collapse(r); });
      if (isOpen) { collapse(row); return; }
      choices.style.display = 'block';
      caret.textContent = '▾';
      if (row.workflows) renderChoices(row, row.workflows);
      else loadChoices(row);
    });

    list.appendChild(line);
    list.appendChild(choices);
  });

  scrollBottom();
}

// /<command> [name] and /<command>-reset for one kind of workflow.
function pickerCommands(type) {
  const { kind, command, noun, title } = type;
  const nouns = noun ? `${noun} ` : '';
  const article = /^[aeiou]/.test(noun) ? 'an' : 'a';
  return [
    {
      name: command,
      usage: `${command} [name]`,
      summary: type.summary,
      args: ' ',
      help: type.help,
      run({ raw, deps }) {
        addMessage('user', escapeHtml(raw), raw);
        const wfArg = raw.slice(command.length).trim();
        const setMsg = `${title} set to`;
        if (wfArg) {
          selectWorkflow(type, wfArg, deps);
          addMessage('bot', `${setMsg} <strong style="color:var(--neon)">${escapeHtml(wfArg)}</strong>`);
          return;
        }
        renderWorkflowPicker({
          url: listingUrl(kind), kind,
          title: `Select ${article} ${nouns}workflow:`,
          loadingText: `Loading ${nouns}workflows…`,
          failLabel: `${nouns}workflows`,
          // The text-to-image picker has never had an empty message.
          emptyMsg: noun ? `No ${nouns}workflows available — add one to the <code>${kind}/</code> folder.` : null,
          current: activeWorkflow(kind),
          setMsg,
          onSelect: wf => selectWorkflow(type, wf, deps),
        });
      },
    },
    {
      name: `${command}-reset`,
      usage: `${command}-reset`,
      summary: type.resetHelp,
      args: '',
      help: type.resetHelp,
      run({ raw, deps }) {
        addMessage('user', escapeHtml(raw), raw);
        selectWorkflow(type, null, deps);
        addMessage('bot', `${title} reset to default.`);
      },
    },
  ];
}

export const workflowsCommands = [
  ...WORKFLOW_TYPES.flatMap(pickerCommands),
  {
    name: '/workflows',
    usage: '/workflows',
    summary: 'table of every workflow type & its current selection; click a row to switch',
    args: '',
    help: 'table of every workflow type and its current selection; click a row to switch it inline',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      renderWorkflowsTable(deps);
    },
  },
];
