// Slash commands: parse a line, look it up in the registry and run it. The commands
// themselves live in commands/<area>.js.

import { registry } from './commands/index.js';
import { state, resetSettings } from './state.js';
import { notifyCharacterSheetChanged } from './charsheet.js';
import { escapeHtml, expandAliases } from './utils.js';
import { messagesEl, addMessage, sendBtn } from './dom.js';
import { closeEditStage } from './edit_stage.js';
import { leaveLlmChat } from './llm_chat.js';
import { setDefaultMacro } from './commands/default_macro.js';

export function makeCommandHandler(deps) {
  // Reset all per-tab state and start recording into a fresh temporary chat, of kind
  // 'image' or 'llm'. This is the logic behind the sidebar's "new chat" button (sidebar.js calls
  // deps.newChat()); it used to also back the removed /chat-new slash command.
  // Defined inside makeCommandHandler so it closes over the `deps` param.
  function newChat(kind = 'image') {
    closeEditStage();
    leaveLlmChat();
    state.chatKind = kind;
    state.pendingConfirm = null;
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
    state.llmChat = kind === 'llm' ? { system: '', model: null, web: false } : null;
    notifyCharacterSheetChanged();
    state.fauxFullscreenEls.clear();
    document.body.style.overflow = '';
    resetSettings(state);
    // One-shot seed pin (/getseed, or the right-click "Copy seed"): a new chat is a
    // clean slate, and a pin left over from the previous one would silently
    // reproduce its image here. restoreSession clears it for the same reason.
    state.reuseSeed = null;
    state.iterationsFromSequence = false;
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
    addMessage('bot', kind === 'llm'
      ? 'New LLM chat. Ask anything, and drop in pictures or videos to talk about them. <code>/help</code> says more.'
      : 'New chat started. Describe the image you\'d like to generate.');
    document.dispatchEvent(new CustomEvent('chats-changed'));
  }

  function runDefaultMacroOnImage(url) {
    if (!state.defaultMacro) {
      addMessage('bot', '<span style="color:var(--danger)">⚠ No default macro set for this chat — use <code>/macro-set-default</code> to choose one.</span>');
      return Promise.resolve();
    }
    const name = state.defaultMacro;
    const macroSteps = state.MACROS[name];
    if (!macroSteps || !macroSteps.length) {
      setDefaultMacro(null);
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

  // An LLM chat runs only the commands marked for it, unless `anyChat` is set.
  function handleSlashCommand(raw, { anyChat = false } = {}) {
    const parts = raw.trim().split(/\s+/);
    const cmd   = parts[0].toLowerCase();
    const command = registry.get(cmd);
    if (!command) {
      addMessage('user', escapeHtml(raw), raw);
      addMessage('bot', `Unknown command <code>${escapeHtml(cmd)}</code> — type <code>/help</code> for available commands.`);
      return;
    }
    const inLlmChat = state.chatKind === 'llm';
    if (inLlmChat && !command.llmChat && !anyChat) {
      addMessage('user', escapeHtml(raw), raw);
      addMessage('bot', `<code>${escapeHtml(cmd)}</code> only works in an image chat. <code>/help</code> lists what works here.`);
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
      commands: inLlmChat ? registry.list.filter(c => c.llmChat) : registry.list,
    });
  }

  return { handleSlashCommand, runDefaultMacroOnImage, newChat };
}
