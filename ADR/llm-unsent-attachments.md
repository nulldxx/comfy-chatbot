# ADR: deleting attachments that were never sent

Builds on `ADR/llm-chats.md` and `ADR/chat-delete-removes-media.md`.

## Context

An LLM chat's attachments upload when they are added. One that was removed again, or never sent,
stayed in `.references/` for good: it belongs to no chat, so deleting a chat didn't delete it.

## Decision

**The page deletes what it drops**: on ✕, when an upload finishes after its ✕, and for whatever is
waiting when the chat is left. It calls `DELETE /api/attachments/<name>` (`attachments.py`).

**The server decides.** It keeps a file that a saved chat or a question being answered has. The page
can be wrong: if the connection drops while a question is sent, its files go back in the tray though
the server is answering it.

**Uploads for LLM chats have `_attach_` in their names**, and only those can be deleted this way. The
`/references` table stores its files in the same place, and an unsaved chat may be using one.

**A daily sweep takes the rest**, such as files left by a closed tab. It runs when the chat list is
read, and deletes files over 7 days old that no chat has. Older uploads have no `_attach_`, so
pictures, documents and data files count without it: the table never stores those there.

**If any chat can't be read, nothing is deleted**, as its files would look unused.

## Consequences

- A page left open for over a week with unsent files loses them.
- Videos left unsent before this change stay, as they can't be told from the table's.
- Files the `/references` table no longer uses are still not cleared out.
