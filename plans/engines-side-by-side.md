# Keep ComfyUI and Basalt both running; hand over VRAM by unloading models

## Context

`/llm` stops ComfyUI and starts Basalt, and the next image does the reverse. Each switch costs a
process start (22-45s for ComfyUI) on top of the model load. The stopping is done by ComfyTray
(`StartComfy`/`StartBasalt` in `MainWindow.xaml.cs`); the app (`gpu_engine.py`) triggers it.

Both engines can release their models while staying up:

- **ComfyUI**: `POST /free` (already `ComfyServer.free_memory()`). It returns at once and the
  unload happens later on ComfyUI's worker thread, so we must wait for it.
- **Basalt** (v0.11.0 source): `POST /v1/unload {"model": …}`. It ends the engine process and
  answers when done, or 409 if a request is running. The next request reloads the model. It works
  from another machine without a key.

Outcome: both processes stay up, only one has models loaded, and switching costs just the model load.
Changes are needed in **both repos**, because the tray would otherwise still stop the other engine.

Found on mordor (16 GB card): ComfyUI uses DynamicVRAM, so torch reports 96 MB while 14.9 GB is in
use. The wait must use `vram_free` from `/system_stats`, never the `torch_*` figures.

## Step 0: measure on mordor first (changes engine state, so do it when it is idle)

Everything rests on ComfyUI giving back enough of the card. After a render, `POST /free` and record:

1. `vram_free` over time: how much returns, and how long it takes. This sets the two constants below.
2. With the new tray (or Basalt started by hand), whether `gemma4-heretic` loads beside an emptied
   ComfyUI, and its speed compared with having the card to itself.
3. `vram_free` after `/v1/unload`, and how long a probe of a closed port 8080 takes.

If Basalt won't load beside an idle ComfyUI, stop and report back rather than build the rest.

## comfy-chatbot

**`basalt.py`**
- `state(host)`: `loaded`, `loading`, `idle` or `None` (down), from `/health`. `is_up` uses it.
- `unload(host)`: unload every loaded model listed by `/v1/models`. Returns False while busy or loading.

**`gpu_engine.py`** (same per-host lock, request count and catalogue-only rule)
- `_ensure_basalt`:
  1. Basalt's model is loaded or loading: use it, as now.
  2. Otherwise `_refuse_if_comfy_works` (unchanged). It now also applies when Basalt is up but
     idle, since ComfyUI may be rendering beside it.
  3. `_free_comfy`: `free_memory()`, then poll `vram_free` until enough of the card is free.
  4. Start Basalt only if it is down. This order matters: Basalt loads a model as it starts, and
     exits if that fails.
- `ensure_comfy`: if Basalt is up, wait for LLM requests in flight, then unload it, retrying while
  busy. Then start ComfyUI if it is down and Basalt is running, as now.
- **Fallback:** if an engine doesn't release its memory in time, stop it through the tray, which is
  today's behaviour. Re-check ComfyUI's queue immediately before stopping it. With no tray, carry on.
- `start_basalt` / `request_basalt` (the Start button) go through the same free-then-start path.
- An up Basalt on a host outside the catalogue is still used as it is, with nothing freed.

**`config.py`**: `ENGINE_UNLOAD_TIMEOUT` (about 20s) and `GPU_FREE_FRACTION` (about 0.85), both set
from step 0 and overridable by environment variable.

**Wording**: "stops ComfyUI" and similar in `commands/llm.js` (button, `/llm` notes, comment),
`commands/server_status_grid.js` (button titles), `routes/servers.py` and `server_status.py`.

**Tests**: rework the simulated host in `tests/test_gpu_engine.py` so both engines can be up with
separate "loaded" flags. Cover: neither is stopped in the normal case; Basalt starts only after VRAM
is free; a working ComfyUI is refused even when Basalt is up and idle; ComfyUI waits for the LLM and
then unloads it; the fallback stop, and no fallback if work has arrived; cancel ends each wait. Add
`state`/`unload` tests to `tests/test_basalt.py`.

**Docs**: commit the plan to `plans/`, then write `ADR/engines-side-by-side.md`, add a superseded
note to `ADR/basalt-llm.md`, and update CLAUDE.md's "Local LLMs" and "Server status" sections.

## comfy-tray

- `StartBasalt`: no longer calls `StopComfy()`. It asks a running ComfyUI to free its models and
  waits up to about 10s for `vram_free`, stopping it only if that fails. After the app's own request
  the memory is already free, so this returns at once.
- `StartComfy` / `RestartComfy`: no longer call `_basalt.Stop()`. New `BasaltManager.Unload()` does a
  best-effort `/v1/unload`; a busy Basalt is left to finish.
- **Ollama is unchanged**: it and Basalt still stop each other.
- `SessionYield.Started`: only Ollama and Basalt conflict, so the logon watch restores both ComfyUI
  and Basalt.
- `TrayStatus.IconFor`: with both up, show B only while Basalt has a model loaded or loading,
  otherwise C. The tooltip names both.
- Put reply parsing (`/system_stats`) in a portable file so it can be tested off Windows. Update
  `SessionYieldTests`, `TrayStatusTests`, the text in `ApiRoutes.cs`, and CLAUDE.md.

## Behaviour to know about

- An idle ComfyUI keeps some VRAM and RAM, so Basalt gets slightly less than it does today.
- Work queued from **ComfyUI's own web page** doesn't go through the app, so it can collide with a
  loaded LLM until Basalt's 5-minute idle unload. Today ComfyUI would simply be down.
- A server's *Auto-purge* setting doesn't stop an LLM request from unloading ComfyUI's models.

## Verification

1. `./scripts/lint`, `python -m pytest tests/`, `npm run test:js`; `dotnet test` for the tray
   (`~/.dotnet/dotnet` on this machine).
2. On mordor with the new tray, run image → `/llm` → image → `/llm-chat` → `/sequence`. After each,
   check the tray's `/api/status` and `/api/basalt/status`: both `pid`s must stay the same.
3. `/llm` during a render is refused; an image requested during an LLM answer waits, then runs.
4. Compare switch times with today's (21s to an LLM answer, 22-45s to get ComfyUI back).

## Rollout

Either half is safe alone: with the old tray, the app frees memory and the tray still swaps engines.
Install the tray release on mordor, then deploy the app with `push-to-portainer`, confirming before
the Portainer step.

Separate quick win: Basalt loads `qwen4` at start-up and then swaps to `gemma4-heretic`. Listing the
default model first in mordor's `basalt_config.json` should avoid that wasted load.
