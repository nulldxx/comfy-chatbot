# Edits that use several pictures, in LLM chats

"Take the mug image and put it in the man's hands" needs two pictures. `edit_image` (`ADR/llm-images.md`)
now takes `others` beside the picture it changes.

## Decisions

**The same workflow for one picture or several.** `TextEncodeQwenImage21` takes up to 16 pictures. The
first is the one being edited, and gives the result its size. So the template keeps `<INPUT_IMAGE>` on
`images.image_1`, and has optional loaders for `<REFERENCE_IMAGE_2>` and on. `strip_reference_nodes`
already removes those that aren't used, so ✨ and `/character-sheet` work as before.
`<REFERENCE_IMAGE_1>` isn't used: it falls back to the source, which would then be there twice.

**The template says how many.** `edit_slots()` counts its reference tokens, from 2 without a gap. With
none, or one picture in the chat, the model isn't told about `others`. The live template has 4 slots.

**Pictures are called `<image1>`, `<image2>`…**, as Qwen's own guide requires. A prompt that mentions a
picture it doesn't name, or names one it never mentions, is refused, and the model corrects itself. Gemma
forgets `others` now and then. A missing `<image1>` is allowed: Qwen 4 often writes just "the man's
hands", and that renders as well.

## How it works

- The step has `others: [{url, name}]` after its `source`, only if there are any.
- `request_for` sends them as `ReferenceSet(images=(None, second, …))`. They are shrunk to 1024 px, as
  they don't set the size of the result but do slow it. The edited picture keeps its limit of 2048.
- Shrunk copies are listed in `GenerationRequest.temporary_files`, which `upload_inputs` deletes.
- If a picture has gone, or the template has lost its slots, the click is refused. A picture is never
  left out without a word.
- The card shows each picture with its tag.

## Tried on the real models

With Qwen 4 and Gemma 4, the man was chosen as the picture to edit whether he or the mug was attached
first. At about a megapixel an edit took 20 s with one picture, 21 to 24 s with two and 37 s with four.
Faces and the painting on the mug were kept.

## Limits

- The result has the shape of the edited picture, even for two people in a new scene.
- The user can't change the pictures or their order on the card.
- `qwen21-turbo-edit-refined` takes one picture: its prompt enhancer would need wiring as well.
