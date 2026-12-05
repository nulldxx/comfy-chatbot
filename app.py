"""comfy-chatbot's Flask application: create it, register the blueprints, wire the
two watchdogs. Routes live in routes/, Flask-free logic in services/.
"""

from flask import Flask

import archive_browse
import config
import idle_lock
from routes import BLUEPRINTS
from routes.errors import handle_api_error
from services import lockdown, volumes
from services.errors import ApiError

app = Flask(__name__)
app.secret_key = config.SECRET_KEY
# Touching app.logger installs Flask's handler on the "app" logger the services use.
app.logger  # noqa: B018
for blueprint in BLUEPRINTS:
    app.register_blueprint(blueprint)
app.register_error_handler(ApiError, handle_api_error)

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
