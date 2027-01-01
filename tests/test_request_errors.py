"""The status and message of every rejected generation, sequence and batch request.

Guards the parsing refactor (#15). Cases with two faults pin which one is reported.
"""

import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot import config
from comfy_chatbot import generation_service
from comfy_chatbot import image_store
from comfy_chatbot.app import app
from comfy_chatbot.services import auth_state
from tests.workflow_kinds import patch_workflow_dir

SRC = {"image": "/images/src.png"}
VID = {"video": "/images/src.mp4"}
GONE = "/images/gone.png"
BAD_DURATION = {"duration": "long"}
BAD_REFS = {"references": {"images": [GONE]}}


def video_cases(url, base):
    """What /api/image2video and /api/text2video reject alike."""
    return [
        (url, {**base, **BAD_REFS}, 404, "Reference file not found"),
        (url, {**base, "workflow": "nope"}, 400, "Unknown {kind} workflow: nope"),
        (url, {**base, **BAD_DURATION}, 400, "duration must be a number"),
        (url, {**base, "duration": 0}, 400, "duration must be positive"),
        (url, {**base, "frames": 0}, 400, "frames must be a positive integer"),
        (url, {**base, "fps": "x"}, 400, "frames, fps and video resolution must be integers"),
        (url, {**base, "steps": 0}, 400, "steps must be a positive integer"),
        (url, {**base, "video_opts": []}, 400, "video_opts must be an object"),
        (url, {**base, "video_opts": {"zz": 1}}, 400, "unknown video optimisation(s): zz"),
        (url, {**base, "seed": -1}, 400, "seed must be an integer in [0, 2**64)"),
        (url, {**base, **BAD_REFS, "workflow": "nope"}, 404, "Reference file not found"),
        (url, {**base, "workflow": "nope", **BAD_DURATION}, 400, "Unknown {kind} workflow: nope"),
        (url, {**base, **BAD_DURATION, "steps": 0}, 400, "duration must be a number"),
        (url, {**base, "steps": 0, "video_opts": []}, 400, "steps must be a positive integer"),
        (url, {**base, "video_opts": [], "seed": -1}, 400, "video_opts must be an object"),
    ]


