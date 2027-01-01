// The page at /chat: the LLM chats on their own, to install on a phone. It shares its chats and
// most of its code with the main page, but must not import chat.js or commands.js, which bring
// in everything to do with images. See ADR/iphone-chat-app.md.

import { newLlmChat, state } from './state.js';
import { addMessage, inputEl, messagesEl, sendBtn } from './dom.js';
import { escapeHtml } from './utils.js';
import { api, loginUrl } from './api.js';
import {
  attachFiles, DATA_EXTS, isAnswering, leaveLlmChat, resumeLlmTurn, sendLlmMessage, showSavedLlmChat,
  stopLlmTurn, syncLlmHeader,
} from './llm_chat.js';
import { closeLightbox, openLightbox } from './lightbox.js';
import { preparePhoto } from './photo.js';
import { initPrivacyMode } from './privacy.js';
import { initSidebar } from './sidebar.js';
import { newTempSessionName, pollStorageReady } from './startup.js';

const REOPEN_WITHIN_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Chats
// ---------------------------------------------------------------------------

function clearChat() {
  leaveLlmChat();
  state.chatKind = 'llm';
  state.llmChat = newLlmChat();
  state.currentServer = null;
  state.recordingName = newTempSessionName();
  state.history.length = 0;
  messagesEl.innerHTML = '';
}

function newChat() {
  clearChat();
  messagesEl.innerHTML = `<div class="chat-app-welcome">
    <img src="/static/img/chat-app-welcome.webp" alt="" draggable="false">
    <p>Ask anything, or attach a picture or document to talk about it.</p></div>`;
  syncLlmHeader();
  document.dispatchEvent(new CustomEvent('chats-changed'));
}

function openChat(data) {
  if (data.kind !== 'llm') return;
  clearChat();
  showSavedLlmChat(data);
  syncLlmHeader();
}

// The chat to go back to as the app opens, or undefined: a phone often closes an app that is
// out of sight. `chats` is GET /api/chats, newest first.
export function chatToReopen(chats, now = Date.now()) {
  const llm = chats.filter(chat => chat.kind === 'llm');
  return llm.find(chat => chat.answering)
    || llm.slice(0, 1).find(chat => now - new Date(chat.saved_at).getTime() < REOPEN_WITHIN_MS);
}

async function start() {
  const { recordingName } = state;
  let waiting = null;
  const ready = await pollStorageReady(() => {
    waiting = addMessage('bot', '🔒 Unlocking encrypted storage…');
  });
  if (!ready) {
    if (waiting) waiting.textContent = '⚠ Encrypted storage did not come up. Reopen the app once it is mounted.';
    return;
  }
  if (waiting) waiting.parentElement.remove();
  document.dispatchEvent(new CustomEvent('chats-changed'));
  try {
    const chat = chatToReopen(await api('/api/chats'));
    if (!chat) return;
    const data = await api('/api/chats/' + encodeURIComponent(chat.name));
    // Not if the user has begun something else meanwhile.
    if (state.recordingName === recordingName && !isAnswering()
        && document.getElementById('attach-tray').hidden) openChat(data);
  } catch (_) {}                         // it is still in the list
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

function fitInput() {
  inputEl.style.height = 'auto';
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 140)}px`;
}

function send() {
  if (isAnswering()) { stopLlmTurn(); return; }
  const welcome = messagesEl.querySelector('.chat-app-welcome');
  sendLlmMessage();
  if (welcome && isAnswering()) welcome.remove();
}

inputEl.addEventListener('input', fitInput);
sendBtn.addEventListener('click', send);
// Return adds a line, as a phone's keyboard has no Shift+Return. A real keyboard has Ctrl or ⌘.
inputEl.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  if (!isAnswering()) send();
});

const attach = files => attachFiles(files, { prepare: preparePhoto });
const fileInput = document.getElementById('file-input');
fileInput.accept = ['image/*', ...DATA_EXTS].join(',');
document.getElementById('attach-btn').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  attach([...fileInput.files]);
  fileInput.value = '';                  // so that the same file can be chosen again
});
document.addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length || e.clipboardData.getData('text/plain')) return;
  e.preventDefault();
  attach(files);
});

messagesEl.addEventListener('click', e => {
  if (e.target.tagName === 'IMG' && e.target.closest('.bubble')) openLightbox(e.target.src, [e.target.src]);
});
const lightbox = document.getElementById('lightbox');
document.getElementById('lightbox-close').addEventListener('click', closeLightbox);
lightbox.addEventListener('click', e => { if (e.target === lightbox) closeLightbox(); });

// ---------------------------------------------------------------------------
// The phone
// ---------------------------------------------------------------------------

// iOS lays its keyboard over the page without resizing it, so follow what is left in view.
function followViewport() {
  const view = window.visualViewport;
  if (!view) return;
  const fit = () => {
    if (view.scale > 1.01) return;       // zoomed in, not covered
    const keyboard = window.innerHeight - view.height > 100;
    const { style, classList } = document.body;
    classList.toggle('keyboard', keyboard);
    if (keyboard) {
      style.setProperty('--app-height', `${view.height}px`);
      style.setProperty('--app-top', `${view.offsetTop}px`);
    } else {
      style.removeProperty('--app-height');
      style.removeProperty('--app-top');
    }
  };
  view.addEventListener('resize', fit);
  view.addEventListener('scroll', fit);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  resumeLlmTurn();
  // If the server has locked meanwhile this goes to the login page now, rather than when a
  // question has been typed.
  api('/api/storage-status').catch(() => {});
});

document.getElementById('sign-out').addEventListener('click', e => {
  e.preventDefault();
  api('/api/logoff', { method: 'POST' })
    .then(() => { window.location.href = loginUrl(); })
    .catch(err => {
      sidebar.close();
      addMessage('bot', `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`);
    });
});

initPrivacyMode();
followViewport();
newChat();
const sidebar = initSidebar({
  drawer: true,
  newChat,
  restoreSession: openChat,
  getRecordingName: () => state.recordingName,
  setRecordingName: name => { state.recordingName = name; },
});
document.getElementById('new-chat').addEventListener('click', newChat);
start();
