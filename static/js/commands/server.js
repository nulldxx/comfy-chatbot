// ComfyUI servers, jobs and the appliance itself.

import { addMessage, scrollBottom } from '../dom.js';
import { escapeHtml } from '../utils.js';
import { state } from '../state.js';
import { renderServerStatusGrid } from './server_status_grid.js';
import { renderJobsGrid } from './jobs_grid.js';

// Render the /change-password inline form: current / new / confirm password
// fields plus a submit button, posting to /api/change-password. Matches the
// dark-theme input + .sel-btn house style used by the settings editors.
function renderChangePasswordForm() {
  const bubble = addMessage('bot',
    '<strong>Change login password</strong> ' +
    '<span style="color:var(--g-700);font-size:0.8rem">— stored securely, survives restarts</span>')
    .parentElement.querySelector('.bubble');

  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;margin-top:6px;max-width:320px';

  const inputStyle = 'background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;' +
    'color:var(--g-100);padding:4px 6px;font-size:0.85rem';
  const mkField = (labelText, placeholder) => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-direction:column;gap:2px';
    const lbl = document.createElement('label');
    lbl.textContent = labelText;
    lbl.style.cssText = 'color:var(--g-400);font-size:0.78rem';
    const inp = document.createElement('input');
    inp.type = 'password';
    inp.autocomplete = 'off';
    inp.placeholder = placeholder;
    inp.style.cssText = inputStyle;
    row.appendChild(lbl); row.appendChild(inp);
    wrap.appendChild(row);
    return inp;
  };

  const currentInp = mkField('Current password', 'current password');
  const newInp     = mkField('New password', 'at least 8 characters');
  const confirmInp = mkField('Confirm new password', 'repeat new password');

  const status = document.createElement('div');
  status.style.cssText = 'font-size:0.8rem;min-height:1.1em';

  const submit = document.createElement('button');
  submit.className = 'sel-btn';
  submit.textContent = 'Update password';
  submit.style.cssText = 'align-self:flex-start;padding:4px 12px';

  const doSubmit = () => {
    const current = currentInp.value;
    const nw = newInp.value;
    const confirm = confirmInp.value;
    if (nw.length < 8) {
      status.style.color = 'var(--danger)';
      status.textContent = 'New password must be at least 8 characters.';
      return;
    }
    if (nw !== confirm) {
      status.style.color = 'var(--danger)';
      status.textContent = 'New password and confirmation do not match.';
      return;
    }
    submit.disabled = true;
    status.style.color = 'var(--g-400)';
    status.textContent = 'Updating…';
    fetch('/api/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current, new: nw, confirm }),
    })
      .then(r => r.json().then(d => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (ok && d.ok) {
          wrap.remove();
          const ok2 = document.createElement('div');
          ok2.style.cssText = 'color:var(--ok);font-size:0.85rem;margin-top:6px';
          ok2.textContent = '✓ Password changed. It takes effect at your next login.';
          bubble.appendChild(ok2);
          // First time a password is set, the server re-keys the encrypted volumes
          // and returns a one-time recovery passphrase — the ONLY way back into the
          // archive if the password is forgotten. It is never stored server-side, so
          // show it once and tell the user to save it offline.
          if (d.recovery) {
            const rec = document.createElement('div');
            rec.style.cssText = 'margin-top:10px;padding:10px;border:1px solid var(--warn);' +
              'border-radius:6px;background:var(--g-900);max-width:420px';
            const hdr = document.createElement('div');
            hdr.style.cssText = 'color:var(--warn);font-size:0.82rem;font-weight:600;margin-bottom:6px';
            hdr.textContent = '⚠ Recovery key — store this offline now';
            const body = document.createElement('div');
            body.style.cssText = 'color:var(--g-300);font-size:0.78rem;margin-bottom:8px';
            body.textContent = 'This is the only way to recover the encrypted archive if ' +
              'you forget your password. It is shown once and is not stored on the server.';
            const key = document.createElement('code');
            key.style.cssText = 'display:block;user-select:all;word-break:break-all;' +
              'background:var(--g-950);border:1px solid var(--g-800);border-radius:4px;color:var(--g-100);' +
              'padding:6px 8px;font-size:0.82rem';
            key.textContent = d.recovery;
            const copy = document.createElement('button');
            copy.className = 'sel-btn';
            copy.textContent = 'Copy';
            copy.style.cssText = 'margin-top:8px;padding:3px 12px';
            copy.addEventListener('click', () => {
              navigator.clipboard.writeText(d.recovery).then(() => {
                copy.textContent = 'Copied ✓';
              }).catch(() => { copy.textContent = 'Copy failed'; });
            });
            rec.appendChild(hdr); rec.appendChild(body);
            rec.appendChild(key); rec.appendChild(copy);
            bubble.appendChild(rec);
          }
        } else {
          submit.disabled = false;
          status.style.color = 'var(--danger)';
          status.textContent = (d && d.error) || 'Could not change password.';
        }
        scrollBottom();
      })
      .catch(() => {
        submit.disabled = false;
        status.style.color = 'var(--danger)';
        status.textContent = 'Network error — please try again.';
      });
  };

  submit.addEventListener('click', doSubmit);
  confirmInp.addEventListener('keydown', e => { if (e.key === 'Enter') doSubmit(); });

  wrap.appendChild(submit);
  wrap.appendChild(status);
  bubble.appendChild(wrap);
  currentInp.focus();
  scrollBottom();
}

