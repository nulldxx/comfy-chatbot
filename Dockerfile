# Alpine rather than slim: Debian's ffmpeg package depends on LLVM, Mesa and other
# desktop libraries, which made the image several times larger. The Alpine release is
# pinned because it fixes the ffmpeg version. See ADR/smaller-docker-image.md.
FROM python:3.11-alpine3.23

# ffmpeg extracts last frames (the ✂ overlay) and splices videos; ffprobe reads metadata
# tzdata makes TZ work, which sets the date LLM chats are told
RUN apk add --no-cache ffmpeg tzdata

# Non-root user. The UID is fixed because it owns files on the host's mounted volumes.
RUN adduser -D -u 1000 appuser

WORKDIR /app
RUN chown appuser:appuser /app

# Wheels only: there is no compiler here, so a package without a musl wheel should fail
# with a clear message.
COPY requirements.txt .
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt

# Application code last, so that a release changes only these small layers.
# Ownership is set by COPY; a later chown would store every file twice.
COPY --chown=appuser:appuser gunicorn.conf.py ./
COPY --chown=appuser:appuser --chmod=755 docker-entrypoint.sh ./
COPY --chown=appuser:appuser templates/ templates/
COPY --chown=appuser:appuser static/ static/
COPY --chown=appuser:appuser comfy_chatbot/ comfy_chatbot/

# Switch to non-root user
USER appuser

# Expose port 5000
EXPOSE 5000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD python -c "import requests; r=requests.get('http://localhost:5000/health', timeout=5); exit(0 if r.status_code == 200 else 1)" || exit 1

# Build version (e.g. output of `git describe --tags --always --dirty`),
# passed in at build time and exposed to the app so it logs it on startup.
# Kept near the end so a changing version doesn't bust the cache above it.
ARG BUILD_VERSION=unknown
ENV BUILD_VERSION=$BUILD_VERSION

# The entrypoint mounts/unmounts the encrypted output volume (when configured)
# around the app, then runs the CMD below. With encryption disabled it's a
# transparent passthrough to gunicorn.
ENTRYPOINT ["./docker-entrypoint.sh"]

# Run the application with Gunicorn
CMD ["gunicorn", "--config", "gunicorn.conf.py", "comfy_chatbot.app:app"]
