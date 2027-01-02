"""Gallery media and saved chats."""

from pathlib import Path

from flask import Blueprint, jsonify, request, send_from_directory
from werkzeug.utils import secure_filename

from comfy_chatbot import attachments
from comfy_chatbot import config
from comfy_chatbot import media_metadata
from comfy_chatbot import seed_store
from comfy_chatbot.generation_service import (
    active_llm_images,
    active_llm_turn,
    answering_llm_chats,
    drop_llm_jobs,
    new_llm_chats,
    rename_and_retarget_session,
)
from comfy_chatbot.image_store import select_images
from comfy_chatbot.persistence import (
    delete_session,
    list_sessions,
    load_session,
    save_session,
    session_delete_preview,
    slugify,
)
from comfy_chatbot.routes.decorators import login_required, requires_output_storage

bp = Blueprint("gallery", __name__)


@bp.route("/images/<filename>")
@login_required
def serve_image(filename):
    response = send_from_directory(str(config.IMAGES_DIR), filename)
    response.headers["Cache-Control"] = "no-store"
    return response


@bp.route("/api/images")
@login_required
@requires_output_storage
def api_images():
    scope = "today" if request.args.get("filter") == "today" else "all"
    files = select_images(scope)
    files = sorted(files, key=lambda p: p.stat().st_mtime, reverse=True)
    return jsonify([f"/images/{p.name}" for p in files])


