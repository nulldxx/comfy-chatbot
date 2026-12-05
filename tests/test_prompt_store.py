"""prompt_store.py and the /api/prompts routes (the /prompts tree editor)."""

import io
import os
import sys
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from comfy_chatbot import config
from comfy_chatbot import image_store as image_store_module
from comfy_chatbot import persistence as persistence_module
from comfy_chatbot import prompt_store
from comfy_chatbot.app import app

EXAMPLE = """<prompts>
  <prompt name="A house in wales">
    <location>A welsh valley with a stormy sky</location>
    <camera-angle>Wide angle</camera-angle>
    <shots>
      <shot>A view of a cottage</shot>
      <shot>A view past a chimney stack up into the mist &lt;lora:mist:0.7&gt;</shot>
    </shots>
  </prompt>
</prompts>
"""


class _Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.file = self.tmp / ".prompts.xml"
        self._patchers = [
            patch.object(prompt_store, "PROMPTS_FILE", self.file),
            patch.object(config, "IMAGES_DIR", self.tmp),
            patch.object(image_store_module, "IMAGES_DIR", self.tmp),
            patch.object(persistence_module, "IMAGES_DIR", self.tmp),
            # Encryption off: storage counts as ready.
            patch.object(config, "OUTPUT_VOLUME", ""),
            patch.object(image_store_module, "OUTPUT_VOLUME", ""),
        ]
        for p in self._patchers:
            p.start()

    def tearDown(self):
        for p in self._patchers:
            p.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)


class TestValidate(unittest.TestCase):
    def test_example_is_valid(self):
        self.assertEqual(prompt_store.validate(EXAMPLE), EXAMPLE)

    def test_empty_is_valid(self):
        prompt_store.validate("<prompts />")
        prompt_store.validate("<prompts>\n</prompts>")

    def test_rejections(self):
        cases = {
            "<!DOCTYPE x [<!ENTITY a 'b'>]><prompts/>": "DOCTYPE",
            "<prompts><prompt name='a'>": "Malformed",
            "<other/>": "Root element",
            "<prompts>stray</prompts>": "only contain",
            "<prompts><shot>a</shot></prompts>": "must be <prompt>",
            "<prompts><prompt>a</prompt></prompts>": "non-empty name",
            "<prompts><prompt name=' '>a</prompt></prompts>": "non-empty name",
            "<prompts><prompt name='a'><prompt name='b'/></prompt></prompts>": "top level",
            "<prompts><prompt name='a'><x>t<y/></x></prompt></prompts>": "both text",
            "<prompts><prompt name='a'><x><y/>tail</x></prompt></prompts>": "both text",
            "<prompts><prompt name='a' enum='1'/></prompts>": "attribute",
            "<prompts><prompt name='a'><x id='a b'/></prompt></prompts>": "Bad id",
            "<prompts><prompt name='a'><x enum=''/></prompt></prompts>": "Bad enum",
            "<prompts><prompt name='a'><x pick='1'/></prompt></prompts>": "pick without",
            "<prompts><prompt name='a'><x enum='1'>t</x></prompt></prompts>": "enum reference",
            "<prompts><prompt name='a'><x enum='1'><y/></x></prompt></prompts>": "enum reference",
            "<prompts><prompt name='a' id='1'><x id='1'/></prompt></prompts>": "Duplicate id",
            "<prompts><prompt name='a'><x k='v'/></prompt></prompts>": "attribute",
            "<prompts><prompt name='a' disabled='true'/></prompts>": "attribute",
            "<prompts><prompt name='a'><x disabled='yes'/></prompt></prompts>": "disabled must be",
        }
        for xml, msg in cases.items():
            with self.subTest(xml=xml):
                with self.assertRaisesRegex(ValueError, msg):
                    prompt_store.validate(xml)

    def test_disabled_attribute_allowed_below_top_level(self):
        xml = "<prompts><prompt name='a'><x disabled='true'><y disabled='true'>t</y></x></prompt></prompts>"
        self.assertEqual(prompt_store.validate(xml), xml)

    def test_enum_links_allowed(self):
        xml = ("<prompts><prompt name='a' id='p'><lib id='l'><x id='x'>t</x></lib>"
               "<lib enum='l' pick='x'/><gone enum='nope' disabled='true'/></prompt></prompts>")
        self.assertEqual(prompt_store.validate(xml), xml)

    def test_size_cap(self):
        big = "<prompts><prompt name='a'><x>" + "y" * (2 * 1024 * 1024) + "</x></prompt></prompts>"
        with self.assertRaisesRegex(ValueError, "too large"):
            prompt_store.validate(big)


