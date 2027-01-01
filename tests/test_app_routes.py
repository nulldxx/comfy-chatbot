"""Tests for app.py routes not covered by other test files.

Covers: catalogue endpoints, image management, session/alias CRUD, upload-mask
endpoints, and generation-route validation (with start_generation_job mocked
so no ComfyUI connection is needed).
"""
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot.routes import archive
from comfy_chatbot import catalogue
from comfy_chatbot import config
import flask
from comfy_chatbot import generation_service
from comfy_chatbot import gpu_engine
from comfy_chatbot.routes import parsers
from comfy_chatbot.services.errors import ApiError
from comfy_chatbot import profanity
from comfy_chatbot import server_status
from comfy_chatbot.routes import settings
from comfy_chatbot import image_store as image_store_module
from comfy_chatbot import persistence as persistence_module
from comfy_chatbot import seed_store as seed_store_module
from comfy_chatbot.app import app
from tests.pdfs import make_pdf
from tests.workflow_kinds import patch_workflow_dir


def _auth(client):
    with client.session_transaction() as sess:
        sess["authenticated"] = True


class _AppFixture(unittest.TestCase):
    """Base class: authenticated client + temp IMAGES_DIR."""

    def setUp(self):
        app.testing = True
        self.client = app.test_client()
        _auth(self.client)
        self.tmp = tempfile.mkdtemp()
        self.images_dir = Path(self.tmp) / "images"
        self.images_dir.mkdir()
        self.references_dir = self.images_dir / ".references"
        self.references_dir.mkdir()
        self._patcher_images = patch.object(config, "IMAGES_DIR", self.images_dir)
        self._patcher_images.start()
        self._patcher_refs = patch.object(config, "REFERENCES_DIR", self.references_dir)
        self._patcher_refs.start()
        self._patcher_refs_store = patch.object(
            image_store_module, "REFERENCES_DIR", self.references_dir
        )
        self._patcher_refs_store.start()
        self._patcher_images_store = patch.object(
            image_store_module, "IMAGES_DIR", self.images_dir
        )
        self._patcher_images_store.start()
        self._patcher_pers = patch.object(
            persistence_module, "IMAGES_DIR", self.images_dir
        )
        self._patcher_pers.start()

    def tearDown(self):
        self._patcher_images.stop()
        self._patcher_refs.stop()
        self._patcher_refs_store.stop()
        self._patcher_images_store.stop()
        self._patcher_pers.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _make_image(self, name="test.png"):
        p = self.images_dir / name
        p.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 10)
        return p


# ---------------------------------------------------------------------------
# Catalogue endpoints
# ---------------------------------------------------------------------------

class TestCatalogueEndpoints(_AppFixture):
    def test_api_servers_returns_default(self):
        resp = self.client.get("/api/servers")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertIsInstance(data, list)
        self.assertGreater(len(data), 0)

    def test_api_workflows_returns_list(self):
        resp = self.client.get("/api/workflows")
        self.assertEqual(resp.status_code, 200)
        self.assertIsInstance(resp.get_json(), list)

    def test_api_facedetailer_workflows_returns_list(self):
        resp = self.client.get("/api/facedetailer-workflows")
        self.assertEqual(resp.status_code, 200)
        self.assertIsInstance(resp.get_json(), list)

    def test_api_upscaler_workflows_returns_list(self):
        resp = self.client.get("/api/upscaler-workflows")
        self.assertEqual(resp.status_code, 200)
        self.assertIsInstance(resp.get_json(), list)

    def test_api_image2image_workflows_returns_list(self):
        resp = self.client.get("/api/image2image-workflows")
        self.assertEqual(resp.status_code, 200)
        self.assertIsInstance(resp.get_json(), list)

    def test_api_inpainting_workflows_returns_list(self):
        resp = self.client.get("/api/inpainting-workflows")
        self.assertEqual(resp.status_code, 200)
        self.assertIsInstance(resp.get_json(), list)

    def test_api_workflow_variants_lists_a_templates_alternates(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            (base / "wf.json").write_text(json.dumps({
                "1": {"class_type": "UNETLoader",
                      "inputs": {"unet_name": "a_int8.safetensors, a_fp16.safetensors"}},
            }))
            with patch_workflow_dir("image2video", base):
                resp = self.client.get("/api/workflow-variants/image2video/wf")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["variants"], ["a_int8", "a_fp16"])

    def test_api_workflow_variants_unknown_kind_returns_404(self):
        resp = self.client.get("/api/workflow-variants/nope/wf")
        self.assertEqual(resp.status_code, 404)

    def test_api_workflow_variants_unknown_workflow_returns_empty(self):
        with tempfile.TemporaryDirectory() as d:
            with patch_workflow_dir("image2video", d):
                resp = self.client.get("/api/workflow-variants/image2video/missing")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["variants"], [])


class TestLastSeed(_AppFixture):
    def test_null_before_any_generation(self):
        from comfy_chatbot import generation_service as gs
        gs._last_seed = None
        resp = self.client.get("/api/last-seed")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"seed": None})

    def test_returns_seed_as_string(self):
        from comfy_chatbot import generation_service as gs
        # A full 64-bit seed would lose precision as a JSON number in the browser,
        # so it must come back as a string.
        big = 2**64 - 1
        gs.set_last_seed(big)
        resp = self.client.get("/api/last-seed")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"seed": str(big)})


class _SeedStoreFixture(_AppFixture):
    """_AppFixture with seed_store pointed at the temp IMAGES_DIR."""

    def setUp(self):
        super().setUp()
        self._patcher_seeds = patch.object(
            seed_store_module, "SEEDS_FILE", self.images_dir / ".seeds.json"
        )
        self._patcher_seeds.start()
        self._patcher_seeds_dir = patch.object(
            seed_store_module, "IMAGES_DIR", self.images_dir
        )
        self._patcher_seeds_dir.start()

    def tearDown(self):
        self._patcher_seeds.stop()
        self._patcher_seeds_dir.stop()
        super().tearDown()


class TestImageSeed(_SeedStoreFixture):
    """GET /api/image-seed/<filename> — the per-file seed behind "Copy seed"."""

    def test_returns_recorded_seed_as_string(self):
        # As with /api/last-seed, a full 64-bit seed must come back as a string or
        # the browser rounds it and silently reproduces a different image.
        big = 2**64 - 1
        self._make_image("a.png")
        seed_store_module.record_seeds(["a.png"], big)
        resp = self.client.get("/api/image-seed/a.png")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"seed": str(big)})

    def test_null_when_no_seed_recorded(self):
        self._make_image("a.png")
        resp = self.client.get("/api/image-seed/a.png")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"seed": None})

    def test_null_for_unknown_file(self):
        # The store is an index, not a directory listing: an absent image is just
        # an absent seed, not a 404.
        resp = self.client.get("/api/image-seed/never-existed.png")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"seed": None})

    def test_rejects_non_media_extension(self):
        resp = self.client.get("/api/image-seed/.seeds.json")
        self.assertEqual(resp.status_code, 400)

    def test_rejects_traversal(self):
        resp = self.client.get("/api/image-seed/..%2F..%2Fetc%2Fpasswd.png")
        self.assertIn(resp.status_code, (400, 404))

    def test_delete_image_forgets_its_seed(self):
        self._make_image("a.png")
        seed_store_module.record_seeds(["a.png"], 42)
        self.assertEqual(self.client.delete("/api/images/a.png").status_code, 200)
        self.assertEqual(self.client.get("/api/image-seed/a.png").get_json(),
                         {"seed": None})

    def test_delete_all_images_clears_the_store(self):
        self._make_image("a.png")
        self._make_image("b.png")
        seed_store_module.record_seeds(["a.png", "b.png"], 42)
        self.assertEqual(self.client.delete("/api/images").status_code, 200)
        self.assertEqual(self.client.get("/api/image-seed/a.png").get_json(),
                         {"seed": None})


