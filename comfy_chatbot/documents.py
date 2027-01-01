"""The text of files attached to LLM chats. See ADR/llm-documents.md.

A PDF's text is taken out once, when it is uploaded, and kept beside it as <file>.pdf.txt with a
form feed between pages. Other files are text already, except spreadsheets, which only the Python
sandbox can read.

Never log a document's text or name: the log is not encrypted.
"""

import codecs
import subprocess
import sys
import threading

from comfy_chatbot import pdf_text
from comfy_chatbot.services.errors import ApiError

KILL_SECONDS = 40                       # pdf_text stops itself before this, unless it is stuck
# Files without pages are cut into some of about this size, at the end of a line.
PAGE_CHARS = 4000

# PDFs are read one at a time: each may use pdf_text.MAX_MEMORY.
_pdf_lock = threading.Lock()


def _run(data):
    """(exit code, output) of pdf_text, which gets none of the app's environment."""
    command = [sys.executable, "-I", "-B", pdf_text.__file__]
    with _pdf_lock:
        try:
            done = subprocess.run(command, input=data, stdout=subprocess.PIPE, env={}, check=False,
                                  stderr=subprocess.DEVNULL, timeout=KILL_SECONDS)
            return done.returncode, done.stdout
        except subprocess.TimeoutExpired as e:
            return None, e.stdout or b""


def extract_pdf(data):
    """The text of a PDF, to be stored at text_path. Raises ApiError if there is none to be had."""
    code, output = _run(data)
    if code == pdf_text.LOCKED:
        raise ApiError("This PDF is locked with a password. Save a copy without one and attach that")
    count, *pages = output.decode("utf-8", "replace").split("\f")[:-1] or ["0"]
    if all(page in (pdf_text.EMPTY_PAGE, pdf_text.BAD_PAGE) for page in pages):
        if pages and pdf_text.BAD_PAGE not in pages and len(pages) == int(count):
            raise ApiError("This PDF has no text, probably because it is scanned. Attach pictures of "
                           "its pages instead")
        raise ApiError("This PDF could not be read. It may be damaged, or too complicated")
    if len(pages) < int(count):
        pages[-1] += f"\n[Only the first {len(pages)} of {int(count):,} pages could be read.]"
    return "\f".join(pages)


def text_path(path):
    """Where the text of a stored file is, or None if it has none. It may not exist."""
    ext = path.suffix.lower()
    if ext == ".xlsx":
        return None
    return path.with_name(path.name + ".txt") if ext == ".pdf" else path


def read_text(path, size=-1):
    """The text of a text file, or of its first ``size`` bytes."""
    with path.open("rb") as f:
        data = f.read(size)
    utf16 = data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE))
    return data.decode("utf-16" if utf16 else "utf-8-sig", "replace")


def pages(path):
    """The pages of a stored file that has text."""
    text = read_text(text_path(path))
    if path.suffix.lower() == ".pdf":
        return text.split("\f")
    return split_pages(text)


def split_pages(text):
    """``text`` in pieces of at most PAGE_CHARS. There is always one."""
    out, start = [], 0
    while start < len(text) or not out:
        end = start + PAGE_CHARS
        if end < len(text):
            end = text.rfind("\n", start, end) + 1 or end
        out.append(text[start:end].rstrip("\n"))
        start = end
    return out
