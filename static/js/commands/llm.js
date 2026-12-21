// /llm: ask a language model running in ComfyUI (ADR/llm-command.md), or, bare, pick
// the model (ADR/llm-picker.md).
// /llm-chat: a conversation with one, until /quit. See ADR/llm-chat.md.

import { addMessage, clearBubble, scrollBottom, sendBtn } from '../dom.js';
import { escapeHtml, expandAliases, isVideoUrl } from '../utils.js';
import { state, activeWorkflow } from '../state.js';
import { applyProgressTick } from '../progress.js';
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

// Tells chat.js to save: an answer arrived, or a conversation was opened or closed.
function changed() {
  document.dispatchEvent(new CustomEvent('llm-reply'));
}

// Post a question and show the answer in a new bubble. onDone(msg) gets the job's "done"
// event. Resolves once the answer, failure or cancellation is on screen.
function runLlmJob(url, body, onDone = () => {}) {
  const bubble = addMessage('bot', `
    <div class="status-text">Asking ${escapeHtml(state.sequenceLlm || 'the LLM')}…</div>
    <div class="progress-bar-wrap"><div class="progress-bar"></div></div>
    <div class="progress-caption"></div>
  `);
  const status = bubble.querySelector('.status-text');
  const barWrap = bubble.querySelector('.progress-bar-wrap');
  const caption = bubble.querySelector('.progress-caption');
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

  const workflow = activeWorkflow('llm');
  return api(url, {
    json: {
      ...body,
      ...(workflow ? { workflow } : {}),
      ...(state.sequenceLlm ? { model: state.sequenceLlm } : {}),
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
        tick: msg => applyProgressTick(barWrap, caption, msg),
        done: msg => {
          cancelBtn.remove();
          renderLlmReply(bubble, msg.text);
          onDone(msg);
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

// Send a plain message to the open conversation. It joins the context only once it is
// answered, so a failed or cancelled one can be sent again. The answer goes to the
// conversation it was asked in, even if another has been opened since.
export function sendLlmChat(text) {
  const chat = state.llmChat;
  const question = { role: 'user', content: text };
  addMessage('user', escapeHtml(text), text);
  sendBtn.disabled = true;
  return runLlmJob('/api/llm-chat', {
    system: chat.system,
    messages: [...chat.messages, question],
  }, msg => { chat.messages.push(question, ...msg.messages); })
    .finally(() => { sendBtn.disabled = false; });
}

const NOTE_STYLE = 'color:var(--g-700);font-size:0.85em';

// Bare /llm: choose this chat's LLM, Grok or a model on its ComfyUI server. Grok only
// writes sequence and story prompts, so with it picked /llm runs the workflow's own model.
function renderLlmPicker(deps) {
  const bubble = addMessage('bot', '<div class="status-text">Loading models…</div>');
  const current = state.sequenceLlm;

  const pick = model => {
    state.sequenceLlm = model;
    deps.updateHeaderStatus();        // names the model while an /llm-chat is open
    clearBubble(bubble);
    bubble.insertAdjacentHTML('afterbegin', model
      ? `LLM set to <strong style="color:var(--neon)">${escapeHtml(model)}</strong>, for <code>/llm</code> and for sequence and story prompts.`
      : 'Sequence and story prompts are now written by <strong style="color:var(--neon)">Grok</strong>. <code>/llm</code> uses its workflow\'s own model.');
  };

  const show = ({ models, default: preset }, error = '') => {
    clearBubble(bubble);
    bubble.insertAdjacentHTML('afterbegin', '<strong>Select an LLM:</strong>');
    const list = document.createElement('div');
    list.className = 'sel-list';
    const add = (model, label, note) => {
      const isCur = model === current;
      const btn = document.createElement('button');
      btn.className = 'sel-btn' + (isCur ? ' current' : '');
      btn.innerHTML = escapeHtml(label)
        + (note ? ` <span style="${NOTE_STYLE}">${note}</span>` : '')
        + (isCur ? ' <span style="color:var(--neon)">✓</span>' : '');
      btn.addEventListener('click', () => pick(model));
      list.appendChild(btn);
    };
    add(null, 'Grok', '(sequence &amp; story prompts only)');
    models.forEach(m => add(m, m, m === preset ? '(workflow default)' : ''));
    if (current && !models.includes(current)) add(current, current, '(not listed)');
    bubble.appendChild(list);
    if (error || !models.length) {
      const why = document.createElement('div');
      why.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(error || 'No local models found on this server.')}</span>`;
      bubble.appendChild(why);
    }
    scrollBottom();
  };

  const query = new URLSearchParams();
  const workflow = activeWorkflow('llm');
  if (workflow) query.set('workflow', workflow);
  if (state.currentServer) query.set('server', state.currentServer.address);
  return api(`/api/llm-models?${query}`, { fallback: 'Could not list the local models' })
    .then(data => show(data), err => show({ models: [], default: null }, err.message));
}

export const llmCommands = [
  {
    name: '/llm',
    usage: '/llm [[-image] <prompt>]',
    summary: 'pick the LLM (Grok or a local model), or ask the local one a question',
    args: ' ',
    help: 'on its own, pick this chat\'s LLM: Grok or a model on the ComfyUI server. With a prompt, ask a language model running in ComfyUI and show its answer as text; <code>-image</code> shows it the last image from this session',
    notes: 'each question stands alone — use <code>/llm-chat</code> for a conversation &nbsp;·&nbsp; the LLM picked also writes the prompts of <code>/sequence</code>, <code>/video-sequence</code> and <code>/video-story</code>, which is all Grok does: with Grok picked, questions go to the workflow\'s own model &nbsp;·&nbsp; if a local model fails, the run stops rather than falling back to Grok &nbsp;·&nbsp; pick the workflow with <code>/llm-workflow</code>',
    run({ raw, deps }) {
      const text = raw.trim().slice('/llm'.length).trim();
      if (!text) {
        addMessage('user', escapeHtml(raw), raw);
        return renderLlmPicker(deps);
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
  {
    name: '/llm-chat',
    usage: '/llm-chat [system prompt]',
    summary: 'chat with a language model that remembers the conversation; /quit ends it',
    args: ' ',
    help: 'start a conversation with a language model running in ComfyUI — plain messages go to it, and it remembers them, until <code>/quit</code>; the system prompt applies throughout (without one, the workflow\'s own is used)',
    notes: 'slash commands still work, and <code>#macro</code> steps still generate images &nbsp;·&nbsp; same model and workflow as <code>/llm</code> &nbsp;·&nbsp; saved with the chat &nbsp;·&nbsp; when the conversation outgrows the model\'s context, the oldest turns are forgotten',
    run({ raw, deps }) {
      const system = expandAliases(raw.trim().slice('/llm-chat'.length).trim(), state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!system && state.llmChat) {
        addMessage('bot', `You are chatting with the LLM. System prompt: ${state.llmChat.system
          ? `<code>${escapeHtml(state.llmChat.system)}</code>` : 'the workflow\'s own'}.<br><code>/quit</code> ends the chat; <code>/llm-chat &lt;system prompt&gt;</code> starts a new one.`);
        return;
      }
      state.llmChat = { system, messages: [] };
      deps.updateHeaderStatus();
      addMessage('bot', `${system ? 'Chat' : 'Chat, with the workflow\'s own system prompt,'} started with <b>${escapeHtml(state.sequenceLlm || 'the LLM')}</b>. Plain messages now go to it; <code>/quit</code> ends the chat.`);
      changed();
    },
  },
  {
    name: '/quit',
    usage: '/quit',
    summary: 'end the /llm-chat conversation',
    args: '',
    help: 'end the <code>/llm-chat</code> conversation — plain messages generate images again',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.llmChat) {
        addMessage('bot', 'No LLM chat is open — <code>/llm-chat &lt;system prompt&gt;</code> starts one.');
        return;
      }
      state.llmChat = null;
      deps.updateHeaderStatus();
      addMessage('bot', `Chat ended. Plain messages generate ${state.t2vMode ? 'videos' : 'images'} again.`);
      changed();
    },
  },
];
