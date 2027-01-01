# ADR: running Python from LLM chats

Issue #38. Builds on `ADR/llm-tool-sets.md` and `ADR/llm-tool-permissions.md`.

## Context

Local models get sums wrong, and can't analyse a CSV, draw a chart or convert a file. Code can do
all of these, but not in the app's container, which can reach the decrypted images and chats,
`SECRET_KEY`, the archive agent's socket and the home network.

## Decision

**A second container with nothing worth reaching** (`packaging/sandbox/`, the `python-sandbox`
service).

- **No network at all** (`network_mode: none`). The app reaches it through a Unix socket in a 1 MB
  in-memory volume that only the two share. The app never gets the Docker socket, which is root.
- **One run per container life.** The supervisor is PID 1: it takes one connection, runs the code,
  replies and exits, and Docker starts it again. That ends every process and empties every writable
  folder, whatever the code did, so nothing depends on our own cleaning up.
- **The code runs as nobody, with no capabilities.** The supervisor is root with only `SETUID` and
  `SETGID`, to change to that user. Under one shared user, code could replace the socket and be sent
  the next chat's files. The socket's folder is closed to it instead.
- **Limits**: 30 seconds a run and 6 runs an answer; 512 MB for a process and 768 MB in all, without
  swap; 64 processes; 12 KB of output (its start and end); 10 files and 16 MB back.
- **Nothing is logged or written to disk**, as neither is encrypted.

**In the app** (`python_tools.py`)

- Permission is asked once a chat, and the card shows the code. Every run's code and output stay with
  the answer, folded.
- Code sees the chat's pictures and data files, up to 32 MB, under the names the model is told.
- Files it makes go in the reference store, on the encrypted volume, if their type is allowed. They
  are deleted with the chat, or at once if the answer isn't saved.
- **Files from the store that aren't media are always downloaded.** An SVG opened as a page could run
  script as the app.

**Data files can be attached** (CSV, TSV, JSON, TXT, MD, XLSX). The model gets a small one whole, a
longer one's start, and a spreadsheet's name, all marked as information and not instructions.

## Found on the way

- **Docker doubles its wait before each restart**, up to a minute, until a container lives 10 seconds.
  After ten quick runs the sandbox was gone for a minute. So every sixth quick life in a row is
  stretched to 10.5 seconds, which resets it. The longest wait is about 11 seconds.
- **A host without memory cgroups ignores `mem_limit`** (Raspberry Pi OS by default), hence the limit
  for each process as well.

## Testing

`test-docker/test-sandbox.sh` starts the service as `docker-compose.yml` has it and tries to get out,
leave things behind and use everything up. CI runs it on every push and before a release.

## Consequences

- A second image to release, `comfy-chatbot-python`, with the same tags. Its packages are pinned and
  need updating by hand.
- A kernel exploit could still escape, as a container shares the host's kernel. gVisor would be next.
- In a chat that also allows the web, a hostile file could talk the model into searching for its
  contents. See `ADR/llm-documents.md`.
- The model doesn't see the charts it makes.

## Not covered

PDFs and reading long documents in parts came later: see `ADR/llm-documents.md`. Whether `calculate` (#33) is still worth having.
