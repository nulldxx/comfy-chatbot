"""Video upscaling: the template tokens, and the automatic pass in single and batch runs."""
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot import comfy_progress
from comfy_chatbot import config
from comfy_chatbot import generation_pipeline as gp
from comfy_chatbot import generation_service as gs
from comfy_chatbot.routes import parsers
from comfy_chatbot.workflow import fill_placeholders_for_validation

# The template installed as vid-upscaler/topaz_upscale_api.json.
TEMPLATE = '''{
  "1": {
    "inputs": {
      "file": "<INPUT_VIDEO>"
    },
    "class_type": "LoadVideo",
    "_meta": {
      "title": "Load Video"
    }
  },
  "2": {
    "inputs": {
      "video": [
        "1",
        0
      ],
      "model": "<UPSCALE_MODEL>",
      "short_side": <UPSCALE_SHORT_SIDE>,
      "quality": <UPSCALE_QUALITY>,
      "format": "<UPSCALE_FORMAT>",
      "min_fps": <UPSCALE_MIN_FPS>
    },
    "class_type": "TopazVideoUpscale",
    "_meta": {
      "title": "Topaz Video Upscale"
    }
  },
  "3": {
    "inputs": {
      "filename_prefix": "video/topaz_upscale",
      "format": "<UPSCALE_CONTAINER>",
      "format.codec": "auto",
      "codec": "auto",
      "video": [
        "2",
        0
      ]
    },
    "class_type": "SaveVideo",
    "_meta": {
      "title": "Save Video"
    }
  }
}
'''

AUTO = gp.AutoUpscale("topaz", Path("/wf/up"), parsers.parse_upscale_settings({}))


class TemplateTests(unittest.TestCase):
    def _graph(self, **settings):
        request = gp.GenerationRequest(
            "", [], "h:1", "windows", "topaz", input_video=Path("/g/clip.mp4"),
            upscale=parsers.parse_upscale_settings(settings))
        server = MagicMock()
        server.upload_media.side_effect = lambda path: path.name
        send = MagicMock()
        mapping = gp.build_mapping(request, TEMPLATE, send)
        plan = gp.upload_inputs(request, TEMPLATE, mapping, server, send)
        return gp.edit_graph(TEMPLATE, mapping, plan, request, None, server, send)

    def test_defaults(self):
        graph, seed = self._graph()
        self.assertIsNone(seed)
        self.assertEqual(graph["1"]["inputs"]["file"], "clip.mp4")
        self.assertEqual(graph["2"]["inputs"], {
            "video": ["1", 0], "model": "Rhea (detail, slow)", "short_side": 1080,
            "quality": 26, "format": "WebM (AV1)", "min_fps": 24.0})
        self.assertEqual(graph["3"]["inputs"]["format"], "webm")

    def test_the_save_node_follows_the_format(self):
        graph, _ = self._graph(model="iris", format="mp4", quality=18, short_side=720, min_fps=0)
        self.assertEqual(graph["2"]["inputs"]["format"], "MP4 (H.264)")
        self.assertEqual(graph["3"]["inputs"]["format"], "mp4")
        self.assertEqual(graph["2"]["inputs"]["model"], "Iris (faces)")
        self.assertEqual(graph["2"]["inputs"]["min_fps"], 0)

    def test_parses_for_validation_and_owns_the_progress_bar(self):
        graph = json.loads(fill_placeholders_for_validation(TEMPLATE))
        weights = comfy_progress.node_weights_for(graph)
        self.assertGreater(weights["2"] / sum(weights.values()), 0.85)

    def test_the_client_offers_the_same_choices(self):
        js = (Path(__file__).parent.parent / "static/js/utils.js").read_text()
        for name, table in (("MODELS", config.VIDEO_UPSCALE_MODELS),
                            ("FORMATS", config.VIDEO_UPSCALE_FORMATS)):
            block = js.split(f"VIDEO_UPSCALE_{name} = [")[1].split("];")[0]
            self.assertEqual([line.split("'")[1] for line in block.splitlines() if "key:" in line],
                             list(table))


