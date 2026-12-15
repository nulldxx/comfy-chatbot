// Still-image commands: face-detail, image2image, upscale, inpainting and seeds.

import {
  buildFaceDetailSteps, escapeHtml, upsertReplacement, applyReplacements, expandWorkflowVariants,
} from '../utils.js';
import { state } from '../state.js';
import { addMessage, scrollBottom } from '../dom.js';
import { openEditStage } from '../edit_stage.js';
import { fetchWorkflowVariants } from './workflow_picker.js';
import { api } from '../api.js';

// /face-detail <N> and /face-detail-session: one server-side batch of face-detail
// steps. Images with no derivable face prompt are skipped with one warning, where the
// old promise chain warned once per image.
function runFaceDetailBatch(images, deps) {
  const { steps, skippedVideos, noPrompt } = buildFaceDetailSteps(images, state);
  if (skippedVideos) {
    addMessage('bot', `Skipping ${skippedVideos} video(s) — face-detail needs a still image.`);
  }
  if (noPrompt) {
    addMessage('bot', `<span style="color:var(--danger)">No LoRA in ${noPrompt === 1 ? 'this image\'s prompt' : `${noPrompt} images' prompts`} — set one with <code>/face-detail-prompt &lt;prompt&gt;</code></span>`);
  }
  return deps.runBatchJob(steps);
}

export const imagesCommands = [
  {
    name: '/edit',
    usage: '/edit',
    summary: 'edit this session\'s images full screen',
    args: '',
    help: 'open the newest image of this session full screen, with the same edit buttons and right-click menu as in the chat; masks, comparisons and progress all stay full screen',
    notes: '← older &nbsp;·&nbsp; → newer &nbsp;·&nbsp; Del deletes &nbsp;·&nbsp; Esc closes &nbsp;·&nbsp; the arrows wait while a job or comparison is open &nbsp;·&nbsp; videos are skipped',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!openEditStage()) addMessage('bot', 'No images in this session yet — generate some first!');
    },
  },
  {
    name: '/i2i-replacement',
    usage: '/i2i-replacement <from> <to>',
    summary: 'add a find→replace for prompt-less /i2i',
    args: ' ',
    help: 'find→replace applied to the original prompt when <code>/i2i</code> runs with no override (no args lists them)',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!parts[1]) {
        if (!state.image2imageReplacements.length) {
          addMessage('bot', `No image2image replacements set.<br>Usage: <code>/i2i-replacement &lt;from&gt; &lt;to&gt;</code> — the first word is the text to find, the rest is what to replace it with. Applied to the original generation prompt when <code>/i2i</code> is run with no prompt.<br><code>/i2i-replacement-reset</code> removes them all.`);
        } else {
          const list = state.image2imageReplacements.map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`).join('<br>');
          addMessage('bot', `<strong>Image2image replacements:</strong><br>${list}<br><br><code>/i2i-replacement-reset</code> removes them all.`);
        }
        return;
      }
      const from = parts[1];
      const to   = parts.slice(2).join(' ');
      if (!to) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a from and a to value, e.g. <code>/i2i-replacement Dog Cat</code></span>');
        return;
      }
      const prevI2i = upsertReplacement(state.image2imageReplacements, from, to);
      addMessage('bot', prevI2i === null
        ? `Replacement added: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>. Applied to the original generation prompt when <code>/i2i</code> runs with no prompt.`
        : `Replacement updated: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code> (was <code>${escapeHtml(prevI2i)}</code>). Applied to the original generation prompt when <code>/i2i</code> runs with no prompt.`);
    },
  },
  {
    name: '/i2i-replacement-reset',
    usage: '/i2i-replacement-reset',
    summary: 'clear all image2image replacements',
    args: '',
    help: 'clear all image2image replacements',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.image2imageReplacements = [];
      addMessage('bot', 'Image2image replacements cleared.');
    },
  },
  {
    name: '/face-detail-replacement',
    usage: '/face-detail-replacement <from> <to>',
    summary: 'add a find→replace applied to face-detail prompts',
    args: ' ',
    help: 'find→replace applied to every face-detail prompt (override or derived) before it is run (no args lists them)',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!parts[1]) {
        if (!state.faceDetailReplacements.length) {
          addMessage('bot', `No face-detail replacements set.<br>Usage: <code>/face-detail-replacement &lt;from&gt; &lt;to&gt;</code> — the first word is the text to find, the rest is what to replace it with. Applied to each face-detail prompt before it is run.<br><code>/face-detail-replacement-reset</code> removes them all.`);
        } else {
          const list = state.faceDetailReplacements.map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`).join('<br>');
          addMessage('bot', `<strong>Face-detail replacements:</strong><br>${list}<br><br><code>/face-detail-replacement-reset</code> removes them all.`);
        }
        return;
      }
      const from = parts[1];
      const to   = parts.slice(2).join(' ');
      if (!to) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a from and a to value, e.g. <code>/face-detail-replacement Dog Cat</code></span>');
        return;
      }
      const prevFd = upsertReplacement(state.faceDetailReplacements, from, to);
      addMessage('bot', prevFd === null
        ? `Replacement added: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>. Applied to each face-detail prompt before it is run.`
        : `Replacement updated: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code> (was <code>${escapeHtml(prevFd)}</code>). Applied to each face-detail prompt before it is run.`);
    },
  },
  {
    name: '/face-detail-replacement-reset',
    usage: '/face-detail-replacement-reset',
    summary: 'clear all face-detail replacements',
    args: '',
    help: 'clear all face-detail replacements',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.faceDetailReplacements = [];
      addMessage('bot', 'Face-detail replacements cleared.');
    },
  },
  {
    name: '/face-detail-auto',
    usage: '/face-detail-auto',
    summary: 'auto-run face-detail on every new generation',
    args: '',
    help: 'automatically run a face-detail pass on every new generation, <code>/sequence</code> and <code>/video-sequence</code> shots included (silently replaces the image; skips prompts with no <code>&lt;lora:…&gt;</code> tag and videos)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.autoFaceDetail = true;
      addMessage('bot', 'Auto face-detail enabled — a face-detailing pass now runs automatically on each new generation (images with no <code>&lt;lora:…&gt;</code> tag are left as-is).');
    },
  },
  {
    name: '/face-detail-auto-reset',
    usage: '/face-detail-auto-reset',
    summary: 'stop auto-running face-detail on new generations',
    args: '',
    help: 'stop auto-running face-detail on new generations',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.autoFaceDetail = false;
      addMessage('bot', 'Auto face-detail disabled.');
    },
  },
  {
    name: '/i2i-set-prompt',
    usage: '/i2i-set-prompt <prompt>',
    summary: 'set an override prompt for prompt-less /i2i',
    args: ' ',
    help: 'override prompt used by <code>/i2i</code> and the 🎨 button instead of each image\'s original prompt (handy after a <code>/review</code>); no args shows it',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      const override = raw.slice('/i2i-set-prompt'.length).trim();
      if (!override) {
        if (state.image2imageOverridePrompt) {
          addMessage('bot', `Current image2image override prompt: <code>${escapeHtml(state.image2imageOverridePrompt)}</code><br>Usage: <code>/i2i-set-prompt &lt;prompt&gt;</code> — overrides the per-image original prompt when <code>/i2i</code> (or the 🎨 button) runs without its own prompt. <code>/i2i-set-prompt-reset</code> clears it.`);
        } else {
          addMessage('bot', 'No image2image override prompt set.<br>Usage: <code>/i2i-set-prompt &lt;prompt&gt;</code> — overrides the per-image original prompt when <code>/i2i</code> (or the 🎨 button) runs without its own prompt. Useful after a <code>/review</code> when the original prompts aren\'t available.');
        }
        return;
      }
      state.image2imageOverridePrompt = override;
      addMessage('bot', `Image2image override prompt set: <code>${escapeHtml(override)}</code>. It will be used by <code>/i2i</code> and the 🎨 button until cleared with <code>/i2i-set-prompt-reset</code>.`);
    },
  },
  {
    name: '/i2i-set-prompt-reset',
    usage: '/i2i-set-prompt-reset',
    summary: 'clear the image2image override prompt',
    args: '',
    help: 'clear the override prompt',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.image2imageOverridePrompt = null;
      addMessage('bot', 'Image2image override prompt cleared.');
    },
  },
  {
    name: '/getseed',
    usage: '/getseed',
    summary: 'reuse the last generation\'s seed on the next t2i/i2v/t2v run',
    args: '',
    help: 'reuse the seed from the last t2i/i2v/t2v generation on the next such run, to reproduce or tweak it',
    notes: 'one-shot: reverts to random seeds after the next generation &nbsp;·&nbsp; <code>/getseed-reset</code> cancels a pending reuse &nbsp;·&nbsp; to take the seed of a <em>specific</em> image rather than the most recent one, right-click it and choose <em>Copy seed</em>',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      api('/api/last-seed')
        .then(data => {
          if (data.seed == null) {
            addMessage('bot', 'No seed remembered yet — generate an image or video (t2i, i2v or t2v) first, then run <code>/getseed</code>.');
            return;
          }
          state.reuseSeed = data.seed;
          addMessage('bot', `🎲 The next generation (t2i, i2v or t2v) will reuse seed <code>${data.seed}</code>. It reverts to random seeds afterwards.`);
        })
        .catch(() => addMessage('bot', '<span style="color:var(--danger)">⚠ Could not fetch the last seed.</span>'));
    },
  },
  {
    name: '/getseed-reset',
    usage: '/getseed-reset',
    summary: 'cancel a pending /getseed seed reuse',
    args: '',
    help: 'cancel a pending <code>/getseed</code> seed reuse',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.reuseSeed = null;
      addMessage('bot', 'Seed reuse cleared — the next generation uses a fresh random seed.');
    },
  },
  {
    name: '/inpainting-prompt',
    usage: '/inpainting-prompt <prompt>',
    summary: 'set the prompt used by the inpaint button',
    args: ' ',
    help: 'set the prompt used by the 🩹 inpaint button; no args clears it',
    run({ raw }) {
      const prompt = raw.slice('/inpainting-prompt'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!prompt) {
        state.lastInpaintingPrompt = null;
        addMessage('bot', 'Inpainting prompt cleared — the 🩹 button will show an error until a new one is set.');
        return;
      }
      state.lastInpaintingPrompt = prompt;
      addMessage('bot', `Inpainting prompt set — the 🩹 button will use <code>${escapeHtml(prompt)}</code>.`);
    },
  },
  {
    name: '/generation-add-prompt',
    usage: '/generation-add-prompt <prompt>',
    summary: 'append extra text/LoRAs to every image generation (no arg = clear)',
    args: ' ',
    help: 'silently append extra text to every image generation prompt before it is sent (may include <code>&lt;lora:…&gt;</code> tags); no args clears it',
    notes: 'applies only to base image generation, not face-detail/upscale/inpaint/image2image/image2video; saved with the session',
    run({ raw }) {
      const prompt = raw.slice('/generation-add-prompt'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!prompt) {
        state.extraPrompt = null;
        addMessage('bot', 'Extra generation prompt cleared — prompts are sent as typed.');
        return;
      }
      state.extraPrompt = prompt;
      addMessage('bot', `Extra generation prompt set — <code>${escapeHtml(prompt)}</code> will be appended to every image generation (LoRA tags included).`);
    },
  },
  {
    name: '/i2i',
    usage: '/i2i [N]',
    summary: 'image2image the last N images (default 1)',
    args: ' ',
    help: 're-run an image2image workflow over the last N images (default 1), each from its own original prompt, or the override prompt if set',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No image from this session for image2image — generate one first.');
        return;
      }
      const i2iArg = raw.slice('/i2i'.length).trim();
      if (i2iArg !== '' && !/^\d+$/.test(i2iArg)) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ <code>/i2i</code> takes only a number (how many recent images to process). To use a custom prompt, set one with <code>/i2i-set-prompt &lt;prompt&gt;</code> first.</span>');
        return;
      }
      const i2iN = i2iArg !== '' ? parseInt(i2iArg, 10) : 1;
      if (i2iN < 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/i2i</code> or <code>/i2i &lt;N&gt;</code></span>');
        return;
      }
      const i2iTargets = state.sessionImages.slice(-i2iN);
      let i2iChain = Promise.resolve();
      let i2iAborted = false;
      i2iTargets.forEach(img => {
        i2iChain = i2iChain.then(() => {
          if (i2iAborted) return;
          let prompt;
          if (state.image2imageOverridePrompt) {
            prompt = state.image2imageOverridePrompt;
          } else {
            const orig = state.imagePrompts[img];
            if (!orig) {
              i2iAborted = true;
              addMessage('bot', '<span style="color:var(--danger)">No original prompt for this image — set one with <code>/i2i-set-prompt &lt;prompt&gt;</code></span>');
              return;
            }
            prompt = applyReplacements(orig, state.image2imageReplacements);
          }
          addMessage('user', 'Image2image: ' + escapeHtml(prompt), prompt);
          return deps.runImage2Image(prompt, img);
        });
      });
      return i2iChain;
    },
  },
  {
    name: '/t2i-workflow-iterate',
    usage: '/t2i-workflow-iterate <prompt>',
    summary: 'run a prompt against several image generation workflows',
    args: ' ',
    help: 'tick several image generation workflows (or models within one), then run the prompt against each one',
    notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry',
    run({ raw, deps }) {
      const master = raw.slice('/t2i-workflow-iterate'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!master) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a prompt, e.g. <code>/t2i-workflow-iterate a cat astronaut</code> — then tick the workflows to run it against</span>');
        return;
      }
      const bubble = addMessage('bot', '<div class="status-text">Loading workflows…</div>').parentElement.querySelector('.bubble');
      api('/api/workflows').then(workflows => {
        if (!workflows.length) {
          bubble.innerHTML = 'No workflows available.';
          return null;
        }
        // Each workflow may offer several models; ask for them all at once so the
        // list can show one tick box per model. A failure yields [] (bare workflow).
        bubble.innerHTML = '<div class="status-text">Loading models\u2026</div>';
        return Promise.all(workflows.map(wf => fetchWorkflowVariants('generation', wf)))
          .then(variants => ({ workflows, variants }));
      }).then(loaded => {
        if (!loaded) return;
        const entries = expandWorkflowVariants(loaded.workflows, loaded.variants);
        const rowStyle = 'display:flex;align-items:center;gap:8px;font-size:0.9rem;color:var(--g-300);cursor:pointer';
        let html = `<strong>Run against which workflows?</strong>
          <div style="font-size:0.8rem;color:var(--g-400);margin:4px 0 8px">Prompt: <code>${escapeHtml(master)}</code></div>
          <div class="sel-list">`;
        entries.forEach((e, i) => {
          if (e.model === null) {
            html += `<label class="wfi-row" style="${rowStyle}">
                       <input type="checkbox" class="wfi-check" value="${escapeHtml(e.wire)}" id="wfi-${i}">
                       ${escapeHtml(e.workflow)}
                     </label>`;
            return;
          }
          // A multi-model workflow: a header naming it, then an indented row per model.
          if (e.isDefault) {
            html += `<div class="wfi-group" style="font-size:0.9rem;color:var(--g-300)">${escapeHtml(e.workflow)}</div>`;
          }
          html += `<label class="wfi-row" style="${rowStyle};padding-left:22px">
                     <input type="checkbox" class="wfi-check" value="${escapeHtml(e.wire)}" data-label="${escapeHtml(`${e.workflow}@${e.model}`)}" id="wfi-${i}">
                     ${escapeHtml(e.model)}${e.isDefault ? ' <span style="color:var(--g-700);font-size:0.85em">(default)</span>' : ''}
                   </label>`;
        });
        html += `</div>
          <button class="sel-btn wfi-go" style="margin-top:10px">Generate</button>`;
        bubble.innerHTML = html;

        const goBtn = bubble.querySelector('.wfi-go');
        goBtn.addEventListener('click', () => {
          // The label names the model even for a default (bare-wire) pick, so runs of
          // the same workflow are distinguishable in the chat.
          const selected = [...bubble.querySelectorAll('.wfi-check:checked')]
            .map(c => ({ wire: c.value, label: c.dataset.label || c.value }));
          if (!selected.length) {
            if (!bubble.querySelector('.wfi-warn')) {
              const warn = document.createElement('div');
              warn.className = 'wfi-warn';
              warn.style.cssText = 'color:var(--danger);font-size:0.82rem;margin-top:6px';
              warn.textContent = '⚠ Tick at least one workflow.';
              bubble.appendChild(warn);
            }
            return;
          }
          bubble.querySelectorAll('.wfi-check, .wfi-go').forEach(el => { el.disabled = true; });
          const warn = bubble.querySelector('.wfi-warn');
          if (warn) warn.remove();
          bubble.insertAdjacentHTML('beforeend',
            `<div class="status-text" style="margin-top:8px">Generating <strong style="color:var(--neon)">${selected.length}</strong> run(s)…</div>`);

          deps.runBatchJob(selected.map((sel, i) => ({
            kind: 't2i', prompt: master, workflow: sel.wire,
            label: ` — ${sel.label} (${i + 1}/${selected.length})`,
          })));
        });
        scrollBottom();
      }).catch(() => { bubble.innerHTML = '<span style="color:var(--danger)">Failed to load workflows.</span>'; });
    },
  },
  {
    name: '/face-detail-prompt',
    usage: '/face-detail-prompt <prompt>',
    summary: 'set the prompt the face-detail icons use',
    args: ' ',
    help: 'set the prompt the per-image face (&#128100;) icons use; otherwise each icon derives one from that image\'s own prompt (needs a <code>&lt;lora:…&gt;</code> tag)',
    run({ raw }) {
      const prompt = raw.slice('/face-detail-prompt'.length).trim();
      addMessage('user', escapeHtml(raw), raw);
      if (!prompt) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide a prompt, e.g. <code>/face-detail-prompt a clear, detailed face &lt;lora:name:strength&gt;</code></span>');
        return;
      }
      if (!/<lora:[^>]+>/i.test(prompt)) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ <code>/face-detail-prompt</code> needs a LoRA tag in the prompt, e.g. <code>/face-detail-prompt a clear, detailed face &lt;lora:name:strength&gt;</code> — type <code>/lora</code> to find one.</span>');
        return;
      }
      state.lastFaceDetailPrompt = prompt;
      addMessage('bot', `Face-detail prompt set — the face icons will use <code>${escapeHtml(prompt)}</code>.`);
    },
  },
  {
    name: '/face-detail-prompt-reset',
    usage: '/face-detail-prompt-reset',
    summary: 'clear the override; derive prompts again',
    args: '',
    help: 'clear that override so the face icons derive a prompt from each image again',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.lastFaceDetailPrompt = null;
      addMessage('bot', 'Face-detail prompt cleared — the face icons will derive a prompt from each image again.');
    },
  },
  {
    name: '/upscale',
    usage: '/upscale [N]',
    summary: 'upscale the last N images (default 1, no prompt)',
    args: ' ',
    help: 'run an upscaler workflow over the last N generated images (default 1, no prompt needed)',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No image from this session to upscale — generate one first.');
        return;
      }
      const upscaleArg = raw.slice('/upscale'.length).trim();
      const upscaleN = upscaleArg ? parseInt(upscaleArg, 10) : 1;
      if (isNaN(upscaleN) || upscaleN < 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/upscale</code> or <code>/upscale &lt;N&gt;</code> — upscale the last N images</span>');
        return;
      }
      const upscaleTargets = state.sessionImages.slice(-upscaleN);
      let upscaleChain = Promise.resolve();
      upscaleTargets.forEach(img => { upscaleChain = upscaleChain.then(() => deps.runUpscale(img)); });
      return upscaleChain;
    },
  },
  {
    name: '/face-detail-session',
    usage: '/face-detail-session',
    summary: 'face-detail every image from this session',
    args: '',
    help: 'face-detail every image from this session, one after another',
    notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No images from this session to face-detail — generate some first.');
        return;
      }
      return runFaceDetailBatch(state.sessionImages.slice(), deps);
    },
  },
  {
    name: '/face-detail',
    usage: '/face-detail [N]',
    summary: 'face-detail the last N images (default 1)',
    args: ' ',
    help: 'run face-detail over the last N images (default 1); uses <code>/face-detail-prompt</code> override or derives from each image\'s prompt',
    notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No image from this session to face-detail — generate one first.');
        return;
      }
      const fdArg = raw.slice('/face-detail'.length).trim();
      const fdN = fdArg ? parseInt(fdArg, 10) : 1;
      if (isNaN(fdN) || fdN < 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/face-detail</code> or <code>/face-detail &lt;N&gt;</code> — face-detail the last N images</span>');
        return;
      }
      return runFaceDetailBatch(state.sessionImages.slice(-fdN), deps);
    },
  },
  {
    name: '/face-detail-super',
    usage: '/face-detail-super <N>',
    summary: 'N-variation face detail: face icon shows a tile picker (1 = off)',
    args: ' ',
    help: 'put the face (&#128100;) icon into N-variation mode: it runs the detailer N (2–16) times and shows a tile picker cropped to the face; pick the best one. <code>/face-detail-super 1</code> restores the normal before/after slider',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      const fsArg = raw.slice('/face-detail-super'.length).trim();
      const fsN = fsArg ? parseInt(fsArg, 10) : NaN;
      if (isNaN(fsN) || fsN < 1 || fsN > 16 || String(fsN) !== fsArg) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/face-detail-super &lt;N&gt;</code> — make the face icon produce N (2–16) detailer variations with a tile picker; <code>/face-detail-super 1</code> restores the normal before/after slider</span>');
        return;
      }
      state.faceSuperN = fsN;
      if (fsN === 1) {
        addMessage('bot', 'Face detail restored to single-pass before/after mode.');
      } else {
        addMessage('bot', `Face icon now runs <b>${fsN}</b> detailer variations and shows a tile picker. Use <code>/face-detail-super 1</code> to go back to the normal slider.`);
      }
    },
  },
  {
    name: '/lora',
    usage: '/lora',
    summary: 'fuzzy-find a LoRA to insert',
    args: ' ',
    help: 'fuzzy-find a LoRA to insert (works anywhere in a prompt)',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      addMessage('bot', 'Type <code>/lora</code> followed by a search term while writing a prompt, then pick a LoRA from the list — it inserts a <code>&lt;lora:name:strength&gt;</code> tag at the cursor.');
    },
  },
];
