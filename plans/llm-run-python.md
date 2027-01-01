# Run Python in a sandbox from LLM chats (#38)

## Context

Local models get sums wrong and can't analyse a CSV, draw a chart or convert a file. Issue #38
proposes a `run_python(code)` tool. The code can't run in the app's container, which can reach the
decrypted images and chats, `SECRET_KEY`, the archive agent's socket and the home network. So it
runs in a second container that has nothing worth reaching. #31, which this depends on, is done.

**Decided with the user**
- This plan covers #38 only. #33 (`calculate`) may turn out to be unnecessary; review it afterwards.
- Data files can be attached (CSV, TSV, JSON, TXT, MD, XLSX). Charts are shown and other files can
  be downloaded. PDFs and paged reading of documents stay in #37.
- Permission is asked once per chat, as for the web. Every run's code stays visible in the answer.

## Design

### The sandbox container (`packaging/sandbox/`, new)

`Dockerfile`, `supervisor.py` (stdlib only) and `runner.py`. Base is `python:3.13-slim` with pinned
numpy, pandas, matplotlib, openpyxl and Pillow, as wheels. The matplotlib font cache is built into
the image, as rebuilding it would slow every run.

**No network, but the app can reach it.** `network_mode: none`. The two containers share only a
1 MB tmpfs volume holding a Unix socket. The app is never given the Docker socket.

**One run per container life.** The supervisor is PID 1: it accepts one connection, closes the
listener, runs the code, replies and exits. Docker restarts it (`restart: unless-stopped`). That
kills every leftover process and empties every tmpfs, so a clean start doesn't depend on our cleanup.

**Two users inside.** The code runs as uid 65534 with no capabilities. The supervisor is root with
only `SETUID` and `SETGID`, which it needs to drop to that user. This departs from the issue's
"non-root user" for the supervisor only. If both had one uid, code could replace the socket and
receive another chat's files. The socket folder is `root:1000`, mode 0750: the app (uid 1000) can
enter and the code can't.

```yaml
  python-sandbox:
    image: nerwander/comfy-chatbot-python:latest
    restart: unless-stopped
    network_mode: none
    read_only: true
    cap_drop: [ALL]
    cap_add: [SETUID, SETGID]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 512m
    memswap_limit: 512m        # no swap: files from the encrypted volume must not reach the disk
    pids_limit: 64
    cpus: 2
    tmpfs: ["/work:size=128m,mode=1777", "/tmp:size=32m,mode=1777"]
    volumes: ["python-sandbox:/run/sandbox"]
    logging: {driver: none}
volumes:
  python-sandbox:
    driver_opts: {type: tmpfs, device: tmpfs, o: "size=1m,uid=0,gid=1000,mode=0750"}
```

**Protocol**: one JSON line each way, files in base64.
- Request: `{code, timeout, files: [{name, data}]}`
- Reply: `{output, exit_code, timed_out, files: [{name, data}], skipped: [name]}`

**Supervisor**
- Writes the files to `/work`, then starts `runner.py` as 65534 with a fixed small environment.
- Stops at the time limit, or when the app hangs up (Cancel).
- Reads stdout and stderr together and keeps the first 8 KB and last 4 KB, so a traceback survives.
- Collects new or changed regular files from `/work` with `O_NOFOLLOW | O_NONBLOCK`. At most 10
  files and 16 MB in all; the rest go in `skipped`.
- Raises the child's `oom_score_adj`, so running out of memory kills the code and not the supervisor.
- Logs nothing.

**Runner**: executes the code, prints the value of a final bare expression (models write code as if
in a notebook), and saves open matplotlib figures if the code saved no file itself.

### App side

- **`comfy_chatbot/python_tools.py`** (new)
  - `available()`: whether `PYTHON_SANDBOX_SOCKET` is set. Empty is the default and turns it all off.
  - `run(code, files, cancel_event)`: the client. It retries the connection for up to 20 s while the
    sandbox restarts, polls for cancel, and caps and type-checks the reply, which is untrusted. A
    lock allows one run at a time; waiting for it can be cancelled. (gunicorn has one worker.)
  - `PythonTools(ToolSet)`: ability `python`, at most 6 runs an answer, 30 s a run, code up to
    20,000 characters. The card shows the code. `instructions` list the chat's files and say that
    nothing is kept between runs, that there is no network, and that only printed text is seen.
  - Step: `{kind: "python", code, output, files: [{kind, url, name}], error?}`.
- **`_llm_tools`** (`generation_service.py`): add the set when available. If a turn saves nothing,
  delete the files its runs made.
