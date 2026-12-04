// Slash commands: parse a line, look it up in the registry and run it. The commands
// themselves live in commands/<area>.js.

import { registry } from './commands/index.js';
import { state, DEFAULT_DENOISE, newReferences } from './state.js';
import { notifyCharacterSheetChanged } from './charsheet.js';
import { DEFAULT_VIDEO_SETTINGS, escapeHtml, expandAliases } from './utils.js';
import { messagesEl, addMessage, sendBtn } from './dom.js';
import { persistDefaultMacro } from './commands/default_macro.js';

export function makeCommandHandler(deps) {
  // Reset all per-tab state and start recording into a fresh temporary chat.
  // This is the logic behind the sidebar's "new chat" button (sidebar.js calls
  // deps.newChat()); it used to also back the removed /chat-new slash command.
  // Defined inside makeCommandHandler so it closes over the `deps` param.
  function newChat() {
    state.history.length = 0;
    state.historyIdx = -1;
    state.savedDraft = '';
    state.sessionImages.length = 0;
    for (const k of Object.keys(state.imagePrompts)) delete state.imagePrompts[k];
    for (const k of Object.keys(state.imageVideoMeta)) delete state.imageVideoMeta[k];
    for (const k of Object.keys(state.videoSources)) delete state.videoSources[k];
    state.lastSequence = null;
    state.videoStory = null;
    document.dispatchEvent(new CustomEvent('video-story-changed'));
    state.characterSheet = null;
    notifyCharacterSheetChanged();
    state.fauxFullscreenEls.clear();
    document.body.style.overflow = '';
    state.currentServer = null;
    state.currentWorkflow = null;
    state.currentFaceWorkflow = null;
    state.currentUpscaleWorkflow = null;
    state.currentImage2ImageWorkflow = null;
    state.currentImage2VideoWorkflow = null;
    state.currentText2VideoWorkflow = null;
    state.t2vMode = false;
    state.currentInpaintingWorkflow = null;
    state.currentRemovalWorkflow = null;
    state.lastFaceDetailPrompt = null;
    state.lastVideoMeta = null;
    state.lastInpaintingPrompt = null;
    state.extraPrompt = null;
    state.currentResolution = { width: 1365, height: 768 };
    state.currentGenerationSteps = null;
    state.currentDenoise = { ...DEFAULT_DENOISE };
    state.currentVideoSettings = { ...DEFAULT_VIDEO_SETTINGS };
    state.videoLock = 'fps';
    state.currentVideoSteps = null;
    // One-shot seed pin (/getseed, or the right-click "Copy seed"): a new chat is a
    // clean slate, and a pin left over from the previous one would silently
    // reproduce its image here. restoreSession clears it for the same reason.
    state.reuseSeed = null;
    state.iterations = 1;
    state.iterationsFromSequence = false;
    state.sequenceReplacements = [];
    state.image2imageReplacements = [];
    state.image2imageOverridePrompt = null;
    state.image2videoReplacements = [];
    state.image2videoOverridePrompt = null;
    state.references = newReferences();
    state.faceDetailReplacements = [];
    state.faceSuperN = 1;
    state.faceMultiPrompts = [null, null, null, null];
    state.faceMultiMargin = 20;
    state.autoFaceDetail = false;
    state.autoVideoSequence = false;
    state.videoStoryAuto = false;
    // Recording is always on: start the new chat recording into a fresh
    // temporary name rather than continuing to append to the previous one.
    // Detach (without cancelling) any sequence run this tab was watching —
    // the server-side job keeps running and appending to its own chat,
    // recoverable later via the sidebar, but this tab stops rendering its
    // events into the fresh chat we're about to build.
    deps.detachActiveSequenceRun();
    state.recordingName = deps.newTempSessionName();
    messagesEl.innerHTML = '';
    deps.updateHeaderStatus();
    addMessage('bot', 'New chat started. Describe the image you\'d like to generate.');
    document.dispatchEvent(new CustomEvent('chats-changed'));
  }

  function runDefaultMacroOnImage(url) {
    if (!state.defaultMacro) {
      addMessage('bot', '<span style="color:var(--danger)">⚠ No default macro set — use <code>/macro-set-default</code> to choose one.</span>');
      return Promise.resolve();
    }
    const name = state.defaultMacro;
    const macroSteps = state.MACROS[name];
    if (!macroSteps || !macroSteps.length) {
      state.defaultMacro = null;
      persistDefaultMacro(null);
      addMessage('bot', `<span style="color:var(--danger)">⚠ Default macro <code>#${escapeHtml(name)}</code> no longer exists — use <code>/macro-set-default</code> to choose a new one.</span>`);
      return Promise.resolve();
    }
    if (sendBtn.disabled) return Promise.resolve();
    addMessage('user', `🤖 #${escapeHtml(name)}`, null);
    sendBtn.disabled = true;
    // Slash commands like /i2i and /upscale always operate on the last
    // entry in sessionImages. Move the target URL to the end so they pick the
    // right image instead of whatever was generated most recently.
    const sidx = state.sessionImages.indexOf(url);
    if (sidx !== -1 && sidx !== state.sessionImages.length - 1) {
      state.sessionImages.splice(sidx, 1);
      state.sessionImages.push(url);
    }
    return (async () => {
      for (const rawStep of macroSteps) {
        const step = rawStep.replace(/<PARAM>/gi, url);
        if (step.startsWith('/')) {
          await handleSlashCommand(step);
        } else {
          const prompt = expandAliases(step, state.ALIASES);
          addMessage('user', escapeHtml(prompt), prompt);
          const ok = await deps.runGeneration(prompt, '');
          if (!ok) break;
        }
      }
      sendBtn.disabled = false;
    })();
  }

  function handleSlashCommand(raw) {
    const parts = raw.trim().split(/\s+/);
    const cmd   = parts[0].toLowerCase();
    const command = registry.get(cmd);
    if (!command) {
      addMessage('user', escapeHtml(raw), raw);
      addMessage('bot', `Unknown command <code>${escapeHtml(cmd)}</code> — type <code>/help</code> for available commands.`);
      return;
    }

    const gridRunners = {
      runFaceDetail:      deps.runFaceDetail,
      runUpscale:         deps.runUpscale,
      runImage2Image:     deps.runImage2Image,
      runDoOver:          deps.runDoOver,
      runImage2Video:     deps.runImage2Video,
      runInpaint:         deps.runInpaint,
      runDefaultMacro:    runDefaultMacroOnImage,
    };

    return command.run({
      raw, parts, cmd, deps, gridRunners, runDefaultMacroOnImage,
      dispatch: handleSlashCommand,
      commands: registry.list,
    });
  }

  return { handleSlashCommand, runDefaultMacroOnImage, newChat };
}
