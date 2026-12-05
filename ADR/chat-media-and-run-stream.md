# appendChatImage and attachSequenceRunStream are broken up (#18)

`chat.js` held a 340-line media renderer that built each overlay button by hand, and a
250-line run watcher with an inline handler per event.

## Modules

| Module | Holds |
|---|---|
| `media.js` | `appendChatImage`, the `OVERLAY_ACTIONS` table, button state helpers |
| `dialogs.js` | one prompt-and-slider dialog; the two pre-run dialogs are calls to it |
| `sequence_stream.js` | the run watcher, the per-shot bubble, one function per event, reattach |
| `progress.js` | progress bar helpers, shared with `runGeneration` |

## Decisions

- **Jobs stay in `chat.js`.** `media.js` receives them once through `initChatMedia`, so
  it imports nothing from `chat.js` and can be tested on its own.
- **Two disable helpers.** `whileDisabled` restores the button however the task ends.
  `restoreOnFailure` is for a task whose success removes or replaces the button (delete,
  re-inpaint).
- **Events are split by replay.** `RUN_EVENTS` are always handled; `SHOT_EVENTS` are
  skipped until `caught_up`.
- Class names, DOM order and button behaviour are unchanged.

## Verification

Headless Firefox over WebDriver BiDi drove the app against a stand-in ComfyUI before
and after, recording bubbles, button states and dialogs (generation, each pre-run
dialog and comparison, video redo and last-frame cut, delete failure and retry, batch
runs with retry, cancel and reattach). The two transcripts match. Jest covers the new
modules.

## Not done

`grids.js` and `slideshow.js` still render media separately.
