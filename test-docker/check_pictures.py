"""Decode pictures with the Pillow in this image, inside picture_decode's limits.

test-container.sh pipes this into the container's Python.
"""
import io

from PIL import Image

from comfy_chatbot.picture_decode import FORMATS
from comfy_chatbot.web_pictures import clean

for fmt in FORMATS:
    for mode in ("RGB", "RGBA"):
        if (fmt, mode) == ("JPEG", "RGBA"):
            continue
        out = io.BytesIO()
        # Nearly as large as is allowed.
        Image.new(mode, (5700, 4300), (200, 30, 30, 90)[:len(mode)]).save(out, fmt)
        got = clean(out.getvalue())
        assert got, f"{fmt} {mode} could not be decoded"
        assert Image.open(io.BytesIO(got.full)).size == (2048, 1545), fmt
assert clean(b"<svg/>") is None
print("Pictures can be decoded")