class TestImageMetadata(_SeedStoreFixture):
    """GET /api/image-metadata/<filename> — the right-click "Inspect" table."""

    def test_png_with_embedded_graph(self):
        from tests.test_media_metadata import API_GRAPH, UI_GRAPH, make_png
        (self.images_dir / "a.png").write_bytes(make_png([
            (b"tEXt", b"prompt\x00" + json.dumps(API_GRAPH).encode()),
            (b"tEXt", b"workflow\x00" + json.dumps(UI_GRAPH).encode()),
        ]))
        seed_store_module.record_seeds(["a.png"], 7)
        resp = self.client.get("/api/image-metadata/a.png")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["prompt"], API_GRAPH)
        self.assertEqual(data["workflow"], UI_GRAPH)
        self.assertEqual(data["seed"], "7")
        self.assertEqual(data["file"]["name"], "a.png")
        self.assertIn({"Prompt": "a cat on a mat"},
                      [{r["label"]: r["value"]} for r in data["summary"]])

    def test_file_without_metadata(self):
        self._make_image("a.jpg")
        seed_store_module.record_seeds(["a.jpg"], 42)
        data = self.client.get("/api/image-metadata/a.jpg").get_json()
        self.assertEqual(data["summary"], [])
        self.assertIsNone(data["prompt"])
        self.assertEqual(data["seed"], "42")

    def test_missing_file_404(self):
        self.assertEqual(self.client.get("/api/image-metadata/nope.png").status_code, 404)

    def test_rejects_non_media_extension(self):
        self.assertEqual(self.client.get("/api/image-metadata/.seeds.json").status_code, 400)

    def test_rejects_traversal(self):
        resp = self.client.get("/api/image-metadata/..%2F..%2Fetc%2Fpasswd.png")
        self.assertIn(resp.status_code, (400, 404))

    def test_requires_login(self):
        with self.client.session_transaction() as sess:
            sess.clear()
        resp = self.client.get("/api/image-metadata/a.png")
        self.assertIn(resp.status_code, (302, 401))


class TestArchiveMetadata(_SeedStoreFixture):
    """GET /api/archive-metadata/<path> — Inspect in the /archive-explore grid."""

    def setUp(self):
        super().setUp()
        self.archive_dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.archive_dir, ignore_errors=True)
        for module, target, value in (
                (config, "ARCHIVE_MOUNT_DIR", self.archive_dir),
                (archive, "_archive_browse_open", lambda: None)):
            patcher = patch.object(module, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_png_in_subfolder(self):
        from tests.test_media_metadata import API_GRAPH, make_png
        folder = self.archive_dir / "staging" / "my folder"
        folder.mkdir(parents=True)
        (folder / "a 001.png").write_bytes(make_png([
            (b"tEXt", b"prompt\x00" + json.dumps(API_GRAPH).encode()),
        ]))
        resp = self.client.get("/api/archive-metadata/staging/my%20folder/a%20001.png")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["prompt"], API_GRAPH)
        self.assertEqual(data["file"]["name"], "a 001.png")
        self.assertIsNone(data["seed"])

    def test_missing_file_404(self):
        self.assertEqual(
            self.client.get("/api/archive-metadata/staging/nope.png").status_code, 404)

    def test_rejects_hidden_and_non_media(self):
        (self.archive_dir / ".marker.png").write_bytes(b"x")
        (self.archive_dir / "notes.txt").write_text("x")
        self.assertEqual(
            self.client.get("/api/archive-metadata/.marker.png").status_code, 400)
        self.assertEqual(
            self.client.get("/api/archive-metadata/notes.txt").status_code, 400)

    def test_rejects_traversal(self):
        resp = self.client.get("/api/archive-metadata/..%2F..%2Fetc%2Fpasswd.png")
        self.assertIn(resp.status_code, (400, 404))

    def test_lease_refusal_passes_through(self):
        with patch.object(archive, "_archive_browse_open",
                          lambda: (flask.jsonify({"error": "busy"}), 409)):
            resp = self.client.get("/api/archive-metadata/a.png")
        self.assertEqual(resp.status_code, 409)

    def test_requires_login(self):
        with self.client.session_transaction() as sess:
            sess.clear()
        resp = self.client.get("/api/archive-metadata/a.png")
        self.assertIn(resp.status_code, (302, 401))


class TestParseSeed(unittest.TestCase):
    def test_none_when_absent(self):
        self.assertIsNone(parsers.parse_seed({}))

    def test_accepts_string_seed(self):
        self.assertEqual(parsers.parse_seed({"seed": "18446744073709551615"}), 2**64 - 1)

    def test_rejects_out_of_range(self):
        with self.assertRaises(ApiError):
            parsers.parse_seed({"seed": 2**64})

    def test_rejects_non_integer(self):
        with self.assertRaises(ApiError):
            parsers.parse_seed({"seed": "abc"})


class TestAddServer(_AppFixture):
    def setUp(self):
        super().setUp()
        self.wf_dir = Path(self.tmp) / "workflows"
        self.wf_dir.mkdir()
        self._wf_patcher = patch.object(config, "COMFY_WORKFLOW_DIR", self.wf_dir)
        self._wf_patcher.start()
        # api_add_server reads the existing list through catalogue.
        from comfy_chatbot import catalogue as catalogue_module
        self._cat_patcher = patch.object(catalogue_module, "COMFY_WORKFLOW_DIR", self.wf_dir)
        self._cat_patcher.start()

    def tearDown(self):
        self._cat_patcher.stop()
        self._wf_patcher.stop()
        super().tearDown()

    def _post(self, **kwargs):
        payload = {"name": "srv", "host": "10.0.0.1", "port": 8188, "os": "unix"}
        payload.update(kwargs)
        return self.client.post("/api/add-server", json=payload)

    def test_valid_server_returns_entry(self):
        resp = self._post()
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["name"], "srv")
        self.assertEqual(data["host"], "10.0.0.1")

    def test_missing_name_returns_400(self):
        resp = self._post(name="")
        self.assertEqual(resp.status_code, 400)

    def test_missing_host_returns_400(self):
        resp = self._post(host="")
        self.assertEqual(resp.status_code, 400)

    def test_invalid_port_returns_400(self):
        resp = self._post(port="not-a-number")
        self.assertEqual(resp.status_code, 400)

    def test_port_out_of_range_returns_400(self):
        resp = self._post(port=99999)
        self.assertEqual(resp.status_code, 400)

    def test_invalid_os_returns_400(self):
        resp = self._post(os="beos")
        self.assertEqual(resp.status_code, 400)

    def test_re_adding_keeps_auto_purge_choice(self):
        (self.wf_dir / "servers.json").write_text(json.dumps({"servers": [
            {"name": "srv", "host": "old", "port": 1, "os": "unix", "auto_purge": False}]}))
        self._post()
        saved = json.loads((self.wf_dir / "servers.json").read_text())["servers"]
        self.assertEqual(len(saved), 1)
        self.assertEqual(saved[0]["host"], "10.0.0.1")
        self.assertIs(saved[0]["auto_purge"], False)

    def test_restore_servers_keeps_bool_auto_purge(self):
        n = settings._restore_servers({"servers": [
            {"name": "a", "host": "a", "port": 1, "os": "unix", "auto_purge": False},
            {"name": "b", "host": "b", "port": 2, "os": "unix", "auto_purge": "no"},
        ]})
        self.assertEqual(n, 2)
        saved = json.loads((self.wf_dir / "servers.json").read_text())["servers"]
        self.assertIs(saved[0]["auto_purge"], False)
        self.assertNotIn("auto_purge", saved[1])

    def test_saves_servers_json(self):
        self._post()
        servers_file = self.wf_dir / "servers.json"
        self.assertTrue(servers_file.is_file())
        data = json.loads(servers_file.read_text())
        self.assertEqual(data["servers"][0]["name"], "srv")


# ---------------------------------------------------------------------------
# /server-status and /server-power (the ComfyTray panel)
# ---------------------------------------------------------------------------

_CATALOGUE = [
    {"name": "mordor", "host": "mordor", "port": 8000, "os": "windows"},
    {"name": "laptop", "host": "10.0.0.9", "port": 8188, "os": "unix"},
]


class TestServerAutoPurgeEndpoint(_AppFixture):
    def setUp(self):
        super().setUp()
        from comfy_chatbot import catalogue as catalogue_module
        self.wf_dir = Path(self.tmp) / "workflows"
        self.wf_dir.mkdir()
        (self.wf_dir / "servers.json").write_text(json.dumps({"servers": _CATALOGUE}))
        self._wf_patcher = patch.object(catalogue_module, "COMFY_WORKFLOW_DIR", self.wf_dir)
        self._wf_patcher.start()

    def tearDown(self):
        self._wf_patcher.stop()
        super().tearDown()

    def _post(self, payload):
        return self.client.post("/api/server-auto-purge", json=payload)

    def test_non_bool_enabled_is_400(self):
        resp = self._post({"server": "mordor:8000", "enabled": "false"})
        self.assertEqual(resp.status_code, 400)

    def test_unknown_server_is_404(self):
        resp = self._post({"server": "evil:1", "enabled": False})
        self.assertEqual(resp.status_code, 404)

    def test_disable_saves_and_cancels_pending_purge(self):
        with patch.object(generation_service, "cancel_auto_purge") as cancel:
            resp = self._post({"server": "mordor:8000", "enabled": False})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"server": "mordor:8000", "auto_purge": False})
        saved = json.loads((self.wf_dir / "servers.json").read_text())["servers"]
        self.assertIs(saved[0]["auto_purge"], False)
        self.assertNotIn("auto_purge", saved[1])
        cancel.assert_called_once_with("mordor:8000")

    def test_enable_does_not_cancel(self):
        with patch.object(generation_service, "cancel_auto_purge") as cancel:
            resp = self._post({"server": "10.0.0.9:8188", "enabled": True})
        self.assertEqual(resp.status_code, 200)
        cancel.assert_not_called()


