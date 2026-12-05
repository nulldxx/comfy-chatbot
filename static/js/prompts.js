// /prompts — a tree editor for the XML prompt database (prompt_store.py).
//
// The model and every rule live in prompt_tree.js (pure, unit-tested); this file
// is the DOM. One module-level copy of the tree is shared by every open /prompts
// bubble, so a drag between two bubbles is an ordinary move and an edit in one
// redraws the others. Each change is saved whole (debounced PUT) against the last
// revision; a 409 means another tab saved first, and the server copy wins.
//
// Clipboard: the appliance is usually plain HTTP, where navigator.clipboard is
// absent. Copying goes through copyText's execCommand fallback, and Ctrl+V on the
// focused tree is read from the paste event (which works anywhere). The menu's
// Paste uses clipboard.readText when it exists and otherwise opens a dialog to
// paste into.

import { escapeHtml } from './utils.js';
import { addMessage, scrollBottom, clearBubble } from './dom.js';
import { copyText, openContextMenu } from './mediamenu.js';
import {
  parsePromptDocument, parseFragment, serialisePromptXml, serialiseNode, joinPromptText,
  normaliseTagName, insertAt, removeAt, moveNode, moveError, duplicateAt, setTextAt,
  renameAt, prepareForTarget, countNodes, getAt, dropPlacement, setDisabledAt,
  isEffectivelyDisabled, copyNodeTo,
} from './prompt_tree.js';
import { api, ApiError, isStorageLocked } from './api.js';

const NODE_DND_TYPE = 'application/x-comfy-prompt-node';
const SAVE_DEBOUNCE_MS = 400;
const RETRY_MS = 1500;
const MAX_LOAD_RETRIES = 400;

let roots = null;          // the shared tree, or null until loaded
let revision = null;       // server revision `roots` was last in step with
let broken = null;         // a load error that makes saving unsafe
let loading = null;        // in-flight load promise
let nextUid = 1;
const expanded = new Set();  // uids
let selectedUid = null;
let clipboardXml = '';     // last Copy/Cut, for the paste dialog
let dragUid = null;

let saveTimer = null;
let saving = false;
let saveAgain = false;

const editors = new Set();   // { bubble, treeEl, statusEl, editing }
let activeEd = null;         // the editor last interacted with

// --- model plumbing --------------------------------------------------------

function ensureUids(list) {
  for (const n of list) {
    if (n.uid === undefined) n.uid = nextUid++;
    ensureUids(n.children);
  }
}

function pathOfUid(uid, list = roots, prefix = []) {
  if (!list) return null;
  for (let k = 0; k < list.length; k++) {
    if (list[k].uid === uid) return [...prefix, k];
    const p = pathOfUid(uid, list[k].children, [...prefix, k]);
    if (p) return p;
  }
  return null;
}

function expandPath(path) {
  for (let k = 1; k <= path.length; k++) {
    const n = getAt(roots, path.slice(0, k));
    if (n) expanded.add(n.uid);
  }
}

// Apply a new tree: redraw everything and schedule a save. `select` is a path
// in the new tree; its ancestors are expanded so it is visible.
function commit(newRoots, { select = null, edit = false } = {}) {
  roots = newRoots;
  ensureUids(roots);
  if (select) {
    expandPath(select.slice(0, -1));
    selectedUid = getAt(roots, select)?.uid ?? null;
  }
  renderAll();
  scheduleSave();
  if (edit && selectedUid != null) {
    const ed = activeEd && activeEd.bubble.isConnected ? activeEd : [...liveEditors()][0];
    if (ed) startTextEdit(ed, selectedUid);
  }
}

function attempt(fn) {
  try { fn(); } catch (e) { setStatus(e.message, 'error'); }
}

// --- persistence -----------------------------------------------------------

function load() {
  if (roots) return Promise.resolve();
  if (loading) return loading;
  loading = (async () => {
    for (let n = 0; ; n++) {
      let data = null;
      try {
        data = await api('/api/prompts');
      } catch (e) {
        if (e.status === 401) return;   // session expired: on the way to /login
        // Retry while the volume mounts, or if the request never got an answer.
        if (e instanceof ApiError && !isStorageLocked(e)) throw e;
      }
      if (data) {
        try {
          roots = parsePromptDocument(data.xml);
        } catch (e) {
          broken = `The stored prompt database could not be read (${e.message}). ` +
                   'Editing is disabled so it is not overwritten.';
          roots = [];
        }
        revision = data.revision;
        ensureUids(roots);
        return;
      }
      if (n === 0) setStatus('🔒 Unlocking encrypted storage…');
      if (n >= MAX_LOAD_RETRIES) throw new Error('Encrypted storage did not become ready');
      await new Promise(res => setTimeout(res, RETRY_MS));
    }
  })().finally(() => { loading = null; });
  return loading;
}

