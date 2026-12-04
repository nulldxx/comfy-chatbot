# Plan: slash-command registry (issue #11)

## Problem

`handleSlashCommand` in `static/js/commands.js` is an if-chain of about 100
commands. The same command is then described twice more: in the `/help` list
inside that function, and in `SLASH_COMMANDS` in `autocomplete.js`. The lists have
drifted (`/getseed-reset` and `/change-password` are missing from `/help`).

## Design

One entry per command:

    { name, usage, summary, args, help, notes, run(ctx) }

* `usage`, `help`, `notes` feed `/help`; `summary`, `args` feed autocomplete.
* `ctx` is `{ raw, parts, cmd, deps, dispatch, echo, runDefaultMacroOnImage, commands }`.
* Entries live in `static/js/commands/<area>.js`, each module also holding the
  renderers only its commands use.
* `commands/registry.js` is pure (lookup, duplicate and field checks) and
  `commands/index.js` assembles the areas, sorted by name.
* `commands.js` keeps `makeCommandHandler`: parse, look up, dispatch, plus
  `newChat` and the macro runner.

## Steps

1. Jest tests for dispatch against the current chain: matching, case, arguments,
   unknown commands, and that a command's promise is returned for macros to await.
2. Move every branch into the registry. The move is scripted from the AST so
   handler bodies are copied, not retyped; because of that no fallback to the old
   chain is needed, and it lands on one branch instead of one PR per area.
3. Generate `/help` and `SLASH_COMMANDS` from the registry, adding the two missing
   help entries. Both lists become sorted by name.
4. Tests for registry consistency (including the `/settings` menu entries).

## Verifying behaviour is unchanged

A throwaway harness runs every command, with several argument shapes and empty and
populated state, against both the old and new code with a recording fake DOM,
`fetch` and `deps`, and compares the traces. Only `/help` output may differ.

## Out of scope

* Some commands echo the user's input twice, because of a shared `addMessage`
  partway down the old chain. Preserved here; to be fixed separately.
* The session-settings table (#12) and shared API client (#17).
