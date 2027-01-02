"""The /prompts tree editor's database: one XML document on the encrypted volume.

Shape (see ADR/prompt-tree-editor.md)::

    <prompts>
      <prompt name="A house in wales">
        <location>A welsh valley with a stormy sky</location>
        <shots><shot>A view of a cottage</shot></shots>
      </prompt>
    </prompts>

Rules, enforced by ``validate`` and mirrored client-side in
``static/js/prompt_tree.js`` (change them together):

* the root is ``<prompts>``; its children are all ``<prompt name="…">`` with a
  non-empty name, and ``prompt`` appears nowhere else;
* text only on leaves — an element with children carries no text;
* no attributes except ``name`` on ``<prompt>``, ``disabled="true"`` on nodes
  below it (kept in the database, left out of the editor's Copy / Copy text),
  ``id`` on any node, and ``enum`` / ``pick`` below the top level;
* ``id``, ``enum`` and ``pick`` match ``ID_RE``; ids are unique; ``pick`` needs
  ``enum``; an ``enum`` node has no text or children. A dangling link is legal;
* no DOCTYPE / entity declarations (so no entity-expansion attacks), and at most
  ``PROMPTS_MAX_BYTES``.

The whole document is replaced on every save, guarded by an optimistic
``revision`` (sha256 of the stored bytes) so two tabs can't silently overwrite
each other. **No in-memory cache**, for the same reason as ``seed_store``: the
output volume mounts lazily, and a cache filled from the empty stand-in directory
would stick for the life of the process.
"""

import hashlib
import re
import threading
import xml.etree.ElementTree as ET
from html import escape

from comfy_chatbot.config import PROMPTS_FILE, PROMPTS_MAX_BYTES
from comfy_chatbot.persistence import atomic_write_text

EMPTY_XML = "<prompts />\n"
TAG_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")
ID_RE = re.compile(r"[A-Za-z0-9_-]{1,32}")
_FORBIDDEN_RE = re.compile(r"<!(DOCTYPE|ENTITY)", re.IGNORECASE)

# Most nodes one prompt may expand to in ``readable``: nested enums can multiply.
RESOLVE_BUDGET = 20000

_lock = threading.Lock()


class Conflict(Exception):
    """The stored document moved on since ``base_revision`` was read."""

    def __init__(self, xml_text, revision):
        super().__init__("prompts changed elsewhere")
        self.xml = xml_text
        self.revision = revision


