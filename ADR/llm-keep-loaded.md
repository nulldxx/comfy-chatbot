# ADR: keep the local LLM loaded between requests

> Superseded by `ADR/basalt-llm.md`: the LLM no longer runs in ComfyUI. Basalt unloads its own
> model when idle.

## Context

Every `/llm` or local sequence request reloaded its model. The template's
`LocalGGUFGenerate` node had `keep_loaded: false`, so it killed its `llama-server` after
each answer. Turning that on alone would have left the server holding the VRAM through
image runs, `/purge` and auto-purge, because ComfyUI doesn't know the process exists.

## Decision

- **The node gives up the GPU; the app has no code for this.** The node
  (`custom_nodes/local-gguf-llm` on the ComfyUI host; source in the private repo
  `nulldxx/local-gguf-llm`) wraps two ComfyUI
  functions so that each stops the server first:
  - `load_models_gpu`: another model is about to load, whoever submitted the run;
  - `unload_all_models`: `/free`, which `/purge` and auto-purge call.
- **Not `free_memory`**, which may also be called for housekeeping.
- **The template sets `keep_loaded: true`.** The node already swaps servers when the model
  or context size changes, and stops on an error or a cancel.
- **An idle LLM is purged like any other model**, after `AUTO_PURGE_SECONDS`, unless
  auto-purge is off for that server.

## Consequences

- On mordor, a repeat request took 0.5s instead of 15s. An image straight after an LLM
  request took about as long as a cold one (14s against 13s).
- Every ComfyUI host that runs such a template needs the updated node. With the old one, a
  kept LLM holds the VRAM through image runs.
- A `/sequence` that renders images still reloads the LLM next time.
- A custom node that loads models without `load_models_gpu` doesn't trigger the unload.