function scheduleSave() {
  if (broken) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, SAVE_DEBOUNCE_MS);
}

async function save() {
  if (saving) { saveAgain = true; return; }
  saving = true;
  setStatus('Saving…');
  try {
    try {
      const data = await api('/api/prompts', {
        method: 'PUT',
        json: { xml: serialisePromptXml(roots), base_revision: revision },
      });
      revision = data.revision;
      setStatus(saveAgain ? 'Saving…' : 'Saved ✓', 'ok');
    } catch (e) {
      // Saved elsewhere first: the server's copy, sent with the 409, wins.
      if (e.status !== 409) throw e;
      roots = parsePromptDocument(e.data.xml);
      revision = e.data.revision;
      ensureUids(roots);
      saveAgain = false;
      renderAll();
      setStatus('Prompts were changed elsewhere — reloaded the saved copy; your last edit was not kept.', 'error');
    }
  } catch (e) {
    setStatus(`Not saved: ${e.message}. It will retry on your next edit.`, 'error');
  } finally {
    saving = false;
    if (saveAgain) { saveAgain = false; save(); }
  }
}

// --- status line -----------------------------------------------------------

let statusTimer = null;
function setStatus(msg, kind = '') {
  for (const ed of liveEditors()) {
    ed.statusEl.textContent = msg;
    ed.statusEl.className = 'ptree-status' + (kind ? ` ptree-status-${kind}` : '');
  }
  clearTimeout(statusTimer);
  if (kind === 'ok') {
    statusTimer = setTimeout(() => {
      for (const ed of liveEditors()) { ed.statusEl.textContent = ''; ed.statusEl.className = 'ptree-status'; }
    }, 1500);
  }
}

function liveEditors() {
  for (const ed of [...editors]) if (!ed.bubble.isConnected) editors.delete(ed);
  return editors;
}

// --- dialog ----------------------------------------------------------------

// A small modal asking for one string. Resolves to the string, or null on
// cancel. `validate(value)` may return an error message to keep it open.
export function showTextDialog({ title, label = '', value = '', multiline = false,
                                 okLabel = 'OK', placeholder = '', validate = null }) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'img-i2i-dialog text-dialog';
    overlay.innerHTML = `
      <div class="img-i2i-dialog-card${multiline ? ' text-dialog-wide' : ''}">
        <p class="img-i2i-dialog-title">${escapeHtml(title)}</p>
        ${label ? `<label class="img-i2i-dialog-label">${escapeHtml(label)}</label>` : ''}
        ${multiline
          ? '<textarea class="img-i2i-dialog-prompt text-dialog-input" rows="10" spellcheck="false"></textarea>'
          : '<input type="text" class="img-i2i-dialog-prompt text-dialog-input" spellcheck="false">'}
        <div class="text-dialog-error"></div>
        <div class="img-i2i-dialog-actions">
          <button class="img-i2i-dialog-btn" data-act="cancel">Cancel</button>
          <button class="img-i2i-dialog-btn img-i2i-dialog-btn-ok" data-act="ok">${escapeHtml(okLabel)}</button>
        </div>
      </div>`;
    const input = overlay.querySelector('.text-dialog-input');
    const errEl = overlay.querySelector('.text-dialog-error');
    input.value = value;
    input.placeholder = placeholder;
    const done = v => { overlay.remove(); resolve(v); };
    const ok = () => {
      const err = validate ? validate(input.value) : null;
      if (err) { errEl.textContent = err; input.focus(); return; }
      done(input.value);
    };
    overlay.addEventListener('click', e => {
      const act = e.target.dataset && e.target.dataset.act;
      if (act === 'ok') ok();
      else if (act === 'cancel' || e.target === overlay) done(null);
    });
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); done(null); }
      else if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) { e.preventDefault(); ok(); }
    });
    document.body.appendChild(overlay);
    input.focus();
    if (!multiline) input.select();
  });
}

