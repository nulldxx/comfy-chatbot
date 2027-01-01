"""Read PDFs with the pypdf and cryptography in this image, inside pdf_text's limits.

test-container.sh pipes this into the container's Python.
"""
import io

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

from comfy_chatbot.documents import extract_pdf
from comfy_chatbot.services.errors import ApiError


def make_pdf(**encryption):
    writer = PdfWriter()
    page = writer.add_blank_page(width=600, height=800)
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"),
                             NameObject("/Subtype"): NameObject("/Type1"),
                             NameObject("/BaseFont"): NameObject("/Helvetica")})
    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 50 750 Td (Hello) Tj ET")
    page[NameObject("/Contents")] = writer._add_object(stream)
    if encryption:
        writer.encrypt(algorithm="AES-256", **encryption)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


assert extract_pdf(make_pdf()) == "Hello"
assert extract_pdf(make_pdf(user_password="", owner_password="x")) == "Hello"
try:
    extract_pdf(make_pdf(user_password="x"))
except ApiError as e:
    assert "password" in str(e), e
else:
    raise AssertionError("a locked PDF was read")
print("PDFs can be read")
