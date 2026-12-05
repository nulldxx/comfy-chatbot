"""The one handler that answers an ApiError raised anywhere under a route."""

from flask import jsonify


def handle_api_error(error):
    return jsonify({"error": error.message}), error.status