class TestStore(_Fixture):
    def test_missing_file_loads_empty(self):
        xml, rev = prompt_store.load()
        self.assertEqual(xml, prompt_store.EMPTY_XML)
        self.assertEqual(rev, prompt_store.revision_of(prompt_store.EMPTY_XML))

    def test_save_and_conflict(self):
        _, rev = prompt_store.load()
        new_rev = prompt_store.save(EXAMPLE, rev)
        self.assertEqual(self.file.read_text(), EXAMPLE)
        self.assertEqual(prompt_store.load(), (EXAMPLE, new_rev))
        with self.assertRaises(prompt_store.Conflict) as cm:
            prompt_store.save("<prompts />", rev)  # stale
        self.assertEqual(cm.exception.xml, EXAMPLE)
        self.assertEqual(cm.exception.revision, new_rev)
        self.assertEqual(self.file.read_text(), EXAMPLE)

    def test_invalid_save_writes_nothing(self):
        _, rev = prompt_store.load()
        with self.assertRaises(ValueError):
            prompt_store.save("<prompts><x/></prompts>", rev)
        self.assertFalse(self.file.exists())

    def test_count(self):
        self.assertEqual(prompt_store.count_prompts(EXAMPLE), 1)


class TestRoutes(_Fixture):
    def setUp(self):
        super().setUp()
        app.testing = True
        self.client = app.test_client()

    def _auth(self):
        with self.client.session_transaction() as sess:
            sess["authenticated"] = True

    def test_requires_login(self):
        self.assertEqual(self.client.get("/api/prompts").status_code, 302)
        self.assertEqual(self.client.put("/api/prompts", json={}).status_code, 302)

    def test_get_put_roundtrip(self):
        self._auth()
        data = self.client.get("/api/prompts").get_json()
        resp = self.client.put("/api/prompts", json={"xml": EXAMPLE, "base_revision": data["revision"]})
        self.assertEqual(resp.status_code, 200)
        again = self.client.get("/api/prompts").get_json()
        self.assertEqual(again["xml"], EXAMPLE)
        self.assertEqual(again["revision"], resp.get_json()["revision"])

    def test_stale_revision_is_409_with_current_copy(self):
        self._auth()
        rev = self.client.get("/api/prompts").get_json()["revision"]
        self.client.put("/api/prompts", json={"xml": EXAMPLE, "base_revision": rev})
        resp = self.client.put("/api/prompts", json={"xml": "<prompts />", "base_revision": rev})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(resp.get_json()["xml"], EXAMPLE)

    def test_invalid_is_400(self):
        self._auth()
        rev = self.client.get("/api/prompts").get_json()["revision"]
        resp = self.client.put("/api/prompts", json={"xml": "<prompts><x/></prompts>", "base_revision": rev})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("<prompt>", resp.get_json()["error"])
        self.assertEqual(self.client.put("/api/prompts", json={"xml": EXAMPLE}).status_code, 400)

    def test_503_while_storage_unmounted(self):
        self._auth()
        with patch.object(config, "OUTPUT_VOLUME", "/host/output.luks"), \
             patch.object(image_store_module, "OUTPUT_VOLUME", "/host/output.luks"):
            self.assertEqual(self.client.get("/api/prompts").status_code, 503)
            resp = self.client.put("/api/prompts", json={"xml": EXAMPLE, "base_revision": "x"})
            self.assertEqual(resp.status_code, 503)
        self.assertFalse(self.file.exists())

    def test_backup_and_restore_carry_prompts(self):
        self._auth()
        self.file.write_text(EXAMPLE)
        resp = self.client.get("/api/settings-backup")
        self.assertEqual(resp.status_code, 200)
        zf = zipfile.ZipFile(io.BytesIO(resp.data))
        self.assertEqual(zf.read("prompts.xml").decode(), EXAMPLE)

        self.file.unlink()
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as out:
            out.writestr("prompts.xml", EXAMPLE)
        resp = self.client.post("/api/settings-restore",
                                data={"file": (io.BytesIO(buf.getvalue()), "b.zip"), "apply": "1"},
                                content_type="multipart/form-data")
        self.assertEqual(resp.status_code, 200, resp.get_json())
        self.assertEqual(resp.get_json()["restored"]["prompts"], 1)
        self.assertEqual(self.file.read_text(), EXAMPLE)

    def test_restore_skips_invalid_prompts_xml(self):
        self._auth()
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as out:
            out.writestr("prompts.xml", "<prompts><x/></prompts>")
            out.writestr("aliases.json", '{"a": "b"}')
        resp = self.client.post("/api/settings-restore",
                                data={"file": (io.BytesIO(buf.getvalue()), "b.zip"), "apply": "1"},
                                content_type="multipart/form-data")
        self.assertEqual(resp.status_code, 200)
        self.assertNotIn("prompts", resp.get_json()["restored"])
        self.assertFalse(self.file.exists())


if __name__ == "__main__":
    unittest.main()
