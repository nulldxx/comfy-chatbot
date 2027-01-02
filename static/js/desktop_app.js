// The page at /desktop: the LLM chats in the desktop client's small window. What it shares with
// the phone's page is in chat_page.js. See ADR/desktop-chat-app.md.

import { inputEl } from './dom.js';
import { isAnswering } from './llm_chat.js';
import { closeLightbox, isLightboxOpen } from './lightbox.js';
import { newChat, openChatPage, resume, send } from './chat_page.js';

// Up to this width the chat list covers the chat; above it, it is beside it. The same width is
// in desktop_app.css.
const COVER_WIDTH = 759;

const { attach, sidebar } = openChatPage({ sidebar: { coverWidth: COVER_WIDTH } });

// ---------------------------------------------------------------------------
// The chat list
// ---------------------------------------------------------------------------

const narrow = window.matchMedia(`(max-width: ${COVER_WIDTH}px)`);
const showForWidth = () => (narrow.matches ? sidebar.close() : sidebar.open());
narrow.addEventListener('change', showForWidth);
showForWidth();

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

inputEl.addEventListener('keydown', e => {
  // While composing (an accent or Japanese, say) Enter accepts the text.
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (!isAnswering()) send();
});

function startNewChat() {
  newChat();
  if (narrow.matches) sidebar.close();
  inputEl.focus();
}

document.getElementById('new-chat').addEventListener('click', () => inputEl.focus());

const SHORTCUTS = {
  n: startNewChat,
  k: () => {
    sidebar.open();
    document.getElementById('sidebar-search').focus();
  },
};

document.addEventListener('keydown', e => {
  if (e.defaultPrevented) return;
  if (e.key === 'Escape') {
    if (isLightboxOpen()) closeLightbox();
    else if (narrow.matches) { sidebar.close(); inputEl.focus(); }
    return;
  }
  const shortcut = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey
    && Object.hasOwn(SHORTCUTS, e.key.toLowerCase()) && SHORTCUTS[e.key.toLowerCase()];
  if (!shortcut) return;
  e.preventDefault();
  shortcut();
});

// ---------------------------------------------------------------------------
// Files dropped on the window
// ---------------------------------------------------------------------------

const overlay = document.getElementById('drop-overlay');
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
let dragDepth = 0;                       // dragenter and dragleave also fire for each element

function onDrag(type, handle) {
  document.addEventListener(type, e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    handle(e);
    overlay.classList.toggle('open', dragDepth > 0);
  });
}
onDrag('dragenter', () => { dragDepth++; });
onDrag('dragover', e => { e.dataTransfer.dropEffect = 'copy'; });
onDrag('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); });
onDrag('drop', e => {
  dragDepth = 0;
  attach([...e.dataTransfer.files]);
  inputEl.focus();
});

// Hiding the client's window doesn't always tell the page, so also resume on focus.
window.addEventListener('focus', () => {
  resume();
  if (document.activeElement === document.body) inputEl.focus();
});
inputEl.focus();
