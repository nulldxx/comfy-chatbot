// The settings menu, snapshots, backup, summary and /clear.

import { addMessage, inputEl, scrollBottom, messagesEl } from '../dom.js';
import { escapeHtml } from '../utils.js';
import { state, takeSnapshot, applySnapshot } from '../state.js';
import { showChatSummary } from './chat_summary.js';
import { apiBlob } from '../api.js';

// Declarative registry backing the /settings launcher menu. Each item runs an
// existing command: mode 'run' executes it inline (its own editor/picker
// renders in a new bubble below); mode 'insert' prefills the input box for
// commands that take an argument and shouldn't be run bare (/generation-add-prompt
// bare CLEARS; /iterations bare only prints its value).
export const SETTINGS_MENU = [
  { group: 'Generation', items: [
    { label: 'Image settings (resolution & steps)', cmd: '/image-settings',        mode: 'run'    },
    { label: 'Video settings (duration/fps/res)',   cmd: '/video-settings',        mode: 'run'    },
    { label: 'Video upscale settings',              cmd: '/video-upscale-settings', mode: 'run'   },
    { label: 'Denoise defaults',                    cmd: '/denoise',               mode: 'run'    },
    { label: 'Iterations per prompt',               cmd: '/iterations',            mode: 'insert' },
    { label: 'Add-prompt (append to every gen)',    cmd: '/generation-add-prompt', mode: 'insert' },
    { label: 'LLM (Basalt model)',        cmd: '/llm',                   mode: 'run'    },
    { label: 'Text-to-video mode (toggle)',         cmd: '/t2v',                   mode: 'run'    },
    { label: 'Privacy mode (toggle)',               cmd: '/privacy',               mode: 'run'    },
    { label: 'References (images/video/audio)',     cmd: '/references',            mode: 'run'    },
  ]},
  { group: 'Workflows & server', items: [
    { label: 'Workflows (all types)',               cmd: '/workflows',             mode: 'run'    },
    { label: 'ComfyUI server',                      cmd: '/server',                mode: 'run'    },
    { label: 'Server status (start/stop ComfyUI)',  cmd: '/server-status',         mode: 'run'    },
  ]},
  { group: 'Manage settings', items: [
    { label: 'Chat summary (view active settings)', cmd: '/chat-summary',          mode: 'run'    },
    { label: 'Save settings snapshot',              cmd: '/settings-save',         mode: 'run'    },
    { label: 'Restore last snapshot',               cmd: '/settings-restore',      mode: 'run'    },
    { label: 'Backup settings (ZIP)',               cmd: '/settings-backup',       mode: 'run'    },
    { label: 'Change login password',               cmd: '/change-password',       mode: 'run'    },
    { label: 'Lock & sign out',                     cmd: '/logoff',                mode: 'run'    },
  ]},
];

// Render the /settings menu: grouped rows, each a .sel-btn that launches an
// existing settings command. Mirrors renderWorkflowsTable's bubble + .sel-list
// house style.
function renderSettingsMenu(dispatch) {
  const bubble = addMessage('bot',
    '<strong>Settings</strong> <span style="color:var(--g-700);font-size:0.8rem">— pick one to configure</span>')
    .parentElement.querySelector('.bubble');
  const list = document.createElement('div');
  list.className = 'sel-list';
  SETTINGS_MENU.forEach(section => {
    const h = document.createElement('div');
    h.style.cssText = 'color:var(--g-600);font-size:0.75rem;margin:6px 0 2px;text-transform:uppercase;letter-spacing:0.05em';
    h.textContent = section.group;
    list.appendChild(h);
    section.items.forEach(item => {
      const btn = document.createElement('button');
      btn.className = 'sel-btn';
      btn.innerHTML = `${escapeHtml(item.label)} ` +
        `<span style="color:var(--g-700);font-size:0.8rem">${escapeHtml(item.cmd)}</span>`;
      btn.addEventListener('click', () => {
        if (item.mode === 'insert') { inputEl.value = item.cmd + ' '; inputEl.focus(); }
        else dispatch(item.cmd);
      });
      list.appendChild(btn);
    });
  });
  bubble.appendChild(list);
  scrollBottom();
}

