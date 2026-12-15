# `/edit`: full-screen editing of the session's images

## Context

Editing happens on 480px thumbnails in the chat. The lightbox is view-only, and A/B comparisons, dialogs and progress all appear inline. `/edit` opens the newest session image full size, with the same overlay buttons and right-click menu. The image stays on screen at the same size through every edit.

**Choices made by the user**
- Controls sit in a reserved strip of about 120px at the bottom. The image box is the same for viewing, masking and comparing.
- Arrows are held while a job is changing the image, or while an A/B choice is pending.
- Left = older, right = newer, as in the lightbox.
- Images only; videos are skipped.

## Approach: promote the chat's own element, don't copy it

`runGeneration` edits by replacing a `.img-wrap` node in place: wrap → slider or tiles → new wrap. So `/edit` puts a `position: fixed` host, `.edit-stage`, **around the real `.img-wrap`, where it already sits in the chat DOM**. Every replacement then lands inside the stage. Button handlers, accept/reject logic, session saving and deletion need no second version. Leaving an image unwraps the host, so the chat is already up to date.

I checked the CSS: no ancestor of a chat bubble has a transform, filter or z-index that would trap a fixed child.

### New `static/js/edit_stage.js`

- **`openEditStage()`**
  - Starts on the last non-video in `state.sessionImages`.
  - Adds `body.edit-mode`, blurs the prompt box (otherwise it would take the arrow keys), and shows ✕, ‹ › and a `3 / 12` counter.
- **`showImage(url)`**
  - Finds the last matching `.img-wrap` in `messagesEl` and wraps it.
  - If the chat has none (its message was dismissed), renders one with `appendChatImage` in a temporary host directly under `messagesEl`, discarded on leaving.
- **`navigate(dir)`** skips videos and wraps at the ends. It does nothing while held.
- **Held** means any of:
  - the stage holds a slider or tile picker instead of an `.img-wrap`;
  - the wrap has the `job-running` class;
  - a pre-run dialog is open.
- **`MutationObserver` on the stage's children** re-reads the current URL and refits after each replacement. If the image was deleted, it shows the neighbour, or closes when none is left.
- **`closeEditStage()`** unwraps everything. Closing mid-job is allowed: the comparison then appears inline in the chat, as today.
- **Size**: a pure `fitBox(natW, natH, availW, availH)` in `utils.js` sets `--edit-w` / `--edit-h`. Small images scale up to fill the box. It is not recalculated while a brush editor is open, because that would skew the mask.

### Progress, errors and forms: the dock

Anything posted with `addMessage` would be hidden behind the stage. While it is open, new messages go into `.edit-dock`, a fixed container in the strip, still inside `messagesEl` so session saving sees them.

- This brings over the live progress bar, ✕ cancel, error messages, the ✏ metadata form, Inspect tables and video previews with no extra code.
- User echo lines and the dock thumbnails' buttons are hidden by CSS. Clicking an image thumbnail shows that image on the stage.
- On close, the messages become ordinary chat messages.
- **Exception to "nothing covers the image"**: the ✏ form and Inspect table are taller than the strip. They grow upwards over the image's lower edge (max 45vh, scrollable) until dismissed.

### Changes to existing files

| File | Change |
|---|---|
| `dom.js` | `setMessageHost(el)`, used by `addMessage` |
| `chat.js` | `runGeneration` toggles `job-running` on `inPlaceWrap`, and leaves the progress bubble in the dock while editing. Keydown handler gets an edit branch. The click-to-lightbox handler is skipped while editing. `restoreSession` closes the stage. |
| `commands.js` | `newChat` closes the stage |
| `media.js` | `crop` dispatches `image-cropped`, so the stage moves to the cropped image. The original is kept, reachable with the arrows. |
| `editors.js` | The crop editor's inline layout styles become classes, so edit mode can put its controls in the strip |
| `commands/images.js` | `/edit` registry entry; says so if the session has no images |
| `chat.css` | `.edit-stage`, `.edit-dock` and the `body.edit-mode` rules below |

**`body.edit-mode` CSS**
- The mask, multi-face, composite and crop editors, and the A/B slider, use the same image box, with their controls in the strip.
- Pre-run dialogs become a single row in the strip with no dark backdrop.
- The slider's own maximise button is hidden.
- `/privacy` does not mask the stage, as with the lightbox.
- The stage sits above the lightbox (300) and below the editors (9999) and right-click menu (10000).

### Keys

- ← older, → newer, Delete deletes, Esc closes.
- All are ignored while typing in a field, or while an editor, dialog or menu is open. Those keep their own Escape, so one press never closes two layers.

### Unchanged

No server changes. 🎬 video jobs and 🤖 macros don't replace the image, so they don't hold the arrows; their results appear in the dock. Pinch zoom stays lightbox-only.

## Steps

1. Save this plan as `plans/edit-fullscreen-command.md`.
2. `fitBox`, `setMessageHost`, `edit_stage.js`, the command and the key handling.
3. Stage, dock and strip CSS; then each editor, dialog and the A/B slider in edit mode.
4. Tests, then `ADR/edit-fullscreen-command.md` and a section in `CLAUDE.md`.

Commit, release and deploy are left until you ask.

## Verification

- **Jest** (`npm run test:js`): `fitBox`; navigation order, video skipping and wrap-around; the held rules; which neighbour shows after a delete; dock routing and restore. The existing media and command tests must still pass.
- **Lint**: `./scripts/lint`, plus `node --check` on each edited JS file (curly-quote pitfall).
- **Real browser**: headless Chromium or Firefox against the app with a stand-in ComfyUI. For face detail (single, multi and super), upscale, i2i, inpaint, remove, re-inpaint, regenerate and crop:
  - measure the image's on-screen box before, during and after, and check it doesn't move (crop changes the shape, so only its position rules apply);
  - try 1, 2, 1+2 and the selective composite;
  - check the arrows are held, then released;
  - check the right-click menu, delete, cancel, a failed job, and closing mid-job;
  - reload the session and check the chat matches what was edited.
- **By you**: one pass with real renders, since the stand-in can't judge how it feels.