class TestServerStatusEndpoints(_AppFixture):
    """The panel's two routes. server_status's own probes are covered by
    tests/test_server_status.py; here it is patched out so nothing touches a
    network, and what is checked is the routing, the SSRF guard and the
    error-to-status-code mapping."""

    def _with_catalogue(self):
        return patch.object(catalogue, "server_catalogue_with_default",
                            return_value=list(_CATALOGUE))

    def test_status_probes_every_catalogue_server(self):
        probed = [
            {"name": "mordor", "host": "mordor", "port": 8000, "os": "windows",
             "address": "mordor:8000",
             "comfy": {"reachable": True, "version": "0.34.2", "error": None},
             "tray": {"reachable": True, "running": True, "pid": 4312, "port": 8000,
                      "uptime_seconds": 8040.0, "changed": False, "error": None}},
        ]
        with self._with_catalogue(), \
             patch.object(server_status, "probe_all",
                          return_value=probed) as probe_all:
            resp = self.client.get("/api/server-status")

        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(data["servers"], probed)
        self.assertEqual(data["tray_port"], config.COMFY_TRAY_PORT)
        self.assertEqual(probe_all.call_args[0][0], _CATALOGUE)

    def test_power_start_reaches_the_right_host(self):
        status = {"reachable": True, "running": True, "pid": 1, "port": 8000,
                  "uptime_seconds": 0.1, "changed": True, "error": None}
        with self._with_catalogue(), \
             patch.object(server_status, "tray_power",
                          return_value=status) as power:
            resp = self.client.post("/api/server-power",
                                    json={"server": "mordor:8000", "action": "start"})

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["tray"], status)
        # Addressed by host, not by the pasted address: the tray is on its own port.
        self.assertEqual((power.call_args[0], power.call_args[1]),
                         (("mordor", "start"), {"engine": "comfy"}))

    def test_power_stop_is_accepted(self):
        with self._with_catalogue(), \
             patch.object(server_status, "tray_power",
                          return_value={"reachable": True, "running": False,
                                        "changed": True}) as power:
            resp = self.client.post("/api/server-power",
                                    json={"server": "10.0.0.9:8188", "action": "stop"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(power.call_args[0], ("10.0.0.9", "stop"))

    def test_basalt_starts_through_the_busy_check_and_stops_directly(self):
        with self._with_catalogue(), \
             patch.object(gpu_engine, "request_basalt", return_value={"running": True}) as start, \
             patch.object(server_status, "tray_power", return_value={"running": False}) as power:
            for action in ("start", "stop"):
                resp = self.client.post("/api/server-power", json={
                    "server": "mordor:8000", "engine": "basalt", "action": action})
                self.assertEqual(resp.status_code, 200)
        self.assertEqual(start.call_args[0][0], "mordor")
        power.assert_called_once_with("mordor", "stop", engine="basalt")

    def test_basalt_start_is_409_while_comfyui_works(self):
        with self._with_catalogue(), \
             patch.object(gpu_engine, "request_basalt",
                          side_effect=gpu_engine.EngineBusy("rendering")):
            resp = self.client.post("/api/server-power", json={
                "server": "mordor:8000", "engine": "basalt", "action": "start"})
        self.assertEqual((resp.status_code, resp.get_json()["error"]), (409, "rendering"))

    def test_unknown_engine_is_400(self):
        with self._with_catalogue():
            resp = self.client.post("/api/server-power", json={
                "server": "mordor:8000", "engine": "ollama", "action": "start"})
        self.assertEqual(resp.status_code, 400)

    def test_bad_action_is_400(self):
        with self._with_catalogue(), \
             patch.object(server_status, "tray_power") as power:
            resp = self.client.post("/api/server-power",
                                    json={"server": "mordor:8000", "action": "restart"})
        self.assertEqual(resp.status_code, 400)
        power.assert_not_called()

    def test_unknown_server_is_404_and_is_never_contacted(self):
        """The SSRF guard: this route can spawn a process on the far end, so it
        only ever posts to a host the catalogue names."""
        with self._with_catalogue(), \
             patch.object(server_status, "tray_power") as power:
            resp = self.client.post("/api/server-power",
                                    json={"server": "evil.example:80", "action": "start"})
        self.assertEqual(resp.status_code, 404)
        power.assert_not_called()

    def test_right_host_wrong_port_is_still_rejected(self):
        with self._with_catalogue(), \
             patch.object(server_status, "tray_power") as power:
            resp = self.client.post("/api/server-power",
                                    json={"server": "mordor:22", "action": "start"})
        self.assertEqual(resp.status_code, 404)
        power.assert_not_called()

    def test_tray_failure_is_502_carrying_its_message(self):
        with self._with_catalogue(), \
             patch.object(server_status, "tray_power",
                          side_effect=server_status.TrayError(
                              "ComfyUI folder not found")):
            resp = self.client.post("/api/server-power",
                                    json={"server": "mordor:8000", "action": "start"})
        self.assertEqual(resp.status_code, 502)
        self.assertIn("ComfyUI folder not found", resp.get_json()["error"])


# ---------------------------------------------------------------------------
# Image management
# ---------------------------------------------------------------------------

class TestImageEndpoints(_AppFixture):
    def test_api_images_returns_list(self):
        self._make_image("a.png")
        self._make_image("b.png")
        resp = self.client.get("/api/images")
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(len(data), 2)

    def test_api_images_today_filter(self):
        self._make_image("today.png")
        resp = self.client.get("/api/images?filter=today")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(resp.get_json()), 1)

    def test_delete_image(self):
        self._make_image("del.png")
        resp = self.client.delete("/api/images/del.png")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["deleted"], "del.png")
        self.assertFalse((self.images_dir / "del.png").is_file())

    def test_delete_image_not_found(self):
        resp = self.client.delete("/api/images/ghost.png")
        self.assertEqual(resp.status_code, 404)

    def test_delete_image_invalid_filename(self):
        # "%20" decodes to a space; secure_filename changes it → 400
        resp = self.client.delete("/api/images/my%20file.png")
        self.assertEqual(resp.status_code, 400)

    def test_delete_all_images(self):
        self._make_image("x.png")
        self._make_image("y.png")
        resp = self.client.delete("/api/images")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["deleted"], 2)
        self.assertEqual(list(self.images_dir.glob("*.png")), [])

    def test_serve_image(self):
        self._make_image("pic.png")
        resp = self.client.get("/images/pic.png")
        self.assertEqual(resp.status_code, 200)


# ---------------------------------------------------------------------------
# Upload endpoints
# ---------------------------------------------------------------------------

class TestUploadMask(_AppFixture):
    def setUp(self):
        super().setUp()
        masks_dir = self.images_dir / ".masks"
        masks_dir.mkdir(exist_ok=True)
        self._masks_patcher = patch.object(image_store_module, "MASKS_DIR", masks_dir)
        self._masks_patcher.start()

    def tearDown(self):
        self._masks_patcher.stop()
        super().tearDown()

    def _b64(self, data=b"\x89PNG"):
        return base64.b64encode(data).decode()

    def test_valid_mask_returns_token(self):
        resp = self.client.post("/api/upload-mask", json={"data": self._b64()})
        self.assertEqual(resp.status_code, 200)
        self.assertIn("token", resp.get_json())

    def test_missing_data_returns_400(self):
        resp = self.client.post("/api/upload-mask", json={})
        self.assertEqual(resp.status_code, 400)

    def test_invalid_base64_returns_400(self):
        resp = self.client.post("/api/upload-mask", json={"data": "!!!notbase64!!!"})
        self.assertEqual(resp.status_code, 400)


