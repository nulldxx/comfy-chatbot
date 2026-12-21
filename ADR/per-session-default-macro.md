# Per-session default macro

## Context

The macro run by the 🤖 image button was one global value, in
`IMAGES_DIR/default-macro.json`. Choosing one for a chat changed it for every chat.

## Decision

`defaultMacro` is a `SETTINGS` descriptor (`static/js/state.js`), so it is saved and
restored with the session, included in `/settings-save` and unset by `newChat`. It is
`absent: 'reset'`, so loading a chat without one never inherits the previous chat's.

* `setDefaultMacro` (`commands/default_macro.js`) changes it and fires
  `default-macro-changed`, on which `chat.js` saves the chat. A chat with no images is
  not saved for this alone; its first image saves both.
* 🤖 with nothing set posts an error naming `/macro-set-default`.
* `/chat-summary` lists the current choice.
* `/api/default-macro`, its persistence helpers and its entry in the settings backup are
  gone. Sessions in the backup carry the value instead.

## Consequences

* The old global value is not migrated: every existing chat starts with none. A leftover
  `default-macro.json`, on disk or in an old backup, is ignored.
* Deleting a macro clears it only from the open chat. Another chat that used it reports
  that it no longer exists when 🤖 is pressed, and clears it then.
