// Aliases, macros and the prompt database.

import { addMessage, scrollBottom } from '../dom.js';
import { escapeHtml, parseJsonResponse } from '../utils.js';
import { renderPromptsEditor } from '../prompts.js';
import { state } from '../state.js';
import { renderMacroEditor } from './macro_editor.js';
import { persistDefaultMacro } from './default_macro.js';

export const textCommands = [
  {
    name: '/prompts',
    usage: '/prompts',
    summary: 'open the XML prompt database (tree editor)',
    args: '',
    help: 'open the prompt database — a tree of named prompts whose structure you build yourself (location, camera-angle, shots…), stored as XML on the encrypted volume',
    notes: 'right-click a node: Add, Duplicate, Copy (XML), Cut, Paste, Copy text, Rename, Delete &nbsp;·&nbsp; right-click empty space to add a prompt &nbsp;·&nbsp; double-click a leaf to edit its text (Enter saves, Shift+Enter new line) &nbsp;·&nbsp; text only on leaf nodes &nbsp;·&nbsp; drag rows to reorder or move them into other nodes; drop one on the chat box to insert its text &nbsp;·&nbsp; Ctrl+C / Ctrl+X / Ctrl+V on the focused tree copy, cut and paste XML; external XML must escape <code>&lt;</code> in text as <code>&amp;lt;</code>',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      renderPromptsEditor();
    },
  },
  {
    name: '/alias-create',
    usage: '/alias-create <word> <expansion>',
    summary: 'create or update a prompt text alias  (<from> <to>)',
    args: ' ',
    help: 'create or update a text alias; typing the word in a prompt and pressing space expands it immediately',
    notes: 'e.g. <code>/alias-create prophoto "Professional Photo, Medium format look"</code> &nbsp;·&nbsp; quotes are optional',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      const argStr = raw.slice('/alias-create'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!argStr) {
        addMessage('bot', 'Usage: <code>/alias-create &lt;word&gt; &lt;expansion&gt;</code><br>' +
          'e.g. <code>/alias-create prophoto "Professional Photo, Medium format look"</code><br>' +
          'Quotes around the expansion are optional but useful when it contains special characters.');
        return;
      }
      const spaceIdx = argStr.indexOf(' ');
      if (spaceIdx === -1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a word and an expansion — e.g. <code>/alias-create prophoto "Professional Photo, Medium format look"</code></span>');
        return;
      }
      const aliasFrom = argStr.slice(0, spaceIdx);
      let aliasTo = argStr.slice(spaceIdx + 1).trim();
      if ((aliasTo.startsWith('"') && aliasTo.endsWith('"')) ||
          (aliasTo.startsWith("'") && aliasTo.endsWith("'"))) {
        aliasTo = aliasTo.slice(1, -1).trim();
      } else if (aliasTo.startsWith('"') || aliasTo.startsWith("'")) {
        aliasTo = aliasTo.slice(1).trim();
      }
      if (!aliasTo) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Expansion cannot be empty.</span>');
        return;
      }
      const bubble = addMessage('bot', '<div class="status-text">Saving alias…</div>').parentElement.querySelector('.bubble');
      fetch('/api/aliases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: aliasFrom, to: aliasTo }),
      })
      .then(parseJsonResponse)
      .then(data => {
        if (data.error) throw new Error(data.error);
        state.ALIASES[aliasFrom] = aliasTo;
        const verb = data.updated ? 'Updated' : 'Created';
        bubble.innerHTML = `${verb} alias: <code>${escapeHtml(aliasFrom)}</code> → <code>${escapeHtml(aliasTo)}</code>`;
        scrollBottom();
      })
      .catch(err => {
        bubble.innerHTML = `<span style="color:var(--danger)">⚠ ${escapeHtml(err.message)}</span>`;
        scrollBottom();
      });
    },
  },
  {
    name: '/alias-list',
    usage: '/alias-list',
    summary: 'list all defined prompt text aliases',
    args: '',
    help: 'list all defined aliases',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      addMessage('user', escapeHtml(raw), raw);
      const entries = Object.entries(state.ALIASES).sort(([a], [b]) => a.localeCompare(b));
      if (!entries.length) {
        addMessage('bot', 'No aliases defined. Use <code>/alias-create &lt;word&gt; &lt;expansion&gt;</code> to create one.');
        return;
      }
      const bubble = addMessage('bot', '').parentElement.querySelector('.bubble');
      const header = document.createElement('strong');
      header.textContent = `Aliases (${entries.length}):`;
      const selList = document.createElement('div');
      selList.className = 'sel-list';
      selList.style.cssText = 'margin-top:8px;gap:4px';

      entries.forEach(([k, v]) => {
        const row = document.createElement('div');
        row.className = 'sel-row';

        const label = document.createElement('div');
        label.style.cssText = 'font-size:0.85rem;color:var(--g-400);flex:1;min-width:0;overflow-wrap:break-word';
        label.innerHTML = `<code>${escapeHtml(k)}</code> → <code>${escapeHtml(v)}</code>`;

        const delBtn = document.createElement('button');
        delBtn.className = 'sel-del-btn';
        delBtn.title = 'Delete alias';
        delBtn.innerHTML = '&#128465;&#xFE0E;';
        delBtn.addEventListener('click', e => {
          e.stopPropagation();
          delBtn.disabled = true;
          delBtn.style.opacity = '0.4';
          fetch('/api/aliases/' + encodeURIComponent(k), { method: 'DELETE' })
          .then(parseJsonResponse)
          .then(data => {
            if (data.error) throw new Error(data.error);
            delete state.ALIASES[k];
            row.remove();
            if (!selList.querySelector('.sel-row')) {
              bubble.innerHTML = 'No aliases defined. Use <code>/alias-create &lt;word&gt; &lt;expansion&gt;</code> to create one.';
            } else {
              header.textContent = `Aliases (${selList.querySelectorAll('.sel-row').length}):`;
            }
            scrollBottom();
          })
          .catch(err => {
            delBtn.disabled = false;
            delBtn.style.opacity = '';
            addMessage('bot', `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`);
            scrollBottom();
          });
        });

        row.appendChild(label);
        row.appendChild(delBtn);
        selList.appendChild(row);
      });

      bubble.appendChild(header);
      bubble.appendChild(selList);
      scrollBottom();
    },
  },
  {
    name: '/macro-create',
    usage: '/macro-create <name>',
    summary: 'create or update a macro (name + inline step editor)',
    args: ' ',
    help: 'open an inline editor to define a named macro — a sequence of prompts and/or /commands run in order',
    notes: 'invoke the macro later by typing <code>#name</code> — e.g. <code>/macro-create warmup</code> then <code>#warmup</code><br>re-run <code>/macro-create name</code> to edit an existing macro',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      addMessage('user', escapeHtml(raw), raw);
      const macroName = parts[1];
      if (!macroName) {
        addMessage('bot', 'Usage: <code>/macro-create &lt;name&gt;</code> — opens an editor to define the macro steps.<br>' +
          'e.g. <code>/macro-create mymacro</code><br>' +
          'Run the macro later by typing <code>#mymacro</code>.');
        return;
      }
      if (macroName.includes('/')) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Macro name cannot contain slashes.</span>');
        return;
      }
      const bubble = addMessage('bot', '').parentElement.querySelector('.bubble');
      renderMacroEditor(bubble, macroName, state.MACROS[macroName] || []);
    },
  },
  {
    name: '/macro-list',
    usage: '/macro-list',
    summary: 'list all defined macros',
    args: '',
    help: 'list all defined macros with a delete button for each',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      addMessage('user', escapeHtml(raw), raw);
      const entries = Object.entries(state.MACROS).sort(([a], [b]) => a.localeCompare(b));
      if (!entries.length) {
        addMessage('bot', 'No macros defined. Use <code>/macro-create &lt;name&gt;</code> to create one.');
        return;
      }
      const bubble = addMessage('bot', '').parentElement.querySelector('.bubble');
      const header = document.createElement('strong');
      header.textContent = `Macros (${entries.length}):`;
      const selList = document.createElement('div');
      selList.className = 'sel-list';
      selList.style.cssText = 'margin-top:8px;gap:4px';

      entries.forEach(([name, macroStepList]) => {
        const row = document.createElement('div');
        row.className = 'sel-row';

        const label = document.createElement('div');
        label.style.cssText = 'font-size:0.85rem;color:var(--g-400);flex:1;min-width:0;overflow-wrap:break-word';
        label.innerHTML = `<code>#${escapeHtml(name)}</code> <span style="color:var(--g-700)">— ${macroStepList.length} step(s)</span>`;

        const editBtn = document.createElement('button');
        editBtn.className = 'sel-del-btn';
        editBtn.title = 'Edit macro';
        editBtn.innerHTML = '&#9999;&#xFE0E;';
        editBtn.addEventListener('click', e => {
          e.stopPropagation();
          const savedChildren = Array.from(bubble.childNodes).map(n => n.cloneNode(true));
          bubble.innerHTML = '';
          renderMacroEditor(bubble, name, state.MACROS[name] || [], () => {
            bubble.innerHTML = '';
            savedChildren.forEach(n => bubble.appendChild(n));
            scrollBottom();
          });
        });

        const cloneBtn = document.createElement('button');
        cloneBtn.className = 'sel-del-btn';
        cloneBtn.title = 'Clone macro';
        cloneBtn.innerHTML = '&#128203;&#xFE0E;';
        cloneBtn.addEventListener('click', e => {
          e.stopPropagation();
          if (row.nextElementSibling?.classList.contains('clone-input-row')) return;
          const inputRow = document.createElement('div');
          inputRow.className = 'clone-input-row';
          inputRow.style.cssText = 'display:flex;gap:6px;padding:4px 6px;align-items:center';
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.placeholder = 'New macro name…';
          inp.value = name + '-copy';
          inp.style.cssText = 'flex:1;min-width:0;background:var(--g-900);color:var(--g-200);border:1px solid var(--g-800);border-radius:4px;padding:3px 6px;font-size:0.8rem';
          const okBtn = document.createElement('button');
          okBtn.className = 'sel-del-btn';
          okBtn.textContent = 'Clone';
          okBtn.style.cssText = 'font-size:0.75rem;padding:2px 8px';
          const cancelClone = document.createElement('button');
          cancelClone.className = 'sel-del-btn';
          cancelClone.textContent = 'Cancel';
          cancelClone.style.cssText = 'font-size:0.75rem;padding:2px 8px';
          const doClone = () => {
            const newName = inp.value.trim();
            if (!newName) { inp.focus(); return; }
            if (newName === name) {
              inp.style.borderColor = 'var(--danger)';
              inp.title = 'Choose a different name';
              inp.focus();
              return;
            }
            okBtn.disabled = true;
            cancelClone.disabled = true;
            const steps = state.MACROS[name] || [];
            fetch('/api/macros', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: newName, steps }),
            })
            .then(parseJsonResponse)
            .then(data => {
              if (data.error) throw new Error(data.error);
              state.MACROS[newName] = steps.slice();
              inputRow.remove();
              // Insert a new row for the clone directly after this one
              const cloneRow = document.createElement('div');
              cloneRow.className = 'sel-row';
              const cloneLabel = document.createElement('div');
              cloneLabel.style.cssText = label.style.cssText;
              cloneLabel.innerHTML = `<code>#${escapeHtml(newName)}</code> <span style="color:var(--g-700)">— ${steps.length} step(s)</span>`;
              cloneRow.appendChild(cloneLabel);
              cloneRow.appendChild(cloneBtn.cloneNode(true));
              row.insertAdjacentElement('afterend', cloneRow);
              header.textContent = `Macros (${selList.querySelectorAll('.sel-row').length}):`;
              scrollBottom();
            })
            .catch(err => {
              okBtn.disabled = false;
              cancelClone.disabled = false;
              inp.style.borderColor = 'var(--danger)';
              inp.title = escapeHtml(err.message);
            });
          };
          okBtn.addEventListener('click', e => { e.stopPropagation(); doClone(); });
          cancelClone.addEventListener('click', e => { e.stopPropagation(); inputRow.remove(); });
          inp.addEventListener('keydown', e => {
            if (e.key === 'Enter') { e.preventDefault(); doClone(); }
            if (e.key === 'Escape') { e.preventDefault(); inputRow.remove(); }
          });
          inputRow.appendChild(inp);
          inputRow.appendChild(okBtn);
          inputRow.appendChild(cancelClone);
          row.insertAdjacentElement('afterend', inputRow);
          inp.select();
          scrollBottom();
        });

        const delBtn = document.createElement('button');
        delBtn.className = 'sel-del-btn';
        delBtn.title = 'Delete macro';
        delBtn.innerHTML = '&#128465;&#xFE0E;';
        delBtn.addEventListener('click', e => {
          e.stopPropagation();
          delBtn.disabled = true;
          delBtn.style.opacity = '0.4';
          fetch('/api/macros/' + encodeURIComponent(name), { method: 'DELETE' })
          .then(parseJsonResponse)
          .then(data => {
            if (data.error) throw new Error(data.error);
            delete state.MACROS[name];
            // The server clears a default pointing at the deleted macro; mirror
            // that in memory so the 🤖 button doesn't reference a ghost.
            if (state.defaultMacro === name) state.defaultMacro = null;
            row.remove();
            if (!selList.querySelector('.sel-row')) {
              bubble.innerHTML = 'No macros defined. Use <code>/macro-create &lt;name&gt;</code> to create one.';
            } else {
              header.textContent = `Macros (${selList.querySelectorAll('.sel-row').length}):`;
            }
            scrollBottom();
          })
          .catch(err => {
            delBtn.disabled = false;
            delBtn.style.opacity = '';
            addMessage('bot', `<span style="color:var(--danger)">⚠ Delete failed: ${escapeHtml(err.message)}</span>`);
            scrollBottom();
          });
        });

        row.appendChild(label);
        row.appendChild(editBtn);
        row.appendChild(cloneBtn);
        row.appendChild(delBtn);
        selList.appendChild(row);
      });

      bubble.appendChild(header);
      bubble.appendChild(selList);
      scrollBottom();
    },
  },
  {
    name: '/macro-set-default',
    usage: '/macro-set-default',
    summary: 'choose the default macro for the 🤖 image button (optionally pass a name to skip the picker)',
    args: '[name]',
    help: 'choose a default macro for the 🤖 button on images — clicking 🤖 runs that macro with the image URL substituted for <code>&lt;PARAM&gt;</code>',
    notes: 'pass a name (e.g. <code>/macro-set-default warmup</code>) to set it directly without the picker',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      // Echoed twice: carried over unchanged from the old if-chain.
      addMessage('user', escapeHtml(raw), raw);
      const entries = Object.entries(state.MACROS).sort(([a], [b]) => a.localeCompare(b));
      if (!entries.length) {
        addMessage('bot', 'No macros defined. Use <code>/macro-create &lt;name&gt;</code> to create one.');
        return;
      }
      // Optional name argument: set the default directly without showing the picker.
      // A leading # (how macros are invoked) is accepted and stripped.
      const arg = parts.slice(1).join(' ').replace(/^#/, '').trim();
      if (arg) {
        if (!Object.prototype.hasOwnProperty.call(state.MACROS, arg)) {
          addMessage('bot', `<span style="color:var(--danger)">⚠ Macro <code>#${escapeHtml(arg)}</code> does not exist — use <code>/macro-list</code> to see defined macros.</span>`);
          return;
        }
        state.defaultMacro = arg;
        persistDefaultMacro(arg);
        addMessage('bot', `Default macro set to <code>#${escapeHtml(arg)}</code> — the 🤖 button on images will now run it.`);
        return;
      }
      const bubble = addMessage('bot', '').parentElement.querySelector('.bubble');
      const header = document.createElement('strong');
      header.textContent = 'Select default macro for the 🤖 button:';
      const selList = document.createElement('div');
      selList.className = 'sel-list';
      selList.style.cssText = 'margin-top:8px;gap:4px';

      entries.forEach(([name, macroStepList]) => {
        const isCur = name === state.defaultMacro;
        const btn = document.createElement('button');
        btn.className = 'sel-btn' + (isCur ? ' current' : '');
        btn.innerHTML = `<code>#${escapeHtml(name)}</code> <span style="color:var(--g-700)">— ${macroStepList.length} step(s)</span>${isCur ? ' <span style="color:var(--neon)">✓</span>' : ''}`;
        btn.addEventListener('click', () => {
          state.defaultMacro = name;
          persistDefaultMacro(name);
          bubble.innerHTML = `Default macro set to <code>#${escapeHtml(name)}</code> — the 🤖 button on images will now run it.`;
          scrollBottom();
        });
        selList.appendChild(btn);
      });

      if (state.defaultMacro) {
        const clearBtn = document.createElement('button');
        clearBtn.className = 'sel-btn';
        clearBtn.style.cssText = 'color:var(--danger);margin-top:4px';
        clearBtn.textContent = '✕ Clear default macro';
        clearBtn.addEventListener('click', () => {
          state.defaultMacro = null;
          persistDefaultMacro(null);
          bubble.innerHTML = 'Default macro cleared — the 🤖 button will show an error until a new one is set.';
          scrollBottom();
        });
        selList.appendChild(clearBtn);
      }

      bubble.appendChild(header);
      bubble.appendChild(selList);
      scrollBottom();
    },
  },
];
