# `/video-settings` command-line flags

## Context
`/video-settings` only opens a GUI panel, so a macro can't change video settings
(e.g. steps). Wanted:
1. `/video-settings -steps 25` (any flags) changes just those values, with no panel.
2. When the panel's **Apply** is pressed, print the equivalent command line in the chat
   so it can be pasted into a macro later.

## Flag syntax
`/video-settings [-flag value]…`. No flags opens the panel, as it does today.

| Flag | Value | Effect |
|---|---|---|
| `-steps` | `1–200` \| `default` | `state.currentVideoSteps` (`default` → `null`) |
| `-duration` / `-frames` / `-fps` | number | `clampVideo`'d. If all three are given they are set as given; otherwise each one is applied in order through `recomputeVideo(work, lock, key)`, like a panel edit |
| `-lock` | `duration\|frames\|fps` | `state.videoLock` (applied before the three above) |
| `-size` | `WxH` | width/height via `clampVideo` (snapped to 16) |
| `-audio` | `on\|off` | `audio` |
| `-turbo -accel8fl -accel8ref -cache -sage -sol -kitchen -spectrum` | `on\|off` | the `VIDEO_OPTIMIZATIONS` key → its `stateKey` |
| `-reset` | (none) | start from `DEFAULT_VIDEO_SETTINGS`, lock `fps` and steps following the accelerator, then apply the remaining flags |

`on|off` also accepts `true/false/1/0/yes/no`. Flag names are case-insensitive.

**Accelerator coupling follows the panel:** turning an accelerator on turns off the
accelerators with a different step count, and steps follow `activeAccelerator`
(the LoRA's count; `null` when none is on). An explicit `-steps` always wins, wherever it
appears in the line.

**All or nothing:** an unknown flag, a missing value or a bad value posts a red ⚠
naming the problem plus the usage line, and changes nothing.

## Output
A flag run and the panel's Apply share one reporter, `reportVideoSettings()`. It posts
the existing two summary lines, then:

> Macro: `/video-settings -duration 5 -frames 125 -fps 25 -lock fps -size 960x540 -audio on -steps 8 -turbo off -accel8fl on -accel8ref off -cache on -sage off -sol off -kitchen on -spectrum off` 📋

- The line gives the **full state**, not just what changed, so a macro step is
  idempotent whatever the settings were before. All three of duration, frames and fps
  are included, so the "all three given → set as given" rule makes it round-trip
  exactly (no rounding through duration).
- 📋 copies it using `copyText` (`static/js/mediamenu.js:103`), which works over plain
  HTTP.

## Implementation
- **`static/js/utils.js`** (pure, unit-tested), next to `VIDEO_OPTIMIZATIONS` /
  `clampVideo`:
  - `parseVideoSettingsArgs(tokens, { settings, lock, steps })` → `{ settings, lock, steps }`,
    or `{ error }`. Works on a copy; reuses `clampVideo`, `recomputeVideo`,
    `activeAccelerator`, `DEFAULT_VIDEO_SETTINGS` and `VIDEO_LIMITS`.
  - `videoSettingsCommandLine(settings, lock, steps)` → the string above.
- **`static/js/commands/generation_settings.js`**, `/video-settings` entry:
  - `run({ raw, parts })`: if `parts.length > 1`, parse `parts.slice(1)`. On success,
    assign `state.currentVideoSettings`, `state.videoLock` and `state.currentVideoSteps`
    and report. Otherwise build the panel as it is now.
  - Move the Apply handler's messages into `reportVideoSettings()` and add the macro line.
  - Update `usage` (`/video-settings [-steps n|default] [-flag value …]`), `help` and
    `notes` to list the flags (`/help` is generated from these). Fix the stale "five
    *Optimisations* boxes" wording while there.
- No server, state-table or session changes: it writes the same three state fields
  Apply writes.
- **Docs:** add a short "Command-line flags" bullet to the *Video optimisation toggles*
  section of `CLAUDE.md`. Commit this plan to `plans/video-settings-flags.md` before
  implementing, and rewrite it into `ADR/video-settings-flags.md` once done.

## Verification
- `tests/js/utils.test.js`: parse cases (each flag, `default` steps, `-reset`, three-way
  set vs. recompute with a lock, accelerator exclusion and the steps that follow,
  explicit `-steps` wins, bad flag/value → error and input untouched), plus a round trip
  (serialise → parse gives the same state).
- `tests/js/commands.test.js`: `/video-settings -steps 25` sets
  `state.currentVideoSteps === 25`, renders no panel (no Apply button) and posts the
  macro line. A bad flag leaves state unchanged.
- `npm run test:js`, `./scripts/lint`, and `node --check` on both edited JS files
  (because of the curly-quote problem).
- Manual: open the panel, change things, press Apply, copy the macro line, change the
  settings again, paste the line and check that `/settings` shows the first values.
