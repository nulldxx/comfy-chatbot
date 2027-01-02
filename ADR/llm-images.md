# Generate and edit images from LLM chats (#35)

An LLM chat can propose a picture, or a change to one in the chat. The model writes the prompt, and
the user presses **Make picture**. The result is saved with the chat, and the model sees it with the
next message.

## Decisions

**A tool call only records a proposal.** Basalt and ComfyUI share one GPU. A tool that waited for a
picture would wait for its own answer to end, which is a deadlock. Nor should a model, or a web page
it read, be able to start work on the GPU. So nothing is generated without a click, and the tools
don't ask for permission: the button is the permission.

**The model writes the prompts.** The live edit template has no prompt rewriter, and the image model
sees nothing of the conversation. `ImageTools.instructions` has a short guide for each model,
condensed from their makers' own:

- new pictures: Krea 2's `docs/expansion.txt`;
- edits: Qwen-Image 2.1's `prompt_rewrite/prompts/system_prompt_edit.txt`. Its least obvious rule is
  that what should stay is *named, not described*, because a described thing gets redrawn.

**The server picks workflow and LoRAs** (`LLM_IMAGE_WORKFLOW`, `LLM_IMAGE_LORAS`,
`LLM_EDIT_WORKFLOW`). LoRA tags that the model writes are removed. Those the user types in the card
count, and win over the same LoRA in the setting. The setting isn't used for edits, as the LoRAs of
one model don't fit another.

## How it works

- `image_tools.py` has the tools `generate_image` and `edit_image` (only if the chat has a picture).
  Each adds a step `{kind: "image", id, prompt, shape | source, files: []}` to the answer.
  An edit can use several pictures: `ADR/llm-multi-image-edits.md`.
- `POST /api/llm-chats/<name>/images` `{id, prompt}` looks the proposal up in the saved chat and starts
  an ordinary image job (`start_llm_image`). Progress, cancelling, `/jobs`, seeds and the GPU handover
  come with that. The handover waits for an answer that is being written.
- `run_generation` calls the job's `save` before "done". `llm_chats.add_images` puts the files in the
  step, under whatever name the chat has by then. If the chat was deleted, so are the files.
- A source over 2048 px is turned as its EXIF says and shrunk into a temporary copy, because the edit
  template renders at the size of its source.
- Pictures are gallery files, `/images/…`, so the right-click menu works on them. Deleting the chat
  deletes them unless another chat has them (`session_media_filenames`).
- **Names** (`picture-1.png`) are given when a picture is saved, and `named_files` reserves them before
  naming attachments. Otherwise a picture made late would rename an attachment.
- **What the model sees**: the next user message begins with a note on each proposal of the answer
  before it, and carries its pictures. The notes aren't in the answer, or the model would learn to
  write them.
- **A question asked while the chat's picture is being made waits for it**, before `llm_session`, which
  would refuse. Then it reads the chat again, so that the picture is included.
- `llm_images.js` draws the cards on both pages. `GET /api/chats/<name>` lists the pictures being made as
  `active_images`, with the prompt as the user left it, and an opened chat rejoins them.

## When no card appears

A failed `generate_image` or `edit_image` is listed under the answer as **⚠️ failed tool call**, with the
reason and what the model sent (`ADR/llm-tool-sets.md`). The list is open unless the answer has a proposal
anyway. An answer that says there is a proposal, but never called a tool, is asked for once more, and if
that doesn't help it gets a ⚠️ too (`ADR/llm-proposals-without-a-call.md`). If the chat's pictures can't be edited, because their files or the workflow are gone, the model is
told why. With neither a card nor a ⚠️, the model made no call, and didn't say so in words that
`CLAIM_RE` knows.

## Limits

- Models are swapped for each picture after an answer, and each answer after a picture.
- The model can't see a picture in the answer that proposes it, so it can't check its own work.
- A second open page shows a new picture only after a reload.
- No choice of workflow, size or LoRA in the chat.
- Proposals older than the chat's context are forgotten, like its messages.

## Testing

`tests/test_image_tools.py` includes the real `gpu_engine` with pretend engines: a picture asked for
during an answer doesn't start until the answer has let go of the GPU. The prompt guides can only be
judged on the real models: after changing their wording, try a vague and a detailed request, "the same
but at night", words in a picture, and an edit of a photo.
