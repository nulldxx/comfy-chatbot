// An LLM chat: plain messages go to a Basalt model, with the pictures, videos and documents
// attached to them. See ADR/llm-chats.md.
//
// The server holds the conversation and saves it; this draws it. Leaving the chat stops
// watching an answer but not the writing of it, and opening the chat again rejoins it.

import { state } from './state.js';
import { addMessage, inputEl, messagesEl, scrollBottom, sendBtn } from './dom.js';
import { escapeHtml, isVideoUrl } from './utils.js';
import { api, cancelJob, streamJob } from './api.js';
import { addCodeCopyButtons, copyButton, renderMarkdown } from './markdown.js';
import { leavePictures, proposalCard, rejoinPictures, resumePictures } from './llm_images.js';
import { following, mediaBox, mediaElement } from './llm_media.js';
import { memoryNote, refreshMemoryPanel, showMemoryPanel } from './memory.js';

const REJOIN_MS = 2000;
const REJOIN_TRIES = 30;

// Documents, data and source files. Mirrors DATA_EXTS in config.py.
export const DATA_EXTS = [
  '.pdf', '.csv', '.tsv', '.json', '.txt', '.md', '.xlsx', '.log', '.xml', '.yaml', '.yml', '.toml',
  '.ini', '.html', '.css', '.js', '.ts', '.py', '.sh', '.ps1', '.sql', '.c', '.h', '.cpp', '.cs',
  '.java', '.go', '.rs', '.rb', '.php',
];
export const ATTACHMENT_ACCEPT = ['image/*', 'video/*', ...DATA_EXTS].join(',');

const trayEl = document.getElementById('attach-tray');
const modelEl = document.getElementById('llm-model');
const memoryBtn = document.getElementById('llm-memory');
const memoryPanel = document.getElementById('llm-memory-panel');
const memorySwitch = document.getElementById('llm-memory-on');
const instructionsBtn = document.getElementById('llm-instructions');
const instructionsPanel = document.getElementById('llm-instructions-panel');
const instructionsText = document.getElementById('llm-instructions-text');

export const isLlmChat = () => state.chatKind === 'llm';

// The question being answered: {question, elements, reply, text, jobId, stream}, or null.
// A handler whose turn is no longer this one belongs to a chat that has been left.
let turn = null;
// Attachments waiting to be sent: {kind, name, url, chip}, url null while uploading.
let tray = [];
// The server whose models are in the picker.
let modelsFrom = null;
let modelDefault = null;

export const isAnswering = () => turn !== null;

const error = message => addMessage('bot', `<span style="color:var(--danger)">⚠ ${escapeHtml(message)}</span>`);

// ---------------------------------------------------------------------------
// Opening and leaving
// ---------------------------------------------------------------------------

// Forget the chat on screen, whichever kind comes next. The server finishes its answer.
export function leaveLlmChat() {
  if (turn && turn.stream) turn.stream.close();
  turn = null;
  leavePictures();
  tray.forEach(deleteUnsent);
  clearTray();
  modelsFrom = null;
  instructionsPanel.hidden = true;
  showMemoryPanel(false);
  sendBtn.disabled = false;
}

// Draw a saved chat. The caller has already reset everything with newChat('llm').
export function showSavedLlmChat(data) {
  const settings = data.settings || {};
  state.llmChat = {
    system: data.system || '', model: settings.model || null, memory: !!settings.memory,
  };
  state.currentServer = settings.server || null;
  state.recordingName = data.recordingName;
  modelsFrom = null;                    // so that the picker is drawn for this chat
  messagesEl.innerHTML = '';
  for (const message of data.messages || []) {
    if (message.role === 'user') {
      showQuestion(message);
      if (message.content) state.history.unshift(message.content);
    } else {
      finishReply(showReply(), message.content, message);
    }
  }
  rejoinPictures(data.active_images);
  if (data.active_turn) {
    const { question, job_id: jobId } = data.active_turn;
    turn = startTurn(question);
    watch(turn, jobId);
  }
  scrollBottom();
}

