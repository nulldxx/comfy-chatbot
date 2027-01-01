# Remember the login for 24 hours on `/chat` only

## Context

The phone page (`/chat`) and the main page (`/`) share one login. After 2 idle hours the server
closes the encrypted volumes, forgets the password and revokes every session, so the phone often
asks for the password again. Ben wants the phone to remember it for 24 hours, and the main page to
behave as it does now.

A longer-lived session cookie can't do this, because the volumes' key is derived from the password.

Decided with Ben:

- The idle lock stays. The phone **unlocks the server again** by itself.
- The limit is **24 hours from typing the password**, and use doesn't extend it.
- A login made at `/chat` opens **only** the phone chat. `/` always asks for its own login, and
  that login also works for `/chat`, until the idle lock.

## Design

**Splitting the password.** On a login at `/login?next=/chat`, make a random pad as long as the
(padded) password. The server keeps the pad in memory under a random id, with an expiry time. The
cookie holds the id and `password XOR pad`. Neither half reveals the password alone, so a locked
server still doesn't hold it. This needs no crypto dependency. The pad is random, used for one
password, and deleted on expiry.

**Cookie.** `chat_login`, `Path=/chat`, `HttpOnly`, `SameSite=Lax`, `max_age` 24h. The path means
it is never sent to `/`, `/login` or `/api/*`, so only opening `/chat` can use it.

| Event | Remembered login |
|---|---|
| Idle lock | Kept: opening `/chat` signs in and remounts, showing the existing "Unlocking" bubble |
| Sign out, `/logoff`, `/logout` on any device | All forgotten |
| Password change | All forgotten |
| Server restart or redeploy | Forgotten, as pads are only in memory |
| 24 hours | Forgotten, and the chat session ends too, even if the server never locked |

## Changes

1. **`comfy_chatbot/remembered_logins.py`** (new, Flask-free): `remember(password)` → token,
   `recall(token)` → `(password, expires)` or `None`, `forget_all()`. A dict behind a lock (there is
   one gunicorn worker). Expired pads are dropped on each call. A malformed token gives `None`.
   `CHAT_LOGIN_SECONDS = 86400` goes in `config.py`.

2. **`comfy_chatbot/routes/sign_in.py`** (new): `sign_in(password, chat_until=None)`, the body of
   today's `login()`: session, epoch, `set_session_password`, `mark_activity`,
   `start_lazy_output_mount`. It sets `session["chat_until"]` for a chat login and removes it for a
   full one. A session without the key is a full one, so existing sessions keep working.

3. **`routes/auth.py`**
   - `login()`: when `next` is `/chat`, remember the password, set the cookie and sign in with
     `chat_until`. Otherwise as now.
   - `change_password()`: call `forget_all()` on success.

4. **`routes/decorators.py`**, `login_required`:
   - A session past its `chat_until` is invalid.
   - If the session is invalid and the endpoint is `pages.chat_app`, try the cookie: `recall`, then
     `auth_store.verify_password`, then `sign_in` with the **original** expiry. Otherwise go to login.
   - A chat session may use only the endpoints in a `CHAT_ENDPOINTS` set: the chat page, storage
     status, logoff, `/api/chats*`, `/api/llm-chats*`, `/api/memories*`, `/api/llm-models`,
     `/api/upload-reference`, `/references-file`, `/images/<name>`, job progress and cancel.
   - Elsewhere a page redirects to `/login`, and `/api/*` raises `ApiError(…, 403)`. It must not
     redirect: on the phone that would reload `/chat` for ever if an endpoint were missing from the set.

5. **`services/lockdown.py`**: `lock_down(keep_remembered=False)` calls `forget_all()` once it has
   succeeded. Only `idle_lock_down()` passes `True`, so any new caller forgets by default.

6. **`static/js/api.js`**: `loginUrl()` returns `/chat` on the phone page. The server then either
   signs in from the cookie or redirects to `/login?next=/chat`. Sign out goes the same way and
   ends at the login page, as its pad is gone.

7. **`templates/login.html`**: on the chat login, a line saying "Stays signed in for 24 hours".

8. **Docs**: save this plan to `plans/chat-remembered-login.md` and commit it first. Afterwards
   write `ADR/chat-remembered-login.md`, and update `CLAUDE.md` (phone page, idle lock, and "a new
   API call on the phone page needs an entry in `CHAT_ENDPOINTS`") and `ADR/iphone-chat-app.md`.

## Limits to record in the ADR

- The cookie crosses the LAN over plain HTTP, as the password already does at login. Someone who
  copied it could unlock the chat until it expires or someone signs out.
- Anyone holding the unlocked phone can open the chats for up to 24 hours. Signing out on any
  device ends that.
- `/api/chats` also lists and serves image chats, so a chat session could fetch those by hand. The
  phone page doesn't show them.
- Phone activity still resets the shared idle clock, as now, so it also keeps an already signed-in
  main page signed in.

## Verification

- **New `tests/test_remembered_logins.py`**, with the agent mocked and the auth epoch restored as in
  `tests/test_logoff.py`:
  - the token round-trips, expires, and survives tampering without an error; the password isn't in
    the cookie or in the server's half
  - a chat login sets the cookie with the right path and age; a main login sets none
  - after `idle_lock_down()`, `GET /chat` answers 200, primes the password and starts the mount,
    while `GET /` goes to login
  - restoring doesn't extend the 24 hours, and a live chat session ends at the limit
  - after logoff, `/logout` or a password change, `GET /chat` goes to login
  - a chat session gets a redirect from `/` and 403 from `/api/generate`, but can use the chat
    endpoints; every name in `CHAT_ENDPOINTS` exists in the URL map
- Update `tests/js/chat_app.test.js` for `loginUrl()`.
- Run `./scripts/lint`, `python -m unittest discover tests/` and `npm run test:js`.
- **By hand**, running locally with a short `IDLE_TIMEOUT_SECONDS`: sign in at `/chat`, wait for the
  lock, and reopen it. Use every control on the phone page (send, stop, attach, rename, delete,
  memory, model) and check for 403s. Then check `/` asks for a login.
- Release with `push-to-portainer`, asking before the redeploy. Then check on the iPhone's
  home-screen app, closing it fully and reopening it after the idle lock.
