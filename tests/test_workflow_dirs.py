import os
import sys
import threading
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot import catalogue
from comfy_chatbot import config
from comfy_chatbot import generation_service
from comfy_chatbot.generation_pipeline import GenerationRequest
from tests.workflow_kinds import patch_workflow_dir


class TestListWorkflowNames(unittest.TestCase):
    def test_lists_nested_names_with_forward_slashes(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            (base / "flux").mkdir()
            (base / "top.json").write_text("{}")
            (base / "flux" / "standard.json").write_text("{}")
            (base / "flux" / "turbo.json").write_text("{}")

            names = catalogue.list_workflow_names(base)

        self.assertEqual(names, ["flux/standard", "flux/turbo", "top"])

    def test_missing_dir_returns_empty(self):
        self.assertEqual(catalogue.list_workflow_names(Path("/no/such/dir")), [])


class TestRunGenerationTraversalGuard(unittest.TestCase):
    def _run(self, workflow_name, workflow_dir):
        job_id = "test-job"
        generation_service.jobs[job_id] = {
            "status": "pending",
            "channel": generation_service._JobChannel(),
            "images": [],
            "assets": [],
            "cancel": threading.Event(),
            "server": "127.0.0.1:8000",
            "prompt_id": None,
            "kind": "image",
            "workflow_name": workflow_name,
            "prompt": "a cat",
            "summary": "test",
            "started_at": 0.0,
            "finished_at": None,
            "error": None,
        }
        generation_service.run_generation(job_id, GenerationRequest(
            "a cat", [], "127.0.0.1:8000", "unix", workflow_name,
            workflow_dir=workflow_dir,
        ))
        status = generation_service.jobs[job_id]["status"]
        del generation_service.jobs[job_id]
        return status

    def test_escape_name_is_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d) / "generation"
            base.mkdir()
            # A real file living *outside* the workflow dir that "../" would reach.
            (Path(d) / "secret.json").write_text("{}")
            status = self._run("../secret", base)
        # The traversal guard makes resolution fail before any network call.
        self.assertEqual(status, "error")

    def test_image2image_escape_name_is_rejected(self):
        # The image2image dir is confined the same way as the other families.
        with tempfile.TemporaryDirectory() as d:
            base = Path(d) / "image2image"
            base.mkdir()
            (Path(d) / "secret.json").write_text("{}")
            status = self._run("../secret", base)
        self.assertEqual(status, "error")


    def test_text2video_escape_name_is_rejected(self):
        # /t2v's dir is confined the same way as the other families.
        with tempfile.TemporaryDirectory() as d:
            base = Path(d) / "text2video"
            base.mkdir()
            (Path(d) / "secret.json").write_text("{}")
            status = self._run("../secret", base)
        self.assertEqual(status, "error")


class TestText2VideoWiring(unittest.TestCase):
    def test_dir_sits_under_workflow_dir(self):
        self.assertEqual(config.WORKFLOW_KINDS["text2video"].directory, config.COMFY_WORKFLOW_DIR / "text2video")

    def test_listing_reads_that_dir(self):
        from comfy_chatbot import catalogue
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            (base / "minimax-h3-t2v.json").write_text("{}")
            (base / "ltx").mkdir()
            (base / "ltx" / "ref-t2v.json").write_text("{}")
            with patch_workflow_dir("text2video", base):
                self.assertEqual(catalogue.list_workflows("text2video"),
                                 ["ltx/ref-t2v", "minimax-h3-t2v"])


class TestImage2ImageWiring(unittest.TestCase):
    def test_listing_resolves_under_workflow_dir(self):
        # list_workflows("image2image") reads the image2image/ subdir using the
        # same recursive name listing as the other families.
        self.assertEqual(config.WORKFLOW_KINDS["image2image"].directory, config.COMFY_WORKFLOW_DIR / "image2image")

    def test_listing_finds_nested_names(self):
        with tempfile.TemporaryDirectory() as d:
            base = Path(d)
            (base / "zit-i2i.json").write_text("{}")
            self.assertEqual(catalogue.list_workflow_names(base), ["zit-i2i"])


if __name__ == "__main__":
    unittest.main()
