# ADR: reading documents in LLM chats

Issue #37. Builds on `ADR/llm-tool-sets.md` and on the data files of `ADR/llm-run-python.md`.

## Context

LLM chats refused PDFs, and the model saw only the start of a long text file. Pasting a long document
fills the context, which drops the oldest turns.

## Decision

**Documents are the existing `data` attachments**, so names, downloads and deletion already worked.
`DATA_EXTS` gained PDF and common text and source types. Only spreadsheets still need the Python
sandbox.

**A PDF becomes text once, on upload.** The text is kept beside it on the encrypted volume, and goes
when the chat is deleted. A PDF that is locked, scanned or damaged is refused there, with the reason.

**PDFs are untrusted, so a process of its own reads them** (`pdf_text.py`).

- It has 512 MB of memory and 30 seconds, can't write files, and gets none of the app's environment.
- It uses pypdf, which is pure Python. `cryptography` is there for the many PDFs that are encrypted
  but open without a password.
- It stops at 1,000 pages or 4 million characters. Whatever was read by then is kept, with a note
  that the rest is missing.
- The Python sandbox would isolate it better, but is optional, and busy or restarting at times.

**The model turns to the pages it needs** (`document_tools.py`). A short file (8,000 bytes of text) is
in the message whole. For a longer one the model gets the first 2,000 characters and two tools:

- `read_document(name, page)` returns pages from there on, up to 12,000 characters.
- `search_document(name, text)` returns the pages a phrase is on, with the text around it.
  PDFs often lose the space between words, so it also finds phrases run together, hyphenated at the
  end of a line or with curly quotes.

Files without pages are cut into some of about 4,000 characters. An answer may make 12 calls, and each
is listed under it.

**Reading needs no permission.** The user attached the file, and nothing leaves the appliance.

**The web stays one permission per chat.** With files attached, its card says that a page could trick
the model into searching for what they say. Asking before every search was rejected as too much
interruption.

## Consequences

- The process runs as the app's own user, so code that broke out of pypdf could reach what the app
  can.
- A hostile page or document can still get a document's text into a search once the web is allowed.
  If it was allowed before the first file was attached, the warning isn't shown.
- Python run for the chat gets a PDF's text, as `report.pdf.txt`, and not the PDF.
- Tables and columns may come out jumbled.
- Text read for one answer isn't sent again with the next question. The model reads it again.
- pypdf has frequent denial-of-service fixes. The limits contain them, but keep it up to date.

## Measured

About 50 pages a second on a Raspberry Pi 5: 6 seconds for a manual of 277 pages.

## Not covered

OCR. PDFs found on the web, which `read_page` could read with the same code.
