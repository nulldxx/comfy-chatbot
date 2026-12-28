"""Tests for gpu_engine.py: who gets the GPU, and what is never interrupted."""

import threading
import unittest
from unittest.mock import MagicMock, patch

import requests

from comfy_chatbot import basalt, catalogue, config, gpu_engine, server_status
from comfy_chatbot.ComfyServer import JobCancelled


class GpuEngineTests(unittest.TestCase):
    """A simulated host whose tray swaps engines as ComfyTray does."""

    def setUp(self):
        self.up = {"comfy": False, "basalt": False}
        self.queue = {"queue_running": [], "queue_pending": []}
        self.started, self.said = [], []
        self.comes_up = True
        self.cancel = threading.Event()

        def power(_host, action, engine="comfy"):
            self.assertEqual(action, "start")
            self.started.append(engine)
            self.up = {name: name == engine for name in self.up}
            return {"running": True}

        def queue(*_args, **_kwargs):
            if not self.up["comfy"]:
                raise requests.exceptions.ConnectionError("down")
            if self.queue is None:
                raise requests.exceptions.ReadTimeout("slow")
            return MagicMock(json=lambda: self.queue)

        for p in (
                patch.object(gpu_engine, "_hosts", {}),
                patch.object(gpu_engine, "POLL_SECONDS", 0.01),
                patch.object(config, "BASALT_START_TIMEOUT", 0.05),
                patch.object(config, "COMFY_START_TIMEOUT", 0.05),
                patch.object(catalogue, "server_catalogue_with_default",
                             return_value=[{"host": "box", "port": 8000}]),
                patch.object(basalt, "is_up", lambda _h: self.up["basalt"] and self.comes_up),
                patch.object(server_status, "probe_comfy",
                             lambda _a: {"reachable": self.up["comfy"] and self.comes_up}),
                patch.object(server_status, "probe_tray",
                             lambda _h, engine="comfy": {"running": self.up[engine]}),
                patch.object(server_status, "tray_power", side_effect=power),
                patch.object(gpu_engine.requests, "get", queue)):
            p.start()
            self.addCleanup(p.stop)

    def _session(self, host="box", job=None):
        return gpu_engine.llm_session(host, lambda _h: job, self.cancel, self.said.append)

    def _comfy(self, address="box:8000"):
        gpu_engine.ensure_comfy(address, self.cancel, self.said.append)

    def test_basalt_is_started_once(self):
        for comfy in (True, False):
            self.up = {"comfy": comfy, "basalt": False}
            self.started.clear()
            with self._session(), self._session():
                pass
            self.assertEqual(self.started, ["basalt"])
        self.assertIn("stops ComfyUI", self.said[0])

    def test_a_working_comfyui_is_never_stopped(self):
        self.up["comfy"] = True
        cases = [({"queue_running": [1], "queue_pending": []}, None, "queue"),
                 ({"queue_running": [], "queue_pending": [1]}, None, "queue"),
                 (None, None, "not answering"),
                 (self.queue, "a cat", "a cat")]
        for self.queue, job, message in cases:
            with self.assertRaisesRegex(gpu_engine.EngineBusy, message), self._session(job=job):
                self.fail("got the GPU")
        self.assertEqual(self.started, [])

    def test_a_running_basalt_is_used_whatever_jobs_there_are(self):
        self.up["basalt"] = True
        with self._session(job="waiting for the GPU"):
            pass
        self.assertEqual(self.started, [])

    def test_only_catalogue_hosts_are_switched(self):
        with self.assertRaisesRegex(gpu_engine.EngineError, "isn't one of"), self._session("evil"):
            self.fail("started")
        self.up["basalt"] = True
        self._comfy("evil:8000")
        self.assertEqual(self.started, [])

    def test_basalt_up_but_unreachable_suggests_the_firewall(self):
        self.comes_up = False
        with self.assertRaisesRegex(gpu_engine.EngineError, "firewall"), self._session():
            self.fail("reached")

    def test_a_failed_launch_carries_the_trays_reason(self):
        with patch.object(server_status, "tray_power",
                          side_effect=server_status.TrayError("not found")), \
                self.assertRaisesRegex(gpu_engine.EngineError, "not found"), self._session():
            self.fail("started")

    def test_comfyui_is_started_only_when_basalt_has_the_gpu(self):
        for up, want in (("comfy", []), (None, []), ("basalt", ["comfy"])):
            self.up = {name: name == up for name in self.up}
            self.started.clear()
            self._comfy()
            self.assertEqual(self.started, want)

    def test_comfyui_that_never_comes_up_is_an_error(self):
        self.up["basalt"], self.comes_up = True, False
        with self.assertRaisesRegex(gpu_engine.EngineError, "didn't come up"):
            self._comfy()

    def test_comfyui_waits_for_the_llm_to_finish(self):
        self.up["basalt"] = True
        waiting = threading.Event()
        job = threading.Thread(target=gpu_engine.ensure_comfy, args=(
            "box:8000", self.cancel, lambda _m: waiting.set()))
        with self._session():
            job.start()
            self.assertTrue(waiting.wait(5))
            self.assertEqual(self.started, [])
            # A press of Start Basalt meanwhile is refused, not queued.
            with self.assertRaises(gpu_engine.EngineBusy):
                gpu_engine.request_basalt("box", lambda _h: None)
        job.join(5)
        self.assertEqual(self.started, ["comfy"])

    def test_cancel_ends_every_wait(self):
        self.cancel.set()
        self.up["basalt"], self.comes_up = True, False
        with self.assertRaises(JobCancelled):
            self._comfy()
        self.up = {"comfy": False, "basalt": False}
        with self.assertRaises(JobCancelled), self._session():
            self.fail("got the GPU")
        gpu_engine._host("box").switch.acquire()
        with self.assertRaises(JobCancelled):
            self._comfy()


if __name__ == "__main__":
    unittest.main()