def revision_of(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _read():
    try:
        text = PROMPTS_FILE.read_text(encoding="utf-8")
    except FileNotFoundError:
        text = EMPTY_XML
    return text


def load():
    """Return ``(xml_text, revision)``; a missing file is an empty ``<prompts />``."""
    text = _read()
    return text, revision_of(text)


def _check_element(el, depth, path):
    where = f"{path}/{el.tag}"
    if not isinstance(el.tag, str) or not TAG_RE.match(el.tag):
        raise ValueError(f"Invalid tag name at {path}: {el.tag!r}")
    if depth == 1:
        if el.tag != "prompt":
            raise ValueError(f"Top-level nodes must be <prompt>, found <{el.tag}>")
        name = (el.get("name") or "").strip()
        if not name:
            raise ValueError("Every <prompt> needs a non-empty name attribute")
        extra = set(el.attrib) - {"name", "id"}
        where = f"/prompt[{name}]"
    else:
        if el.tag == "prompt":
            raise ValueError(f"<prompt> is only allowed at the top level ({where})")
        extra = set(el.attrib) - {"disabled", "id", "enum", "pick"}
        if "disabled" in el.attrib and el.get("disabled") != "true":
            raise ValueError(f'disabled must be "true" on <{el.tag}> ({where})')
    if extra:
        raise ValueError(f"Unexpected attribute(s) {sorted(extra)} on <{el.tag}> ({where})")
    for attr in ("id", "enum", "pick"):
        if attr in el.attrib and not ID_RE.fullmatch(el.get(attr)):
            raise ValueError(f"Bad {attr} on <{el.tag}> ({where})")
    children = list(el)
    if "pick" in el.attrib and "enum" not in el.attrib:
        raise ValueError(f"pick without enum on <{el.tag}> ({where})")
    if "enum" in el.attrib and (children or (el.text or "").strip()):
        raise ValueError(f"<{el.tag}> is an enum reference, so it can't have text "
                         f"or child nodes ({where})")
    if children:
        if (el.text or "").strip() or any((c.tail or "").strip() for c in children):
            raise ValueError(f"<{el.tag}> has both text and child nodes ({where}); "
                             "text is only allowed on leaf nodes")
        for c in children:
            _check_element(c, depth + 1, where)


def validate(xml_text):
    """Check ``xml_text`` against the rules above; raise ``ValueError`` if it fails."""
    if not isinstance(xml_text, str):
        raise ValueError("xml must be a string")
    if len(xml_text.encode("utf-8")) > PROMPTS_MAX_BYTES:
        raise ValueError(f"Prompt database too large (max {PROMPTS_MAX_BYTES} bytes)")
    if _FORBIDDEN_RE.search(xml_text):
        raise ValueError("DOCTYPE and ENTITY declarations are not allowed")
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as e:
        raise ValueError(f"Malformed XML: {e}") from None
    if root.tag != "prompts":
        raise ValueError(f"Root element must be <prompts>, found <{root.tag}>")
    if root.attrib:
        raise ValueError("<prompts> takes no attributes")
    if (root.text or "").strip():
        raise ValueError("<prompts> may only contain <prompt> nodes")
    for el in root:
        if (el.tail or "").strip():
            raise ValueError("<prompts> may only contain <prompt> nodes")
        _check_element(el, 1, "")
    seen = set()
    for el in root.iter():
        ident = el.get("id")
        if ident is None:
            continue
        if ident in seen:
            raise ValueError(f"Duplicate id {ident!r}")
        seen.add(ident)
    return xml_text


def count_prompts(xml_text):
    """Number of top-level <prompt> nodes in an already-validated document."""
    return len(ET.fromstring(xml_text))


def _readable(prompt, by_id):
    """One <prompt> as text, as ``readable`` describes."""
    budget, active = RESOLVE_BUDGET, set()      # active: enums being expanded, to stop loops

    def walk(el, indent):
        nonlocal budget
        if el.get("disabled"):
            return None
        budget -= 1
        if budget < 0:
            raise ValueError("Enum references expand to too many nodes")
        if "enum" in el.attrib:
            source, pick = by_id.get(el.get("enum")), el.get("pick")
            picked = next((c for c in source if pick and c.get("id") == pick), None) if source is not None else None
            if picked is None or el in active:
                return None
            active.add(el)
            out = walk(picked, indent)
            active.discard(el)
            return out
        name = f' name="{escape(el.get("name").strip())}"' if el.tag == "prompt" else ""
        children = [c for c in (walk(child, indent + "  ") for child in el) if c is not None]
        text = (el.text or "").strip()
        if children:
            return f"{indent}<{el.tag}{name}>\n" + "\n".join(children) + f"\n{indent}</{el.tag}>"
        return f"{indent}<{el.tag}{name}>{text}</{el.tag}>" if text else f"{indent}<{el.tag}{name} />"

    return walk(prompt, "")


def readable(xml_text):
    """The prompts of an already-validated document as [(name, text)], for a model to read.

    The text is XML as the editor's Copy gives it: disabled nodes left out, enum references replaced
    by what they pick, no ids. Text is unescaped, so ``<lora:…>`` tags are as written. This is
    ``resolveNode`` and ``serialiseNode`` of ``prompt_tree.js``: change them together. Both run
    ``tests/prompt_resolve_cases.json``.
    """
    root = ET.fromstring(xml_text)
    by_id = {el.get("id"): el for el in root.iter() if el.get("id")}
    out = []
    for prompt in root:
        try:
            text = _readable(prompt, by_id)
        except ValueError:
            text = "[This prompt's enum references expand to too much to show]"
        out.append((prompt.get("name").strip(), text))
    return out


def save(xml_text, base_revision):
    """Validate and store ``xml_text``; return its revision.

    Raises ``ValueError`` (invalid) or ``Conflict`` (stale ``base_revision``).
    ``OSError`` from the write propagates.
    """
    validate(xml_text)
    if not xml_text.endswith("\n"):
        xml_text += "\n"
    with _lock:
        current = _read()
        current_rev = revision_of(current)
        if base_revision != current_rev:
            raise Conflict(current, current_rev)
        atomic_write_text(PROMPTS_FILE, xml_text)
    return revision_of(xml_text)


def replace(xml_text):
    """Store ``xml_text`` unconditionally (settings restore). Validates first."""
    validate(xml_text)
    if not xml_text.endswith("\n"):
        xml_text += "\n"
    with _lock:
        atomic_write_text(PROMPTS_FILE, xml_text)
    return revision_of(xml_text)
