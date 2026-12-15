// /edit: the session's images full screen, one at a time, with the chat's own overlay
// buttons, dialogs, editors and comparisons. See ADR/edit-fullscreen-command.md.
//
// The stage is a fixed-position host put AROUND the image's real .img-wrap, where it
// sits in the chat. Jobs edit by replacing that node (wrap → slider → new wrap), so
// each result lands in the stage by itself, and leaving an image just takes the host
// away again.
//
// The bottom of the window (--edit-strip) is reserved for controls, so the image has
// one box, published as --edit-x/y/w/h, that every editor uses too (chat.css).

import { fitBox, editImageList, editStep, editAfterRemoval } from './utils.js';
import { state } from './state.js';
import { inputEl, messagesEl, addMessage, setMessageHost } from './dom.js';
import { appendChatImage } from './media.js';

// Full-screen editors, which hold the keyboard and whose canvases match the box.
const EDITORS = '#mask-editor-overlay, .crop-editor, .ba-overlay';

// While open: {stage, orphan, dock, chrome, url, index, natural, observers}.
let ed = null;

export function isEditStageOpen() { return !!ed; }

const srcOf = node => node.getAttribute('src');
const editorOpen = () => !!document.querySelector(EDITORS);

// ---------------------------------------------------------------------------
// What the stage holds
// ---------------------------------------------------------------------------

// The arrows wait while a job is changing this image, a result is waiting to be
// picked, or a pre-run dialog is open. `node` is the stage's content.
export function isHeld(node) {
  return !node
    || !node.classList.contains('img-wrap')
    || node.classList.contains('job-running')
    || !!node.querySelector('.img-i2i-dialog');
}

const content = () => ed.stage.firstElementChild;

// Follow the stage's content after it has been replaced or removed.
function sync() {
  if (!ed) return;
  const node = content();
  if (!node) {
    const next = editAfterRemoval(editImageList(state.sessionImages), ed.index);
    if (next) show(next); else closeEditStage();
    return;
  }
  const media = node.querySelector('img');
  // The tile picker has no <img>; its original stays up as the stage's background.
  if (media) track(media);
  refreshChrome();
}

// Adopt `img` (the plain image, or a comparison's "before") as the current one. The
// previous picture stays painted behind until it has loaded, so nothing blinks.
function track(img) {
  ed.url = srcOf(img);
  const loaded = () => {
    if (!ed || ed.url !== srcOf(img)) return;
    ed.natural = { w: img.naturalWidth, h: img.naturalHeight };
    setBackdrop(ed.url);
    fit();
  };
  if (img.complete && img.naturalWidth) { loaded(); return; }
  img.addEventListener('load', loaded, { once: true });
  img.addEventListener('error', () => { if (ed && ed.url === srcOf(img)) setBackdrop(null); }, { once: true });
}

function setBackdrop(url) {
  ed.stage.style.backgroundImage = url ? `url(${JSON.stringify(url)})` : 'none';
}

function fit() {
  // Resizing under an open editor would leave its mask out of line with the image.
  if (!ed || editorOpen()) return;
  const root = document.body.style;
  const strip = parseFloat(getComputedStyle(document.body).getPropertyValue('--edit-strip')) || 0;
  const box = fitBox(ed.natural.w, ed.natural.h, window.innerWidth, window.innerHeight - strip);
  for (const k of ['x', 'y', 'w', 'h']) root.setProperty(`--edit-${k}`, box[k] + 'px');
}

// ---------------------------------------------------------------------------
// Moving between images
// ---------------------------------------------------------------------------

function chatWrapFor(url) {
  return [...messagesEl.querySelectorAll('.img-wrap img')]
    .filter(m => srcOf(m) === url).map(m => m.closest('.img-wrap')).pop();
}

// Take the host away, leaving whatever it holds in its place in the chat.
function leave() {
  const { stage, orphan } = ed;
  ed.observer.disconnect();
  const node = stage.firstElementChild;
  // An image with no chat message was rendered for the stage alone. If a job still has
  // hold of it, it needs a message for the result to land in.
  if (orphan) {
    if (node && isHeld(node)) {
      const bubble = addMessage('bot', '');
      bubble.classList.add('has-media');
      bubble.appendChild(node);
    }
    stage.remove();
  } else {
    stage.replaceWith(...stage.childNodes);
  }
}

function show(url) {
  if (ed.stage) leave();
  tuckDock();

  const stage = document.createElement('div');
  stage.className = 'edit-stage';
  stage.style.backgroundImage = ed.stage ? ed.stage.style.backgroundImage : 'none';
  const wrap = chatWrapFor(url);
  if (wrap) {
    wrap.replaceWith(stage);
    stage.appendChild(wrap);
  } else {
    appendChatImage(stage, url);
    messagesEl.insertBefore(stage, ed.dock);
  }
  // Hovering a /face-detail-super tile previews that variation at full size.
  const original = () => setBackdrop(ed && ed.url);
  stage.addEventListener('pointerover', e => {
    const tile = e.target.closest('.fs-container [data-url]');
    if (tile) setBackdrop(tile.dataset.url);
    else if (e.target.closest('.fs-container')) original();
  });
  stage.addEventListener('pointerout', e => {
    if (ed && e.target.closest('.fs-container [data-url]')) original();
  });

  ed.stage = stage;
  ed.orphan = !wrap;
  ed.observer = new MutationObserver(sync);
  ed.observer.observe(stage, { childList: true });
  sync();
}