// ---------------------------------------------------------------------------
// Header: model and instructions
// ---------------------------------------------------------------------------

function settingsPayload() {
  const server = state.currentServer;
  return {
    system: state.llmChat.system,
    model: state.llmChat.model,
    memory: !!state.llmChat.memory,
    ...(server ? { server: server.address, server_os: server.os, server_name: server.name } : {}),
  };
}

function saveLlmSettings() {
  return api('/api/llm-chats/' + encodeURIComponent(state.recordingName), {
    method: 'PATCH', json: settingsPayload(),
  }).catch(err => {
    // Not saved yet: its first question will carry them.
    if (err.status !== 404) error(`Could not save the chat's settings: ${err.message}`);
  });
}

function drawModels(models) {
  const { model } = state.llmChat;
  const names = models.filter(m => m !== modelDefault);
  if (model && model !== modelDefault && !names.includes(model)) names.push(model);
  modelEl.innerHTML = '';
  const add = (value, label) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    modelEl.appendChild(option);
  };
  add('', modelDefault ? `${modelDefault} (default)` : 'Default model');
  names.forEach(name => add(name, name));
  modelEl.value = model && model !== modelDefault ? model : '';
}

// Called whenever the header is redrawn, which includes a change of server.
export function syncLlmHeader() {
  instructionsBtn.classList.toggle('active', !!state.llmChat.system);
  memoryBtn.classList.toggle('active', !!state.llmChat.memory);
  memorySwitch.checked = !!state.llmChat.memory;
  sendBtn.textContent = turn ? 'Stop' : 'Send';
  const address = state.currentServer ? state.currentServer.address : DEFAULT_SERVER;
  if (address === modelsFrom) return;
  const switched = modelsFrom !== null;
  modelsFrom = address;
  modelDefault = null;
  drawModels([]);
  if (switched) saveLlmSettings();
  api(`/api/llm-models?${new URLSearchParams({ server: address })}`)
    .then(data => {
      if (!isLlmChat() || modelsFrom !== address) return;
      modelDefault = data.chat_default;
      drawModels(data.models);
    })
    .catch(err => { if (modelsFrom === address) modelEl.title = err.message; });
}

function toggleInstructions(open = instructionsPanel.hidden) {
  instructionsPanel.hidden = !open;
  if (!open) return;
  showMemoryPanel(false);
  instructionsText.value = state.llmChat.system;
  instructionsText.focus();
}

modelEl.addEventListener('change', () => {
  state.llmChat.model = modelEl.value || null;
  saveLlmSettings();
});
memoryBtn.addEventListener('click', () => {
  toggleInstructions(false);
  showMemoryPanel(memoryPanel.hidden);
});
memorySwitch.addEventListener('change', () => {
  state.llmChat.memory = memorySwitch.checked;
  syncLlmHeader();
  saveLlmSettings();
});
instructionsBtn.addEventListener('click', () => toggleInstructions());
document.getElementById('llm-instructions-cancel').addEventListener('click', () => toggleInstructions(false));
document.getElementById('llm-instructions-save').addEventListener('click', () => {
  state.llmChat.system = instructionsText.value.trim();
  toggleInstructions(false);
  syncLlmHeader();
  saveLlmSettings();
});

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------

function syncTray() {
  trayEl.hidden = !tray.length;
  sendBtn.disabled = !turn && tray.some(item => !item.url);
}

function clearTray() {
  tray = [];
  trayEl.innerHTML = '';
  trayEl.hidden = true;
}

// It was uploaded when it was attached. The server keeps it if a chat has it after all, and clears
// out what is missed here (attachments.py).
function deleteUnsent({ url }) {
  if (!url) return;
  api('/api/attachments/' + encodeURIComponent(url.split('/').pop()), { method: 'DELETE' }).catch(() => {});
}

function addToTray(item) {
  item.chip = document.createElement('div');
  item.chip.className = 'attach-chip llm-media';
  const remove = document.createElement('button');
  remove.className = 'attach-remove';
  remove.title = `Remove ${item.name}`;
  remove.textContent = '✕';
  remove.addEventListener('click', () => {
    dropFromTray(item);
    deleteUnsent(item);
  });
  const label = document.createElement('span');
  label.textContent = item.name;
  item.chip.append(label, remove);
  if (item.url) showInChip(item);
  tray.push(item);
  trayEl.appendChild(item.chip);
  syncTray();
}

