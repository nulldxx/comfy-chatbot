// Files in an LLM chat as elements, for its messages (llm_chat.js) and pictures (llm_images.js).

import { messagesEl } from './dom.js';

export function mediaElement({ kind, url, name }) {
  if (kind === 'data') {
    const link = document.createElement('a');
    link.className = 'llm-file';
    link.href = url;
    link.download = name;
    link.textContent = `📄 ${name}`;
    return link;
  }
  const el = document.createElement(kind === 'video' ? 'video' : 'img');
  el.src = url;
  el.title = name;
  el.draggable = false;                 // or dropping it here would attach it again
  if (kind === 'video') { el.controls = true; el.playsInline = true; el.preload = 'metadata'; }
  return el;
}

export function mediaBox(item) {
  const wrap = document.createElement('div');
  wrap.className = 'llm-media';
  const media = mediaElement(item);
  // Gallery files can be archived or deleted without their chat.
  media.addEventListener('error', () => {
    media.remove();
    wrap.className = 'status-text';
    wrap.textContent = `${item.name} is no longer here.`;
  });
  wrap.appendChild(media);
  return wrap;
}

// Follow the end of the chat, unless the user has scrolled up to read.
export function following(draw) {
  const atEnd = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
  const follow = () => messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'instant' });
  draw(atEnd ? follow : () => {});
  if (atEnd) follow();
}
