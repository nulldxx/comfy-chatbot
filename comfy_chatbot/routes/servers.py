"""ComfyUI servers and the LoRA and workflow catalogues."""

import json
from functools import partial

from flask import Blueprint, jsonify, request

from comfy_chatbot import basalt
from comfy_chatbot import catalogue
from comfy_chatbot import config
from comfy_chatbot import generation_service
from comfy_chatbot import gpu_engine
from comfy_chatbot import server_status
from comfy_chatbot.ComfyServer import ComfyServer
from comfy_chatbot.routes import parsers
from comfy_chatbot.routes.decorators import login_required

bp = Blueprint("servers", __name__)


@bp.route("/api/loras")
@login_required
def api_loras():
    return jsonify(catalogue.load_loras_result())


@bp.route("/api/servers")
@login_required
def api_servers():
    return jsonify(catalogue.server_catalogue_with_default())


@bp.route("/api/server-status")
@login_required
def api_server_status():
    """Liveness of every catalogue server, for the /server-status panel.

    Two independent readings per server (see server_status.py): ComfyUI itself,
    which answers whether or not anything manages it, and the ComfyTray REST API
    on the same host at COMFY_TRAY_PORT. A server with no tray reports
    ``tray.reachable: False`` — an unmanaged server is a normal state, and the
    client just withholds its start/stop buttons.

    Nothing here touches IMAGES_DIR, so no @requires_output_storage: the panel is
    meant to work in exactly the situations where things are broken.
    """
    return jsonify({
        "tray_port": config.COMFY_TRAY_PORT,
        "servers": server_status.probe_all(catalogue.server_catalogue_with_default()),
    })


@bp.route("/api/server-power", methods=["POST"])
@login_required
def api_server_power():
    """Start or stop ComfyUI, or Basalt (``engine: "basalt"``), on a catalogue server
    via its ComfyTray. Starting Basalt unloads ComfyUI's models first, and is refused with
    409 while ComfyUI has work.

    The requested server must be one the catalogue names. Unlike /api/purge,
    which forwards to whatever address it is given, this route can *spawn a
    process* on the far end, so it will only ever post to a host the appliance
    already knows about.

    The returned status is a hint, not the final state: ComfyTray's start returns
    as soon as the process is spawned, so ``running`` goes true seconds before
    ComfyUI is listening. The client re-polls /api/server-status for the truth.
    """
    data = request.get_json(force=True, silent=True) or {}
    action = (data.get("action") or "").strip().lower()
    if action not in server_status.TRAY_ACTIONS:
        return jsonify({"error": "Action must be 'start' or 'stop'"}), 400

    engine = data.get("engine") or "comfy"
    if engine not in ("comfy", "basalt"):
        return jsonify({"error": "Engine must be 'comfy' or 'basalt'"}), 400

    address = (data.get("server") or "").strip()
    entry = next((e for e in catalogue.server_catalogue_with_default()
                  if f"{e.get('host')}:{e.get('port')}" == address), None)
    if entry is None:
        return jsonify({"error": f"Unknown server: {address or '(none)'}"}), 404

    try:
        if engine == "basalt" and action == "start":
            status = gpu_engine.request_basalt(entry["host"], generation_service.busy_job_on)
        else:
            status = server_status.tray_power(entry["host"], action, engine=engine)
    except gpu_engine.EngineBusy as e:
        return jsonify({"error": str(e)}), 409
    except (gpu_engine.EngineError, server_status.TrayError) as e:
        return jsonify({"error": str(e)}), 502
    return jsonify({"server": address, "action": action, "engine": engine, "tray": status})


