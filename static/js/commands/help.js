// The /help command.

import { addMessage } from '../dom.js';
import { escapeHtml } from '../utils.js';

export const helpCommands = [
  {
    name: '/help',
    usage: '/help',
    summary: 'show available commands; add a word to filter (e.g. /help prompt)',
    args: '[filter]',
    help: 'show this message',
    run({ raw, commands }) {
      addMessage('user', escapeHtml(raw), raw);
      const filter   = raw.slice('/help'.length).trim();
      const filterLc = filter.toLowerCase();

      const helpEntries = commands.map(c => ({ sig: c.usage, desc: c.help, notes: c.notes }));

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
        ${title}
        <div class="sel-list" style="margin-top:10px;gap:4px">
          ${body}
        </div>
        ${!filter ? `<div style="margin-top:10px;font-size:0.8rem;color:var(--g-700)">
          Include LoRAs in any prompt with <code>&lt;lora:name:strength&gt;</code>,
          or type <code>/lora</code> while writing a prompt to search for one
        </div>` : ''}
      `);
    },
  },
];
