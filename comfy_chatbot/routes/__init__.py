"""The Flask blueprints, one module per area."""

from comfy_chatbot.routes import (
    archive,
    auth,
    gallery,
    generation,
    jobs,
    library,
    media,
    pages,
    runs,
    servers,
    settings,
)

BLUEPRINTS = [
    archive.bp,
    auth.bp,
    gallery.bp,
    generation.bp,
    jobs.bp,
    library.bp,
    media.bp,
    pages.bp,
    runs.bp,
    servers.bp,
    settings.bp,
]
