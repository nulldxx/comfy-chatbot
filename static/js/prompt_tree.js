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
// In memory each element is a node `{ tag, name?, disabled?, text, children }`.
// `name` only on <prompt>; `disabled: true` (stored as disabled="true") only below
// the top level — a disabled node is kept but left out of Copy and Copy text. The
// rules (mirrored server-side in prompt_store.py — change them together): top level
// is all <prompt name="…">, `prompt` appears nowhere else, tag names are XML names,
// and text only on leaves.
//
// The XML parser is hand-written because Jest runs in node with no DOMParser, and
// the format is a small subset anyway (no namespaces, no DTDs).

export const TAG_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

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

// Raw element → model node. Drops every attribute except <prompt name> and
// disabled="true", and trims text (pretty-printed XML indents it).
function toNode(raw) {
  const node = { tag: raw.tag, text: raw.text.trim(), children: raw.children.map(toNode) };
  if (raw.tag === 'prompt') node.name = (raw.attrs.name || '').trim();
  if (raw.attrs.disabled === 'true' && raw.tag !== 'prompt') node.disabled = true;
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
// always written. Without it the output is lossless (saving, Cut).
export function serialiseNode(node, indent = '', { omitDisabled = false } = {}) {
  let open = node.tag === 'prompt' ? `<prompt name="${escAttr(node.name || '')}"` : `<${node.tag}`;
  if (node.disabled && !omitDisabled) open += ' disabled="true"';
  const kids = omitDisabled ? node.children.filter(c => !c.disabled) : node.children;
  if (kids.length) {
    const inner = kids.map(c => serialiseNode(c, indent + '  ', { omitDisabled })).join('\n');
    return `${indent}${open}>\n${inner}\n${indent}</${node.tag}>`;
  }
  if (!node.text) return `${indent}${open} />`;
  return `${indent}${open}>${escText(node.text)}</${node.tag}>`;
}

export function serialisePromptXml(roots) {
  if (!roots.length) return '<prompts />\n';
  return '<prompts>\n' + roots.map(r => serialiseNode(r, '  ')).join('\n') + '\n</prompts>\n';
}

// --- text join ("Copy text") ----------------------------------------------

// Disabled subtrees contribute nothing (including when `node` itself is one).
export function leafTexts(node) {
  if (node.disabled) return [];
  if (!node.children.length) return node.text.trim() ? [node.text.trim()] : [];
  return node.children.flatMap(leafTexts);
}

// Leaf texts depth-first as sentences: each gets a full stop unless it already
// ends in . ! ? or > (a trailing <lora:…> tag), joined with a space.
export function joinPromptText(node) {
  return leafTexts(node)
    .map(t => (/[.!?>]$/.test(t) ? t : t + '.'))
    .join(' ');
}

export function countNodes(node) {
  return 1 + node.children.reduce((a, c) => a + countNodes(c), 0);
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
  const c = { tag: node.tag, text: node.text, children: node.children.map(cloneNode) };
  if (node.name !== undefined) c.name = node.name;
  if (node.disabled) c.disabled = true;
  if (node.uid !== undefined) c.uid = node.uid;
  return c;
}

// A copy that is a NEW node (duplicate, paste): no uids anywhere.
export function freshCopy(node) {
  const c = { tag: node.tag, text: node.text, children: node.children.map(freshCopy) };
  if (node.name !== undefined) c.name = node.name;
  if (node.disabled) c.disabled = true;
  return c;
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

// Why `nodes` can't be placed as children of `parentPath`, or null if they can.
export function placementError(roots, nodes, parentPath) {
  if (!parentPath.length) {
    const bad = nodes.find(nd => nd.tag !== 'prompt');
    if (bad) return `Only <prompt> nodes can sit at the top level, not <${bad.tag}>`;
  } else {
    const parent = getAt(roots, parentPath);
    if (!parent) return 'That node no longer exists';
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
  list.splice(at, 0, ...nodes.map(cloneNode));
  return out;
}

export function removeAt(roots, path) {
  const out = cloneTree(roots);
  const list = listAt(out, path.slice(0, -1));
  if (!list || !list[path[path.length - 1]]) throw new Error('That node no longer exists');
  list.splice(path[path.length - 1], 1);
  return out;
}

// Why the node at `from` can't move to child `index` of `toParent`, or null.
export function moveError(roots, from, toParent) {
  const node = getAt(roots, from);
  if (!node) return 'That node no longer exists';
  if (isPrefix(from, toParent)) return "A node can't be moved inside itself";
  return placementError(roots, [node], toParent);
}

// Move the node at `from` so it becomes child `index` of `toParent`, where
// `index` is counted in the tree BEFORE the move (as a drop indicator sees it).
// Returns { roots, path } — the new tree and the moved node's new path.
export function moveNode(roots, from, toParent, index) {
  const err = moveError(roots, from, toParent);
  if (err) throw new Error(err);
  const out = cloneTree(roots);
  const fromList = listAt(out, from.slice(0, -1));
  const fromIdx = from[from.length - 1];
  const targetList = listAt(out, toParent);
  let at = index ?? targetList.length;
  if (targetList === fromList && fromIdx < at) at--;
  const [node] = fromList.splice(fromIdx, 1);
  targetList.splice(Math.min(at, targetList.length), 0, node);
  return { roots: out, path: pathOf(out, node) };
}

// Like moveNode, but leaves the source in place and inserts a copy of it. A
// copied prompt is renamed "… (copy)". Placement follows the same rules as a
// move. Returns { roots, path } for the copy.
export function copyNodeTo(roots, from, toParent, index) {
  const err = moveError(roots, from, toParent);
  if (err) throw new Error(err);
  const copy = freshCopy(getAt(roots, from));
  if (copy.tag === 'prompt') copy.name = `${copy.name} (copy)`;
  const list = listAt(roots, toParent);
  const at = Math.max(0, Math.min(index ?? list.length, list.length));
  return { roots: insertAt(roots, toParent, at, [copy]), path: [...toParent, at] };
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
  node.text = String(text).trim();
  return out;
}

// Disable or re-enable the node at `path`. Top-level prompts can't be disabled.
export function setDisabledAt(roots, path, disabled) {
  if (path.length < 2) throw new Error("A top-level prompt can't be disabled");
  const out = cloneTree(roots);
  const node = getAt(out, path);
  if (!node) throw new Error('That node no longer exists');
  if (disabled) node.disabled = true; else delete node.disabled;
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
