"""The error a request parser raises. Flask turns it into JSON (routes/errors.py)."""


class ApiError(Exception):
    """A request that cannot be served: ``message`` is shown to the user."""

    def __init__(self, message, status=400):
        super().__init__(message)
        self.message = message
        self.status = status