export function showInEditStage(url) {
  if (ed && !isHeld(content()) && editImageList(state.sessionImages).includes(url)) show(url);
}

function navigate(dir) {
  if (isHeld(content())) return;
  const next = editStep(editImageList(state.sessionImages), ed.url, dir);
  if (next && next !== ed.url) show(next);
}

// ---------------------------------------------------------------------------
// The strip: counter and buttons, and the dock that new chat messages go to
// ---------------------------------------------------------------------------

function buildChrome() {
  const chrome = document.createElement('div');
  chrome.className = 'edit-chrome';
  const button = (cls, text, title, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = cls;
    btn.textContent = text;
    btn.title = title;
    btn.addEventListener('click', onClick);
    chrome.appendChild(btn);
    return btn;
  };
  button('edit-older', '‹', 'Older image (←)', () => navigate(-1));
  const counter = document.createElement('span');
  counter.className = 'edit-counter';
  chrome.appendChild(counter);
  button('edit-newer', '›', 'Newer image (→)', () => navigate(1));
  button('edit-tuck', '⤓', 'Clear these messages off the screen — they stay in the chat', tuckDock);
  button('edit-close', '✕', 'Close (Esc)', closeEditStage);
  return chrome;
}

function refreshChrome() {
  const images = editImageList(state.sessionImages);
  const at = images.indexOf(ed.url);
  // Kept for after a delete, when the image is no longer in the list to look up.
  if (at !== -1) ed.index = at;
  ed.chrome.querySelector('.edit-counter').textContent = `${ed.index + 1} / ${images.length}`;
  const held = isHeld(content());
  for (const cls of ['.edit-older', '.edit-newer']) {
    ed.chrome.querySelector(cls).disabled = held || images.length < 2;
  }
  ed.chrome.querySelector('.edit-tuck').hidden = !finishedInDock().some(m => m.classList.contains('bot'));
}

const finishedInDock = () => [...ed.dock.children].filter(m => !m.querySelector('.cancel-btn'));

// Hand finished messages back to the chat. A running job's progress stays docked.
function tuckDock() {
  finishedInDock().forEach(message => messagesEl.insertBefore(message, ed.dock));
}

// ---------------------------------------------------------------------------
// Open, close, keys
// ---------------------------------------------------------------------------

const onResize = () => fit();

// Returns false when the session has no image to edit.
export function openEditStage() {
  if (ed) return true;
  const images = editImageList(state.sessionImages);
  if (!images.length) return false;

  const dock = document.createElement('div');
  dock.className = 'edit-dock';
  messagesEl.appendChild(dock);
  setMessageHost(dock);
  const chrome = buildChrome();
  document.body.appendChild(chrome);
  document.body.classList.add('edit-mode');

  ed = { stage: null, orphan: false, observer: null, dock, chrome,
         url: null, index: images.length - 1, natural: { w: 1, h: 1 } };
  fit();
  window.addEventListener('resize', onResize);
  // A resize ignored while an editor was open is caught up with once it closes, and the
  // arrows follow .job-running and the dialogs, which come and go inside the content.
  ed.bodyObserver = new MutationObserver(onResize);
  ed.bodyObserver.observe(document.body, { childList: true });
  ed.holdObserver = new MutationObserver(changes => {
    if (!ed) return;
    if (content()) refreshChrome();
    // Keep the newest message in view, including one filled in after it was posted.
    if (changes.some(c => c.type === 'childList' && dock.contains(c.target))) dock.scrollTop = dock.scrollHeight;
  });
  ed.holdObserver.observe(messagesEl, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });

  // The prompt box would otherwise keep the arrow keys.
  inputEl.blur();
  show(images[images.length - 1]);
  return true;
}

export function closeEditStage() {
  if (!ed) return;
  const last = content();
  setMessageHost(null);
  leave();
  ed.bodyObserver.disconnect();
  ed.holdObserver.disconnect();
  window.removeEventListener('resize', onResize);
  ed.dock.replaceWith(...ed.dock.childNodes);
  ed.chrome.remove();
  document.body.classList.remove('edit-mode');
  ed = null;
  if (last && last.isConnected) last.scrollIntoView({ block: 'center' });
}

const isTyping = el => !!el && (el.tagName === 'TEXTAREA' || el.isContentEditable
  || (el.tagName === 'INPUT' && el.type !== 'range'));

// Called from chat.js's document listener while the stage is open.
export function handleEditKey(e) {
  // An editor, a menu (which has already taken its Escape) or a text field keeps its keys.
  if (e.defaultPrevented || editorOpen() || isTyping(e.target)) return;
  const node = content();
  const dialog = node && node.querySelector('.img-i2i-dialog');
  if (dialog) {
    if (e.key === 'Escape') dialog.querySelector('.img-i2i-dialog-cancel').click();
    return;
  }
  const act = {
    ArrowLeft: () => navigate(-1),
    ArrowRight: () => navigate(1),
    Delete: () => { if (!isHeld(node)) node.querySelector('.img-del').click(); },
    Escape: closeEditStage,
  }[e.key];
  if (act) { e.preventDefault(); act(); }
}

// A crop makes a new image; carry on with that one.
document.addEventListener('image-cropped', e => showInEditStage(e.detail.url));
