# Plan: move the Python modules into a package (#20)

The Dockerfile copies about two dozen root modules by name, so a new one that is not
listed works locally and fails in the container.

1. `git mv` every application module, plus `routes/` and `services/`, into
   `comfy_chatbot/`. `gunicorn.conf.py` (server configuration), `templates/` and
   `static/` stay at the root.
2. Rewrite imports to absolute `comfy_chatbot.…` ones, including the module strings
   tests pass to `patch()`.
3. Point Flask at the root `templates/` and `static/`. Update the logger name the
   services share with `app.logger`.
4. `Dockerfile`: `COPY comfy_chatbot/ comfy_chatbot/`, CMD `comfy_chatbot.app:app`.
   `docker-entrypoint.sh`: `python -m comfy_chatbot.agent_client`.
5. Replace the "every module is COPYed" test with one that forbids new root modules.
6. Update the workflows, the `adapt-workflow` validator, docs and `CLAUDE.md`.
7. Verify: lint, unit tests, container build, and the entrypoint's volume calls
   against a stand-in archive agent.
