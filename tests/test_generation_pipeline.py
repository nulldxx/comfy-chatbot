"""Tests for the request object and stages in generation_pipeline. None of them
needs a ComfyUI server: each stage takes its server and send callback as arguments."""
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot import generation_pipeline as gp
from comfy_chatbot import generation_service as gs


def _request(**fields):
    return gp.GenerationRequest("a cat", fields.pop("loras", []), "h:1", "linux", "wf",
                                **fields)


class _Sent(list):
    def __call__(self, msg_type, **fields):
        self.append((msg_type, fields.get("message")))

    def messages(self):
        return [m for _, m in self]


class RequestTests(unittest.TestCase):
    def test_references_are_padded_to_the_slot_counts(self):
        refs = gp.ReferenceSet(images=[Path("a.png")], videos=None)
        self.assertEqual(refs.images, (Path("a.png"),) + (None,) * 8)
        self.assertEqual((len(refs.videos), len(refs.video_audios), len(refs.audios)),
                         (3, 3, 3))

    def test_video_spec_from_settings(self):
        spec = gp.VideoSpec.from_settings({"frames": 25, "video_width": 640})
        self.assertEqual((spec.frames, spec.width, spec.fps), (25, 640, None))
        self.assertTrue(spec.is_set())
        self.assertFalse(gp.VideoSpec.from_settings({}).is_set())


class BuildMappingTests(unittest.TestCase):
    def test_text_and_numeric_slots(self):
        mapping = gp.build_mapping(
            _request(loras=[("her", 0.5)], denoise=0.3,
                     video=gp.VideoSpec(duration=2.0, frames=48, fps=24)),
            "", _Sent())
        self.assertEqual(mapping, {
            "PROMPT": "a cat", "LORA_1_NAME": "her.safetensors", "LORA_1_STRENGTH": 0.5,
            "DENOISE": 0.3, "DURATION": 2.0, "FRAMES": 48, "FPS": 24})

    def test_output_size_only_when_the_template_asks(self):
        request = _request(out_width=640, out_height=320)
        self.assertNotIn("WIDTH", gp.build_mapping(request, "<PROMPT>", _Sent()))
        mapping = gp.build_mapping(request, "<WIDTH> <HEIGHT>", _Sent())
        self.assertEqual((mapping["WIDTH"], mapping["HEIGHT"]), (640, 320))


class UploadInputsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.server = MagicMock()
        self.server.upload_image.side_effect = lambda p: f"up_{p.name}"
        self.server.upload_media.side_effect = lambda p: f"up_{p.name}"

    def _file(self, name):
        path = self.tmp / name
        path.write_bytes(b"x")
        return path

    def test_mask_is_deleted_and_source_kept_unless_asked(self):
        src, mask = self._file("src.png"), self._file("mask.png")
        mapping = {}
        gp.upload_inputs(_request(input_image=src, input_mask=mask), "", mapping,
                         self.server, _Sent())
        self.assertEqual(mapping, {"INPUT_IMAGE": "up_src.png", "INPUT_MASK": "up_mask.png"})
        self.assertTrue(src.exists())
        self.assertFalse(mask.exists())

    def test_temporary_source_is_deleted_even_if_the_upload_fails(self):
        src = self._file("draw.png")
        self.server.upload_image.side_effect = OSError("down")
        with self.assertRaises(OSError):
            gp.upload_inputs(_request(input_image=src, cleanup_input_image=True), "", {},
                             self.server, _Sent())
        self.assertFalse(src.exists())

    def test_absent_last_frame_asks_for_the_guide_to_be_stripped(self):
        plan = gp.upload_inputs(_request(), "<INPUT_LAST_FRAME>", {}, self.server, _Sent())
        self.assertTrue(plan.strip_guide)

    def test_one_track_reference_is_ignored_by_a_template_without_the_slot(self):
        refs = gp.ReferenceSet(videos=[Path("c.mp4")])
        mapping = {}
        plan = gp.upload_inputs(_request(references=refs), "<PROMPT>", mapping,
                                self.server, _Sent())
        self.assertEqual((mapping, plan.track_drops), ({}, []))
        self.server.upload_media.assert_not_called()


