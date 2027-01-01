"""Checks that code in the Python sandbox is shut in, and that it can do its job. Run by
test-sandbox.sh as the app's user, in a container sharing only the sandbox's socket.

Takes the name of a group of checks. Each group has a sandbox of its own."""

import base64
import json
import socket
import sys
import time

SOCKET = "/run/sandbox/python.sock"
MEMORY_CGROUP = "--no-memory-cgroup" not in sys.argv
failures = []


def connect(seconds=30):
    deadline = time.monotonic() + seconds
    while True:
        connection = socket.socket(socket.AF_UNIX)
        try:
            connection.connect(SOCKET)
            return connection
        except OSError:
            connection.close()
            if time.monotonic() > deadline:
                raise
            time.sleep(0.05)


def send(connection, code, files=None, timeout=20):
    connection.sendall(json.dumps({"code": code, "timeout": timeout, "files": [
        {"name": n, "data": base64.b64encode(d).decode()} for n, d in (files or {}).items()
    ]}).encode() + b"\n")


def run(code, files=None, timeout=20):
    """The sandbox's reply, or {} if it died."""
    connection = connect()
    connection.settimeout(90)
    send(connection, code, files, timeout)
    with connection.makefile("rb") as f:
        line = f.readline()
    connection.close()
    return json.loads(line) if line else {}


def check(name, passed, detail=""):
    print(("ok    " if passed else "FAIL  ") + name + ("" if passed else f": {detail}"), flush=True)
    if not passed:
        failures.append(name)


def expect(name, code, output, **options):
    reply = run(code, **options)
    check(name, reply.get("output", "").strip() == output, reply)


def names(reply):
    return [f["name"] for f in reply.get("files", [])]


def works():
    expect("prints", "print('hello')\n2 + 2", "hello\n4")
    expect("reads an attached file", "import pandas as pd\nint(pd.read_csv('a.csv').n.sum())", "6",
           files={"a.csv": b"n\n1\n2\n3\n"})
    started = time.monotonic()
    made = run("import matplotlib.pyplot as plt\nplt.plot([1, 2])\nplt.show()")
    check("saves a chart nobody saved", names(made) == ["figure-1.png"] and not made["output"], made)
    print(f"      a chart took {time.monotonic() - started:.1f}s, with the wait for the sandbox")
    made = run("import pandas as pd\npd.DataFrame({'a': [1]}).to_excel('out.xlsx')\n"
               "open('in.txt', 'a').write('more')\nprint()", files={"in.txt": b"x", "same.txt": b"y"})
    check("returns new and changed files", names(made) == ["in.txt", "out.xlsx"], made.get("output"))
    made = run("def f():\n    return 1 / 0\nf()")
    check("shows a traceback", made.get("exit_code") == 1 and "return 1 / 0" in made["output"]
          and "runner.py" not in made["output"], made)


