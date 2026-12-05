"""Point one workflow kind at a temporary folder for the length of a test."""

from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from comfy_chatbot import config


def patch_workflow_dir(kind, directory):
    entry = replace(config.WORKFLOW_KINDS[kind], directory=Path(directory))
    return patch.dict(config.WORKFLOW_KINDS, {kind: entry})