// --- rendering -------------------------------------------------------------

function renderAll() {
  for (const ed of liveEditors()) renderTree(ed);
}

function renderTree(ed) {
  if (ed.editing) { ed.dirty = true; return; }
  ed.dirty = false;
  const tree = ed.treeEl;
  tree.innerHTML = '';
  if (broken) {
    tree.innerHTML = `<div class="ptree-empty" style="color:var(--danger)">⚠ ${escapeHtml(broken)}</div>`;
    return;
  }
  if (!roots.length) {
    tree.innerHTML = '<div class="ptree-empty">No prompts yet. Press <b>+ New prompt</b>, ' +
                     'right-click here, or paste XML with Ctrl+V.</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  const walk = (list, prefix, depth, off) => {
    list.forEach((node, k) => {
      const path = [...prefix, k];
      const nodeOff = off || !!node.disabled;
      frag.appendChild(renderRow(node, depth, nodeOff));
      if (node.children.length && expanded.has(node.uid)) walk(node.children, path, depth + 1, nodeOff);
    });
  };
  walk(roots, [], 0, false);
  tree.appendChild(frag);
}

// `off`: the node or an ancestor is disabled.
function renderRow(node, depth, off) {
  const row = document.createElement('div');
  row.className = 'ptree-row' + (node.tag === 'prompt' ? ' ptree-prompt' : '') +
                  (off ? ' ptree-disabled' : '') +
                  (node.uid === selectedUid ? ' selected' : '');
  if (node.disabled) row.title = 'Disabled — left out of Copy and Copy text';
  row.dataset.uid = node.uid;
  row.draggable = true;
  row.style.paddingLeft = `${6 + depth * 18}px`;

  const toggle = document.createElement('span');
  toggle.className = 'ptree-toggle';
  if (node.children.length) {
    toggle.textContent = expanded.has(node.uid) ? '▾' : '▸';
    toggle.dataset.toggle = '1';
  }
  row.appendChild(toggle);

  const label = document.createElement('span');
  if (node.tag === 'prompt') {
    label.className = 'ptree-name';
    label.textContent = node.name;
  } else {
    label.className = 'ptree-tag';
    label.textContent = node.tag;
  }
  row.appendChild(label);

  if (node.children.length) {
    if (!expanded.has(node.uid)) {
      const count = document.createElement('span');
      count.className = 'ptree-count';
      count.textContent = `${node.children.length}`;
      row.appendChild(count);
    }
  } else {
    const text = document.createElement('span');
    text.className = 'ptree-text' + (node.text ? '' : ' ptree-text-empty');
    text.textContent = node.text || 'double-click to add text';
    row.appendChild(text);
  }
  return row;
}

function rowNode(row) {
  const uid = Number(row.dataset.uid);
  const path = pathOfUid(uid);
  return path ? { uid, path, node: getAt(roots, path) } : null;
}

// --- inline editing --------------------------------------------------------

function rowFor(ed, uid) {
  return ed.treeEl.querySelector(`.ptree-row[data-uid="${uid}"]`);
}

function startTextEdit(ed, uid) {
  const row = rowFor(ed, uid);
  const path = pathOfUid(uid);
  if (!row || !path || broken) return;
  const node = getAt(roots, path);
  if (node.children.length) {
    setStatus(`<${node.tag}> has child nodes — text is only allowed on leaf nodes.`, 'error');
    return;
  }
  const span = row.querySelector('.ptree-text');
  const ta = document.createElement('textarea');
  ta.className = 'ptree-edit';
  ta.value = node.text;
  ta.rows = 1;
  ta.spellcheck = true;
  row.draggable = false;
  span.replaceWith(ta);
  ed.editing = true;
  const grow = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
  grow();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);

  let finished = false;
  const finish = keep => {
    if (finished) return;
    finished = true;
    ed.editing = false;
    const p = pathOfUid(uid);
    if (keep && p && ta.value.trim() !== getAt(roots, p).text) {
      try {
        commit(setTextAt(roots, p, ta.value));
      } catch (e) { setStatus(e.message, 'error'); renderTree(ed); }
    } else {
      renderTree(ed);
    }
    ed.treeEl.focus({ preventScroll: true });
  };
  ta.addEventListener('input', grow);
  ta.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true); }
  });
  ta.addEventListener('blur', () => finish(true));
  // Keep clicks inside the editor from re-selecting/re-rendering the row.
  ['mousedown', 'click', 'dblclick'].forEach(t => ta.addEventListener(t, e => e.stopPropagation()));
}

