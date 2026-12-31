import { escapeHtml, fuzzyScore } from './utils.js';
import { state } from './state.js';
import { inputEl, slashAcEl } from './dom.js';
import { registry } from './commands/index.js';

export const SLASH_COMMANDS = registry.list.map(c => ({
  cmd: c.name, desc: c.summary, args: c.args, llmChat: !!c.llmChat,
}));

const LORA_TRIGGER_RE = /(?:^|\s)(\/lora(?: (\S*))?)$/i;

let acMatches = [];
let acFocused = -1;
let acMode = 'cmd';
let loraTriggerStart = -1;

export function renderSlashAc() {
  slashAcEl.innerHTML = acMatches.map((c, i) =>
    `<div class="slash-ac-item${i === acFocused ? ' ac-focused' : ''}" data-idx="${i}">` +
    (acMode === 'macro'
      ? `<span class="slash-ac-cmd">#${escapeHtml(c.name)}</span>` +
        `<span class="slash-ac-desc">${c.steps.length} step(s)</span>`
      : acMode === 'lora'
      ? `<span class="slash-ac-cmd">${escapeHtml(c.name)}</span>` +
        `<span class="slash-ac-desc">${c.triggers ? escapeHtml(c.triggers) : 'strength ' + c.strength}</span>`
      : `<span class="slash-ac-cmd">${c.cmd}</span>` +
        `<span class="slash-ac-desc">${c.desc}</span>`) +
    `</div>`
  ).join('');
  slashAcEl.classList.add('open');
  const focused = slashAcEl.querySelector('.ac-focused');
  if (focused) focused.scrollIntoView({ block: 'nearest' });
}

export function hideSlashAc() {
  slashAcEl.classList.remove('open');
  slashAcEl.innerHTML = '';
  acMatches = [];
  acFocused = -1;
  acMode = 'cmd';
  loraTriggerStart = -1;
}

// An LLM chat completes only its own commands: no LoRAs, macros or aliases.
const inLlmChat = () => state.chatKind === 'llm';

export function updateSlashAc() {
  const before = inputEl.value.slice(0, inputEl.selectionStart);
  const m = before.match(LORA_TRIGGER_RE);
  if (m && state.LORAS.length > 0 && !inLlmChat()) {
    const query = m[2] || '';
    acMode = 'lora';
    loraTriggerStart = before.length - m[1].length;
    acMatches = state.LORAS
      .map(l => ({ ...l, score: Math.max(fuzzyScore(query, l.label), fuzzyScore(query, l.name)) }))
      .filter(l => l.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    if (acMatches.length === 0) { hideSlashAc(); return; }
    acFocused = -1;
    renderSlashAc();
    return;
  }

  acMode = 'cmd';
  const val = inputEl.value;

  if (val.startsWith('#') && !val.includes(' ') && !inLlmChat()) {
    const query = val.slice(1).toLowerCase();
    acMode = 'macro';
    acMatches = Object.entries(state.MACROS)
      .map(([name, steps]) => ({ name, steps, score: query ? fuzzyScore(query, name) : 0 }))
      .filter(m => !query || m.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8);
    if (!acMatches.length) { hideSlashAc(); return; }
    acFocused = -1;
    renderSlashAc();
    return;
  }

  if (!val.startsWith('/') || val.includes(' ')) { hideSlashAc(); return; }
  const typed = val.toLowerCase();
  acMatches = SLASH_COMMANDS.filter(c => c.cmd.startsWith(typed) && (c.llmChat || !inLlmChat()));
  if (acMatches.length === 0 || (acMatches.length === 1 && acMatches[0].cmd === typed)) {
    hideSlashAc(); return;
  }
  acFocused = -1;
  renderSlashAc();
}

export function selectSlashAcItem(idx) {
  const c = acMatches[idx];
  if (!c) return;
  if (acMode === 'macro') {
    inputEl.value = '#' + c.name;
    hideSlashAc();
    inputEl.focus();
    inputEl.style.height = 'auto';
    return;
  }
  if (acMode === 'lora') {
    const suffix = c.triggers ? ' ' + c.triggers : '';
    const tag    = `<lora:${c.name}:${c.strength}>${suffix} `;
    const caret  = inputEl.selectionStart;
    inputEl.value = inputEl.value.slice(0, loraTriggerStart) + tag + inputEl.value.slice(caret);
    const pos = loraTriggerStart + tag.length;
    hideSlashAc();
    inputEl.focus();
    inputEl.setSelectionRange(pos, pos);
  } else {
    inputEl.value = c.cmd + c.args;
    hideSlashAc();
    inputEl.focus();
    updateSlashAc();
  }
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
}

export function tryExpandAlias() {
  if (inLlmChat() || !Object.keys(state.ALIASES).length) return;
  const val    = inputEl.value;
  const cursor = inputEl.selectionStart;
  if (cursor === 0) return;
  const sep = val[cursor - 1];
  if (sep !== ' ' && sep !== '\n') return;
  const before = val.slice(0, cursor - 1);
  const m = before.match(/(\S+)$/);
  if (!m) return;
  const word      = m[1];
  if (word.startsWith('/')) return;
  const expansion = state.ALIASES[word];
  if (expansion === undefined) return;
  const wordStart = cursor - 1 - word.length;
  inputEl.value   = val.slice(0, wordStart) + expansion + val.slice(cursor - 1);
  const newCursor = wordStart + expansion.length + 1;
  inputEl.setSelectionRange(newCursor, newCursor);
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
}

// Export acFocused accessor/mutator for keyboard handler in chat.js
export function getAcState() { return { acFocused, acMode, acMatches }; }
export function setAcFocused(v) { acFocused = v; }

// Tab completion: if an item is focused select it; otherwise complete to the
// longest common prefix of all matches. Only add the args suffix (e.g. a
// trailing space) when the prefix uniquely identifies a single command.
export function tabCompleteSlashAc() {
  if (acMode === 'lora' || acMode === 'macro' || acFocused >= 0) {
    selectSlashAcItem(acFocused >= 0 ? acFocused : 0);
    return;
  }
  if (acMatches.length === 1) {
    selectSlashAcItem(0);
    return;
  }
  // Multiple matches: fill in the longest common prefix, no args suffix.
  const cmds = acMatches.map(c => c.cmd);
  let prefix = cmds[0];
  for (let i = 1; i < cmds.length; i++) {
    while (!cmds[i].startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  inputEl.value = prefix;
  inputEl.focus();
  updateSlashAc();
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
}

slashAcEl.addEventListener('click', e => {
  const item = e.target.closest('.slash-ac-item');
  if (item) selectSlashAcItem(parseInt(item.dataset.idx, 10));
});
