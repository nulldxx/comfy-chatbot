"""Tests for deleting attachments that were never sent. See ADR/llm-unsent-attachments.md."""

import io
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from comfy_chatbot import attachments, config, generation_service, persistence
from comfy_chatbot.app import app


class TestUnsentAttachments(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.refs = self.dir / ".references"
        self.refs.mkdir()
        (self.dir / "sessions").mkdir()
        for p in (patch.object(persistence, "IMAGES_DIR", self.dir),
                  patch.object(config, "REFERENCES_DIR", self.refs),
                  patch.object(attachments, "_next_sweep", 0.0),
                  patch.dict(generation_service.jobs, clear=True)):
            p.start()
            self.addCleanup(p.stop)
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True

    def file(self, name, days=8):
        path = self.refs / name
        path.write_bytes(b"x")
        os.utime(path, (time.time() - days * 86400,) * 2)

    def chat(self, *names, chat="c"):
        (self.dir / "sessions" / f"{chat}.json").write_text(json.dumps({"messages": [
            {"role": "user", "attachments": [{"url": f"/references-file/{n}"} for n in names]}]}))

    def left(self):
        return sorted(p.name for p in self.refs.iterdir())

    def delete(self, name):
        return self.client.delete(f"/api/attachments/{name}").get_json()["deleted"]

    def upload(self, **form):
        resp = self.client.post("/api/upload-reference", content_type="multipart/form-data", data={
            "file": (io.BytesIO(b"x"), "a.mp4"), "kind": "video", **form})
        return resp.get_json()["url"].rsplit("/", 1)[-1]

    def test_only_an_upload_for_an_llm_chat_can_be_deleted(self):
        mine, other = self.upload(**{"for": "llm-chat"}), self.upload()
        self.assertTrue(self.delete(mine))
        self.assertFalse(self.delete(mine))
        self.assertFalse(self.delete(other))
        self.assertEqual(self.left(), [other])

    def test_a_pdf_goes_with_its_text(self):
        self.file("1_attach_a.pdf")
        self.file("1_attach_a.pdf.txt")
        self.assertTrue(self.delete("1_attach_a.pdf"))
        self.assertEqual(self.left(), [])

    def test_kept_while_a_chat_or_a_question_has_it(self):
        self.file("1_attach_a.png")
        job = {"status": "running", "question": {
            "attachments": [{"url": "/references-file/1_attach_a.png"}]}}
        generation_service.jobs["j"] = job
        self.assertFalse(self.delete("1_attach_a.png"))
        job["status"] = "done"
        self.chat("1_attach_a.png")
        self.assertFalse(self.delete("1_attach_a.png"))
        self.chat()
        self.assertTrue(self.delete("1_attach_a.png"))

    def test_the_sweep_takes_only_old_files_that_no_chat_has(self):
        for name in ("1_attach_old.mp4", "1_ref_old.png", "1_ref_old.pdf", "1_ref_old.pdf.txt",
                     "1_ref_table.mp4", "1_ref_table.mp3", "1_ref_used.pdf", "1_ref_used.pdf.txt"):
            self.file(name)
        self.file("1_attach_new.png", days=1)
        self.chat("1_ref_used.pdf")
        self.assertEqual(self.client.get("/api/chats").status_code, 200)
        kept = ["1_attach_new.png", "1_ref_table.mp3", "1_ref_table.mp4",
                "1_ref_used.pdf", "1_ref_used.pdf.txt"]
        self.assertEqual(self.left(), kept)
        self.file("1_attach_late.png")
        self.client.get("/api/chats")           # not again today
        self.assertIn("1_attach_late.png", self.left())

    def test_nothing_is_deleted_if_a_chat_cannot_be_read(self):
        self.file("1_attach_a.png")
        for text in ("{broken", "[]"):
            (self.dir / "sessions" / "bad.json").write_text(text)
            with patch.object(attachments, "_next_sweep", 0.0):
                attachments.sweep_if_due()
            self.assertFalse(self.delete("1_attach_a.png"))
        self.assertEqual(self.left(), ["1_attach_a.png"])


if __name__ == "__main__":
    unittest.main()