class _Run(unittest.TestCase):
    JOB = "upscale-test-job"

    def setUp(self):
        self.gallery = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.gallery, ignore_errors=True)
        self.requests = []
        self.recorded = []
        for target, name, value in (
            (gs, "IMAGES_DIR", self.gallery),
            (gs, "forget_seed", MagicMock()),
            (gs, "_run_generation_core", self._core),
            (gs, "append_session_image", lambda name, url, *a, **k: self.recorded.append((url, k))),
            (gs, "append_session_note", MagicMock()),
        ):
            p = patch.object(target, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.upscale_errors = []
        self.channel = gs._JobChannel()
        gs.jobs[self.JOB] = {
            "status": "pending", "channel": self.channel, "cancel": threading.Event(),
            "retry": threading.Event(), "images": [], "assets": [], "recording_name": "chat",
            "kind": "video", "server": "h:1", "started_at": 0, "finished_at": None, "error": None,
        }
        self.addCleanup(gs.jobs.pop, self.JOB, None)

    def _core(self, job_id, channel, cancel, request, retry_event=None):
        self.requests.append(request)
        name = "clip.mp4"
        if request.input_video is not None:
            self.assertTrue(request.input_video.is_file())
            if self.upscale_errors:
                error = self.upscale_errors.pop(0)
                if isinstance(error, ValueError):
                    retry_event and retry_event.set()
                raise error
            name = "up.webm"
        (self.gallery / name).write_bytes(b"x")
        return [f"/images/{name}"]

    def events(self, kind):
        return [m for m in map(json.loads, self.channel.snapshot()) if m["type"] == kind]

    def files(self):
        return sorted(p.name for p in self.gallery.iterdir())


class SingleVideoTests(_Run):
    def run_one(self, auto=AUTO):
        gs.run_generation(self.JOB, gp.GenerationRequest(
            "p", [], "h:1", "windows", "vid", auto_upscale=auto))
        return self.events("done")[0]

    def test_the_result_replaces_the_original(self):
        done = self.run_one()
        self.assertEqual(done, {"type": "done", "images": ["/images/up.webm"]})
        self.assertEqual(self.files(), ["up.webm"])
        up = self.requests[1]
        self.assertEqual((up.workflow_name, up.workflow_dir, up.server_address, up.server_os),
                         ("topaz", Path("/wf/up"), "h:1", "windows"))
        self.assertEqual(up.preserve_mtime_from, "clip.mp4")
        self.assertIsNone(up.auto_upscale)

    def test_off_by_default(self):
        self.assertEqual(self.run_one(auto=None)["images"], ["/images/clip.mp4"])
        self.assertEqual(len(self.requests), 1)

    def test_a_failure_keeps_the_original_with_a_warning(self):
        self.upscale_errors = [RuntimeError("no Topaz")]
        done = self.run_one()
        self.assertEqual(done["images"], ["/images/clip.mp4"])
        self.assertIn("no Topaz", done["warning"])
        self.assertNotIn("stopped", done)
        self.assertEqual(self.files(), ["clip.mp4"])

    def test_a_cancel_keeps_the_original_and_stops_the_chain(self):
        self.upscale_errors = [gs.JobCancelled()]
        done = self.run_one()
        self.assertEqual(done["images"], ["/images/clip.mp4"])
        self.assertTrue(done["stopped"])
        self.assertEqual(self.files(), ["clip.mp4"])


class BatchTests(_Run):
    def run_batch(self, kind="t2v"):
        step = {"kind": kind, "prompt": "p", "workflow": "vid", "workflow_dir": Path("/wf/v")}
        if kind == "i2v":
            step.update(input_image=Path("/g/a.png"), image_url="/images/a.png", source_prompt="still")
        gs.run_batch_run(self.JOB, [step], {
            "server": "h:1", "server_os": "windows", "video": {"auto_upscale": AUTO}})

    def test_only_the_upscaled_video_is_recorded(self):
        for kind in ("t2v", "i2v"):
            with self.subTest(kind):
                self.recorded.clear()
                self.run_batch(kind)
                self.assertEqual([url for url, _ in self.recorded], ["/images/up.webm"])
                self.assertEqual(self.recorded[0][1]["video_source"]["kind"], kind)
                self.assertEqual(self.files(), ["up.webm"])

    def test_retry_runs_only_the_upscale_again(self):
        self.upscale_errors = [ValueError("boom")]
        self.run_batch()
        self.assertEqual([r.input_video is not None for r in self.requests], [False, True, True])
        self.assertEqual(self.events("shot_failed")[0]["stage"], "video-upscale")
        self.assertEqual(self.events("done")[0]["images"], ["/images/up.webm"])
        self.assertEqual(self.events("done")[0]["failed"], [])

    def test_cancel_records_the_original(self):
        self.upscale_errors = [gs.JobCancelled()]
        self.run_batch()
        self.assertEqual([url for url, _ in self.recorded], ["/images/clip.mp4"])
        self.assertEqual(self.files(), ["clip.mp4"])
        self.assertEqual(gs.jobs[self.JOB]["status"], "cancelled")


class NodeErrorTests(unittest.TestCase):
    def test_a_failed_run_reports_the_nodes_own_error(self):
        server = MagicMock()
        server.get_output_images.return_value = []
        failed = {"outputs": {}, "status": {"status_str": "error", "messages": [
            ["execution_start", {}],
            ["execution_error", {"node_type": "TopazVideoUpscale", "exception_message": "No Topaz\n"}]]}}
        for data, expected in ((failed, "TopazVideoUpscale: No Topaz"),
                               ({"outputs": {}}, "No images produced by workflow")):
            with self.assertRaises(ValueError) as caught:
                gp.collect_outputs(server, data, None, "job", Path("/x"), None, MagicMock())
            self.assertEqual(str(caught.exception), expected)


class SeedTests(unittest.TestCase):
    def test_the_result_keeps_the_sources_seed(self):
        with tempfile.TemporaryDirectory() as tmp:
            made = Path(tmp) / "dl" / "up.webm"

            def download(_images, dest):
                (dest / made.name).write_bytes(b"x")
                return [dest / made.name]

            server = MagicMock()
            server.download_images.side_effect = download
            request = gp.GenerationRequest("", [], "h:1", "linux", "topaz",
                                           input_video=Path(tmp) / "clip.mp4")
            with patch.object(gp, "get_seed", return_value="42") as get, \
                 patch.object(gp, "record_seeds") as record:
                gp.collect_outputs(server, {}, request, "job", Path(tmp), None, MagicMock())
            get.assert_called_once_with("clip.mp4")
            self.assertEqual(record.call_args[0][1], "42")


if __name__ == "__main__":
    unittest.main()
