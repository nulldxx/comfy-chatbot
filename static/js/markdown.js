// An LLM's reply as HTML. The model's text is not trusted: raw HTML is shown as text,
// pictures become their description (loading one would tell its server about the chat), and
// DOMPurify goes over the result. See ADR/llm-chats.md.

import { Marked } from './vendor/marked.js';
import DOMPurify from './vendor/purify.js';
import { escapeHtml } from './utils.js';
import { copyText } from './mediamenu.js';

const SAFE_LINK = /^(https?:|mailto:)/i;

const marked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }) { return escapeHtml(text); },
    image({ text, href }) { return escapeHtml(`[picture: ${text || href}]`); },
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (!SAFE_LINK.test(href)) return label;
      return `<a href="${escapeHtml(href).replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    },
  },
});

export function markdownToHtml(text) {
  return marked.parse(text);
}

// Draw a reply into `el`, which should have the class llm-md.
export function renderMarkdown(el, text) {
  el.innerHTML = DOMPurify.sanitize(markdownToHtml(text), {
    ADD_ATTR: ['target'],
    FORBID_TAGS: ['img', 'video', 'audio', 'style', 'form', 'svg', 'math'],
    FORBID_ATTR: ['style'],
  });
}

// A 📋 on each code block. For a finished reply: rendering again removes them.
export function addCodeCopyButtons(el) {
  el.querySelectorAll('pre').forEach(pre => {
    const code = pre.textContent;
    const wrap = document.createElement('div');
    wrap.className = 'llm-code';
    pre.replaceWith(wrap);
    wrap.append(pre, copyButton(code, 'Copy this code'));
  });
}

export function copyButton(text, title) {
  const btn = document.createElement('button');
  btn.className = 'sel-btn llm-copy';
  btn.title = title;
  btn.textContent = '📋';
  btn.addEventListener('click', () => {
    copyText(text).then(() => { btn.textContent = '✓'; }, () => { btn.textContent = '⚠'; })
      .then(() => setTimeout(() => { btn.textContent = '📋'; }, 1200));
  });
  return btn;
}
