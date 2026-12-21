import re
import json

from comfy_chatbot import config
from comfy_chatbot.config import COMFY_WORKFLOW_DIR, COMFY_LORAS_FILE, COMFY_SERVER, COMFY_SERVER_OS
from comfy_chatbot.services.errors import ApiError
from comfy_chatbot.workflow import (
    LORA_TAG_RE, WORKFLOW_VARIANT_SEP,
    fill_placeholders_for_validation, model_variant_labels, split_workflow_variant,
)


def load_server_catalogue():
    servers_file = COMFY_WORKFLOW_DIR / "servers.json"
    if not servers_file.is_file():
        return []
    try:
        return json.loads(servers_file.read_text()).get("servers", [])
    except Exception:
        return []


def server_catalogue_with_default():
    """The server list the UI works from: servers.json, or one entry synthesised
    from the COMFY_SERVER env default when the file is absent or empty.

    Shared by /api/servers (the /server picker) and /api/server-status so the two
    can never disagree about which servers exist — and so /api/server-power has a
    single authoritative list to check a requested host against.
    """
    servers = load_server_catalogue()
    if servers:
        return servers
    host, _, port = COMFY_SERVER.rpartition(":")
    return [{"name": "default", "host": host or COMFY_SERVER,
             "port": int(port or 8000), "os": COMFY_SERVER_OS}]


def _entry_address(entry):
    return f"{entry.get('host')}:{entry.get('port')}"


def server_auto_purge_enabled(address):
    """Whether idle auto-purge applies to the server at ``host:port``.

    Per-server flag in servers.json (``auto_purge``). Absent means on, and so does
    an address the catalogue doesn't name or a catalogue that can't be read — the
    flag only ever opts a known server *out*.
    """
    try:
        for entry in server_catalogue_with_default():
            if _entry_address(entry) == address:
                return entry.get("auto_purge", True) is not False
    except Exception:
        pass
    return True


def set_server_auto_purge(address, enabled):
    """Set ``auto_purge`` on the catalogue entry at ``host:port`` and save
    servers.json. Returns the updated entry, or None if no entry matches.

    Works from server_catalogue_with_default(), so toggling the synthesised
    COMFY_SERVER default writes it out as a real servers.json entry.
    """
    servers = server_catalogue_with_default()
    entry = next((e for e in servers if _entry_address(e) == address), None)
    if entry is None:
        return None
    entry["auto_purge"] = bool(enabled)
    (COMFY_WORKFLOW_DIR / "servers.json").write_text(
        json.dumps({"servers": servers}, indent=2))
    return entry


def parse_strength(value, default=0.8):
    """Coerce a suggested_strength into a float.

    Accepts a number, a numeric string (``"0.8"``), or a hyphenated range
    (``"0.8-1.2"``), which resolves to the average of its endpoints. Falsy
    values (None, ``""``, 0) fall back to ``default``. Raises ``ValueError``
    on anything unparseable.
    """
    if not value:
        return default
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    if not text:
        return default
    try:
        return float(text)
    except ValueError:
        pass
    m = re.match(r'^(-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)$', text)
    if m:
        return round((float(m.group(1)) + float(m.group(2))) / 2, 4)
    raise ValueError(f"invalid strength value: {value!r}")


def load_loras_result():
    """Load the LoRA catalogue, returning ``{"loras": [...], "error": str|None}``.

    A missing file is not an error — LoRAs are optional. A present-but-broken
    file (unreadable, not valid JSON, or an entry with an unparseable
    ``suggested_strength``) yields whatever entries did parse plus a
    human-readable error for the UI to surface at session start. Individual
    bad entries are skipped rather than wiping out the whole catalogue.
    """
    if not COMFY_LORAS_FILE.is_file():
        return {"loras": [], "error": None}
    try:
        data = json.loads(COMFY_LORAS_FILE.read_text())
    except Exception as exc:
        return {"loras": [], "error": f"Could not read LoRA file {COMFY_LORAS_FILE.name}: {exc}"}
    if not isinstance(data, dict):
        return {"loras": [], "error": f"LoRA file {COMFY_LORAS_FILE.name} must be a JSON object of name → metadata."}

    loras, bad = [], []
    for name, meta in data.items():
        meta = meta if isinstance(meta, dict) else {}
        try:
            strength = parse_strength(meta.get("suggested_strength"))
        except (ValueError, TypeError):
            bad.append(f"{name} ({meta.get('suggested_strength')!r})")
            continue
        loras.append({
            "name": name,
            "strength": strength,
            "triggers": meta.get("active_triggers") or "",
        })

    error = None
    if bad:
        error = f"{len(bad)} LoRA(s) had an invalid suggested_strength and were skipped: {', '.join(bad)}"
    return {"loras": loras, "error": error}


def load_loras():
    return load_loras_result()["loras"]


def lora_catalogue_strength(name):
    for entry in load_loras():
        if entry.get("name") == name:
            return str(entry["strength"])
    return None


