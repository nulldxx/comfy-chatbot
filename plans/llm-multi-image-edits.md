# Edits that use several pictures, in LLM chats

## Context

In an LLM chat the model can propose an edit of **one** picture (`edit_image`, `ADR/llm-images.md`).
"Take the mug image and put it in the man's hands" needs two. `ADR/llm-images.md` lists this as a
limit that was left for later.

**The same Qwen 2.1 workflow can do it.** Checked in the live template and ComfyUI's source:

- `qwen21-turbo-edit.json` uses `TextEncodeQwenImage21`, which takes `images.image_1` to `image_16`.
  The template wires only `image_1`, to `<INPUT_IMAGE>`.
- `image_1` is the picture being edited, and **the result has its size**. The others supply content.
  The prompt must call them `<image1>`, `<image2>`… (Qwen's guide and ComfyUI's docs agree).
- The app already has what the extra slots need: `<REFERENCE_IMAGE_2>`… are filled from
  `GenerationRequest.references`, and when unused `strip_reference_nodes` removes the loader and the
  input. So one template serves one or several pictures, and ✨, `/character-sheet` and one-picture
  edits stay as they are.

Not checked: ComfyUI on mordor was stopped, so I read the node in ComfyUI's current source, not in the
installed version. Step 1 confirms it.

## What the user sees

The model proposes one card: "🎨 Edit of man.png, with mug.png". It shows each picture small, labelled
`<image1>`, `<image2>` to match the prompt, then the prompt and **Make picture**, as now. Up to
**4 pictures** per edit: the one edited and 3 others. The number comes from the template, so more slots
there later need no code.

## Changes

### 1. The template (on moria, with permission)

In `~/comfy-workflows/image2image/qwen21-turbo-edit.json`:
- add three `LoadImage` nodes holding `<REFERENCE_IMAGE_2>`, `_3` and `_4`;
- wire them to `images.image_2`, `_3` and `_4` of node `459:474`.

`<REFERENCE_IMAGE_1>` is not used, as it falls back to the source. Before that, with ComfyUI running,
confirm with `GET /object_info/TextEncodeQwenImage21` that the installed node has these inputs. Keep a
backup of the file. The release that is live now already strips unused slots, so the template can go in first.

`.claude/skills/adapt-workflow/scripts/validate_template.py`: check a template with optional reference
slots both with them filled and with them stripped.

### 2. Proposing: `comfy_chatbot/image_tools.py`

- `edit_image(image, prompt, others?)`. `image` is the picture to change, and `others` is a list of names
  of pictures to take something from.
- `edit_slots()`: 1 + the number of `<REFERENCE_IMAGE_2..9>` tokens in the edit template, found with
  `catalogue.resolve_workflow_path` and `find_placeholders`. With only one slot, `others` is left out of
  the definition and the guide, so a template without slots works as today.
- The definition is built for each answer, with `maxItems`.
- `call` looks up every name as it does `image` now (share that code), and refuses with an `Error`:
  unknown or missing files, the same picture twice, too many, or a prompt whose `<imageN>` tags don't
  match the pictures: one never mentioned, or a number too high. The model can then try again.
- The step gains `others: [{url, name}]`, only when there are some. Saved chats stay valid.
- `EDIT_GUIDE` gets a part for several pictures, condensed from Qwen's own rules:
  - `image` is the one whose scene and framing survive (the man, not the mug), and is `<image1>`. The
    others are `<image2>` and on, in the order of `others`;
  - always use those tags, never "the first image" or file names. With one picture, still "the image";
  - say what is taken from each, and how it sits in the scene: position, scale, grip, light, shadow;
  - point at a picture for a person's or product's looks instead of describing them.

### 3. Making: `request_for` and `generation_pipeline.py`

- `request_for` passes the others as `ReferenceSet(images=(None, second, third, …))`.
- `_edit_source` takes the size limit as an argument: 2048 for the edited picture as now, **1024** for
  the others. They don't set the size of the result, but large ones slow the edit and use GPU memory.
- Shrunk copies must be deleted. Add `temporary_files: tuple = ()` to `GenerationRequest`, which
  `upload_inputs` deletes once the references are uploaded, also if that fails. If a later picture can't
  be read, `request_for` deletes the copies it has already made.
- If any picture is gone, the click answers 404, as now, and names it.
- If the template has lost its slots since the proposal, refuse. Otherwise a picture would be left out
  without a word.

### 4. Afterwards

- `llm_chats._picture_notes`: "an edit of man.png with mug.png", so that "make the mug blue" works next.
- `static/js/llm_images.js`: the title, and a row of labelled sources in place of the single one. Text
  only through `textContent`. CSS for the row in `chat.css`, which both pages use.

Saving, jobs, progress, rejoining and deletion don't change. The other pictures belong to the chat already.

### 5. Documents

`plans/llm-multi-image-edits.md` is committed first, on a branch. Afterwards: a new
`ADR/llm-multi-image-edits.md`, the limit in `ADR/llm-images.md`, the CLAUDE.md section *Pictures in LLM
chats*, and in the README the `LLM_EDIT_WORKFLOW` row, saying which tokens allow several pictures.

## Verification

**Unit tests**, in the existing files:
- `tests/test_image_tools.py`: `others` offered only with slots; every refusal; the order of pictures in
  the request; sizes; copies deleted after success and failure; an old step without `others`; the note
  for the model.
- `tests/test_generation_pipeline.py`: a small copy of the Qwen graph with 1, 2 and 4 pictures: right
  inputs, no dangling links, and `temporary_files` removed.
- `tests/js/llm_images.test.js`: a card with one source and with several.
- `./scripts/lint`, the Python tests and `npm run test:js`, run side by side. Then `./scripts/test-all`'s
  container test; port 5000 is taken here, so CI decides that one.

**On the real models**, with your permission, as only this can judge the prompts:
- the mug in the man's hands, with the man attached first and then the mug first: the man must be edited
  both times;
- clothes from one picture on a person in another; two people into one scene; 4 pictures, watching speed
  and memory;
- a one-picture edit and ✨, to see that they haven't changed;
- a follow-up such as "make the mug blue".

If the small things lose detail, raise the 1024 limit. Adjust the guide's wording after these.

**Release** with `push-to-portainer`, asking before the redeploy. Check then that the live stack uses
`qwen21-turbo-edit` for `LLM_EDIT_WORKFLOW`: the compose file on moria doesn't set it, though the
Portainer stack may.

## Limits to accept

- The result has the shape of the edited picture, also when two people are put into a new scene.
- Pictures must be in the chat: attached, made there, or shown from the web.
- `qwen21-turbo-edit-refined.json` stays at one picture, as its prompt enhancer needs wiring of its own.
- The pictures and their order can't be changed on the card. Ask the model again.
