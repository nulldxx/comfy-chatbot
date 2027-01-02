# Plan: delete attachments that were never sent

An LLM chat's attachments upload when they are added. One that is removed again, or never sent, stays
in `.references/` and belongs to no chat, so deleting a chat doesn't delete it.

1. Name these uploads `…_attach_…` (`for=llm-chat` on `/api/upload-reference`), to tell them from the
   `/references` table's files, which an unsaved chat may be using.
2. `DELETE /api/attachments/<name>` deletes such a file, unless a saved chat or a question being
   answered has it. The page calls it on ✕, and for what is in the tray when the chat is left.
3. Once a day, when the chat list is read, delete leftovers over 7 days old that no chat has. If any
   chat can't be read, delete nothing.
4. A PDF's text goes with it.