def parse_loras_from_prompt(text):
    """Strip <lora:name> / <lora:name:strength> tags and return (clean_prompt, [(name, strength)])."""
    loras = []

    def replacer(m):
        name = m.group(1)
        strength = m.group(2) or lora_catalogue_strength(name) or "1.0"
        loras.append((name, strength))
        return ""

    clean = LORA_TAG_RE.sub(replacer, text).strip()
    # Collapse any double-spaces left by removed tags
    clean = re.sub(r'  +', ' ', clean)
    return clean, loras


def list_workflow_names(base_dir):
    """Relative '/'-joined workflow names (no .json) found recursively under base_dir."""
    if not base_dir.is_dir():
        return []
    return sorted(
        f.relative_to(base_dir).with_suffix("").as_posix()
        for f in base_dir.glob("**/*.json")
    )


def list_workflows(kind):
    """The workflow names of one kind (a key of config.WORKFLOW_KINDS)."""
    return list_workflow_names(config.WORKFLOW_KINDS[kind].directory)


def resolve_workflow_path(base_dir, workflow_name):
    """Resolve a workflow name to its template file, confined to ``base_dir``.

    ``workflow_name`` is client-supplied and may name a subfolder, so a "../" must not be
    allowed to escape the directory. Any ``@model`` variant suffix is stripped first (see
    split_workflow_variant): the model is a choice WITHIN a template, not part of its
    path. A name whose own filename contains an "@" still resolves, because the suffixed
    form is only preferred when that file actually exists.

    Raises FileNotFoundError if there is no such template under base_dir.
    """
    base_dir = base_dir.resolve()

    def _candidate(name):
        with_ext = name if name.endswith(".json") else f"{name}.json"
        path = (base_dir / with_ext).resolve()
        if path.is_relative_to(base_dir) and path.is_file():
            return path
        return None

    base, variant = split_workflow_variant(workflow_name)
    if variant is not None:
        path = _candidate(base)
        if path is not None:
            return path, variant
    path = _candidate(workflow_name)
    if path is None:
        raise FileNotFoundError(f"Workflow template not found: {workflow_name}")
    return path, None


def list_workflow_variants(base_dir, workflow_name):
    """Selectable model labels declared by a workflow, or [] if it declares none.

    Backs the third level of the /workflows drill-down. A raw template is not valid JSON
    (it still holds <PROMPT> and friends), so it is run through the same dummy-value
    substitution startup validation uses before parsing. Anything that goes wrong —
    missing file, unparseable template, a UI-format export whose nodes carry no
    class_type, mismatched alternate lists — yields [], so the picker simply shows no
    extra level rather than erroring on a template it can't introspect.
    """
    try:
        path, _ = resolve_workflow_path(base_dir, workflow_name)
        graph = json.loads(fill_placeholders_for_validation(path.read_text()))
        if not isinstance(graph, dict):
            return []
        return model_variant_labels(graph)
    except Exception:
        return []


def llm_model_node(workflow_name):
    """(class_type, model) of the node that answers in an llm/ workflow: the one whose
    ``prompt`` is <PROMPT>, with a literal ``model`` next to it. That is the node a picked
    model is written into (generation_pipeline._apply_llm_overrides).
    """
    try:
        path, _ = resolve_workflow_path(config.WORKFLOW_KINDS["llm"].directory, workflow_name)
        # The dummy fill turns every string token, <PROMPT> included, into "placeholder".
        graph = json.loads(fill_placeholders_for_validation(path.read_text()))
    except (OSError, ValueError) as e:
        raise ApiError(f"Could not read the LLM workflow {workflow_name}: {e}") from e
    for node in graph.values() if isinstance(graph, dict) else ():
        inputs = (node.get("inputs") if isinstance(node, dict) else None) or {}
        if (isinstance(inputs, dict) and inputs.get("prompt") == "placeholder"
                and isinstance(inputs.get("model"), str)):
            return node.get("class_type", ""), inputs["model"]
    raise ApiError(f"The LLM workflow {workflow_name} has no model input next to its "
                   "<PROMPT>, so its model can't be changed")


def resolve_workflow(workflow_name, available, kind):
    """Validate a workflow name against an allowlist and return the resolved name.

    A resolved name keeps any ``@model`` variant suffix: only the workflow part is
    checked against the allowlist, and the model itself is validated later against the
    parsed graph (see workflow.select_model_variant), which is the only place that knows
    what the template offers. No name picks the first available.
    """
    if workflow_name:
        name = workflow_name[:-5] if workflow_name.endswith(".json") else workflow_name
        if name not in available:
            # Not a literal filename — try it as "workflow@model" before rejecting it.
            base, variant = split_workflow_variant(name)
            if variant is None or base not in available:
                raise ApiError(f"Unknown {kind} workflow: {workflow_name}")
            return f"{base}{WORKFLOW_VARIANT_SEP}{variant}"
        return name
    if available:
        return available[0]
    raise ApiError(f"No {kind} workflows available")
