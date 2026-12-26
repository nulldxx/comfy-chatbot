# Smaller Docker image

The image went from **592 MB to 204 MB** (arm64, unpacked) by moving from
`python:3.11-slim` to `python:3.11-alpine3.23`. No application code changed.

## Why it was large

The app is about 2.5 MB. Nearly everything else was `apt-get install ffmpeg`: Debian's
package depends on 232 others (485 MB), including LLVM, the Mesa GPU drivers, a speech
synthesiser and Z3. Alpine's ffmpeg layer is 107 MB and has every codec the app uses.

## What changed

- **Single stage, wheels only.** Pillow and MarkupSafe publish musl wheels for amd64 and
  arm64 and the rest is pure Python, so the gcc builder stage is gone.
  `--only-binary=:all:` makes a package without a wheel fail clearly.
- **The Alpine release is pinned** (3.23), because it fixes the ffmpeg version (8.0).
- **`appuser` has an explicit UID, 1000**, the one it had before. It owns files on the
  host's mounted volumes.
- **Ownership is set by `COPY --chown`.** The old `chown -R /app` stored the app twice.
- **Application code is copied last**, so a release that reuses the build cache adds
  under 2 MB.
- **`.dockerignore` is an allow-list** of what the Dockerfile copies.
  `tests/test_config.py` checks that the two agree.

## Testing

`test-docker/check_ffmpeg.py` runs inside the image, from `test-container.sh`. It drives
the app's own splice, last-frame and metadata code with an mp4 and a webm. CI runs it
before pushing, so an image whose ffmpeg lacks something can't be released.

## Alternatives rejected

- **Static ffmpeg binaries on slim**: 119 MB compressed, larger than Alpine's.
- **A custom ffmpeg build**: the smallest image, but slow arm64 builds in CI and an
  ffmpeg to maintain.

## Consequences

- The C library is musl, not glibc. Its name resolution differs slightly, which matters
  if a ComfyUI server is listed by hostname.
- A new Python dependency needs a musl wheel, or a compiler added to the build.