@bp.route("/api/server-auto-purge", methods=["POST"])
@login_required
def api_server_auto_purge():
    """Switch idle GPU auto-purge on or off for one catalogue server.

    Stored as ``auto_purge`` on the server's servers.json entry (absent = on).
    Like /api/server-power, only a server the catalogue names is accepted.
    Switching it off also cancels a purge already pending for that server.
    """
    data = request.get_json(force=True, silent=True) or {}
    enabled = data.get("enabled")
    if not isinstance(enabled, bool):
        return jsonify({"error": "'enabled' must be true or false"}), 400
    address = (data.get("server") or "").strip()
    try:
        entry = catalogue.set_server_auto_purge(address, enabled)
    except OSError as e:
        return jsonify({"error": f"Could not save servers.json: {e}"}), 500
    if entry is None:
        return jsonify({"error": f"Unknown server: {address or '(none)'}"}), 404
    if not enabled:
        generation_service.cancel_auto_purge(address)
    return jsonify({"server": address, "auto_purge": enabled})


@bp.route("/api/add-server", methods=["POST"])
@login_required
def api_add_server():
    data = request.get_json(force=True)
    name = (data.get("name") or "").strip()
    host = (data.get("host") or "").strip()
    os_type = (data.get("os") or "").strip().lower()
    try:
        port = int(data.get("port", 0))
        if port < 1 or port > 65535:
            raise ValueError
    except (ValueError, TypeError):
        return jsonify({"error": "Port must be a number between 1 and 65535"}), 400

    if not name:
        return jsonify({"error": "Name is required"}), 400
    if not host:
        return jsonify({"error": "Host is required"}), 400
    if os_type not in ("unix", "windows"):
        return jsonify({"error": "OS must be 'unix' or 'windows'"}), 400

    servers_file = config.COMFY_WORKFLOW_DIR / "servers.json"
    servers = catalogue.load_server_catalogue()

    entry = {"name": name, "host": host, "port": port, "os": os_type}
    # Re-adding a server by name keeps its auto-purge choice.
    previous = next((s for s in servers if s.get("name") == name), None)
    if previous is not None and isinstance(previous.get("auto_purge"), bool):
        entry["auto_purge"] = previous["auto_purge"]
    servers = [s for s in servers if s.get("name") != name]
    servers.append(entry)

    try:
        servers_file.write_text(json.dumps({"servers": servers}, indent=2))
    except OSError as e:
        return jsonify({"error": f"Could not save servers.json: {e}"}), 500

    return jsonify(entry)


@bp.route("/api/purge", methods=["POST"])
@login_required
def api_purge():
    server_address = (request.get_json(force=True, silent=True) or {}).get("server") or config.COMFY_SERVER
    try:
        ComfyServer(server_address).free_memory()
    except Exception as e:
        return jsonify({"error": str(e)}), 502
    generation_service.cancel_auto_purge(server_address)
    return jsonify({"ok": True})


def _list_workflows(kind):
    return jsonify(catalogue.list_workflows(kind))


# /api/workflows and /api/<kind>-workflows, one per entry in the table.
for _kind in config.WORKFLOW_KINDS.values():
    bp.add_url_rule(_kind.listing_url, f"api_{_kind.key}_workflows",
                    login_required(partial(_list_workflows, _kind.key)))


@bp.route("/api/llm-models")
@login_required
def api_llm_models():
    """The Basalt models /llm can offer on the chat's server: {models, default, running}.

    Never starts Basalt, since that unloads ComfyUI's models. While it is down these are the models
    it had last time, and ``running`` is false.
    """
    address, _ = parsers.server_target(request.args)
    return jsonify(basalt.list_models(gpu_engine.host_of(address)))


@bp.route("/api/workflow-variants/<kind>/<path:name>")
@login_required
def api_workflow_variants(kind, name):
    """Alternate models a single workflow offers, for the third level of the picker.

    Fetched lazily when a workflow is clicked rather than folded into the listing
    endpoints, which would mean parsing every template on every picker open. A workflow
    that declares none answers [] and the picker just selects it, exactly as before.
    """
    entry = config.WORKFLOW_KINDS.get(kind)
    if entry is None:
        return jsonify({"error": f"Unknown workflow kind: {kind}"}), 404
    return jsonify({"variants": catalogue.list_workflow_variants(entry.directory, name)})
