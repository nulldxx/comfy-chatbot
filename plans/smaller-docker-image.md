# Shrink the Docker image (Alpine base)

## Context

The image is about 600 MB unpacked (estimate). The app is only about 2.5 MB of that. The cause is one line: `apt-get install ffmpeg` on Debian pulls in 232 packages, 485 MB, including LLVM (120 MB), Mesa GPU drivers (50 MB), a speech synthesiser (27 MB) and Z3 (26 MB). A headless server uses none of these.

The app needs `ffmpeg`/`ffprobe` for three things: ✂ last-frame extraction, `/video-splice` (libx264 + AAC) and Inspect on videos.

| Option | ffmpeg cost | Estimated image |
|---|---|---|
| Today: `3.11-slim` + apt | ~485 MB | ~600 MB |
| **`3.11-alpine3.23` + apk** | **~132 MB** | **~200 MB** |
| slim + static binaries (`mwader/static-ffmpeg`) | 119 MB *compressed* | larger than Alpine |
| slim + custom ffmpeg build | smallest | slow arm64 CI builds, and we maintain ffmpeg |

Figures come from package indexes and Docker Hub, not from a build. Step 1 of verification measures the real before/after.

## Changes

1. **`Dockerfile`**
   - Base: `python:3.11-alpine3.23`, pinned so the ffmpeg version (8.0) doesn't move unexpectedly.
   - `apk add --no-cache ffmpeg`.
   - Drop the builder stage and gcc: Pillow 11.1.0 and MarkupSafe publish musl wheels for amd64 and arm64, and the rest is pure Python. Use `pip install --no-cache-dir --only-binary=:all: -r requirements.txt`, so a missing wheel fails clearly.
   - `adduser -D -u 1000 appuser` (BusyBox syntax). The explicit UID matches today's, so existing volume ownership still works.
   - Create the user before the copies and use `COPY --chown=appuser:appuser`, replacing `chown -R /app`, which stores the app twice. Keep `/app` itself owned by `appuser`.
   - Order: ffmpeg, then requirements, then app code. A normal release then changes only a few MB, so pulls are small when the build cache hits.
2. **`.dockerignore`** (new): allow-list only what the Dockerfile copies (`requirements.txt`, `comfy_chatbot/`, `gunicorn.conf.py`, `docker-entrypoint.sh`, `templates/`, `static/`), and exclude `__pycache__`. This speeds up builds (no `.git`, `node_modules`, `.venv`) and keeps local bytecode out of the image.
3. **`test-docker/test-container.sh`**: add a test that runs, inside the container, the same ffmpeg features the app uses: make two short clips, splice them with libx264/AAC/`afade`/`anullsrc`/`concat`, extract a last-frame PNG, and `ffprobe` the result. CI runs this script before pushing, so a base image lacking a codec can't ship. Also print the image size.
4. **Docs**: update the two Docker notes in `CLAUDE.md` (the "Multi-Stage Build" section and "Deployment Notes"). Per project convention, commit this plan as `plans/smaller-docker-image.md` first, then rewrite it as `ADR/smaller-docker-image.md`.

No application code changes. `docker-entrypoint.sh` is already POSIX `sh`.

## Risks

- **musl instead of glibc.** Name resolution differs slightly, so confirm that ComfyUI servers listed by hostname still connect.
- **ffmpeg 7.1 → 8.0.** The options used are long-standing; the new container test covers them.
- **CI tests amd64 only**, as it does now. This machine is arm64, so the local build covers the other platform.
- **Rollback**: point the stack at the previous version tag.

## Verification

1. Build the current and new Dockerfiles locally, then compare `docker image ls` and `docker history`.
2. Run `./scripts/lint` and the Python unit tests.
3. Run the container test. Port 5000 is taken here by `dnd-app`, so use a temporary compose file/port for the local check; CI runs the script unmodified.
4. In the new container: check `id` gives UID 1000, output is writable, `import PIL` works, and `docker stop` exits promptly through the entrypoint's TERM trap (it unmounts the encrypted volume).
5. Release with `push-to-portainer`, asking before the live redeploy. Then check login, storage unlock, ✂, `/video-splice` and Inspect on a video.

## Not included

Old image versions left on the Portainer host after each release may also be using disk. Checking or pruning them needs access to the prod server, so that is a separate step needing your permission.
