// Pure, DOM-free model for the /prompts tree editor (prompts.js). Unit-tested in
// tests/js/prompt_tree.test.js.
//
// A prompt database is XML:
//
//   <prompts>
//     <prompt name="A house in wales">
//       <location>A welsh valley with a stormy sky</location>
//       <shots><shot>A view of a cottage</shot></shots>
//     </prompt>
//   </prompts>
//
// In memory each element is a node
// `{ tag, name?, disabled?, id?, enum?, pick?, text, children }`.
// `name` only on <prompt>; `disabled: true` (stored as disabled="true") only below
// the top level — a disabled node is kept but left out of Copy and Copy text. The
// rules (mirrored server-side in prompt_store.py — change them together): top level
// is all <prompt name="…">, `prompt` appears nowhere else, tag names are XML names,
// and text only on leaves.
//
// Enum references (a library, ADR/prompt-tree-enum-references.md): a node with
// `enum="<id>"` is a live link to the node with that `id`, and `pick="<id>"` names
// the chosen child of it. Such a node has no text or children of its own. Ids are
// unique in the document and only assigned when something needs to point at a
// node. A dangling `enum`/`pick` is legal: it just resolves to nothing.
//
// The XML parser is hand-written because Jest runs in node with no DOMParser, and
// the format is a small subset anyway (no namespaces, no DTDs).

export const TAG_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
export const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const LINK_ATTRS = ['id', 'enum', 'pick'];
// Most nodes one resolve may visit: nested enums can multiply.
const RESOLVE_BUDGET = 20000;

export const isEnum = node => node.enum !== undefined;

function copyAttrs(from, to) {
  if (from.name !== undefined) to.name = from.name;
  if (from.disabled) to.disabled = true;
  for (const a of LINK_ATTRS) if (from[a] !== undefined) to[a] = from[a];
  return to;
}

// --- parsing ---------------------------------------------------------------

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(s, at) {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);|&/g, (_m, ent) => {
    if (!ent) throw new Error(`Bare '&' in text near position ${at} (write &amp;amp;)`);
    if (ent[0] === '#') {
      const code = ent[1] === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      try { return String.fromCodePoint(code); } catch (_) {
        throw new Error(`Bad character reference &${ent}; near position ${at}`);
      }
    }
    if (!(ent in ENTITIES)) throw new Error(`Unknown entity &${ent}; near position ${at}`);
    return ENTITIES[ent];
  });
}

