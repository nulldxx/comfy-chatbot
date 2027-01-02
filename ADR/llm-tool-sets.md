# ADR: several tool sets in an LLM chat's answer, and today's date in all of them

Issues #31 and #32. Builds on `ADR/llm-tool-permissions.md`.

## Context

`basalt.chat` takes one object with `definitions` and `run`, and `WebTools` was the only one. More
tools are planned. Today's date was part of the web instructions, so a chat without web search had
to guess it.

## Decision

- **`ToolSet` (`llm_tools.py`) is the base of every set.** It checks for a cancel, refuses unknown
  tools and parses the model's JSON. A subclass adds `definitions`, `ability`, `instructions`,
  `card` (the permission question) and `call`.
- **`ToolSets` joins them for `basalt.chat`**, which needed no change. Each set has its own
  `GatedTools`, so a no to one ability leaves the others usable.
- **A tool that raises tells the model it failed**, and the answer goes on. Only the type of the
  exception is logged.
- **`_llm_tools` (`generation_service.py`) decides which sets an answer gets.**
- **Answers record what was done in `steps`**, one list for all sets, grouped by set. Each entry has a
  `kind`. Before, it was `web`; saved chats aren't rewritten, so readers accept both.
- **The page draws steps from a table, `STEP_KINDS`**, and skips a kind it doesn't know.
- **Calls that come to nothing are steps too**, of kind `failed` (`tool`, `error`, and the start of what
  the model `sent`). Before, only the model was told, so a failed call looked like an answer that had
  ignored the question. They cover calls a tool refused, tools that broke or don't exist, calls cut off
  or past the round limit (`basalt.chat` tells `tools.failed`), and calls written out as text in the
  answer, or only claimed there (`check_answer`, after `missed` has had the model try once more). A tool's result starting with "Error" is recorded unless the tool added a step
  of its own. A no from the user isn't a failure. `no_tools` marks an answer that was asked for again
  without tools because Basalt refused them. Only a tool's name is logged.
- **`WebTools` takes readable addresses only from `search` and `page` steps.** Another tool's step
  must not make an address readable.
- **Limits**: `MAX_TOOL_ROUNDS` is for the whole answer, as it bounds how long a turn keeps the GPU.
  A limit on calls belongs to the set, as `MAX_CALLS` does to `WebTools`.
- **Every chat is told the date**, right after its own instructions. Only the day, so that the prompt
  doesn't change with every turn. It follows `TZ`, and the image names `tzdata` for that.

## Consequences

- A chat without instructions now has a system message.
- `TZ` also moves the app's other local times, such as when a chat was saved.
- A page left open from before the upgrade doesn't show new answers' steps until it is reloaded.

## Not covered

- A set that needs no permission. `calculate` (#33) may want one.
- Keeping private tools apart from web access: see `ADR/llm-search-chats.md`.