CASES = [
    ("/api/generate", {}, 400, "prompt is required"),
    ("/api/generate", {"prompt": "<lora:x:1>"}, 400, "Prompt is empty after removing LoRA tags"),
    ("/api/generate", {"prompt": "p", "width": "w"}, 400, "width must be an integer"),
    ("/api/generate", {"prompt": "p", "height": "h"}, 400, "height must be an integer"),
    ("/api/generate", {"prompt": "p", "width": "w", "steps": 0}, 400, "width must be an integer"),
    ("/api/generate", {"prompt": "p", "steps": 0, "seed": -1}, 400, "steps must be a positive integer"),
    ("/api/generate", {"prompt": "p", "seed": "x"}, 400, "seed must be an integer in [0, 2**64)"),

    ("/api/face-detail", {}, 400, "prompt is required"),
    ("/api/face-detail", {"prompt": "<lora:x:1>"}, 400, "Prompt is empty after removing LoRA tags"),
    ("/api/face-detail", {"prompt": "p", "count": "x"}, 400, "count must be an integer"),
    ("/api/face-detail", {"prompt": "p", "count": 17}, 400, "count must be between 1 and 16"),
    ("/api/face-detail", {"prompt": "p"}, 400, "image is required"),
    ("/api/face-detail", {"prompt": "p", "image": "/images/a b.png"}, 400, "Invalid image filename"),
    ("/api/face-detail", {"prompt": "p", "image": "/images/a.txt"}, 400, "Source image must be a supported image type"),
    ("/api/face-detail", {"prompt": "p", "image": GONE}, 404, "Source image not found"),
    ("/api/face-detail", {"prompt": "p", **SRC, "workflow": "nope", "denoise": 2}, 400, "Unknown face-detailer workflow: nope"),
    ("/api/face-detail", {"prompt": "p", **SRC, "denoise": 2}, 400, "denoise must be between 0.0 and 1.0"),
    ("/api/face-detail", {"prompt": "p", **SRC, "denoise": "x"}, 400, "denoise must be a number"),

    ("/api/face-detail-multi", {}, 400, "faces is required"),
    ("/api/face-detail-multi", {"faces": [{}] * 5}, 400, "At most 4 faces"),
    ("/api/face-detail-multi", {"faces": ["x"]}, 400, "Face 1 is malformed"),
    ("/api/face-detail-multi", {"faces": [{}]}, 400, "Face 1 needs a prompt"),
    ("/api/face-detail-multi", {"faces": [{"prompt": "p"}]}, 400, "Face 1 has no mask"),
    ("/api/face-detail-multi", {"faces": [{"prompt": "p", "mask": "t"}], "margin": "x"}, 400, "margin must be an integer"),
    ("/api/face-detail-multi", {"faces": [{"prompt": "p", "mask": "t"}], "margin": 999}, 400, "margin must be between 0 and 200"),
    ("/api/face-detail-multi", {"faces": [{"prompt": "p", "mask": "t"}]}, 400, "image is required"),
    ("/api/face-detail-multi", {"faces": [{"prompt": "p", "mask": "t"}], **SRC, "workflow": "nope"}, 400, "Unknown face-detailer workflow: nope"),
    ("/api/face-detail-multi", {"faces": [{"prompt": "p", "mask": "t"}], **SRC, "denoise": 2}, 400, "denoise must be between 0.0 and 1.0"),
    ("/api/face-detail-multi", {"faces": [{"prompt": "p", "mask": "t"}], **SRC}, 404, "Mask not found"),

    ("/api/character-sheet", {}, 400, "panels is required"),
    ("/api/character-sheet", {"panels": ["x"]}, 400, "Panel 1 is malformed"),
    ("/api/character-sheet", {"panels": [{"key": "zz"}]}, 400, "Unknown panel 'zz'"),
    ("/api/character-sheet", {"panels": [{"key": "front", "prompt": "p"}] * 2}, 400, "Panel 'front' given twice"),
    ("/api/character-sheet", {"panels": [{"key": "front", "cached": "/images/a.txt"}]}, 400, "Source image must be a supported image type"),
    ("/api/character-sheet", {"panels": [{"key": "front", "cached": GONE}]}, 400, "Full body needs a prompt"),
    ("/api/character-sheet", {"panels": [{"key": "front", "prompt": "p"}]}, 400, "image is required"),
    ("/api/character-sheet", {"panels": [{"key": "front", "prompt": "p"}], **SRC, "workflow": "nope"}, 400, "Unknown image2image workflow: nope"),

    ("/api/upscale", {}, 400, "image is required"),
    ("/api/upscale", {**SRC, "workflow": "nope", "denoise": 2}, 400, "Unknown upscaler workflow: nope"),
    ("/api/upscale", {**SRC, "denoise": 2}, 400, "denoise must be between 0.0 and 1.0"),

    ("/api/video-upscale", {}, 400, "video is required"),
    ("/api/video-upscale", {"video": "/images/src.png"}, 400, "Source video must be a supported video type"),
    ("/api/video-upscale", {"video": "/images/gone.mp4"}, 404, "Source video not found"),
    ("/api/video-upscale", {**VID, "model": "x"}, 400, "model must be one of: rhea, proteus, iris, nyx, artemis"),
    ("/api/video-upscale", {**VID, "model": []}, 400, "model must be one of: rhea, proteus, iris, nyx, artemis"),
    ("/api/video-upscale", {**VID, "format": "avi"}, 400, "format must be one of: webm, mp4"),
    ("/api/video-upscale", {**VID, "short_side": 9999}, 400, "short_side must be a number between 256 and 4320"),
    ("/api/video-upscale", {**VID, "short_side": 721}, 400, "short_side must be even"),
    ("/api/video-upscale", {**VID, "quality": 0}, 400, "quality must be a number between 1 and 51"),
    ("/api/video-upscale", {**VID, "min_fps": "nan"}, 400, "min_fps must be a number between 0 and 120"),
    ("/api/video-upscale", {**VID, "workflow": "nope"}, 400, "Unknown video upscaler workflow: nope"),
    ("/api/image2video", {**SRC, "autoUpscale": 1}, 400, "autoUpscale must be an object"),
    ("/api/image2video", {**SRC, "autoUpscale": {"quality": 99}}, 400, "quality must be a number between 1 and 51"),
    ("/api/text2video", {"prompt": "p", "autoUpscale": {"workflow": "nope"}}, 400, "Unknown video upscaler workflow: nope"),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r", "video": True, "autoVideo": {"autoUpscale": {"model": "x"}}}, 400, "model must be one of: rhea, proteus, iris, nyx, artemis"),

    ("/api/image2image", {}, 400, "image is required"),
    ("/api/image2image", {**SRC, "workflow": "nope"}, 400, "Unknown image2image workflow: nope"),
    ("/api/image2image", {**SRC, "denoise": "x"}, 400, "denoise must be a number"),

    ("/api/image2video", {}, 400, "image is required"),
    ("/api/image2video", {**SRC, "last_frame": GONE, **BAD_REFS}, 404, "Source image not found"),
    *[(u, b, s, m.format(kind="image2video")) for u, b, s, m in video_cases("/api/image2video", SRC)],

    ("/api/text2video", {}, 400, "Prompt is required"),
    *[(u, b, s, m.format(kind="text2video")) for u, b, s, m in video_cases("/api/text2video", {"prompt": "p"})],

    ("/api/inpaint", {}, 400, "inpainting prompt is required"),
    ("/api/inpaint", {"prompt": "<lora:x:1>"}, 400, "Prompt is empty after removing LoRA tags"),
    ("/api/inpaint", {"prompt": "p"}, 400, "image is required"),
    ("/api/inpaint", {"prompt": "p", **SRC}, 400, "mask is required"),
    ("/api/inpaint", {"prompt": "p", **SRC, "mask": "t"}, 404, "Mask not found"),

    ("/api/remove", {}, 400, "image is required"),
    ("/api/remove", {**SRC}, 400, "mask is required"),
    ("/api/remove", {**SRC, "mask": "t"}, 404, "Mask not found"),

    ("/api/video-story", {}, 400, "A master prompt is required"),
    ("/api/video-story", {"prompt": "p", "clip_seconds": "x"}, 400, "clip_seconds must be a number"),
    ("/api/video-story", {"prompt": "p", "clip_seconds": 99}, 400, "clip_seconds must be between 0.5 and 60"),
    ("/api/video-story", {"prompt": "p", "clip_seconds": "x", "llm": {"model": 3}}, 400, "Invalid LLM model name"),

    ("/api/llm", {"image": GONE}, 400, "prompt is required"),
    ("/api/llm", {"prompt": "p", "image": GONE}, 404, "Source image not found"),
    ("/api/llm", {"prompt": "p", "image": "/images/a.mp4"}, 400, "Source image must be a supported image type"),

    ("/api/llm-chats/temp-1/turn", {}, 400, "A message is required"),
    ("/api/llm-chats/temp-1/turn", [], 400, "The request must be a JSON object"),
    ("/api/llm-chats/temp-1/turn", {"text": 1}, 400, "text must be text"),
    ("/api/llm-chats/temp-1/turn", {"text": "x", "attachments": [1]}, 400, "Each attachment needs a kind, a url and a name"),
    ("/api/llm-chats/temp-1/turn", {"text": "x", "attachments": [1] * 11}, 400, "attachments must be a list of at most 10 files"),
    ("/api/llm-chats/temp-1/turn", {"attachments": [{"kind": "audio", "url": "/references-file/a.mp3", "name": "a"}]}, 400, "Only pictures, videos, documents and data files can be attached to an LLM chat"),
    ("/api/llm-chats/temp-1/turn", {"attachments": [{"kind": "image", "url": "/etc/passwd", "name": "a"}]}, 400, "Unrecognised reference URL: /etc/passwd"),
    ("/api/llm-chats/temp-1/turn", {"text": "x", "system": 1}, 400, "system must be text"),
    ("/api/llm-chats/temp-1/turn", {"text": "x", "model": 3}, 400, "Invalid LLM model name"),
    ("/api/llm-chats/No_Slug/turn", {"text": "x"}, 400, "Invalid chat name"),

    ("/api/sequence-run", {}, 400, "A master prompt is required"),
    ("/api/sequence-run", {"prompt": "p"}, 400, "A recording session name is required"),
    ("/api/sequence-run", {"llm": {"model": 3}}, 400, "Invalid LLM model name"),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r", "settings": {"width": "w"}}, 400, "width must be an integer"),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r", "settings": {"steps": 0}}, 400, "steps must be >= 1"),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r", "autoFaceDetail": {"workflow": "nope"}}, 400, "Unknown face-detailer workflow: nope"),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r", "autoFaceDetail": {"denoise": 2}}, 400, "denoise must be between 0.0 and 1.0"),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r", "video": True, "autoVideo": {"workflow": "nope", **BAD_DURATION}}, 400, "Unknown image2video workflow: nope"),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r", "video": True, "autoVideo": {**BAD_DURATION, **BAD_REFS}}, 400, "duration must be a number"),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r", "video": True, "autoVideo": {**BAD_REFS}}, 404, "Reference file not found"),
]


