# `/video-settings` command-line flags

## Context
`/video-settings` used to open only a GUI panel, so a macro could not change video
settings such as the sampler steps override.

## Decision
- `/video-settings` with no arguments opens the panel as before. With arguments it parses
  flags, writes the same three state fields Apply writes (`currentVideoSettings`,
  `videoLock`, `currentVideoSteps`) and skips the panel.
- Flags: `-steps n|default`, `-duration`, `-frames`, `-fps`, `-lock duration|frames|fps`,
  `-size WxH`, `-audio on|off`, `-reset`, and `-<key> on|off` for every entry in
  `VIDEO_OPTIMIZATIONS` (so a new optimisation gets its flag for free). Names and
  values are case-insensitive; on/off also accepts true/false/yes/no/1/0.
- **Pure, in `utils.js`**: `parseVideoSettingsArgs(tokens, {settings, lock, steps})`
  returns new state or `{error}` and never mutates its input; `videoSettingsCommandLine`
  serialises the full state. They are unit-tested, including a round trip.
- **All or nothing**: any bad flag posts an error with the usage line and changes nothing.
- **Timing**: `-lock` applies first. If all three of duration/frames/fps are given, they
  are taken as written; that is what makes the printed line round-trip without rounding
  through duration. With fewer, each is applied like a panel edit (`recomputeVideo`
  against the lock). Editing the locked value itself, which the panel forbids, holds
  fps instead (or duration, when fps is the one edited).
- **Accelerators** behave as the panel's checkboxes do: switching one on switches off
  accelerators of a different step count, and steps follow `activeAccelerator`
  (`null` when none is on). An explicit `-steps` wins wherever it appears. `-reset`
  starts from `DEFAULT_VIDEO_SETTINGS` / lock fps, and its steps follow the default
  accelerator.
- **`-size` is range-clamped but not snapped to 16**, unlike the panel's inputs. An
  explicit size is used as written, and the default 960x540 must round-trip (540 is not a
  multiple of 16).
- **Output**: the panel's Apply and a flag run share `reportVideoSettings()`. It posts
  the summary lines plus `Macro: /video-settings …` with the **full** state and a 📋
  (`copyText`), so a macro step is idempotent whatever came before. Optimisations are
  written as `videoOptsPayload` sends them, so a losing stacked accelerator reads off.

## `/image-settings`
Made consistent with the above: `-size WxH|default` (range-clamped 64–8192, as in the
panel), `-steps n|default` (1–200) and `-reset`, which is the panel's Reset (1365x768,
workflow-default steps) followed by the other flags. `default` maps to the `null` that
"Use workflow default" stores. The same all-or-nothing errors apply, and both commands
print through one `postMacroLine` helper.

## Not covered
No server, session or settings-table changes were needed.
