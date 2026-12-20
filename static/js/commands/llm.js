// /llm: ask a language model running in ComfyUI. See ADR/llm-command.md.

import { addMessage, clearBubble, scrollBottom, sendBtn } from '../dom.js';
import { escapeHtml, expandAliases } from '../utils.js';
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

// Resolves once the answer, failure or cancellation is on screen.
function askLlm(prompt) {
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
  return api('/api/llm', {
    json: {
      prompt,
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
          document.dispatchEvent(new CustomEvent('llm-reply'));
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

export const llmCommands = [
  {
    name: '/llm',
    usage: '/llm <prompt>',
    summary: 'ask a language model running in ComfyUI; replies in text',
    args: ' ',
    help: 'ask a language model running in ComfyUI and show its answer as text',
    notes: 'each question stands alone — earlier ones are not remembered &nbsp;·&nbsp; pick the model\'s workflow with <code>/llm-workflow</code>, or the model itself with <code>/sequence-llm</code>',
    run({ raw }) {
      const prompt = expandAliases(raw.trim().slice('/llm'.length).trim(), state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!prompt) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a prompt, e.g. <code>/llm suggest five names for a lighthouse keeper</code></span>');
        return;
      }
      sendBtn.disabled = true;
      return askLlm(prompt).finally(() => { sendBtn.disabled = false; });
    },
  },
];
