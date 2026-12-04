// Deleting, archiving and checking stored media.

import {
  addMessage, deleteImageFile, removeImageFromChat, scrollBottom, messagesEl,
} from '../dom.js';
import { escapeHtml, formatFscheckResult } from '../utils.js';
import { state } from '../state.js';
import { renderArchiveBrowser } from '../archive.js';

export const filesCommands = [
  {
    name: '/delete',
    usage: '/delete',
    summary: 'delete the last generated image',
    args: '',
    help: 'delete the last image',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session left to delete.');
        return;
      }
      const url = state.sessionImages[state.sessionImages.length - 1];
      const bubble = addMessage('bot', '<div class="status-text">Deleting…</div>');
      deleteImageFile(url).then(() => {
        removeImageFromChat(url);
        bubble.innerHTML = 'Deleted 1 image.';
        scrollBottom();
      }).catch(err => {
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`;
        scrollBottom();
      });
    },
  },
  {
    name: '/delete-session',
    usage: '/delete-session',
    summary: 'delete all images from this session',
    args: '',
    help: 'delete all images from this session (chat + output folder)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session left to delete.');
        return;
      }
      const targets = [...state.sessionImages];
      const bubble = addMessage('bot', '<div class="status-text">Deleting…</div>');
      Promise.allSettled(targets.map(url =>
        deleteImageFile(url).then(() => removeImageFromChat(url))
      )).then(results => {
        const failed = results.filter(r => r.status === 'rejected');
        const ok = results.length - failed.length;
        if (!failed.length) {
          state.history.length = 0;
          state.historyIdx = -1;
          state.savedDraft = '';
          state.fauxFullscreenEls.clear();
          document.body.style.overflow = '';
          messagesEl.innerHTML = '';
          addMessage('bot', 'Chat cleared. Describe the image you\'d like to generate.');
        } else {
          bubble.innerHTML = `Deleted ${ok} image(s). <span style="color:var(--danger)">⚠ ${failed.length} failed: ${escapeHtml(failed[0].reason.message)}</span>`;
          scrollBottom();
        }
      });
    },
  },
  {
    name: '/delete-today',
    usage: '/delete-today',
    summary: 'delete every image generated today',
    args: '',
    help: 'delete every image generated today (asks y/n first)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      addMessage('bot', 'This deletes <strong>every</strong> image generated today, not just this session\'s. Type <code>y</code> to confirm or <code>n</code> to cancel.');
      state.pendingConfirm = (answer) => {
        if (!/^y(es)?$/i.test(answer)) {
          addMessage('bot', 'Cancelled — no images deleted.');
          return;
        }
        const bubble = addMessage('bot', '<div class="status-text">Deleting today\'s images…</div>').parentElement.querySelector('.bubble');
        fetch('/api/images?filter=today')
          .then(r => r.json())
          .then(images => {
            if (!images.length) {
              bubble.innerHTML = 'No images generated today.';
              return;
            }
            return Promise.allSettled(images.map(url =>
              deleteImageFile(url).then(() => removeImageFromChat(url))
            )).then(results => {
              const failed = results.filter(r => r.status === 'rejected');
              const ok = results.length - failed.length;
              if (failed.length) {
                bubble.innerHTML = `Deleted ${ok} image(s) generated today. <span style="color:var(--danger)">⚠ ${failed.length} failed: ${escapeHtml(failed[0].reason.message)}</span>`;
              } else {
                bubble.innerHTML = `Deleted ${ok} image(s) generated today.`;
              }
              scrollBottom();
            });
          })
          .catch(err => {
            bubble.innerHTML = `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`;
            scrollBottom();
          });
      };
    },
  },
  {
    name: '/delete-all',
    usage: '/delete-all',
    summary: 'delete every image in the output folder',
    args: '',
    help: 'delete every image in the output folder (asks y/n first)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      addMessage('bot', 'This deletes <strong>every</strong> image in the output folder, not just this session\'s. Type <code>y</code> to confirm or <code>n</code> to cancel.');
      state.pendingConfirm = (answer) => {
        if (!/^y(es)?$/i.test(answer)) {
          addMessage('bot', 'Cancelled — no images deleted.');
          return;
        }
        const bubble = addMessage('bot', '<div class="status-text">Deleting all images…</div>').parentElement.querySelector('.bubble');
        fetch('/api/images', { method: 'DELETE' })
          .then(r => r.json().then(data => ({ ok: r.ok, data })))
          .then(({ ok, data }) => {
            if (!ok || data.error) throw new Error(data.error || 'Delete failed');
            state.history.length = 0;
            state.historyIdx = -1;
            state.savedDraft = '';
            state.sessionImages.length = 0;
            state.fauxFullscreenEls.clear();
            document.body.style.overflow = '';
            messagesEl.innerHTML = '';
            addMessage('bot', `Deleted ${data.deleted} image(s) from the output folder.`);
          })
          .catch(err => {
            bubble.innerHTML = `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`;
            scrollBottom();
          });
      };
    },
  },
  {
    name: '/fscheck',
    usage: '/fscheck',
    summary: 'check & auto-repair the encrypted volumes',
    args: '',
    help: 'check and auto-repair the encrypted volumes (archive checked now; output volume checked at container startup)',
    notes: 'needs the <code>archive-agent</code> running on the host; runs <code>e2fsck -fy</code>',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Checking filesystems…</div>').parentElement.querySelector('.bubble');
      const toneColor = { ok: 'var(--ok)', warn: 'var(--warn)', error: 'var(--danger)', muted: 'var(--g-400)' };
      const renderRow = (label, result) => {
        const f = formatFscheckResult(result);
        const color = toneColor[f.tone] || toneColor.muted;
        return `<div><span style="color:${color}">${f.icon}</span> <strong>${escapeHtml(label)}</strong> — <span style="color:${color}">${escapeHtml(f.label)}</span></div>`;
      };
      fetch('/api/fscheck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || data.error || !data.job_id) throw new Error(data.error || 'Could not start filesystem check');
          const es = new EventSource(`/api/progress/${data.job_id}`);
          es.onmessage = e => {
            const msg = JSON.parse(e.data);
            if (msg.type === 'progress') {
              bubble.innerHTML = `<div class="status-text">${escapeHtml(msg.message)}</div>`;
              scrollBottom();
            } else if (msg.type === 'done') {
              es.close();
              bubble.innerHTML =
                '<div style="margin-bottom:4px"><strong>Filesystem check</strong></div>' +
                renderRow('Output volume', msg.output) +
                renderRow('Archive volume', msg.archive);
              scrollBottom();
            } else if (msg.type === 'error') {
              es.close();
              bubble.innerHTML = `<span style="color:var(--danger)">⚠ Filesystem check failed: ${escapeHtml(msg.message || 'unknown error')}</span>`;
              scrollBottom();
            }
          };
          es.onerror = () => {
            es.close();
            bubble.innerHTML = '<span style="color:var(--danger)">⚠ Lost connection to the filesystem check.</span>';
            scrollBottom();
          };
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
    },
  },
  {
    name: '/archive-explore',
    usage: '/archive-explore',
    summary: 'browse the encrypted archive; slideshow or delete what is in it',
    args: '',
    help: 'browse the encrypted archive in the chat — click a folder to open it, &#9654; Slideshow plays every image and video in it (and below), &#128465; deletes one',
    notes: 'needs the <code>archive-agent</code> running on the host &nbsp;&middot;&nbsp; the volume is mounted while you browse and closes itself when idle; <em>Close archive</em> does it now (<code>/fscheck</code> needs it closed) &nbsp;&middot;&nbsp; deletes are permanent — the archive is the last copy',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      renderArchiveBrowser(addMessage('bot', ''));
    },
  },
  {
    name: '/archive-session',
    usage: '/archive-session [name]',
    summary: 'archive all images and videos from this session (optional folder name)',
    args: ' ',
    help: 'copy this session\'s images and videos into the encrypted volume, then remove the originals (optional folder name, e.g. <code>/archive-session man walking on beach</code>) — files are renumbered <code>man-walking-on-beach001.png</code>, <code>…002.png</code> in session order',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session to archive.');
        return;
      }
      const name = raw.trim().slice(parts[0].length).trim();
      const targets = [...state.sessionImages];
      const filenames = targets.map(url => decodeURIComponent(url.split('/').pop()));
      const bubble = addMessage('bot', '<div class="status-text">Archiving…</div>').parentElement.querySelector('.bubble');
      fetch('/api/archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'session', filenames, name }),
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || data.error) throw new Error(data.error || 'Archive failed');
          targets.forEach(removeImageFromChat);
          bubble.innerHTML = `Archived ${data.archived} image(s) to <code>${escapeHtml(data.folder)}</code> on the encrypted volume.`;
          scrollBottom();
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ Archive failed: ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
    },
  },
  {
    name: '/archive-today',
    usage: '/archive-today [name]',
    summary: 'archive images and videos generated today (optional folder name)',
    args: ' ',
    help: 'archive images and videos generated today into the encrypted volume (optional folder name)',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      const name = raw.trim().slice(parts[0].length).trim();
      const bubble = addMessage('bot', '<div class="status-text">Archiving today\'s images…</div>').parentElement.querySelector('.bubble');
      fetch('/api/archive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'today', name }),
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || data.error) throw new Error(data.error || 'Archive failed');
          if (!data.archived) {
            bubble.innerHTML = 'No images generated today to archive.';
            scrollBottom();
            return;
          }
          state.history.length = 0;
          state.historyIdx = -1;
          state.savedDraft = '';
          state.sessionImages.length = 0;
          state.fauxFullscreenEls.clear();
          document.body.style.overflow = '';
          messagesEl.innerHTML = '';
          addMessage('bot', `Archived ${data.archived} image(s) generated today to <code>${escapeHtml(data.folder)}</code> on the encrypted volume.`);
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ Archive failed: ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
    },
  },
  {
    name: '/archive-all',
    usage: '/archive-all [name]',
    summary: 'archive every image and video to the encrypted volume (optional folder name)',
    args: ' ',
    help: 'archive every image and video in the output folder into the encrypted volume (asks y/n first; optional folder name)',
    notes: 'needs the <code>archive-agent</code> running on the host and <code>ARCHIVE_*</code> set on the server',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      const name = raw.trim().slice(parts[0].length).trim();
      addMessage('bot', 'This archives <strong>every</strong> image in the output folder to the encrypted volume and then <strong>removes the originals</strong>. Type <code>y</code> to confirm or <code>n</code> to cancel.');
      state.pendingConfirm = (answer) => {
        if (!/^y(es)?$/i.test(answer)) {
          addMessage('bot', 'Cancelled — nothing archived.');
          return;
        }
        const bubble = addMessage('bot', '<div class="status-text">Archiving all images…</div>').parentElement.querySelector('.bubble');
        fetch('/api/archive', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'all', name }),
        })
          .then(r => r.json().then(data => ({ ok: r.ok, data })))
          .then(({ ok, data }) => {
            if (!ok || data.error) throw new Error(data.error || 'Archive failed');
            state.history.length = 0;
            state.historyIdx = -1;
            state.savedDraft = '';
            state.sessionImages.length = 0;
            state.fauxFullscreenEls.clear();
            document.body.style.overflow = '';
            messagesEl.innerHTML = '';
            addMessage('bot', `Archived ${data.archived} image(s) from the output folder to <code>${escapeHtml(data.folder)}</code> on the encrypted volume.`);
          })
          .catch(err => {
            bubble.innerHTML = `<span style="color:var(--danger)">⚠ Archive failed: ${escapeHtml(err.message)}</span>`;
            scrollBottom();
          });
      };
    },
  },
];
