# Video upscaling with Topaz

## Decision

`/video-upscale` runs a workflow from `vid-upscaler/` over the newest video in the chat.
`/video-upscale-settings` holds its settings, and an **Upscale automatically** box in
`/video-settings` (off by default) does it to every new video.

- By hand, the result is **added** and the original kept, as `/upscale` does for images.
- Automatically, the result **replaces** the original, as `/face-detail-auto` does.

The upscaler is the `TopazVideoUpscale` node of the `nulldxx-comfy` pack, which runs the
ffmpeg of a local Topaz Video AI install.

## The template

`LoadVideo` → `TopazVideoUpscale` → `SaveVideo`, with `<INPUT_VIDEO>` and six `<UPSCALE_*>`
tokens. One format setting fills two of them: the upscaler's `format` ("WebM (AV1)") and
`SaveVideo`'s ("webm"). If they disagreed, `SaveVideo` would encode the result again.

The app sends short names (`rhea`, `mp4`) and the server maps them to the node's, so saved
chats and macros don't depend on the node's labels.

## Why the automatic pass is on the server

Sequence and batch runs live there, and the client may not write the chat while one is
running. A single video does it there too, so there is one implementation, and
`/video-story-auto` gets the finished video and cuts its next frame from that.

- **Single video** (`_auto_upscale`): the render is already paid for, so a failed or
  cancelled upscale never fails the job. It ends in `done` with the original and a
  `warning`; a cancel adds `stopped`, which stops a story chain.
- **Runs** (`_StepRunner.record_videos`): the upscale is its own stage, so a failure pauses
  on ⟳ and a retry repeats only the upscale. The video is recorded once, after upscaling;
  a cancel records the original.

The result takes the original's file time, seed, prompt, metadata and `videoSources`
entry, so it keeps its gallery place and ↺ regenerates it.

## Consequences

- Topaz needs the VRAM, so the node unloads ComfyUI's models. In a run with automatic
  upscaling the video model is loaded again for every shot.
- After an automatic upscale, *Inspect…* shows the upscale workflow, not the one that made
  the video.
- The node resizes to the chosen short side, so it shrinks a larger video.
- Videos under 24 fps are interpolated up to 24 unless the minimum fps is 0.
- Older Safari versions can't play AV1; choose MP4 for those.
- Quality scales differ per encoder, so changing the format moves the quality (26 for AV1,
  18 for H.264) unless one is given.
