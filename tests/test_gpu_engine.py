"""Tests for gpu_engine.py: who gets the GPU, and what is never interrupted."""

import threading
import unittest
from unittest.mock import MagicMock, patch

import requests

from comfy_chatbot import basalt, catalogue, config, gpu_engine, server_status
from comfy_chatbot.ComfyServer import ComfyServer, JobCancelled


class GpuEngineTests(unittest.TestCase):
    """A simulated host. ``did`` lists what was asked of the engines and the tray, in order."""

    def setUp(self):
        self.up = {"comfy": True, "basalt": True}
        self.loaded = {"comfy": False, "basalt": False}
        self.unloads = {"comfy": True, "basalt": True}      # whether asking works
        self.queue = {"queue_running": [], "queue_pending": []}
        self.tray = True
        self.old_tray = False                               # starting one stops the other
        self.did, self.said = [], []
        self.comes_up = True
        self.cancel = threading.Event()

        def power(_host, action, engine="comfy"):
            self.did.append(f"{action} {engine}")
            if action == "start":
                if self.old_tray:
                    self.up = dict.fromkeys(self.up, False)
                if engine == "basalt":
                    self.assertFalse(self.up["comfy"] and self.loaded["comfy"], "no room to load")
            else:
                self.loaded[engine] = False
            self.up[engine] = action == "start"
            return {"running": self.up[engine]}

        def unload(engine):
            self.did.append(f"unload {engine}")
            if self.unloads[engine]:
                self.loaded[engine] = False
            return self.unloads[engine]

        def get(url, **_kwargs):
            if not self.up["comfy"]:
                raise requests.exceptions.ConnectionError("down")
            if url.endswith("/system_stats"):
                body = {"devices": [{"vram_total": 16, "vram_free": 2 if self.loaded["comfy"] else 15,
                                     "torch_vram_total": 0}]}
            elif self.queue is None:
                raise requests.exceptions.ReadTimeout("slow")
            else:
                body = self.queue
            return MagicMock(json=lambda: body)

        def state(_host):
            if not (self.up["basalt"] and self.comes_up):
                return None
            return "loaded" if self.loaded["basalt"] else "idle"

        for p in (
                patch.object(gpu_engine, "_hosts", {}),
                patch.object(gpu_engine, "POLL_SECONDS", 0.01),
                patch.object(config, "BASALT_START_TIMEOUT", 0.05),
                patch.object(config, "COMFY_START_TIMEOUT", 0.05),
                patch.object(config, "ENGINE_UNLOAD_TIMEOUT", 0.05),
                patch.object(catalogue, "server_catalogue_with_default",
                             return_value=[{"host": "box", "port": 8000}]),
                patch.object(basalt, "state", state),
                patch.object(basalt, "unload", lambda _h: unload("basalt")),
                patch.object(ComfyServer, "free_memory", lambda _self: unload("comfy")),
                patch.object(server_status, "probe_comfy",
                             lambda _a: {"reachable": self.up["comfy"] and self.comes_up}),
                patch.object(server_status, "probe_tray",
                             lambda _h, engine="comfy": {
                                 "reachable": self.tray, "running": self.tray and self.up[engine]}),
                patch.object(server_status, "tray_power", side_effect=power),
                patch.object(gpu_engine.requests, "get", get)):
            p.start()
            self.addCleanup(p.stop)

    def _session(self, host="box", job=None):
        return gpu_engine.llm_session(host, lambda _h: job, self.cancel, self.said.append)

    def _comfy(self, address="box:8000"):
        gpu_engine.ensure_comfy(address, self.cancel, self.said.append)

    # -- the LLM takes the GPU ------------------------------------------------

    def test_an_llm_request_unloads_comfyui_and_stops_nothing(self):
        self.loaded["comfy"] = True
        with self._session():
            pass
        self.assertEqual(self.did, ["unload comfy"])
        self.assertEqual(self.up, {"comfy": True, "basalt": True})

    def test_basalt_is_started_only_once_there_is_room(self):
        self.up["basalt"], self.loaded["comfy"] = False, True
        with self._session(), self._session():
            pass
        self.assertEqual(self.did, ["unload comfy", "start basalt"])

    def test_an_unloaded_or_absent_comfyui_is_left_alone(self):
        for self.up["comfy"] in (True, False):
            with self._session():
                pass
        self.assertEqual(self.did, [])

    def test_a_working_comfyui_is_never_disturbed(self):
        cases = [({"queue_running": [1], "queue_pending": []}, None, "queue"),
                 ({"queue_running": [], "queue_pending": [1]}, None, "queue"),
                 (None, None, "not answering"),
                 (self.queue, "a cat", "a cat")]
        self.loaded["comfy"] = True
        for self.up["basalt"] in (True, False):
            for self.queue, job, message in cases:
                with self.assertRaisesRegex(gpu_engine.EngineBusy, message), self._session(job=job):
                    self.fail("got the GPU")
        self.assertEqual(self.did, [])

    def test_a_loaded_basalt_is_used_whatever_jobs_there_are(self):
        self.loaded["basalt"] = True
        with self._session(job="waiting for the GPU"):
            pass
        self.assertEqual(self.did, [])

    def test_a_comfyui_that_wont_unload_is_stopped(self):
        self.loaded["comfy"], self.unloads["comfy"] = True, False
        with self._session():
            pass
        self.assertEqual(self.did, ["unload comfy", "stop comfy"])

    def test_a_comfyui_given_work_meanwhile_is_not_stopped(self):
        self.loaded["comfy"] = True

        def free(_self):
            self.queue = {"queue_running": [1], "queue_pending": []}
        with patch.object(ComfyServer, "free_memory", free), \
                self.assertRaises(gpu_engine.EngineBusy), self._session():
            self.fail("got the GPU")
        self.assertEqual(self.did, [])

    def test_only_catalogue_hosts_are_switched(self):
        self.loaded = {"comfy": True, "basalt": True}
        self._comfy("evil:8000")
        self.loaded["basalt"] = False
        with self._session("evil"):
            pass
        self.up["basalt"] = False
        with self.assertRaisesRegex(gpu_engine.EngineError, "isn't one of"), self._session("evil"):
            self.fail("started")
        self.assertEqual(self.did, [])

    def test_basalt_up_but_unreachable_suggests_the_firewall(self):
        self.comes_up = False
        with self.assertRaisesRegex(gpu_engine.EngineError, "firewall"), self._session():
            self.fail("reached")

    def test_a_failed_launch_carries_the_trays_reason(self):
        self.up["basalt"] = False
        with patch.object(server_status, "tray_power",
                          side_effect=server_status.TrayError("not found")), \
                self.assertRaisesRegex(gpu_engine.EngineError, "not found"), self._session():
            self.fail("started")

    # -- ComfyUI takes it back ------------------------------------------------

    def test_a_comfyui_job_unloads_the_llm_and_stops_nothing(self):
        self.loaded["basalt"] = True
        self._comfy()
        self._comfy()
        self.assertEqual(self.did, ["unload basalt"])

    def test_a_basalt_that_wont_unload_is_stopped(self):
        self.loaded["basalt"], self.unloads["basalt"] = True, False
        self._comfy()
        self.assertEqual(self.did[-1], "stop basalt")
        self.assertTrue(self.up["comfy"])

    def test_a_stopped_basalt_is_not_probed_itself(self):
        self.up["basalt"] = False
        with patch.object(basalt, "state", side_effect=AssertionError("slow")):
            self._comfy()

    def test_no_tray_to_stop_it_with_is_not_an_error(self):
        self.tray = False
        self.loaded["basalt"], self.unloads["basalt"] = True, False
        with patch.object(server_status, "tray_power", side_effect=server_status.TrayError("none")):
            self._comfy()

    def test_comfyui_is_started_only_if_basalt_runs_without_it(self):
        for basalt_up, want in ((False, []), (True, ["start comfy"])):
            self.up = {"comfy": False, "basalt": basalt_up}
            self.did.clear()
            self._comfy()
            self.assertEqual(self.did, want)

    def test_an_older_tray_that_swaps_engines_still_works(self):
        self.old_tray, self.up["basalt"], self.loaded["comfy"] = True, False, True
        with self._session():
            self.loaded["basalt"] = True
        self._comfy()
        self.assertEqual(self.did, ["unload comfy", "start basalt", "unload basalt", "start comfy"])
        self.assertTrue(self.up["comfy"])

    def test_comfyui_that_never_comes_up_is_an_error(self):
        self.up["comfy"], self.comes_up = False, False
        with self.assertRaisesRegex(gpu_engine.EngineError, "didn't come up"):
            self._comfy()

    def test_comfyui_waits_for_the_llm_to_finish(self):
        self.loaded["basalt"] = True
        waiting = threading.Event()
        job = threading.Thread(target=gpu_engine.ensure_comfy, args=(
            "box:8000", self.cancel, lambda _m: waiting.set()))
        with self._session():
            job.start()
            self.assertTrue(waiting.wait(5))
            self.assertEqual(self.did, [])
            # A press of Start Basalt meanwhile is refused, not queued.
            with self.assertRaises(gpu_engine.EngineBusy):
                gpu_engine.request_basalt("box", lambda _h: None)
        job.join(5)
        self.assertEqual(self.did, ["unload basalt"])

    def test_cancel_ends_every_wait(self):
        self.cancel.set()
        self.loaded = {"comfy": True, "basalt": False}
        self.unloads = {"comfy": False, "basalt": False}
        with self.assertRaises(JobCancelled), self._session():
            self.fail("got the GPU")
        self.loaded = {"comfy": False, "basalt": True}
        with self.assertRaises(JobCancelled):
            self._comfy()
        self.up["comfy"] = False
        with self.assertRaises(JobCancelled):
            self._comfy()
        self.assertFalse([d for d in self.did if d.startswith("stop")])
        gpu_engine._host("box").switch.acquire()
        with self.assertRaises(JobCancelled):
            self._comfy()


if __name__ == "__main__":
    unittest.main()
