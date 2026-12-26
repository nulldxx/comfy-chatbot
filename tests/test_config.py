import os
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot.config import _norm_workflow_default


class TestNormWorkflowDefault(unittest.TestCase):
    def test_none_returns_none(self):
        self.assertIsNone(_norm_workflow_default(None))

    def test_empty_string_returns_none(self):
        self.assertIsNone(_norm_workflow_default(""))

    def test_plain_name_unchanged(self):
        self.assertEqual(_norm_workflow_default("my-workflow"), "my-workflow")

    def test_strips_json_suffix(self):
        self.assertEqual(_norm_workflow_default("my-workflow.json"), "my-workflow")

    def test_nested_forward_slashes_unchanged(self):
        self.assertEqual(_norm_workflow_default("flux/my-workflow"), "flux/my-workflow")

    def test_nested_with_json_suffix(self):
        self.assertEqual(_norm_workflow_default("flux/my-workflow.json"), "flux/my-workflow")

    def test_backslashes_converted_to_forward_slashes(self):
        self.assertEqual(_norm_workflow_default("flux\\my-workflow"), "flux/my-workflow")

    def test_backslashes_with_json_suffix(self):
        self.assertEqual(_norm_workflow_default("flux\\my-workflow.json"), "flux/my-workflow")


class TestDockerfilePackaging(unittest.TestCase):
    """The image copies the comfy_chatbot package whole, so a module inside it can't
    be left out. A module at the repository root would be."""

    ROOT = Path(__file__).resolve().parent.parent

    def test_the_only_root_module_is_the_gunicorn_config(self):
        modules = sorted(p.name for p in self.ROOT.glob("*.py"))
        self.assertEqual(modules, ["gunicorn.conf.py"],
                         "application modules belong in comfy_chatbot/")

    def test_the_package_and_gunicorn_config_are_copied(self):
        dockerfile = (self.ROOT / "Dockerfile").read_text(encoding="utf-8")
        allowed = (self.ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        # Flags such as --chown don't change what is copied.
        sources = re.findall(r"^COPY (?:--\S+ )*(\S+) \S+$", dockerfile, re.MULTILINE)
        self.assertIn("comfy_chatbot/", sources)
        self.assertIn("gunicorn.conf.py", sources)
        for source in sources:
            self.assertIn(f"!{source}", allowed, "missing from the .dockerignore allow-list")


if __name__ == "__main__":
    unittest.main()
