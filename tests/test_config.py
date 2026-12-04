import ast
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from config import _norm_workflow_default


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
    """Every local module and package the app imports must be COPYed into the image.

    The Dockerfile lists them one COPY line at a time rather than copying the
    directory, so adding one and forgetting the line builds an image that
    dies on import — and nothing catches it until the container test, minutes into
    a Docker build. This is the same check for the price of a few milliseconds."""

    def test_every_local_module_is_copied(self):
        root = Path(__file__).resolve().parent.parent
        modules = {p.stem for p in root.glob("*.py") if not p.stem.startswith("_")}
        packages = {p.parent.name for p in root.glob("*/__init__.py")} - {"tests"}
        dockerfile = (root / "Dockerfile").read_text(encoding="utf-8")

        sources = list(root.glob("*.py"))
        for package in packages:
            sources += (root / package).glob("*.py")

        # Every local name imported anywhere in the application's own source.
        imported = set()
        for source in sources:
            for node in ast.walk(ast.parse(source.read_text(encoding="utf-8"))):
                if isinstance(node, ast.Import):
                    imported.update(a.name.split(".")[0] for a in node.names)
                elif isinstance(node, ast.ImportFrom) and node.module:
                    imported.add(node.module.split(".")[0])

        missing = sorted(
            [f"{m}.py" for m in imported & modules
             if f"COPY {m}.py ." not in dockerfile]
            + [f"{p}/" for p in imported & packages
               if f"COPY {p}/ {p}/" not in dockerfile])
        self.assertEqual(missing, [], f"not COPYed in the Dockerfile: {missing}")


if __name__ == "__main__":
    unittest.main()