def batch(step, **extra):
    return {"recordingName": "r", "steps": [step], **extra}


T2I = {"kind": "t2i", "prompt": "p"}
T2V = {"kind": "t2v", "prompt": "p"}
I2V = {"kind": "i2v", "prompt": "p", **SRC}
FACE = {"kind": "face-detail", "prompt": "p", **SRC}

CASES += [("/api/batch-run", body, status, message) for body, status, message in (
    ([1], 400, "Expected a JSON object"),
    ({}, 400, "A recording session name is required"),
    ({"recordingName": "r"}, 400, "steps must be a non-empty list"),
    ({"recordingName": "r", "steps": [T2I] * 1001}, 400, f"Too many steps (1001); the limit is {config.BATCH_MAX_STEPS}."),
    (batch(T2I, settings=[1]), 400, "settings must be an object"),
    (batch({"kind": "zz"}), 400, "Step 1: unknown step kind: zz"),
    (batch(T2I, settings={"t2i": {"width": "w"}}), 400, "width must be an integer"),
    (batch(T2V, settings={"video": {**BAD_DURATION, **BAD_REFS}}), 400, "duration must be a number"),
    (batch(T2V, settings={"video": {"steps": 0, **BAD_REFS}}), 400, "steps must be a positive integer"),
    (batch(T2V, settings={"video": BAD_REFS}), 404, "Reference file not found"),
    (batch(FACE, settings={"face": {"denoise": 2}}), 400, "denoise must be between 0.0 and 1.0"),
    (batch(T2V, settings={"video": {"autoUpscale": {"format": "avi"}}}), 400, "format must be one of: webm, mp4"),
    (batch({**T2V, "workflow": "nope"}), 400, "Unknown text2video workflow: nope"),
    (batch({**I2V, "workflow": "nope"}), 400, "Unknown image2video workflow: nope"),
    (batch({**FACE, "workflow": "nope"}), 400, "Unknown face-detailer workflow: nope"),
    (batch({"kind": "t2i"}), 400, "Step 1: prompt is required"),
    (batch({"kind": "t2i", "prompt": "<lora:x:1>"}), 400, "Step 1: prompt is empty after removing LoRA tags"),
    (batch({"kind": "i2v"}), 400, "Step 1: image is required"),
    (batch({"kind": "i2v", "image": GONE}), 404, "Source image not found"),
    (batch({**I2V, "last_frame": GONE}), 404, "Source image not found"),
    (batch(T2I, autoFaceDetail={"denoise": 2}), 400, "denoise must be between 0.0 and 1.0"),
    (batch(T2I, seed=-1), 400, "seed must be an integer in [0, 2**64)"),
)]

