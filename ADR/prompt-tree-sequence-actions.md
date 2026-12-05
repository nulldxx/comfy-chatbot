# ADR: Running a `/prompts` node as a sequence

## Decision
- A top-level `<prompt>` whose **name** contains "sequence" (any case) gets **Sequence**
  and **Video Sequence** at the top of its right-click menu.
- They run `/sequence <xml>` or `/video-sequence <xml>` through the ordinary command
  dispatcher, so `/iterations`, aliases, chat recording and input history behave as if
  the line had been typed.
- The XML is the whole prompt, wrapper included, as Copy gives it (disabled nodes out,
  enums replaced by their pick), but with **text unescaped**: it is read by Grok, and an
  escaped `&lt;lora:…&gt;` would not survive into the generated prompts.
- Greyed out while the Generate button is disabled, as typed commands are refused then.