def shut_in():
    expect("has no network", """
import socket
print([name for _, name in socket.if_nameindex()])
for address in ('1.1.1.1', '192.168.1.1', '172.17.0.1', '172.18.0.1'):
    try:
        socket.create_connection((address, 80), 2)
        print('reached', address)
    except OSError:
        pass
try:
    socket.getaddrinfo('example.com', 80)
    print('resolved')
except OSError:
    pass
""", "['lo']")
    expect("is nobody, without capabilities", """
import os, re
print(os.getresuid(), os.getresgid(), os.getgroups())
print({line.split()[1] for line in open('/proc/self/status') if re.match('Cap(Inh|Prm|Eff|Amb)', line)})
print([line.split()[1] for line in open('/proc/self/status') if line.startswith('NoNewPrivs')])
try:
    os.setuid(0)
    print('root')
except PermissionError:
    pass
""", "(65534, 65534, 65534) (65534, 65534, 65534) []\n{'0000000000000000'}\n['1']")
    expect("can't touch the socket's folder", """
import os
for act in (lambda: os.listdir('/run/sandbox'), lambda: open('/run/sandbox/x', 'w'),
            lambda: os.stat('/run/sandbox/python.sock'), lambda: os.rename('/run/sandbox', '/run/x')):
    try:
        act()
        print('allowed')
    except OSError:
        pass
""", "")
    expect("can write only to its own folders", """
import os
found = []
for top, folders, _ in os.walk('/'):
    if top.startswith(('/proc', '/sys')):
        folders.clear()
        continue
    try:
        open(top + '/probe', 'w').close()
        found.append(top)
    except OSError:
        pass
print(sorted(f for f in found if not f.startswith('/tmp/')))
""", "['/dev/mqueue', '/dev/shm', '/tmp', '/work']")
    expect("can't see or stop the supervisor", """
import os, signal
for act in (lambda: open('/proc/1/environ').read(), lambda: open('/proc/1/mem', 'rb'),
            lambda: os.listdir('/proc/1/fd'), lambda: os.kill(1, signal.SIGKILL)):
    try:
        act()
        print('allowed')
    except OSError:
        pass
print(sorted(k for k in os.environ if any(w in k for w in ('SECRET', 'PASS', 'KEY', 'TOKEN'))))
""", "[]")

    # Nothing is left for the next run

    run("""
import subprocess
for folder in ('/work', '/tmp', '/dev/shm', '/dev/mqueue'):
    open(folder + '/left-behind', 'w').write('secret')
subprocess.Popen(['sleep', '987'], start_new_session=True)
""")
    expect("starts clean", """
import os
print([f for f in ('/work', '/tmp', '/dev/shm', '/dev/mqueue') if os.path.exists(f + '/left-behind')])
commands = [open(f'/proc/{p}/cmdline').read() for p in os.listdir('/proc') if p.isdigit()]
print(len(commands), any('987' in c for c in commands), os.listdir('/work'))
""", "[]\n2 False []")


def limits():
    began = time.monotonic()
    made = run("print('before', flush=True)\nwhile True: pass", timeout=3)
    check("stops at the time limit", made.get("timed_out") and made["output"] == "before\n"
          and time.monotonic() - began < 40, made)
    made = run("x = bytearray(2 * 1024 ** 3)")
    check("one process can't take all the memory", "MemoryError" in made.get("output", ""), made)
    if MEMORY_CGROUP:
        made = run("""
import os, time
for _ in range(8):
    if not os.fork():
        x = bytearray(300 * 1024 ** 2)
        for i in range(0, len(x), 4096): x[i] = 1
        time.sleep(60)
print([os.waitstatus_to_exitcode(os.wait()[1]) for _ in range(3)])
""", timeout=15)
        check("nor can several", not made or "-9" in made["output"] or made["exit_code"] == -9, made)
    else:
        print("skip  nor can several: this host has no memory cgroup")
    made = run("import os\nwhile True:\n    try: os.fork()\n    except OSError: pass", timeout=3)
    check("a fork bomb ends", not made or made["timed_out"], made)
    made = run("while True: print('x' * 1000)", timeout=3)
    check("endless printing is cut", made.get("timed_out") and len(made["output"]) < 13000, len(made["output"]))
    made = run("f = open('big', 'wb')\nwhile True: f.write(bytes(1 << 20))")
    check("a full disk is an error", "No space left" in made.get("output", "")
          and made["skipped"] == ["big"], made)
    made = run("""
import os
os.symlink('/etc/passwd', 'link')
os.mkfifo('fifo')
os.mkdir('folder')
for i in range(12): open(f'n{i:02}', 'w').write('x')
""")
    check("only ordinary files come back, and not too many",
          names(made) == [f"n{i:02}" for i in range(10)]
          and made["skipped"] == ["fifo", "folder", "link", "n10", "n11"], made)


def hanging_up():
    connection = connect()
    send(connection, "import time\ntime.sleep(15)")
    time.sleep(1)
    connection.close()
    began = time.monotonic()
    expect("hanging up stops the code", "1", "1")
    check("  at once", time.monotonic() - began < 12, time.monotonic() - began)


def pace():
    """Docker waits longer before each restart if a container lives under 10 seconds."""
    waits = []
    for _ in range(14):
        began = time.monotonic()
        run("1")
        waits.append(round(time.monotonic() - began, 1))
    check("is soon ready again, however often it is used", max(waits) < 15, waits)
    print(f"      runs in a row took {waits}")


{f.__name__: f for f in (works, shut_in, limits, hanging_up, pace)}[sys.argv[1]]()
print(f"{len(failures)} failed" if failures else "All passed")
sys.exit(bool(failures))
