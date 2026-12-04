// Just enough of a browser for commands.js to load and run under Jest's node
// environment. Elements record what was written to them; they do not parse HTML.

import { readFileSync } from 'node:fs';

export class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.listeners = {};
    this.style = {};
    this.dataset = {};
    this.attributes = {};
    this.queried = new Map();
    this.parentElement = null;
    this.className = '';
    this.value = '';
    this._html = '';
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }

  get innerHTML() { return this._html; }
  set innerHTML(html) { this._html = String(html); this.children = []; this.queried.clear(); }
  get textContent() { return this._text ?? this._html; }
  set textContent(text) { this._text = String(text); }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes) { nodes.forEach(n => { if (n instanceof FakeElement) this.appendChild(n); }); }
  prepend(...nodes) { this.append(...nodes); }
  insertBefore(child) { return this.appendChild(child); }
  insertAdjacentHTML(_where, html) { this._html += html; }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this);
  }

  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener() {}
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }

  // A class selector finds a real child; anything else (markup that only exists
  // inside an innerHTML string) gets a stand-in, the same one each time.
  querySelector(selector) {
    if (/^\.[\w-]+$/.test(selector)) {
      const found = this.children.find(c => c.className.split(' ').includes(selector.slice(1)));
      if (found) return found;
    }
    if (!this.queried.has(selector)) {
      const stand = new FakeElement();
      stand.parentElement = this;
      this.queried.set(selector, stand);
    }
    return this.queried.get(selector);
  }
  querySelectorAll() { return []; }
  closest() { return null; }
  contains() { return false; }
  focus() {}
  select() {}
  click() { (this.listeners.click ?? []).forEach(fn => fn({ preventDefault() {}, stopPropagation() {} })); }
  scrollIntoView() {}
  setSelectionRange() {}
  getContext() { return null; }
}

// Install the globals. Call before dynamically importing any module that touches
// the DOM at import time. Returns the document.
export function installFakeDom() {
  const byId = new Map();
  const document = {
    body: new FakeElement('body'),
    createElement: tag => new FakeElement(tag),
    createTextNode: text => Object.assign(new FakeElement('#text'), { _text: text }),
    getElementById: id => {
      if (!byId.has(id)) byId.set(id, new FakeElement());
      return byId.get(id);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };
  const store = new Map();
  Object.assign(globalThis, {
    document,
    window: { location: { href: '' }, addEventListener() {}, removeEventListener() {}, isSecureContext: false },
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
  });
  // The server defaults templates/index.html hands to the modules.
  const template = readFileSync(new URL('../../../templates/index.html', import.meta.url), 'utf8');
  for (const [, name] of template.matchAll(/^var (DEFAULT_\w+)/gm)) globalThis[name] = `${name.toLowerCase()}`;
  // One default per workflow kind: `default-<kind>`.
  globalThis.DEFAULT_WORKFLOWS = new Proxy({}, { get: (_, kind) => `default-${String(kind)}` });
  return document;
}
