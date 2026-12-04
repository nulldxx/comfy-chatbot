// The /server-status panel.

import { escapeHtml, fmtUptime, parseJsonResponse } from '../utils.js';
import { clearBubble, scrollBottom } from '../dom.js';
import { state } from '../state.js';

const SRV_UP    = 'var(--ok)';

const SRV_DOWN  = 'var(--g-400)';

const SRV_ERR   = 'var(--danger)';

// How long to keep re-polling after a Start or Stop before giving up on the
// state ever settling. ComfyTray's start returns as soon as the process is
// spawned, so ComfyUI is not listening for some seconds afterwards; a cold
// start with models to load can take the best part of a minute.
const SRV_SETTLE_POLL_MS = 5000;

const SRV_SETTLE_MAX_MS  = 150000;

function srvDot(color) {
  return `<span class="srv-dot" style="background:${color}"></span>`;
}

// The ComfyUI line: the honest answer to "can I generate on this right now?".
function srvComfyLine(comfy) {
  if (comfy.reachable) {
    const ver = comfy.version ? ` <span style="color:var(--g-700)">v${escapeHtml(comfy.version)}</span>` : '';
    return `${srvDot(SRV_UP)}<span style="color:var(--g-300)">ComfyUI</span> <span style="color:${SRV_UP}">running</span>${ver}`;
  }
  const why = comfy.error ? ` <span style="color:var(--g-700)">(${escapeHtml(comfy.error)})</span>` : '';
  return `${srvDot(SRV_DOWN)}<span style="color:var(--g-300)">ComfyUI</span> <span style="color:${SRV_DOWN}">not responding</span>${why}`;
}

// The ComfyTray line. "No tray" is a normal, un-alarming state — plenty of
// servers are started by hand — so it is grey, not red.
function srvTrayLine(tray, trayPort) {
  if (!tray.reachable) {
    return `${srvDot(SRV_DOWN)}<span style="color:var(--g-300)">ComfyTray</span> ` +
           `<span style="color:${SRV_DOWN}">no tray on :${trayPort} — unmanaged</span>`;
  }
  const bits = [];
  if (tray.pid) bits.push(`pid ${tray.pid}`);
  const up = fmtUptime(tray.uptime_seconds);
  if (up) bits.push(`up ${up}`);
  const detail = bits.length ? ` <span style="color:var(--g-700)">· ${escapeHtml(bits.join(' · '))}</span>` : '';
  const state = tray.running
    ? `<span style="color:${SRV_UP}">ComfyUI running</span>`
    : `<span style="color:${SRV_DOWN}">ComfyUI stopped</span>`;
  return `${srvDot(SRV_UP)}<span style="color:var(--g-300)">ComfyTray</span> <span style="color:${SRV_UP}">up</span> · ${state}${detail}`;
}

