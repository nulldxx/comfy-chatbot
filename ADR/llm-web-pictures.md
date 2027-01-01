# ADR: pictures from the web in LLM chats

## Context

LLM chats could search the web and read pages (`ADR/llm-web-search.md`), but only as text, so "show me
a picture of X" didn't work. A picture that the model links to in its answer isn't loaded, as that
would tell its server about the chat.

## Decision

- **Three more tools in `WebTools`**, under the same `web` permission: `find_pictures` (SearXNG's image
  search), `page_pictures` (those on a page the chat already holds) and `show_pictures`.
- **The model looks before it shows.** The first two fetch up to 6 candidates and put 512 px previews in
  the tool's result, which Basalt takes as content parts. Search titles alone are often wrong.
- **Not every model takes pictures in a tool's result.** Qwen4 does. Gemma 4 refuses them ("the prompt and
  its images do not match") but reads them in a user message after the results. So `basalt.chat` tries
  that next, and then only the titles, for a model that can't see (`PICTURE_PLACES`).
- **The app fetches, never the browser**, with the same `_get` as pages: public addresses only, and
  through `WEB_PROXY` if it is set.
- **The model never gives a picture's address**, only a candidate's number. The app fetches the first
  ones in the order they came, so a page can't use the choice to send anything out. Nothing found this
  way becomes readable with `read_page`.
- **Pictures are decoded in a process of their own** (`picture_decode.py`), with limits on time and
  memory and an empty environment, and saved anew. The bytes that were downloaded are never kept, nor is
  their metadata.
- **Shown pictures are then like attachments.** They are in the reference store as `found-1.jpg` and so
  on, in an answer's step of kind `pictures`. They go to the model with the next message, can be edited
  and read by Python, and are deleted with the chat.
- **Their titles aren't repeated to the model** on later messages, as they are a website's words.

## Limits

12 tried and 6 looked at a call, 6 shown an answer; 10 MB, 25 megapixels and 8 s each, 20 s a call. At
most 2048 px is kept. Under 150 px is taken for an icon.

## Consequences

- Chats that had already allowed the web can fetch pictures without asking again.
- Each candidate the model looks at, and each shown picture on later messages, takes some context.
- Many sites refuse to send a picture on its own, which is why more are tried than are needed.
- Gemma 4 sometimes writes a stray line such as "[show_pictures]" where it thinks the pictures go.
- SearXNG's own safe-search setting decides what may be found.

- Measured with the models loading first: 27 s with Qwen4 and 29 s with Gemma 4 from question to pictures.

## Not covered

Editing a picture in the same answer that finds it, videos, SVG and AVIF, animation, pages that need
JavaScript, and searching by picture.
