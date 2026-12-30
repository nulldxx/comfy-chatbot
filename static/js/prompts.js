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
import { addMessage, scrollBottom, clearBubble, sendBtn } from './dom.js';
import { state } from './state.js';
import { copyText, openContextMenu } from './mediamenu.js';
import {
  parsePromptDocument, parseFragment, serialisePromptXml, serialiseNode, joinPromptText,
  normaliseTagName, insertAt, removeNodes, moveNodes, moveError, duplicateAt, setTextAt,
  renameAt, prepareForTarget, countNodes, getAt, dropPlacement, setDisabledAt,
  isEffectivelyDisabled, copyNodesTo, isEnum, enumInfo, enumError, referenceEnum, setEnumPick,
  resolveNode, countReferences, offersSequence, sequenceCommandLine,
  outermostPaths,
} from './prompt_tree.js';
import { api, ApiError, isStorageLocked } from './api.js';

const NODE_DND_TYPE = 'application/x-comfy-prompt-node';
const SAVE_DEBOUNCE_MS = 400;
const RETRY_MS = 1500;
const MAX_LOAD_RETRIES = 400;
const RIGHT_DRAG_PX = 5;
const OPTION_LABEL_MAX = 80;

let roots = null;          // the shared tree, or null until loaded
let revision = null;       // server revision `roots` was last in step with
let broken = null;         // a load error that makes saving unsafe
let loading = null;        // in-flight load promise
let nextUid = 1;
const expanded = new Set();  // uids
const selectedUids = new Set();
let selectedUid = null;    // the one last clicked: where Paste, F2 and Enter act
let clipboardXml = '';     // last Copy/Cut, for the paste dialog
let dragUids = [];
let rightPress = null;     // a held right button: { ed, uid, uids, x, y, dragging, cancelled }
let swallowMenuUntil = 0;  // ignore the contextmenu that trails a right mouseup
let saveNotice = '';       // appended to the next "Saved" status
let runCommand = null;     // the slash command dispatcher, from renderPromptsEditor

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

// --- selection ---------------------------------------------------------------

function setSelection(uids, primary = uids[uids.length - 1] ?? null) {
  selectedUids.clear();
  uids.forEach(u => selectedUids.add(u));
  selectedUid = primary;
}

// Forget selected nodes that are no longer in the tree.
function pruneSelection() {
  const live = [...selectedUids].filter(u => pathOfUid(u));
  setSelection(live, live.includes(selectedUid) ? selectedUid : undefined);
}

// What an action on row `uid` applies to: the selection if the row is in it.
const groupOf = uid => (selectedUids.has(uid) ? [...selectedUids] : [uid]);

const pathsOf = uids => uids.map(u => pathOfUid(u)).filter(Boolean);

// Expand or collapse. Selected nodes that this hides give way to the branch, so
// that nothing out of sight is acted on.
function toggleExpanded(uid) {
  if (!expanded.delete(uid)) { expanded.add(uid); return; }
  const path = pathOfUid(uid);
  const visible = [...selectedUids].filter(u => {
    const p = pathOfUid(u);
    return p && (p.length <= path.length || path.some((v, k) => p[k] !== v));
  });
  if (visible.length === selectedUids.size) return;
  setSelection([...new Set([...visible, uid])], visible.includes(selectedUid) ? selectedUid : uid);
}

