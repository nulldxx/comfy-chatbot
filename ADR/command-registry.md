# Slash-command registry

Issue #11. Replaces the `handleSlashCommand` if-chain, about 2,650 lines, with a
registry.

## Decision

* One entry per command: `{ name, usage, summary, args, help, notes, run(ctx) }`.
  `/help` and `SLASH_COMMANDS` (autocomplete) are generated from it.
* `static/js/commands/registry.js` is pure: it checks each entry, rejects duplicates,
  sorts by name and looks up through a `Map` (so `/constructor` is simply unknown).
* `commands/index.js` assembles the area modules. Renderers used by one area or
  command moved into their own modules beside them.
* `commands.js` is now about 150 lines: parse, look up, dispatch, plus `newChat` and
  the default macro runner. Its export, `makeCommandHandler`, is unchanged, so
  `chat.js` did not change.
* `/help` gets its entries through `ctx.commands` instead of importing the index, which
  avoids an import cycle.

## How it was moved

A one-off script read the old file's AST and copied each branch body into an entry, so
handler code was not retyped. Because the whole chain moved at once, there was no
transitional fallback and no PR per area.

It was checked with a throwaway harness that ran all 103 commands, and two unknown
ones, with eleven argument shapes against empty and populated state (2,310 cases) on
the old and new code, recording the DOM, `fetch` and `deps` calls and state before and
after clicking the buttons produced. The only differences were in `/help`. The app was
also smoke-tested in headless Chromium.

## Visible changes

* `/help` now lists `/getseed-reset` and `/change-password`, which it had missed.
* `/help` and autocomplete are sorted by name.

## Duplicate echo, fixed afterwards

The old chain had a shared echo partway down, and the sixteen commands below it that
also echoed for themselves showed the user's line twice. The move kept that, so the
comparison above stayed exact; a following commit removed the extra echo.

## Left alone

* The long settings editors (`/video-settings`, `/image-settings`) are still single
  handlers. Session settings repetition is #12; shared fetch handling is #17.

## Tests

`tests/js/commands.test.js` covers dispatch (matching, case, arguments, unknown
commands, the promise macros await) and registry consistency. It runs over a minimal
fake DOM in `tests/js/helpers/fake_dom.js`, so no new dependency was needed.