function startRename(ed, uid) {
  const row = rowFor(ed, uid);
  const path = pathOfUid(uid);
  if (!row || !path || broken) return;
  const node = getAt(roots, path);
  const label = row.querySelector('.ptree-name, .ptree-tag');
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'ptree-rename';
  input.value = node.tag === 'prompt' ? node.name : node.tag;
  row.draggable = false;
  label.replaceWith(input);
  ed.editing = true;
  input.focus();
  input.select();

  let finished = false;
  const finish = keep => {
    if (finished) return;
    const p = pathOfUid(uid);
    if (keep && p) {
      let out;
      try { out = renameAt(roots, p, input.value); } catch (e) {
        input.classList.add('ptree-rename-error');
        input.title = e.message;
        setStatus(e.message, 'error');
        input.focus();
        return;
      }
      finished = true;
      ed.editing = false;
      commit(out);
    } else {
      finished = true;
      ed.editing = false;
      renderTree(ed);
    }
    ed.treeEl.focus({ preventScroll: true });
  };
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    else if (e.key === 'Enter') { e.preventDefault(); finish(true); }
  });
  input.addEventListener('blur', () => { if (!finished) finish(false); });
  ['mousedown', 'click', 'dblclick'].forEach(t => input.addEventListener(t, e => e.stopPropagation()));
}

// --- actions ---------------------------------------------------------------

async function addPrompt() {
  const name = await showTextDialog({
    title: 'New prompt', label: 'Prompt name', placeholder: 'A house in wales', okLabel: 'Add',
    validate: v => (v.trim() ? null : 'A prompt needs a name'),
  });
  if (name == null) return;
  attempt(() => {
    const node = { tag: 'prompt', name: name.trim(), text: '', children: [] };
    commit(insertAt(roots, [], roots.length, [node]), { select: [roots.length] });
  });
}

async function addChild(uid) {
  const path = pathOfUid(uid);
  if (!path) return;
  const tag = await showTextDialog({
    title: 'Add node', label: 'Node name', placeholder: 'location', okLabel: 'Add',
    validate: v => { try { normaliseTagName(v); return null; } catch (e) { return e.message; } },
  });
  if (tag == null) return;
  const p = pathOfUid(uid);   // the tree may have changed while the dialog was up
  if (!p) return;
  attempt(() => {
    const parent = getAt(roots, p);
    const node = { tag: normaliseTagName(tag), text: '', children: [] };
    expanded.add(parent.uid);
    commit(insertAt(roots, p, parent.children.length, [node]),
           { select: [...p, parent.children.length], edit: true });
  });
}

function duplicate(uid) {
  const path = pathOfUid(uid);
  if (!path) return;
  attempt(() => {
    const { roots: out, path: p } = duplicateAt(roots, path);
    commit(out, { select: p });
  });
}

// `forCopy` leaves disabled descendants out; null if the node is itself
// (effectively) disabled, since there is nothing to copy. Cut stays lossless.
function nodeXml(uid, { forCopy = false } = {}) {
  const path = pathOfUid(uid);
  if (!path) return null;
  if (forCopy && isEffectivelyDisabled(roots, path)) return null;
  return serialiseNode(getAt(roots, path), '', { omitDisabled: forCopy });
}

function toggleDisabled(uid) {
  const path = pathOfUid(uid);
  if (!path) return;
  attempt(() => commit(setDisabledAt(roots, path, !getAt(roots, path).disabled)));
}

function remove(uid) {
  const path = pathOfUid(uid);
  if (!path) return;
  if (selectedUid === uid) selectedUid = null;
  attempt(() => commit(removeAt(roots, path)));
}

