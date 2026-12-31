# /video-sequence writes MiniMax H3 prompts

## Context

`/video-sequence` was built for Wan 2.2. Grok returned `{prompt, action, audio}` per
shot, and `buildVideoPrompt` sent `"<still-image prompt>. <action>. Audio: <audio>"` to
image2video. MiniMax H3 is now the video model, and its prompt guide
(`MiniMaxAI/MiniMax-H3`, `docs/VIDEO_PROMPT_WRITING_GUIDE_base_en.md`) asks for
something different:

```
<alignment instruction>

integrated_multimodal_description: [Shot 1] <style, first-frame anchor, camera, action, (S1) says: <d>[English] …</d>>

overall_soundscape: <ambient / physical / non-verbal sound>

non_diegetic_music: <score | N/A>
```

The old format sent a text-to-image keyword paragraph where the guide wants a first-frame
anchor followed by motion. It had no instruction line and no camera vocabulary, mixed
dialogue into one `audio` string, and had nowhere to put a score.

## Decision

- **Wan format removed**, not kept behind a switch — Wan is obsolete here.
- **`videoMeta` is now `{ description, soundscape, music }`.** Grok writes the fields;
  the client assembles the prompt at send time, because only it knows whether a 🎞️ end
  frame is designated and how long the clip is. The server stores the object untouched
  (`VIDEO_META_KEYS` in `generation_service.py` just names the fields for the copy and
  the replacements loop).
- **One continuous shot per clip.** No `[Shot 2]` cuts — the sequence already supplies
  the cuts between clips, and the guide prefers single shots for FL2VA.
- **One score per sequence.** Grok returns a top-level `music`; `_parse_video_prompts`
  copies it onto every shot (a per-shot `music` wins; blank → `N/A`), so clips cut
  together share a score but each image can still be edited on its own.
- **Grok prompt** (`prompt_writer.generate_video_prompt_sequence`) teaches the guide's rules:
  style + shot size first, a restated first-frame anchor (the no-back-reference rule
  still holds, since each shot is rendered alone), action onset → development → result,
  the camera vocabulary with amplitude/speed, `(S1)` speaker IDs with a voice
  description, verbatim dialogue in `<d>[English] …</d>`, the voiceover phrasing, quoted
  on-screen text, and a 1–4 sentence soundscape / 1–3 sentence score with no mood words.
  It includes an adapted I2VA example from the guide. The token budget rose to
  `1024 + count * 800`.
- **Assembly** (`utils.js`):
  - `buildVideoPrompt(base, meta, { audio, lastFrame, duration })` writes the I2VA
    instruction, or the FL2VA one with `duration.toFixed(2)` when an end frame is set.
  - FL2VA also appends `FL2VA_LANDING` ("…settles into the pose, framing, and composition
    established by Picture 2"), because Grok writes each shot knowing only its first frame.
  - An empty soundscape is **omitted** (sending `N/A` would ask for silence); empty music
    is `N/A`, as the guide specifies.
  - With no meta, the still prompt stands in as the description, so plain generations
    still convert.
- **`videoPromptOpts(state, image)`** feeds all three i2v launchers (`chat.js`
  `startImage2VideoFor`, `/i2v` in `commands.js`, the review grid in `grids.js`). Its
  end-frame test matches `runImage2Video`'s, so the text names Picture 2 exactly when the
  payload carries one. The duration is `frames / fps`.
- **Audio checkbox** now means "silent clip": both sound fields are sent as `N/A`.
- **Legacy data is read, not migrated.** `normalizeVideoMeta(meta, base)` is the single
  reader: an old `action` becomes the description prefixed with the still prompt (as the
  old `"<base>. <action>"` did), and old `audio` becomes the soundscape. The metadata
  editor, tooltip, sequence review, Clone button and `/settings` all go through it, and
  saving from the editor writes the new shape.

## Consequences

- Old images keep working, but their dialogue stays inside the soundscape, where H3 won't
  lip-sync it. Re-editing in the metadata editor fixes that.
- The prompt shown in the `Image2video:` user bubble is now a multi-paragraph block.
- `/i2v-set-prompt` / the override prompt stays raw, so the user owns its format.
- **Not covered:**
  - T2VA and L2VA (sequence media is always a still).
  - The R2V guide (`VIDEO_PROMPT_WRITING_GUIDE_ref_en.md`).
  - `/sequence-run` in t2v mode.
- **Untested against the model:** the assembled I2VA and FL2VA prompts still need
  test-rendering through `minimax-h3-i2v.json`.

## Revision: descriptions say what happens next, music left to the user

The first version asked Grok to open each description with style + shot size and then
"anchor the first frame" by restating appearance, clothing, position and setting. In
practice the description came back as a second image prompt — lens, lighting, sweatpants
— and said almost nothing about what happens, which is the only thing H3 needs to be told:
it is given the still as Picture 1 and can see everything else.

- **The description is now 1–3 plain sentences of action, reaction and dialogue.** Grok is
  told the video model sees the still and must not describe appearance, clothing, setting,
  lighting, style or lens. People are referred to simply ("the man", "the woman"). When
  the master prompt implies speech, Grok writes the actual lines (`(S1)`/`(S2)` +
  `<d>[English] …</d>` are kept — H3 needs them to lip-sync). Camera moves are mentioned
  only when they matter, so the full camera vocabulary was dropped from the instructions.
- **Voice is the exception** (added later): appearance is visible in the still, but
  sound isn't, so every voice detail in the master prompt (accent, pitch, pace, tone,
  emotion) must go in the speaker's voice phrase on every line of every shot. The `(S1)`
  example became `"the man, in a deep British accent (S1)"`. Without this, a "British
  accent" in the master prompt was routinely dropped as an appearance detail.
- **Nationality implies an accent** (added later): "an Italian chef" says nothing about
  sound, so no accent was written, and H3 never sees the master prompt. A shared rule
  (`_ACCENT_FROM_NATIONALITY` in `prompt_writer.py`, also in `/video-story`) has the model
  name the matching accent. An accent stated in the master prompt wins, and with neither
  given the model must not invent one. It is an instruction only: replies aren't checked.
- **Music is always `N/A`.** Grok is no longer asked for a score, and
  `_parse_video_prompts` ignores any it volunteers. The score is the user's call, set in
  the metadata editor.
- The still-image `prompt` rules are unchanged, apart from a new line requiring every
  person the master prompt implies ("they sit together" ⇒ two people).
- The worked example is now a two-person dialogue shot on a sofa rather than the guide's
  train example.

