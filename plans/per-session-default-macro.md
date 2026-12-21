# Per-session default macro

The default macro (what the 🤖 image button runs) is one global value in
`IMAGES_DIR/default-macro.json`. It should belong to the chat.

* Make `defaultMacro` a `SETTINGS` descriptor (`static/js/state.js`), `absent: 'reset'`,
  so it is saved and restored with the session, in `/settings-save`, and unset in a new
  chat. Chats saved before this have none.
* Setting or clearing it saves the chat, if the chat has any images yet.
* Show it in `/chat-summary`.
* 🤖 with nothing set posts an error naming `/macro-set-default`.
* Remove `/api/default-macro`, its persistence helpers and its entry in the settings
  backup. `default-macro.json` in an old backup is ignored.