class EditGraphTests(unittest.TestCase):
    def _edit(self, template, request, plan=None, variant=None, server=None):
        sent = _Sent()
        workflow, seed = gp.edit_graph(
            template, {"PROMPT": request.prompt}, plan or gp.UploadPlan(), request,
            variant, server or MagicMock(), sent)
        return workflow, seed, sent

    def test_overrides_and_pinned_seed(self):
        template = json.dumps({"1": {"class_type": "KSampler", "inputs": {
            "seed": 0, "steps": 20, "width": 1, "height": 1, "text": "<PROMPT>"}}})
        workflow, seed, _ = self._edit(
            template, _request(seed=7, steps=4, width=64, height=32))
        self.assertEqual(workflow["1"]["inputs"], {
            "seed": 7, "steps": 4, "width": 64, "height": 32, "text": "a cat"})
        self.assertEqual(seed, 7)

    def test_graph_without_a_seed_input(self):
        _, seed, _ = self._edit('{"1": {"class_type": "X", "inputs": {}}}', _request())
        self.assertIsNone(seed)

    def test_unfilled_placeholder_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "<INPUT_IMAGE>"):
            self._edit('{"1": {"inputs": {"image": "<INPUT_IMAGE>"}}}', _request())

    def test_prompt_text_that_looks_like_a_placeholder_is_left_alone(self):
        workflow, _, _ = self._edit('{"1": {"inputs": {"text": "<PROMPT>"}}}',
                                    replace(_request(), prompt="explain <HTML>"))
        self.assertEqual(workflow["1"]["inputs"]["text"], "explain <HTML>")

    LLM = json.dumps({
        "1": {"class_type": "LoadImage", "inputs": {"image": "<INPUT_IMAGE>"}},
        "2": {"class_type": "LLM", "inputs": {"prompt": "<PROMPT>", "image": ["1", 0]}}})

    def _llm(self, **fields):
        request, mapping, server = _request(**fields), {"PROMPT": "hi"}, MagicMock()
        server.upload_image.return_value = "up.png"
        plan = gp.upload_inputs(request, self.LLM, mapping, server, _Sent())
        return gp.edit_graph(self.LLM, mapping, plan, request, None, server, _Sent())[0]

    def test_optional_input_image_is_bypassed_when_absent(self):
        self.assertEqual(self._llm(input_image_optional=True),
                         {"2": {"class_type": "LLM", "inputs": {"prompt": "hi"}}})

    def test_optional_input_image_stays_wired_when_supplied(self):
        workflow = self._llm(input_image_optional=True, input_image=Path("/x/in.png"))
        self.assertEqual(workflow["1"]["inputs"]["image"], "up.png")
        self.assertEqual(workflow["2"]["inputs"]["image"], ["1", 0])

    def test_optional_input_image_needs_a_slot_when_supplied(self):
        server = MagicMock()
        with self.assertRaisesRegex(ValueError, "can't take an image"):
            gp.upload_inputs(_request(input_image_optional=True, input_image=Path("/x/in.png")),
                             '{"1": {"inputs": {"prompt": "<PROMPT>"}}}', {}, server, _Sent())
        server.upload_image.assert_not_called()

    def test_pruning_runs_before_conversion_and_model_choice_after(self):
        # The converter sees the graph as authored (still UI format, comma list not
        # yet collapsed); the model is picked from what it returns.
        server = MagicMock()
        server.convert_ui_to_api_format.return_value = {"1": {
            "class_type": "UNETLoader",
            "inputs": {"unet_name": "a.safetensors, b.safetensors"}}}
        workflow, _, sent = self._edit('{"nodes": []}', _request(), variant="b",
                                       server=server)
        server.convert_ui_to_api_format.assert_called_once_with({"nodes": []})
        self.assertEqual(workflow["1"]["inputs"]["unet_name"], "b.safetensors")
        self.assertEqual(sent.messages(), [
            "Converting UI-format workflow to API format...", "Model: b"])


class CollectOutputsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def test_renames_into_the_gallery_with_the_source_mtime(self):
        source = self.tmp / "old.png"
        source.write_bytes(b"x")
        os.utime(source, (1000, 1000))
        server = MagicMock()

        def download(images, dest):
            path = Path(dest) / "out.png"
            path.write_bytes(b"y")
            return [path]
        server.download_images.side_effect = download

        with patch.object(gp, "record_seeds") as record:
            urls = gp.collect_outputs(server, {}, _request(preserve_mtime_from="old.png"),
                                      "job", self.tmp, 5, _Sent())
        dest = self.tmp / urls[0].rsplit("/", 1)[1]
        self.assertTrue(dest.name.endswith("_out.png"))
        self.assertEqual(dest.stat().st_mtime, 1000)
        self.assertFalse((self.tmp / "job").exists())
        record.assert_called_once_with([dest.name], 5)

    def test_no_outputs_is_an_error(self):
        server = MagicMock()
        server.get_output_images.return_value = []
        with self.assertRaisesRegex(ValueError, "No images"):
            gp.collect_outputs(server, {}, _request(), "job", self.tmp, None, _Sent())


class CollectTextTests(unittest.TestCase):
    def test_reads_the_text_output(self):
        self.assertEqual(gp.collect_text({"outputs": {"3": {"text": [" Hello.\n"]}}}), "Hello.")

    def test_no_text_is_an_error(self):
        for outputs in ({}, {"3": {"text": [" "]}}, {"3": {"images": []}}):
            with self.assertRaisesRegex(ValueError, "no text"):
                gp.collect_text({"outputs": outputs})

    def test_a_failed_run_reports_comfyuis_reason(self):
        failed = {"outputs": {}, "status": {"status_str": "error", "messages": [
            ["execution_start", {}],
            ["execution_error", {"node_type": "LLM", "exception_message": "no such model\n"}]]}}
        with self.assertRaisesRegex(ValueError, "LLM failed: no such model$"):
            gp.collect_text(failed)


class TextJobTests(unittest.TestCase):
    """A kind="text" job finishes with text, and with no files."""

    def _job(self, run):
        job_id = "text-job"
        channel = gs._JobChannel()
        gs.jobs[job_id] = {"channel": channel, "cancel": threading.Event(), "kind": "text"}
        self.addCleanup(gs.jobs.pop, job_id, None)
        with patch.object(gs, "_run_generation_core", run):
            gs.run_generation(job_id, _request())
        return gs.jobs[job_id]["status"], json.loads(channel.snapshot()[-1])

    def test_done_carries_the_text(self):
        def run(*_args, collect):
            return collect({"outputs": {"3": {"text": ["hi"]}}})
        self.assertEqual(self._job(run), ("done", {"type": "done", "text": "hi"}))

    def test_failure_and_cancel(self):
        status, event = self._job(MagicMock(side_effect=ValueError("boom")))
        self.assertEqual((status, event["message"]), ("error", "boom"))
        status, event = self._job(MagicMock(side_effect=gs.JobCancelled()))
        self.assertEqual((status, event["type"]), ("cancelled", "cancelled"))


class CoreOrchestrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        (self.tmp / "wf.json").write_text('{"1": {"class_type": "X", "inputs": {}}}')
        gs.jobs["pipe-job"] = {"prompt_id": None}
        self.addCleanup(gs.jobs.pop, "pipe-job", None)

    def _run(self, server, listener):
        with patch.object(gs, "ComfyServer", return_value=server), \
             patch.object(gs, "ProgressListener", listener), \
             patch.object(gs, "COMFY_WS_PROGRESS", True), \
             patch.object(gs, "purge_generation_started") as started, \
             patch.object(gs, "purge_generation_finished") as finished:
            with self.assertRaisesRegex(RuntimeError, "refused"):
                gs._run_generation_core("pipe-job", gs._JobChannel(), threading.Event(),
                                        _request(workflow_dir=self.tmp))
        return started, finished

    def test_listener_starts_before_submit_and_purge_stays_paired(self):
        calls = MagicMock()
        calls.server.submit_workflow.side_effect = RuntimeError("refused")
        calls.listener.return_value = calls.reader
        started, finished = self._run(calls.server, calls.listener)
        names = [c[0] for c in calls.mock_calls]
        self.assertLess(names.index("reader.start"), names.index("server.submit_workflow"))
        self.assertIn("reader.stop", names)
        started.assert_called_once_with("h:1")
        finished.assert_called_once_with("h:1")


if __name__ == "__main__":
    unittest.main()