// Apply a new tree: redraw everything and schedule a save. `select` lists paths
// in the new tree; their ancestors are expanded so they are visible.
function commit(newRoots, { select = null, edit = false } = {}) {
  roots = newRoots;
  ensureUids(roots);
  if (select) {
    select.forEach(p => expandPath(p.slice(0, -1)));
    const uids = select.map(p => getAt(roots, p).uid);
    setSelection(uids, uids[0]);
  } else {
    pruneSelection();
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
      if (saveAgain) {
        setStatus('Saving…', 'ok');
      } else if (saveNotice) {
        setStatus(`Saved ✓ — ${saveNotice}`);
        saveNotice = '';
      } else {
        setStatus('Saved ✓', 'ok');
      }
    } catch (e) {
      // Saved elsewhere first: the server's copy, sent with the 409, wins.
      if (e.status !== 409) throw e;
      roots = parsePromptDocument(e.data.xml);
      revision = e.data.revision;
      ensureUids(roots);
      pruneSelection();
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
                  (selectedUids.has(node.uid) ? ' selected' : '');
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

  if (isEnum(node)) {
    renderEnumValue(row, node);
  } else if (node.children.length) {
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

// joinPromptText for display: never throws.
function safeText(node) {
  try { return joinPromptText(node, roots); } catch (_) { return ''; }
}

function optionLabel(child, mixedTags) {
  let text = isEnum(child) ? '⛓ another enum' : '';
  text = safeText({ ...child, disabled: false }) || text;
  if (mixedTags && text) text = `${child.tag}: ${text}`;
  text = text || child.tag;
  if (text.length > OPTION_LABEL_MAX) text = text.slice(0, OPTION_LABEL_MAX - 1) + '…';
  return child.disabled ? `${text} (disabled)` : text;
}

function describeNode(node) {
  return node.tag === 'prompt' ? `"${node.name}"` : `<${node.tag}>`;
}

// The ⛓ marker, combo box and any warning of an enum reference row.
function renderEnumValue(row, node) {
  const { source, picked, problem } = enumInfo(roots, node);
  const add = (cls, text) => {
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = text;
    row.appendChild(span);
  };
  add('ptree-link', '⛓');
  if (!source) {
    add('ptree-enum-warn', '⚠ the node this chose from is missing');
    return;
  }
  const top = getAt(roots, source.path.slice(0, 1));
  const from = source.path.length > 1 ? `${describeNode(source.node)} in "${top.name}"`
                                      : describeNode(source.node);
  if (!node.disabled) row.title = `Chooses from ${from}`;

  const select = document.createElement('select');
  select.className = 'ptree-enum';
  const options = source.node.children;
  const mixed = new Set(options.map(c => c.tag)).size > 1;
  if (!picked) select.add(new Option('choose a value…', '', true, true));
  options.forEach((child, k) => {
    const option = new Option(optionLabel(child, mixed), String(k), false, child === picked);
    option.disabled = !!child.disabled && child !== picked;
    select.add(option);
  });
  // The row must not select, drag or take keys while the combo box is in use.
  select.addEventListener('mousedown', e => {
    if (e.button !== 0) return;
    e.stopPropagation();
    row.draggable = false;
  });
  ['click', 'dblclick', 'keydown'].forEach(t => select.addEventListener(t, e => e.stopPropagation()));
  select.addEventListener('blur', () => { row.draggable = true; });
  select.addEventListener('change', () => pickEnum(Number(row.dataset.uid), select.value, row));
  row.appendChild(select);

  if (!options.length) add('ptree-enum-warn', `⚠ ${from} has no child nodes`);
  else if (problem === 'pick') add('ptree-enum-warn', '⚠ the chosen node is missing');
  else if (problem === 'cycle') add('ptree-enum-warn', '⚠ this choice contains itself');
}

function pickEnum(uid, value, row) {
  const path = pathOfUid(uid);
  if (!path || broken || value === '') return;
  const ed = [...liveEditors()].find(e => e.treeEl.contains(row));
  setSelection([uid]);
  if (ed) activeEd = ed;
  attempt(() => {
    commit(setEnumPick(roots, path, Number(value)));
    // The redraw replaced the combo box; keep the keyboard on it.
    if (ed) rowFor(ed, uid)?.querySelector('.ptree-enum')?.focus({ preventScroll: true });
  });
}

function goToSource(ed, uid) {
  const path = pathOfUid(uid);
  const source = path && enumInfo(roots, getAt(roots, path)).source;
  if (!source) return;
  expandPath(source.path.slice(0, -1));
  setSelection([source.node.uid]);
  renderAll();
  rowFor(ed, selectedUid)?.scrollIntoView({ block: 'nearest' });
  ed.treeEl.focus({ preventScroll: true });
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
  if (isEnum(node)) return;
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
    commit(insertAt(roots, [], roots.length, [node]), { select: [[roots.length]] });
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
           { select: [[...p, parent.children.length]], edit: true });
  });
}

function duplicate(uid) {
  const path = pathOfUid(uid);
  if (!path) return;
  attempt(() => {
    const { roots: out, path: p } = duplicateAt(roots, path);
    commit(out, { select: [p] });
  });
}

