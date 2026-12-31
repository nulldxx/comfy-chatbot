# Video upscaling (`/video-upscale`, Topaz)

## Context

ComfyUI now has the `TopazVideoUpscale` node (`~/Code/nulldxx-comfy`, `cfde651` on main), and a raw
export of a workflow using it is at `moria:~/comfy-workflows/vid-upscaler/topaz_upscale_api.json`.
This adds it to the app: a tagged template, `/video-upscale`, `/video-upscale-settings`, and an
"upscale automatically" box in `/video-settings`, off by default.

Your choices: the **automatic** pass **replaces** the original video. The **manual** command **adds** the
upscaled video below and keeps the original.

## 1. The template

Tagged version of the three-node graph (LoadVideo → TopazVideoUpscale → SaveVideo), same node IDs:

| Token | Goes in | Kind |
|---|---|---|
| `<INPUT_VIDEO>` | LoadVideo `file` | string |
| `<UPSCALE_MODEL>` | Topaz `model` | string |
| `<UPSCALE_SHORT_SIDE>`, `<UPSCALE_QUALITY>`, `<UPSCALE_MIN_FPS>` | Topaz | bare numbers |
| `<UPSCALE_FORMAT>` | Topaz `format`, e.g. `WebM (AV1)` | string |
| `<UPSCALE_CONTAINER>` | SaveVideo `format`: `webm` or `mp4` | string |

The last two come from one setting. If they disagree, SaveVideo re-encodes the result.

**Install on moria**: the untagged file has to leave the picker, since it always upscales
`flamenco-12fps.mp4`. Rename it to `topaz_upscale_api.json.orig` and put the tagged one in its place.
Approving this plan covers those two changes on moria and nothing else there.

## 2. Server

- **`config.py`**: new `WORKFLOW_KINDS` entry `vid-upscaler` (your folder name), default from
  `COMFY_VID_UPSCALER_WORKFLOW`. Blank means the first one listed, so the live compose file needs no change.
  Also the table of model and format keys → node labels (`rhea`, `proteus`, `iris`, `nyx`, `artemis`;
  `webm`, `mp4`).
- **`image_store.py`**: let `resolve_input_image` share its checks with a new `resolve_input_video`.
- **`generation_pipeline.py`**: `GenerationRequest` gains `input_video` and an `upscale` block
  (`UpscaleSpec`). `build_mapping` fills the tokens; `upload_inputs` uses the existing `upload_media`.
- **`workflow.py`**: the three numeric tokens in `fill_placeholders_for_validation`.
- **`routes/parsers.py`**: `parse_upscale_settings` (limits as the node: short side 256–4320 and even,
  quality 1–51, min fps 0–120) and `parse_auto_upscale` for the optional `autoUpscale` block.
- **`routes/generation.py`**: `POST /api/video-upscale`. `/api/image2video` and `/api/text2video` accept
  `autoUpscale`; so do sequence and batch runs (`routes/runs.py`).
- **`generation_service.py`**: one helper runs the upscale, copies the original's seed and file time to
  the result, then deletes the original. It is used by:
  - `run_generation`, for a single video;
  - `_StepRunner`, for `/video-sequence-auto` shots and batch `i2v`/`t2v` steps, as its own `run_stage`
    so ⟳ retries only the upscale. The video is recorded once, after upscaling.
- **`comfy_progress.py`**: weight the Topaz node heavily, or SaveVideo would own most of the bar.

**Doing it on the server** matches the other automatic passes: it survives closing the tab in runs, and
`/video-story-auto` waits for the upscale before cutting the next clip's first frame.

**Failure or cancel during an automatic upscale**: the original video is always kept.
- Single video: failure shows it with a warning; cancel shows it and stops any story or macro chain.
- Runs: failure pauses on ⟳; cancel records the original.

## 3. Client

- **`workflow_types.js`**: matching kind, giving `/video-upscale-workflow`, its `-reset`, and the
  `/workflows` and `/settings` rows for free.
- **`utils.js`**: `DEFAULT_VIDEO_UPSCALE` (Rhea, 1080, quality 26, WebM, 24 fps, as the node), plus a flag
  parser, command-line writer and payload builder, modelled on `parseImageSettingsArgs`.
- **`state.js`**: one `setting(...)` for the upscale settings. `autoUpscale: false` joins
  `DEFAULT_VIDEO_SETTINGS`, so sessions, `/settings-save` and new chats need no other wiring.
- **`commands/video.js`**: `/video-upscale` takes the newest video in the session, with a clear message if
  there is none. The result inherits the prompt, metadata and `videoSources` entry, so ↺ works on it.
- **`commands/generation_settings.js`**:
  - `/video-upscale-settings` panel: model, short side (720/1080/1440/2160 presets), quality, format,
    minimum fps, Apply and Reset. Changing format moves quality to suit it (26 for AV1, 18 for H.264).
  - The same as flags for macros: `-model -size -quality -format -fps -reset`, with the 📋 line.
  - `/video-settings`: **Upscale automatically** box and `-upscale on|off`. The existing checkbox helper
    treats a missing value as on, so this one must test for `=== true`.
- **`chat.js`**: `runGeneration` gains `videoUpscale`; `autoUpscale` is sent for i2v, t2v, video ↺,
  batches and auto video sequences.
- **`chat_summary.js`**: a row for the upscale settings and whether automatic is on.

## 4. Docs

Save this plan in `plans/video-upscale.md` and commit it first. Afterwards write `ADR/video-upscale.md`,
and update `CLAUDE.md` (tokens, workflow kinds, new section), the README and the `adapt-workflow` skill's
kind table and validator (new tokens, `--video`).

## Things to know

- Topaz unloads ComfyUI's models, so in a run with automatic upscaling the video model reloads for every shot.
- The node resizes to the chosen short side even if the video is already larger, which would shrink it.
- Videos under 24 fps are interpolated up to 24 by default. Set minimum fps to 0 to stop that.
- AV1 WebM won't play in some older Safari versions; choose MP4 there.

## Verification

1. Template: the skill's validator, and a pipeline test that fills a copy and checks the graph for both formats.
2. Python tests: parsing limits, the new route's errors, URL map, the pipeline tokens, and the automatic pass
   (replace, failure keeps the original, cancel keeps it, retry re-runs only the upscale), for single
   videos, batches and sequences.
3. JS tests: flags round-trip, settings save/restore, old sessions load with automatic **off**,
   `/video-upscale` picks the newest video and handles none.
4. `test-docker/check_ffmpeg.py`: add an AV1 WebM clip, so the image is proven to handle last-frame and splice
   on upscaled videos.
5. Lint, Python tests, JS tests and the container test, run in parallel where independent. The container test
   may fail locally because another app holds port 5000; CI is the check that counts.
6. **Real render**: ComfyUI on mordor is currently stopped. Once it is up: one `/video-upscale` in each
   format, then one i2v with automatic upscaling. Until then I'll report the template as not test-rendered.
7. Release with `push-to-portainer`, asking you before the live redeploy.