// Paste `xml` relative to the node `uid` (null = the top level).
function pasteXml(xml, uid) {
  attempt(() => {
    const nodes = parseFragment(xml);
    let parent = [];
    let index = roots.length;
    const path = uid == null ? null : pathOfUid(uid);
    const allPrompts = nodes.every(n => n.tag === 'prompt' || n.tag === 'prompts');
    if (path && allPrompts) {
      // Whole prompts always go to the top level, after the selected node's
      // prompt — so copying a prompt and pasting it anywhere duplicates it.
      index = path[0] + 1;
    } else if (path) {
      const target = getAt(roots, path);
      if (target.text) {
        // Onto a text leaf: land after it as a sibling rather than be refused.
        parent = path.slice(0, -1);
        index = path[path.length - 1] + 1;
      } else {
        parent = path;
        index = target.children.length;
      }
    }
    const prepared = prepareForTarget(roots, nodes, parent);
    if (parent.length) expanded.add(getAt(roots, parent).uid);
    commit(insertAt(roots, parent, index, prepared), { select: [...parent, index] });
    setStatus(`Pasted ${prepared.length} node${prepared.length === 1 ? '' : 's'}.`, 'ok');
  });
}

async function pasteFromMenu(uid) {
  if (window.isSecureContext && navigator.clipboard && navigator.clipboard.readText) {
    try {
      const text = await navigator.clipboard.readText();
      if (text && text.trim()) { pasteXml(text, uid); return; }
    } catch (_) { /* permission refused — fall through to the dialog */ }
  }
  const xml = await showTextDialog({
    title: 'Paste XML', multiline: true, value: clipboardXml, okLabel: 'Paste',
    label: 'Paste XML here (Ctrl+V), then Ctrl+Enter or Paste',
    placeholder: '<prompt name="…">\n  <location>…</location>\n</prompt>',
    validate: v => { try { parseFragment(v); return null; } catch (e) { return e.message; } },
  });
  if (xml != null) pasteXml(xml, uid);
}

function copyNode(uid, btn, run) {
  const xml = nodeXml(uid, { forCopy: true });
  if (xml == null) return;
  clipboardXml = xml;
  run(btn, copyText(xml), 'Copied ✓');
}

// --- menus -----------------------------------------------------------------

function openNodeMenu(ed, uid, x, y) {
  const path = pathOfUid(uid);
  if (!path) return;
  const node = getAt(roots, path);
  const title = node.tag === 'prompt' ? node.name : `<${node.tag}>`;
  const ro = !!broken;
  const off = isEffectivelyDisabled(roots, path);
  openContextMenu({ title, x, y, build: ({ row, run, dismiss }) => {
    row('Add…', () => { dismiss(); addChild(uid); }, { enabled: !ro && !node.text });
    row('Duplicate', () => { dismiss(); duplicate(uid); }, { enabled: !ro });
    row('Copy', btn => copyNode(uid, btn, run), { enabled: !off });
    row('Cut', btn => {
      const xml = nodeXml(uid);
      clipboardXml = xml;
      btn.disabled = true;
      copyText(xml).then(() => { dismiss(); remove(uid); })
        .catch(() => { btn.textContent = 'Failed'; btn.classList.add('media-menu-fail'); });
    }, { enabled: !ro });
    row('Paste', () => { dismiss(); pasteFromMenu(uid); }, { enabled: !ro });
    const text = off ? '' : joinPromptText(node);
    row('Copy text', btn => run(btn, copyText(text), 'Copied ✓'), { enabled: !!text });
    if (node.tag !== 'prompt') {
      row(node.disabled ? 'Enable' : 'Disable', () => { dismiss(); toggleDisabled(uid); },
          { enabled: !ro });
    }
    row('Rename…', () => { dismiss(); startRename(ed, uid); }, { enabled: !ro });
    const n = countNodes(node);
    let armed = n === 1;
    const del = row('Delete', () => {
      if (!armed) { armed = true; del.textContent = `Confirm delete (${n} nodes)`; del.classList.add('media-menu-fail'); return; }
      dismiss(); remove(uid);
    }, { enabled: !ro });
  } });
}

function openRootMenu(x, y) {
  openContextMenu({ title: 'Prompts', x, y, build: ({ row, run, dismiss }) => {
    row('Add prompt…', () => { dismiss(); addPrompt(); }, { enabled: !broken });
    row('Paste', () => { dismiss(); pasteFromMenu(null); }, { enabled: !broken });
    row('Copy all XML', btn => {
      clipboardXml = serialisePromptXml(roots);
      run(btn, copyText(clipboardXml), 'Copied ✓');
    }, { enabled: !!roots.length });
  } });
}

