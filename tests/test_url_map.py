"""The app's public surface: every URL and method, and which ones need a login.

Guards the blueprint split (#14): moving a route must not rename it, drop it or lose
its @login_required. A new route is added to ROUTES here.
"""

import os
import re
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from comfy_chatbot import generation_service  # noqa: E402
from comfy_chatbot.app import app  # noqa: E402

ROUTES = [
    ("/api/attachments/<filename>", "DELETE"),
    ("/", "GET"),
    ("/chat", "GET"),
    ("/desktop", "GET"),
    ("/api/add-server", "POST"),
    ("/api/aliases", "GET"),
    ("/api/aliases", "POST"),
    ("/api/aliases/<alias_from>", "DELETE"),
    ("/api/archive", "POST"),
    ("/api/archive-browse", "DELETE"),
    ("/api/archive-browse", "GET"),
    ("/api/archive-browse/close", "POST"),
    ("/api/archive-browse/media", "GET"),
    ("/api/archive-browse/status", "GET"),
    ("/api/archive-metadata/<path:rel>", "GET"),
    ("/api/batch-run", "POST"),
    ("/api/cancel/<job_id>", "POST"),
    ("/api/change-password", "POST"),
    ("/api/character-sheet", "POST"),
    ("/api/chats", "GET"),
    ("/api/chats", "POST"),
    ("/api/chats/<name>", "DELETE"),
    ("/api/chats/<name>", "GET"),
    ("/api/chats/<name>/delete-preview", "GET"),
    ("/api/chats/rename", "POST"),
    ("/api/composite-videos", "POST"),
    ("/api/extract-last-frame", "POST"),
    ("/api/face-detail", "POST"),
    ("/api/face-detail-multi", "POST"),
    ("/api/facedetailer-workflows", "GET"),
    ("/api/fscheck", "POST"),
    ("/api/generate", "POST"),
    ("/api/host-mount", "POST"),
    ("/api/host-status", "GET"),
    ("/api/host-unmount", "POST"),
    ("/api/image-metadata/<filename>", "GET"),
    ("/api/image-seed/<filename>", "GET"),
    ("/api/image2image", "POST"),
    ("/api/image2image-workflows", "GET"),
    ("/api/image2video", "POST"),
    ("/api/image2video-workflows", "GET"),
    ("/api/images", "DELETE"),
    ("/api/images", "GET"),
    ("/api/images/<filename>", "DELETE"),
    ("/api/import-image", "POST"),
    ("/api/inpaint", "POST"),
    ("/api/inpainting-workflows", "GET"),
    ("/api/jobs", "GET"),
    ("/api/jobs/<job_id>", "DELETE"),
    ("/api/last-seed", "GET"),
    ("/api/last-sent-workflow", "GET"),
    ("/api/llm", "POST"),
    ("/api/llm-chats/<name>", "PATCH"),
    ("/api/llm-chats/<name>/images", "POST"),
    ("/api/llm-chats/<name>/turn", "POST"),
    ("/api/llm-models", "GET"),
    ("/api/tool-permission/<job_id>", "POST"),
    ("/api/logoff", "POST"),
    ("/api/loras", "GET"),
    ("/api/macros", "GET"),
    ("/api/macros", "POST"),
    ("/api/macros/<macro_name>", "DELETE"),
    ("/api/memories", "DELETE"),
    ("/api/memories", "GET"),
    ("/api/memories", "POST"),
    ("/api/memories/<ident>", "DELETE"),
    ("/api/memories/<ident>", "PUT"),
    ("/api/progress/<job_id>", "GET"),
    ("/api/prompts", "GET"),
    ("/api/prompts", "PUT"),
    ("/api/purge", "POST"),
    ("/api/removal-workflows", "GET"),
    ("/api/remove", "POST"),
    ("/api/retry-shot/<job_id>", "POST"),
    ("/api/save-image", "POST"),
    ("/api/sequence-run", "POST"),
    ("/api/server-auto-purge", "POST"),
    ("/api/server-power", "POST"),
    ("/api/server-status", "GET"),
    ("/api/servers", "GET"),
    ("/api/settings-backup", "GET"),
    ("/api/settings-restore", "POST"),
    ("/api/storage-status", "GET"),
    ("/api/text2video", "POST"),
    ("/api/text2video-workflows", "GET"),
    ("/api/upload-inpaint-image", "POST"),
    ("/api/upload-mask", "POST"),
    ("/api/upload-reference", "POST"),
    ("/api/upscale", "POST"),
    ("/api/upscaler-workflows", "GET"),
    ("/api/vid-upscaler-workflows", "GET"),
    ("/api/video-story", "POST"),
    ("/api/video-upscale", "POST"),
    ("/api/workflow-variants/<kind>/<path:name>", "GET"),
    ("/api/workflows", "GET"),
    ("/archive-file/<path:rel>", "GET"),
    ("/health", "GET"),
    ("/images/<filename>", "GET"),
    ("/login", "GET POST"),
    ("/logout", "GET"),
    ("/references-file/<filename>", "GET"),
]

