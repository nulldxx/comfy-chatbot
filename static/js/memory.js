// What the LLM chats remember about the user: the panel that lists it, and the note under an
// answer that changed it. The server keeps the list. See ADR/llm-chat-memory.md.

import { api } from './api.js';

const byId = id => document.getElementById(id);
const panel = byId('llm-memory-panel');
const listEl = byId('llm-memory-list');
const statusEl = byId('llm-memory-status');
const newEl = byId('llm-memory-new');
const clearBtn = byId('llm-memory-clear');
const clearCancelBtn = byId('llm-memory-clear-cancel');

let memories = [];
let maxChars = 300;
let loads = 0;

const say = message => { statusEl.textContent = message; };
const urlOf = id => '/api/memories/' + encodeURIComponent(id);

function button(label, title, onClick) {
  const el = document.createElement('button');
  el.className = 'sel-btn';
  el.textContent = label;
  el.title = title;
  el.setAttribute('aria-label', title);
  el.addEventListener('click', onClick);
  return el;
}

// ---------------------------------------------------------------------------
// The panel
// ---------------------------------------------------------------------------

function row(memory) {
  const el = document.createElement('div');
  el.className = 'llm-memory-row';
  const text = document.createElement('textarea');
  text.value = memory.text;
  text.maxLength = maxChars;
  text.rows = Math.min(4, Math.ceil(memory.text.length / 50));
  text.setAttribute('aria-label', 'Memory');
  text.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); text.blur(); }
    if (e.key === 'Escape') { text.value = memory.text; text.blur(); }
  });
  // Fires on leaving the box, if it was changed.
  text.addEventListener('change', () => {
    const wanted = text.value.trim();
    if (!wanted || wanted === memory.text) { text.value = memory.text; return; }
    change(urlOf(memory.id), { method: 'PUT', json: { text: wanted, was: memory.text } }, 'Saved.');
  });
  el.append(text, button('🗑', 'Forget this', () =>
    change(urlOf(memory.id), { method: 'DELETE', json: { was: memory.text } }, 'Forgotten.')));
  return el;
}

function askToClear(asking) {
  clearBtn.textContent = asking ? `Delete all ${memories.length} for good` : 'Delete all';
  clearBtn.dataset.asking = asking ? '1' : '';
  clearCancelBtn.hidden = !asking;
}

function draw() {
  listEl.innerHTML = '';
  // Newest first. The server lists them in the order they were added.
  [...memories].reverse()
    .sort((a, b) => (a.updated < b.updated ? 1 : a.updated > b.updated ? -1 : 0))
    .forEach(memory => listEl.appendChild(row(memory)));
  clearBtn.hidden = !memories.length;
  askToClear(false);
}

function load() {
  const mine = ++loads;
  return api('/api/memories').then(data => {
    if (mine !== loads) return;
    memories = data.memories;
    maxChars = data.max_chars;
    newEl.maxLength = maxChars;
    draw();
    if (!memories.length) say('Nothing remembered yet.');
  }).catch(err => {
    if (mine !== loads) return;
    memories = [];
    draw();
    clearBtn.hidden = false;            // the way out of a list that can't be read
    say(`⚠ ${err.message}`);
  });
}

// Make a change, then show the list as the server has it, whether or not it worked.
function change(url, init, done) {
  return api(url, init).then(() => true, err => err).then(result =>
    load().then(() => {
      say(result === true ? done : `⚠ ${result.message}`);
      return result === true;
    }));
}

function addNew() {
  const text = newEl.value.trim();
  if (!text) return;
  change('/api/memories', { json: { text } }, 'Added.').then(ok => { if (ok) newEl.value = ''; });
}

export function showMemoryPanel(open) {
  panel.hidden = !open;
  if (!open) return;
  say('');
  load();
}

// Something outside the panel changed the list.
export function refreshMemoryPanel() {
  if (!panel.hidden) load();
}

byId('llm-memory-close').addEventListener('click', () => showMemoryPanel(false));
byId('llm-memory-add').addEventListener('click', addNew);
newEl.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addNew(); }
});
clearCancelBtn.addEventListener('click', () => askToClear(false));
clearBtn.addEventListener('click', () => {
  if (!clearBtn.dataset.asking) askToClear(true);
  else change('/api/memories', { method: 'DELETE' }, 'Everything was forgotten.');
});

// ---------------------------------------------------------------------------
// The note under an answer
// ---------------------------------------------------------------------------

const LABELS = { add: 'Remembered', update: 'Updated', remove: 'Forgot' };

// Put back what one change did, unless the memory has been changed again since.
function undo({ op, id, text, before }) {
  if (op === 'add') return api(urlOf(id), { method: 'DELETE', json: { was: text } });
  if (op === 'update') return api(urlOf(id), { method: 'PUT', json: { text: before, was: text } });
  return api('/api/memories', { json: { text } });
}

// `changes` as memory_store.apply returns them.
export function memoryNote(changes) {
  const details = document.createElement('details');
  details.className = 'llm-steps';
  const summary = document.createElement('summary');
  summary.textContent = '🧠 Memory updated';
  const list = document.createElement('ul');
  changes.forEach(item => {
    const line = document.createElement('li');
    const what = document.createElement('span');
    what.textContent = `${LABELS[item.op]}: ${item.text} `;
    const undoBtn = button('Undo', 'Undo this change', () => {
      undoBtn.disabled = true;
      undo(item).then(() => {
        undoBtn.textContent = 'Undone';
        refreshMemoryPanel();
      }).catch(err => {
        what.textContent = `${LABELS[item.op]}: ${item.text} — ${err.message} `;
        // Trying again can only help if the server wasn't reached.
        undoBtn.disabled = err.status === 404 || err.status === 409;
      });
    });
    line.append(what, undoBtn);
    list.appendChild(line);
  });
  details.append(summary, list);
  return details;
}