@bp.route("/api/images/<filename>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_delete_image(filename):
    safe = secure_filename(filename)
    if not safe or safe != filename:
        return jsonify({"error": "Invalid filename"}), 400
    path = config.IMAGES_DIR / safe
    if path.suffix.lower() not in config.MEDIA_EXTS:
        return jsonify({"error": "Invalid filename"}), 400
    if not path.is_file():
        return jsonify({"error": "Image not found"}), 404
    path.unlink()
    seed_store.forget(safe)
    return jsonify({"deleted": safe})


@bp.route("/api/images", methods=["DELETE"])
@login_required
@requires_output_storage
def api_delete_all_images():
    if not config.IMAGES_DIR.is_dir():
        return jsonify({"deleted": 0})
    deleted = 0
    failed = []
    for p in config.IMAGES_DIR.iterdir():
        if p.suffix.lower() not in config.MEDIA_EXTS:
            continue
        try:
            p.unlink()
            deleted += 1
        except OSError as exc:
            failed.append(f"{p.name}: {exc}")
    if failed:
        return jsonify({"deleted": deleted, "error": "; ".join(failed)}), 500
    seed_store.clear()
    return jsonify({"deleted": deleted})


@bp.route("/api/image-seed/<filename>")
@login_required
@requires_output_storage
def api_image_seed(filename):
    """Return the seed that produced one gallery file (or null).

    Backs the right-click "Copy seed" menu item: the client reads this, then sends
    it back as ``seed`` on the next generation so that image is reproduced. Like
    /api/last-seed the seed is a *string* — seeds range up to 2**64-1 and a JSON
    number would lose precision in the browser. parse_seed accepts the string.

    Unlike /api/last-seed this is per-file and survives a restart, so it answers
    "reproduce THAT image" rather than "reproduce whatever ran most recently".
    """
    safe = secure_filename(filename)
    if not safe or safe != filename:
        return jsonify({"error": "Invalid filename"}), 400
    if Path(safe).suffix.lower() not in config.MEDIA_EXTS:
        return jsonify({"error": "Invalid filename"}), 400
    return jsonify({"seed": seed_store.get_seed(safe)})


@bp.route("/api/image-metadata/<filename>")
@login_required
@requires_output_storage
def api_image_metadata(filename):
    """Return the generation metadata ComfyUI embedded in one gallery file.

    Backs the right-click "Inspect" menu item. ``summary`` lists the interesting
    literal inputs of the API graph (prompts, sampling, models, size); ``prompt``
    and ``workflow`` are the graphs themselves; ``other`` is any further text key.
    A file with nothing embedded (a JPG, say) is a 200 with an empty summary — the
    recorded ``seed`` from seed_store may still answer the usual question.
    """
    safe = secure_filename(filename)
    if not safe or safe != filename:
        return jsonify({"error": "Invalid filename"}), 400
    if Path(safe).suffix.lower() not in config.MEDIA_EXTS:
        return jsonify({"error": "Invalid filename"}), 400
    return media_metadata_response(config.IMAGES_DIR / safe, seed_store.get_seed(safe))


def media_metadata_response(path, seed):
    """The Inspect payload for one media file, or a 404 if it is gone."""
    try:
        st = path.stat()
    except OSError:
        return jsonify({"error": "Not found"}), 404
    if not path.is_file():
        return jsonify({"error": "Not found"}), 404
    data = media_metadata.inspect_file(path)
    data["file"] = {"name": path.name, "size": st.st_size, "mtime": st.st_mtime}
    data["seed"] = seed
    return jsonify(data)


@bp.route("/api/chats")
@login_required
@requires_output_storage
def api_chats_list():
    """Every saved chat, newest first; with ``?q=``, those containing all its words."""
    attachments.sweep_if_due()
    query = request.args.get("q", "")
    chats = list_sessions(query)
    if not query.strip():
        known = {chat["name"] for chat in chats}
        chats = [{"name": name, "kind": "llm", "saved_at": "", "image_count": 0,
                  "message_count": 1} for name in new_llm_chats() if name not in known] + chats
    answering = answering_llm_chats()
    for chat in chats:
        chat["answering"] = chat["name"] in answering
    return jsonify(chats)


@bp.route("/api/chats", methods=["POST"])
@login_required
@requires_output_storage
def api_chat_save():
    body = request.get_json(force=True) or {}
    raw_name = (body.get("name") or "").strip()
    name = slugify(raw_name)
    if not name:
        return jsonify({"error": "A valid chat name is required"}), 400
    try:
        save_session(name, body)
    except OSError as e:
        return jsonify({"error": f"Could not save chat: {e}"}), 500
    return jsonify({"ok": True, "name": name})


@bp.route("/api/chats/rename", methods=["POST"])
@login_required
@requires_output_storage
def api_chat_rename():
    """Rename a chat file (used by the sidebar to name/rename a chat).

    Moves the file and retargets any live sequence run writing to the old name
    atomically (rename_and_retarget_session), so a run in progress seamlessly
    continues appending into the new file and a FAILED rename (destination
    already exists) never leaves a job silently repointed at the wrong chat.
    """
    body = request.get_json(force=True) or {}
    src = slugify(body.get("from") or "")
    dst = slugify(body.get("to") or "")
    if not src or not dst:
        return jsonify({"error": "Both 'from' and 'to' names are required"}), 400
    if src == dst:
        return jsonify({"ok": True, "name": dst})
    try:
        rename_and_retarget_session(src, dst)
    except FileNotFoundError:
        # The temp chat may not have been written to disk yet (no image or
        # save has landed). Any live job was still retargeted, so treat as success.
        return jsonify({"ok": True, "name": dst})
    except FileExistsError:
        return jsonify({"error": "A chat with that name already exists"}), 409
    except OSError as e:
        return jsonify({"error": f"Could not rename chat: {e}"}), 500
    return jsonify({"ok": True, "name": dst})


@bp.route("/api/chats/<name>", methods=["GET"])
@login_required
@requires_output_storage
def api_chat_load(name):
    safe = secure_filename(name)
    if not safe or safe != name:
        return jsonify({"error": "Invalid chat name"}), 400
    try:
        data = load_session(safe)
    except FileNotFoundError:
        data = new_llm_chats().get(safe)
        if data is None:
            return jsonify({"error": "Chat not found"}), 404
    except Exception as e:
        return jsonify({"error": f"Could not read chat: {e}"}), 500
    if data.get("kind") == "llm":
        # An answer still being written: the client shows its question and rejoins it.
        data["active_turn"] = active_llm_turn(safe)
        data["active_images"] = active_llm_images(safe)
    return jsonify(data)


@bp.route("/api/chats/<name>/delete-preview")
@login_required
@requires_output_storage
def api_chat_delete_preview(name):
    """How much media deleting this chat would actually destroy.

    The sidebar asks on the 🗑 click so its confirm strip can quote a true number
    before an irreversible action; the list's own image_count can't, being
    len(sessionImages) with no disk check.
    """
    safe = secure_filename(name)
    if not safe or safe != name:
        return jsonify({"error": "Invalid chat name"}), 400
    try:
        return jsonify(session_delete_preview(safe))
    except FileNotFoundError:
        return jsonify({"error": "Chat not found"}), 404


@bp.route("/api/chats/<name>", methods=["DELETE"])
@login_required
@requires_output_storage
def api_chat_delete(name):
    """Delete a chat, and with ``?media=1`` the media it generated.

    Media still referenced by another chat is kept, and already-archived media is
    a no-op (archiving unlinks the gallery original). seed_store is pruned here
    rather than in persistence: seed_store imports persistence, so the reverse
    would be a circular import.
    """
    safe = secure_filename(name)
    if not safe or safe != name:
        return jsonify({"error": "Invalid chat name"}), 400
    delete_media = request.args.get("media") == "1"
    drop_llm_jobs(safe)
    try:
        result = delete_session(safe, delete_media=delete_media)
    except FileNotFoundError:
        return jsonify({"error": "Chat not found"}), 404
    for filename in result["deleted_media"]:
        seed_store.forget(filename)
    return jsonify({
        "ok": True,
        "deleted_media": len(result["deleted_media"]),
        "kept_shared": result["kept_shared"],
    })
