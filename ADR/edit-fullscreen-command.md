# `/edit`: full-screen editing of the session's images

## Context

Editing happened on 480px thumbnails: the lightbox is view-only, and dialogs, progress
and before/after comparisons were all inline. `/edit` opens the newest session image full
screen with the chat's own overlay buttons and right-click menu, and keeps the image on
screen, in the same place, through every edit.

## Decisions

- **The chat's element is promoted, not copied** (`edit_stage.js`). A job edits by
  replacing a `.img-wrap` in place (wrap → slider or tiles → new wrap), so `.edit-stage`,
  a fixed-position host, is put around the real wrap where it sits in the chat. Every
  result lands in the stage by itself, and leaving an image only removes the host.
  Nothing between a bubble and the page may gain a `transform`, `filter` or `contain`:
  that would trap the fixed host.
- **An image whose message was dismissed** is rendered in a stage directly under
  `#messages`. If a job still holds it on leaving, it is given a message for the result.
- **One box for every state.** `fitBox` sets `--edit-x/y/w/h` on `<body>`; the image, the
  slider and the mask, multi-face and composite editors all use it. The crop editor
  computes the same box itself. `--edit-strip` at the bottom is reserved for controls.
  The box isn't recalculated while an editor is open, because the mask would be skewed.
- **No blink.** The last loaded picture stays painted as the stage's background until its
  replacement has loaded.
- **The dock.** `setMessageHost` sends new chat messages to `.edit-dock`, so progress,
  cancel, errors, the ✏ form and Inspect needed no second version. It is inside
  `#messages`, so session saving sees it. Moving to another image, ⤓ or closing hands
  finished messages back to the chat. The ✏ form and Inspect table are taller than the
  strip and do cover the image's lower edge.
- **Arrows are held** while the content is not a plain image, has `.job-running`
  (`runGeneration`, the media a job will replace) or has a dialog open. Video jobs and
  macros don't replace the image, so they don't hold. Left is older, as in the lightbox.
- **Closing mid-job is allowed**; the comparison then appears inline.
- **A crop** makes a new image and the stage moves to it (`image-cropped`).
- **`/face-detail-super` tiles** sit in the strip; hovering one previews it full size.
- A comparison slider now captures only the primary button, so right-clicking one opens
  the media menu in the chat as well.

## Verification

Headless Chromium against the app with a stand-in ComfyUI: each edit with its picks, the
image's box sampled on every frame, held arrows, cancel, failure, delete, closing
mid-job, a dismissed message, and the saved session. Jest covers the pure parts.

## Not covered

Videos are skipped. There is no zoom or swipe; touch screens use the ‹ › buttons.