export function renderServerStatusGrid(bubble, deps) {
  let refreshTimer = null;
  // address -> epoch ms at which we stop waiting for that server to settle.
  const settling = new Map();
  // address -> a one-line note from the last action, shown until it settles.
  const notes = new Map();

  function stopAutoRefresh() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
  }

  // A server is "settled" once ComfyUI's real reachability agrees with what the
  // tray says it is doing — which is the whole point of polling: the tray says
  // "running" the instant it spawns the process, minutes before a cold ComfyUI
  // is actually listening.
  function isSettled(server) {
    if (!server.tray.reachable) return true;
    return server.comfy.reachable === !!server.tray.running;
  }

  function scheduleAutoRefresh(servers) {
    stopAutoRefresh();
    const now = Date.now();
    let waiting = false;
    servers.forEach(s => {
      const until = settling.get(s.address);
      if (until === undefined) return;
      if (now > until || isSettled(s)) {
        settling.delete(s.address);
        notes.delete(s.address);
      } else {
        waiting = true;
      }
    });
    if (waiting) refreshTimer = setTimeout(load, SRV_SETTLE_POLL_MS);
  }

  function load() {
    fetch('/api/server-status')
      .then(parseJsonResponse)
      .then(data => {
        // parseJsonResponse hands back the body even on a non-2xx, so the error
        // has to be checked explicitly or a failure reads as "no servers".
        if (data && data.error) throw new Error(data.error);
        const servers = (data && data.servers) || [];
        clearBubble(bubble);
        bubble.appendChild(buildHeader());
        if (!servers.length) {
          const empty = document.createElement('div');
          empty.style.cssText = 'color:var(--g-400);margin-top:6px';
          empty.textContent = 'No servers configured — add one with /server-add.';
          bubble.appendChild(empty);
          return;
        }
        const list = document.createElement('div');
        list.className = 'srv-list';
        servers.forEach(s => list.appendChild(buildCard(s, data.tray_port)));
        bubble.appendChild(list);
        scheduleAutoRefresh(servers);
        scrollBottom();
      })
      .catch(err => {
        stopAutoRefresh();
        clearBubble(bubble);
        bubble.insertAdjacentHTML('beforeend',
          `<span style="color:${SRV_ERR}">⚠ Failed to load server status: ${escapeHtml(err.message || err)}</span>`);
      });
  }

  function buildHeader() {
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:8px';
    head.innerHTML = '<strong>ComfyUI servers</strong>';
    const refresh = document.createElement('button');
    refresh.className = 'sel-btn';
    refresh.style.marginLeft = 'auto';
    refresh.textContent = '↻ Refresh';
    refresh.addEventListener('click', () => { refresh.disabled = true; load(); });
    head.appendChild(refresh);
    return head;
  }

  function buildCard(server, trayPort) {
    const curAddr = state.currentServer ? state.currentServer.address : DEFAULT_SERVER;
    const isCur = server.address === curAddr;

    const card = document.createElement('div');
    card.className = 'srv-card' + (isCur ? ' current' : '');
    card.innerHTML = `
      <div class="srv-card-header">
        <strong style="color:var(--neon)">${escapeHtml(server.name)}</strong>
        <code style="color:var(--g-700);font-size:0.8rem">${escapeHtml(server.address)}</code>
        ${isCur ? '<span style="color:var(--neon);margin-left:auto">✓ current</span>' : ''}
      </div>
      <div class="srv-card-line">${srvComfyLine(server.comfy)}</div>
      <div class="srv-card-line">${srvTrayLine(server.tray, trayPort)}</div>
      <div class="srv-card-actions"></div>
    `;

    const note = notes.get(server.address);
    if (note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'srv-card-note';
      noteEl.innerHTML = note;
      card.querySelector('.srv-card-actions').before(noteEl);
    }

    const actions = card.querySelector('.srv-card-actions');

    // Power buttons exist only where a tray answered — an unmanaged server
    // cannot be driven from here, and offering a dead button would lie.
    if (server.tray.reachable) {
      const action = server.tray.running ? 'stop' : 'start';
      const btn = document.createElement('button');
      btn.className = 'sel-btn';
      btn.textContent = server.tray.running ? '■ Stop ComfyUI' : '▶ Start ComfyUI';
      btn.addEventListener('click', () => {
        btn.disabled = true;
        power(server, action);
      });
      actions.appendChild(btn);
    }

    actions.appendChild(buildAutoPurgeToggle(server));

    if (!isCur) {
      const useBtn = document.createElement('button');
      useBtn.className = 'sel-btn';
      useBtn.textContent = 'Use this server';
      useBtn.title = 'Make this the active server for generations (same as /server)';
      useBtn.addEventListener('click', () => {
        state.currentServer = { address: server.address, os: server.os || 'unix', name: server.name };
        deps.updateHeaderStatus();
        load();
      });
      actions.appendChild(useBtn);
    }

    return card;
  }

  // Per-server idle GPU purge (servers.json auto_purge, absent = on). Saved on
  // change; a failed save puts the box back so it never shows a state the
  // server does not have.
  function buildAutoPurgeToggle(server) {
    const label = document.createElement('label');
    label.className = 'srv-auto-purge';
    label.title = 'Free GPU memory on this server after it has been idle since its last generation';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = server.auto_purge !== false;
    const text = document.createElement('span');
    text.textContent = 'Auto-purge GPU memory';
    const err = document.createElement('span');
    err.className = 'srv-auto-purge-error';
    label.append(box, text, err);

    box.addEventListener('change', () => {
      const enabled = box.checked;
      box.disabled = true;
      err.textContent = '';
      fetch('/api/server-auto-purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server: server.address, enabled }),
      })
        .then(parseJsonResponse)
        .then(data => {
          if (data && data.error) throw new Error(data.error);
          server.auto_purge = enabled;
        })
        .catch(e => {
          box.checked = !enabled;
          err.textContent = `⚠ ${e.message || e}`;
        })
        .finally(() => { box.disabled = false; });
    });
    return label;
  }

  function power(server, action) {
    notes.set(server.address,
      `<span style="color:var(--info)">${action === 'start' ? 'Starting' : 'Stopping'} ComfyUI…</span>`);
    fetch('/api/server-power', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server: server.address, action }),
    })
      .then(parseJsonResponse)
      .then(data => {
        // Same here: a 502 carrying ComfyTray's own message arrives as a resolved
        // promise, so it must be turned into a rejection or it reads as success.
        if (data && data.error) throw new Error(data.error);
        const tray = (data && data.tray) || {};
        // Idempotent by design: "it was already in that state" is a success, and
        // saying so is more use than silently showing the same card again.
        if (tray.changed === false) {
          notes.set(server.address,
            `<span style="color:var(--g-400)">Already ${action === 'start' ? 'running' : 'stopped'}.</span>`);
        } else if (action === 'start') {
          // The tray returns the moment the process is spawned; ComfyUI will not
          // answer for a while yet, so say so rather than look hung.
          notes.set(server.address,
            '<span style="color:var(--info)">Started — waiting for ComfyUI to come up…</span>');
        } else {
          notes.set(server.address, '<span style="color:var(--info)">Stopping…</span>');
        }
        settling.set(server.address, Date.now() + SRV_SETTLE_MAX_MS);
      })
      .catch(err => {
        settling.delete(server.address);
        notes.set(server.address,
          `<span style="color:${SRV_ERR}">⚠ ${escapeHtml(err.message || err)}</span>`);
      })
      .finally(load);
  }

  load();
}
