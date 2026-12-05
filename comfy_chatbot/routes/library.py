"""Prompt aliases, the prompt tree and macros."""

from flask import Blueprint, jsonify, request

from comfy_chatbot import prompt_store
from comfy_chatbot.persistence import (
    load_aliases,
    load_default_macro,
    load_macros,
    save_aliases,
    save_default_macro,
    save_macros,
)
from comfy_chatbot.routes.decorators import login_required, requires_output_storage

bp = Blueprint("library", __name__)


@bp.route("/api/aliases")
@login_required
@requires_output_storage
def api_aliases():
    return jsonify(load_aliases())


@bp.route("/api/aliases", methods=["POST"])
@login_required
@requires_output_storage
def api_alias_create():
    data = request.get_json(force=True) or {}
    alias_from = (data.get("from") or "").strip()
    alias_to   = (data.get("to")   or "").strip()
    if not alias_from:
        return jsonify({"error": "from is required"}), 400
    if not alias_to:
        return jsonify({"error": "to is required"}), 400
    if " " in alias_from or "/" in alias_from:
        return jsonify({"error": "alias name cannot contain spaces or slashes"}), 400
    aliases = load_aliases()
    updated = alias_from in aliases
    aliases[alias_from] = alias_to
    try:
        save_aliases(aliases)
    except OSError as e:
        return jsonify({"error": f"Could not save aliases: {e}"}), 500
    return jsonify({"ok": True, "from": alias_from, "to": alias_to, "updated": updated})


@bp.route("/api/aliases/<alias_from>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_alias_delete(alias_from):
    aliases = load_aliases()
    if alias_from not in aliases:
        return jsonify({"error": "Alias not found"}), 404
    del aliases[alias_from]
    try:
        save_aliases(aliases)
    except OSError as e:
        return jsonify({"error": f"Could not save aliases: {e}"}), 500
    return jsonify({"ok": True})


@bp.route("/api/prompts")
@login_required
@requires_output_storage
def api_prompts():
    try:
        xml_text, revision = prompt_store.load()
    except OSError as e:
        return jsonify({"error": f"Could not read prompts: {e}"}), 500
    return jsonify({"xml": xml_text, "revision": revision})


@bp.route("/api/prompts", methods=["PUT"])
@login_required
@requires_output_storage
def api_prompts_save():
    data = request.get_json(silent=True) or {}
    xml_text = data.get("xml")
    base = data.get("base_revision")
    if not isinstance(xml_text, str) or not isinstance(base, str):
        return jsonify({"error": "xml and base_revision are required"}), 400
    try:
        revision = prompt_store.save(xml_text, base)
    except prompt_store.Conflict as c:
        return jsonify({"error": "Prompts changed elsewhere",
                        "xml": c.xml, "revision": c.revision}), 409
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    except OSError as e:
        return jsonify({"error": f"Could not save prompts: {e}"}), 500
    return jsonify({"ok": True, "revision": revision})


@bp.route("/api/macros")
@login_required
@requires_output_storage
def api_macros():
    return jsonify(load_macros())


@bp.route("/api/macros", methods=["POST"])
@login_required
@requires_output_storage
def api_macro_create():
    data = request.json or {}
    name = (data.get("name") or "").strip()
    steps = data.get("steps") or []
    if not name or " " in name or "/" in name:
        return jsonify({"error": "Macro name cannot be empty or contain spaces/slashes"}), 400
    if not steps:
        return jsonify({"error": "Macro must have at least one step"}), 400
    macros = load_macros()
    updated = name in macros
    macros[name] = [s for s in steps if isinstance(s, str) and s.strip()]
    try:
        save_macros(macros)
    except OSError as e:
        return jsonify({"error": f"Could not save macros: {e}"}), 500
    return jsonify({"ok": True, "name": name, "updated": updated})


@bp.route("/api/macros/<macro_name>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_macro_delete(macro_name):
    macros = load_macros()
    if macro_name not in macros:
        return jsonify({"error": "Macro not found"}), 404
    del macros[macro_name]
    try:
        save_macros(macros)
    except OSError as e:
        return jsonify({"error": f"Could not save macros: {e}"}), 500
    # A default pointing at the deleted macro is now stale — clear it.
    if load_default_macro() == macro_name:
        save_default_macro(None)
    return jsonify({"ok": True})


@bp.route("/api/default-macro")
@login_required
@requires_output_storage
def api_default_macro():
    return jsonify({"name": load_default_macro()})


@bp.route("/api/default-macro", methods=["POST"])
@login_required
@requires_output_storage
def api_default_macro_set():
    data = request.json or {}
    name = data.get("name")
    if name is not None and not isinstance(name, str):
        return jsonify({"error": "name must be a string or null"}), 400
    name = (name or "").strip() or None
    if name is not None and name not in load_macros():
        return jsonify({"error": "Macro not found"}), 404
    try:
        save_default_macro(name)
    except OSError as e:
        return jsonify({"error": f"Could not save default macro: {e}"}), 500
    return jsonify({"ok": True, "name": name})
