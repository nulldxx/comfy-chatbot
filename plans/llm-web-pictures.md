# Find pictures on the web in LLM chats

## Context

LLM chats can search the web and read pages, but only as text: `search()` asks SearXNG for ordinary
results, `_get` refuses anything that isn't text, and `markdown.js` turns any picture in an answer into
its description (on purpose: loading one would tell its server about the chat). So "show me a picture
of X" can't work.

Outcome: the model can find pictures by image search or on a web page, **looks at the candidates**, and
shows the ones that fit under its answer. They are stored with the chat and behave like attachments
afterwards ("what's in the second one?", 🎨 edit, Python).

## How it works

Three new tools in `WebTools`, under the existing `web` permission:

| Tool | Does |
|---|---|
| `find_pictures(query)` | SearXNG with `categories=images`. Returns up to 6 numbered candidates (`p1`…) with title, site and a small preview |
| `page_pictures(url)` | The same for the pictures on a page. The address must be in `_known`, as for `read_page` |
| `show_pictures(pictures: ["p1", "p3"])` | Saves the chosen ones (at most 6 an answer) and shows them under the answer |

The previews go to the model as pictures inside the tool result. Basalt's source and tests support this
on `/v1/chat/completions` (since November 2026); the version on the live host still needs checking.

### Safety rules

- **The server downloads; the browser never does.** `markdown.js` stays as it is.
- **The model never gives a picture's address**, only a candidate's id. The app fetches the first usable
  ones in the order they came, so a page can't use the choice to send anything out.
- Downloads use the existing `_get`: public addresses only, redirects checked again, `WEB_PROXY` if set
  and never around it.
- **Picture addresses and their source pages are never added to `_known`.**
- **Downloaded pictures are untrusted**, so they are decoded in a separate limited process, like PDFs,
  and always re-encoded. The original bytes are never stored.
- Never log queries, addresses or titles.

## Changes

### 1. `comfy_chatbot/picture_decode.py` (new) and its caller

Modelled on `pdf_text.py` and `documents._run`: run with `-I -B` and an empty environment, limits on
memory, CPU and file size, and no imports from the app.

- Picture on stdin. Opens only PNG, JPEG, WEBP and GIF (first frame), refuses more than about 40
  megapixels or a short side under 150 px, and applies the EXIF rotation.
- Writes two pictures: one to keep (at most 2048 px; JPEG, or PNG if it has transparency) and a JPEG
  preview (at most 512 px).
- The caller, `web_pictures.clean(data)`, returns `(ext, full, preview)` or raises `WebError`.

### 2. `comfy_chatbot/web_pictures.py` (new; `web_tools.py` is already 500 lines)

- `candidates_from_search(query)`: `img_src`, `title`, `url`. Fixes `//host/…` addresses, drops `data:`
  ones. Shares the request code with `web_tools.search`, which gains a `category` parameter.
- `candidates_from_page(html, base_url)`: an `HTMLParser` taking `og:image`, then `<img>` (`srcset`'s
  largest, `data-src`, `src`) with `alt`. Skips SVG, menus and footers, and declared sizes under 100 px.
- `download(candidates, …)`: tries the first 12 in parallel (6 at a time) under one 20 s deadline, and
  keeps the first 6 that decode. 10 MB each. Many sites refuse hotlinking, hence the spares.

### 3. `comfy_chatbot/web_tools.py`

- `_get` gains parameters for the types allowed and the size limit. Too big is an error for a picture,
  not a cut-off. `read_page`'s redirect loop becomes a helper that also returns the final address.
