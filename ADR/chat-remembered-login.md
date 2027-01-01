# ADR: The phone chat remembers its login for 24 hours

## Context

`/chat` and the main page shared one login. After 2 idle hours the server closes the encrypted
volumes, forgets the password and revokes every session, so the phone often asked for the password
again. It should remember it for 24 hours, and the main page should stay as it was. A longer-lived
session cookie can't do that, because the volumes' key is derived from the password.

## Decision

- **The idle lock stays, and the phone unlocks the server again.** Keeping the server unlocked for
  the 24 hours was rejected, as the volumes would be open all that time.
- **The password is split in two** (`remembered_logins.py`). A login at `/login?next=/chat` makes a
  random pad. The `chat_login` cookie holds the password XORed with it, and the server holds the pad,
  in memory only. Neither half gives the password, so a locked server still doesn't have it, and no
  crypto library is needed.
- **Only opening `/chat` uses the cookie**: its path is `/chat`, so browsers never send it to the
  main page or the API. `login_required` checks the password in it, then signs in and remounts.
- **The 24 hours run from typing the password** (`CHAT_LOGIN_SECONDS`) and use doesn't extend them.
  The session ends then too (`chat_until`), even if the server never locked.
- **A login made at `/chat` opens only the phone chat.** Its session may use `CHAT_ENDPOINTS`
  (`routes/decorators.py`). Any other page goes to the login page, and the API answers 403. The API
  must not redirect, because the phone page reloads on that, for ever if an endpoint were missing
  from the set. A main-page login still opens `/chat` too, until the idle lock.
- **Forgotten on** signing out on any device, a password change and a restart. `lock_down()` forgets
  by default, and only the idle timeout asks it not to.
- On the phone page `loginUrl()` is `/chat`, where the server signs in or asks for the password.

## Consequences

- The cookie crosses the home network over plain HTTP, as the password does at login. A copy of it
  could unlock the chats until it expires or someone signs out.
- Whoever holds the unlocked phone can open the chats for up to 24 hours. Signing out on any device
  ends that.
- `/api/chats` also serves image chats, so a chat session could fetch those by hand, though the phone
  page doesn't show them.
- Use of the phone resets the shared idle clock, as before, so it also keeps a main page that is
  already signed in signed in.
- Each redeploy means typing the password again.
