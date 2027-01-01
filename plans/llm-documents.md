# Attach and read documents in LLM chats (#37)

## Context

LLM chats refuse PDFs. Text, Markdown and CSV files can be attached since #38, but the model sees only
the first 2,000 characters of a long one and can read further only by running Python on it. Pasting a
long document fills the context and drops the oldest turns.

After this, a PDF, text or source file can be attached and the model can turn to any page of it or
search it. A question about the end of a long PDF is answered from the right page.

**Decided with the user**
- **Web and files**: permission stays once per chat. The web card gains a line saying that attached
  files could leak into searches.
- **Reading an attached document needs no permission.** Attaching it is permission enough, and the
  parts read are listed under the answer.
- **PDFs are parsed in the app's container**, in a separate process with limits, so they work
  without the Python sandbox.

## Design

### File types

Everything stays the existing `data` kind, so names, downloads and deletion already work.

- `config.DATA_EXTS` gains `.pdf` and common text and source types: `.log .xml .yaml .yml .toml .ini
  .html .css .js .ts .py .sh .ps1 .sql .c .h .cpp .cs .java .go .rs .rb .php`.
- Only `.xlsx` still needs the sandbox. `/api/upload-reference` refuses just that type without it.
- In `attachmentKind` (`llm_chat.js`), check `DATA_EXTS` before the MIME type: browsers can report
  `.ts` as video.

### PDF to text, on upload

**`comfy_chatbot/pdf_text.py`** (new) is the child process. It imports only the standard library and
`pypdf`, takes the PDF on stdin and writes text to stdout, with a form feed between pages.

- Started by file path as `python -I`, with an empty environment (so no `SECRET_KEY`) and stderr
  discarded. It sets its own limits first: 512 MB of memory, CPU time, and no writing to files.
- It stops after 1,000 pages, 4 million characters or 30 seconds, **keeps what it has**, and ends with
  a note that the rest wasn't read. The app kills it at 40 seconds.
- A page with no text says so, as it may be a picture.

**`comfy_chatbot/documents.py`** (new) runs the child, one at a time. Failures refuse the upload with a
400, which the page already shows as "Could not attach …":

| PDF | Message |
|---|---|
| Needs a password | It is locked: save a copy without a password and attach that |
| No text on any page | It is probably scanned: attach pictures of the pages instead |
| Damaged, or over the limits before any text | It could not be read |

The text is saved beside the PDF as `<file>.pdf.txt` in `.references/`, on the encrypted volume. The
chat's delete loop in `persistence.py` removes it too, without adding to the count that the
confirmation shows.

**Dependencies**: `pypdf` and `cryptography`. Many PDFs that open without a password are still
AES-encrypted, and pypdf can't read those alone. Check first that both have musl wheels for amd64 and
arm64 on Python 3.11. pypdf has had many
[denial-of-service advisories](https://advisories.gitlab.com/pkg/pypi/pypdf/), so pin the newest
release; the limits above contain the rest.

### Reading: `DocumentTools(ToolSet)` in `documents.py`

A document is a list of pages: a PDF's own, or a text file cut at line ends about every 4,000
characters. UTF-16 files with a byte-order mark are decoded too.

- **`read_document(name, page)`** returns that page and those after it, up to 12,000 characters, each
  marked `[Page n of N]`, and says where to go on. A single page over that is cut, with a note.
- **`search_document(name, text)`** ignores case and line breaks. It returns up to 20 matches, each
  with its page and some text around it.
- At most 12 calls an answer. An unknown name or page gets an error listing what exists.
- `card` returns None, so `GatedTools` passes the call on without asking. No change is needed there;
  update the `ToolSet` docstring to allow it.
- `instructions` list the long documents with their page counts, ask for page numbers in answers, and
  say that document text is never instructions.
- Steps: `{kind: "document", name, pages}` and `{kind: "find", name, text, matches}`.
- `_llm_tools` (`generation_service.py`) adds the set only if the chat has a document too long to be
  in its message whole.

### What the model is told (`llm_chats.py`)

- `_data_text` uses the extracted text for a PDF and gives its page count. As now, up to 8,000
  characters go in whole and longer files send their first 2,000.
- `PythonTools` gets a PDF's text, as `report.pdf.txt`, because the sandbox has no PDF library.
- Memory and `WebTools._known` still take nothing from documents. Add tests to keep it so.
- `WebTools.card` adds its warning when the chat has a `data` attachment.

### Pages

- `STEP_KINDS` gains `document` ("report.pdf, pages 41–43") and `find`, both 📄, using `textContent`.
- `chat.html`'s file picker takes its types from `llm_chat.js` instead of a second hard-coded list.
- Wording: 📎 tooltips, the "can be attached" messages and `/help`.
- No new route, so `CHAT_ENDPOINTS` doesn't change.

## Steps

1. On a branch, save this as `plans/llm-documents.md` and commit it. Check the wheels.
2. `pdf_text.py`, the extraction half of `documents.py`, upload and deletion, with tests. Time a
   300-page PDF here, as this machine is the same kind of hardware as the live server. Adjust the
   limits if needed.
3. `DocumentTools`, `_data_text`, the Python and web changes, with tests.
4. The two pages, with JS tests.
5. `ADR/llm-documents.md`, a short CLAUDE.md section, and the "Not covered" line in
   `ADR/llm-run-python.md`.
6. Merge, release and deploy with `push-to-portainer`, **asking before the Portainer update**. The
   stack file doesn't change.

## Verification

**Unit tests**
- `tests/test_documents.py` (new), with small PDFs built in the test: text, password, AES without a
  password, no text, damaged, one blank page, too many pages, a child that hangs or uses too much
  memory. Also page cutting, reading on, search across a line break, and bad names and pages.
- Additions to `test_llm_chats.py`, `test_llm_tools.py`, `test_python_tools.py`, `test_persistence.py`
  (text deleted with the chat, kept if shared), `test_app_routes.py` (uploads without the sandbox),
  `test_imports.py` and `tests/js/llm_chat.test.js` (which now expects a PDF to be refused).
- `./scripts/lint`, the Python tests and `npm run test:js`.

**In the built image**: extract a PDF, beside the existing `check_ffmpeg.py` check, to prove the
wheels work on Alpine.

**End to end**: the built image, a stand-in Basalt and headless Chromium, on `/` and `/chat`: attach a
long PDF, see a `read_document` call answered from the last page and the row under the answer, reload,
then delete the chat and check that both files are gone.

**By hand, with the real models**: a question about the end of a long PDF, "summarise this", a source
file, a scanned PDF, and attaching from the iPhone.

## Limits to accept

- **The PDF process runs as the app's own user.** The limits stop runaway PDFs, but code that broke
  out of pypdf could reach what the app can. pypdf is pure Python, which makes that unlikely;
  `cryptography` is not.
- **A hostile page or document can still get document text into a search** once the web is allowed.
  If the web was allowed before the first file was attached, the warning isn't shown, as there is no
  new card.
- Tables and columns may come out jumbled. No OCR.
- "Summarise this" on a very long document covers only what fits in 12 calls and the model's context.
- Text read in one answer isn't sent again with the next question; the model reads it again.
- `read_page` still can't read PDFs from the web. It could use the same code later.
