"""PDF writer: structure checked with regexes and the xref table, no dependencies."""

from __future__ import annotations

import re
import zlib

import pytest

from peelprint.pdf import bitmap_size, format_number, write_pdf


def parse_pdf(data: bytes) -> dict[int, bytes]:
    """Check the file skeleton and return ``{object number: body}`` via the xref table."""
    assert data.startswith(b"%PDF-1.4\n")
    assert data.endswith(b"%%EOF\n")
    startxref = int(re.search(rb"startxref\n(\d+)\n%%EOF\n$", data).group(1))
    assert data[startxref : startxref + 5] == b"xref\n"
    count = int(re.match(rb"xref\n0 (\d+)\n", data[startxref:]).group(1))
    table = data[data.index(b"\n", startxref + 5) + 1 :]
    entries = [table[i * 20 : (i + 1) * 20] for i in range(count)]
    assert entries[0] == b"0000000000 65535 f \n"
    assert int(re.search(rb"/Size (\d+)", data[startxref:]).group(1)) == count
    objects = {}
    for number, entry in enumerate(entries[1:], 1):
        assert re.fullmatch(rb"\d{10} 00000 n \n", entry)
        offset = int(entry[:10])
        header = f"{number} 0 obj\n".encode()
        assert data[offset : offset + len(header)] == header, f"xref offset of object {number}"
        end = data.index(b"\nendobj\n", offset)
        objects[number] = data[offset + len(header) : end]
    return objects


def stream_of(body: bytes) -> bytes:
    length = int(re.search(rb"/Length (\d+)", body).group(1))
    start = body.index(b"stream\n") + 7
    assert body[start + length :] == b"\nendstream"
    return body[start : start + length]


def media_box(objects: dict[int, bytes]) -> list[float]:
    match = re.search(rb"/MediaBox \[([^\]]+)\]", objects[3])
    return [float(value) for value in match.group(1).split()]


def test_structure_and_mediabox_1bit():
    width, height = 329, 1050  # DYMO 30252 at 300 dpi, page orientation
    stride = (width + 7) // 8
    bitmap = bytes([0b10100000] + [0] * (stride - 1)) * height
    objects = parse_pdf(write_pdf(bitmap, width, height, "1bit", dpi_x=300))

    assert b"/Type /Catalog" in objects[1] and b"/Pages 2 0 R" in objects[1]
    assert b"/Kids [3 0 R]" in objects[2] and b"/Count 1" in objects[2]
    # MediaBox is exactly pixels * 72 / dpi.
    assert media_box(objects) == [0, 0, 329 * 72 / 300, 1050 * 72 / 300]
    assert media_box(objects) == [0, 0, 78.96, 252]

    image = objects[4]
    assert b"/Width 329 " in image and b"/Height 1050 " in image
    # A stencil mask, not a sampled image: Poppler smooths images but not masks.
    assert b"/ImageMask true" in image and b"/ColorSpace" not in image
    assert b"/BitsPerComponent 1 " in image
    assert b"/Interpolate false" in image
    assert b"/Filter /FlateDecode" in image
    samples = zlib.decompress(stream_of(image))
    assert len(samples) == stride * height
    # A set input bit is black; a mask paints where samples are 0, so they are inverted.
    assert samples[0] == 0b01011111
    assert samples[1] == 0xFF

    # The mask is painted in black and scaled to cover the page exactly.
    assert stream_of(objects[5]) == b"q 0 g 78.96 0 0 252 0 0 cm /Im0 Do Q"


def test_gray8_is_stored_unchanged():
    bitmap = bytes(range(256)) * 2
    objects = parse_pdf(write_pdf(bitmap, 256, 2, "gray8", dpi_x=203))
    assert b"/ColorSpace /DeviceGray /BitsPerComponent 8 " in objects[4]
    assert b"/ImageMask" not in objects[4]
    assert b" g " not in stream_of(objects[5])  # an image needs no fill colour
    assert zlib.decompress(stream_of(objects[4])) == bitmap
    assert media_box(objects)[2:] == [pytest.approx(256 * 72 / 203, abs=1e-5), pytest.approx(
        2 * 72 / 203, abs=1e-5)]


def test_non_square_resolution():
    objects = parse_pdf(write_pdf(bytes(38 * 600), 300, 600, "1bit", dpi_x=300, dpi_y=600))
    assert media_box(objects) == [0, 0, 72, 72]


@pytest.mark.parametrize(
    ("value", "text"), [(252.0, "252"), (78.96, "78.96"), (0.0, "0"), (288 / 203, "1.41872")]
)
def test_format_number(value: float, text: str):
    assert format_number(value) == text


def test_bitmap_size():
    assert bitmap_size(329, 1050, "1bit") == 42 * 1050
    assert bitmap_size(8, 1, "1bit") == 1
    assert bitmap_size(9, 1, "1bit") == 2
    assert bitmap_size(329, 2, "gray8") == 658
    with pytest.raises(ValueError):
        bitmap_size(1, 1, "rgb")


@pytest.mark.parametrize(
    "args",
    [
        (b"\x00", 16, 1, "1bit", 300),  # too short
        (b"\x00\x00", 8, 1, "1bit", 300),  # too long
        (b"", 0, 1, "1bit", 300),
        (b"\x00", 8, 1, "1bit", 0),
        (b"\x00", 1, 1, "rgb", 300),
    ],
)
def test_invalid_input_is_refused(args):
    bitmap, width, height, encoding, dpi = args
    with pytest.raises(ValueError):
        write_pdf(bitmap, width, height, encoding, dpi_x=dpi)


def test_several_pages_share_identical_images():
    from peelprint import pdf as pdf_module

    a = bytes([0xF0]) * 20
    b = bytes([0x0F]) * 20
    document = pdf_module.write_pdf_pages([a, b, a], 8, 20, "1bit", dpi_x=300)
    assert b"/Type /Pages /Kids [3 0 R 8 0 R 9 0 R] /Count 3" in document
    assert document.count(b"/Subtype /Image") == 2
    assert document.count(b"/Type /Page ") == 3
    with pytest.raises(ValueError):
        pdf_module.write_pdf_pages([], 8, 20, "1bit", dpi_x=300)
    with pytest.raises(ValueError):
        pdf_module.write_pdf_pages([a, b"\0"], 8, 20, "1bit", dpi_x=300)
