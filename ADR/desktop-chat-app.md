# ADR: LLM chats for the desktop client (`/desktop`)

## Context

A separate app, comfy-chatbot-client, shows the LLM chats in a small window on a PC and keeps
nothing on it. `/chat` is laid out for a phone: 44px buttons, Return adds a line, and the list of
chats always covers the chat.

## Decision

- **A third page, not an interface in the client.** The client is a webview, so changes to the chats
  reach it with a server update, and the API needs no cross-origin access.
- **The pages share everything but their layout and input.** The markup is `_chat_page.html` and the
  code `chat_page.js`; `chat_app.js` and `desktop_app.js` hold only what differs. Making `/chat`
  responsive was rejected, as each change for the desktop could break the phone.
- **Enter sends**, Shift+Enter adds a line, and files can be dropped on the window. Ctrl+N starts a
  chat, Ctrl+K searches and Esc closes what is open.
- **The chat list** covers the chat up to 759px, and is beside it in a wider window.
- **A login here is remembered like one at `/chat`** (`ADR/chat-remembered-login.md`), with the same
  limits. The client keeps cookies in memory only, so this is for a server that locks while the client
  is running. The cookie's path is the page where the login was made, so neither page can use the
  other's.
- **A Content-Security-Policy** allows only this server. The client enforces that too; this also
  covers the page in an ordinary browser.

## Consequences

- The session of a login at either page opens both pages, until the server locks.
- Signing out here locks the whole appliance, as it does everywhere.
- The client depends on `/health` and `/desktop` staying where they are.
