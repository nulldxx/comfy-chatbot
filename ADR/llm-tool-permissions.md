# ADR: tools in LLM chats ask permission on first use

Replaces the 🌐 switch of `ADR/llm-web-search.md`.

## Context

Web access was a switch in the chat's header, off by default. More abilities are planned, and a
button for each wouldn't fit, least of all on a phone. The user also had to know in advance that a
question would need the web.

## Decision

- **Every ability is offered to the model, and the chat asks the first time one is used.** A card
  in the answer shows the very query or address about to be sent, as that is what leaves the box.
- **A yes is for an ability, not a tool, and lasts for the life of the chat.** "web" covers
  `web_search` and `read_page`.
- **A no lasts for one answer.** The model is told, and answers without the tool. With no switch, a
  lasting no could never be taken back.
- **No reply in 5 minutes counts as no** (`TOOL_PERMISSION_TIMEOUT`). Until then the turn keeps
  ComfyUI off the GPU and, as a running job, the idle lock from running.
- **`GatedTools` (`tool_permissions.py`) wraps a tool set**, so `basalt.chat` knows nothing of it. One
  lasts a whole turn. A call that would only fail is passed on without asking.
- **`allowed` is a field of the chat's document, not of `settings`.** Pages send `settings` whole, so
  an old tab could otherwise undo or make up a permission. It is saved as soon as it is given, or
  with the first answer of a new chat.
- **The job's stream carries the question** (`permission`, `permission_closed`), so a reload or a
  second page shows it if it is still open. The first answer counts; a later one gets 409.
- **Chats that had the switch on stay allowed**: `llm_chats.load` converts them.
- **A model that refuses tools is asked again without them**, unless one has already run. Before,
  only chats with the switch on sent tools at all.

## Consequences

- Where `SEARXNG_URL` is set, every LLM chat carries the web tools and their instructions, which
  include today's date.
- A yes can't be taken back within a chat. Start a new one.
- A new chat whose first answer fails after a yes has no file, so it asks again.

## Not covered

More than one tool set in an answer (issue #31).
