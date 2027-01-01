"""PID 1 of the Python sandbox: does one run, then exits. See ADR/llm-run-python.md.

Docker starts the container again, which ends whatever the code left running and empties
every writable folder. So nothing here has to clean up after a run.

One JSON line each way over a Unix socket, files in base64:

    {code, timeout, files: [{name, data}]}
    {output, exit_code, timed_out, files: [{name, data}], skipped: [name]}

If the app hangs up, the run ends. Never print anything: it would be the user's data.
"""

import base64
import json
import os
import select
import signal
import socket
import stat
import subprocess
import sys
import time

SOCKET = "/run/sandbox/python.sock"
QUICK = "/run/sandbox/quick"            # how many lives in a row were short
WORK = "/work"
NOBODY = 65534

MAX_REQUEST = 64 * 1024 * 1024
REQUEST_SECONDS = 20
MAX_SECONDS = 60
# The start and the end of the output are kept: a traceback comes last.
HEAD_BYTES, TAIL_BYTES = 8192, 4096
# Docker doubles its wait before a restart, from 0.1s up to a minute, until the container has
# lived this long. So after a few short lives, one is stretched.
LONG_LIFE = 10.5
MAX_QUICK = 5
MAX_FILES = 10
MAX_FILE_BYTES = 16 * 1024 * 1024       # of all files together

born = time.monotonic()


def leave():
    """End this life, and with it everything the code left running."""
    quick = 0
    if time.monotonic() - born < LONG_LIFE:
        try:
            with open(QUICK) as f:
                quick = int(f.read())
        except (OSError, ValueError):
            pass
        quick += 1
        if quick > MAX_QUICK:
            quick = 0
            time.sleep(max(0, born + LONG_LIFE - time.monotonic()))
    with open(QUICK, "w") as f:
        f.write(str(quick))
    os._exit(0)


def accept():
    """The app's connection. Nobody else can connect after it."""
    try:
        os.unlink(SOCKET)
    except FileNotFoundError:
        pass
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(SOCKET)
    os.chmod(SOCKET, 0o666)             # the folder is what keeps the code out
    listener.listen(1)
    connection, _ = listener.accept()
    os.unlink(SOCKET)
    listener.close()
    return connection


def receive(connection):
    connection.settimeout(REQUEST_SECONDS)
    data = bytearray()
    while not data.endswith(b"\n"):
        chunk = connection.recv(1 << 20)
        if not chunk or len(data) > MAX_REQUEST:
            leave()
        data += chunk
    return json.loads(data)


def put_files(files):
    for item in files:
        path = os.path.join(WORK, os.path.basename(item["name"]))
        with open(path, "wb") as f:
            f.write(base64.b64decode(item["data"]))
        os.chmod(path, 0o666)           # the code may change its copy


def snapshot():
    return {e.name: (i.st_ino, i.st_size, i.st_mtime_ns)
            for e in os.scandir(WORK) for i in [e.stat(follow_symlinks=False)]}


def start(code):
    environment = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/tmp", "LANG": "C.UTF-8",
                   "TZ": os.environ.get("TZ", "UTC"), "MPLBACKEND": "Agg",
                   "MPLCONFIGDIR": "/tmp/matplotlib",
                   "OPENBLAS_NUM_THREADS": "2", "OMP_NUM_THREADS": "2"}
    child = subprocess.Popen(
        [sys.executable, "-I", "-B", "-u", "-X", "utf8", "/app/runner.py"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=WORK,
        env=environment, user=NOBODY, group=NOBODY, extra_groups=[])
    try:
        child.stdin.write(code.encode("utf-8", "replace"))
        child.stdin.close()
    except BrokenPipeError:
        pass
    return child


def watch(child, connection, seconds):
    """(output, whether time ran out). Something the code started may hold the pipe open
    after it, so this ends with the child and not with its output."""
    deadline = time.monotonic() + seconds
    pipe = child.stdout.fileno()
    os.set_blocking(pipe, False)
    head, tail, dropped, sources = b"", b"", 0, [pipe, connection]
    timed_out = False
    while True:
        ended = child.poll() is not None
        timed_out = not ended and time.monotonic() >= deadline
        ready, _, _ = select.select(sources, [], [], 0 if ended or timed_out else 0.05)
        if connection in ready and not connection.recv(1):
            leave()                     # the user stopped the answer
        chunk = b""
        if pipe in ready:
            try:
                chunk = os.read(pipe, 65536)
            except BlockingIOError:
                pass
            if not chunk:
                sources.remove(pipe)
            room = HEAD_BYTES - len(head)
            head += chunk[:room]
            tail += chunk[room:]
            dropped += max(0, len(tail) - TAIL_BYTES)
            tail = tail[-TAIL_BYTES:]
        # A process left behind could print for ever.
        if timed_out or ended and (not chunk or time.monotonic() >= deadline):
            break
    gap = f"\n[… {dropped} bytes left out …]\n".encode() if dropped else b""
    return (head + gap + tail).decode("utf-8", "replace"), timed_out


def read_file(name, limit):
    """The bytes of an ordinary file of at most ``limit``, or None. The code may have put
    anything there, and may still be running."""
    try:
        fd = os.open(os.path.join(WORK, name), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        return None
    with open(fd, "rb") as f:
        data = f.read(limit + 1)
    return data if len(data) <= limit else None


def collect(before):
    files, skipped, room = [], [], MAX_FILE_BYTES
    for name, found in sorted(snapshot().items()):
        if before.get(name) == found or name == "__pycache__":
            continue
        shown = name.encode("utf-8", "replace").decode()[:200]
        data = read_file(name, room) if len(files) < MAX_FILES else None
        if data is None:
            if len(skipped) < MAX_FILES:
                skipped.append(shown)
            continue
        room -= len(data)
        files.append({"name": shown, "data": base64.b64encode(data).decode()})
    return files, skipped


def main():
    # PID 1 ignores signals it doesn't handle, and Docker would wait 10 seconds to stop it.
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    connection = accept()
    request = receive(connection)
    put_files(request["files"])
    before = snapshot()
    child = start(request["code"])
    output, timed_out = watch(child, connection, min(float(request["timeout"]), MAX_SECONDS))
    files, skipped = collect(before)
    connection.settimeout(REQUEST_SECONDS)
    connection.sendall(json.dumps({
        "output": output, "exit_code": child.returncode, "timed_out": timed_out,
        "files": files, "skipped": skipped}).encode() + b"\n")
    connection.close()


if __name__ == "__main__":
    try:
        main()
    except Exception:                   # a traceback could hold the user's data
        pass
    finally:
        leave()