// --- events ----------------------------------------------------------------

function select(ed, uid) {
  activeEd = ed;
  selectedUid = uid;
  for (const e of liveEditors()) {
    e.treeEl.querySelectorAll('.ptree-row.selected').forEach(r => r.classList.remove('selected'));
    const r = rowFor(e, uid);
    if (r) r.classList.add('selected');
  }
  ed.treeEl.focus({ preventScroll: true });
}

function clearDropMarks() {
  document.querySelectorAll('.ptree-drop-before, .ptree-drop-after, .ptree-drop-inside')
    .forEach(r => r.classList.remove('ptree-drop-before', 'ptree-drop-after', 'ptree-drop-inside'));
}

// Ctrl-drag copies instead of moving. Alt too: that is Option on macOS, where
// Ctrl-click opens the context menu.
const isCopyDrag = e => e.ctrlKey || e.altKey;

// The drop the pointer is over, or null if it would be illegal. Before/after
// that can't work (a <shot> beside a prompt at the top level) falls back to
// dropping inside the row.
function dropTarget(row, clientY) {
  if (dragUid == null) return null;
  const from = pathOfUid(dragUid);
  const over = rowNode(row);
  if (!from || !over) return null;
  const rect = row.getBoundingClientRect();
  const f = (clientY - rect.top) / rect.height;
  const zones = f < 0.25 ? ['before', 'inside'] : f > 0.75 ? ['after', 'inside'] : ['inside'];
  if (over.node.text && zones.length === 1) zones.unshift('after');
  for (const zone of zones) {
    const { parent, index } = dropPlacement(roots, over.path, zone);
    if (!moveError(roots, from, parent)) return { zone, parent, index, from };
  }
  return null;
}

function wireEditor(ed) {
  const tree = ed.treeEl;

  tree.addEventListener('click', e => {
    const row = e.target.closest('.ptree-row');
    if (!row) return;
    const uid = Number(row.dataset.uid);
    if (e.target.dataset.toggle) {
      if (expanded.has(uid)) expanded.delete(uid); else expanded.add(uid);
      selectedUid = uid;
      renderAll();
      tree.focus({ preventScroll: true });
      return;
    }
    select(ed, uid);
  });

  tree.addEventListener('dblclick', e => {
    const row = e.target.closest('.ptree-row');
    if (!row || e.target.dataset.toggle) return;
    const info = rowNode(row);
    if (!info) return;
    if (info.node.children.length) {
      if (expanded.has(info.uid)) expanded.delete(info.uid); else expanded.add(info.uid);
      renderAll();
      setStatus('Text is only allowed on leaf nodes — this one has children.');
      return;
    }
    startTextEdit(ed, info.uid);
  });

  tree.addEventListener('contextmenu', e => {
    if (e.shiftKey || !roots) return;
    activeEd = ed;
    e.preventDefault();
    e.stopPropagation();
    const row = e.target.closest('.ptree-row');
    if (row && !ed.editing) {
      const uid = Number(row.dataset.uid);
      select(ed, uid);
      openNodeMenu(ed, uid, e.clientX, e.clientY);
    } else if (!row) {
      openRootMenu(e.clientX, e.clientY);
    }
  });

  tree.addEventListener('keydown', e => {
    if (ed.editing || selectedUid == null || broken) return;
    if (e.key === 'Delete') { e.preventDefault(); remove(selectedUid); }
    else if (e.key === 'F2') { e.preventDefault(); startRename(ed, selectedUid); }
    else if (e.key === 'Enter') { e.preventDefault(); startTextEdit(ed, selectedUid); }
  });

  tree.addEventListener('dragstart', e => {
    const row = e.target.closest && e.target.closest('.ptree-row');
    const info = row && rowNode(row);
    if (!info || ed.editing || broken) { e.preventDefault(); return; }
    dragUid = info.uid;
    e.dataTransfer.setData(NODE_DND_TYPE, String(info.uid));
    // Dropped on the chat input (or any text box) this is the node's prompt text.
    e.dataTransfer.setData('text/plain',
      isEffectivelyDisabled(roots, info.path) ? '' : joinPromptText(info.node));
    e.dataTransfer.effectAllowed = 'copyMove';
  });
  tree.addEventListener('dragover', e => {
    const row = e.target.closest('.ptree-row');
    clearDropMarks();
    if (!row) return;
    const t = dropTarget(row, e.clientY);
    if (!t) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = isCopyDrag(e) ? 'copy' : 'move';
    row.classList.add(`ptree-drop-${t.zone}`);
  });
  tree.addEventListener('dragleave', e => {
    if (!tree.contains(e.relatedTarget)) clearDropMarks();
  });
  tree.addEventListener('drop', e => {
    const row = e.target.closest('.ptree-row');
    const t = row && dropTarget(row, e.clientY);
    clearDropMarks();
    if (!t) return;
    e.preventDefault();
    const target = t.parent.length ? getAt(roots, t.parent) : null;
    if (target) expanded.add(target.uid);
    attempt(() => {
      const op = isCopyDrag(e) ? copyNodeTo : moveNode;
      const { roots: out, path } = op(roots, t.from, t.parent, t.index);
      commit(out, { select: path });
    });
  });
  tree.addEventListener('dragend', () => { dragUid = null; clearDropMarks(); });
}

