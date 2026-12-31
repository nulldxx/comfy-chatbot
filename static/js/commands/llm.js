// /llm: ask a language model running in Basalt, or, bare, pick the model.
// See ADR/basalt-llm.md. Conversations are LLM chats: llm_chat.js.

import { addMessage, clearBubble, scrollBottom, sendBtn } from '../dom.js';
import { escapeHtml, expandAliases, isVideoUrl } from '../utils.js';
import { GROK, pickedBasaltModel, state } from '../state.js';
import { copyText } from '../mediamenu.js';
import { api, cancelJob, streamJob } from '../api.js';

// Draw an answer into a bubble, as plain text. chat.js saves `llmReply` with the chat
// and calls this again on restore.
export function renderLlmReply(bubble, text) {
  clearBubble(bubble);
  bubble.dataset.llmReply = text;
  const reply = document.createElement('div');
  reply.className = 'llm-reply';
  reply.innerHTML = escapeHtml(text);
  const copy = document.createElement('button');
  copy.className = 'sel-btn llm-copy';
  copy.title = 'Copy this reply';
  copy.textContent = '📋';
  copy.addEventListener('click', () => {
    copyText(text).then(() => { copy.textContent = '✓'; }, () => { copy.textContent = '⚠'; })
      .then(() => setTimeout(() => { copy.textContent = '📋'; }, 1200));
  });
  bubble.appendChild(reply);
  bubble.appendChild(copy);
}

// Split `-image` off the prompt. Only the first or last word counts, so a question may
// mention it.
function parseLlmArgs(args) {
  const prompt = args.replace(/^-image(?=\s|$)|\s-image$/i, '');
  return { prompt: prompt.trim(), withImage: prompt !== args };
}

// Tells chat.js to save: an answer arrived.
function changed() {
  document.dispatchEvent(new CustomEvent('llm-reply'));
}

// Post a question and show the answer in a new bubble. Resolves once the answer, failure or cancellation is on screen.
function runLlmJob(url, body) {
  const bubble = addMessage('bot', `
    <div class="status-text">Asking ${escapeHtml(pickedBasaltModel() || 'the LLM')}…</div>
    <div class="progress-bar-wrap"><div class="progress-bar"></div></div>
  `);
  const status = bubble.querySelector('.status-text');
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'cancel-btn';
  cancelBtn.title = 'Cancel this job';
  cancelBtn.textContent = '✕';
  cancelBtn.disabled = true;
  bubble.appendChild(cancelBtn);

  const finish = html => {
    cancelBtn.remove();
    clearBubble(bubble);
    bubble.insertAdjacentHTML('afterbegin', html);
  };

  return api(url, {
    json: {
      ...body,
      ...(pickedBasaltModel() ? { model: pickedBasaltModel() } : {}),
      ...(state.currentServer ? { server: state.currentServer.address, server_os: state.currentServer.os } : {}),
    },
    fallback: 'Could not start the LLM',
  })
    .then(({ job_id: jobId }) => new Promise((resolve, reject) => {
      cancelBtn.disabled = false;
      cancelBtn.addEventListener('click', () => {
        cancelBtn.disabled = true;
        status.textContent = 'Cancelling…';
        cancelJob(jobId);
      });
      streamJob(jobId, {
        progress: msg => { status.textContent = msg.message; },
        done: msg => {
          cancelBtn.remove();
          renderLlmReply(bubble, msg.text);
          changed();
          resolve();
        },
        error: msg => reject(new Error(msg.message || 'unknown error')),
        cancelled: () => { finish('<div class="status-text">Cancelled</div>'); resolve(); },
        lost: () => reject(new Error('Lost connection to the job.')),
      });
    }))
    .catch(err => {
      finish(`<span style="color:var(--danger)">⚠ LLM failed: ${escapeHtml(err.message)}</span>`);
    })
    .then(scrollBottom);
}

const NOTE_STYLE = 'color:var(--g-700);font-size:0.85em';

// After Start Basalt: how often, and for how long, to look for its models.
const START_POLL_MS = 3000;
const START_MAX_MS = 180000;