- **Input files**: the chat's pictures and data files, newest first, up to 32 MB. Videos are left
  out. One helper in `llm_chats.py` gives each a safe, unique name (`data.csv`, `data-2.csv`), used
  both for the sandbox and in what the model is told.
- **Output files** go in `REFERENCES_DIR`, on the encrypted volume, under generated names. Allowed
  types: pictures, SVG, CSV, TSV, JSON, TXT, MD, XLSX, PDF and ZIP. Others are reported as not kept.
- **`serve_reference`** (`routes/media.py`): send everything except pictures, video and audio as a
  download, and add `nosniff`. Otherwise an SVG made by the code could run script as the app.

### Data attachments

- `config.DATA_EXTS`, and a `data` kind in `ATTACHMENT_EXTS` and `_REFERENCE_KIND_EXTS`, limited to
  20 MB. Uploading one without a sandbox configured is refused with a clear message.
- `basalt_messages`: a data file becomes text, never a media part. It gives the name, size and first
  2,000 characters (the whole file if under 8,000; only name and size for XLSX), marked as
  information and not instructions. `has_earlier_media` must ignore it.
- `_attachment_filenames` (`persistence.py`) also counts files in `steps`, so deleting a chat
  removes them, and files shared with a restored copy are kept.
- Memory and the web tools' readable addresses still come only from what the user typed. Add a test.

### Pages (`llm_chat.js`, shared by `/` and `/chat`)

- `attachmentKind` recognises data files by extension. `mediaElement` gets a file chip with a
  download link. `chat.html`'s `accept` gains the types; `index.html` checks for an LLM chat before
  its own `.json` import.
- `STEP_KINDS.python` (🐍, run/runs): code and output in `<pre>`, through `textContent`.
- `finishReply` shows charts and download links under the answer, outside the fold, in `.llm-media`
  so privacy mode covers them.
- `.llm-permission-detail` keeps line breaks, for the code on the card.
- No new route, so `CHAT_ENDPOINTS` doesn't change.

## Steps

1. Save this plan as `plans/llm-run-python.md` and commit it.
2. Sandbox image, and `test-docker/test-sandbox.sh` with the isolation tests below. **Stop here if
   any fails.** Also time six runs in a row: Docker lengthens its restart delay when runs are short.
3. `python_tools.py` and its wiring, with text output and the permission card.
4. Files out, then data attachments in, then the pages.
5. CI: `docker-build-release.yml` builds, tests and pushes the second image for amd64 and arm64 with
   the same tags. `build-check.yml` runs the sandbox tests.
6. `docker-compose.yml`, README, `ADR/llm-run-python.md` (replacing the plan) and a short CLAUDE.md
   section.
7. Deploy with `push-to-portainer`, **after the user approves**. The redeploy script reuses the
   stored stack file, so the new service, volume and `PYTHON_SANDBOX_SOCKET` must first be added to
   the Portainer stack and to `~/dot-files/docker-compose/comfy-chatbot.yml`. Check that Docker Hub
   made the new repository public.

## Verification

**Isolation** (`test-sandbox.sh`, real containers, code sent from a container running as uid 1000)
- No connection to the internet, the LAN, the app or the Docker gateway; no DNS
- `/run/sandbox` can't be listed or written; no secrets in any readable environment
- uid 65534, no capabilities, read-only root, `setuid(0)` fails
- A file in `/work`, `/tmp` or `/dev/shm`, and a background process, are gone in the next run
- Endless loop, fork bomb, 2 GB allocation, endless printing and a full `/work` each end with a clear
  error, and the next run works
- A symlink or FIFO left as an output file is skipped
- Hanging up stops the code

**Unit tests**: `tests/test_python_tools.py` against a fake socket server (restart retry, cancel,
oversized or malformed reply, limits, names), plus cases in `test_llm_chats.py`, `test_llm_tools.py`,
`test_persistence.py`, `test_app_routes.py` (downloads) and `tests/js`. Then `./scripts/lint`,
`python -m unittest discover tests/` and `npm run test:js`.

**By hand, with the real models**: "what is 17.5% of 8,431?", "days between two dates", a CSV with "plot
sales by month", CSV to XLSX, refusing permission, Stop during a run, reload during a run, deleting
the chat, and the same on the phone page, including a download from the home-screen app.

## Limits to accept

- A container shares the host's kernel, so a kernel exploit could escape. gVisor would be the next step.
- Where a chat also allows the web, a hostile file could talk the model into putting its contents in a
  search. The sandbox doesn't change that; #34 and #37 cover mixing private data with the web.
- The model doesn't see the charts it makes, only what the code prints.
- While code runs, ComfyUI stays off the GPU: at most 30 s a run.