// Parse a document or a fragment into raw elements
// `{ tag, attrs, text, children }`. Several top-level elements are allowed (a
// pasted fragment); non-whitespace text outside any element is an error.
export function parseXml(src) {
  if (typeof src !== 'string') throw new Error('XML must be a string');
  let i = 0;
  const n = src.length;
  const fail = msg => { throw new Error(`${msg} at position ${i}`); };
  const nameRe = /[A-Za-z_][A-Za-z0-9_.:-]*/y;

  function readName() {
    nameRe.lastIndex = i;
    const m = nameRe.exec(src);
    if (!m) fail('Expected a tag name');
    i += m[0].length;
    return m[0];
  }
  function skipWs() { while (i < n && /\s/.test(src[i])) i++; }

  // Handles <?…?>, <!--…-->, <![CDATA[…]]> and refuses <!DOCTYPE. Returns
  // CDATA text, '' for skipped markup, or null if not at special markup.
  function special() {
    if (src.startsWith('<?', i)) {
      const end = src.indexOf('?>', i);
      if (end < 0) fail('Unterminated <?');
      i = end + 2; return '';
    }
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end < 0) fail('Unterminated comment');
      i = end + 3; return '';
    }
    if (src.startsWith('<![CDATA[', i)) {
      const end = src.indexOf(']]>', i + 9);
      if (end < 0) fail('Unterminated CDATA');
      const t = src.slice(i + 9, end);
      i = end + 3; return t;
    }
    if (src.startsWith('<!', i)) fail('DOCTYPE/ENTITY declarations are not allowed');
    return null;
  }

  function readElement() {
    i++; // '<'
    const tag = readName();
    const attrs = {};
    for (;;) {
      skipWs();
      if (src.startsWith('/>', i)) { i += 2; return { tag, attrs, text: '', children: [] }; }
      if (src[i] === '>') { i++; break; }
      if (i >= n) fail(`Unterminated <${tag}>`);
      const an = readName();
      skipWs();
      if (src[i] !== '=') fail(`Expected = after attribute ${an}`);
      i++; skipWs();
      const q = src[i];
      if (q !== '"' && q !== "'") fail(`Expected a quoted value for ${an}`);
      const end = src.indexOf(q, i + 1);
      if (end < 0) fail(`Unterminated value for ${an}`);
      const raw = src.slice(i + 1, end);
      if (raw.includes('<')) fail(`'<' in the value of ${an}`);
      if (an in attrs) fail(`Duplicate attribute ${an}`);
      attrs[an] = decodeEntities(raw, i);
      i = end + 1;
    }
    let text = '';
    const children = [];
    for (;;) {
      if (i >= n) fail(`Missing </${tag}>`);
      if (src.startsWith('</', i)) {
        i += 2;
        const close = readName();
        if (close !== tag) fail(`Expected </${tag}> but found </${close}>`);
        skipWs();
        if (src[i] !== '>') fail(`Expected > to close </${tag}`);
        i++;
        return { tag, attrs, text, children };
      }
      if (src[i] === '<') {
        const sp = special();
        if (sp !== null) { text += sp; continue; }
        children.push(readElement());
        continue;
      }
      const next = src.indexOf('<', i);
      const end = next < 0 ? n : next;
      const raw = src.slice(i, end);
      if (raw.includes('>') && /\]\]>/.test(raw)) fail("']]>' in text");
      text += decodeEntities(raw, i);
      i = end;
    }
  }

  const out = [];
  for (;;) {
    skipWs();
    if (i >= n) break;
    if (src[i] !== '<') fail('Text outside any element');
    const sp = special();
    if (sp !== null) {
      if (sp.trim()) fail('Text outside any element');
      continue;
    }
    if (src.startsWith('</', i)) fail('Unexpected closing tag');
    out.push(readElement());
  }
  return out;
}

// Raw element → model node. Drops every attribute except <prompt name>, id,
// enum, pick and disabled="true", and trims text (pretty-printed XML indents it).
function toNode(raw) {
  const node = { tag: raw.tag, text: raw.text.trim(), children: raw.children.map(toNode) };
  if (raw.tag === 'prompt') node.name = (raw.attrs.name || '').trim();
  if (raw.attrs.disabled === 'true' && raw.tag !== 'prompt') node.disabled = true;
  for (const a of LINK_ATTRS) {
    if (a in raw.attrs && (a === 'id' || raw.tag !== 'prompt')) node[a] = raw.attrs[a];
  }
  return node;
}

// Parse a whole stored document: exactly one <prompts> root. Returns its
// validated children (the prompt list).
export function parsePromptDocument(src) {
  const els = parseXml(src);
  if (els.length !== 1 || els[0].tag !== 'prompts') {
    throw new Error('The document root must be a single <prompts> element');
  }
  const root = toNode(els[0]);
  if (root.text) throw new Error('<prompts> may only contain <prompt> nodes');
  validateTree(root.children);
  const seen = new Set();
  walkNodes(root.children, n => {
    if (n.id === undefined) return;
    if (seen.has(n.id)) throw new Error(`Duplicate id "${n.id}"`);
    seen.add(n.id);
  });
  return root.children;
}

// Parse pasted XML: any number of sibling elements, unvalidated (placement
// decides what is legal — see prepareForTarget).
export function parseFragment(src) {
  const els = parseXml(src);
  if (!els.length) throw new Error('Nothing to paste: no XML elements found');
  return els.map(toNode);
}

// --- validation ------------------------------------------------------------

