# Plan: keep the local LLM loaded until something else needs the GPU

## Context

`/llm`, and `/sequence`, `/video-sequence` and `/video-story` with a local model, reload the
LLM for every request. The app isn't unloading it. The template's `LocalGGUFGenerate` node has
`keep_loaded: false`, so it kills its `llama-server` after each answer.

Setting it to `true` isn't enough. I read the node's source on mordor (one file,
`custom_nodes/local-gguf-llm/__init__.py`): once kept, the server stops only if the LLM model or
context size changes, a run fails or is cancelled, or ComfyUI exits. ComfyUI doesn't know about
it, so image and video runs, `/purge` and the 5-minute auto-purge would all leave it holding the
VRAM.

So the node has to give up the GPU when asked, and the template has to ask it to stay loaded.
**The app's code doesn't change**, and no release or Portainer redeploy is needed.

## Resulting behaviour

| What happens next | LLM |
|---|---|
| Another request to the same model (`/llm` or a sequence) | stays loaded |
| A different LLM | swapped (the node already does this) |
| An image, video, upscale or face-detail run, including from the ComfyUI editor | unloaded just before that model loads |
| 5 idle minutes with auto-purge ticked, or `/purge` | unloaded |
| The LLM request is cancelled or fails | unloaded, as now |

## 1. The node (mordor)

In `__init__.py`, after the `Server` class, wrap two ComfyUI functions so that each stops the
server first and then runs as normal:

- `mm.load_models_gpu`: what ComfyUI's samplers, VAEs and text encoders load through.
- `mm.unload_all_models`: what `/free` calls, so `/purge` and auto-purge work.

```python
def _stop_before(name):
    original = getattr(mm, name)

    @functools.wraps(original)
    def wrapper(*args, **kwargs):
        Server.stop()  # returns at once if nothing is running
        return original(*args, **kwargs)
    setattr(mm, name, wrapper)
```

- Not `mm.free_memory`: ComfyUI may also call it for housekeeping, which could unload the LLM
  for no reason.
- `Server.stop()` waits for the process to exit, so the next model sees the freed VRAM.
- Checked on mordor's ComfyUI 0.46.2: no module imports these by name, which would bypass the
  wrapper, and its "hook breaker" only restores `cast_to`.
- Update the `keep_loaded` tooltip, which says to turn it off when generating images.

Copy the current file to this machine as a backup, edit and test a copy, then `scp` it over.
**ComfyUI on mordor must be restarted**; I'll ask you first.

## 2. The template (moria)

In `~/comfy-workflows/llm/llm_qwen4_local.json`, set `"keep_loaded": true`. This is the prod
server, so I'll ask before touching it. It goes in **after** the node is live, or image runs would
compete with the LLM for VRAM.

If you run `/llm` on other ComfyUI servers, their copy of the node needs the same update first.

## 3. Docs (this repo)

- Commit this plan as `plans/llm-keep-loaded.md`, then rewrite it as `ADR/llm-keep-loaded.md`.
- `CLAUDE.md`, "LLM replies": `keep_loaded` is on, and it relies on the node's two hooks.
- `.claude/skills/adapt-workflow/SKILL.md`: the same note for new `llm/` templates.

## Verification

1. **Off mordor**: load the edited node with a stubbed `comfy` and a dummy process as the server.
   Check that both wrapped functions stop it, pass arguments and results through, and do nothing
   when no server is running.
2. **Live on mordor**, watching the `llama-server` process and `nvidia-smi` over ssh:
   - `/llm` twice: same process ID, and the second answer starts without a load.
   - `/sequence` with the same model: its LLM step reuses that process, which is gone once the
     first image starts. Compare the image's time with a normal run.
   - `/sequence-llm` to another model, then `/llm`: one process, with a new ID.
   - `/llm` then `/purge`: process gone and VRAM freed. Then `/llm` and 5 idle minutes: the same.
3. `./scripts/lint` before committing the docs.

mordor's ComfyUI timed out on my last check, after answering earlier, so I'll confirm it's up
and its queue is empty first.

## Limits

- `/sequence` with images still reloads the LLM on the next `/sequence`, since the images needed
  the GPU in between.
- Custom nodes that load models without going through ComfyUI (possibly the TTS, Florence or face
  detector nodes) won't trigger the unload by themselves.

## Undo

Set `keep_loaded` back to `false`. The node change does nothing without it.
