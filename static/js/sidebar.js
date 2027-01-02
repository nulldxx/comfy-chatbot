// ---------------------------------------------------------------------------
// Expandable vertical chat sidebar (ChatGPT-style).
//
// Collapsed by default: a narrow icon rail with a toggle, search and a "new chat"
// button for each kind. Expanded: a 260px panel listing saved chats (GET /api/chats),
// LLM chats above image chats in sections that fold away, each row switching into a
// chat (restoreSession) with per-row rename/delete. The search box filters both.
//
// This is a presentation surface over existing logic — it reuses newChat(),
// restoreSession(), and the /api/chats REST endpoints rather than duplicating
// them.
// ---------------------------------------------------------------------------

import { escapeHtml } from './utils.js';
import { api } from './api.js';

export function initSidebar(deps) {
  const { newChat, restoreSession, getRecordingName, setRecordingName, drawer = false, coverWidth = 600 } = deps;

  const sidebar    = document.getElementById('sidebar');
  const toggleBtn  = document.getElementById('sidebar-toggle');
  const findBtn    = document.getElementById('sidebar-find');
  const searchEl   = document.getElementById('sidebar-search');
  const listEl     = document.getElementById('sidebar-list');
  const backdropEl = document.getElementById('sidebar-backdrop');
  if (!sidebar || !toggleBtn || !searchEl || !listEl) return null;

  // Whether it covers the chat, and so should close after a choice. `drawer`: at any width.
  // Otherwise up to `coverWidth`, which the page's CSS must share.
  const coversChat = () => drawer || window.matchMedia(`(max-width: ${coverWidth}px)`).matches;

  function isExpanded() { return !sidebar.classList.contains('collapsed'); }

  function applyToggleGlyph() {
    const expanded = isExpanded();
    toggleBtn.textContent = expanded ? '»' : '☰'; // » when open, ☰ when collapsed
    toggleBtn.title = expanded ? 'Collapse sidebar' : 'Expand sidebar';
  }

  function setCollapsed(collapsed) {
    sidebar.classList.toggle('collapsed', collapsed);
    try { localStorage.setItem('sidebar-collapsed', collapsed ? '1' : '0'); } catch (e) {}
    applyToggleGlyph();
    if (!collapsed) refreshChatList();
  }

  // Always start collapsed on load (e.g. straight after logging in),
  // regardless of any previously persisted state.
  sidebar.classList.toggle('collapsed', true);
  applyToggleGlyph();

  toggleBtn.addEventListener('click', () => setCollapsed(isExpanded()));

  sidebar.querySelectorAll('.sidebar-new').forEach(btn => btn.addEventListener('click', () => {
    newChat(btn.dataset.kind);
    // newChat resets state synchronously; refresh so the new temp chat shows.
    refreshChatList();
    if (coversChat()) setCollapsed(true);
  }));

  // --- Search --------------------------------------------------------------

  let searchTimer = null;
  const query = () => searchEl.value.trim();

  if (findBtn) findBtn.addEventListener('click', () => { setCollapsed(false); searchEl.focus(); });
  searchEl.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(refreshChatList, 200);
  });
  searchEl.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !searchEl.value) return;
    e.preventDefault();
    searchEl.value = '';
    refreshChatList();
  });

  // --- Sections ------------------------------------------------------------

  // Folding is remembered per browser. A search opens both without changing that.
  const sections = [...listEl.querySelectorAll('.sidebar-section')].map(el => {
    const { kind } = el.dataset;
    const section = { kind, el, rows: el.querySelector('.sel-list'), open: true };
    try { section.open = localStorage.getItem(`sidebar-section-${kind}`) !== '0'; } catch (e) {}
    section.toggle = el.querySelector('.sidebar-section-toggle');
    section.toggle.addEventListener('click', () => {
      if (query()) return;
      section.open = !section.open;
      try { localStorage.setItem(`sidebar-section-${kind}`, section.open ? '1' : '0'); } catch (e) {}
      showFolding(section);
    });
    showFolding(section);
    return section;
  });

  function showFolding(section) {
    const open = section.open || !!query();
    section.el.classList.toggle('folded', !open);
    section.toggle.setAttribute('aria-expanded', String(open));
  }

  if (backdropEl) backdropEl.addEventListener('click', () => setCollapsed(true));

  // --- Chat list -----------------------------------------------------------

  let lastRequest = 0;       // an answer to an older search must not replace a newer one

  function renderNote(section, text, colour) {
    section.rows.innerHTML = '';
    const note = document.createElement('div');
    note.className = 'sidebar-empty';
    note.textContent = text;
    if (colour) note.style.color = colour;
    section.rows.appendChild(note);
  }

  function refreshChatList() {
    if (!isExpanded()) return; // no point fetching while collapsed/hidden
    const wanted = query();
    const request = ++lastRequest;
    api('/api/chats' + (wanted ? `?${new URLSearchParams({ q: wanted })}` : ''))
      .then(sessions => {
        if (request !== lastRequest) return;
        const current = getRecordingName();
        for (const section of sections) {
          showFolding(section);
          const chats = sessions.filter(s => s.kind === section.kind);
          if (!chats.length) {
            renderNote(section, wanted ? 'No matches.' : 'No saved chats yet.');
            continue;
          }
          section.rows.innerHTML = '';
          chats.forEach(s => section.rows.appendChild(buildRow(s, current)));
        }
      })
      .catch(() => {
        if (request !== lastRequest) return;
        sections.forEach(section => renderNote(section, 'Failed to load chats.', 'var(--danger)'));
      });
  }

  function buildRow(s, current) {
    const date = s.saved_at ? new Date(s.saved_at).toLocaleDateString() : '';
    const row = document.createElement('div');
    row.className = 'sel-row';
    row.dataset.name = s.name;

    const btn = document.createElement('button');
    btn.className = 'sel-btn' + (s.name === current ? ' current' : '');
    btn.dataset.name = s.name;
    const llm = s.kind === 'llm';
    const count = llm ? `${s.message_count} message(s)` : `${s.image_count} image(s)`;
    btn.innerHTML = `<span>${llm ? '💬' : '🖼️'} ${escapeHtml(s.name)}</span>
      <span style="color:var(--g-700);font-size:0.8em">${count}${date ? ' · ' + date : ''}</span>
      ${s.snippet ? `<span class="sidebar-snippet">${escapeHtml(s.snippet)}</span>` : ''}`;
    btn.addEventListener('click', () => switchTo(s.name));

    const renameBtn = document.createElement('button');
    renameBtn.className = 'sel-rename-btn';
    renameBtn.title = 'Rename chat';
    renameBtn.innerHTML = '✏';
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startInlineRename(row, s.name);
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'sel-del-btn';
    delBtn.title = 'Delete chat';
    delBtn.innerHTML = '🗑';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteChat(row, s);
    });

    row.appendChild(btn);
    row.appendChild(renameBtn);
    row.appendChild(delBtn);
    return row;
  }

  function switchTo(name) {
    api('/api/chats/' + encodeURIComponent(name))
      .then(data => {
        restoreSession(data);
        refreshChatList();
        if (coversChat()) setCollapsed(true);
      })
      .catch(refreshChatList);      // renamed or deleted since it was listed
  }

  // Delete is two-step: the row turns into a confirm strip quoting how many
  // media files go with the chat. Deleting a chat now unlinks the images and
  // videos it generated (server side, skipping any another chat still lists),
  // which is not something one stray click should be able to do.
  function deleteChat(row, { name, kind }) {
    if (row.querySelector('.sidebar-confirm-label')) return;

    const label = document.createElement('div');
    label.className = 'sidebar-confirm-label';
    label.textContent = 'Delete chat?';

    const yesBtn = document.createElement('button');
    yesBtn.className = 'sel-del-btn sidebar-confirm-btn';
    yesBtn.title = 'Confirm delete';
    yesBtn.innerHTML = '✓';

    const noBtn = document.createElement('button');
    noBtn.className = 'sel-rename-btn sidebar-confirm-btn';
    noBtn.title = 'Cancel';
    noBtn.innerHTML = '✕';

    row.innerHTML = '';
    row.append(label, yesBtn, noBtn);
    yesBtn.focus();

    // The list's image_count is len(sessionImages) with no disk check, so it
    // overstates once anything has been archived or deleted. Ask for the real
    // number; leave the plain wording if it can't be had.
    api('/api/chats/' + encodeURIComponent(name) + '/delete-preview')
      .then(data => {
        if (!data.media) return;
        label.textContent = `Delete + ${data.media} media?`;
      })
      .catch(() => {});

    const cancel = () => refreshChatList();
    noBtn.addEventListener('click', (e) => { e.stopPropagation(); cancel(); });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });

    yesBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      yesBtn.disabled = true;
      noBtn.disabled = true;
      yesBtn.style.opacity = '0.4';
      api('/api/chats/' + encodeURIComponent(name) + '?media=1', { method: 'DELETE' })
        .then(() => {
          // The open chat's images are now gone; leaving it on screen would just
          // show a wall of broken media.
          if (name === getRecordingName()) newChat(kind);
          row.remove();
          document.dispatchEvent(new CustomEvent('chats-changed'));
        })
        .catch(() => { cancel(); });
    });
  }

  // Inline rename: swap the row's main button for a text input.
  function startInlineRename(row, name) {
    const existing = row.querySelector('.sidebar-rename-input');
    if (existing) { existing.focus(); return; }
    const btn = row.querySelector('.sel-btn');
    if (!btn) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'sidebar-rename-input';
    input.value = name;
    btn.replaceWith(input);
    input.focus();
    input.select();

    let done = false;
    const cancel = () => { if (!done) { done = true; refreshChatList(); } };
    const commit = () => {
      if (done) return;
      const to = input.value.trim();
      if (!to || to === name) { cancel(); return; }
      done = true;
      input.disabled = true;
      api('/api/chats/rename', {
        json: { from: name, to },
      })
        .then(data => {
          if (name === getRecordingName()) setRecordingName(data.name);
          refreshChatList();
        })
        .catch(err => {
          input.disabled = false;
          input.style.borderColor = 'var(--danger)';
          input.title = err.message || 'Rename failed';
          done = false;
        });
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter')  { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
    input.addEventListener('blur', commit);
  }

  // External flows (auto-save, new chat, renames, deletes) announce
  // changes so the list stays fresh without polling.
  document.addEventListener('chats-changed', refreshChatList);

  return { open: () => setCollapsed(false), close: () => setCollapsed(true) };
}
