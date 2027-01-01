// The /help command.

import { addMessage } from '../dom.js';
import { escapeHtml } from '../utils.js';
import { state } from '../state.js';

// What /help says about an LLM chat besides its commands.
const LLM_CHAT_GUIDE = `
  <strong>LLM chats</strong>
  <ul class="help-guide">
    <li>Everything you type goes to the model, which remembers the whole chat.</li>
    <li>Drop, paste or 📎 pictures, videos, PDFs, and text, data and source files to send them with your next message. They stay
      part of the chat. Not every model reads video, and none hears sound.</li>
    <li>The model sees a short document whole. In a long one it turns to the pages it needs, which are
      listed under the answer. A scanned PDF has no text: attach pictures of its pages.</li>
    <li>Ask for a picture, or for a change to one in the chat. The model writes the prompt, which you can
      change, and <em>Make picture</em> makes it. The model sees it with your next message.</li>
    <li>Pick the model at the top. <em>Instructions</em> tell it how to behave throughout.</li>
    <li><em>Stop</em> ends an answer early and keeps what was written. You can also leave: the
      answer is finished and saved without you.</li>
    <li>When a chat outgrows what the model can hold, it forgets the oldest messages.</li>
  </ul>`;

export const helpCommands = [
  {
    name: '/help',
    usage: '/help',
    summary: 'show available commands; add a word to filter (e.g. /help prompt)',
    args: '[filter]',
    help: 'show this message',
    llmChat: { help: 'show this message' },
    run({ raw, commands }) {
      const inLlmChat = state.chatKind === 'llm';
      addMessage('user', escapeHtml(raw), raw);
      const filter   = raw.slice('/help'.length).trim();
      const filterLc = filter.toLowerCase();

      const helpEntries = commands
        .map(c => ({ sig: c.usage, ...(inLlmChat ? c.llmChat : c) }))
        .map(c => ({ sig: c.sig, desc: c.help, notes: c.notes }));

      function hlHtml(html, term) {
        if (!term) return html;
        const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(esc, 'gi');
        return html.replace(/(<[^>]*>)|([^<]+)/g, (_m, tag, text) =>
          tag ? tag : text.replace(re, t => `<span style="color:var(--danger);font-weight:bold">${t}</span>`)
        );
      }

      function stripTags(html) {
        return (html || '').replace(/<[^>]*>/g, ' ').replace(/&[^;]+;/g, ' ');
      }

      const matched = helpEntries.filter(e => {
        if (!filterLc) return true;
        return (e.sig + ' ' + stripTags(e.desc) + ' ' + stripTags(e.notes || '')).toLowerCase().includes(filterLc);
      });

      const rows = matched.map(e => {
        const sigHtml  = hlHtml(escapeHtml(e.sig), filter);
        const descHtml = hlHtml(e.desc, filter);
        const inner = e.notes
          ? `<code>${sigHtml}</code> — ${descHtml}<div style="margin-top:2px;color:var(--g-700);font-size:0.78rem">${hlHtml(e.notes, filter)}</div>`
          : `<code>${sigHtml}</code> — ${descHtml}`;
        return `<div style="font-size:0.85rem;color:var(--g-400)">${inner}</div>`;
      }).join('\n          ');

      const title = filter
        ? `<strong>Commands matching "${escapeHtml(filter)}"</strong> <span style="font-size:0.8rem;color:var(--g-600)">(${matched.length} of ${helpEntries.length})</span>`
        : '<strong>Available commands</strong>';

      const body = matched.length
        ? rows
        : `<div style="color:var(--g-600);font-size:0.85rem">No commands matched "${escapeHtml(filter)}"</div>`;

      addMessage('bot', `
        ${inLlmChat && !filter ? LLM_CHAT_GUIDE : ''}
        ${title}
        <div class="sel-list" style="margin-top:10px;gap:4px">
          ${body}
        </div>
        ${!filter && !inLlmChat ? `<div style="margin-top:10px;font-size:0.8rem;color:var(--g-700)">
          Include LoRAs in any prompt with <code>&lt;lora:name:strength&gt;</code>,
          or type <code>/lora</code> while writing a prompt to search for one
        </div>` : ''}
      `);
    },
  },
];
