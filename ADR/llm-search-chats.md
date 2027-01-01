# ADR: search earlier chats from an LLM chat, kept apart from the web

Issue #34. Builds on `ADR/llm-tool-permissions.md` and `ADR/llm-tool-sets.md`.

## Context

The model couldn't look anything up in earlier chats, so "what did we decide about X last month?" had
no answer. Memory holds only short facts about the user.

Old chats are private, and web pages are untrusted. With both in one chat, a hostile page could have
the model put an old chat's text in a web search, as a query can be any text.

## Decision

- **No chat ever has both web access and private data.** Whichever the user allows first closes the
  other for the life of the chat, as what was read stays in the conversation. For the other, the user
  starts a new chat. Switching a chat from the web to private data was rejected: pages that it has
  already read could still mislead the model.
- **The rule is `shut_out` in `tool_permissions.py`**, and private abilities are listed in `PRIVATE`.
  It is checked twice: `_llm_tools` doesn't offer a closed set, and `GatedTools` refuses its calls. The
  second is needed because a new chat is offered both, and the definitions sent to the model stay the
  same for the whole answer. For this the gates of an answer share one `allowed` set.
- **The model is told the rule** (`ToolSets.notes`), so that it can choose, and can explain why it
  can't do the other.
- **Two tools, `search_chats` and `read_chat`** (`chat_tools.py`), under one permission. They are
  offered only if there is another LLM chat.
- **The search is the sidebar's** (`persistence.list_sessions`, now with `kind`). A result has the page
  that matches best, as long chats are read in pages like long documents (`documents.split_pages`).
- **Image chats are left out**: they hold mostly prompts, which #36 is about. So is the current chat,
  whose name is asked for at each call because it can be renamed during an answer.
- **Only listed names are opened**, so the model can't pass a path.
- Attachments are only named, and the steps of old answers left out. Results are marked as
  information, not instructions, as old answers may repeat hostile pages.

## Consequences

- A chat that has searched the web has to be replaced by a new one to search earlier chats, and the
  other way round. Both permission cards say so.
- Every answer in an app with other LLM chats carries two more tools and their instructions.

## Limits

- Words are matched exactly, and all of them must be there. There is no search by meaning.
- A yes covers all other LLM chats, and can't be taken back within the chat.
- An old chat's text could still make the model write a harmful link, which leaks only if the user
  clicks it. Pictures in answers are never loaded (`markdown.js`).
- An answer that quotes an old chat stays after that chat is deleted.
- Attached files and the web can still be used together; the web card warns about it (#37).
