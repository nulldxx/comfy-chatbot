# LLM chats: today's date always (#32), and several tool sets in one answer (#31)

## Context

- **#32**: the model is told the date only inside `_web_instructions()`, so without web tools it guesses ages, weekdays and "how long until".
- **#31**: `start_llm_chat_turn` can pass `basalt.chat` only one tool set, `WebTools`. Issues #33–#36 and #39 add more. `GatedTools` (bc7bcee) already wraps one set with permission; what is missing is combining sets, and a place for the code they all need.

Web search should behave as it does now. No new tool is added here.

## Part 1: the date (#32), own commit

- `comfy_chatbot/llm_chats.py`: take "Today is …" out of `_web_instructions()`. `basalt_messages` always adds it, right after the chat's own instructions: instructions, date, memories, tools. Only the day is given, so the prompt stays the same between turns.
- Chats without instructions now have a system message. `basalt._drop_oldest` already keeps it. Title and memory-check requests are unchanged.
- **Time zone**: neither the example nor the live compose file sets `TZ`, so the date is UTC and wrong for an hour after midnight in BST.
  - `Dockerfile`: name `tzdata` in the `apk add`, rather than rely on the base image having it.
  - `docker-compose.yml`: `TZ=${TZ:-UTC}` with a comment; mention it in `README.md`.
  - Live file `~/dot-files/docker-compose/comfy-chatbot.yml`: add `TZ=Europe/London`, as part of the deploy. This also moves the app's other local times (chat save times, log times) by an hour in summer.

## Part 2: several tool sets (#31), own commit

**New `comfy_chatbot/llm_tools.py`** (no Flask):
- `ToolSet`, the base class: takes `cancel_event` and `on_progress`, and has `definitions`, `ability`, `instructions` and `steps`. Its `run(name, arguments)` does the cancel check, the "no tool called …" reply and the JSON parsing (anything but an object counts as `{}`), then calls the subclass.
- `ToolSets(gates)`, what `basalt.chat` gets:
  - joins `definitions`, and raises on a duplicate tool name
  - sends each `run` to the set that owns the name
  - gives `instructions`, `steps`, `allowed` and `called` across all sets
  - turns an unexpected exception into error text for the model, logging only the exception's type. `JobCancelled` still goes through.

**Changes**
- `web_tools.py`: `WebTools` extends `ToolSet`, and the web paragraph moves here as `instructions`. `_known` reads an earlier answer's `steps`, or `web` in old chats, and **only `search` and `page` steps**, so a later tool can't make an address readable.
- `tool_permissions.py`: `GatedTools` keeps its logic; each set gets its own, so a no to one ability doesn't refuse another.
- `generation_service.py`: a small helper builds the available sets, or `None` if there are none. `start_llm_chat_turn` uses `ToolSets` for the prompt, the steps and the permissions. The retry without tools stays.
- `llm_chats.py`: `basalt_messages(web=…)` becomes `instructions=…`, a list of paragraphs, empty when tools are off.
- `basalt.py`: docstring only.

**Record of what was done**
- New answers, and the `done` event, carry `steps` instead of `web`: one list, each entry with its `kind`.
- Saved chats are not rewritten; readers accept `web` too.
- `static/js/llm_chat.js`: `webSteps` becomes `toolSteps`, driven by a small table per `kind` (icon, singular, plural, how to draw a row). Old and new answers look the same as today. A kind the page doesn't know is skipped.

**Limits**
- `MAX_TOOL_ROUNDS` (6) stays for the whole answer, as it bounds how long a turn holds the GPU.
- `MAX_CALLS` (12) stays inside `WebTools`, so other tools don't use up the web allowance.

## Tests

- `tests/test_llm_chats.py`: the date appears exactly once with web on, web off, and after a model refuses tools. Update tests that expect no system message, and `web` → `steps`. Add a turn with two sets, each asking for its own permission.
- New `tests/test_llm_tools.py`: routing, duplicate names, unknown tool, bad JSON, a failing tool, cancelling, a no to one set leaving the other usable.
- `tests/test_web_tools.py`: addresses from `steps` and from old `web`; a `url` in another kind of step stays unreadable.
- `tests/js/llm_chat.test.js`: `steps`, old `web`, an unknown kind.

## Order of work

1. Save this plan as `plans/llm-tool-sets-and-date.md` and commit it.
2. Part 1, then Part 2, each with its tests.
3. Replace the plan with `ADR/llm-tool-sets.md`. Update the "Not covered" and date lines in `ADR/llm-tool-permissions.md`, and the LLM tool sections of `CLAUDE.md`.
4. Release with `push-to-portainer`, **asking before the live compose edit and the redeploy**. Close #31 and #32 once released.

## Verification

- `./scripts/lint`, `python -m unittest discover tests/`, `npm run test:js`, and `node --check static/js/llm_chat.js`.
- Build the image and run `date` in it with `TZ=Europe/London` and a summer timestamp, to show BST works.
- `./scripts/test-all`'s container step fails on this machine because another app holds port 5000; CI covers it.
- After the deploy, on a real model: ask "what day is it?" in a new chat; search the web and check the permission card and the folded steps; open an old chat with web lookups and check they still show. Repeat the last one on `/chat`.
