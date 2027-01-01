"""Turns a picture on stdin into two clean ones on stdout. Run by web_pictures.clean as a process
of its own, as pictures from the web are untrusted and decoders have had security holes.

Writes a line with the extension and the two lengths, then the picture to keep and a small JPEG of
it for a model to look at. Writes nothing if it isn't a picture worth showing. Only the standard
library and Pillow are imported, and nothing from the app.
"""

import io
import resource
import sys

FORMATS = ("PNG", "JPEG", "WEBP", "GIF")
MAX_PIXELS = 25_000_000                 # a WebP of 39 million needs more than MAX_MEMORY
MIN_SIDE = 150                          # smaller ones are mostly icons
MAX_SIDE = 2048
PREVIEW_SIDE = 512
MAX_SECONDS = 10
MAX_MEMORY = 768 * 1024 * 1024


def _limit():
    for what, most in ((resource.RLIMIT_AS, MAX_MEMORY), (resource.RLIMIT_CPU, MAX_SECONDS),
                       (resource.RLIMIT_FSIZE, 0), (resource.RLIMIT_CORE, 0)):
        resource.setrlimit(what, (most, most))


def _jpeg(image, quality):
    out = io.BytesIO()
    image.save(out, "JPEG", quality=quality)
    return out.getvalue()


def main():
    _limit()
    from PIL import Image, ImageOps
    with Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=FORMATS) as source:
        width, height = source.size
        if width * height > MAX_PIXELS or min(width, height) < MIN_SIDE:
            return
        source.draft("RGB", (MAX_SIDE, MAX_SIDE))       # a large JPEG can be read at less than full size
        image = ImageOps.exif_transpose(source)
        clear = "transparency" in source.info or "A" in source.getbands()
    image = image.convert("RGBA" if clear else "RGB")
    image.info.clear()                  # a comment or a colour profile would be saved as well
    image.thumbnail((MAX_SIDE, MAX_SIDE))
    if clear:
        out = io.BytesIO()
        image.save(out, "PNG")
        ext, full = ".png", out.getvalue()
        flat = Image.new("RGB", image.size, "white")
        flat.paste(image, mask=image.getchannel("A"))
        image = flat
    else:
        ext, full = ".jpg", _jpeg(image, 90)
    image.thumbnail((PREVIEW_SIDE, PREVIEW_SIDE))
    preview = _jpeg(image, 80)
    sys.stdout.buffer.write(f"{ext} {len(full)} {len(preview)}\n".encode() + full + preview)


if __name__ == "__main__":
    main()