export const serverCommands = [
  {
    name: '/server',
    usage: '/server',
    summary: 'choose a ComfyUI server',
    args: '',
    help: 'choose a ComfyUI server',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Loading servers…</div>').parentElement.querySelector('.bubble');
      fetch('/api/servers').then(r => r.json()).then(servers => {
        const curAddr = state.currentServer ? state.currentServer.address : DEFAULT_SERVER;
        let html = '<strong>Select a server:</strong><div class="sel-list">';
        servers.forEach(s => {
          const addr = `${s.host}:${s.port}`;
          const isCur = addr === curAddr;
          html += `<button class="sel-btn${isCur ? ' current' : ''}"
                     data-addr="${addr}" data-os="${s.os || 'unix'}" data-name="${s.name}">
                     ${escapeHtml(s.name)} <span style="color:var(--g-700);font-size:0.8em">${addr}</span>
                     ${isCur ? ' <span style="color:var(--neon)">✓</span>' : ''}
                   </button>`;
        });
        html += '</div>';
        bubble.innerHTML = html;
        bubble.querySelectorAll('.sel-btn').forEach(btn => {
          btn.addEventListener('click', () => {
            state.currentServer = { address: btn.dataset.addr, os: btn.dataset.os, name: btn.dataset.name };
            bubble.innerHTML = `Server set to <strong style="color:var(--neon)">${escapeHtml(state.currentServer.name)}</strong> <span style="color:var(--g-700)">(${state.currentServer.address})</span>`;
            deps.updateHeaderStatus();
          });
        });
        scrollBottom();
      }).catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">Failed to load servers.</span>'; });
    },
  },
  {
    name: '/server-status',
    usage: '/server-status',
    summary: 'server health: is ComfyUI up, and start/stop it via ComfyTray',
    args: '',
    help: 'health of every configured server — whether ComfyUI is running, and whether ComfyTray is there to start/stop it remotely',
    notes: 'ComfyUI is probed directly, so its state is reported for every server &nbsp;·&nbsp; <strong>ComfyTray</strong> (<code>COMFY_TRAY_PORT</code>, default <code>8765</code>, same host as ComfyUI) is what supplies the ▶/■ buttons; a server without one reads <em>unmanaged</em> and can only be reported on &nbsp;·&nbsp; starting is asynchronous — the panel keeps polling until ComfyUI actually answers &nbsp;·&nbsp; each row can also make its server the active one, like <code>/server</code> &nbsp;·&nbsp; <strong>Auto-purge GPU memory</strong> (on by default) frees that server\'s GPU memory once it has been idle for <code>AUTO_PURGE_SECONDS</code> after a generation; untick it to keep models loaded',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Probing servers…</div>');
      renderServerStatusGrid(bubble, deps);
    },
  },
  {
    name: '/change-password',
    usage: '/change-password',
    summary: 'change your login password (stored securely, survives restarts)',
    args: '',
    help: 'change the login password (a form in the chat; also under <code>/settings</code>)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      renderChangePasswordForm();
    },
  },
  {
    name: '/server-add',
    usage: '/server-add <name> <host:port:os>',
    summary: 'add a server  (name host:port:os)',
    args: ' ',
    help: 'add a server',
    notes: 'OS types: <code>unix</code> (Linux/macOS) &nbsp;·&nbsp; <code>windows</code> (Windows path separators)<br>e.g. <code>/server-add mordor mordor:8000:windows</code><br>e.g. <code>/server-add mybox 192.168.1.50:8188:unix</code>',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      const name = parts[1];
      const connStr = parts[2];
      if (!name || !connStr) {
        addMessage('bot', `Usage: <code>/server-add &lt;name&gt; &lt;host:port:os&gt;</code><br>
          e.g. <code>/server-add mordor mordor:8000:windows</code>`);
        return;
      }
      const connParts = connStr.split(':');
      if (connParts.length !== 3) {
        addMessage('bot', `<span style="color:var(--danger)">⚠ Expected <code>host:port:os</code> — e.g. <code>mordor:8000:windows</code></span>`);
        return;
      }
      const [host, portStr, os] = connParts;
      const port = parseInt(portStr, 10);
      if (!host || isNaN(port) || !os) {
        addMessage('bot', `<span style="color:var(--danger)">⚠ Invalid format. Expected <code>host:port:os</code></span>`);
        return;
      }
      fetch('/api/add-server', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, host, port, os }),
      })
      .then(r => r.json())
      .then(data => {
        if (data.error) throw new Error(data.error);
        addMessage('bot', `Server <strong style="color:var(--neon)">${escapeHtml(data.name)}</strong> added (<code>${escapeHtml(data.host)}:${data.port}</code>, OS: <code>${escapeHtml(data.os)}</code>).<br>Use <code>/server</code> to select it.`);
      })
      .catch(err => addMessage('bot', `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`));
    },
  },
  {
    name: '/jobs',
    usage: '/jobs',
    summary: 'show the last 10 server-side jobs (status, cancel, pull asset into chat)',
    args: '',
    help: 'grid of the last 10 server-side jobs with status, cancel, and a button to pull the asset into the current chat (useful if the connection dropped mid-render)',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Loading jobs…</div>');
      renderJobsGrid(bubble, deps);
    },
  },
  {
    name: '/last-sent',
    usage: '/last-sent',
    summary: 'show the last workflow sent to ComfyUI with all replacements (downloadable JSON)',
    args: '',
    help: 'show the last workflow submitted to ComfyUI with all replacements applied — downloadable as JSON',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Fetching last-sent workflow…</div>').parentElement.querySelector('.bubble');
      fetch('/api/last-sent-workflow')
        .then(r => r.json())
        .then(data => {
          if (data.error) throw new Error(data.error);
          const ts = data.submitted_at ? new Date(data.submitted_at * 1000).toLocaleString() : 'unknown';
          const nodeCount = Object.keys(data.workflow || {}).length;
          const pretty = JSON.stringify(data.workflow, null, 2);
          const blob = new Blob([pretty], { type: 'application/json' });
          const url = URL.createObjectURL(blob);
          const filename = (data.workflow_name || 'workflow').replace(/\.json$/, '') + '_sent.json';
          bubble.innerHTML = `
            <div style="margin-bottom:8px">
              <strong>Last-sent workflow</strong>
              <span style="color:var(--g-700);font-size:0.8rem;margin-left:8px">${escapeHtml(data.workflow_name || '?')} · ${nodeCount} node(s) · ${escapeHtml(ts)}</span>
            </div>
            <a href="${escapeHtml(url)}" download="${escapeHtml(filename)}"
               style="display:inline-block;margin-bottom:10px;padding:4px 12px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--neon);font-size:0.82rem;text-decoration:none">
              ⬇ Download ${escapeHtml(filename)}
            </a>
            <pre style="background:var(--g-950);border:1px solid var(--g-900);border-radius:4px;padding:8px;font-size:0.72rem;color:var(--g-400);max-height:320px;overflow:auto;white-space:pre;margin:0">${escapeHtml(pretty.slice(0, 8000))}${pretty.length > 8000 ? '\n… (truncated — download for full JSON)' : ''}</pre>
          `;
          scrollBottom();
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
    },
  },
  {
    name: '/purge',
    usage: '/purge',
    summary: 'free GPU memory on active server',
    args: '',
    help: 'free GPU memory on the active ComfyUI server',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Freeing GPU memory…</div><div class="dots"><span></span><span></span><span></span></div>').parentElement.querySelector('.bubble');
      const server = state.currentServer ? state.currentServer.address : null;
      fetch('/api/purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(server ? { server } : {}),
      })
      .then(r => r.json())
      .then(data => {
        if (data.error) throw new Error(data.error);
        bubble.innerHTML = 'GPU memory freed.';
        scrollBottom();
      })
      .catch(err => {
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ Purge failed: ${escapeHtml(err.message)}</span>`;
        scrollBottom();
      });
    },
  },
  {
    name: '/logoff',
    usage: '/logoff',
    summary: 'lock the appliance: close the encrypted volumes and sign out',
    args: '',
    help: 'lock the appliance now: close the encrypted volumes, forget the login password and sign out (the header <em>Sign out</em> link does the same)',
    notes: 'refuses while a generation is still running; log back in to unlock \u2014 the volumes take a few seconds to remount',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Locking the appliance\u2026</div>').parentElement.querySelector('.bubble');
      fetch('/api/logoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .then(r => r.json().then(data => ({ ok: r.ok, data })))
        .then(({ ok, data }) => {
          if (!ok || !data.ok) throw new Error(data.error || 'Could not lock the appliance.');
          bubble.innerHTML = '<span style="color:var(--ok)">\u2713</span> Volumes closed \u2014 signing out\u2026';
          scrollBottom();
          window.location.href = '/login';
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">\u26a0 ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
    },
  },
];
