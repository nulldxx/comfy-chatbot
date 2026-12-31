# iPhone home-screen app for LLM chats (`/chat`)

## Context

Ben wants the LLM chats on an iPhone, without the image features. The server already owns each
turn and saves the answer, so this is mostly a new front page over existing modules and API.

Decided with Ben:
- Used on home Wi-Fi, and through WireGuard when out. Plain HTTP; nothing exposed publicly.
- No notifications, in-app microphone, service worker or offline copy (the first three need HTTPS).
- A separate `/chat` page sharing the same saved chats. The desktop page keeps working as now.
- Custom graphics come from krea2.

## Approach

### 1. Page and login
- `GET /chat` in `comfy_chatbot/routes/pages.py`, `@login_required`, rendering a new
  `templates/chat.html`. Add it to `ROUTES` in `tests/test_url_map.py`.
- `chat.html` has only: header (☰, chat model, Instructions, Sign out), messages, attachment tray,
  input row, chat drawer and lightbox. Keep the element ids that `dom.js`, `llm_chat.js`,
  `sidebar.js` and `lightbox.js` look up at import (including `#slash-ac`), and set `DEFAULT_SERVER`.
- Sign-in must return to `/chat`, or the app opens the image page:
  - `login_required` (`routes/decorators.py`) adds `?next=/chat` when `/chat` itself was requested;
  - `api.js` (`leaveIfSessionExpired`) does the same when the page is `/chat`; so does sign-out.
  - `login()` currently redirects to any `next`, an open redirect. Accept only `/` and `/chat`.
- `login.html`: `username` / `current-password` autocomplete so iOS can fill them in, 16px inputs
  (smaller ones make Safari zoom), no autocapitalise, and the same app tags when `next=/chat`.

### 2. Client: `static/js/chat_app.js` (new entry point)
Imports only the LLM modules, never `chat.js` or `commands.js`.
- **Reuse**: `sendLlmMessage`, `stopLlmTurn`, `showSavedLlmChat`, `leaveLlmChat`, `syncLlmHeader`,
  `attachFiles` (`llm_chat.js`), `initSidebar` (`sidebar.js`), `openLightbox`, `initPrivacyMode`.
- **Move out of `chat.js`** so both pages share them: storage polling (`pollStorageReady`,
  `retryStorage`) and `newTempSessionName`, into a small `static/js/startup.js`.
- Its own `newChat()` for LLM chats only; no slash commands, so all text is a message.
- `sidebar.js`: tolerate a missing search-rail button, and take a `drawer` option that closes it
  after a choice at any width. With only the LLM section in the markup, image chats never show.
- Return adds a line; the button sends. The box grows with its text.
- On launch, wait for storage, then reopen the newest LLM chat if it is being answered or was saved
  in the last 30 minutes; otherwise start a new one. iOS often discards background apps. Nothing
  about chats is stored on the phone.
- Sign out calls `POST /api/logoff` and shows a 409 refusal as a message.

### 3. Coming back from the background (`llm_chat.js`)
- New `resumeLlmTurn()`, called on `visibilitychange`: drop the possibly dead stream and watch the
  same job again. `/api/progress` replays everything, so clear the text first.
- This also fixes a gap: a first answer renames the chat, so `rejoin()` looking up the old
  `temp-…` name gets a 404 and hands the question back although it was answered. On a 404,
  `rejoin()` tries the job once before giving up; the replayed `done` carries the new name.

### 4. Photos
- Before upload, scale pictures to at most 2048px and re-encode as JPEG through a canvas. This copes
  with HEIC, which the server refuses, and keeps uploads small over the VPN. `/chat` only, passed to
  `attachFiles` as an option; if decoding fails, send the original.
- The picker offers pictures only. iPhone videos are `.mov`, which `VIDEO_EXTS` doesn't allow.

### 5. Look and install
- `static/css/chat_app.css` after `theme.css` and `chat.css`, theme tokens only: `100dvh`, safe-area
  padding, 44px targets, 16px inputs, full-width messages, off-canvas drawer, always-visible row
  buttons. Set the height from `visualViewport` so the keyboard doesn't cover the input.
- `static/chat.webmanifest` (`start_url: /chat`, `scope: /`, `display: standalone`) plus the
  `apple-mobile-web-app-*` tags, so installing doesn't rest on the manifest alone.
- With the `krea2-image` skill: an app icon distinct from the image app's (opaque; 180, 192 and
  512px) and light welcome art for an empty chat, matching the cyberpunk theme. Show Ben a few
  icon candidates to choose from.

### 6. Project housekeeping
- First commit this plan as `plans/iphone-chat-app.md`; afterwards rewrite it as
  `ADR/iphone-chat-app.md` and add a short `CLAUDE.md` section.
- Release with `push-to-portainer`, asking Ben before the live redeploy.

## Known limits
- The two-hour idle lock still applies, and signing out on the phone locks the whole box.
- Traffic is unencrypted on home Wi-Fi; WireGuard protects it when out.
- No choice of server on the phone: new chats use the default, saved ones keep theirs.

## Verification
- **Python**: `/chat` needs a login; login returns to `/chat`; an outside `next` is ignored.
- **Jest**: `chat_app.js` loads over `fake_dom.js`; resuming replays without duplicated text; a chat
  renamed while disconnected recovers; expired session goes to `/login?next=/chat`; drawer option.
- `./scripts/lint`, `npm run test:js`, `python -m pytest tests/`, `node --check` on edited JS
  (curly quotes). The container test clashes on port 5000 on this machine, so CI covers it.
- **Desktop browser** at iPhone size: send, stop, reopen, search, rename, delete, attach. Then check
  that image chats and LLM chats on `/` are unchanged.
- **Ben's iPhone**, which I can't test from here:
  1. Open `http://<server>:5025/chat`, Share → Add to Home Screen; it opens full screen.
  2. Sign in with a saved password; close and reopen the app.
  3. Ask a first question, lock the phone until it is answered, unlock: the answer is there.
  4. Attach a camera photo; check the keyboard, rotation and copy buttons.
  5. Repeat on mobile data over WireGuard. If the page doesn't load, the phone's WireGuard profile
     needs the LAN's address range in `AllowedIPs`.