// Clipboard keys work from the paste/copy/cut events, which need no secure
// context. They fire on the focused element, so one document listener checks
// whether a tree has focus.
function focusedEditor() {
  const a = document.activeElement;
  for (const ed of liveEditors()) if (a === ed.treeEl) return ed;
  return null;
}

let docListeners = false;
function installDocListeners() {
  if (docListeners) return;
  docListeners = true;
  const onCopy = cut => e => {
    const ed = focusedEditor();
    if (!ed || ed.editing || selectedUid == null) return;
    const xml = nodeXml(selectedUid, { forCopy: !cut });
    if (xml == null) { e.preventDefault(); setStatus('That node is disabled — nothing to copy.'); return; }
    e.preventDefault();
    e.clipboardData.setData('text/plain', xml);
    clipboardXml = xml;
    if (cut && !broken) remove(selectedUid);
    else setStatus('Copied XML ✓', 'ok');
  };
  document.addEventListener('copy', onCopy(false));
  document.addEventListener('cut', onCopy(true));
  document.addEventListener('paste', e => {
    const ed = focusedEditor();
    if (!ed || ed.editing || broken) return;
    const text = e.clipboardData && e.clipboardData.getData('text/plain');
    if (!text || !text.trim()) return;
    e.preventDefault();
    pasteXml(text, selectedUid);
  });
}

// --- entry point -----------------------------------------------------------

export function renderPromptsEditor() {
  installDocListeners();
  const bubble = addMessage('bot', '');
  clearBubble(bubble);
  const wrap = document.createElement('div');
  wrap.className = 'ptree-wrap';
  wrap.innerHTML = `
    <div class="ptree-head">
      <strong>Prompts</strong>
      <button class="ptree-btn" data-act="new">+ New prompt</button>
      <button class="ptree-btn" data-act="paste">Paste XML</button>
      <span class="ptree-hint">Right-click for options · double-click to edit text · drag to move, Ctrl-drag to copy</span>
    </div>
    <div class="ptree" tabindex="0"><div class="ptree-empty">Loading…</div></div>
    <div class="ptree-status"></div>`;
  bubble.insertBefore(wrap, bubble.firstChild);
  const ed = {
    bubble,
    treeEl: wrap.querySelector('.ptree'),
    statusEl: wrap.querySelector('.ptree-status'),
    editing: false,
    dirty: false,
  };
  editors.add(ed);
  wrap.querySelector('[data-act="new"]').addEventListener('click', () => { if (roots && !broken) addPrompt(); });
  wrap.querySelector('[data-act="paste"]').addEventListener('click', () => {
    if (roots && !broken) pasteFromMenu(selectedUid);
  });
  wrap.querySelector('.ptree-head').addEventListener('contextmenu', e => {
    if (e.shiftKey || !roots) return;
    e.preventDefault();
    openRootMenu(e.clientX, e.clientY);
  });
  wireEditor(ed);
  load()
    .then(() => { setStatus(''); renderTree(ed); scrollBottom(); })
    .catch(err => {
      ed.treeEl.innerHTML = `<div class="ptree-empty" style="color:var(--danger)">` +
                            `⚠ Could not load prompts: ${escapeHtml(err.message)}</div>`;
    });
  scrollBottom();
}
