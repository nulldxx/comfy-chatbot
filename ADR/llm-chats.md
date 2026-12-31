# ADR: LLM chats beside image chats

Supersedes `ADR/llm-chat.md`.

## Context

The only LLM conversation was `/llm-chat`, a mode inside an image chat: plain text, no media,
held by the browser, so an answer was lost when the tab closed.

## Decision

- **Two kinds of chat, one folder.** An LLM chat is a `sessions/` file with `kind: "llm"`; no
  `kind` means image. Rename, backup and restore therefore work unchanged. The sidebar lists
  each kind in its own folding section, under one search box (`GET /api/chats?q=`: names and
  message text, every word must match).
- **The server is the only writer of an LLM chat.** `POST /api/llm-chats/<name>/turn` starts a
  background job that streams `delta` events and saves question and answer together at the end.
  An answer therefore outlives the tab, and loading the chat returns `active_turn` so the page
  can rejoin it. `doRecordSave` does nothing in an LLM chat.
- **Stop saves what was written; a failure saves nothing**, and the page puts the question and
  its attachments back in the box.
- **A chat is titled after its first answer**, by asking the model with thinking off, else from
  the question's first words. Only `temp-…` names are replaced.
- **Pictures and videos are sent as they are**, as data URLs, and stay in context. They are
  stored by `/api/upload-reference`. Past 128 MB a request, the oldest become a short note. If a
  model refuses an earlier attachment, the request is retried once without those.
- **Its own default model**, `BASALT_CHAT_MODEL` (`qwen4-unbound`). `/llm`, sequences and
  stories keep `BASALT_DEFAULT_MODEL`.
- **Commands opt in** with `llmChat: { help, notes? }`; only `/help` and `/server-status` do.
  Other known commands are refused, and anything else, such as `/etc/hosts`, is a message.
- **Replies are formatted by `marked` and `DOMPurify`**, vendored in `static/js/vendor/` as
  there is no build step. Raw HTML is shown as text and pictures become their description, so a
  reply can neither run scripts nor call out.

## Consequences

- `/llm-chat`, `/quit` and `/api/llm-chat` are gone. Old image chats still show what was said,
  but it can't be continued.
- A chat has no file until its first answer. Until then the list and loader take it from the
  running job.
- Files attached but never sent stay in `.references/`.
- A title and question with no Latin letters leave the `temp-…` name.
- Whether a model reads video depends on Basalt, which needs FFmpeg's shared libraries. The
  app sends the clip regardless and shows Basalt's reason if it refuses.

## Not covered

Sound (a dropped file gets a message), editing an earlier question, regenerating an answer. (Web search came later:
`ADR/llm-web-search.md`.)
