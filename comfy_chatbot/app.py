"""comfy-chatbot's Flask application: create it, register the blueprints, wire the
two watchdogs. Routes live in routes/, Flask-free logic in services/. templates/ and static/ stay
at the repository root, beside this package.
"""

from pathlib import Path

from comfy_chatbot import archive_browse
from comfy_chatbot import config
from comfy_chatbot import idle_lock
from comfy_chatbot.privacy import PrivateFlask, forbid_storing
from comfy_chatbot.routes import BLUEPRINTS
from comfy_chatbot.routes.errors import handle_api_error
from comfy_chatbot.services import lockdown, volumes
from comfy_chatbot.services.errors import ApiError

ROOT = Path(__file__).resolve().parent.parent

app = PrivateFlask(__name__, template_folder=str(ROOT / "templates"),
                   static_folder=str(ROOT / "static"))
app.secret_key = config.SECRET_KEY
# Touching app.logger installs Flask's handler on the logger the services use.
app.logger  # noqa: B018
for blueprint in BLUEPRINTS:
    app.register_blueprint(blueprint)
app.register_error_handler(ApiError, handle_api_error)
app.after_request(forbid_storing)

print(f"comfy-chatbot starting — build {config.BUILD_VERSION}", flush=True)

# Configuration only: the watchdog threads are not started here. gunicorn preloads
# the app, so they must be created post-fork; idle_lock.mark_activity() and
# archive_browse.touch() do that on first use.
idle_lock.configure(config.IDLE_TIMEOUT_SECONDS, lockdown.idle_lock_down,
                    lockdown.idle_busy)
archive_browse.configure(config.ARCHIVE_BROWSE_TIMEOUT_SECONDS,
                         volumes.archive_browse_expired)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000, debug=False)
