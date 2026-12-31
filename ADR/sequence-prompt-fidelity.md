# Keeping every master-prompt detail in /sequence

**Problem.** With long master prompts, `/sequence` sometimes left details out. The input
was never truncated. Our instructions only asked Grok to keep the "core subject, scene,
and overall style" and to vary "small details", which allows summarising.

**Decision** (`prompt_writer.py`):

- `_KEEP_EVERY_DETAIL`, shared by `/sequence` and the still `prompt` of
  `/video-sequence`, requires every concrete detail and `<lora:...>` tag in every prompt. Only
  what the master prompt leaves open may vary. Several scenes or actions are spread across
  the set, because each prompt is a single moment.
- `_EXPAND_XML`, also used by `/video-story`, tells the model to turn XML (a master prompt
  sent from `/prompts`) into prose. The detail rule used to say to copy any `<...>` tag,
  so some models kept the XML. Only `<lora:...>` and dialogue `<d>` tags may be written.
- The reply limit grows with the master prompt (`_prompt_budget`), since each prompt now
  restates it. A reply cut off by `max_tokens` fails to parse.
- The video `description` and `soundscape` rules are unchanged: the still already shows
  the appearance and setting.

**If results are worse**, revert this change. **If details still go missing**, try
`GROK_MODEL=grok-4-1-fast-reasoning`; it is slower, and the call times out at 90s.
