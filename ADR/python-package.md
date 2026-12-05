# The Python modules live in a package (#20)

The Dockerfile copied each root module by name, so a new one that was not listed worked
locally and died on import in the container.

## Layout

- Every application module, with `routes/` and `services/`, is in `comfy_chatbot/`.
- `gunicorn.conf.py` stays at the root: it configures the server and is not part of the
  application.
- `templates/` and `static/` stay at the root, where ESLint, Jest and the theme assets
  expect them. `app.py` passes Flask their absolute paths.
- The Dockerfile has `COPY comfy_chatbot/ comfy_chatbot/` and runs
  `comfy_chatbot.app:app`. The entrypoint runs `python -m comfy_chatbot.agent_client`.

## Conventions

- Imports are absolute (`from comfy_chatbot import config`). Binding names are
  unchanged, so code that uses `config.X` reads as before.
- The services log to `comfy_chatbot.app`, the name Flask now gives `app.logger`.
- `tests/test_config.py` fails if a module other than `gunicorn.conf.py` appears at the
  root. It replaces the test that checked each module had its own `COPY` line.

## Deploying

Nothing in a compose file changes unless it overrides the container's command: an
override naming `app:app` must become `comfy_chatbot.app:app`.
