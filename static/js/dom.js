import { isVideoUrl } from './utils.js';
import { state } from './state.js';
import { api } from './api.js';

export const messagesEl = document.getElementById('messages');
export const inputEl    = document.getElementById('prompt-input');
export const sendBtn    = document.getElementById('send-btn');
export const slashAcEl  = document.getElementById('slash-ac');

export function scrollBottom() { messagesEl.scrollTop = messagesEl.scrollHeight; }

// Where addMessage puts new messages. /edit points it at its dock, so progress, errors
// and forms show over the full-screen image; null goes back to the end of the chat.
let messageHost = null;
export function setMessageHost(el) { messageHost = el; }

export function addMessage(role, contentHtml, rawText, { scroll = true } = {}) {
  const wrap   = document.createElement('div');
  wrap.className = `message ${role}`;
  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.textContent = role === 'user' ? 'You' : 'AI';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.innerHTML = contentHtml;
  if (role === 'user' && rawText != null) {
    bubble.dataset.prompt = rawText;
    const icon = document.createElement('span');
    icon.className = 'edit-icon';
    icon.textContent = '✏';
    bubble.appendChild(icon);
  }
  const close = document.createElement('button');
  close.className = 'msg-close';
  close.title = 'Dismiss';
  close.innerHTML = '&#10005;';
  close.addEventListener('click', e => {
    e.stopPropagation();
    wrap.remove();
    document.dispatchEvent(new CustomEvent('message-dismissed'));
  });
  bubble.appendChild(close);
  wrap.appendChild(avatar);
  wrap.appendChild(bubble);
  (messageHost || messagesEl).appendChild(wrap);
  // Callers that relocate the bubble next to an image (in-place jobs) pass
  // scroll:false: #messages is scroll-behavior:smooth, so a scroll to the
  // bottom here would race their own scrollIntoView and could win.
  if (scroll) scrollBottom();
  return bubble;
}

// Empties a bubble's content while preserving the .msg-close dismiss button
// that addMessage() appended, so grid renderers that rebuild a bubble don't
// strip away its ✕.
export function clearBubble(bubble) {
  const close = bubble.querySelector('.msg-close');
  bubble.innerHTML = '';
  if (close) bubble.appendChild(close);
}

export function createMediaElement(url, { autoplay = false } = {}) {
  if (isVideoUrl(url)) {
    const video = document.createElement('video');
    video.src = url;
    video.controls = true;
    video.loop = true;
    video.playsInline = true;
    if (autoplay) { video.muted = true; video.autoplay = true; }
    return video;
  }
  const img = document.createElement('img');
  img.src = url;
  img.alt = 'Generated image';
  return img;
}

// Already gone is as good as deleted.
function deleteMediaAt(endpoint) {
  return api(endpoint, { method: 'DELETE', fallback: 'Delete failed' })
    .then(() => {}, err => { if (err.status !== 404) throw err; });
}

export function deleteImageFile(url) {
  const filename = url.split('/').pop();
  return deleteMediaAt('/api/images/' + encodeURIComponent(filename));
}

// The archive's equivalent, for media served from /archive-file/. The whole
// relative path is the identity here (the archive is a tree, not a flat folder),
// so it goes in a query parameter rather than the URL path.
export function deleteArchiveFile(url) {
  const rel = url.replace(/^\/archive-file\//, '');
  return deleteMediaAt('/api/archive-browse?path=' + encodeURIComponent(rel));
}

export function removeImageFromChat(url) {
  messagesEl.querySelectorAll('.img-wrap img, .img-wrap video').forEach(media => {
    if (media.getAttribute('src') === url) media.closest('.img-wrap').remove();
  });
  const i = state.sessionImages.indexOf(url);
  if (i !== -1) state.sessionImages.splice(i, 1);
  delete state.imagePrompts[url];
  delete state.imageMasks[url];
  delete state.imageVideoMeta[url];
  delete state.videoSources[url];
}