- `WebTools`: the new definitions, instructions (when to look for pictures, show only what fits, don't
  write picture Markdown, mention them but don't describe where they are) and calls.
  - `card`: title and detail for the two that go to the web; the note now mentions pictures.
    `show_pictures` needs none, as it only works on what was already fetched.
  - `show_pictures` uses `save_reference` (`image_store.py`) and names files `found-1.jpg`, … .
  - `discard()` deletes them if the answer isn't saved, as `PythonTools` does.
- Steps, all counting towards `MAX_CALLS`:
  - `{kind: "picture_search", query, found}` and `{kind: "page_pictures", url, found}`
  - `{kind: "pictures", files: [{kind: "image", url, name, title, source}]}`

Chats that already allowed the web aren't asked again: it is the same kind of access.

### 4. Pictures in tool results: `basalt.py`, `llm_tools.py`

- `ToolSet.call` may return text or a list of content parts. `_run_calls` adds `LAST_ROUND_NOTE` as a
  further part when it is a list. `_drop_result` already works, as it replaces the whole content.
- Split a `media_part(kind, mime, data)` out of `media_content`, which takes only files.
- **Models without vision**: if Basalt refuses (`RefusedError`) a request with pictures in tool
  results, `chat` replaces them with "[You can't see pictures. Choose by title and site.]" and asks
  once more. Without this the turn would fail, as it isn't retried once a tool has run.

### 5. Later messages: `llm_chats.py`

- `_made_files` also returns the files of `pictures` steps. `named_files`, `basalt_messages`,
  `has_earlier_media`, `ImageTools` and `PythonTools` then include them with no change of their own.
- `_proposal_notes` also says which found pictures were shown: names and site only, as titles are the
  web's words.
- Move the free-name loop out of `add_images` so both use it. Names avoid everything in
  `named_files(messages)`, so no attachment gets renamed.
- Deleting a chat needs no change: `_attachment_filenames` covers any step's `files`.

A picture can be edited from the next message on, not in the answer that finds it.

### 6. Page: `static/js/llm_chat.js`, `llm_media.js`, `chat.css`

- `STEP_KINDS` gains `picture_search` and `page_pictures` (🖼️).
- `finishReply` draws a `pictures` step as a wrapping grid of `mediaBox`es, each with its title linking
  to its source (`textContent`, http(s) only, `noopener noreferrer`, as `pageRow`). Privacy mode
  already covers `.llm-media`, and clicking a picture already opens the lightbox on `/chat`; check
  that it does on the main page. The phone page shares all of this.

### 7. Docs

- Commit this plan as `plans/llm-web-pictures.md` first; afterwards `ADR/llm-web-pictures.md`.
- `CLAUDE.md`: a short section with the safety rules above. Update `ADR/llm-web-search.md`'s "Not
  covered" if needed.

No new settings or packages. SearXNG's image engines are on by default.

## Testing

- `tests/test_web_pictures.py`: candidates from search and from a page (relative, `srcset`, lazy, SVG,
  tiny); order kept and spares used; private addresses and redirects to them refused; proxy used; size
  limit; cancel. Decoding: EXIF, transparency, a huge picture, junk, and an SVG or HTML called `.jpg`.
- `tests/test_web_tools.py`: search, look, show; made-up ids; `_known` unchanged; limits; `discard`.
- `tests/test_llm_chats.py`: saved steps, names, the next message carries the pictures, chat deletion
  removes them. `basalt` tests: list results, the last-round note, the fallback without vision.
- `tests/js/llm_chat.test.js`: the grid, captions as text, a `javascript:` source not linked.
- `test-docker/check_pictures.py`, run by `test-container.sh` like `check_pdf.py`: each format decodes
  within the memory limit in the Alpine image.
- `./scripts/lint`, the full Python tests, and `npm run test:js`.

## Trying it for real

Ask before touching the prod server, or hand over the commands.

1. **Do this first**: send the live Basalt a request with a small picture in a tool result, for
   qwen4-unbound and gemma4. If it refuses or ignores it, send the previews in a user message after the
   results instead; nothing else in the plan changes.
2. Check that the live SearXNG returns JSON for `categories=images`.
3. In a chat: "show me pictures of a red panda"; "show me the photos in <article>"; then "what's in the
   second one?" and "make it night". Check a vague request, and that it doesn't add pictures unasked.
4. The same on `/chat` on the phone. Release with `push-to-portainer`, confirming before the redeploy.

## Not covered

Videos, SVG and AVIF, pages that need JavaScript, searching by picture, and `/llm`, sequences and
stories.
