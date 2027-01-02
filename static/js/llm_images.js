// The pictures a model proposes in an LLM chat. Each is a card with its prompt and a button: only
// the user's click makes one. See ADR/llm-images.md.
//
// The server saves a finished picture with the chat, so leaving only stops the watching.

import { state } from './state.js';
import { api, cancelJob, streamJob } from './api.js';
import { applyProgressTick, resetProgress } from './progress.js';
import { following, mediaBox } from './llm_media.js';

const REJOIN_MS = 2000;
const REJOIN_TRIES = 30;

// The cards on screen, by the id of their proposal. One that isn't here has been left.
const cards = new Map();

function element(tag, className, text = '') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

// The pictures an edit is made from. Several have the tags that the prompt calls them by.
function sourcesRow(sources) {
  const row = element('div', 'llm-picture-sources');
  sources.forEach((source, i) => {
    const box = element('div', 'llm-picture-source');
    box.appendChild(mediaBox({ kind: 'image', ...source }));
    if (sources.length > 1) box.appendChild(element('div', 'llm-picture-tag', `<image${i + 1}>`));
    row.appendChild(box);
  });
  return row;
}

// `step` is an answer's step of kind "image". Its text is the model's, so never HTML.
export function proposalCard(step) {
  const others = step.others || [];
  const card = { id: step.id, files: [], stream: null, jobId: null, watches: 0 };
  card.el = element('div', 'llm-picture');
  card.el.appendChild(element('div', 'llm-picture-title',
    !step.source ? '🎨 New picture'
      : `🎨 Edit of ${step.source.name}${others.length ? ` with ${others.map(o => o.name).join(', ')}` : ''}`));
  if (step.source) card.el.appendChild(sourcesRow([step.source, ...others]));
  card.prompt = element('textarea', 'llm-picture-prompt');
  card.prompt.value = step.prompt;
  card.prompt.rows = 4;
  card.prompt.title = 'The prompt. You can change it first.';
  card.made = element('div', 'llm-picture-made');
  card.status = element('div', 'status-text');
  card.bar = element('div', 'progress-bar-wrap');
  card.bar.appendChild(element('div', 'progress-bar'));
  card.caption = element('div', 'progress-caption');
  card.failed = element('div', 'llm-permission-error');
  card.make = element('button', 'sel-btn');
  card.make.addEventListener('click', () => make(card));
  card.cancel = element('button', 'sel-btn', 'Cancel');
  card.cancel.addEventListener('click', () => {
    card.cancelled = true;
    card.cancel.disabled = true;
    card.status.textContent = 'Cancelling…';
    if (card.jobId) cancelJob(card.jobId);
  });
  const buttons = element('div', 'llm-permission-buttons');
  buttons.append(card.make, card.cancel);
  card.el.append(card.prompt, card.made, card.status, card.bar, card.caption, buttons, card.failed);
  cards.set(card.id, card);
  showFiles(card, step.files);
  idle(card);
  return card.el;
}

function showFiles(card, files, loaded = () => {}) {
  for (const file of files || []) {
    if (card.files.includes(file.url)) continue;
    card.files.push(file.url);
    const box = mediaBox(file);
    box.children[0].addEventListener('load', loaded);      // it has no height before that
    card.made.appendChild(box);
  }
}

function setBusy(card, busy) {
  card.make.hidden = busy;
  card.cancel.hidden = card.bar.hidden = card.caption.hidden = card.status.hidden = !busy;
  card.cancel.disabled = false;
  card.prompt.readOnly = busy;
}

function idle(card, message = '') {
  card.jobId = card.stream = null;
  card.watches += 1;
  setBusy(card, false);
  card.make.textContent = card.files.length ? 'Make another' : 'Make picture';
  card.failed.textContent = message;
}

function busy(card) {
  card.failed.textContent = '';
  card.cancelled = false;
  card.status.textContent = 'Starting…';
  resetProgress(card.bar, card.caption);
  setBusy(card, true);
}

const left = card => cards.get(card.id) !== card;

function make(card) {
  const prompt = card.prompt.value.trim();
  if (!prompt) { card.failed.textContent = 'It needs a prompt.'; return; }
  busy(card);
  api(`/api/llm-chats/${encodeURIComponent(state.recordingName)}/images`, {
    json: { id: card.id, prompt }, fallback: 'Could not make the picture',
  }).then(({ job_id: jobId }) => {
    if (card.cancelled) cancelJob(jobId);
    if (!left(card)) watch(card, jobId);
  }, err => {
    if (left(card)) return;
    // Another page is making it.
    if (err.status === 409) rejoin(card, REJOIN_TRIES);
    else idle(card, err.message);
  });
}

// The server replays a job from its start, so this can be called again at any time.
function watch(card, jobId) {
  if (card.stream) card.stream.close();
  card.jobId = jobId;
  card.watches += 1;
  card.stream = streamJob(jobId, {
    progress: msg => { if (!card.cancelled) card.status.textContent = msg.message; },
    tick: msg => applyProgressTick(card.bar, card.caption, msg),
    done: msg => following(follow => { showFiles(card, msg.files, follow); idle(card); }),
    cancelled: () => idle(card),
    error: msg => idle(card, msg.message || 'The picture failed'),
    lost: () => rejoin(card, REJOIN_TRIES),
  });
}

// The connection dropped, but the picture goes on being made. The chat has it, or its job.
function rejoin(card, tries) {
  card.stream = null;
  const watches = card.watches += 1;
  const superseded = () => left(card) || card.watches !== watches;
  card.status.textContent = 'Reconnecting…';
  setTimeout(() => {
    if (superseded()) return;
    api('/api/chats/' + encodeURIComponent(state.recordingName)).then(data => {
      if (superseded()) return;
      const active = (data.active_images || []).find(({ id }) => id === card.id);
      if (active) { watch(card, active.job_id); return; }
      const step = (data.messages || []).flatMap(m => m.steps || []).find(({ id }) => id === card.id);
      const had = card.files.length;
      showFiles(card, step && step.files);
      idle(card, card.files.length > had ? '' : 'The connection was lost and no picture was saved.');
    }).catch(err => {
      if (superseded()) return;
      if (tries > 1 && err.status !== 404) rejoin(card, tries - 1);
      else idle(card, 'Lost the connection. If the picture was finished, it is in the chat.');
    });
  }, REJOIN_MS);
}

// A chat was opened: `active` is its active_images, those still being made.
export function rejoinPictures(active) {
  for (const { id, job_id: jobId, prompt } of active || []) {
    const card = cards.get(id);
    if (!card) continue;
    card.prompt.value = prompt;
    busy(card);
    watch(card, jobId);
  }
}

// The page is on screen again. A phone may have cut the connections without saying so.
export function resumePictures() {
  cards.forEach(card => { if (card.jobId) watch(card, card.jobId); });
}

export function leavePictures() {
  cards.forEach(card => { if (card.stream) card.stream.close(); });
  cards.clear();
}
