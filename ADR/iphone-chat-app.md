# ADR: LLM chats as an iPhone home-screen app (`/chat`)

## Context

The LLM chats were only on the main page, which is built around images and a desktop. They
should be usable from an iPhone, at home and away, without the image features.

## Decision

- **A second page, not a second app.** `GET /chat` (`templates/chat.html`, `chat_app.js`,
  `chat_app.css`) uses the same API, saved chats and client modules as the main page. It never
  imports `chat.js` or `commands.js`, so none of the image code is loaded. What both pages do as
  they open is in `startup.js`.
- **Plain HTTP**, on the LAN and through WireGuard. Notifications, a microphone button and a
  service worker would all need HTTPS and were left out.
- **The phone keeps no chats**, which would get round the encrypted volume. The app stores none,
  and every response but the static files is sent `no-store` (`privacy.forbid_storing`), on the
  main page too. iOS's own picture of the last screen is beyond the app's control.
- **Installing** uses `static/chat.webmanifest` and the `apple-mobile-web-app-*` tags
  (`templates/_chat_app_head.html`), so it doesn't depend on the manifest alone.
- **A login comes back to `/chat`** through `?next=`. `login()` used to follow any `next`, an
  open redirect; it now follows only `LOGIN_TARGETS`.
- **Coming back to the app** calls `resumeLlmTurn()`, which watches the answer's job again, as iOS
  can cut a connection without an error. The server replays a job from its start, so `watch()`
  clears the text first. It also checks the session, so an expired one shows before typing.
- **A chat renamed while disconnected** is found through its job. The first answer gives a chat
  its title, so `rejoin()` got a 404 for the old name and handed back an answered question. This
  affected the main page too.
- **Opening the app** goes back to a chat being answered (`answering` in `GET /api/chats`), or the
  newest if saved in the last 30 minutes, since iOS often closes apps that are out of sight.
- **Photos are scaled to 2048px and sent as JPEG** (`photo.js`). The server refuses HEIC, and
  full-size photos are slow over a VPN. A file that can't be decoded is sent as it is.
- **Return adds a line**, as a phone's keyboard has no Shift+Return. Ctrl/⌘+Return sends.
- **The keyboard** covers the page on iOS without resizing it, so the page follows
  `visualViewport`.
- The icon and welcome art were made with Krea 2.

## Consequences

- The idle lock applies as usual, but the phone can unlock the server again for 24 hours
  (`ADR/chat-remembered-login.md`). Signing out on the phone locks the whole appliance.
- Traffic on the home network is unencrypted; WireGuard covers it outside.
- An element id that `dom.js`, `llm_chat.js`, `sidebar.js` or `lightbox.js` looks up must exist in
  both templates.

## Not covered

Slash commands, choosing a server (new chats use the default), videos (iPhones record `.mov`,
which the server refuses), offline use.