// The nodes as XML, one after another. `forCopy` gives them as they read (disabled
// nodes out, enums replaced by their pick); null if there is nothing to copy. Cut
// stays lossless.
function nodesXml(uids, { forCopy = false } = {}) {
  const paths = outermostPaths(pathsOf(uids));
  try {
    const nodes = paths.map(path => {
      const node = getAt(roots, path);
      if (!forCopy) return node;
      return isEffectivelyDisabled(roots, path) ? null : resolveNode(roots, node);
    }).filter(Boolean);
    return nodes.length ? nodes.map(n => serialiseNode(n)).join('\n') : null;
  } catch (e) {
    setStatus(e.message, 'error');
    return null;
  }
}

// The nodes' prompt text, as Copy text and the chat box get it.
function nodesText(uids) {
  return outermostPaths(pathsOf(uids))
    .filter(path => !isEffectivelyDisabled(roots, path))
    .map(path => safeText(getAt(roots, path)))
    .filter(Boolean).join(' ');
}

// The paths among `uids` that can be disabled, and whether any is still enabled.
function disableTargets(uids) {
  const paths = pathsOf(uids).filter(p => p.length > 1);
  return { paths, anyEnabled: paths.some(p => !getAt(roots, p).disabled) };
}

// Disable the nodes, or enable them if all are disabled already.
function toggleDisabled(uids) {
  const { paths, anyEnabled } = disableTargets(uids);
  // With only top-level prompts, let setDisabledAt say why not.
  attempt(() => commit(setDisabledAt(roots, paths.length ? paths : pathsOf(uids), anyEnabled)));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function remove(uids) {
  const paths = outermostPaths(pathsOf(uids));
  if (!paths.length) return;
  const refs = countReferences(roots, paths.map(p => getAt(roots, p)));
  attempt(() => {
    commit(removeNodes(roots, paths));
    if (refs) saveNotice = `${plural(refs, 'enum')} pointed at what was removed (marked ⚠).`;
  });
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
      if (target.text || isEnum(target)) {
        // Onto a text leaf or enum: land after it as a sibling rather than be refused.
        parent = path.slice(0, -1);
        index = path[path.length - 1] + 1;
      } else {
        parent = path;
        index = target.children.length;
      }
    }
    const prepared = prepareForTarget(roots, nodes, parent);
    if (parent.length) expanded.add(getAt(roots, parent).uid);
    commit(insertAt(roots, parent, index, prepared), {
      select: prepared.map((_, k) => [...parent, index + k]),
    });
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

function copyNodes(uids, btn, run) {
  const xml = nodesXml(uids, { forCopy: true });
  if (xml == null) return;
  clipboardXml = xml;
  run(btn, copyText(xml), 'Copied ✓');
}

// Run `/sequence <xml>` (or /video-sequence) as if it had been typed.
function runAsCommand(uid, command) {
  const path = pathOfUid(uid);
  if (!path || sendBtn.disabled) return;
  attempt(() => {
    const line = sequenceCommandLine(roots, getAt(roots, path), command);
    if (state.history[0] !== line) state.history.unshift(line);
    state.historyIdx = -1;
    runCommand(line);
  });
}

// --- menus -----------------------------------------------------------------

function cutRow({ row, dismiss }, uids) {
  row('Cut', btn => {
    const xml = nodesXml(uids);
    if (xml == null) return;
    clipboardXml = xml;
    btn.disabled = true;
    copyText(xml).then(() => { dismiss(); remove(uids); })
      .catch(() => { btn.textContent = 'Failed'; btn.classList.add('media-menu-fail'); });
  }, { enabled: !broken });
}

// Asks for a second click, unless it is one childless node that nothing points at.
function deleteRow({ row, dismiss }, uids) {
  const nodes = outermostPaths(pathsOf(uids)).map(p => getAt(roots, p));
  const n = nodes.reduce((sum, node) => sum + countNodes(node), 0);
  const refs = countReferences(roots, nodes);
  let armed = n === 1 && !refs;
  const del = row('Delete', () => {
    if (!armed) {
      armed = true;
      const used = refs ? `, used by ${plural(refs, 'enum')}` : '';
      del.textContent = `Confirm delete (${plural(n, 'node')}${used})`;
      del.classList.add('media-menu-fail');
      return;
    }
    dismiss(); remove(uids);
  }, { enabled: !broken });
}

// The menu for a right-click on row `uid`, which is already selected.
function openRowMenu(ed, uid, x, y) {
  const uids = groupOf(uid);
  if (uids.length > 1) openGroupMenu(uids, x, y);
  else openNodeMenu(ed, uid, x, y);
}

function openGroupMenu(uids, x, y) {
  openContextMenu({ title: plural(uids.length, 'node'), x, y, build: menu => {
    const { row, run, dismiss } = menu;
    const text = nodesText(uids);
    const { paths, anyEnabled } = disableTargets(uids);
    row('Copy', btn => copyNodes(uids, btn, run),
        { enabled: pathsOf(uids).some(p => !isEffectivelyDisabled(roots, p)) });
    cutRow(menu, uids);
    row('Copy text', btn => run(btn, copyText(text), 'Copied ✓'), { enabled: !!text });
    row(anyEnabled || !paths.length ? 'Disable' : 'Enable', () => { dismiss(); toggleDisabled(uids); },
        { enabled: !broken && !!paths.length });
    deleteRow(menu, uids);
  } });
}

function openNodeMenu(ed, uid, x, y) {
  const path = pathOfUid(uid);
  if (!path) return;
  const node = getAt(roots, path);
  const title = node.tag === 'prompt' ? node.name : `<${node.tag}>`;
  const ro = !!broken;
  const off = isEffectivelyDisabled(roots, path);
  openContextMenu({ title, x, y, build: menu => {
    const { row, run, dismiss } = menu;
    if (offersSequence(node)) {
      const enabled = !broken && !sendBtn.disabled;
      row('Sequence', () => { dismiss(); runAsCommand(uid, '/sequence'); }, { enabled });
      row('Video Sequence', () => { dismiss(); runAsCommand(uid, '/video-sequence'); }, { enabled });
    }
    row('Add…', () => { dismiss(); addChild(uid); }, { enabled: !ro && !node.text && !isEnum(node) });
    if (isEnum(node)) {
      row('Go to source', () => { dismiss(); goToSource(ed, uid); },
          { enabled: !!enumInfo(roots, node).source });
    }
    row('Duplicate', () => { dismiss(); duplicate(uid); }, { enabled: !ro });
    const text = off ? '' : safeText(node);
    let empty = off;
    try { empty = off || !resolveNode(roots, node); } catch (_) { /* Copy reports it */ }
    row('Copy', btn => copyNodes([uid], btn, run), { enabled: !empty });
    cutRow(menu, [uid]);
    row('Paste', () => { dismiss(); pasteFromMenu(uid); }, { enabled: !ro });
    row('Copy text', btn => run(btn, copyText(text), 'Copied ✓'), { enabled: !!text });
    if (node.tag !== 'prompt') {
      row(node.disabled ? 'Enable' : 'Disable', () => { dismiss(); toggleDisabled([uid]); },
          { enabled: !ro });
    }
    row('Rename…', () => { dismiss(); startRename(ed, uid); }, { enabled: !ro });
    deleteRow(menu, [uid]);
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

function select(ed, uids, primary) {
  activeEd = ed;
  setSelection(uids, primary);
  for (const e of liveEditors()) {
    e.treeEl.querySelectorAll('.ptree-row').forEach(r => {
      r.classList.toggle('selected', selectedUids.has(Number(r.dataset.uid)));
    });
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

// The drop of nodes `uids` the pointer is over, or null if `allowed(froms, parent)`
// refuses it. Before/after that can't work (a <shot> beside a prompt at the top
// level) falls back to dropping inside the row.
function dropTarget(row, clientY, uids, allowed) {
  const froms = outermostPaths(pathsOf(uids));
  const over = rowNode(row);
  if (!froms.length || !over) return null;
  const rect = row.getBoundingClientRect();
  const f = (clientY - rect.top) / rect.height;
  const zones = f < 0.25 ? ['before', 'inside'] : f > 0.75 ? ['after', 'inside'] : ['inside'];
  if ((over.node.text || isEnum(over.node)) && zones.length === 1) zones.unshift('after');
  for (const zone of zones) {
    const { parent, index } = dropPlacement(roots, over.path, zone);
    if (allowed(froms, parent)) return { zone, parent, index, froms };
  }
  return null;
}

const canMove = (froms, parent) => !moveError(roots, froms, parent);
const canReference = (froms, parent) => froms.length === 1 && !enumError(roots, froms[0], parent);
const canDropRight = (froms, parent) => canMove(froms, parent) || canReference(froms, parent);

// referenceEnum in the shape applyDrop takes.
function referenceDrop(tree, froms, parent, index) {
  const { roots: out, path } = referenceEnum(tree, froms[0], parent, index);
  return { roots: out, paths: [path] };
}

// Move, copy or reference the nodes at `froms` into `parent` at `index`.
function applyDrop(op, froms, parent, index) {
  if (parent.length) expanded.add(getAt(roots, parent).uid);
  attempt(() => {
    const { roots: out, paths } = op(roots, froms, parent, index);
    commit(out, { select: paths });
  });
}

// --- right-button drag -----------------------------------------------------
//
// HTML5 drag and drop ignores the right button, so it is tracked by hand. The
// browser's contextmenu event comes on mousedown (Linux, macOS) or after mouseup
// (Windows), so both are swallowed and a press that never moved opens the node
// menu from mouseup instead.

function startRightPress(ed, e) {
  if (e.button !== 2 || e.shiftKey || ed.editing || broken || !roots) return;
  const row = e.target.closest('.ptree-row');
  if (!row) return;
  e.preventDefault();
  const uid = Number(row.dataset.uid);
  const uids = groupOf(uid);
  select(ed, uids, uid);
  rightPress = { ed, uid, uids, x: e.clientX, y: e.clientY, dragging: false, cancelled: false };
}

function rightDropAt(x, y, uids) {
  const row = document.elementFromPoint(x, y)?.closest('.ptree-row');
  if (!row || ![...liveEditors()].some(ed => ed.treeEl.contains(row))) return null;
  const t = dropTarget(row, y, uids, canDropRight);
  return t && { ...t, row };
}

function endRightPress() {
  rightPress = null;
  clearDropMarks();
  document.body.classList.remove('ptree-right-dragging');
}

function openDropMenu(uids, t, x, y) {
  // Held as uids: the tree may change while the menu is up.
  const parentUid = t.parent.length ? getAt(roots, t.parent).uid : null;
  const title = t.froms.length > 1 ? plural(t.froms.length, 'node')
                                   : describeNode(getAt(roots, t.froms[0]));
  openContextMenu({ title, x, y, build: ({ row, dismiss }) => {
    const drop = op => () => {
      dismiss();
      const froms = pathsOf(uids);
      const parent = parentUid == null ? [] : pathOfUid(parentUid);
      if (froms.length && parent) applyDrop(op, froms, parent, t.index);
    };
    row('Reference as enum', drop(referenceDrop), { enabled: canReference(t.froms, t.parent) });
    row('Move here', drop(moveNodes), { enabled: canMove(t.froms, t.parent) });
    row('Copy here', drop(copyNodesTo), { enabled: canMove(t.froms, t.parent) });
    row('Cancel', dismiss);
  } });
}

function installRightDragListeners() {
  document.addEventListener('mousemove', e => {
    const p = rightPress;
    if (!p || p.cancelled) return;
    if (!(e.buttons & 2)) { endRightPress(); return; }   // released out of sight
    if (!p.dragging && Math.hypot(e.clientX - p.x, e.clientY - p.y) < RIGHT_DRAG_PX) return;
    p.dragging = true;
    document.body.classList.add('ptree-right-dragging');
    clearDropMarks();
    const t = rightDropAt(e.clientX, e.clientY, p.uids);
    if (t) t.row.classList.add(`ptree-drop-${t.zone}`);
  });
  document.addEventListener('mouseup', e => {
    const p = rightPress;
    if (!p || e.button !== 2) return;
    endRightPress();
    swallowMenuUntil = Date.now() + 300;
    if (p.cancelled) return;
    if (!p.dragging) { openRowMenu(p.ed, p.uid, e.clientX, e.clientY); return; }
    const t = rightDropAt(e.clientX, e.clientY, p.uids);
    if (t) openDropMenu(p.uids, t, e.clientX, e.clientY);
  });
  document.addEventListener('contextmenu', e => {
    if (!rightPress && Date.now() >= swallowMenuUntil) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !rightPress) return;
    e.preventDefault();
    rightPress.cancelled = true;
    clearDropMarks();
    document.body.classList.remove('ptree-right-dragging');
  }, true);
  window.addEventListener('blur', () => { if (rightPress) endRightPress(); });
}

// Drag a label instead of the one row the browser would show.
function setDragBadge(dataTransfer, text) {
  const badge = document.createElement('div');
  badge.className = 'ptree-drag-badge';
  badge.textContent = text;
  document.body.appendChild(badge);
  dataTransfer.setDragImage(badge, -12, -4);
  setTimeout(() => badge.remove(), 0);   // the browser has its picture by then
}

function wireEditor(ed) {
  const tree = ed.treeEl;

  tree.addEventListener('mousedown', e => {
    const row = e.target.closest('.ptree-row');
    if (row && e.button === 0 && !ed.editing) row.draggable = true;
    startRightPress(ed, e);
  });

  tree.addEventListener('click', e => {
    const row = e.target.closest('.ptree-row');
    if (!row) return;
    const uid = Number(row.dataset.uid);
    if (e.target.dataset.toggle) {
      if (selectedUids.size < 2) setSelection([uid]);
      toggleExpanded(uid);
      renderAll();
      tree.focus({ preventScroll: true });
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const uids = selectedUids.has(uid) ? [...selectedUids].filter(u => u !== uid)
                                         : [...selectedUids, uid];
      select(ed, uids);
    } else {
      select(ed, [uid]);
    }
  });

  tree.addEventListener('dblclick', e => {
    const row = e.target.closest('.ptree-row');
    if (!row || e.target.dataset.toggle || e.ctrlKey || e.metaKey) return;
    const info = rowNode(row);
    if (!info) return;
    if (isEnum(info.node)) return;
    if (info.node.children.length) {
      toggleExpanded(info.uid);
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
      select(ed, groupOf(uid), uid);
      openRowMenu(ed, uid, e.clientX, e.clientY);
    } else if (!row) {
      openRootMenu(e.clientX, e.clientY);
    }
  });

  tree.addEventListener('keydown', e => {
    if (ed.editing || selectedUid == null || broken) return;
    const single = selectedUids.size === 1;
    if (e.key === 'Delete') { e.preventDefault(); remove([...selectedUids]); }
    else if (e.key === 'F2') { e.preventDefault(); if (single) startRename(ed, selectedUid); }
    else if (e.key === 'Enter') { e.preventDefault(); if (single) startTextEdit(ed, selectedUid); }
    else if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();   // or the page scrolls
      if (!e.repeat) toggleDisabled([...selectedUids]);
    }
  });

  tree.addEventListener('dragstart', e => {
    const row = e.target.closest && e.target.closest('.ptree-row');
    const info = row && rowNode(row);
    if (!info || ed.editing || broken) { e.preventDefault(); return; }
    dragUids = groupOf(info.uid);
    e.dataTransfer.setData(NODE_DND_TYPE, String(info.uid));
    // Dropped on the chat input (or any text box) this is the nodes' prompt text.
    e.dataTransfer.setData('text/plain', nodesText(dragUids));
    if (dragUids.length > 1) setDragBadge(e.dataTransfer, plural(dragUids.length, 'node'));
    e.dataTransfer.effectAllowed = 'copyMove';
  });
  tree.addEventListener('dragover', e => {
    const row = e.target.closest('.ptree-row');
    clearDropMarks();
    if (!row) return;
    const t = dropTarget(row, e.clientY, dragUids, canMove);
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
    const t = row && dropTarget(row, e.clientY, dragUids, canMove);
    clearDropMarks();
    if (!t) return;
    e.preventDefault();
    applyDrop(isCopyDrag(e) ? copyNodesTo : moveNodes, t.froms, t.parent, t.index);
  });
  tree.addEventListener('dragend', () => { dragUids = []; clearDropMarks(); });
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
  installRightDragListeners();
  const onCopy = cut => e => {
    const ed = focusedEditor();
    if (!ed || ed.editing || selectedUid == null) return;
    const xml = nodesXml([...selectedUids], { forCopy: !cut });
    if (xml == null) {
      e.preventDefault();
      setStatus('Nothing to copy — what is selected is disabled, or its enum link is broken.');
      return;
    }
    e.preventDefault();
    e.clipboardData.setData('text/plain', xml);
    clipboardXml = xml;
    if (cut && !broken) remove([...selectedUids]);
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

export function renderPromptsEditor(dispatch) {
  runCommand = dispatch;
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
      <span class="ptree-hint">Right-click for options · double-click to edit text · Ctrl-click to select several · drag to move, Ctrl-drag to copy, right-drag for enum</span>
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
