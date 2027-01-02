# ComfyUI Chat

A self-hosted web chat interface for generating images with [ComfyUI](https://github.com/comfyanonymous/ComfyUI). Type a prompt, watch progress stream in real time, and see the generated image appear inline in the conversation.

## Screenshot

<img width="1412" height="1613" alt="image" src="https://github.com/user-attachments/assets/2227c42b-5471-41f7-85a5-7388e5a89697" />

## Features

- **Chat UI** — prompt history (↑/↓), LoRA chip shortcuts, lightbox image viewer
- **LoRA tags** — include `<lora:name:strength>` anywhere in a prompt
- **Live progress** — Server-Sent Events stream status updates while ComfyUI runs
- **LLM chats** — talk to a local model (Basalt) about text, pictures, videos and documents such as PDFs, in their own sidebar section with search across all chats, optional web search through your own SearXNG, answers from your earlier chats and your `/prompts` library (never in a chat that also has web access), optional Python for sums, data files and charts in a sealed-off container, pictures it writes the prompts for and you make with a click, and an editable memory of what you tell them
- **Slash commands** — `/help`, `/server`, `/server-add`, `/t2i-workflow`
- **Multi-server** — switch between ComfyUI instances at runtime; supports both Unix and Windows path conventions
- **Persistent output** — generated images saved to a configurable host directory

## Quick Start

The easiest way to run ComfyUI Chat is with the published image on Docker Hub ([nerwander/comfy-chatbot](https://hub.docker.com/r/nerwander/comfy-chatbot)).

1. **Download [`docker-compose.yml`](docker-compose.yml)** from this repo
2. **Edit it** — set `COMFY_SERVER` to your ComfyUI address and adjust the volume mounts
3. **Run it**

```bash
docker-compose up -d
```

4. Open **http://localhost:5000** — default login: `user` / `password`

To build from source instead, replace `image: nerwander/comfy-chatbot:latest` with `build: .` (or keep both — Docker Compose uses `build` when present and falls back to `image` for `docker pull`).

## Configuration

All settings are environment variables in `docker-compose.yml`:

| Variable | Default | Description |
|---|---|---|
| `COMFY_SERVER` | `192.168.1.135:8000` | ComfyUI server address (`host:port`) |
| `COMFY_SERVER_OS` | `unix` | Path style sent to server: `unix` or `windows` |
| `COMFY_WORKFLOW` | `z_image_turbo_api` | Default workflow template name |
| `COMFY_FACEDETAILER_WORKFLOW` | *(first found)* | Default face-detailer workflow (in `facedetailer/` subdir) used by `/face-detail` |
| `COMFY_VID_UPSCALER_WORKFLOW` | *(first found)* | Default video upscaler workflow (in `vid-upscaler/` subdir) used by `/video-upscale` |
| `COMFY_WORKFLOW_DIR` | `/app/workflows` | Directory of workflow `.json` templates |
| `COMFY_LORAS_FILE` | `/app/workflows/loras.json` | LoRA catalogue |
| `COMFY_OUTPUT_DIR` | `/app/output` | Where generated images are saved |
| `APP_USERNAME` | `user` | Login username |
| `APP_PASSWORD` | `password` | Login password |
| `SECRET_KEY` | *(change this)* | Flask session secret |
| `ARCHIVE_VOLUME` | *(empty)* | Host path to the volume for `/archive-*` |
| `ARCHIVE_SIZE` | `20G` | Size of the archive volume created on first archive (zuluCrypt-cli units) |
| `ARCHIVE_AGENT_SOCKET` | `/run/archive-agent.sock` | Unix socket of the host archive agent |
| `ARCHIVE_MOUNT_DIR` | `/app/archive` | Where the host mount appears inside the container |
| `OUTPUT_VOLUME` | *(empty)* | Host path to the **live-output** volume (blank = plain). Auto-created on first deploy |
| `OUTPUT_PASSWORD` | *(empty)* | Passphrase for the output volume (falls back to `SECRET_KEY`, so you can declare one secret) |
| `OUTPUT_SIZE` | `20G` | Size of the output volume created on first deploy (zuluCrypt-cli units) |
| `TZ` | `UTC` | Time zone, such as `Europe/London`. LLM chats are told today's date |
| `LLM_IMAGE_WORKFLOW` | *(empty)* | Workflow for new pictures proposed in LLM chats, perhaps with an `@model` (blank = `COMFY_WORKFLOW`) |
| `LLM_IMAGE_LORAS` | *(empty)* | LoRA tags added to the prompt of each of those, such as `<lora:name:0.8>` |
| `LLM_EDIT_WORKFLOW` | *(empty)* | Workflow for edits proposed in LLM chats (blank = `COMFY_IMAGE2IMAGE_WORKFLOW`). If it has `<REFERENCE_IMAGE_2>`, `<REFERENCE_IMAGE_3>`… beside `<INPUT_IMAGE>`, an edit can use that many pictures |
| `IDLE_TIMEOUT_SECONDS` | `7200` | Log everyone off and close the volumes after this long with no activity and no running job. `0` disables |

### loras.json

The LoRA catalogue controls which chips appear in the chat UI and provides default strengths. Each entry can be a plain filename string or an object with an explicit strength:

```json
{
  "loras": [
    { "name": "styles/cinematic.safetensors",   "strength": 0.8 },
    { "name": "styles/anime-flat.safetensors",  "strength": 0.7 },
    { "name": "characters/hero.safetensors",    "strength": 1.0 },
    "detail-enhancer.safetensors"
  ]
}
```

Plain strings default to strength `1.0`. The `name` value is the path sent to the ComfyUI server — on Windows servers use backslashes (`styles\\cinematic.safetensors`) or set `COMFY_SERVER_OS=windows` and let the app convert them automatically.

### Volume mounts (docker-compose.yml)

```yaml
volumes:
  - ~/dot-files/comfyui:/app/workflows:ro   # workflow templates + loras.json
  - ~/Pictures/ComfyUI:/app/output           # generated image output
```

## Slash Commands

| Command                            | Description                                                                             |
|------------------------------------|-----------------------------------------------------------------------------------------|
| `/help`                            | List available commands                                                                 |
| `/server`                          | Pick a ComfyUI server from the catalogue                                                |
| `/server-add <name> <host:port:os>` | Add a server (`os`: `unix` or `windows`)                                               |
| `/t2i-workflow`                    | Pick a workflow template                                                                |
| `/face-detail <prompt>`            | Run a face-detailer workflow over the last generated image (supports `<lora:…>` tags)   |
| `/face-detail-workflow`            | Pick which face-detailer workflow `/face-detail` uses (from the `facedetailer/` subdir) |
| `/archive-session [name]`          | Copy this session's images into the archive volume, then delete the originals           |
| `/archive-today [name]`            | Archive images generated today into the archive volume                                  |
| `/archive-all [name]`              | Archive every image in the output folder (asks y/n first)                               |

## Adding Workflows

### 1. Export from ComfyUI as API format

Open your workflow in ComfyUI, then in the menu enable **"Dev Mode Options"** (Settings → Enable Dev Mode Options). A new **"Save (API Format)"** button will appear. Use this — not the regular Save — to export the file. The regular format includes UI layout data that the chatbot cannot execute directly.

### 2. Add placeholder tokens

The exported JSON is a static snapshot; you need to replace the values you want the chatbot to substitute at generation time with placeholder tokens. Open the file in a text editor and replace:

| What to replace | Token to use | Notes |
|---|---|---|
| The prompt string | `<PROMPT>` | Inside the existing quotes in the JSON |
| A LoRA filename | `<LORA_1_NAME>` | Use `<LORA_2_NAME>` for a second LoRA, etc. |
| A LoRA strength | `<LORA_1_STRENGTH>` | **Remove the surrounding quotes** — this must be a bare number in the JSON |
| A `LoadImage` filename | `<INPUT_IMAGE>` | For `facedetailer/` workflows — filled with the last generated image, which `/face-detail` uploads to the server |

For example, a KSampler node's prompt input might look like this before and after:

```json
// Before
"text": "a photo of a cat"

// After
"text": "<PROMPT>"
```

And a LoRA loader node:

```json
// Before
"lora_name": "my-lora.safetensors",
"strength_model": 0.8,

// After
"lora_name": "<LORA_1_NAME>",
"strength_model": <LORA_1_STRENGTH>,
```

LoRA placeholders are optional — any slots not filled by the user's prompt are automatically removed from the workflow graph before submission.

