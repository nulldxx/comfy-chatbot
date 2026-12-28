"""Which engine has the GPU: ComfyUI or Basalt. See ADR/engines-side-by-side.md.

Both stay running, but only one has models loaded. The rules here are

* an LLM request unloads ComfyUI's models, unless ComfyUI has work, which is never interrupted;
* an image or video job unloads Basalt's, once the LLM requests in flight have finished;
* an engine that is down is started, and one that won't unload is stopped, through ComfyTray.

Only hosts in the server catalogue are switched, since a tray starts processes for anyone
who asks. Everything happens under one lock per host, so two switches can't interleave.
"""

import logging
import threading
import time
from contextlib import contextmanager

import requests

from comfy_chatbot import basalt, catalogue, config, server_status
from comfy_chatbot.ComfyServer import ComfyServer, JobCancelled

log = logging.getLogger("comfy_chatbot.app")

POLL_SECONDS = 1.0


class EngineError(Exception):
    """The engine a job needs can't be had."""


class EngineBusy(EngineError):
    """The other engine is working, so it isn't stopped."""


class _Host:
    def __init__(self):
        self.switch = threading.Lock()      # held while deciding on, and making, a switch
        self.requests = 0                   # LLM requests in flight, guarded by _hosts_lock


_hosts: dict = {}
_hosts_lock = threading.Lock()


def _host(name):
    with _hosts_lock:
        return _hosts.setdefault(name, _Host())


def host_of(address):
    return address.rpartition(":")[0] or address


def _comfy_address(host):
    """The catalogue's ComfyUI address for a host, or None for a host it doesn't name."""
    return next((f"{host}:{e.get('port')}" for e in catalogue.server_catalogue_with_default()
                 if e.get("host") == host), None)


def _pause(cancel_event):
    if cancel_event.wait(POLL_SECONDS):
        raise JobCancelled()


@contextmanager
def _switching(state, cancel_event):
    while not state.switch.acquire(timeout=POLL_SECONDS):
        if cancel_event.is_set():
            raise JobCancelled()
    try:
        yield
    finally:
        state.switch.release()


def _wait_until(ready, timeout, cancel_event):
    deadline = time.monotonic() + timeout
    while not ready():
        if time.monotonic() > deadline:
            return False
        _pause(cancel_event)
    return True


def _start(host, engine):
    try:
        return server_status.tray_power(host, "start", engine=engine)
    except server_status.TrayError as e:
        raise EngineError(str(e)) from e


def _stop(host, engine):
    """The last resort for an engine that won't unload. Without a tray, carry on: the other
    engine may still fit, and says so itself if it doesn't."""
    log.warning("%s on %s didn't free the GPU in time, so it is being stopped", engine, host)
    try:
        server_status.tray_power(host, "stop", engine=engine)
    except server_status.TrayError as e:
        log.warning("Could not stop %s on %s: %s", engine, host, e)


# ---------------------------------------------------------------------------
# Basalt
# ---------------------------------------------------------------------------

def _refuse_if_comfy_works(host, address, other_job):
    """Raise EngineBusy if taking the GPU from ComfyUI could disturb anybody's work."""
    job = other_job(host)
    if job:
        raise EngineBusy(f"The GPU on {host} is busy with “{job}”. Try the LLM again when it "
                         "has finished.")
    try:
        response = requests.get(f"http://{address}/queue", timeout=config.SERVER_PROBE_TIMEOUT)
        response.raise_for_status()
        queue = response.json()
        busy = bool(queue.get("queue_running") or queue.get("queue_pending"))
    except (requests.exceptions.RequestException, ValueError, AttributeError) as e:
        # Down is fine. Up but not answering may be a render hogging the process.
        if server_status.probe_tray(host)["running"]:
            raise EngineBusy(f"ComfyUI on {host} is running but not answering, so it may be "
                             "busy. Try the LLM again shortly.") from e
        return
    if busy:
        raise EngineBusy(f"ComfyUI on {host} is working through its queue. Try the LLM again "
                         "when it has finished.")


def _comfy_is_unloaded(address):
    """Whether enough of the card is free. torch's own figures miss ComfyUI's DynamicVRAM."""
    try:
        response = requests.get(f"http://{address}/system_stats",
                                timeout=config.SERVER_PROBE_TIMEOUT)
        response.raise_for_status()
        device = response.json()["devices"][0]
        return device["vram_free"] >= config.GPU_FREE_FRACTION * device["vram_total"]
    except (requests.exceptions.RequestException, ValueError, LookupError, TypeError):
        return False


