# Picture proposals that came without a button

After several terse edits in one LLM chat ("make it blue", "other hand"), Qwen 4 answered "I've proposed…
Press the button to generate it", but no card appeared. It had made no tool call.

## Cause

Only the text of earlier answers was sent back to the model, without the calls that went with it. So it
saw itself answer one edit after another with a sentence and no call, and did the same. Each such answer
was one more bad example, so a chat that had started to fail went on failing.

## Decisions

**Past proposals are sent as the tool calls they were**, each with its result, before the answer's text
(`_proposal_calls`, `llm_chats.py`). Only when the request offers tools, as a model without them may refuse
such messages. The notes on what became of a proposal stay in the next user message. Other tools' calls
aren't sent back: their results are long, and no answer claims a button for them.

**An answer that lacks its call is asked for once more** (`ToolSets.missed`, used by `basalt.chat`). That is
one that claims a proposal (`ImageTools.claims`), or has a call written out in it or in the model's
thinking. A note after the question says what went wrong. The bad answer isn't sent along, as it would be
another example. If the second try is no better, the answer gets a `failed` step, which the page shows
as ⚠️. Chats from before this change have bad answers in them, so they need this most.

## Measured

A chat of 12 terse edits of one picture, on `qwen4-unbound` and `qwen4`:

| | Edits | Without a button |
|---|---|---|
| Before | 72 | 7, all from the sixth edit on |
| With the calls in the history | 72 | 0 |
| Both changes | 24 | 0 |
| Before, in a chat with four bad answers | 14 | 7 |
| Both changes, in such a chat | 14 | 0 (one was a fair question back to the user) |

## Limits

- `CLAIM_RE` knows only English, and the wordings seen from Qwen 4. Others pass unnoticed.
- If the user asks how to have an earlier proposal made, "press the button" is a right answer that is asked
  for again, and may get a ⚠️.
- A retried answer appears, is cleared and is written again.
- No call written in the thinking was seen in these tests. Checking for it is a precaution.
