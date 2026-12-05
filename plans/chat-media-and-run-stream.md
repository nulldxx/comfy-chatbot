# Plan: break up appendChatImage and attachSequenceRunStream (#18)

1. `static/js/dialogs.js`: one builder for the prompt-and-slider pre-run dialog;
   `showI2IDialog` and `showRegenDialog` become two calls to it.
2. `static/js/media.js`: media rendering with a table of overlay actions (class, icon,
   title, media types, holder, visibility rule, click handler) and shared helpers for
   "disable, run, restore". The job runners stay in `chat.js` and are passed in.
3. `static/js/sequence_stream.js`: `attachSequenceRunStream`, the per-shot bubble and
   one function per event type. `static/js/progress.js` holds the progress bar helpers
   it shares with `runGeneration`.
4. Behaviour, class names and DOM order stay as they are.
5. Verify: record the DOM and a set of interactions in headless Chromium against a
   stand-in ComfyUI before the change, and diff after it. Add Jest tests for the new
   modules.
