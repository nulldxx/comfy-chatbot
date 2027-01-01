# Generate and edit images from LLM chats (#35)

## Context

The app makes pictures and runs LLM chats, but an LLM chat can't make a picture: you copy the prompt
into an image chat. After this, "Draw a …" or "make the sky darker" gets a prompt written by the
model and a button. Pressing it runs the picture, which is saved in the chat.

**Why a button and not a tool that just runs**
- Basalt and ComfyUI share one GPU. A tool that waited for a picture inside an answer would wait for
  its own answer to end: a deadlock. So the tool only records a proposal, and the picture runs as an
  ordinary job once the LLM has let go of the GPU.
- Nothing may use the GPU because a model, or a web page it read, said so.

**Decided with the user**
- New pictures: `krea-2/krea2_turbo_t2i@krea-2-turbo-int8-convrot`, with
  `<lora:krea2/style/krea2-uncensored:1>` added to every prompt.
- Edits: `qwen21-turbo-edit`, **one picture at a time**. Combining several can follow later.
- The model writes its own prompts from the conversation, guided by the two models' own prompt guides.

**Found in the live templates** (read-only look at moria)
- Both have five LoRA slots, so adding the LoRA works as it is.
- The Qwen template has **no prompt rewriter**, so the chat model has to do that job.
- It renders at the **source picture's size**. Qwen 2.1 is made for about 2K, so a large photo must be
  shrunk first.

## What the user sees

Under the answer, a card for each proposal: 🎨 *New picture* or *Edit of photo.jpg* (with a
thumbnail), the prompt in a text box that can be changed, and **Make picture**. While it runs there is
a progress bar and **Cancel**. Then the picture appears, and the button becomes **Make another** (same
prompt, new seed). A failure shows its reason on the card and leaves the button.

It works on `/` and `/chat`, and carries on if the page is closed.

## Design

### The tools: `comfy_chatbot/image_tools.py` (new), `ImageTools(ToolSet)`

- **`generate_image(prompt, shape)`**: `shape` is one of the krea2-image skill's presets, all about
  1 MP: `square` 1024×1024, `landscape` 1216×912, `portrait` 912×1216, `wide` 1344×768, `tall` 768×1344.
- **`edit_image(image, prompt)`**: `image` is a name from `named_files`. Offered only when the chat has
  a picture and there is an edit workflow. An unknown name gets an error listing what exists.
- `card` returns None, as in `DocumentTools`: proposing uses nothing, and the button is the permission.
- At most 4 proposals an answer. `<lora:…>` tags written by the model are removed.
- The step: `{kind: "image", id, prompt, shape | source: {url, name}, files: []}`.
- The result tells the model that the picture is **not made yet**, that the user sees the prompt and a
  button, and to finish with a sentence or two without repeating the prompt.

### Writing good prompts

The set's `instructions` hold a condensed guide for each model, about 200 words each because every chat
carries them. The edit one is included only with `edit_image`. Shared rule: **the image model sees only
the prompt**, so resolve "her", "the same place" or "like before" from the conversation into words.

**New pictures**, from Krea's own expansion prompt and the krea2-image skill:
- One paragraph of natural language, not tags: medium and style, subject with its attributes and
  action, setting, composition and camera, lighting, palette and finish.
- Keep to the request: no added subjects or props, and a detailed request is only polished. Keep the
  medium the user named. Depict people with dignity.
- Say what should be there, never what shouldn't: there is no negative prompt.
- Words to appear in the picture go in double quotes, few, with where and how they look.

