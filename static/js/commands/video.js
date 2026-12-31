// Image-to-video, text-to-video, references and character sheet commands.

import { addMessage } from '../dom.js';
import { escapeHtml, upsertReplacement, buildI2vSteps, isVideoUrl } from '../utils.js';
import { openCharacterSheet } from '../charsheet.js';
import { state, activeWorkflow } from '../state.js';
import { renderReferencesTable } from './references_table.js';

export const videoCommands = [
  {
    name: '/character-sheet',
    usage: '/character-sheet',
    summary: 'turn a portrait into a 3840×2160 character sheet with the image2image workflow',
    args: '',
    help: 'build a 3840×2160 character sheet (portrait, front/side/rear full body, three expressions) from one head-and-shoulders portrait, using the image2image workflow',
    notes: 'drag a chat image or drop a desktop file into the top box &nbsp;·&nbsp; prompts are editable &nbsp;·&nbsp; ↺ on a panel re-runs just that panel &nbsp;·&nbsp; Generate reuses every panel already made and re-composites the sheet &nbsp;·&nbsp; the i2i template needs <code>&lt;WIDTH&gt;</code>/<code>&lt;HEIGHT&gt;</code> for the panel shapes &nbsp;·&nbsp; saved with the chat',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      openCharacterSheet(deps);
    },
  },
  {
    name: '/i2v-replacement',
    usage: '/i2v-replacement <from> <to>',
    summary: 'add a find→replace for prompt-less /i2v',
    args: ' ',
    help: 'find→replace applied to the original prompt when <code>/i2v</code> runs with no override (no args lists them)',
    run({ raw, parts }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!parts[1]) {
        if (!state.image2videoReplacements.length) {
          addMessage('bot', `No image2video replacements set.<br>Usage: <code>/i2v-replacement &lt;from&gt; &lt;to&gt;</code> — the first word is the text to find, the rest is what to replace it with. Applied to the original generation prompt when <code>/i2v</code> is run with no prompt.<br><code>/i2v-replacement-reset</code> removes them all.`);
        } else {
          const list = state.image2videoReplacements.map(([f, t]) => `<code>${escapeHtml(f)}</code> → <code>${escapeHtml(t)}</code>`).join('<br>');
          addMessage('bot', `<strong>Image2video replacements:</strong><br>${list}<br><br><code>/i2v-replacement-reset</code> removes them all.`);
        }
        return;
      }
      const from = parts[1];
      const to   = parts.slice(2).join(' ');
      if (!to) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Provide both a from and a to value, e.g. <code>/i2v-replacement Dog Cat</code></span>');
        return;
      }
      const prevI2v = upsertReplacement(state.image2videoReplacements, from, to);
      addMessage('bot', prevI2v === null
        ? `Replacement added: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code>. Applied to the original generation prompt when <code>/i2v</code> runs with no prompt.`
        : `Replacement updated: <code>${escapeHtml(from)}</code> → <code>${escapeHtml(to)}</code> (was <code>${escapeHtml(prevI2v)}</code>). Applied to the original generation prompt when <code>/i2v</code> runs with no prompt.`);
    },
  },
  {
    name: '/i2v-replacement-reset',
    usage: '/i2v-replacement-reset',
    summary: 'clear all image2video replacements',
    args: '',
    help: 'clear all image2video replacements',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.image2videoReplacements = [];
      addMessage('bot', 'Image2video replacements cleared.');
    },
  },
  {
    name: '/i2v-set-prompt',
    usage: '/i2v-set-prompt <prompt>',
    summary: 'set an override prompt for prompt-less /i2v',
    args: ' ',
    help: 'override prompt used by <code>/i2v</code> and the 🎬 button instead of each image\'s original prompt; no args shows it',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      const override = raw.slice('/i2v-set-prompt'.length).trim();
      if (!override) {
        if (state.image2videoOverridePrompt) {
          addMessage('bot', `Current image2video override prompt: <code>${escapeHtml(state.image2videoOverridePrompt)}</code><br>Usage: <code>/i2v-set-prompt &lt;prompt&gt;</code> — overrides the per-image original prompt when <code>/i2v</code> (or the 🎬 button) runs without its own prompt. <code>/i2v-set-prompt-reset</code> clears it.`);
        } else {
          addMessage('bot', 'No image2video override prompt set.<br>Usage: <code>/i2v-set-prompt &lt;prompt&gt;</code> — overrides the per-image original prompt when <code>/i2v</code> (or the 🎬 button) runs without its own prompt. Useful after a <code>/review</code> when the original prompts aren\'t available.');
        }
        return;
      }
      state.image2videoOverridePrompt = override;
      addMessage('bot', `Image2video override prompt set: <code>${escapeHtml(override)}</code>. It will be used by <code>/i2v</code> and the 🎬 button until cleared with <code>/i2v-set-prompt-reset</code>.`);
    },
  },
  {
    name: '/i2v-set-prompt-reset',
    usage: '/i2v-set-prompt-reset',
    summary: 'clear the image2video override prompt',
    args: '',
    help: 'clear the override prompt',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      state.image2videoOverridePrompt = null;
      addMessage('bot', 'Image2video override prompt cleared.');
    },
  },
  {
    name: '/references',
    usage: '/references',
    summary: 'open the reference-asset table (images/video/audio for image2video & text2video)',
    args: '',
    help: 'open the reference-asset table — drag chat images/videos or drop desktop image/video/audio files into the slots',
    notes: 'up to 9 reference images + 3 videos (tick the video and/or audio track of each) + 3 standalone audios, capped at 12 files in total (MiniMax H3 R2V) &nbsp;·&nbsp; each row has an on/off switch — off keeps the file but sends nothing and costs nothing &nbsp;·&nbsp; a video costs one file per ticked track &nbsp;·&nbsp; LTX face-ID uses only Image&nbsp;1 (its mandatory reference) &nbsp;·&nbsp; images and videos can be chat media or uploads, standalone audio must be uploaded &nbsp;·&nbsp; persists with the chat session and the <code>/settings-save</code> stack',
    run({ raw }) {
      addMessage('user', escapeHtml(raw), raw);
      renderReferencesTable();
    },
  },
  {
    name: '/t2v',
    usage: '/t2v',
    summary: 'toggle text-to-video mode (plain prompts generate video)',
    args: '',
    help: 'toggle text-to-video mode — while on, a plain prompt generates a video with the text2video workflow instead of an image; type it again to turn it off',
    notes: 'uses <code>/video-settings</code> for duration/fps/resolution &nbsp;·&nbsp; also applies to <code>#macro</code> steps, but <em>not</em> to <code>/sequence-run</code> or <code>/multi-prompt</code>',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      state.t2vMode = !state.t2vMode;
      deps.updateHeaderStatus();
      if (state.t2vMode) {
        const t2vWf = activeWorkflow('text2video');
        const vs = state.currentVideoSettings;
        addMessage('bot', `Text-to-video mode <strong style="color:var(--neon)">ON</strong> — prompts now generate video with <strong style="color:var(--neon)">${escapeHtml(t2vWf || 'the first text2video workflow')}</strong> (${vs.frames} frames @ ${vs.fps} fps, ${vs.width}×${vs.height}). Change it with <code>/t2v-workflow</code> or <code>/video-settings</code>; type <code>/t2v</code> again to turn it off.`);
      } else {
        addMessage('bot', 'Text-to-video mode <strong>OFF</strong> — prompts generate images again.');
      }
    },
  },
  {
    name: '/i2v',
    usage: '/i2v [N]',
    summary: 'image2video the last N images (default 1)',
    args: ' ',
    help: 'run an image2video workflow over the last N images (default 1), each from its own original prompt or the override prompt if set',
    notes: 'runs server-side — keeps going and records to the chat if you close the tab &nbsp;·&nbsp; a failed step pauses for ⟳ retry',
    run({ raw, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (!state.sessionImages.length) {
        addMessage('bot', 'No image from this session for image2video — generate one first.');
        return;
      }
      const i2vArg = raw.slice('/i2v'.length).trim();
      if (i2vArg !== '' && !/^\d+$/.test(i2vArg)) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ <code>/i2v</code> takes only a number (how many recent images to process). To use a custom prompt, set one with <code>/i2v-set-prompt &lt;prompt&gt;</code> first.</span>');
        return;
      }
      const i2vN = i2vArg !== '' ? parseInt(i2vArg, 10) : 1;
      if (i2vN < 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ Usage: <code>/i2v</code> or <code>/i2v &lt;N&gt;</code></span>');
        return;
      }
      // Built up front and run as one server-side batch, so the chain survives the tab
      // closing. As before, the chain stops at the first image with no prompt source.
      const { steps: i2vSteps, skippedVideos: i2vVideos, missingPrompt } =
        buildI2vSteps(state.sessionImages.slice(-i2vN), state);
      if (i2vVideos) {
        addMessage('bot', `Skipping ${i2vVideos} video(s) — image2video needs a still image.`);
      }
      if (missingPrompt) {
        addMessage('bot', '<span style="color:var(--danger)">No original prompt for this image — set one with <code>/i2v-set-prompt &lt;prompt&gt;</code></span>'
          + (i2vSteps.length ? ` Running the ${i2vSteps.length} before it.` : ''));
      }
      return deps.runBatchJob(i2vSteps);
    },
  },
  {
    name: '/video-upscale',
    usage: '/video-upscale',
    summary: 'upscale the most recent video',
    args: '',
    help: 'upscale the most recent video in this chat; the result is added below and the original is kept',
    notes: 'set the size, model and format with <code>/video-upscale-settings</code> &nbsp;·&nbsp; to upscale every new video, tick <em>Upscale automatically</em> in <code>/video-settings</code>',
    run({ raw, parts, deps }) {
      addMessage('user', escapeHtml(raw), raw);
      if (parts.length > 1) {
        addMessage('bot', '<span style="color:var(--danger)">⚠ <code>/video-upscale</code> takes no arguments — see <code>/video-upscale-settings</code></span>');
        return;
      }
      const video = state.sessionImages.findLast(isVideoUrl);
      if (!video) {
        addMessage('bot', 'No video from this session to upscale — generate one first.');
        return;
      }
      return deps.runVideoUpscale(video);
    },
  },
];