// Bare /llm: choose this chat's LLM, a Basalt model on its server's host. Grok is deprecated: it
// is listed last, asks for confirmation, and only writes sequence and story prompts.
// Opening this never starts Basalt, which would unload ComfyUI's models: while it is down
// the list is the one it gave last time, with a button to start it.
function renderLlmPicker() {
  const bubble = addMessage('bot', '<div class="status-text">Loading models…</div>');
  const current = state.sequenceLlm;
  let picked = false;               // a poll must not redraw over the confirmation

  const pick = (model, label) => {
    picked = true;
    state.sequenceLlm = model;
    clearBubble(bubble);
    bubble.insertAdjacentHTML('afterbegin', model === GROK
      ? 'Sequence and story prompts are now written by <strong style="color:var(--neon)">Grok</strong>. <code>/llm</code> uses Basalt\'s default model.'
      : `LLM set to <strong style="color:var(--neon)">${escapeHtml(label)}</strong>, for <code>/llm</code> and for sequence and story prompts.`);
  };

  const confirmGrok = () => {
    picked = true;
    clearBubble(bubble);
    bubble.insertAdjacentHTML('afterbegin', '<strong>Switch this chat to Grok?</strong> It is deprecated, and it sends your sequence and story prompts to x.ai. Basalt keeps them on your own network.');
    const row = document.createElement('div');
    row.className = 'llm-basalt';
    const add = (label, onClick) => {
      const btn = document.createElement('button');
      btn.className = 'sel-btn';
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      row.appendChild(btn);
    };
    add('Switch to Grok', () => pick(GROK, 'Grok'));
    add('Cancel', () => { picked = false; return open(); });
    bubble.appendChild(row);
    scrollBottom();
  };

  const show = ({ models, default: preset, running }, { error = '', starting = false } = {}) => {
    clearBubble(bubble);
    bubble.insertAdjacentHTML('afterbegin', '<strong>Select an LLM:</strong>');
    const list = document.createElement('div');
    list.className = 'sel-list';
    const chosen = current === preset ? null : current;
    const add = (model, label, note, onClick = () => pick(model, label)) => {
      const isCur = model === chosen;
      const btn = document.createElement('button');
      btn.className = 'sel-btn' + (isCur ? ' current' : '');
      btn.innerHTML = escapeHtml(label)
        + (note ? ` <span style="${NOTE_STYLE}">${note}</span>` : '')
        + (isCur ? ' <span style="color:var(--neon)">✓</span>' : '');
      btn.addEventListener('click', onClick);
      list.appendChild(btn);
    };
    add(null, preset || 'Basalt\'s default model', preset ? '(default)' : '');
    models.filter(m => m !== preset).forEach(m => add(m, m));
    if (chosen && chosen !== GROK && !models.includes(chosen)) add(chosen, chosen, '(not listed)');
    add(GROK, 'Grok', '(deprecated — sequence &amp; story prompts only)',
      chosen === GROK ? undefined : confirmGrok);
    bubble.appendChild(list);

    if (!running && !error) {
      const row = document.createElement('div');
      row.className = 'llm-basalt';
      const note = document.createElement('span');
      note.style.cssText = NOTE_STYLE;
      note.textContent = starting ? 'Starting Basalt…'
        : models.length ? 'Basalt isn\'t running, so this is its last known list.'
          : 'Basalt isn\'t running, and its models haven\'t been seen yet.';
      row.appendChild(note);
      if (!starting) {
        const btn = document.createElement('button');
        btn.className = 'sel-btn';
        btn.textContent = '▶ Start Basalt';
        btn.addEventListener('click', () => start({ models, default: preset, running }));
        row.appendChild(btn);
      }
      bubble.appendChild(row);
    }
    if (error || (running && !models.length)) {
      const why = document.createElement('div');
      why.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(error || 'Basalt has no usable models.')}</span>`;
      bubble.appendChild(why);
    }
    scrollBottom();
  };

  const address = state.currentServer ? state.currentServer.address : DEFAULT_SERVER;
  const load = () => api(`/api/llm-models?${new URLSearchParams({ server: address })}`,
    { fallback: 'Could not list the models' });

  const start = known => {
    show(known, { starting: true });
    const deadline = Date.now() + START_MAX_MS;
    const failed = err => { if (!picked) show(known, { error: err.message }); };
    const poll = () => load().then(data => {
      if (picked) return;
      if (data.running) show(data);
      else if (Date.now() < deadline) setTimeout(poll, START_POLL_MS);
      else show(known, { error: 'Basalt hasn\'t come up. /server-status shows what it is doing.' });
    }).catch(failed);
    return api('/api/server-power', { json: { server: address, engine: 'basalt', action: 'start' } })
      .then(poll, failed);
  };

  const open = () => load().then(data => show(data),
    err => show({ models: [], default: null }, { error: err.message }));
  return open();
}

export const llmCommands = [
  {
    name: '/llm',
    usage: '/llm [[-image] <prompt>]',
    summary: 'pick the LLM, or ask it a question',
    args: ' ',
    help: 'on its own, pick this chat\'s LLM from Basalt\'s models. With a prompt, ask it and show its answer as text; <code>-image</code> shows it the last image from this session',
    notes: 'each question stands alone — start an LLM chat (💬 in the sidebar) for a conversation &nbsp;·&nbsp; the LLM picked also writes the prompts of <code>/sequence</code>, <code>/video-sequence</code> and <code>/video-story</code> &nbsp;·&nbsp; Grok is deprecated: it can still write those prompts, but picking it asks for confirmation, and it never answers <code>/llm</code> &nbsp;·&nbsp; Basalt and ComfyUI take turns with the GPU: asking the LLM unloads the models of an idle ComfyUI, and the next image unloads the LLM. While ComfyUI is working, the LLM is refused',
    run({ raw }) {
      const text = raw.trim().slice('/llm'.length).trim();
      if (!text) {
        addMessage('user', escapeHtml(raw), raw);
        return renderLlmPicker();
      }
      const args = parseLlmArgs(text);
      const prompt = expandAliases(args.prompt, state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!prompt) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a prompt, e.g. <code>/llm suggest five names for a lighthouse keeper</code></span>');
        return;
      }
      // The same image /i2i works on, so a default macro (🤖) sends the clicked one.
      const image = args.withImage ? state.sessionImages.at(-1) : null;
      if (args.withImage && !image) {
        addMessage('bot', 'No image from this session to send to the LLM — generate one first.');
        return;
      }
      if (image && isVideoUrl(image)) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ The last item in this session is a video — <code>-image</code> needs a still image.</span>');
        return;
      }
      sendBtn.disabled = true;
      return runLlmJob('/api/llm', { prompt, ...(image ? { image } : {}) })
        .finally(() => { sendBtn.disabled = false; });
    },
  },
];
