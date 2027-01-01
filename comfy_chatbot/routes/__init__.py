"""The Flask blueprints, one module per area."""

from comfy_chatbot.routes import (
    archive,
    auth,
    gallery,
    generation,
    jobs,
    library,
    llm_chats,
    media,
    memories,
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
    llm_chats.bp,
    media.bp,
    memories.bp,
    pages.bp,
    runs.bp,
    servers.bp,
    settings.bp,
]
