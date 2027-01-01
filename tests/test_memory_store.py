"""Tests for what LLM chats remember: the store, its routes and backup. The check that fills
it is in test_llm_chats.py. See ADR/llm-chat-memory.md."""

import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from comfy_chatbot import config, image_store, llm_chats, memory_store
from comfy_chatbot.app import app
from comfy_chatbot.routes.settings import classify_settings_json
from comfy_chatbot.services.errors import ApiError


class _Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / ".memories.json"
        p = patch.object(config, "MEMORIES_FILE", self.file)
        p.start()
        self.addCleanup(p.stop)

    def texts(self):
        return [m["text"] for m in memory_store.load()]


class StoreTests(_Fixture):
    def refused(self, status, fn, *args):
        with self.assertRaises(ApiError) as e:
            fn(*args)
        self.assertEqual(e.exception.status, status)

    def test_add_update_remove(self):
        entry = memory_store.add("  Has a\n cat ")
        self.assertEqual(entry["text"], "Has a cat")
        memory_store.update(entry["id"], "Has two cats", "Has a cat")
        self.assertEqual(self.texts(), ["Has two cats"])
        self.refused(409, memory_store.update, entry["id"], "x", "Has a cat")
        self.refused(409, memory_store.remove, entry["id"], "Has a cat")
        memory_store.remove(entry["id"])
        self.refused(404, memory_store.remove, entry["id"])

    def test_limits_and_duplicates(self):
        memory_store.add("Has a cat")
        self.refused(409, memory_store.add, "has a CAT")
        self.refused(400, memory_store.add, " ")
        self.refused(400, memory_store.add, None)
        self.refused(400, memory_store.add, "x" * (config.MEMORY_MAX_CHARS + 1))
        with patch.object(config, "MEMORY_MAX_ENTRIES", 1):
            self.refused(409, memory_store.add, "Has a dog")

    def test_an_unreadable_file_is_never_overwritten_by_a_change(self):
        for content in ("{", "[]", '{"memories": [{"id": 1}]}'):
            self.file.write_text(content)
            self.refused(500, memory_store.load)
            self.refused(500, memory_store.add, "x")
            self.assertEqual(self.file.read_text(), content)
        memory_store.clear()
        self.assertEqual(self.texts(), [])

    def test_apply_makes_the_changes_it_can(self):
        cat, dog = memory_store.add("Has a cat"), memory_store.add("Has a dog")
        shown = memory_store.load()
        memory_store.add("Likes tea")
        changes = llm_chats.parse_memory_reply(json.dumps({
            "add": ["likes TEA", "Is called Ann"],
            "update": [{"number": 1, "text": "Has two cats"}, {"number": 3, "text": "no"}],
            "remove": [2]}), shown)
        with patch.object(config, "MEMORY_MAX_ENTRIES", 3):     # the removal makes room
            done = memory_store.apply(changes)
        self.assertEqual([c["op"] for c in done], ["remove", "add", "update"])
        self.assertEqual(done[0], {"op": "remove", "id": dog["id"], "text": "Has a dog"})
        self.assertEqual(done[2], {"op": "update", "id": cat["id"], "text": "Has two cats",
                                   "before": "Has a cat"})
        self.assertEqual(self.texts(), ["Has two cats", "Likes tea", "Is called Ann"])


class RouteTests(_Fixture):
    def setUp(self):
        super().setUp()
        app.testing = True
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True

    def test_requires_login(self):
        self.assertEqual(app.test_client().get("/api/memories").status_code, 302)

    def test_edit_by_hand(self):
        entry = self.client.post("/api/memories", json={"text": "Has a cat"}).get_json()
        url = f"/api/memories/{entry['id']}"
        self.assertEqual(self.client.put(url, json={"text": "Has a dog", "was": "x"}).status_code, 409)
        self.assertEqual(self.client.put(url, json={"text": "Has a dog"}).status_code, 200)
        data = self.client.get("/api/memories").get_json()
        self.assertEqual([m["text"] for m in data["memories"]], ["Has a dog"])
        self.assertEqual(self.client.delete(url, json={"was": "Has a cat"}).status_code, 409)
        self.assertEqual(self.client.delete(url).status_code, 200)
        self.client.post("/api/memories", json={"text": "Has a cat"})
        self.assertEqual(self.client.delete("/api/memories").status_code, 200)
        self.assertEqual(self.texts(), [])

    def test_503_while_storage_unmounted(self):
        with patch.object(config, "OUTPUT_VOLUME", "/host/output.luks"), \
                patch.object(image_store, "OUTPUT_VOLUME", "/host/output.luks"):
            self.assertEqual(self.client.post("/api/memories", json={"text": "x"}).status_code, 503)
        self.assertFalse(self.file.exists())

    def restore(self, content):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as out:
            out.writestr("memories.json", content)
        return self.client.post("/api/settings-restore", content_type="multipart/form-data", data={
            "file": (io.BytesIO(buf.getvalue()), "b.zip"), "apply": "1"}).get_json()

    def test_backup_and_restore(self):
        memory_store.add("Has a cat")
        saved = zipfile.ZipFile(io.BytesIO(self.client.get("/api/settings-backup").data)).read("memories.json")
        memory_store.clear()
        memory_store.add("Has a dog")
        self.assertEqual(self.restore(saved)["restored"]["memories"], 1)
        self.assertEqual(self.texts(), ["Has a cat"])
        self.assertNotIn("restored", self.restore('{"memories": [3]}'))
        self.assertEqual(self.texts(), ["Has a cat"])

    def test_a_memories_file_is_not_taken_for_macros(self):
        self.assertEqual(classify_settings_json({"memories": []}), "unknown")


if __name__ == "__main__":
    unittest.main()
