// Commands for multi-prompt, /sequence, /video-sequence and /video-story.

import { addMessage, sendBtn, scrollBottom } from '../dom.js';
import {
  escapeHtml, expandAliases, videoStoryCount, videoClipSeconds, upsertReplacement,
} from '../utils.js';
import { state, sequenceLlmPayload } from '../state.js';
import { renderVideoStoryTable, notifyVideoStoryChanged } from '../story.js';
import { renderSequenceReview } from '../grids.js';
import { api, streamJob } from '../api.js';

export const sequenceCommands = [
  {
    name: '/multi-prompt',
    usage: '/multi-prompt',
    summary: 'generate images for multiple prompts (one per line)',
    args: '\n',
    help: 'generate images for multiple prompts; paste one prompt per line (Shift+Enter between lines)',
    notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry',
    run({ raw, deps }) {
      const lines = raw.slice('/multi-prompt'.length).split('\n').map(l => l.trim()).filter(Boolean);
      if (!lines.length) {
        addMessage('user', escapeHtml(raw), null);
        addMessage('bot', '<span style="color:var(--danger)">⚠ Paste line-separated prompts after <code>/multi-prompt</code> (use Shift+Enter between lines)</span>');
        return;
      }
      // One server-side batch: each line's shot writes its own user line.
      return deps.runBatchJob(lines.map((prompt, i) => ({
        kind: 't2i', prompt: expandAliases(prompt, state.ALIASES),
        ...(lines.length > 1 ? { label: ` (${i + 1}/${lines.length})` } : {}),
      })));
    },
  },
  {
    name: '/sequence',
    usage: '/sequence <master prompt>',
    summary: 'generate a prompt sequence from a master prompt',
    args: ' ',
    help: 'ask Grok (or the <code>/sequence-llm</code> model) to expand a master prompt into a sequence of prompts, then generate an image for each one after another',
    notes: 'count comes from <code>/iterations</code> (or 15 if iterations is 1) &nbsp;·&nbsp; Grok needs <code>XAI_API_KEY</code> set on the server',
    run({ raw, deps }) {
      const master = expandAliases(raw.slice('/sequence'.length).trim(), state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!master) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a master prompt, e.g. <code>/sequence a woman practising yoga at sunrise</code></span>');
        return;
      }
      const count = state.iterations === 1 ? 15 : state.iterations;
      state.iterationsFromSequence = true;
      sendBtn.disabled = true;
      // The whole run is driven server-side (/api/sequence-run): it expands the
      // master prompt and generates every image, appending each to the recording
      // session so the run survives the browser closing. We just watch it stream.
      return (async () => {
        await deps.runSequenceRunJob(master, count, { video: false });
        sendBtn.disabled = false;
      })();
    },
  },
  {
    name: '/video-sequence',
    usage: '/video-sequence <master prompt>',
    summary: 'like /sequence, plus MiniMax H3 video prompts per shot',
    args: ' ',
    help: 'like <code>/sequence</code>, but the LLM also writes a MiniMax H3 video description &amp; soundscape per shot, plus one background score for the run; turning an image into a video assembles them into an H3 prompt (<code>integrated_multimodal_description</code> / <code>overall_soundscape</code> / <code>non_diegetic_music</code>), with the first-and-last-frame instruction when a 🎞️ end frame is set',
    run({ raw, deps }) {
      const master = expandAliases(raw.slice('/video-sequence'.length).trim(), state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!master) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a master prompt, e.g. <code>/video-sequence a woman dancing in the rain</code></span>');
        return;
      }
      const count = state.iterations === 1 ? 15 : state.iterations;
      state.iterationsFromSequence = true;
      sendBtn.disabled = true;
      // Server-driven like /sequence, but Grok also returns per-shot action/audio,
      // stored as videoMeta against each still so it can later become a video.
      return (async () => {
        await deps.runSequenceRunJob(master, count, { video: true });
        sendBtn.disabled = false;
      })();
    },
  },
  {
    name: '/video-story',
    usage: '/video-story <prompt>',
    summary: 'one continuous story as /iterations video clips — editable table, ⏭ chains them',
    args: ' ',
    help: 'Grok (or the <code>/sequence-llm</code> model) writes one continuous story as <code>/iterations</code> video clips (5 if unset), each picking up where the last clip ends and sized to the <code>/video-settings</code> length; shows an editable table — click a row to make it the current shot, ➕/🗑 under the table insert a blank shot after it or delete it, 📋 on a row copies it for the metadata editor\'s Clone button, and ⏭ on a video cuts its last frame and starts the next shot',
    run({ raw }) {
      const master = expandAliases(raw.slice('/video-story'.length).trim(), state.ALIASES);
      addMessage('user', escapeHtml(raw), raw);
      if (!master) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a story prompt, e.g. <code>/video-story two friends get lost hiking and find a hidden lake</code></span>');
        return;
      }
      const count = videoStoryCount(state.iterations);
      const clipSeconds = videoClipSeconds(state.currentVideoSettings) || 5;
      const bubble = addMessage('bot', `<div class="status-text">Writing a ${count}-clip story…</div>`);
      return api('/api/video-story', {
        json: {
          prompt: master, count, clip_seconds: clipSeconds,
          replacements: state.sequenceReplacements,
          ...sequenceLlmPayload(),
          ...(state.currentServer ? { server: state.currentServer.address, server_os: state.currentServer.os } : {}),
        },
        fallback: 'Could not start the story',
      })
        .then(data => new Promise((resolve, reject) => {
          if (!data.job_id) throw new Error('Could not start the story');
          streamJob(data.job_id, {
            progress: msg => {
              bubble.innerHTML = `<div class="status-text">${escapeHtml(msg.message)}</div>`;
              scrollBottom();
            },
            done: resolve,
            error: msg => reject(new Error(msg.message || 'unknown error')),
            lost: () => reject(new Error('Lost connection to the story job.')),
          });
        }))
        .then(msg => {
          state.videoStory = {
            master,
            clipSeconds: Number(msg.clip_seconds) || clipSeconds,
            items: (msg.items || []).map(it => ({
              description: it.description || '', soundscape: it.soundscape || '', music: it.music || 'N/A',
            })),
            cursor: -1,
          };
          renderVideoStoryTable(bubble);
          notifyVideoStoryChanged();
        })
        .catch(err => {
          bubble.innerHTML = `<span style="color:var(--danger)">⚠ Video story failed: ${escapeHtml(err.message)}</span>`;
          scrollBottom();
        });
    },
  },
  {
    name: '/sequence-llm',
    usage: '/sequence-llm <grok|model>',
    summary: 'choose who writes sequence & story prompts: Grok or a local model',
    args: ' ',
    help: 'choose the LLM behind <code>/sequence</code>, <code>/video-sequence</code> and <code>/video-story</code> for this chat: <code>grok</code> (the default) or a local model such as <code>qwen4-256k:latest</code>, which <code>/llm</code> then uses too (no argument shows the current one)',
    notes: 'a local model runs in ComfyUI through the <code>/llm-workflow</code>, on the chat\'s <code>/server</code> &nbsp;·&nbsp; if it fails, the run stops rather than falling back to Grok',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      const model = raw.trim().slice('/sequence-llm'.length).trim();
      if (!model) {
        addMessage('bot', `Sequence and story prompts are written by <code>${escapeHtml(state.sequenceLlm || 'grok')}</code>.<br>Usage: <code>/sequence-llm &lt;grok|model&gt;</code> — e.g. <code>/sequence-llm qwen4-256k:latest</code>`);
        return;
      }
      if (model.toLowerCase() === 'grok') {
        state.sequenceLlm = null;
        deps.updateHeaderStatus();
        addMessage('bot', 'Sequence and story prompts are now written by <b>Grok</b>. <code>/llm</code> uses its workflow\'s own model.');
        return;
      }
      state.sequenceLlm = model;
      deps.updateHeaderStatus();        // names the model while an /llm-chat is open
      addMessage('bot', `Sequence and story prompts in this chat, and <code>/llm</code>, now use <code>${escapeHtml(model)}</code>, running in ComfyUI. <code>/sequence-llm grok</code> switches back.`);
    },
  },
  {
    name: '/video-story-review',
    usage: '/video-story-review',
    summary: 'show the current video story table again',
    args: '',
    help: 'show the current video story table again',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.videoStory) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ No video story in this chat — use <code>/video-story &lt;prompt&gt;</code> first.</span>');
        return;
      }
      renderVideoStoryTable(addMessage('bot', ''));
    },
  },
  {
    name: '/video-story-reset',
    usage: '/video-story-reset',
    summary: 'clear the video story (hides the ⏭ buttons)',
    args: '',
    help: 'clear the video story (hides the ⏭ buttons)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.videoStory = null;
      notifyVideoStoryChanged();
      addMessage('bot', 'Video story cleared.');
    },
  },
  {
    name: '/video-story-auto',
    usage: '/video-story-auto',
    summary: 'toggle: press ⏭ automatically while story shots remain, running the story unattended',
    args: '',
    help: 'toggle (default off): when a video finishes and the story has a shot left after the cursor, press its ⏭ automatically — runs the whole story clip after clip; stops at the last row or on a failed/cancelled clip',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      state.videoStoryAuto = !state.videoStoryAuto;
      addMessage('bot', state.videoStoryAuto
        ? 'Auto video-story <b>on</b> — whenever a video finishes and the <code>/video-story</code> has a shot left after the cursor, ⏭ is pressed for you, so the story runs clip after clip. Press ⏭ on a video (or 🎬 the opening still) to start. Stops at the last row, on a failed or cancelled clip, or when toggled off.'
        : 'Auto video-story <b>off</b> — the current clip finishes, but no further shots start.');
      deps.updateHeaderStatus();
      document.dispatchEvent(new CustomEvent('video-story-changed'));
    },
  },
  {
    name: '/video-sequence-auto',
    usage: '/video-sequence-auto',
    summary: 'auto-run image2video on every /video-sequence shot (after face-detail)',
    args: '',
    help: 'turn every <code>/video-sequence</code> shot into a video automatically as soon as its still is ready (after <code>/face-detail-auto</code>, if on); runs server-side, so it carries on if the browser closes',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.autoVideoSequence = true;
      addMessage('bot', 'Auto video-sequence enabled — each <code>/video-sequence</code> shot is now turned into a video as soon as its still is ready, using the current image2video workflow, <code>/video-settings</code> and <code>/references</code>' +
        (state.autoFaceDetail ? ' (after the auto face-detail pass).' : '.'));
    },
  },
  {
    name: '/video-sequence-auto-reset',
    usage: '/video-sequence-auto-reset',
    summary: 'stop auto-running image2video on /video-sequence shots',
    args: '',
    help: 'stop auto-running image2video on <code>/video-sequence</code> shots',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.autoVideoSequence = false;
      addMessage('bot', 'Auto video-sequence disabled.');
    },
  },
  {
    name: '/sequence-review',
    usage: '/sequence-review',
    summary: 'show the last sequence\'s prompts in a grid; ▶ to generate one',
    args: '',
    help: 'show the last sequence\'s prompts (with action/audio for a video sequence) in a grid; press ▶ on a row to generate that prompt',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.lastSequence || !state.lastSequence.items.length) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ No sequence has been run yet — use <code>/sequence</code> or <code>/video-sequence</code> first.</span>');
        return;
      }
      const bubble = addMessage('bot', '');
      renderSequenceReview(bubble, state.lastSequence, { runGeneration: deps.runGeneration });
    },
  },
  {
    name: '/sequence-replacement-reset',
    usage: '/sequence-replacement-reset',
    summary: 'clear all sequence replacements',
    args: '',
    help: 'clear all sequence replacements',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.sequenceReplacements = [];
      addMessage('bot', 'Sequence replacements cleared.');
    },
  },
  {
    name: '/sequence-replacement',
    usage: '/sequence-replacement <from> <to>',
    summary: 'add a find→replace applied to the prompts the LLM writes',
    args: ' ',
    help: 'find→replace applied to each prompt the LLM writes — <code>/sequence</code>, <code>/video-sequence</code> and <code>/video-story</code> (no args lists them)',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!parts[1]) {
        if (!state.sequenceReplacements.length) {
          addMessage('bot', `No sequence replacements set.<br>Usage: <code>/sequence-replacement &lt;from&gt; &lt;to&gt;</code> — the first word is the text to find, the rest is what to replace it with. Matching is case-insensitive and preserves the matched case (<code>bird</code>→<code>dog</code>, <code>Bird</code>→<code>Dog</code>). Applied to every prompt <code>/sequence</code>, <code>/video-sequence</code> and <code>/video-story</code> get back from the LLM. Afterwards any repeated <code>&lt;…&gt;</code> tag (e.g. a LoRA tag the replacement added on every match) is kept only at its first occurrence.<br><code>/sequence-replacement-reset</code> removes them all.`);
        } else {
          const list = state.sequenceReplacements.map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`).join('<br>');
          addMessage('bot', `<strong>Sequence replacements:</strong><br>${list}<br><br><code>/sequence-replacement-reset</code> removes them all.`);
        }
        return;
      }
      const from = parts[1];
      const to   = parts.slice(2).join(' ');
      if (!to) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a from and a to value, e.g. <code>/sequence-replacement woman elegant woman in a red dress</code></span>');
        return;
      }
      const prevSeq = upsertReplacement(state.sequenceReplacements, from, to, true);
      addMessage('bot', prevSeq === null
        ? `Replacement added: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>. Applied to every prompt from <code>/sequence</code>.`
        : `Replacement updated: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code> (was <code>${escapeHtml(prevSeq)}</code>). Applied to every prompt from <code>/sequence</code>.`);
    },
  },
];