class TestUploadInpaintImage(_AppFixture):
    def setUp(self):
        super().setUp()
        inpaint_dir = self.images_dir / ".inpaint-inputs"
        inpaint_dir.mkdir(exist_ok=True)
        self._inp_patcher = patch.object(
            image_store_module, "INPAINT_INPUTS_DIR", inpaint_dir
        )
        self._inp_patcher.start()

    def tearDown(self):
        self._inp_patcher.stop()
        super().tearDown()

    def test_valid_image_returns_token(self):
        b64 = base64.b64encode(b"\x89PNG").decode()
        resp = self.client.post("/api/upload-inpaint-image", json={"data": b64})
        self.assertEqual(resp.status_code, 200)
        self.assertIn("token", resp.get_json())

    def test_missing_data_returns_400(self):
        resp = self.client.post("/api/upload-inpaint-image", json={})
        self.assertEqual(resp.status_code, 400)


class TestSaveImage(_AppFixture):
    def test_valid_image_saved(self):
        b64 = base64.b64encode(b"\x89PNG").decode()
        resp = self.client.post("/api/save-image", json={"data": b64})
        self.assertEqual(resp.status_code, 200)
        url = resp.get_json()["url"]
        self.assertTrue(url.startswith("/images/"))

    def test_missing_data_returns_400(self):
        resp = self.client.post("/api/save-image", json={})
        self.assertEqual(resp.status_code, 400)

    def test_invalid_base64_returns_400(self):
        # "A" is invalid padding (1 char is not a multiple of 4) → raises
        resp = self.client.post("/api/save-image", json={"data": "A"})
        self.assertEqual(resp.status_code, 400)


class TestImportImage(_AppFixture):
    def test_valid_import(self):
        resp = self.client.post(
            "/api/import-image",
            data={"file": (io.BytesIO(b"\x89PNG\x00\x00"), "photo.png")},
            content_type="multipart/form-data",
        )
        self.assertEqual(resp.status_code, 200)
        self.assertIn("/images/", resp.get_json()["url"])

    def test_no_file_returns_400(self):
        resp = self.client.post("/api/import-image", data={})
        self.assertEqual(resp.status_code, 400)

    def test_unsupported_extension_returns_400(self):
        resp = self.client.post(
            "/api/import-image",
            data={"file": (io.BytesIO(b"data"), "doc.pdf")},
            content_type="multipart/form-data",
        )
        self.assertEqual(resp.status_code, 400)

    def test_empty_file_returns_400(self):
        resp = self.client.post(
            "/api/import-image",
            data={"file": (io.BytesIO(b""), "empty.png")},
            content_type="multipart/form-data",
        )
        self.assertEqual(resp.status_code, 400)


