# Plan: one table for session settings (issue #12)

## Problem

Each setting is wired by hand into the defaults (`state.js`), session save and
restore (`chat.js`), `/settings-save` and `/settings-restore`
(`commands/session.js`) and `newChat` (`commands.js`). They have drifted:
`currentRemovalWorkflow` is only in the snapshot paths, so it is lost on reload
and carries into a new chat.

## Design

A `SETTINGS` table in `state.js`, one descriptor per setting:

    { field, key, def, copy, absent, legacy, snapshot }

* `field` is the `state` property; `key` is the wire name (existing names kept).
* `def` is the default factory, used for the initial state and `newChat`.
* `copy` clones or normalises a value on save and on restore.
* `absent` is what restore does when a saved session lacks the key: `'keep'`
  (default) or `'reset'`.
* `legacy` reads an older shape when the key is absent (`refImageUrl`).
* `snapshot: false` leaves it out of `/settings-save` (only `server`).

Helpers over the table: `defaultSettings`, `resetSettings`, `saveSettings`,
`loadSettings`, `snapshotSettings`, `applySnapshot`. It lives in `state.js`
because the defaults build `state`, and a separate module would be a cycle.

The snapshot stack is in memory only, so a snapshot always has every key and the
old "key missing" guards in `/settings-restore` are dropped.

Chat content (images, prompts, story, character sheet) and the transient
`reuseSeed` / `iterationsFromSequence` stay outside the table.

## Steps

1. Fix the removal workflow on its own.
2. Add the table and move all paths to it.
3. Tests: save, restore and compare for every descriptor; old sessions,
   including `refImageUrl`.
4. Compare the new paths with the old code in a throwaway harness.
