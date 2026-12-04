# One table for session settings (issue #12)

## Context

Each user setting was wired by hand into the initial state, session save, session
restore, `/settings-save`, `/settings-restore` and `newChat`. They drifted:
`currentRemovalWorkflow` was only in the snapshot paths, so it was lost on reload
and carried into a new chat.

## Decision

`SETTINGS` in `static/js/state.js` holds one descriptor per setting:

    setting(field, key, def, { copy, absent, legacy, snapshot })

* `field` is the `state` property and `key` the wire name. Names already in saved
  chats are unchanged (`currentWorkflow` is saved as `workflow`).
* `def` builds the default, for the initial state and `newChat`.
* `copy` clones or normalises a value on save, restore and snapshot.
* `absent` is `'keep'` (default) or `'reset'` for a saved session without the key.
  `t2vMode`, the references, face-super, the multi-face settings and the two auto
  video modes reset.
* `legacy` reads an older shape (`refImageUrl` → reference image 1).
* `snapshot: false` leaves a setting out of `/settings-save` (only `server`).

All paths loop over the table: `defaultSettings`, `resetSettings`, `saveSettings`,
`loadSettings`, `takeSnapshot` and `applySnapshot`. The table is in `state.js`
because it builds `state`; a separate module would be an import cycle.

The `/settings-restore` guards for keys missing from older snapshots are gone: the
stack is held in memory, so it cannot outlive the code that filled it.

Chat content (images, prompts, sequence, story, character sheet) and the transient
`reuseSeed` and `iterationsFromSequence` are not settings and stay hand-wired.

## Consequences

* Adding a setting means adding a descriptor, plus a sample value in
  `tests/js/settings.test.js`, which round-trips every descriptor.
* The removal workflow now persists with the chat and resets on a new one. A chat
  saved before this has no key, so loading it keeps the current choice, as for the
  other workflows.