function checkNode(node, depth, where) {
  if (!TAG_RE.test(node.tag)) throw new Error(`Invalid tag name <${node.tag}> ${where}`);
  if (depth === 0) {
    if (node.tag !== 'prompt') {
      throw new Error(`Top-level nodes must be <prompt name="…">, found <${node.tag}>`);
    }
    if (!node.name) throw new Error('Every <prompt> needs a name');
    if (node.disabled) throw new Error(`A top-level <prompt> can't be disabled ("${node.name}")`);
    where = `in "${node.name}"`;
  } else if (node.tag === 'prompt') {
    throw new Error(`<prompt> is only allowed at the top level (${where})`);
  }
  if (node.children.length && node.text) {
    throw new Error(`<${node.tag}> ${where} has both text and child nodes; ` +
                    'text is only allowed on leaf nodes');
  }
  for (const a of LINK_ATTRS) {
    if (node[a] !== undefined && !ID_RE.test(node[a])) {
      throw new Error(`Bad ${a}="${node[a]}" on <${node.tag}> ${where}`);
    }
  }
  if (node.pick !== undefined && !isEnum(node)) {
    throw new Error(`<${node.tag}> ${where} has pick without enum`);
  }
  if (isEnum(node)) {
    if (depth === 0) throw new Error(`A top-level <prompt> can't be an enum ${where}`);
    if (node.text || node.children.length) {
      throw new Error(`<${node.tag}> ${where} is an enum reference, so it can't have ` +
                      'text or child nodes');
    }
  }
  node.children.forEach(c => checkNode(c, depth + 1, where));
}

// Throws on the first rule violation. `depth` is the depth of `nodes` (0 = top).
export function validateTree(nodes, depth = 0) {
  nodes.forEach(n => checkNode(n, depth, ''));
}

// --- serialising -----------------------------------------------------------