# Reachable without a session. Everything else must redirect to /login.
# /api/host-unmount can only lock the archive; `m -u` calls it from cron.
PUBLIC = {"/health", "/login", "/api/host-unmount"}


class TestUrlMap(unittest.TestCase):
    def test_urls_and_methods_are_unchanged(self):
        actual = sorted(
            (r.rule, " ".join(sorted(r.methods - {"HEAD", "OPTIONS"})))
            for r in app.url_map.iter_rules() if r.endpoint != "static")
        self.assertEqual(actual, sorted(ROUTES))

    def test_every_other_route_requires_a_login(self):
        client = app.test_client()
        for rule, methods in ROUTES:
            if rule in PUBLIC:
                continue
            url = re.sub(r"<[^>]+>", "x", rule)
            for method in methods.split():
                with self.subTest(method=method, rule=rule):
                    resp = client.open(url, method=method)
                    self.assertEqual(resp.status_code, 302)
                    self.assertIn("/login", resp.location)


class TestBrowsersKeepNothing(unittest.TestCase):
    """A browser's cache is not encrypted (privacy.forbid_storing)."""

    def test_only_static_files_may_be_stored(self):
        client = app.test_client()
        with client.session_transaction() as session:
            session["authenticated"] = True
        for url in ("/", "/chat", "/desktop", "/login", "/api/chats", "/api/chats?q=x", "/api/chats/none",
                    "/api/progress/none", "/references-file/none.png", "/nowhere"):
            with self.subTest(url=url):
                self.assertEqual(client.get(url).headers["Cache-Control"], "no-store")
        self.assertNotIn("no-store", client.get("/static/js/chat_app.js").headers["Cache-Control"])

    def test_nor_a_streamed_answer(self):
        channel = generation_service._JobChannel()
        channel.send('{"type": "done", "text": "x"}')
        with generation_service.jobs_lock:
            generation_service.jobs["stream"] = {"channel": channel, "status": "done"}
        self.addCleanup(generation_service.jobs.pop, "stream", None)
        client = app.test_client()
        with client.session_transaction() as session:
            session["authenticated"] = True
        response = client.get("/api/progress/stream")
        self.assertEqual(response.mimetype, "text/event-stream")
        self.assertEqual(response.headers["Cache-Control"], "no-store")


class TestImportStartsNoThreads(unittest.TestCase):
    """gunicorn preloads the app, and threads don't survive the fork."""

    def test_importing_the_app_starts_no_threads(self):
        code = "import threading, comfy_chatbot.app; print(threading.active_count())"
        proc = subprocess.run([sys.executable, "-c", code], cwd=ROOT,
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.split()[-1], "1")


if __name__ == "__main__":
    unittest.main()