**Edits**, from [Qwen-Image-2.1's own edit guide](https://github.com/QwenLM/Qwen-Image-2.1/blob/main/prompt_rewrite/prompts/system_prompt_edit.txt):
- An instruction that starts with the operation, not a description of the finished picture.
- Look at the picture first, and claim only what is visibly there.
- Change only what was asked, but strongly enough to be unmistakable.
- End with what stays the same, **named by type and position, not described**: describing it makes it
  drift. Always keep faces, identity and medium unless they are what is being changed.
- Text: quote the old and the new words exactly. Otherwise keep the language already in the picture.
- State things positively, in one paragraph, without sizes or ratios. Call the picture "the image".
- For a new scene built round the subject, describe the scene, lighting and composition fully.

### Running one: `POST /api/llm-chats/<name>/images`

`{id, prompt}` in, `{job_id}` out. In `routes/llm_chats.py`, `ROUTES` and `CHAT_ENDPOINTS`.

- The proposal is looked up in the saved chat, which also gives the server. The page sends only the
  prompt, which the user may have changed. 404 for an unknown proposal, 409 if it is already running.
- `image_tools.request_for(step, …)` builds a `GenerationRequest`: workflow, LoRAs, and `width`/`height`
  for a new picture or `input_image` for an edit.
- A source over 2048 px on its longer side or 4 MP is shrunk with Pillow, turned as its EXIF says, to a
  temporary file that is deleted after upload (`cleanup_input_image`).
- `start_generation_job` gains job fields and a `save(urls)` callback, which `run_generation` calls
  before the job ends. It then has progress, cancel and `/jobs` for free. `ensure_comfy` already waits
  for LLM requests in flight.

### Saving

`llm_chats.add_images(name, id, prompt, urls)` adds the files to the step, under `jobs_lock` and the
job's `recording_name`, as `_save_llm_turn` does, so renames are safe. If the chat was deleted
meanwhile, the files are deleted.

- Pictures stay in the gallery (`/images/`), so right-click, seed, Inspect and review work.
- **Deleting the chat deletes them**: `session_media_filenames` also reads `/images/` URLs in
  `steps[].files`, which makes the preview's count and other chats' checks right too.
- `drop_llm_turn` also cancels the deleted chat's picture jobs.
- Names are `picture-1.png`, …, fixed when saved. `named_files` includes them and reserves them first,
  so a picture made late never renames an attachment. Python code can then open them too.

### What the model sees afterwards

`basalt_messages` puts earlier proposals before the user's next message: the prompt, and the finished
pictures under their names or a note that it wasn't made. So "make it bluer" works either way, and an
edit's prompt is written by a model that can see the picture. `has_earlier_media` counts them, so a
model that can't see pictures is asked again without them, as now.

### Asking while a picture runs

`llm_session` refuses while ComfyUI is busy. A question asked while **this chat's** picture runs waits
for it ("Waiting for the picture…"), **before** taking the session, then rereads the chat so that the
model sees the picture. Other work on the GPU still refuses, as now.

### The pages

- `static/js/llm_images.js` (new, used by both pages): draws the card, all model text through
  `textContent` and `value`. Uses `streamJob`, `cancelJob` and `applyProgressTick`.
- `GET /api/chats/<name>` also returns `active_images: [{id, job_id}]`, so loading a chat rejoins its
  pictures, as it does `active_turn`. A lost connection does the same.
- `finishReply` draws an `image` step as its card instead of in the folded list of steps.
- A picture that is gone (archived or deleted) says so, instead of a broken image.

### Settings (`config.py`, `docker-compose.yml`)

| Variable | Live value | Blank means |
|---|---|---|
| `LLM_IMAGE_WORKFLOW` | `krea-2/krea2_turbo_t2i@krea-2-turbo-int8-convrot` | `COMFY_WORKFLOW` |
| `LLM_IMAGE_LORAS` | `<lora:krea2/style/krea2-uncensored:1>` | none |
| `LLM_EDIT_WORKFLOW` | `qwen21-turbo-edit` | `COMFY_IMAGE2IMAGE_WORKFLOW` |

The LoRA is for new pictures only: it is a Krea one, and the Qwen template has its own built in. It is
added by the server and not shown on the card. `.json` before the `@` is accepted.

## Steps

1. On a branch, save this as `plans/llm-images.md` and commit it.
2. `image_tools.py`, the settings and the prompt guides, with tests.
3. Running, saving, deletion and names, with tests.
4. What the model sees, and waiting for a running picture, with tests.
5. The card on both pages, with JS tests.
6. `ADR/llm-images.md`, a CLAUDE.md section, README and `/help`.
7. Merge, release and deploy with `push-to-portainer`. **Ask before** changing the live compose file and
   Portainer stack, which need the three variables, and before redeploying.

## Verification

**Unit tests**
- `tests/test_image_tools.py` (new): proposals, limits, LoRA tags removed, unknown pictures, each
  request built, shrinking and EXIF.
- **The LLM session is released before the picture's job starts** (asked for in the issue), using the
  real `gpu_engine` with stand-in engines. Also that no picture job starts without the route.
- Additions to the existing tests: saving after a rename and after a deletion, deletion and shared
  files, stable names, waiting, the URL map and `CHAT_ENDPOINTS`.
- `./scripts/lint`, the Python tests and `npm run test:js`.

**End to end**: the built image, stand-in Basalt and ComfyUI, and headless Chromium, on `/` and
`/chat`: propose, change the prompt, make, reload halfway, close the tab halfway, cancel, fail, make
another, edit the result, ask while one runs, delete the chat and check that the files are gone.

**With the real models, by you or with your permission**: a vague and a detailed request, "the same but
at night", words in a picture, an edit of a phone photo, and an edit of a generated picture. This is
the only way to judge the prompts, so expect to adjust the guides' wording after it.

## Limits to accept

- Each picture after an answer, and each answer after a picture, waits for models to be swapped.
- The model can't see a picture in the same answer, so it can't check and retry its own work.
- A second open page shows a new picture only after a reload.
- A chat's pictures are sent again with every question, up to the existing 128 MB, and use up context.
- One picture per edit, and no choice of workflow, size or LoRA in the chat.