export const sessionCommands = [
  {
    name: '/settings',
    usage: '/settings',
    summary: 'open a menu of all settings commands',
    args: '',
    help: 'open a menu of all configuration commands (image/video settings, denoise, iterations, workflows, server, save/restore/backup)',
    run({ raw, dispatch }) {
      addMessage('user', escapeHtml(raw), raw);
      renderSettingsMenu(dispatch);
    },
  },
  {
    name: '/settings-backup',
    usage: '/settings-backup',
    summary: 'download a ZIP backup of all settings (macros, aliases, sessions, servers)',
    args: '',
    help: 'download a ZIP of all server-side settings for backup — macros, prompt aliases, saved sessions and the server catalogue (<code>servers.json</code>)',
    notes: 'server-side files only; per-tab generation settings live in a saved session',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      const bubble = addMessage('bot', '<div class="status-text">Building settings backup…</div>').parentElement.querySelector('.bubble');
      let filename = 'comfy-settings-backup.zip';
      apiBlob('/api/settings-backup')
        .then(({ blob, response }) => {
          const cd = response.headers.get('Content-Disposition') || '';
          const m = cd.match(/filename="?([^"]+)"?/);
          if (m) filename = m[1];
          const url = URL.createObjectURL(blob);
          const kb = (blob.size / 1024).toFixed(1);
          bubble.innerHTML = `
            <div style="margin-bottom:8px">
              <strong>Settings backup ready</strong>
              <span style="color:var(--g-700);font-size:0.8rem;margin-left:8px">${escapeHtml(kb)} KB · macros, aliases, sessions, servers</span>
            </div>
            <a href="${escapeHtml(url)}" download="${escapeHtml(filename)}"
               style="display:inline-block;padding:4px 12px;background:var(--g-900);border:1px solid var(--g-800);border-radius:4px;color:var(--neon);font-size:0.82rem;text-decoration:none">
              ⬇ Download ${escapeHtml(filename)}
            </a>`;
          scrollBottom();
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
    },
  },
  {
    name: '/clear',
    usage: '/clear',
    summary: 'clear visible chat (keeps settings, prompt history & session images)',
    args: '',
    help: 'clear the visible chat while keeping settings, prompt history (up-arrow recall) and session images (<code>/review-session</code>)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.fauxFullscreenEls.clear();
      document.body.style.overflow = '';
      messagesEl.innerHTML = '';
      addMessage('bot', 'Chat cleared. Settings, prompt history and session images preserved — describe the image you\'d like to generate.');
    },
  },
  {
    name: '/chat-summary',
    usage: '/chat-summary',
    summary: 'show active settings (workflow, replacements, etc.)',
    args: '',
    help: 'show a summary of all active settings (server, workflow, resolution, replacements, etc.)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      showChatSummary();
    },
  },
  {
    name: '/settings-save',
    usage: '/settings-save',
    summary: 'push a snapshot of all generation settings onto an in-memory stack',
    args: '',
    help: 'push a snapshot of all generation settings (workflows, resolution, denoise, video settings, override prompts, replacements) onto an in-memory stack; pair with <code>/settings-restore</code> to bracket a macro so it leaves settings unchanged',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.settingsStack.push(takeSnapshot(state));
      addMessage('bot', `Settings snapshot saved (stack depth: ${state.settingsStack.length}).`);
    },
  },
  {
    name: '/settings-restore',
    usage: '/settings-restore',
    summary: 'pop and reapply the most recent /settings-save snapshot',
    args: '',
    help: 'pop and reapply the most recent <code>/settings-save</code> snapshot; warns if the stack is empty; stack-based so nested macros work correctly without cross-contaminating each other',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.settingsStack.length) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Nothing to restore — settings stack is empty.</span>');
        return;
      }
      applySnapshot(state, state.settingsStack.pop());
      deps.updateHeaderStatus();
      addMessage('bot', `Settings restored from snapshot (stack depth: ${state.settingsStack.length}).`);
    },
  },
];
