"""Pictures found on the web for an LLM chat: where they are, and making them safe to keep.
web_tools.py fetches them and has the tools. See ADR/llm-web-pictures.md.

Never log an address or a title: the log is not encrypted.
"""

import re
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from html.parser import HTMLParser
from typing import NamedTuple
from urllib.parse import urljoin

from comfy_chatbot import picture_decode
from comfy_chatbot.ComfyServer import JobCancelled

# Shown to the model at once. More are tried, as many sites refuse to send a picture on its own.
MAX_FOUND = 6
MAX_TRIED = 12
MAX_TITLE_CHARS = 150
MIN_DECLARED_SIDE = 100
KILL_SECONDS = 20

_decoders = threading.BoundedSemaphore(2)       # each may use picture_decode.MAX_MEMORY


class Picture(NamedTuple):
    ext: str
    full: bytes
    preview: bytes


def _candidate(url, title, source):
    return {"url": url, "title": " ".join(str(title or "").split())[:MAX_TITLE_CHARS], "source": source}


def _usable(candidates):
    """Those with an address of their own, each once."""
    found = {c["url"]: c for c in reversed(candidates)
             if re.match(r"https?://", c["url"], re.I) and not re.search(r"\.svg(?:$|[?#])", c["url"], re.I)}
    return list(found.values())[::-1]


def from_search(rows):
    """[{url, title, source}] from SearXNG's rows. ``source`` is the page a picture is on."""
    out = []
    for row in rows:
        url, source = row.get("img_src"), row.get("url")
        if isinstance(url, str) and isinstance(source, str):
            out.append(_candidate(f"https:{url}" if url.startswith("//") else url, row.get("title"), source))
    return _usable(out)


class _PagePictures(HTMLParser):
    SKIPPED = {"script", "style", "template", "nav", "footer", "aside", "button"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.found, self.skipping, self.depth = [], None, 0

    def handle_starttag(self, tag, attrs):
        if self.skipping:
            self.depth += tag == self.skipping
            return
        if tag in self.SKIPPED:
            self.skipping, self.depth = tag, 1
            return
        attrs = {name: value or "" for name, value in attrs}
        if tag == "meta" and attrs.get("property") == "og:image":
            self.found.append((attrs.get("content", ""), ""))
        elif tag == "img" and not self._is_small(attrs):
            url = (self._largest(attrs.get("srcset") or attrs.get("data-srcset", ""))
                   or attrs.get("data-src") or attrs.get("src", ""))
            self.found.append((url, attrs.get("alt", "")))

    def handle_startendtag(self, tag, attrs):
        if tag not in self.SKIPPED:
            self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if tag == self.skipping:
            self.depth -= 1
            if not self.depth:
                self.skipping = None

    @staticmethod
    def _is_small(attrs):
        sides = (re.match(r"\d+", attrs.get(side, "").strip()) for side in ("width", "height"))
        return any(side and int(side[0][:6]) < MIN_DECLARED_SIDE for side in sides)

    @staticmethod
    def _largest(srcset):
        sizes = re.findall(r"(\S+)\s+(\d{1,6}(?:\.\d{1,3})?)[wx]\s*(?:,|$)", srcset)
        return max(sizes, key=lambda size: float(size[1]))[0] if sizes else ""


def from_page(html, page_url):
    """[{url, title, source}] of the pictures on a page, in its order."""
    parser = _PagePictures()
    parser.feed(html)
    parser.close()
    out = []
    for url, title in parser.found:
        try:
            out.append(_candidate(urljoin(page_url, url.strip()), title, page_url))
        except ValueError:
            continue
    return _usable(out)


def clean(data):
    """The Picture made anew from downloaded bytes, or None if they aren't a usable one."""
    command = [sys.executable, "-I", "-B", picture_decode.__file__]
    with _decoders:
        try:
            done = subprocess.run(command, input=data, stdout=subprocess.PIPE, env={}, check=False,
                                  stderr=subprocess.DEVNULL, timeout=KILL_SECONDS)
        except subprocess.TimeoutExpired:
            return None
    header, _, rest = done.stdout.partition(b"\n")
    match = re.fullmatch(rb"(\.jpg|\.png) (\d{1,9}) (\d{1,9})", header)
    if done.returncode or not match:
        return None
    full, preview = int(match[2]), int(match[3])
    if len(rest) != full + preview:
        return None
    return Picture(match[1].decode(), rest[:full], rest[full:])


def download(candidates, fetch, cancel_event):
    """[(candidate, Picture)] of the first MAX_FOUND that work. Which are fetched depends only on
    their order, never on the model. ``fetch(url)`` returns a picture's bytes or raises."""
    def get(candidate):
        return clean(fetch(candidate["url"]))

    found = []
    pool = ThreadPoolExecutor(MAX_FOUND)
    try:
        for candidate, job in [(c, pool.submit(get, c)) for c in candidates[:MAX_TRIED]]:
            try:
                picture = job.result()
            except Exception:                   # JobCancelled too, which is looked for next
                picture = None
            if cancel_event.is_set():
                raise JobCancelled()
            if picture:
                found.append((candidate, picture))
            if len(found) == MAX_FOUND:
                break
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    return found
