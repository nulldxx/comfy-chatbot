"""Run the app's ffmpeg features against the ffmpeg in this image.

test-container.sh pipes this into the container's Python, so a base image whose ffmpeg
lacks a codec or filter the app needs fails the release. It uses its own output
directory and never touches the mounted one.
"""
import os
import subprocess
import tempfile
from pathlib import Path

OUTPUT = Path(tempfile.mkdtemp())
os.environ["COMFY_OUTPUT_DIR"] = str(OUTPUT)

from comfy_chatbot.app import app  # noqa: E402  (reads the environment on import)
from comfy_chatbot.media_metadata import _video_tags  # noqa: E402
from comfy_chatbot.routes.media import _probe_video_info  # noqa: E402


def make_clip(name, size, *extra):
    subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-y",
         "-f", "lavfi", "-i", f"testsrc=duration=1:size={size}:rate=12", *extra,
         str(OUTPUT / name)],
        check=True,
    )


def post(client, route, body):
    response = client.post(route, json=body)
    assert response.status_code == 200, f"{route}: {response.get_json()}"
    return OUTPUT / response.get_json()["url"].rsplit("/", 1)[-1]


# One clip with sound and one without, in the two containers the app accepts.
make_clip("a.mp4", "128x96", "-f", "lavfi", "-i", "sine=duration=1",
          "-c:v", "libx264", "-c:a", "aac", "-metadata", "comment=hello")
make_clip("b.webm", "64x64", "-c:v", "libvpx-vp9")

client = app.test_client()
with client.session_transaction() as session:
    session["authenticated"] = True

spliced = post(client, "/api/composite-videos", {"urls": ["/images/a.mp4", "/images/b.webm"]})
info = _probe_video_info(spliced)
assert (info["width"], info["height"], info["has_audio"]) == (128, 96, True), info
assert 1.8 < info["duration"] < 2.3, info

frame = post(client, "/api/extract-last-frame", {"url": f"/images/{spliced.name}"})
assert frame.read_bytes().startswith(b"\x89PNG"), "last frame is not a PNG"

# AV1 in WebM is what the video upscaler writes.
make_clip("up.webm", "128x96", "-c:v", "libsvtav1", "-pix_fmt", "yuv420p")
for made in (post(client, "/api/extract-last-frame", {"url": "/images/up.webm"}),
             post(client, "/api/composite-videos", {"urls": ["/images/up.webm", "/images/a.mp4"]})):
    assert made.stat().st_size, "an AV1 video could not be read"

assert _video_tags(OUTPUT / "a.mp4").get("comment") == "hello", "ffprobe tags not read"
print("splice, last frame, AV1 input and metadata all work")
