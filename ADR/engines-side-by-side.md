# ADR: ComfyUI and Basalt both stay running

Supersedes the GPU switching in `ADR/basalt-llm.md`.

## Context

`/llm` stopped ComfyUI and started Basalt, and the next image did the reverse. Each switch paid
for a process start as well as a model load. Both engines can unload their models while staying up.

## Decision

- **Only models move; processes stay.** An engine that is down is started as before.
- **An LLM request** uses Basalt as it is if a model is loaded or loading. Otherwise it is refused
  if ComfyUI has work, as before, and else `POST /free` unloads ComfyUI.
- **A ComfyUI job** waits for LLM requests in flight, then unloads Basalt (`POST /v1/unload` for each
  loaded model, retried while Basalt answers 409).
- **ComfyUI is unloaded when `vram_free` reaches `GPU_FREE_FRACTION` (0.8) of the card.** `/free`
  answers before doing the work. The `torch_*` figures in `/system_stats` can't be used: DynamicVRAM
  models don't show in them (0.1 GiB reported with 13 GiB in use).
- **Basalt is started only after that**, because it loads a model as it starts and exits if that fails.
- **The fallback is the old behaviour.** An engine that hasn't unloaded in `ENGINE_UNLOAD_TIMEOUT`
  (20s) is stopped through the tray. ComfyUI's queue is checked again first.
- **The tray is asked whether Basalt runs before Basalt is.** Windows drops packets to a closed port,
  so probing a stopped Basalt would cost every image the 2.5s probe timeout. The tray takes 10ms.
- **ComfyTray no longer stops one to start the other.** It has the other unload, for starts from its
  own menu. Ollama and Basalt still stop each other.

## Measured on mordor (RTX 5060 Ti, 16 GB)

| | |
|---|---|
| ComfyUI unloads after a render | 1.3s, leaving 14.7 of 15.9 GiB free |
| Basalt unloads | 0.9s |
| 400-token answer including the model load, beside ComfyUI / alone | 10.6s / 10.8s |
| Generation speed, beside ComfyUI / alone | 125 / 127 tokens/s |

## Consequences

- **Deploy this app before the matching ComfyTray.** This app works with either tray. An older app
  with the new tray would find both engines up and unload neither.
- Work queued from ComfyUI's own page bypasses the app, so it can collide with a loaded LLM until
  Basalt's idle unload (5 minutes).
- A server's auto-purge setting doesn't stop an LLM request from unloading ComfyUI.
- Starting Basalt still loads the first model in `basalt_config.json`, then swaps if another was
  asked for.
