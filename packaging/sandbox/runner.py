"""Runs the code on its standard input, as nobody, in /work. See supervisor.py."""

import ast
import os
import resource
import shutil
import sys
import traceback
import warnings

# For one process, and leaves room in the container's own limit for files and the supervisor.
# Code gets a MemoryError it can report, and hosts without memory cgroups have some limit.
MAX_MEMORY = 512 * 1024 * 1024
NAME = "/tmp/code.py"                   # a real file, so that tracebacks can quote it


def prepare():
    # If memory does run out, this should go and not the supervisor.
    with open("/proc/self/oom_score_adj", "w") as f:
        f.write("1000")
    resource.setrlimit(resource.RLIMIT_DATA, (MAX_MEMORY, MAX_MEMORY))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    shutil.copytree("/opt/matplotlib", os.environ["MPLCONFIGDIR"], dirs_exist_ok=True)
    warnings.filterwarnings("ignore", message=".*non-interactive, and thus cannot be shown")
    sys.path.insert(0, os.getcwd())


def files():
    return {e.name: e.stat(follow_symlinks=False).st_mtime_ns for e in os.scandir(".")}


def execute(code):
    """Run ``code``. The value of an expression on the last line is printed, as in a notebook."""
    tree = ast.parse(code, NAME)
    last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
    scope = {"__name__": "__main__", "__builtins__": __builtins__}
    exec(compile(tree, NAME, "exec"), scope)
    if last is not None:
        value = eval(compile(ast.Expression(last.value), NAME, "eval"), scope)
        if value is not None:
            print(value)


def save_figures():
    pyplot = sys.modules.get("matplotlib.pyplot")
    for number in pyplot.get_fignums() if pyplot else []:
        pyplot.figure(number).savefig(f"figure-{number}.png", dpi=150, bbox_inches="tight")


def main():
    code = sys.stdin.read()
    prepare()
    with open(NAME, "w") as f:
        f.write(code)
    before = files()
    try:
        execute(code)
        if files() == before:
            save_figures()
    except SystemExit:
        raise
    except BaseException as e:
        # Without this file's own frames
        frames = e.__traceback__
        while frames and frames.tb_frame.f_code.co_filename != NAME:
            frames = frames.tb_next
        traceback.print_exception(type(e), e, frames)
        sys.exit(1)


main()
