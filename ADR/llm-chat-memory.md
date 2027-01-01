# ADR: memory in LLM chats

## Context

Every LLM chat started from nothing, so the user had to say again who they are, what they use and
how they like answers.

## Decision

- **One list of short facts** for all LLM chats, in `.memories.json` on the encrypted volume
  (`memory_store.py`). At most 100 entries of 300 characters, as all of them are sent with every
  question, in the system prompt after the chat's own instructions, which win.
- **It grows by itself.** After an answer is saved, the turn's job asks the same model, with
  thinking off, which memories the newest message adds, updates or removes. This handles "remember…"
  and "forget…" too.
- **That check sees only what the user typed**, never an answer, a web page or an attachment. A
  hostile page could otherwise plant a memory that every later chat is given. For the same reason
  there is no `remember` tool for the model to call while it answers.
- **The model must name what is pasted before it decides** (`pasted` in its reply, otherwise
  unused), as pasted text arrives as the user's own message.
  With this, qwen4-unbound, the default, got all 20 sample messages right, four of them only
  pasted or quoted text.
- **Changes are shown under the answer, each with Undo.** An undo, like an edit in the panel, says
  what text it expects (`was`) and is refused if the memory has changed since.
- **A 🧠 panel on both pages** lists the memories to edit, add and delete, and holds the chat's
  switch, which covers both using memory and adding to it. It is on in a new chat, and off in chats
  from before memory existed.
- **The check can never cost the answer.** A failure, an unusable reply or Stop changes nothing. A
  stopped answer isn't checked.
- **A file that can't be read is an error, not an empty list**, which the next change would save.
  Answers go on without memory; *Delete all* starts again.
- Memories are in `/api/settings-backup`, and restoring one replaces the list.

## Consequences

- The next question waits for the check. On mordor it took about half a second.
- The note isn't saved with the chat, so it is missed if the page was closed. The panel has the list.
- Deleting a chat doesn't delete what was learned from it.
- Memories go into the prompt of chats with web search on. The model is told to keep personal
  details out of searches, but nothing enforces that.
- Gemma 4 still takes pasted text that says "I" or "the user" to be about the user. This was
  accepted, as Qwen is the default; the note's Undo is the remedy.

## Not covered

Searching old chats (see `ADR/llm-search-chats.md`), learning from chats that already exist, and `/llm`, sequences and stories.
