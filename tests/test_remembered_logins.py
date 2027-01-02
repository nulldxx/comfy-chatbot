"""The phone chat's remembered login: see ADR/chat-remembered-login.md."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot import auth_store, config, idle_lock, remembered_logins
from comfy_chatbot.app import app
from comfy_chatbot.routes.decorators import CHAT_ENDPOINTS, CHAT_LOGIN_COOKIE, CHAT_PAGES
from comfy_chatbot.services import auth_state, lockdown, volumes

PASSWORD = "pässword-1"
DAY = 24 * 60 * 60


class TestTokens(unittest.TestCase):
    def setUp(self):
        self.addCleanup(remembered_logins.forget_all)

    def test_round_trip(self):
        for password in ("x", PASSWORD, "long" * 50):
            token, expires = remembered_logins.remember(password)
            self.assertEqual(remembered_logins.recall(token), (password, expires))

    def test_neither_half_holds_the_password(self):
        token, _ = remembered_logins.remember(PASSWORD)
        ident, masked = token.split(".")
        for half in (bytes.fromhex(masked), remembered_logins._pads[ident][0]):
            self.assertNotIn(PASSWORD.encode(), half)

    def test_a_damaged_token_is_nothing(self):
        token, _ = remembered_logins.remember(PASSWORD)
        ident = token.split(".")[0]
        for bad in (None, "", ".", "nope.00", ident, f"{ident}.", f"{ident}.zz", token + "00"):
            self.assertIsNone(remembered_logins.recall(bad))

    def test_the_pad_goes_when_it_expires(self):
        token, expires = remembered_logins.remember(PASSWORD)
        with patch.object(remembered_logins.time, "time", return_value=expires):
            self.assertIsNone(remembered_logins.recall(token))
        self.assertEqual(remembered_logins._pads, {})


class TestChatLogin(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(remembered_logins.forget_all)
        self.addCleanup(auth_store.clear_session_password)
        # Process-global, and a lockdown would revoke the other tests' sessions.
        self.addCleanup(setattr, auth_state, "_auth_epoch", auth_state._auth_epoch)
        self.addCleanup(idle_lock._reset_for_tests)
        idle_lock._reset_for_tests()
        for target, name, value in (
                (auth_store, "AUTH_FILE", Path(tmp.name) / ".auth.json"),
                (config, "ARCHIVE_VOLUME", ""), (config, "OUTPUT_VOLUME", "")):
            self._patch(target, name, value)
        mount = patch.object(volumes, "start_lazy_output_mount")
        self.mount = mount.start()
        self.addCleanup(mount.stop)
        auth_store.save_password_hash(PASSWORD)
        self.client = app.test_client()

    def _patch(self, target, name, value):
        p = patch.object(target, name, value)
        p.start()
        self.addCleanup(p.stop)

    def login(self, page="/chat", client=None):
        response = (client or self.client).post(f"/login?next={page}", data={
            "username": config.USERNAME, "password": PASSWORD})
        self.assertEqual(response.location, page)
        return response

    def assertSignedOut(self, page="/chat"):
        response = self.client.get(page)
        self.assertEqual(response.status_code, 302)
        self.assertTrue(response.location.startswith("/login"))

    def test_only_a_chat_login_sets_the_cookie(self):
        self.assertNotIn(CHAT_LOGIN_COOKIE, str(self.login("/").headers))
        cookie = next(c for c in self.login().headers.getlist("Set-Cookie")
                      if c.startswith(CHAT_LOGIN_COOKIE))
        for part in ("Path=/chat", "HttpOnly", "SameSite=Lax", f"Max-Age={DAY}"):
            self.assertIn(part, cookie)

    def test_chat_unlocks_again_after_an_idle_lock(self):
        self.login()
        self.assertTrue(lockdown.idle_lock_down())
        self.assertIsNone(auth_store.current_password())
        self.mount.reset_mock()
        self.assertEqual(self.client.get("/api/storage-status").status_code, 302)
        self.assertSignedOut("/")
        self.assertIsNone(auth_store.current_password())

        self.assertEqual(self.client.get("/chat").status_code, 200)
        self.assertEqual(auth_store.current_password(), PASSWORD)
        self.mount.assert_called_once()
        self.assertEqual(self.client.get("/api/storage-status").status_code, 200)
        self.assertSignedOut("/")

    def test_a_main_login_is_not_remembered(self):
        self.login("/")
        self.assertEqual(self.client.get("/chat").status_code, 200)
        lockdown.idle_lock_down()
        self.assertSignedOut("/chat")

    def test_unlocking_does_not_extend_the_limit(self):
        self.login()
        with self.client.session_transaction() as sess:
            until = sess["chat_until"]
        lockdown.idle_lock_down()
        self.client.get("/chat")
        with self.client.session_transaction() as sess:
            self.assertEqual(sess["chat_until"], until)

    def test_a_session_in_use_ends_at_the_limit(self):
        self.login()
        with self.client.session_transaction() as sess:
            sess["chat_until"] = 1
        remembered_logins.forget_all()
        self.assertEqual(self.client.get("/api/storage-status").status_code, 302)
        self.assertSignedOut()

    def test_signing_out_anywhere_forgets_it(self):
        for sign_out in (lambda c: c.post("/api/logoff"), lambda c: c.get("/logout")):
            self.login()
            other = app.test_client()
            self.login("/", other)
            sign_out(other)
            self.assertSignedOut()

    def test_changing_the_password_forgets_it(self):
        self.login()
        other = app.test_client()
        self.login("/", other)
        response = other.post("/api/change-password", json={
            "current": PASSWORD, "new": "another-one", "confirm": "another-one"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(remembered_logins._pads, {})
        lockdown.idle_lock_down()
        self.assertSignedOut()

    def test_a_remembered_password_is_still_checked(self):
        self.login()
        lockdown.idle_lock_down()
        auth_store.save_password_hash("another-one")
        self.assertSignedOut()
        self.assertIsNone(auth_store.current_password())

    def test_a_chat_login_opens_only_the_chat(self):
        self.login()
        self.assertSignedOut("/")
        refused = self.client.post("/api/generate", json={})
        self.assertEqual(refused.status_code, 403)
        self.assertIn("LLM chats", refused.get_json()["error"])
        self.assertEqual(self.client.get("/chat").status_code, 200)   # still signed in
        self.login("/")
        self.assertEqual(self.client.get("/").status_code, 200)

    def test_the_desktop_page_remembers_its_own_login(self):
        self.assertIn("Path=/desktop", str(self.login("/desktop").headers))
        lockdown.idle_lock_down()
        self.assertSignedOut("/chat")              # its cookie is for /desktop alone
        self.assertEqual(self.client.get("/desktop").status_code, 200)
        self.assertEqual(auth_store.current_password(), PASSWORD)
        self.assertSignedOut("/")

    def test_the_pages_are_at_their_addresses(self):
        for path, endpoint in CHAT_PAGES.items():
            self.assertEqual([r.rule for r in app.url_map.iter_rules(endpoint)], [path])

    def test_the_allowed_endpoints_exist(self):
        self.assertLessEqual(CHAT_ENDPOINTS, set(app.view_functions))


if __name__ == "__main__":
    unittest.main()
