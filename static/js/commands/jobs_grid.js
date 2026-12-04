// The /jobs grid.

import { scrollBottom, addMessage } from '../dom.js';
import { escapeHtml, isVideoUrl } from '../utils.js';
import { state } from '../state.js';

const JOB_STATUS_LABELS = {
  pending:   { label: 'Queued',      color: 'var(--g-400)' },
  running:   { label: 'In progress', color: 'var(--info)' },
  done:      { label: 'Done',        color: 'var(--ok)' },
  error:     { label: 'Failed',      color: 'var(--danger)' },
  cancelled: { label: 'Cancelled',   color: 'var(--g-400)' },
};

function _fmtRelative(ts) {
  if (!ts) return '';
  const diff = (Date.now() / 1000) - ts;
  if (diff < 60) return `${Math.max(0, Math.round(diff))}s ago`;
  if (diff < 3600) return `${Math.round(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.round(diff / 3600)}h ago`;
  return `${Math.round(diff / 86400)}d ago`;
}

function _isJobActive(job) {
  return job.status === 'pending' || job.status === 'running';
}

export function renderJobsGrid(bubble, deps) {
  let refreshTimer = null;

  function stopAutoRefresh() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  }

  function scheduleAutoRefresh(jobs) {
    stopAutoRefresh();
    if (jobs.some(_isJobActive)) {
      refreshTimer = setTimeout(load, 5000);
    }
  }

  function load() {
    fetch('/api/jobs')
      .then(r => r.json())
      .then(jobs => {
        if (!Array.isArray(jobs)) throw new Error('Unexpected response');
        if (!jobs.length) {
          bubble.innerHTML = 'No tracked jobs — generate something first!';
          return;
        }
        bubble.innerHTML = '';
        const grid = document.createElement('div');
        grid.className = 'jobs-grid';
        jobs.forEach(job => grid.appendChild(buildJobCard(job)));
        bubble.appendChild(grid);
        scheduleAutoRefresh(jobs);
        scrollBottom();
      })
      .catch(err => {
        stopAutoRefresh();
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ Failed to load jobs: ${escapeHtml(err.message || err)}</span>`;
      });
  }

  function buildJobCard(job) {
    const card = document.createElement('div');
    card.className = 'job-card';

    const statusInfo = JOB_STATUS_LABELS[job.status] || { label: job.status, color: 'var(--g-400)' };
    const headerHtml = `
      <div class="job-card-header">
        <span class="job-status-badge" style="background:color-mix(in srgb, ${statusInfo.color} 12%, transparent);color:${statusInfo.color};border:1px solid color-mix(in srgb, ${statusInfo.color} 33%, transparent)">
          ${escapeHtml(statusInfo.label)}
        </span>
        <span class="job-card-kind" style="color:var(--g-400);font-size:0.78rem">${escapeHtml(job.kind || '')}</span>
        <span class="job-card-time" style="color:var(--g-700);font-size:0.75rem;margin-left:auto">${escapeHtml(_fmtRelative(job.started_at))}</span>
      </div>
    `;

    let previewHtml = '';
    const firstAsset = (job.assets || [])[0];
    if (firstAsset) {
      if (isVideoUrl(firstAsset)) {
        previewHtml = `<video class="job-card-preview" src="${escapeHtml(firstAsset)}" muted preload="metadata" playsinline></video>`;
      } else {
        previewHtml = `<img class="job-card-preview" src="${escapeHtml(firstAsset)}" alt="">`;
      }
    } else {
      previewHtml = `<div class="job-card-preview job-card-preview-empty"><div class="dots"><span></span><span></span><span></span></div></div>`;
    }

    const promptText = (job.summary || job.prompt || '(no prompt)');
    const truncated = promptText.length > 120 ? promptText.slice(0, 117) + '…' : promptText;
    const assetsHtml = (job.assets || []).length
      ? `<div class="job-card-assets">${(job.assets || []).map(a => `<code>${escapeHtml(a)}</code>`).join('<br>')}</div>`
      : '';
    const errorHtml = job.error
      ? `<div class="job-card-error" style="color:var(--danger);font-size:0.78rem;margin-top:4px">⚠ ${escapeHtml(job.error)}</div>`
      : '';

    card.innerHTML = `
      ${headerHtml}
      ${previewHtml}
      <div class="job-card-summary" style="font-size:0.82rem;color:var(--g-300);margin-top:6px">${escapeHtml(truncated)}</div>
      ${assetsHtml}
      ${errorHtml}
      <div class="job-card-actions" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px"></div>
    `;

    const actions = card.querySelector('.job-card-actions');

    if (_isJobActive(job)) {
      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'sel-btn';
      cancelBtn.textContent = '✕ Cancel';
      cancelBtn.addEventListener('click', () => {
        cancelBtn.disabled = true;
        fetch('/api/cancel/' + encodeURIComponent(job.job_id), { method: 'POST' })
          .finally(() => setTimeout(load, 500));
      });
      actions.appendChild(cancelBtn);
    } else {
      const dismissBtn = document.createElement('button');
      dismissBtn.className = 'sel-btn';
      dismissBtn.textContent = '✕ Dismiss';
      dismissBtn.title = 'Remove from this list (does not delete the asset)';
      dismissBtn.addEventListener('click', () => {
        dismissBtn.disabled = true;
        fetch('/api/jobs/' + encodeURIComponent(job.job_id), { method: 'DELETE' })
          .finally(load);
      });
      actions.appendChild(dismissBtn);
    }

    if (job.status === 'done' && (job.assets || []).length) {
      const pullBtn = document.createElement('button');
      pullBtn.className = 'sel-btn';
      pullBtn.textContent = '⬇ Pull into chat';
      pullBtn.title = 'Insert the asset(s) as a new bot message in this chat';
      pullBtn.addEventListener('click', () => {
        pullBtn.disabled = true;
        pullAssetsIntoChat(job, deps);
      });
      actions.appendChild(pullBtn);
    }

    return card;
  }

  function pullAssetsIntoChat(job, deps) {
    const promptLine = job.prompt
      ? `<div style="color:var(--g-400);font-size:0.85rem;margin-bottom:6px">From job: <code>${escapeHtml(job.summary || job.prompt)}</code></div>`
      : '';
    const wrap = addMessage('bot', promptLine || '<div style="color:var(--g-400);font-size:0.85rem;margin-bottom:6px">Pulled in from /jobs</div>');
    (job.assets || []).forEach(url => {
      if (job.prompt) state.imagePrompts[url] = job.prompt;
      // Avoid double-adding if the user is pulling the same asset twice.
      if (state.sessionImages.indexOf(url) === -1) {
        state.sessionImages.push(url);
      }
      if (typeof deps.appendChatImage === 'function') {
        deps.appendChatImage(wrap, url);
      }
    });
    scrollBottom();
  }

  load();
}
