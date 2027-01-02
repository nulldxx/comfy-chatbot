// The page at /chat: the LLM chats on their own, to install on a phone. What it shares with the
// desktop client's page is in chat_page.js. See ADR/iphone-chat-app.md.

import { inputEl } from './dom.js';
import { isAnswering } from './llm_chat.js';
import { openChatPage, send } from './chat_page.js';
import { preparePhoto } from './photo.js';

// Return adds a line, as a phone's keyboard has no Shift+Return. A real keyboard has Ctrl or ⌘.
inputEl.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  if (!isAnswering()) send();
});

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

followViewport();
openChatPage({ prepare: preparePhoto, sidebar: { drawer: true } });