function showInChip(item) {
  const media = mediaElement(item);
  media.controls = false;
  if (item.kind === 'data') media.textContent = '📄';       // its name is beside it
  item.chip.insertBefore(media, item.chip.children[0]);
}

function dropFromTray(item) {
  tray = tray.filter(other => other !== item);
  item.chip.remove();
  syncTray();
}

// What a dropped file is to an LLM, or null. Some systems give videos no MIME type.
export function attachmentKind(file) {
  const name = (file.name || '').toLowerCase();
  if (DATA_EXTS.some(ext => name.endsWith(ext))) return 'data';     // first: .ts is also a video type
  const kind = (file.type || '').split('/')[0];
  if (['image', 'video', 'audio'].includes(kind)) return kind;
  return isVideoUrl(name) ? 'video' : null;
}

// `prepare(file)` may resolve to another file to upload in its place.
export function attachFiles(files, { prepare = async file => file } = {}) {
  for (const file of files) {
    const kind = attachmentKind(file);
    if (kind === 'audio') {
      error(`${file.name}: sound isn't supported yet, as the models can't hear it.`);
      continue;
    }
    if (!kind) {
      error(`${file.name}: only pictures, videos, PDFs, spreadsheets (.xlsx), and text, data and source files can be attached.`);
      continue;
    }
    const item = { kind, name: file.name, url: null };
    addToTray(item);
    prepare(file)
      .then(ready => {
        const body = new FormData();
        body.append('file', ready);
        body.append('kind', kind);
        body.append('for', 'llm-chat');
        return api('/api/upload-reference', { method: 'POST', body });
      })
      .then(({ url }) => {
        if (!tray.includes(item)) {
          deleteUnsent({ url });
          return;
        }
        item.url = url;
        showInChip(item);
        syncTray();
      })
      .catch(err => {
        if (!tray.includes(item)) return;
        dropFromTray(item);
        error(`Could not attach ${file.name}: ${err.message}`);
      });
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

function showQuestion({ content, attachments = [] }) {
  const bubble = addMessage('user', `<div class="llm-question">${escapeHtml(content)}</div>`, content);
  bubble.parentElement.classList.add('llm-turn');
  attachments.forEach(item => bubble.appendChild(mediaBox(item)));
  return bubble;
}

// An empty reply: {bubble, status, body}.
function showReply() {
  const bubble = addMessage('bot', '');
  bubble.parentElement.classList.add('llm-turn');
  const status = document.createElement('div');
  status.className = 'status-text';
  const body = document.createElement('div');
  body.className = 'llm-md';
  bubble.append(status, body);
  return { bubble, status, body };
}

const count = (n, one, many) => (n ? [`${n} ${n === 1 ? one : many}`] : []);

function searchRow(step) {
  const what = document.createElement('span');
  what.textContent = `“${step.query}”`;
  return what;
}

function webLink(url, text) {
  const link = document.createElement('a');
  link.textContent = text || url;
  if (/^https?:/i.test(url)) {
    link.href = url;
    link.title = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  return link;
}

const pageRow = step => webLink(step.url, step.title);

function pictureSearchRow({ query, found }) {
  const row = document.createElement('span');
  row.textContent = `“${query}”: looked at ${found}`;
  return row;
}

// The pictures an answer found on the web, each with a link to where it is from.
function foundPictures(files) {
  const grid = document.createElement('div');
  grid.className = 'llm-found';
  for (const file of files) {
    const item = document.createElement('figure');
    const caption = document.createElement('figcaption');
    caption.append(webLink(file.source, file.title || file.source.split('/')[2]));
    item.append(mediaBox(file), caption);
    grid.appendChild(item);
  }
  return grid;
}

function pythonRow(step) {
  const row = document.createElement('div');
  for (const [className, text] of [['llm-code', step.code], ['llm-output', step.output]]) {
    if (!text) continue;
    const pre = document.createElement('pre');
    pre.className = className;
    pre.textContent = text;
    row.appendChild(pre);
  }
  return row;
}

function documentRow({ name, pages: [first, last] }) {
  const row = document.createElement('span');
  row.textContent = `${name}, ${first === last ? `page ${first}` : `pages ${first}–${last}`}`;
  return row;
}

function findRow({ name, text, matches }) {
  const row = document.createElement('span');
  row.textContent = `“${text}” in ${name}: ${matches || 'not'} found`;
  return row;
}

function promptSearchRow({ query, found }) {
  const row = document.createElement('span');
  row.textContent = `${query ? `“${query}”` : 'all prompts'}: ${found || 'nothing'} found`;
  return row;
}

function chatSearchRow({ query, chats }) {
  const row = document.createElement('span');
  row.textContent = `“${query}”: ${chats.join(', ') || 'nothing found'}`;
  return row;
}

// A call that came to nothing. Its error is added by toolSteps.
function failedRow({ tool, sent }) {
  const row = document.createElement('div');
  row.textContent = tool;
  if (sent) {
    const pre = document.createElement('pre');
    pre.className = 'llm-code';
    pre.textContent = sent;
    row.appendChild(pre);
  }
  return row;
}

function noToolsRow() {
  const row = document.createElement('span');
  row.textContent = 'The model was asked again without its tools, so it could not use any';
  return row;
}

const PICTURE_TOOLS = ['generate_image', 'edit_image'];

// What a model can do with its tools, by the `kind` of the server's ToolSet.steps. `row` draws
// one. Its text comes from the model or a web page, so never as HTML. Steps of kind "image" and
// "pictures" are not among them: finishReply draws those for themselves.
const STEP_KINDS = {
  search: { icon: '🌐', one: 'search', many: 'searches', row: searchRow },
  page: { icon: '🌐', one: 'page', many: 'pages', row: pageRow },
  picture_search: { icon: '🖼️', one: 'picture search', many: 'picture searches', row: pictureSearchRow },
  page_pictures: { icon: '🖼️', one: 'page\'s pictures', many: 'pages\' pictures', row: pageRow },
  document: { icon: '📄', one: 'reading', many: 'readings', row: documentRow },
  find: { icon: '📄', one: 'search in a file', many: 'searches in files', row: findRow },
  chat_search: { icon: '💬', one: 'search in earlier chats', many: 'searches in earlier chats', row: chatSearchRow },
  chat: { icon: '💬', one: 'earlier chat read', many: 'readings of earlier chats', row: documentRow },
  prompt_search: { icon: '📝', one: 'search in your prompts', many: 'searches in your prompts', row: promptSearchRow },
  prompt: { icon: '📝', one: 'prompt read', many: 'readings of prompts', row: documentRow },
  python: { icon: '🐍', one: 'Python run', many: 'Python runs', row: pythonRow },
  failed: { icon: '⚠️', one: 'failed tool call', many: 'failed tool calls', row: failedRow },
  no_tools: { icon: '⚠️', one: 'answer without tools', many: 'answers without tools', row: noToolsRow },
};

// The steps of an answer, folded, or null if there are none this page knows.
function toolSteps(all) {
  const steps = (all || []).filter(step => Object.hasOwn(STEP_KINDS, step.kind));
  if (!steps.length) return null;
  const details = document.createElement('details');
  details.className = 'llm-steps';
  // No picture card came of it, so say why without being asked.
  details.open = steps.some(({ kind, tool }) => kind === 'failed' && PICTURE_TOOLS.includes(tool))
    && !all.some(step => step.kind === 'image');
  const summary = document.createElement('summary');
  const used = Object.entries(STEP_KINDS).filter(([kind]) => steps.some(step => step.kind === kind));
  const icons = [...new Set(used.map(([, { icon }]) => icon))].join('');
  summary.textContent = `${icons} ` + used.flatMap(([kind, { one, many }]) =>
    count(steps.filter(step => step.kind === kind).length, one, many)).join(', ');
  const list = document.createElement('ul');
  steps.forEach(step => {
    const row = document.createElement('li');
    row.appendChild(STEP_KINDS[step.kind].row(step));
    if (step.error) {
      const failed = document.createElement('span');
      failed.className = 'llm-web-error';
      failed.textContent = ` — ${step.error}`;
      row.appendChild(failed);
    }
    list.appendChild(row);
  });
  details.append(summary, list);
  return details;
}

function closePermission(reply) {
  if (reply.card) reply.card.remove();
  reply.card = null;
}

// The model wants to use something this chat hasn't allowed yet: `asked` is the job's
// "permission" event. The text is the model's, so it is never drawn as HTML.
function askPermission(reply, jobId, asked) {
  closePermission(reply);
  const card = reply.card = document.createElement('div');
  card.className = 'llm-permission';
  const line = (className, text) => {
    const el = document.createElement('div');
    el.className = className;
    el.textContent = text;
    return el;
  };
  const failed = line('llm-permission-error', '');
  const buttons = document.createElement('div');
  buttons.className = 'llm-permission-buttons';
  const all = [[true, 'Allow in this chat'], [false, 'Don\'t allow']].map(([allow, label]) => {
    const button = document.createElement('button');
    button.className = 'sel-btn';
    button.textContent = label;
    button.addEventListener('click', () => {
      all.forEach(b => { b.disabled = true; });
      failed.textContent = '';
      api(`/api/tool-permission/${encodeURIComponent(jobId)}`, { json: { id: asked.id, allow } })
        .then(() => card.remove(), err => {
          if (err.status === 409 || err.status === 404) { card.remove(); return; }
          all.forEach(b => { b.disabled = false; });
          failed.textContent = `Could not answer: ${err.message}`;
        });
    });
    return button;
  });
  buttons.append(...all);
  card.append(line('llm-permission-title', asked.title), line('llm-permission-detail', asked.detail),
    line('llm-permission-note', asked.note), buttons, failed);
  reply.bubble.appendChild(card);
}

// `stopped` and `steps` are the saved answer's, or the "done" event's. Older answers have `web`
// for `steps`. Only the event has `memory`.
function finishReply(reply, text, { stopped, web, steps = web, memory }) {
  const { bubble, status, body } = reply;
  closePermission(reply);
  status.remove();
  renderMarkdown(body, text);
  addCodeCopyButtons(body);
  if (stopped) {
    const note = document.createElement('div');
    note.className = 'status-text';
    note.textContent = 'Stopped';
    bubble.appendChild(note);
  }
  for (const step of steps || []) {
    if (step.kind === 'image') bubble.appendChild(proposalCard(step));
    else if (step.kind === 'pictures') bubble.appendChild(foundPictures(step.files));
    else (step.files || []).forEach(file => bubble.appendChild(mediaBox(file)));
  }
  const done = toolSteps(steps);
  if (done) bubble.appendChild(done);
  if (memory && memory.length) {
    bubble.appendChild(memoryNote(memory));
    refreshMemoryPanel();
  }
  bubble.appendChild(copyButton(text, 'Copy this reply'));
}

// ---------------------------------------------------------------------------
// A turn
// ---------------------------------------------------------------------------

function startTurn(question) {
  const t = { question, asked: showQuestion(question), reply: showReply(), text: '', jobId: null, stream: null };
  t.reply.status.textContent = 'Asking…';
  return t;
}

function endTurn() {
  turn = null;
  syncLlmHeader();
  syncTray();
}

// Nothing was saved, so put the question back to be sent again.
function takeBack(t, message) {
  if (t !== turn) return;
  t.asked.parentElement.remove();
  t.reply.bubble.parentElement.remove();
  inputEl.value = [t.question.content, inputEl.value].filter(Boolean).join('\n');
  (t.question.attachments || []).forEach(item => addToTray({ ...item }));
  endTurn();
  if (message) error(message);
}

export function sendLlmMessage() {
  const text = inputEl.value.trim();
  if (turn || sendBtn.disabled || (!text && !tray.length)) return Promise.resolve();
  const question = {
    role: 'user',
    content: text,
    ...(tray.length ? { attachments: tray.map(({ kind, url, name }) => ({ kind, url, name })) } : {}),
  };
  inputEl.value = '';
  inputEl.style.height = 'auto';
  if (text && state.history[0] !== text) state.history.unshift(text);
  clearTray();
  const t = turn = startTurn(question);
  syncLlmHeader();
  return api(`/api/llm-chats/${encodeURIComponent(state.recordingName)}/turn`, {
    json: { text, attachments: question.attachments || [], ...settingsPayload() },
    fallback: 'Could not ask the LLM',
  }).then(({ job_id: jobId }) => {
    if (t.stopped) cancelJob(jobId);
    document.dispatchEvent(new CustomEvent('chats-changed'));
    if (t === turn) watch(t, jobId);
  }, err => takeBack(t, err.message));
}

export function stopLlmTurn() {
  if (!turn || turn.stopped) return;
  turn.stopped = true;
  turn.reply.status.textContent = 'Stopping…';
  closePermission(turn.reply);
  if (turn.jobId) cancelJob(turn.jobId);
}

// The server replays an answer from its start, so watching one again starts its text again.
function watch(t, jobId) {
  if (t.stream) t.stream.close();
  t.watches = (t.watches || 0) + 1;     // a rejoin() still under way gives up
  t.jobId = jobId;
  t.text = '';
  const { status, body } = t.reply;
  closePermission(t.reply);
  let drawing = false;
  const draw = () => {
    if (drawing) return;
    drawing = true;
    requestAnimationFrame(() => {
      drawing = false;
      if (t === turn) following(() => renderMarkdown(body, t.text));
    });
  };
  t.stream = streamJob(jobId, {
    progress: msg => { if (!t.stopped) status.textContent = msg.message; },
    delta: msg => { t.text += msg.text; draw(); },
    permission: msg => { if (!t.stopped) following(() => askPermission(t.reply, jobId, msg)); },
    permission_closed: () => closePermission(t.reply),
    reset: () => { t.text = ''; draw(); },
    done: msg => {
      if (t !== turn) return;
      if (msg.name) state.recordingName = msg.name;
      following(() => finishReply(t.reply, msg.text, msg));
      endTurn();
      document.dispatchEvent(new CustomEvent('chats-changed'));
    },
    cancelled: () => takeBack(t),
    error: msg => takeBack(t, msg.message || 'The LLM failed'),
    lost: () => rejoin(t, REJOIN_TRIES),
  });
  syncLlmHeader();
}

// The page is on screen again. A phone may have cut the connection without saying so.
export function resumeLlmTurn() {
  if (turn && turn.jobId) watch(turn, turn.jobId);
  resumePictures();
}

// The connection dropped, but the answer goes on being written. Load the chat again: it
// has the answer, or the job to watch.
function rejoin(t, tries) {
  if (t !== turn) return;
  const { watches } = t;
  const superseded = () => t !== turn || t.watches !== watches;
  t.reply.status.textContent = 'Reconnecting…';
  setTimeout(() => {
    if (superseded()) return;
    api('/api/chats/' + encodeURIComponent(state.recordingName)).then(data => {
      if (superseded()) return;
      const last = (data.messages || []).at(-1);
      if (data.active_turn) {
        watch(t, data.active_turn.job_id);
      } else if (last && last.role === 'assistant' && data.messages.at(-2).content === t.question.content) {
        finishReply(t.reply, last.content, last);
        endTurn();
      } else {
        takeBack(t, 'The connection was lost and no answer was saved.');
      }
    }).catch(err => {
      if (superseded()) return;
      // A first answer gives the chat a new name, which the job's last event carries.
      if (err.status === 404 && t.jobId && !t.askedJob) {
        t.askedJob = true;
        watch(t, t.jobId);
      } else if (tries > 1 && err.status !== 404) rejoin(t, tries - 1);
      else takeBack(t, 'Lost the connection. If the answer was finished, it is in the chat list.');
    });
  }, REJOIN_MS);
}
