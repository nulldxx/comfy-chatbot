# ADR: local LLMs run in Basalt, not ComfyUI

> The GPU switching described here is superseded by `ADR/engines-side-by-side.md`: both engines
> stay running and unload their models instead.

## Context

`/llm`, `/llm-chat` and the local side of `/sequence`, `/video-sequence` and `/video-story` ran
a GGUF model inside ComfyUI, through an `llm/` workflow and the `LocalGGUFGenerate` node.
[Basalt](https://github.com/jesdga95/basalt) serves better-optimised models over the OpenAI
API, and ComfyTray can start and stop it. It needs the whole GPU, so ComfyTray stops ComfyUI
(and Ollama) when it starts Basalt, and stops Basalt when it starts ComfyUI.

## Decision

- **Basalt replaces the ComfyUI route.** The `llm` workflow kind, `/llm-workflow` and the
  pipeline's LLM fields are gone. Grok stays, for sequences and stories only
  (since deprecated: `ADR/deprecate-grok.md`).
- **It is found on the ComfyUI server's host**, at `BASALT_PORT` (8080), as the tray is.
- **The GPU is switched automatically** (`gpu_engine.py`), under one lock per host:
  - an LLM request starts Basalt if it isn't answering. It is refused if ComfyUI has anything
    queued, or if the app has another unfinished ComfyUI job on that host. A run paused on a
    failed shot counts, since its next stage needs ComfyUI;
  - a ComfyUI job starts ComfyUI if it isn't answering *and* the tray says Basalt is running.
    It waits for LLM requests in flight first. A ComfyUI that is down for another reason fails
    the job as before.
- **Only hosts in the server catalogue are switched**, the rule `/api/server-power` already had,
  because a tray starts processes for anyone who asks.
- **Opening the picker never starts Basalt.** The models last seen are kept per host in
  `COMFY_WORKFLOW_DIR/.basalt-models.json` and listed with a *Start Basalt* button.
- **Requests stream**, though the answer is shown whole. Basalt sends a keep-alive every 10s
  while a model loads, so a stream can be cancelled and a dead connection noticed.
- **`max_tokens` is 0, meaning all the context left.** The generators' limits are set for Grok,
  and thinking would use them up before the JSON was finished.
- **A conversation too long for the context loses its oldest turns**, as the old node did. That
  includes one that fits but leaves room for only a stub of a reply.
- **Images are sent inline**, as Basalt won't fetch a URL for a remote client. The model needs
  `vision` in `basalt_config.json`; without it Basalt's own error is shown.

## Consequences

- Going from the LLM to images, or back, costs an engine start, plus the model load.
- A server without Basalt has no local LLM.
- A chat saved with a GGUF model picked gets "Basalt has no model called …" until it is re-picked.
- `/llm-chat` with no system prompt has none; there is no workflow to supply one.
- Starting Basalt also stops Ollama, which the app doesn't check for work.
- Old macros with an `/llm-workflow` step report an unknown command.
- Another machine reaching Basalt needs a firewall rule on the GPU host. ComfyTray's About box
  gives the command.

- Measured on mordor: 21s from a stopped Basalt to an answer, about 0.5s once it is loaded, and
  22-45s to have ComfyUI back.

## Not covered

Showing the answer or the thinking as it is written, reasoning effort, sampling settings, tools,
and picking a Basalt host separate from the ComfyUI one.