def _free_comfy(host, address, other_job, cancel_event, emit):
    """Take the GPU from ComfyUI: refuse if it has work, else unload its models."""
    _refuse_if_comfy_works(host, address, other_job)
    if not server_status.probe_comfy(address)["reachable"] or _comfy_is_unloaded(address):
        return
    emit(f"Unloading ComfyUI's models on {host}…")
    try:
        ComfyServer(address).free_memory()          # returns before the models have gone
        if _wait_until(lambda: _comfy_is_unloaded(address), config.ENGINE_UNLOAD_TIMEOUT,
                       cancel_event):
            return
    except (requests.exceptions.RequestException, RuntimeError) as e:
        log.warning("Could not unload ComfyUI's models on %s: %s", host, e)
    _refuse_if_comfy_works(host, address, other_job)        # work may have arrived meanwhile
    _stop(host, "comfy")


def _start_basalt(host, other_job, cancel_event, emit):
    """Ask the tray to start Basalt, and return its status without waiting. The GPU is freed
    first: Basalt loads a model as it starts, and exits if that fails.

    ``other_job(host)`` names an unfinished image or video job there, or returns None.
    """
    address = _comfy_address(host)
    if address is None:
        raise EngineError(f"{host} isn't one of the app's servers, so Basalt can't be started there")
    _free_comfy(host, address, other_job, cancel_event, emit)
    emit(f"Starting Basalt on {host}…")
    return _start(host, "basalt")


def request_basalt(host, other_job):
    """_start_basalt for a button press: refuses, rather than waits, during a switch."""
    state = _host(host)
    if not state.switch.acquire(blocking=False):
        raise EngineBusy(f"{host} is already switching engines. Try again shortly.")
    try:
        return _start_basalt(host, other_job, threading.Event(), lambda _message: None)
    finally:
        state.switch.release()


def _ensure_basalt(host, other_job, cancel_event, emit):
    state = basalt.state(host)
    if state in ("loaded", "loading"):
        return                          # it has the GPU; a ComfyUI job would have unloaded it
    if state == "idle":                 # the request itself makes it load a model
        address = _comfy_address(host)
        if address is not None:
            _free_comfy(host, address, other_job, cancel_event, emit)
        return
    _start_basalt(host, other_job, cancel_event, emit)
    if _wait_until(lambda: basalt.is_up(host), config.BASALT_START_TIMEOUT, cancel_event):
        return
    if server_status.probe_tray(host, engine="basalt")["running"]:
        raise EngineError(
            f"Basalt is running on {host} but can't be reached on port {config.BASALT_PORT}. "
            "Its firewall may need a rule: ComfyTray's About box gives the command.")
    raise EngineError(f"Basalt stopped while starting on {host}. ComfyTray's Logs window says why.")


@contextmanager
def llm_session(host, other_job, cancel_event, emit):
    """Hold the GPU on ``host`` for Basalt for the length of one LLM request, starting it if
    need be."""
    state = _host(host)
    with _switching(state, cancel_event):
        _ensure_basalt(host, other_job, cancel_event, emit)
        with _hosts_lock:
            state.requests += 1
    try:
        yield
    finally:
        with _hosts_lock:
            state.requests -= 1


# ---------------------------------------------------------------------------
# ComfyUI
# ---------------------------------------------------------------------------

def ensure_comfy(address, cancel_event, emit):
    """Take the GPU back from Basalt before a ComfyUI job.

    ComfyUI is started only if it is down while Basalt is running, which is how an older
    ComfyTray, or a ComfyUI that wouldn't unload, leaves things. If it is down for any other
    reason the job fails with its own error.
    """
    host = host_of(address)
    if _comfy_address(host) is None:
        return
    state = _host(host)
    with _switching(state, cancel_event):
        if state.requests:
            emit("Waiting for the LLM to finish…")
            while state.requests:
                _pause(cancel_event)
        comfy_up = server_status.probe_comfy(address)["reachable"]
        # The tray is asked first because it answers at once: Windows drops packets to a closed
        # port, so asking a stopped Basalt itself would cost every job the probe's timeout.
        tray = server_status.probe_tray(host, engine="basalt")
        start = not comfy_up and tray["running"]
        if not comfy_up and not start:
            return
        if (tray["running"] or not tray["reachable"]) \
                and basalt.state(host) in ("loaded", "loading"):
            emit(f"Unloading the LLM on {host}…")
            if not _wait_until(lambda: basalt.unload(host), config.ENGINE_UNLOAD_TIMEOUT,
                               cancel_event):
                _stop(host, "basalt")
        if not start:
            return
        emit(f"Starting ComfyUI on {host}…")
        _start(host, "comfy")
        if not _wait_until(lambda: server_status.probe_comfy(address)["reachable"],
                           config.COMFY_START_TIMEOUT, cancel_event):
            raise EngineError(f"ComfyUI on {address} didn't come up within "
                              f"{config.COMFY_START_TIMEOUT:g}s")