const escText = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = s => escText(s).replace(/"/g, '&quot;');

// `omitDisabled` leaves disabled descendants out (Copy); the node itself is
// always written. Without it the output is lossless (saving, Cut). `rawText`
// leaves text unescaped, for XML that a model reads rather than a parser.
export function serialiseNode(node, indent = '', { omitDisabled = false, rawText = false } = {}) {
  let open = node.tag === 'prompt' ? `<prompt name="${escAttr(node.name || '')}"` : `<${node.tag}`;
  if (node.disabled && !omitDisabled) open += ' disabled="true"';
  for (const a of LINK_ATTRS) {
    if (node[a] !== undefined) open += ` ${a}="${escAttr(node[a])}"`;
  }
  const kids = omitDisabled ? node.children.filter(c => !c.disabled) : node.children;
  if (kids.length) {
    const inner = kids.map(c => serialiseNode(c, indent + '  ', { omitDisabled, rawText })).join('\n');
    return `${indent}${open}>\n${inner}\n${indent}</${node.tag}>`;
  }
  if (!node.text) return `${indent}${open} />`;
  return `${indent}${open}>${rawText ? node.text : escText(node.text)}</${node.tag}>`;
}

export function serialisePromptXml(roots) {
  if (!roots.length) return '<prompts />\n';
  return '<prompts>\n' + roots.map(r => serialiseNode(r, '  ')).join('\n') + '\n</prompts>\n';
}

// --- ids and enum references ----------------------------------------------

function walkNodes(list, fn) {
  for (const n of list) { fn(n); walkNodes(n.children, fn); }
}

function collectIds(list) {
  const ids = new Set();
  walkNodes(list, n => { if (n.id !== undefined) ids.add(n.id); });
  return ids;
}

function newId(taken) {
  let id;
  do { id = Math.random().toString(16).slice(2, 10); } while (!id || taken.has(id));
  taken.add(id);
  return id;
}

// `{ node, path }` of the node with `id`, or null.
export function findById(roots, id, prefix = []) {
  for (let k = 0; k < roots.length; k++) {
    if (roots[k].id === id) return { node: roots[k], path: [...prefix, k] };
    const found = findById(roots[k].children, id, [...prefix, k]);
    if (found) return found;
  }
  return null;
}

function pickedChild(roots, node) {
  const source = findById(roots, node.enum);
  return source?.node.children.find(c => c.id !== undefined && c.id === node.pick) || null;
}

// Does expanding `from` reach `target` again through the picked values?
function reaches(roots, from, target, seen = new Set()) {
  if (from === target) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  if (isEnum(from)) {
    const picked = pickedChild(roots, from);
    return !!picked && reaches(roots, picked, target, seen);
  }
  return from.children.some(c => reaches(roots, c, target, seen));
}

// What an enum node points at: `{ source, picked, problem }`, where `source` is
// findById's result and `problem` is 'source', 'pick', 'cycle' or null.
export function enumInfo(roots, node) {
  const source = findById(roots, node.enum);
  if (!source) return { source: null, picked: null, problem: 'source' };
  const picked = pickedChild(roots, node);
  if (!picked) return { source, picked: null, problem: 'pick' };
  return { source, picked, problem: reaches(roots, picked, node) ? 'cycle' : null };
}

// The node as it reads once copied: disabled nodes dropped, each enum replaced by
// its picked value, ids gone. Null if nothing is left (disabled, a broken link or
// a loop). prompt_store.readable is the same on the server: change them together.
export function resolveNode(roots, node) {
  let budget = RESOLVE_BUDGET;
  const active = new Set();   // enums being expanded, to stop loops
  const walk = n => {
    if (n.disabled) return null;
    if (--budget < 0) throw new Error('Enum references expand to too many nodes');
    if (isEnum(n)) {
      const picked = pickedChild(roots, n);
      if (!picked || active.has(n)) return null;
      active.add(n);
      const out = walk(picked);
      active.delete(n);
      return out;
    }
    const out = { tag: n.tag, text: n.text, children: n.children.map(walk).filter(Boolean) };
    if (n.name !== undefined) out.name = n.name;
    return out;
  };
  return walk(node);
}

// How many enums outside the subtrees of `nodes` point into them.
export function countReferences(roots, nodes) {
  const inside = new Set();
  walkNodes(nodes, n => inside.add(n));
  const ids = collectIds(nodes);
  let count = 0;
  walkNodes(roots, n => {
    if (!inside.has(n) && isEnum(n) && (ids.has(n.enum) || ids.has(n.pick))) count++;
  });
  return count;
}

// Incoming nodes (copies, pastes) whose ids are already used get new ones, and
// enums within the same block follow them. Ids that are free are kept, so cut
// then paste keeps its links.
function reconcileIds(roots, nodes) {
  const taken = collectIds(roots);
  const out = nodes.map(cloneNode);
  const seen = new Set();
  const renamed = new Map();
  walkNodes(out, n => {
    if (n.id === undefined) return;
    const old = n.id;
    if (taken.has(old)) {
      n.id = newId(taken);
      if (!seen.has(old)) renamed.set(old, n.id);
    } else {
      taken.add(old);
    }
    seen.add(old);
  });
  walkNodes(out, n => {
    if (!renamed.has(n.enum)) return;
    n.enum = renamed.get(n.enum);
    if (renamed.has(n.pick)) n.pick = renamed.get(n.pick);
  });
  return out;
}

// --- text join ("Copy text") ----------------------------------------------

function leafTexts(node) {
  if (!node.children.length) return node.text.trim() ? [node.text.trim()] : [];
  return node.children.flatMap(leafTexts);
}

// Leaf texts depth-first as sentences: each gets a full stop unless it already
// ends in . ! ? or > (a trailing <lora:…> tag), joined with a space. Disabled
// subtrees contribute nothing; enums (looked up in `roots`) their picked value.
export function joinPromptText(node, roots = []) {
  const resolved = resolveNode(roots, node);
  if (!resolved) return '';
  return leafTexts(resolved)
    .map(t => (/[.!?>]$/.test(t) ? t : t + '.'))
    .join(' ');
}

export function countNodes(node) {
  return 1 + node.children.reduce((a, c) => a + countNodes(c), 0);
}

// --- running as a command --------------------------------------------------

export const offersSequence = node => node.tag === 'prompt' && /sequence/i.test(node.name);

// `command` followed by the prompt as XML, as it reads (see resolveNode). Text is
// left unescaped so that <lora:…> tags arrive as written.
export function sequenceCommandLine(roots, node, command) {
  return `${command} ${serialiseNode(resolveNode(roots, node), '', { rawText: true })}`;
}

// --- names -----------------------------------------------------------------

// Normalise a user-typed tag name: trim, lower-case, whitespace → '-'.
// Throws if it is still not a valid XML name, or is the reserved `prompt`.
export function normaliseTagName(input) {
  const tag = String(input || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!tag) throw new Error('A node needs a name');
  if (!TAG_RE.test(tag)) {
    throw new Error(`"${tag}" isn't a valid node name — use letters, digits, - _ or ., ` +
                    'starting with a letter');
  }
  if (tag === 'prompt' || tag === 'prompts') {
    throw new Error(`"${tag}" is reserved for the top level`);
  }
  return tag;
}

// --- tree operations (paths are index arrays from the top-level list) -----
//
// Every operation returns a NEW tree; the input is never mutated.

// `uid` is an editor-only identity (expanded/selected state survives the copy-
// on-write operations below); it is never serialised.
export function cloneNode(node) {
  const c = copyAttrs(node, { tag: node.tag, text: node.text, children: node.children.map(cloneNode) });
  if (node.uid !== undefined) c.uid = node.uid;
  return c;
}

// A copy that is a NEW node (duplicate, paste): no uids anywhere.
export function freshCopy(node) {
  return copyAttrs(node, { tag: node.tag, text: node.text, children: node.children.map(freshCopy) });
}

export const cloneTree = roots => roots.map(cloneNode);

export function getAt(roots, path) {
  let list = roots, node = null;
  for (const idx of path) {
    node = list[idx];
    if (!node) return null;
    list = node.children;
  }
  return node;
}

function listAt(roots, parentPath) {
  if (!parentPath.length) return roots;
  const p = getAt(roots, parentPath);
  return p ? p.children : null;
}

const isPrefix = (a, b) => a.length <= b.length && a.every((v, k) => b[k] === v);

// Tree order: a node before its children, then by position.
function comparePaths(a, b) {
  for (let k = 0; k < Math.min(a.length, b.length); k++) {
    if (a[k] !== b[k]) return a[k] - b[k];
  }
  return a.length - b.length;
}

// `paths` in tree order, without duplicates or any path below another in the list.
export function outermostPaths(paths) {
  const out = [];
  for (const p of [...paths].sort(comparePaths)) {
    if (!out.length || !isPrefix(out[out.length - 1], p)) out.push(p);
  }
  return out;
}

// Why `nodes` can't be placed as children of `parentPath`, or null if they can.
export function placementError(roots, nodes, parentPath) {
  if (!parentPath.length) {
    const bad = nodes.find(nd => nd.tag !== 'prompt');
    if (bad) return `Only <prompt> nodes can sit at the top level, not <${bad.tag}>`;
  } else {
    const parent = getAt(roots, parentPath);
    if (!parent) return 'That node no longer exists';
    if (isEnum(parent)) return `<${parent.tag}> is an enum reference; it can't have child nodes`;
    if (parent.text) return `<${parent.tag}> has text; text is only allowed on leaf nodes — clear it first`;
    const bad = nodes.find(nd => nd.tag === 'prompt');
    if (bad) return '<prompt> nodes can only sit at the top level';
  }
  try { validateTree(nodes, parentPath.length ? 1 : 0); } catch (e) { return e.message; }
  return null;
}

export function insertAt(roots, parentPath, index, nodes) {
  const err = placementError(roots, nodes, parentPath);
  if (err) throw new Error(err);
  const out = cloneTree(roots);
  const list = listAt(out, parentPath);
  const at = Math.max(0, Math.min(index ?? list.length, list.length));
  list.splice(at, 0, ...reconcileIds(roots, nodes));
  return out;
}

// Remove the nodes at `paths`.
export function removeNodes(roots, paths) {
  const out = cloneTree(roots);
  // Last first, so the paths still to come stay valid.
  for (const path of outermostPaths(paths).reverse()) {
    const list = listAt(out, path.slice(0, -1));
    if (!list || !list[path[path.length - 1]]) throw new Error('That node no longer exists');
    list.splice(path[path.length - 1], 1);
  }
  return out;
}

// Would an enum on `source`, placed under `parentPath`, be able to contain itself?
function wouldContainItself(roots, source, parentPath) {
  const ancestors = new Set(parentPath.map((_, k) => getAt(roots, parentPath.slice(0, k + 1))));
  const seen = new Set();
  const walk = n => {
    if (ancestors.has(n)) return true;
    if (seen.has(n)) return false;
    seen.add(n);
    if (isEnum(n)) {
      const target = findById(roots, n.enum);
      return !!target && walk(target.node);
    }
    return n.children.some(walk);
  };
  return walk(source);
}

// Why an enum on the node at `from` can't be created under `toParent`, or null.
export function enumError(roots, from, toParent) {
  const source = getAt(roots, from);
  if (!source) return 'That node no longer exists';
  if (!source.children.length) return `<${source.tag}> has no child nodes to choose from`;
  if (isPrefix(from, toParent) || wouldContainItself(roots, source, toParent)) {
    return "An enum can't sit inside the node it chooses from";
  }
  return placementError(roots, [{ tag: 'enum', text: '', children: [] }], toParent);
}

function enumTag(source) {
  if (source.tag !== 'prompt') return source.tag;
  try { return normaliseTagName(source.name); } catch (_) { return 'enum'; }
}

// Insert, as child `index` of `toParent`, an enum reference to the node at `from`,
// picking its first enabled child. Returns { roots, path } for the new node.
export function referenceEnum(roots, from, toParent, index) {
  const err = enumError(roots, from, toParent);
  if (err) throw new Error(err);
  const out = cloneTree(roots);
  const source = getAt(out, from);
  const picked = source.children.find(c => !c.disabled) || source.children[0];
  const taken = collectIds(out);
  if (source.id === undefined) source.id = newId(taken);
  if (picked.id === undefined) picked.id = newId(taken);
  const node = { tag: enumTag(source), text: '', children: [], enum: source.id, pick: picked.id };
  const list = listAt(out, toParent);
  const at = Math.max(0, Math.min(index ?? list.length, list.length));
  return { roots: insertAt(out, toParent, at, [node]), path: [...toParent, at] };
}

// Choose child `childIndex` of the source for the enum at `path`.
export function setEnumPick(roots, path, childIndex) {
  const out = cloneTree(roots);
  const node = getAt(out, path);
  const source = node && isEnum(node) ? findById(out, node.enum) : null;
  const child = source?.node.children[childIndex];
  if (!child) throw new Error('That choice no longer exists');
  if (child.id === undefined) child.id = newId(collectIds(out));
  node.pick = child.id;
  return out;
}

// Why the nodes at `froms` can't all move under `toParent`, or null.
export function moveError(roots, froms, toParent) {
  const paths = outermostPaths(froms);
  const nodes = paths.map(p => getAt(roots, p));
  if (!nodes.length || nodes.includes(null)) return 'That node no longer exists';
  if (paths.some(p => isPrefix(p, toParent))) return "A node can't be moved inside itself";
  return placementError(roots, nodes, toParent);
}

// Move the nodes at `froms` so they sit together, in tree order, from child `index`
// of `toParent`, where `index` is counted in the tree BEFORE the move (as a drop
// indicator sees it). Returns { roots, paths }: the new tree and the new paths.
export function moveNodes(roots, froms, toParent, index) {
  const err = moveError(roots, froms, toParent);
  if (err) throw new Error(err);
  const out = cloneTree(roots);
  const paths = outermostPaths(froms);
  const nodes = paths.map(p => getAt(out, p));
  const targetList = listAt(out, toParent);
  let at = Math.max(0, Math.min(index ?? targetList.length, targetList.length));
  at -= nodes.filter(n => targetList.slice(0, at).includes(n)).length;
  for (const p of [...paths].reverse()) listAt(out, p.slice(0, -1)).splice(p[p.length - 1], 1);
  targetList.splice(at, 0, ...nodes);
  return { roots: out, paths: nodes.map(n => pathOf(out, n)) };
}

// Like moveNodes, but leaves the sources in place and inserts copies of them. A
// copied prompt is renamed "… (copy)". Placement follows the same rules as a move.
// Returns { roots, paths } for the copies.
export function copyNodesTo(roots, froms, toParent, index) {
  const err = moveError(roots, froms, toParent);
  if (err) throw new Error(err);
  const copies = outermostPaths(froms).map(p => freshCopy(getAt(roots, p)));
  for (const c of copies) if (c.tag === 'prompt') c.name = `${c.name} (copy)`;
  const list = listAt(roots, toParent);
  const at = Math.max(0, Math.min(index ?? list.length, list.length));
  return {
    roots: insertAt(roots, toParent, at, copies),
    paths: copies.map((_, k) => [...toParent, at + k]),
  };
}

// Path of a node object by identity, or null.
export function pathOf(roots, node) {
  const walk = (list, prefix) => {
    for (let k = 0; k < list.length; k++) {
      if (list[k] === node) return [...prefix, k];
      const p = walk(list[k].children, [...prefix, k]);
      if (p) return p;
    }
    return null;
  };
  return walk(roots, []);
}

// Deep-copy the node at `path` and insert the copy straight after it. A copied
// prompt is renamed "… (copy)". Returns { roots, path } for the copy.
export function duplicateAt(roots, path) {
  const node = getAt(roots, path);
  if (!node) throw new Error('That node no longer exists');
  const copy = freshCopy(node);
  if (copy.tag === 'prompt') copy.name = `${copy.name} (copy)`;
  const parent = path.slice(0, -1);
  const at = path[path.length - 1] + 1;
  return { roots: insertAt(roots, parent, at, [copy]), path: [...parent, at] };
}

export function setTextAt(roots, path, text) {
  const out = cloneTree(roots);
  const node = getAt(out, path);
  if (!node) throw new Error('That node no longer exists');
  if (node.children.length) throw new Error('Text is only allowed on leaf nodes');
  if (isEnum(node)) throw new Error(`<${node.tag}> is an enum reference; pick a value instead`);
  node.text = String(text).trim();
  return out;
}

// Disable or re-enable the nodes at `paths`. Top-level prompts can't be disabled.
export function setDisabledAt(roots, paths, disabled) {
  if (paths.some(p => p.length < 2)) throw new Error("A top-level prompt can't be disabled");
  const out = cloneTree(roots);
  for (const path of paths) {
    const node = getAt(out, path);
    if (!node) throw new Error('That node no longer exists');
    if (disabled) node.disabled = true; else delete node.disabled;
  }
  return out;
}

// True if the node at `path` or any ancestor is disabled.
export function isEffectivelyDisabled(roots, path) {
  for (let k = 1; k <= path.length; k++) {
    if (getAt(roots, path.slice(0, k))?.disabled) return true;
  }
  return false;
}

// Rename: a <prompt>'s name attribute, or any other node's tag.
export function renameAt(roots, path, value) {
  const out = cloneTree(roots);
  const node = getAt(out, path);
  if (!node) throw new Error('That node no longer exists');
  if (node.tag === 'prompt') {
    const name = String(value || '').trim();
    if (!name) throw new Error('A prompt needs a name');
    node.name = name;
  } else {
    node.tag = normaliseTagName(value);
  }
  return out;
}

// Normalise pasted nodes for insertion under `parentPath`:
//   * a pasted <prompts> wrapper is unwrapped;
//   * below the top level a <prompt> contributes its children, not itself;
//   * the result must then be placeable (see placementError), else this throws.
export function prepareForTarget(roots, nodes, parentPath) {
  let out = nodes.flatMap(nd => (nd.tag === 'prompts' ? nd.children : [nd]));
  if (parentPath.length) out = out.flatMap(nd => (nd.tag === 'prompt' ? nd.children : [nd]));
  if (!out.length) throw new Error('Nothing to paste');
  const err = placementError(roots, out, parentPath);
  if (err) throw new Error(err);
  return out.map(freshCopy);
}

// Where a drop lands, as { parent, index } in the pre-move tree. `zone` is
// 'before' | 'after' | 'inside' relative to the row at `path`.
export function dropPlacement(roots, path, zone) {
  if (zone === 'inside') {
    const node = getAt(roots, path);
    return { parent: path, index: node ? node.children.length : 0 };
  }
  const last = path[path.length - 1];
  return { parent: path.slice(0, -1), index: zone === 'after' ? last + 1 : last };
}
