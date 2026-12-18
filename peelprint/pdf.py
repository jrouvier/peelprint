"""Wrap bitmaps in a PDF of the exact media size, one page per label.

Each page's MediaBox is ``pixels x 72 / dpi`` points and one image XObject
covers it exactly, so a rasteriser working at the same resolution maps one
image sample to one device pixel (DESIGN.md, D5).  The output is PDF 1.4 with
Flate-compressed images; pages with identical bitmaps (copies) share one.

A ``1bit`` bitmap is written as a stencil mask (``/ImageMask true``) painted in
black, not as a 1-bit ``/DeviceGray`` image.  The two look the same, but
Poppler, one of the rasterisers CUPS uses for PDF, smooths every sampled image
it draws at less than 4x magnification, even with ``/Interpolate false``, and
that turns 1-pixel lines grey.  It never smooths a stencil mask, so the mask
comes out pixel for pixel.  A ``gray8`` bitmap has to stay an 8-bit
``/DeviceGray`` image and is therefore not guaranteed to survive Poppler 1:1.

Bitmap conventions, shared with :mod:`peelprint.pwgraster` and the HTTP API:

``1bit``
    Rows top to bottom, each padded to a whole byte, most significant bit
    first.  A set bit is black (ink), as in a PBM file.
``gray8``
    One byte per pixel, rows top to bottom. 0 is black and 255 is white.
"""

from __future__ import annotations

import zlib

__all__ = ["bitmap_size", "format_number", "page_size_points", "write_pdf", "write_pdf_pages"]

ENCODINGS = ("1bit", "gray8")

# Flips every bit: a stencil mask paints where samples are 0, the input where they are 1.
_INVERT = bytes(255 - value for value in range(256))


def bitmap_size(width_px: int, height_px: int, encoding: str) -> int:
    """The number of bytes a bitmap of this size and encoding must have."""
    if encoding == "1bit":
        return ((width_px + 7) // 8) * height_px
    if encoding == "gray8":
        return width_px * height_px
    raise ValueError(f"unknown bitmap encoding {encoding!r} (expected '1bit' or 'gray8')")


def page_size_points(
    width_px: int, height_px: int, dpi_x: float, dpi_y: float
) -> tuple[float, float]:
    """The page size in PDF points for a bitmap printed 1:1 at this resolution."""
    return width_px * 72.0 / dpi_x, height_px * 72.0 / dpi_y


def format_number(value: float) -> str:
    """A PDF real with up to five decimals and no trailing zeros."""
    text = f"{value:.5f}".rstrip("0").rstrip(".")
    return text or "0"


def write_pdf(
    bitmap: bytes,
    width_px: int,
    height_px: int,
    encoding: str,
    *,
    dpi_x: float,
    dpi_y: float | None = None,
) -> bytes:
    """Return a one-page PDF holding ``bitmap`` at exactly ``dpi`` resolution."""
    return write_pdf_pages([bitmap], width_px, height_px, encoding, dpi_x=dpi_x, dpi_y=dpi_y)


def write_pdf_pages(
    bitmaps: list[bytes],
    width_px: int,
    height_px: int,
    encoding: str,
    *,
    dpi_x: float,
    dpi_y: float | None = None,
) -> bytes:
    """Return a PDF with one page per bitmap, all the same size and resolution."""
    dpi_y = dpi_x if dpi_y is None else dpi_y
    if not bitmaps:
        raise ValueError("a document needs at least one page")
    if width_px <= 0 or height_px <= 0:
        raise ValueError("bitmap dimensions must be positive")
    if dpi_x <= 0 or dpi_y <= 0:
        raise ValueError("resolution must be positive")
    expected = bitmap_size(width_px, height_px, encoding)
    for bitmap in bitmaps:
        if len(bitmap) != expected:
            raise ValueError(
                f"bitmap is {len(bitmap)} bytes; a {width_px}x{height_px} {encoding} bitmap "
                f"needs {expected}"
            )
    page_w, page_h = page_size_points(width_px, height_px, dpi_x, dpi_y)
    w, h = format_number(page_w), format_number(page_h)
    # The image occupies the unit square; scale it up to cover the whole page.
    place = f"{w} 0 0 {h} 0 0 cm /Im0 Do"
    if encoding == "1bit":
        # A stencil mask paints the current colour wherever a sample is 0, so
        # the set-bit-is-black input is inverted.  Inverted padding bits are 1
        # (unpainted) and lie outside /Width in any case.
        kind = "/ImageMask true /BitsPerComponent 1"
        content = f"q 0 g {place} Q".encode("ascii")
    else:
        kind = "/ColorSpace /DeviceGray /BitsPerComponent 8"
        content = f"q {place} Q".encode("ascii")

    # Objects 1 to 6 are the catalog, the page tree, the first page, its
    # image, the content stream every page shares and the document info, as
    # in a one-page file.  Further pages, and images not seen before, follow.
    objects: list[bytes] = [b"", b"", b"", b"", b"", b"<< /Producer (PeelPrint) >>"]
    objects[4] = (
        f"<< /Length {len(content)} >>\nstream\n".encode("ascii") + content + b"\nendstream"
    )
    image_numbers: dict[bytes, int] = {}
    page_numbers = []

    def add_image(bitmap: bytes, number: int | None = None) -> int:
        samples = bitmap.translate(_INVERT) if encoding == "1bit" else bitmap
        image = zlib.compress(samples, 6)
        body = (
            (
                f"<< /Type /XObject /Subtype /Image /Width {width_px} /Height {height_px} "
                f"{kind} /Interpolate false "
                f"/Filter /FlateDecode /Length {len(image)} >>\nstream\n"
            ).encode("ascii")
            + image
            + b"\nendstream"
        )
        if number is None:
            objects.append(body)
            number = len(objects)
        else:
            objects[number - 1] = body
        image_numbers[bitmap] = number
        return number

    def page(image_number: int) -> bytes:
        return (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] /Rotate 0 "
            f"/Resources << /XObject << /Im0 {image_number} 0 R >> >> /Contents 5 0 R >>"
        ).encode("ascii")

    for index, bitmap in enumerate(bitmaps):
        bitmap = bytes(bitmap)
        if index == 0:
            objects[2] = page(add_image(bitmap, 4))
            page_numbers.append(3)
            continue
        number = image_numbers.get(bitmap) or add_image(bitmap)
        objects.append(page(number))
        page_numbers.append(len(objects))
    kids = " ".join(f"{number} 0 R" for number in page_numbers)
    objects[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[1] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_numbers)} >>".encode("ascii")

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode("ascii") + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode("ascii")
    out += b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode("ascii")
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R /Info 6 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n"
    ).encode("ascii")
    return bytes(out)
