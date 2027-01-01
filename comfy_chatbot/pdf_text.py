"""Turns a PDF on stdin into text on stdout. Run by documents.extract_pdf as a process of its own,
as PDFs are untrusted and pypdf can be made to loop or to use up the memory.

Writes the number of pages and then each page's text, all ended by a form feed. It stops early at
its limits, so there may be fewer pages than it said. Only the standard library and pypdf are
imported, and nothing from the app.
"""

import io
import re
import resource
import sys
import time
import unicodedata

MAX_PAGES = 1000
MAX_CHARS = 4_000_000
MAX_SECONDS = 30
MAX_MEMORY = 512 * 1024 * 1024
LOCKED = 3                              # the exit code of a PDF that needs a password

EMPTY_PAGE = "[This page has no text. It may be a picture.]"
BAD_PAGE = "[This page could not be read.]"


def _limit():
    for what, most in ((resource.RLIMIT_AS, MAX_MEMORY), (resource.RLIMIT_CPU, MAX_SECONDS + 5),
                       (resource.RLIMIT_FSIZE, 0), (resource.RLIMIT_CORE, 0)):
        resource.setrlimit(what, (most, most))


def _write(text):
    sys.stdout.buffer.write(text.encode("utf-8", "replace") + b"\f")
    sys.stdout.buffer.flush()


def _clean(text):
    # Some PDFs have "fi", say, as one letter, which no search would find.
    text = re.sub("[\ufb00-\ufb06]", lambda m: unicodedata.normalize("NFKC", m[0]), text)
    return re.sub(r"[^\S\n]+\n", "\n", re.sub(r"[\x00-\x08\x0b-\x1f\x7f]", " ", text)).strip()


def main():
    _limit()
    started = time.monotonic()
    from pypdf import PdfReader
    reader = PdfReader(io.BytesIO(sys.stdin.buffer.read()))
    # Many PDFs are encrypted only to forbid printing, say, and open with an empty password.
    if reader.is_encrypted and not reader.decrypt(""):
        sys.exit(LOCKED)
    count, room = len(reader.pages), MAX_CHARS
    _write(str(count))
    for n in range(min(count, MAX_PAGES)):
        if room <= 0 or time.monotonic() - started > MAX_SECONDS:
            break
        try:
            text = _clean(reader.pages[n].extract_text())
        except Exception:
            text = BAD_PAGE
        text = (text or EMPTY_PAGE)[:room]
        room -= len(text)
        _write(text)


if __name__ == "__main__":
    main()