class TestUploadReference(_AppFixture):
    def test_valid_audio_upload(self):
        resp = self.client.post(
            "/api/upload-reference",
            data={"file": (io.BytesIO(b"ID3\x00"), "clip.mp3"), "kind": "audio"},
            content_type="multipart/form-data",
        )
        self.assertEqual(resp.status_code, 200)
        self.assertIn("/references-file/", resp.get_json()["url"])

    def test_valid_video_upload(self):
        resp = self.client.post(
            "/api/upload-reference",
            data={"file": (io.BytesIO(b"\x00\x00\x00\x18ftyp"), "clip.mp4"), "kind": "video"},
            content_type="multipart/form-data",
        )
        self.assertEqual(resp.status_code, 200)
        self.assertIn("/references-file/", resp.get_json()["url"])

    def upload_data(self, name, sandbox="", data=b"n\n1\n"):
        with patch("comfy_chatbot.config.PYTHON_SANDBOX_SOCKET", sandbox):
            return self.client.post(
                "/api/upload-reference", content_type="multipart/form-data",
                data={"file": (io.BytesIO(data), name), "kind": "data"})

    def test_data_files_are_downloaded_and_only_spreadsheets_need_the_sandbox(self):
        self.assertEqual(self.upload_data("a.exe").status_code, 400)
        self.assertEqual(self.upload_data("a.xlsx").status_code, 400)
        self.assertEqual(self.upload_data("a.xlsx", sandbox="/x.sock").status_code, 200)
        for name in ("a.csv", "a.html", "a.js"):
            with self.client.get(self.upload_data(name).get_json()["url"]) as resp:
                self.assertEqual(resp.headers["Content-Disposition"], "attachment")
                self.assertEqual(resp.headers["X-Content-Type-Options"], "nosniff")

    def test_a_pdf_is_stored_with_its_text_or_not_at_all(self):
        resp = self.upload_data("a.pdf", data=b"%PDF-1.7 broken")
        self.assertEqual(resp.status_code, 400)
        self.assertIn("could not be read", resp.get_json()["error"])
        self.assertEqual(list(self.references_dir.iterdir()), [])
        url = self.upload_data("a.pdf", data=make_pdf(["Hello", "World"])).get_json()["url"]
        text = self.references_dir / (url.rsplit("/", 1)[-1] + ".txt")
        self.assertEqual(text.read_text(), "Hello\fWorld")

    def test_wrong_kind_extension_returns_400(self):
        resp = self.client.post(
            "/api/upload-reference",
            data={"file": (io.BytesIO(b"ID3"), "clip.mp3"), "kind": "video"},
            content_type="multipart/form-data",
        )
        self.assertEqual(resp.status_code, 400)

    def test_unknown_kind_returns_400(self):
        resp = self.client.post(
            "/api/upload-reference",
            data={"file": (io.BytesIO(b"x"), "clip.mp3"), "kind": "hologram"},
            content_type="multipart/form-data",
        )
        self.assertEqual(resp.status_code, 400)

    def test_upload_recreates_missing_references_dir(self):
        # REFERENCES_DIR lives on the lazily-mounted encrypted output volume: the
        # import-time mkdir can be shadowed when the volume mounts over IMAGES_DIR,
        # so the endpoint must recreate it rather than fail with ENOENT.
        shutil.rmtree(self.references_dir)
        resp = self.client.post(
            "/api/upload-reference",
            data={"file": (io.BytesIO(b"\x00\x00\x00\x18ftyp"), "clip.mp4"), "kind": "video"},
            content_type="multipart/form-data",
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertTrue(self.references_dir.exists())

    def test_uploaded_reference_is_served(self):
        resp = self.client.post(
            "/api/upload-reference",
            data={"file": (io.BytesIO(b"ID3\x00data"), "clip.mp3"), "kind": "audio"},
            content_type="multipart/form-data",
        )
        url = resp.get_json()["url"]
        served = self.client.get(url)
        self.assertEqual(served.status_code, 200)
        self.assertEqual(served.data, b"ID3\x00data")


class TestExtractLastFrame(_AppFixture):
    def _make_video(self, name="clip.mp4", seconds=1):
        """Render a tiny real test clip with ffmpeg into IMAGES_DIR."""
        path = self.images_dir / name
        subprocess.run(
            [
                "ffmpeg", "-nostdin", "-y", "-f", "lavfi",
                "-i", f"testsrc=duration={seconds}:size=64x64:rate=10",
                "-pix_fmt", "yuv420p", str(path),
            ],
            capture_output=True, check=True,
        )
        return path

    def test_missing_url_returns_400(self):
        resp = self.client.post("/api/extract-last-frame", json={})
        self.assertEqual(resp.status_code, 400)

    def test_non_video_returns_400(self):
        self._make_image("still.png")
        resp = self.client.post(
            "/api/extract-last-frame", json={"url": "/images/still.png"}
        )
        self.assertEqual(resp.status_code, 400)

    def test_unsafe_filename_returns_400(self):
        # A name secure_filename would rewrite (space) is rejected outright.
        resp = self.client.post(
            "/api/extract-last-frame", json={"url": "/images/my clip.mp4"}
        )
        self.assertEqual(resp.status_code, 400)

    def test_traversal_url_reduced_to_basename(self):
        # A path-traversal URL collapses to its basename, so it never escapes
        # IMAGES_DIR — here it just resolves to a non-existent file.
        resp = self.client.post(
            "/api/extract-last-frame", json={"url": "/images/../etc/passwd.mp4"}
        )
        self.assertEqual(resp.status_code, 404)

    def test_video_not_found_returns_404(self):
        resp = self.client.post(
            "/api/extract-last-frame", json={"url": "/images/missing.mp4"}
        )
        self.assertEqual(resp.status_code, 404)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_extracts_last_frame(self):
        self._make_video("clip.mp4")
        resp = self.client.post(
            "/api/extract-last-frame", json={"url": "/images/clip.mp4"}
        )
        self.assertEqual(resp.status_code, 200)
        out_url = resp.get_json()["url"]
        self.assertTrue(out_url.startswith("/images/"))
        self.assertTrue(out_url.endswith(".png"))
        out_path = self.images_dir / out_url.rsplit("/", 1)[-1]
        self.assertTrue(out_path.is_file())
        # PNG magic number — the extracted frame is a real image.
        self.assertEqual(out_path.read_bytes()[:8], b"\x89PNG\r\n\x1a\n")


class TestCompositeVideos(_AppFixture):
    def _make_video(self, name, seconds=1):
        """Render a tiny real test clip with ffmpeg into IMAGES_DIR."""
        path = self.images_dir / name
        subprocess.run(
            [
                "ffmpeg", "-nostdin", "-y", "-f", "lavfi",
                "-i", f"testsrc=duration={seconds}:size=64x64:rate=10",
                "-pix_fmt", "yuv420p", str(path),
            ],
            capture_output=True, check=True,
        )
        return path

    def _make_video_with_audio(self, name, seconds=1):
        """Render a tiny real test clip that carries an audio (sine) track."""
        path = self.images_dir / name
        subprocess.run(
            [
                "ffmpeg", "-nostdin", "-y",
                "-f", "lavfi", "-i", f"testsrc=duration={seconds}:size=64x64:rate=10",
                "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
                "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(path),
            ],
            capture_output=True, check=True,
        )
        return path

    @staticmethod
    def _has_audio_stream(path):
        proc = subprocess.run(
            [
                "ffprobe", "-v", "error", "-select_streams", "a",
                "-show_entries", "stream=codec_type", "-of", "csv=p=0", str(path),
            ],
            capture_output=True,
        )
        return b"audio" in proc.stdout

    def test_fewer_than_two_returns_400(self):
        resp = self.client.post(
            "/api/composite-videos", json={"urls": ["/images/clip.mp4"]}
        )
        self.assertEqual(resp.status_code, 400)

    def test_non_video_returns_400(self):
        self._make_image("still.png")
        resp = self.client.post(
            "/api/composite-videos",
            json={"urls": ["/images/still.png", "/images/still.png"]},
        )
        self.assertEqual(resp.status_code, 400)

    def test_unsafe_filename_returns_400(self):
        resp = self.client.post(
            "/api/composite-videos",
            json={"urls": ["/images/my clip.mp4", "/images/other.mp4"]},
        )
        self.assertEqual(resp.status_code, 400)

    def test_video_not_found_returns_404(self):
        resp = self.client.post(
            "/api/composite-videos",
            json={"urls": ["/images/missing.mp4", "/images/gone.mp4"]},
        )
        self.assertEqual(resp.status_code, 404)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_composites_videos(self):
        self._make_video("a.mp4")
        self._make_video("b.mp4")
        resp = self.client.post(
            "/api/composite-videos",
            json={"urls": ["/images/a.mp4", "/images/b.mp4"]},
        )
        self.assertEqual(resp.status_code, 200)
        out_url = resp.get_json()["url"]
        self.assertTrue(out_url.startswith("/images/"))
        self.assertTrue(out_url.endswith(".mp4"))
        out_path = self.images_dir / out_url.rsplit("/", 1)[-1]
        self.assertTrue(out_path.is_file())
        self.assertGreater(out_path.stat().st_size, 0)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_composite_preserves_audio(self):
        self._make_video_with_audio("a.mp4")
        self._make_video_with_audio("b.mp4")
        resp = self.client.post(
            "/api/composite-videos",
            json={"urls": ["/images/a.mp4", "/images/b.mp4"]},
        )
        self.assertEqual(resp.status_code, 200)
        out_path = self.images_dir / resp.get_json()["url"].rsplit("/", 1)[-1]
        self.assertTrue(out_path.is_file())
        self.assertTrue(self._has_audio_stream(out_path))

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg not installed")
    def test_composite_mixed_audio_and_silent(self):
        # One clip with audio, one without: the silent clip is backed by
        # generated silence so the joined output still carries an audio track.
        self._make_video_with_audio("a.mp4")
        self._make_video("b.mp4")
        resp = self.client.post(
            "/api/composite-videos",
            json={"urls": ["/images/a.mp4", "/images/b.mp4"]},
        )
        self.assertEqual(resp.status_code, 200)
        out_path = self.images_dir / resp.get_json()["url"].rsplit("/", 1)[-1]
        self.assertTrue(self._has_audio_stream(out_path))


# ---------------------------------------------------------------------------
# Generation route validation (mocked job launcher)
# ---------------------------------------------------------------------------

class TestGenerateValidation(_AppFixture):
    def setUp(self):
        super().setUp()
        self._gen_patcher = patch("comfy_chatbot.generation_service.start_generation_job", return_value="fake-job-id"
        )
        self._gen_patcher.start()
        # Disable output-volume guard
        self._vol_patcher = patch.object(config, "OUTPUT_VOLUME", "")
        self._vol_patcher.start()
        self._vol_patcher2 = patch.object(image_store_module, "OUTPUT_VOLUME", "")
        self._vol_patcher2.start()

    def tearDown(self):
        self._gen_patcher.stop()
        self._vol_patcher.stop()
        self._vol_patcher2.stop()
        super().tearDown()

    def test_valid_generate_returns_job_id(self):
        resp = self.client.post("/api/generate", json={"prompt": "a cat"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["job_id"], "fake-job-id")

    def test_empty_prompt_after_lora_returns_400(self):
        resp = self.client.post("/api/generate", json={"prompt": "<lora:x:1.0>"})
        self.assertEqual(resp.status_code, 400)

    def test_invalid_width_returns_400(self):
        resp = self.client.post("/api/generate", json={"prompt": "cat", "width": "nope"})
        self.assertEqual(resp.status_code, 400)

    def test_invalid_height_returns_400(self):
        resp = self.client.post("/api/generate", json={"prompt": "cat", "height": "bad"})
        self.assertEqual(resp.status_code, 400)

    def test_invalid_steps_returns_400(self):
        resp = self.client.post("/api/generate", json={"prompt": "cat", "steps": 0})
        self.assertEqual(resp.status_code, 400)

    def test_steps_not_integer_returns_400(self):
        resp = self.client.post("/api/generate", json={"prompt": "cat", "steps": "lots"})
        self.assertEqual(resp.status_code, 400)


class TestParseDenoise(_AppFixture):
    """_parse_denoise is called by face-detail, upscale, image2image, inpaint."""

    def setUp(self):
        super().setUp()
        self._img = self._make_image("src.png")
        self._gen_patcher = patch("comfy_chatbot.generation_service.start_generation_job", return_value="j")
        self._gen_patcher.start()
        self._vol_patcher = patch.object(config, "OUTPUT_VOLUME", "")
        self._vol_patcher.start()
        self._vol_patcher2 = patch.object(image_store_module, "OUTPUT_VOLUME", "")
        self._vol_patcher2.start()
        # Make the upscaler listing return one entry without touching the filesystem
        self._wf_patcher = patch_workflow_dir("upscaler", Path(self.tmp) / "upscaler")
        Path(self.tmp, "upscaler").mkdir()
        (Path(self.tmp, "upscaler") / "upscaler.json").write_text("{}")
        self._wf_patcher.start()

    def tearDown(self):
        self._gen_patcher.stop()
        self._vol_patcher.stop()
        self._vol_patcher2.stop()
        self._wf_patcher.stop()
        super().tearDown()

    def test_valid_denoise_accepted(self):
        resp = self.client.post(
            "/api/upscale", json={"image": "/images/src.png", "denoise": 0.75}
        )
        self.assertEqual(resp.status_code, 200)

    def test_denoise_out_of_range_returns_400(self):
        resp = self.client.post(
            "/api/upscale", json={"image": "/images/src.png", "denoise": 1.5}
        )
        self.assertEqual(resp.status_code, 400)

    def test_denoise_not_a_number_returns_400(self):
        resp = self.client.post(
            "/api/upscale", json={"image": "/images/src.png", "denoise": "lots"}
        )
        self.assertEqual(resp.status_code, 400)


class TestImage2VideoSettings(_AppFixture):
    """/api/image2video accepts duration/frames/fps for the <DURATION>/<FRAMES>/<FPS> slots."""

    def setUp(self):
        super().setUp()
        self._img = self._make_image("src.png")
        self._gen_patcher = patch("comfy_chatbot.generation_service.start_generation_job", return_value="j")
        self._gen = self._gen_patcher.start()
        self._vol_patcher = patch.object(config, "OUTPUT_VOLUME", "")
        self._vol_patcher.start()
        self._vol_patcher2 = patch.object(image_store_module, "OUTPUT_VOLUME", "")
        self._vol_patcher2.start()
        self._wf_patcher = patch_workflow_dir("image2video", Path(self.tmp) / "image2video")
        Path(self.tmp, "image2video").mkdir()
        (Path(self.tmp, "image2video") / "vid.json").write_text("{}")
        self._wf_patcher.start()

    def tearDown(self):
        self._gen_patcher.stop()
        self._vol_patcher.stop()
        self._vol_patcher2.stop()
        self._wf_patcher.stop()
        super().tearDown()

    def test_valid_settings_forwarded(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid",
                  "duration": 5, "frames": 125, "fps": 25},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertEqual(request.video.duration, 5.0)
        self.assertEqual(request.video.frames, 125)
        self.assertEqual(request.video.fps, 25)

    def test_video_opts_forwarded_as_disabled_set(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid",
                  "video_opts": {"turbo": False, "accel8fl": True, "accel8ref": True,
                                 "cache": False, "sage": True,
                                 "sol": False, "kitchen": False,
                                 "spectrum": True}},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        # Only the switched-off keys reach the workflow layer.
        self.assertEqual(request.disabled_optimizations,
                         {"turbo", "cache", "sol", "kitchen"})

    def test_video_opts_absent_disables_nothing(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid"},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertEqual(request.disabled_optimizations, set())

    def test_unknown_video_opt_returns_400(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid",
                  "video_opts": {"turbo": True, "nitro": False}},
        )
        self.assertEqual(resp.status_code, 400)
        self.assertIn("nitro", resp.get_json()["error"])

    def test_video_opts_not_an_object_returns_400(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid", "video_opts": "all"},
        )
        self.assertEqual(resp.status_code, 400)

    def test_negative_duration_returns_400(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid", "duration": -1},
        )
        self.assertEqual(resp.status_code, 400)

    def test_fps_not_integer_returns_400(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid", "fps": "lots"},
        )
        self.assertEqual(resp.status_code, 400)

    def test_settings_optional(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid"},
        )
        self.assertEqual(resp.status_code, 200)

    def test_no_last_frame_forwards_none(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid"},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertIsNone(request.input_last_frame)

    def test_last_frame_resolved_and_forwarded(self):
        self._make_image("end.png")
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid",
                  "last_frame": "/images/end.png"},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertEqual(Path(request.input_last_frame).name, "end.png")

    def test_missing_last_frame_returns_404(self):
        resp = self.client.post(
            "/api/image2video",
            json={"image": "/images/src.png", "workflow": "vid",
                  "last_frame": "/images/nope.png"},
        )
        self.assertEqual(resp.status_code, 404)


class TestText2Video(_AppFixture):
    """/api/text2video generates from a prompt alone — no source image at all."""

    def setUp(self):
        super().setUp()
        self._gen_patcher = patch("comfy_chatbot.generation_service.start_generation_job", return_value="j")
        self._gen = self._gen_patcher.start()
        self._vol_patcher = patch.object(config, "OUTPUT_VOLUME", "")
        self._vol_patcher.start()
        self._vol_patcher2 = patch.object(image_store_module, "OUTPUT_VOLUME", "")
        self._vol_patcher2.start()
        self._wf_patcher = patch_workflow_dir("text2video", Path(self.tmp) / "text2video")
        Path(self.tmp, "text2video").mkdir()
        (Path(self.tmp, "text2video") / "t2v.json").write_text("{}")
        self._wf_patcher.start()

    def tearDown(self):
        self._gen_patcher.stop()
        self._vol_patcher.stop()
        self._vol_patcher2.stop()
        self._wf_patcher.stop()
        super().tearDown()

    def test_prompt_only_succeeds_and_forwards_video_settings(self):
        resp = self.client.post(
            "/api/text2video",
            json={"prompt": "a cat in neon rain", "workflow": "t2v",
                  "duration": 5, "frames": 125, "fps": 25,
                  "video_width": 1280, "video_height": 720},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertEqual(request.prompt, "a cat in neon rain")
        self.assertEqual(request.workflow_dir, config.WORKFLOW_KINDS["text2video"].directory)
        self.assertEqual(request.video.duration, 5.0)
        self.assertEqual(request.video.frames, 125)
        self.assertEqual(request.video.fps, 25)
        self.assertEqual(request.video.width, 1280)
        self.assertEqual(request.video.height, 720)
        # No source image is uploaded for a text2video run, and with no references
        # every reference slot is empty (9 images, 3 videos + their audio tracks,
        # 3 standalone audios).
        self.assertIsNone(request.input_image)
        self.assertEqual(request.references.images, (None,) * 9)

    def test_video_opts_forwarded(self):
        resp = self.client.post(
            "/api/text2video",
            json={"prompt": "a cat", "workflow": "t2v",
                  "video_opts": {"turbo": False, "spectrum": False}},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertEqual(request.disabled_optimizations, {"turbo", "spectrum"})
        self.assertEqual(request.references.videos, (None,) * 3)
        self.assertEqual(request.references.video_audios, (None,) * 3)
        self.assertEqual(request.references.audios, (None,) * 3)

    def test_empty_prompt_returns_400(self):
        resp = self.client.post("/api/text2video", json={"workflow": "t2v"})
        self.assertEqual(resp.status_code, 400)

    def test_unknown_workflow_returns_400(self):
        resp = self.client.post(
            "/api/text2video", json={"prompt": "a cat", "workflow": "nope"},
        )
        self.assertEqual(resp.status_code, 400)

    def test_lora_tags_stripped_from_prompt(self):
        resp = self.client.post(
            "/api/text2video",
            json={"prompt": "a cat <lora:foo:0.8>", "workflow": "t2v"},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertEqual(request.prompt, "a cat")
        self.assertEqual(request.loras, [])  # LoRAs are parsed then discarded, as for i2v

    def test_reference_image_resolved_and_forwarded(self):
        self._make_image("face.png")
        resp = self.client.post(
            "/api/text2video",
            json={"prompt": "a cat", "workflow": "t2v",
                  "references": {"images": ["/images/face.png"]}},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertEqual(Path(request.references.images[0]).name, "face.png")

    def test_missing_reference_image_returns_404(self):
        resp = self.client.post(
            "/api/text2video",
            json={"prompt": "a cat", "workflow": "t2v",
                  "references": {"images": ["/images/nope.png"]}},
        )
        self.assertEqual(resp.status_code, 404)

    def test_indexed_reference_slots_forwarded(self):
        for name in ("a.png", "b.png"):
            self._make_image(name)
        resp = self.client.post(
            "/api/text2video",
            json={"prompt": "a cat", "workflow": "t2v",
                  "references": {"images": [None, "/images/a.png"],  # slot 2 only
                                 "videos": [], "videoTracks": [], "audios": []}},
        )
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertIsNone(request.references.images[0])
        self.assertEqual(Path(request.references.images[1]).name, "a.png")
        self.assertEqual(len(request.references.images), 9)

    def _make_reference(self, name="v.mp4"):
        p = self.references_dir / name
        p.write_bytes(b"\x00" * 16)
        return p

    def _t2v_with_refs(self, refs):
        return self.client.post(
            "/api/text2video",
            json={"prompt": "a cat", "workflow": "t2v", "references": refs},
        )

    def test_video_tracks_share_one_resolved_path(self):
        """A reference video is ONE file with two tracks: both kwargs get the same
        resolved video Path, so the clip uploads to ComfyUI once."""
        self._make_reference("v.mp4")
        resp = self._t2v_with_refs({
            "videos": ["/references-file/v.mp4"],
            "videoTracks": [{"video": True, "audio": True}],
        })
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        video = request.references.videos[0]
        audio = request.references.video_audios[0]
        self.assertEqual(Path(video).name, "v.mp4")
        self.assertEqual(video, audio)

    def test_video_audio_track_only(self):
        self._make_reference("v.mp4")
        resp = self._t2v_with_refs({
            "videos": ["/references-file/v.mp4"],
            "videoTracks": [{"video": False, "audio": True}],
        })
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertIsNone(request.references.videos[0])
        self.assertEqual(Path(request.references.video_audios[0]).name, "v.mp4")

    def test_inactive_video_slot_not_resolved(self):
        # Both boxes off: the clip is never resolved at all, so even a URL pointing at
        # a file that doesn't exist passes through without a 404.
        resp = self._t2v_with_refs({
            "videos": ["/references-file/gone.mp4"],
            "videoTracks": [{"video": False, "audio": False}],
        })
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertIsNone(request.references.videos[0])
        self.assertIsNone(request.references.video_audios[0])

    def test_missing_video_tracks_defaults_to_video_only(self):
        # A browser tab holding pre-checkbox JS across a deploy sends no videoTracks.
        self._make_reference("v.mp4")
        resp = self._t2v_with_refs({"videos": ["/references-file/v.mp4"]})
        self.assertEqual(resp.status_code, 200)
        (request,), _ = self._gen.call_args
        self.assertEqual(Path(request.references.videos[0]).name, "v.mp4")
        self.assertIsNone(request.references.video_audios[0])

    def test_both_track_video_counts_two_against_cap(self):
        # 9 images + 2 clips using both tracks = 13.
        names = [f"c{n}.png" for n in range(9)]
        for name in names:
            self._make_image(name)
        resp = self._t2v_with_refs({
            "images": [f"/images/{n}" for n in names],
            "videos": ["/references-file/v1.mp4", "/references-file/v2.mp4"],
            "videoTracks": [{"video": True, "audio": True},
                            {"video": True, "audio": True}],
        })
        self.assertEqual(resp.status_code, 400)
        self.assertIn("13", resp.get_json()["error"])
        self._gen.assert_not_called()

    def test_over_twelve_reference_files_returns_400(self):
        # 12 valid images is the limit; a 13th file (of any type) over-fills.
        names = [f"i{n}.png" for n in range(9)]
        for name in names:
            self._make_image(name)
        resp = self.client.post(
            "/api/text2video",
            json={"prompt": "a cat", "workflow": "t2v",
                  "references": {
                      "images": [f"/images/{n}" for n in names],   # 9 images
                      "videos": ["/references-file/v1.mp4",
                                 "/references-file/v2.mp4",
                                 "/references-file/v3.mp4"],        # + 3 videos
                      "audios": ["/references-file/a1.mp3"],        # + 1 audio = 13
                  }},
        )
        self.assertEqual(resp.status_code, 400)
        self.assertIn("12", resp.get_json()["error"])
        self._gen.assert_not_called()

    def test_negative_duration_returns_400(self):
        resp = self.client.post(
            "/api/text2video",
            json={"prompt": "a cat", "workflow": "t2v", "duration": -1},
        )
        self.assertEqual(resp.status_code, 400)


class TestSequenceRunRoute(_AppFixture):
    """/api/sequence-run drives the whole run server-side; the route validates
    input and starts the job (mocked here — the loop is in test_generation_service)."""

    def setUp(self):
        super().setUp()
        self._job_patcher = patch.object(
            generation_service, "start_sequence_run_job", return_value="run-job-id"
        )
        self._job = self._job_patcher.start()

    def tearDown(self):
        self._job_patcher.stop()
        super().tearDown()

    def test_returns_job_id(self):
        resp = self.client.post("/api/sequence-run", json={
            "prompt": "pets", "count": 2, "recordingName": "My Run",
            "settings": {"workflow": "wf", "width": 512, "height": 512},
        })
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["job_id"], "run-job-id")
        args = self._job.call_args[0]
        # (master, count, replacements, video, recording_name, gen_settings)
        self.assertEqual(args[0], "pets")
        self.assertEqual(args[3], False)
        self.assertEqual(args[4], "my-run")  # slugified
        self.assertEqual(args[5]["width"], 512)

    def test_requires_recording_name(self):
        resp = self.client.post("/api/sequence-run", json={"prompt": "pets"})
        self.assertEqual(resp.status_code, 400)
        self._job.assert_not_called()

    def test_requires_master_prompt(self):
        resp = self.client.post("/api/sequence-run", json={"prompt": "  ", "recordingName": "r"})
        self.assertEqual(resp.status_code, 400)
        self._job.assert_not_called()

    def test_video_flag_passed_through(self):
        self.client.post("/api/sequence-run", json={
            "prompt": "pets", "recordingName": "r", "video": True,
        })
        self.assertTrue(self._job.call_args[0][3])

    def test_bad_width_returns_400(self):
        resp = self.client.post("/api/sequence-run", json={
            "prompt": "pets", "recordingName": "r", "settings": {"width": "big"},
        })
        self.assertEqual(resp.status_code, 400)
        self._job.assert_not_called()

    def test_extra_prompt_passed_through(self):
        self.client.post("/api/sequence-run", json={
            "prompt": "pets", "recordingName": "r",
            "settings": {"extraPrompt": "  in the style of monet  "},
        })
        gen_settings = self._job.call_args[0][5]
        self.assertEqual(gen_settings["extraPrompt"], "in the style of monet")

    def test_extra_prompt_absent_is_none(self):
        self.client.post("/api/sequence-run", json={"prompt": "pets", "recordingName": "r"})
        gen_settings = self._job.call_args[0][5]
        self.assertIsNone(gen_settings["extraPrompt"])

    # --- follow-up passes (/face-detail-auto, /video-sequence-auto) ---

    def _workflow_dirs(self):
        for name in ("facedetailer", "image2video"):
            d = Path(self.tmp) / name
            d.mkdir()
            (d / f"{name}-wf.json").write_text("{}")
            patcher = patch_workflow_dir(name, d)
            patcher.start()
            self.addCleanup(patcher.stop)

    AUTO_VIDEO = {"workflow": "image2video-wf", "duration": 5, "frames": 125, "fps": 25,
                  "video_width": 960, "video_height": 540, "steps": 8,
                  "video_opts": {"sage": False}, "audio": False,
                  "overridePrompt": "  zoom ", "replacements": [["cat", "dog"]]}

    def test_no_auto_blocks_means_no_passes(self):
        self.client.post("/api/sequence-run", json={"prompt": "pets", "recordingName": "r"})
        self.assertEqual(self._job.call_args.kwargs["auto"], {})

    def test_auto_blocks_validated_and_passed(self):
        self._workflow_dirs()
        resp = self.client.post("/api/sequence-run", json={
            "prompt": "pets", "recordingName": "r", "video": True,
            "autoFaceDetail": {"workflow": "facedetailer-wf", "denoise": 0.35, "prompt": " ",
                               "replacements": [["a", "b"], ["", "x"]]},
            "autoVideo": self.AUTO_VIDEO,
        })
        self.assertEqual(resp.status_code, 200)
        auto = self._job.call_args.kwargs["auto"]
        self.assertEqual(auto["face"]["workflow"], "facedetailer-wf")
        self.assertEqual(auto["face"]["denoise"], 0.35)
        self.assertIsNone(auto["face"]["prompt"])
        self.assertEqual(auto["face"]["replacements"], [("a", "b")])
        video = auto["video"]
        self.assertEqual(video["workflow"], "image2video-wf")
        self.assertEqual((video["frames"], video["fps"], video["steps"]), (125, 25, 8))
        self.assertEqual(video["disabled_optimizations"], {"sage"})
        self.assertFalse(video["audio"])
        self.assertEqual(video["override_prompt"], "zoom")
        self.assertEqual(video["replacements"], [("cat", "dog")])
        self.assertEqual(video["references"].images, (None,) * 9)

    def test_auto_video_ignored_without_the_video_flag(self):
        self._workflow_dirs()
        self.client.post("/api/sequence-run", json={
            "prompt": "pets", "recordingName": "r", "autoVideo": self.AUTO_VIDEO,
        })
        self.assertNotIn("video", self._job.call_args.kwargs["auto"])

    def test_bad_auto_video_settings_return_400(self):
        self._workflow_dirs()
        resp = self.client.post("/api/sequence-run", json={
            "prompt": "pets", "recordingName": "r", "video": True,
            "autoVideo": dict(self.AUTO_VIDEO, duration=-1),
        })
        self.assertEqual(resp.status_code, 400)
        self._job.assert_not_called()

    def test_unknown_auto_face_workflow_returns_400(self):
        self._workflow_dirs()
        resp = self.client.post("/api/sequence-run", json={
            "prompt": "pets", "recordingName": "r",
            "autoFaceDetail": {"workflow": "nope"},
        })
        self.assertEqual(resp.status_code, 400)
        self._job.assert_not_called()

    def test_profanity_in_master_prompt_returns_400(self):
        # The master prompt is posted verbatim to Grok, so PROFANITY_FILTER guards it.
        profanity.configure("damn,blast")
        try:
            resp = self.client.post("/api/sequence-run", json={
                "prompt": "a damn cat", "recordingName": "r", "llm": {"model": "grok"},
            })
        finally:
            profanity.configure("")
        self.assertEqual(resp.status_code, 400)
        self.assertIn("damn", resp.get_json()["error"])
        self._job.assert_not_called()

    def test_clean_prompt_passes_the_filter(self):
        profanity.configure("damn,blast")
        try:
            resp = self.client.post("/api/sequence-run", json={
                "prompt": "a cat", "recordingName": "r",
            })
        finally:
            profanity.configure("")
        self.assertEqual(resp.status_code, 200)
        self._job.assert_called_once()


# ---------------------------------------------------------------------------
# Session endpoints
# ---------------------------------------------------------------------------

class TestChatEndpoints(_AppFixture):
    def test_list_chats_empty(self):
        resp = self.client.get("/api/chats")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), [])

    def test_chat_save(self):
        resp = self.client.post(
            "/api/chats", json={"name": "My Chat", "messages": []}
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["name"], "my-chat")

    def test_chat_save_bad_name_returns_400(self):
        resp = self.client.post("/api/chats", json={"name": "!!! ###"})
        self.assertEqual(resp.status_code, 400)

    def test_load_chat(self):
        self.client.post("/api/chats", json={"name": "mychat", "messages": []})
        resp = self.client.get("/api/chats/mychat")
        self.assertEqual(resp.status_code, 200)

    def test_load_chat_not_found(self):
        resp = self.client.get("/api/chats/ghost")
        self.assertEqual(resp.status_code, 404)

    def test_load_chat_invalid_name(self):
        # "my%20chat" decodes to "my chat"; secure_filename changes it → 400
        resp = self.client.get("/api/chats/my%20chat")
        self.assertEqual(resp.status_code, 400)

    def test_delete_chat(self):
        self.client.post("/api/chats", json={"name": "todel", "messages": []})
        resp = self.client.delete("/api/chats/todel")
        self.assertEqual(resp.status_code, 200)

    def test_delete_chat_not_found(self):
        resp = self.client.delete("/api/chats/nope")
        self.assertEqual(resp.status_code, 404)


class TestChatDeleteMedia(_AppFixture):
    """DELETE /api/chats/<name>?media=1 — the chat's images/videos go with it."""

    def setUp(self):
        super().setUp()
        self._patcher_seeds = patch.object(
            seed_store_module, "SEEDS_FILE", self.images_dir / ".seeds.json"
        )
        self._patcher_seeds.start()
        self._patcher_seeds_dir = patch.object(
            seed_store_module, "IMAGES_DIR", self.images_dir
        )
        self._patcher_seeds_dir.start()

    def tearDown(self):
        self._patcher_seeds.stop()
        self._patcher_seeds_dir.stop()
        super().tearDown()

    def _save_chat(self, name, images, references=None):
        body = {"name": name, "messages": [], "sessionImages": images}
        if references is not None:
            body["settings"] = {"references": {"images": references}}
        self.client.post("/api/chats", json=body)

    def test_delete_without_media_flag_keeps_images(self):
        self._make_image("keep.png")
        self._save_chat("c", ["/images/keep.png"])
        resp = self.client.delete("/api/chats/c")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["deleted_media"], 0)
        self.assertTrue((self.images_dir / "keep.png").exists())

    def test_delete_with_media_flag_removes_images_and_seed(self):
        self._make_image("gone.png")
        seed_store_module.record_seeds(["gone.png"], 42)
        self._save_chat("c", ["/images/gone.png"])
        resp = self.client.delete("/api/chats/c?media=1")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["deleted_media"], 1)
        self.assertFalse((self.images_dir / "gone.png").exists())
        self.assertIsNone(seed_store_module.get_seed("gone.png"))

    def test_delete_keeps_image_another_chat_lists(self):
        self._make_image("shared.png")
        self._make_image("mine.png")
        self._save_chat("a", ["/images/shared.png", "/images/mine.png"])
        self._save_chat("b", ["/images/shared.png"])
        resp = self.client.delete("/api/chats/a?media=1")
        data = resp.get_json()
        self.assertEqual(data["deleted_media"], 1)
        self.assertEqual(data["kept_shared"], 1)
        self.assertTrue((self.images_dir / "shared.png").exists())
        self.assertFalse((self.images_dir / "mine.png").exists())

    def test_delete_keeps_image_another_chat_references(self):
        self._make_image("pinned.png")
        self._save_chat("a", ["/images/pinned.png"])
        self._save_chat("b", [], references=["/images/pinned.png"])
        resp = self.client.delete("/api/chats/a?media=1")
        self.assertEqual(resp.get_json()["kept_shared"], 1)
        self.assertTrue((self.images_dir / "pinned.png").exists())

    def test_delete_preview_counts_files_that_still_exist(self):
        # "archived.png" was archived (moved off and unlinked), so it must not be
        # counted even though the chat still lists it.
        self._make_image("here.png")
        self._save_chat("a", ["/images/here.png", "/images/archived.png"])
        resp = self.client.get("/api/chats/a/delete-preview")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"media": 1, "shared": 0})

    def test_delete_preview_not_found(self):
        self.assertEqual(
            self.client.get("/api/chats/nope/delete-preview").status_code, 404
        )

    def test_delete_preview_invalid_name(self):
        self.assertEqual(
            self.client.get("/api/chats/my%20chat/delete-preview").status_code, 400
        )

    def test_chat_rename(self):
        self.client.post("/api/chats", json={"name": "temp-1", "messages": []})
        resp = self.client.post("/api/chats/rename", json={"from": "temp-1", "to": "Sunsets"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["name"], "sunsets")
        # old gone, new present
        self.assertEqual(self.client.get("/api/chats/temp-1").status_code, 404)
        self.assertEqual(self.client.get("/api/chats/sunsets").status_code, 200)

    def test_chat_rename_missing_names_returns_400(self):
        resp = self.client.post("/api/chats/rename", json={"from": "temp-1"})
        self.assertEqual(resp.status_code, 400)

    def test_chat_rename_to_existing_returns_409(self):
        self.client.post("/api/chats", json={"name": "a", "messages": []})
        self.client.post("/api/chats", json={"name": "b", "messages": []})
        resp = self.client.post("/api/chats/rename", json={"from": "a", "to": "b"})
        self.assertEqual(resp.status_code, 409)

    def test_chat_rename_missing_source_ok_when_not_yet_written(self):
        # A temp chat with no images/save yet has no file; rename still succeeds
        # (live jobs are retargeted regardless).
        resp = self.client.post("/api/chats/rename", json={"from": "temp-x", "to": "named"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json()["name"], "named")


# ---------------------------------------------------------------------------
# Alias endpoints
# ---------------------------------------------------------------------------

class TestAliasEndpoints(_AppFixture):
    def test_list_aliases_empty(self):
        resp = self.client.get("/api/aliases")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {})

    def test_create_alias(self):
        resp = self.client.post(
            "/api/aliases", json={"from": "cat", "to": "a fluffy cat on a beach"}
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertTrue(data["ok"])
        self.assertFalse(data["updated"])

    def test_create_alias_missing_from_returns_400(self):
        resp = self.client.post("/api/aliases", json={"from": "", "to": "something"})
        self.assertEqual(resp.status_code, 400)

    def test_create_alias_missing_to_returns_400(self):
        resp = self.client.post("/api/aliases", json={"from": "x", "to": ""})
        self.assertEqual(resp.status_code, 400)

    def test_create_alias_with_space_returns_400(self):
        resp = self.client.post(
            "/api/aliases", json={"from": "my alias", "to": "something"}
        )
        self.assertEqual(resp.status_code, 400)

    def test_update_existing_alias(self):
        self.client.post("/api/aliases", json={"from": "x", "to": "old"})
        resp = self.client.post("/api/aliases", json={"from": "x", "to": "new"})
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(resp.get_json()["updated"])

    def test_delete_alias(self):
        self.client.post("/api/aliases", json={"from": "del", "to": "val"})
        resp = self.client.delete("/api/aliases/del")
        self.assertEqual(resp.status_code, 200)

    def test_delete_alias_not_found(self):
        resp = self.client.delete("/api/aliases/nope")
        self.assertEqual(resp.status_code, 404)

    def test_list_aliases_after_create(self):
        self.client.post("/api/aliases", json={"from": "cat", "to": "a cat"})
        resp = self.client.get("/api/aliases")
        self.assertEqual(resp.get_json(), {"cat": "a cat"})


if __name__ == "__main__":
    unittest.main()