# One otherwise valid request per route that writes images.
VALID = [
    ("/api/generate", {"prompt": "p"}),
    ("/api/face-detail", {"prompt": "p", **SRC}),
    ("/api/upscale", SRC),
    ("/api/video-upscale", VID),
    ("/api/image2image", SRC),
    ("/api/image2video", SRC),
    ("/api/text2video", {"prompt": "p"}),
    ("/api/character-sheet", {"panels": [{"key": "front", "prompt": "p"}], **SRC}),
    ("/api/sequence-run", {"prompt": "p", "recordingName": "r"}),
    ("/api/batch-run", batch(T2I)),
    ("/api/extract-last-frame", {}),
    ("/api/composite-videos", {}),
    ("/api/import-image", {}),
    ("/api/settings-restore", {}),
]
UNMOUNTED = "Encrypted output volume is not mounted; refusing to write images to plain disk."


class _Fixture(unittest.TestCase):
    output_volume = ""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        images = self.tmp / "images"
        images.mkdir()
        (images / "src.png").write_bytes(b"x")
        (images / "src.mp4").write_bytes(b"x")
        patches = [
            patch.object(config, "IMAGES_DIR", images),
            patch.object(image_store, "IMAGES_DIR", images),
            patch.object(config, "OUTPUT_VOLUME", self.output_volume),
            patch.object(image_store, "OUTPUT_VOLUME", self.output_volume),
        ]
        for kind in config.WORKFLOW_KINDS:
            folder = self.tmp / kind
            folder.mkdir()
            (folder / "wf.json").write_text("{}")
            patches.append(patch_workflow_dir(kind, folder))
        self.starts = [patch.object(generation_service, name) for name in dir(generation_service)
                       if name.startswith("start_") and name.endswith("_job")]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.mocks = [p.start() for p in self.starts]
        for p in self.starts:
            self.addCleanup(p.stop)
        self.client = app.test_client()
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True
            sess["auth_epoch"] = auth_state.current_auth_epoch()

    def check(self, url, body, status, message):
        resp = self.client.post(url, json=body)
        self.assertEqual((resp.status_code, resp.get_json()), (status, {"error": message}))
        for mock in self.mocks:
            mock.assert_not_called()


class TestRejectedRequests(_Fixture):
    def test_status_and_message(self):
        for url, body, status, message in CASES:
            with self.subTest(url=url, body=str(body)[:200]):
                self.check(url, body, status, message)


class TestUnmountedStorage(_Fixture):
    output_volume = "/host/output.luks"

    def test_valid_requests_are_refused(self):
        for url, body in VALID:
            with self.subTest(url=url):
                self.check(url, body, 503, UNMOUNTED)

    def test_order_against_other_faults(self):
        self.check("/api/generate", {"prompt": "p", "seed": -1}, 400, "seed must be an integer in [0, 2**64)")
        self.check("/api/image2video", {**SRC, "seed": -1}, 400, "seed must be an integer in [0, 2**64)")
        self.check("/api/batch-run", batch({"kind": "zz"}), 503, UNMOUNTED)
        self.check("/api/sequence-run", {"prompt": "p", "recordingName": "r", "autoFaceDetail": {"denoise": 2}}, 503, UNMOUNTED)


if __name__ == "__main__":
    unittest.main()
