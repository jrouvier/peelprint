"""Write (and, for tests and inspection, read) PWG raster files.

PWG raster (PWG 5102.4) is the format IPP Everywhere printers must accept.  It
carries the bitmap itself, so nothing is re-rendered on the way to the print
head.  Two raster types are produced:

``black_1``
    1 bit per pixel, a set bit is black.
``sgray_8``
    8 bits per pixel, 0 is black and 255 is white.

Input bitmaps use the conventions described in :mod:`peelprint.pdf` and are
converted when the printer's raster type differs from the upload's encoding.
"""

from __future__ import annotations

import re
import struct

from .pdf import bitmap_size

__all__ = [
    "RASTER_TYPES",
    "gray8_to_onebit",
    "onebit_to_gray8",
    "read_pwg",
    "read_pwg_pages",
    "write_pwg",
    "write_pwg_pages",
]

RASTER_TYPES = ("black_1", "sgray_8")

SYNC_WORD = b"RaS2"
HEADER_SIZE = 1796

# cups_cspace_t values used by PWG raster.
COLORSPACE_BLACK = 3
COLORSPACE_SGRAY = 18

# Byte offsets into the 1796-byte page header (cups_page_header2_t, big-endian).
_OFF_MEDIA_CLASS = 0
_OFF_HW_RESOLUTION = 276
_OFF_PAGE_SIZE = 352
_OFF_WIDTH = 372
_OFF_HEIGHT = 376
_OFF_BITS_PER_COLOR = 384
_OFF_BITS_PER_PIXEL = 388
_OFF_BYTES_PER_LINE = 392
_OFF_COLOR_ORDER = 396
_OFF_COLOR_SPACE = 400
_OFF_NUM_COLORS = 420
_OFF_TOTAL_PAGE_COUNT = 452
_OFF_CROSS_FEED_TRANSFORM = 456
_OFF_FEED_TRANSFORM = 460
_OFF_ALTERNATE_PRIMARY = 480
_OFF_PAGE_SIZE_NAME = 1732

# 1-bit <-> 8-bit conversion tables.
_EXPAND = [bytes(0 if byte & (0x80 >> bit) else 255 for bit in range(8)) for byte in range(256)]
_THRESHOLD = bytes(0x31 if value < 128 else 0x30 for value in range(256))  # "1" is black

_RUN = re.compile(rb"(.)\1*", re.DOTALL)


def onebit_to_gray8(bitmap: bytes, width_px: int, height_px: int) -> bytes:
    """Expand a packed 1-bit bitmap (set bit = black) to 8-bit grey."""
    stride = (width_px + 7) // 8
    rows = []
    for y in range(height_px):
        row = bitmap[y * stride : (y + 1) * stride]
        rows.append(b"".join([_EXPAND[byte] for byte in row])[:width_px])
    return b"".join(rows)


def gray8_to_onebit(bitmap: bytes, width_px: int, height_px: int) -> bytes:
    """Threshold 8-bit grey at 128 and pack it MSB-first (set bit = black)."""
    stride = (width_px + 7) // 8
    pad = b"0" * (stride * 8 - width_px)
    rows = []
    for y in range(height_px):
        bits = bitmap[y * width_px : (y + 1) * width_px].translate(_THRESHOLD) + pad
        rows.append(int(bits, 2).to_bytes(stride, "big"))
    return b"".join(rows)


def _pack_line(line: bytes) -> bytes:
    """PackBits-style encoding of one line whose pixels are one byte each."""
    out = bytearray()
    literal = bytearray()

    def flush() -> None:
        for start in range(0, len(literal), 128):
            chunk = literal[start : start + 128]
            if len(chunk) == 1:
                out.append(0)  # a run of one
            else:
                out.append(257 - len(chunk))
            out.extend(chunk)
        literal.clear()

    for match in _RUN.finditer(line):
        length = match.end() - match.start()
        if length == 1:
            literal += match.group(1)
            continue
        flush()
        pixel = match.group(1)
        while length > 0:
            count = min(length, 128)
            if count == 1:
                literal += pixel
            else:
                out.append(count - 1)
                out += pixel
            length -= count
    flush()
    return bytes(out)


def _header(
    width_px: int,
    height_px: int,
    bits: int,
    colorspace: int,
    dpi_x: int,
    dpi_y: int,
    page_size_name: str,
    total_pages: int = 1,
) -> bytes:
    header = bytearray(HEADER_SIZE)

    def put(offset: int, *values: int) -> None:
        struct.pack_into(f">{len(values)}I", header, offset, *values)

    header[_OFF_MEDIA_CLASS : _OFF_MEDIA_CLASS + 9] = b"PwgRaster"
    put(_OFF_HW_RESOLUTION, dpi_x, dpi_y)
    put(_OFF_PAGE_SIZE, round(width_px * 72 / dpi_x), round(height_px * 72 / dpi_y))
    put(_OFF_WIDTH, width_px)
    put(_OFF_HEIGHT, height_px)
    put(_OFF_BITS_PER_COLOR, bits)
    put(_OFF_BITS_PER_PIXEL, bits)
    put(_OFF_BYTES_PER_LINE, (width_px * bits + 7) // 8)
    put(_OFF_COLOR_ORDER, 0)  # chunky
    put(_OFF_COLOR_SPACE, colorspace)
    put(_OFF_NUM_COLORS, 1)
    put(_OFF_TOTAL_PAGE_COUNT, total_pages)
    put(_OFF_CROSS_FEED_TRANSFORM, 1)
    put(_OFF_FEED_TRANSFORM, 1)
    put(_OFF_ALTERNATE_PRIMARY, 0x00FFFFFF)
    name = page_size_name.encode("ascii", "replace")[:63]
    header[_OFF_PAGE_SIZE_NAME : _OFF_PAGE_SIZE_NAME + len(name)] = name
    return bytes(header)


def write_pwg(
    bitmap: bytes,
    width_px: int,
    height_px: int,
    encoding: str,
    *,
    dpi_x: int,
    dpi_y: int | None = None,
    raster_type: str = "black_1",
    page_size_name: str = "",
) -> bytes:
    """Return a one-page PWG raster file holding ``bitmap``.

    ``encoding`` describes the input (``1bit`` or ``gray8``); ``raster_type``
    selects the output (``black_1`` or ``sgray_8``).  ``page_size_name`` is the
    PWG media keyword, recorded in the header's PageSizeName field.
    """
    return write_pwg_pages(
        [bitmap], width_px, height_px, encoding, dpi_x=dpi_x, dpi_y=dpi_y,
        raster_type=raster_type, page_size_name=page_size_name,
    )


def write_pwg_pages(
    bitmaps: list[bytes],
    width_px: int,
    height_px: int,
    encoding: str,
    *,
    dpi_x: int,
    dpi_y: int | None = None,
    raster_type: str = "black_1",
    page_size_name: str = "",
) -> bytes:
    """Return a PWG raster file with one page per bitmap, all the same size.

    A label printer feeds the pages of one job without stopping between
    them, where separate jobs would each feed (and on a DYMO, back up) on
    their own.
    """
    dpi_y = dpi_x if dpi_y is None else dpi_y
    if raster_type not in RASTER_TYPES:
        raise ValueError(f"unknown raster type {raster_type!r}")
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
    if raster_type == "black_1":
        bits, colorspace = 1, COLORSPACE_BLACK
        stride = (width_px + 7) // 8
        # Padding bits past the last pixel must not look like ink.
        spare = stride * 8 - width_px
        mask = (0xFF << spare) & 0xFF if spare else 0xFF
    else:
        bits, colorspace = 8, COLORSPACE_SGRAY
        stride = width_px
        mask = 0xFF
    header = _header(
        width_px, height_px, bits, colorspace, int(dpi_x), int(dpi_y), page_size_name,
        total_pages=len(bitmaps),
    )

    out = bytearray(SYNC_WORD)
    for bitmap in bitmaps:
        bitmap = bytes(bitmap)
        if raster_type == "black_1" and encoding == "gray8":
            bitmap = gray8_to_onebit(bitmap, width_px, height_px)
        elif raster_type == "sgray_8" and encoding == "1bit":
            bitmap = onebit_to_gray8(bitmap, width_px, height_px)
        out += header
        y = 0
        while y < height_px:
            line = bitmap[y * stride : (y + 1) * stride]
            if mask != 0xFF:
                line = line[:-1] + bytes((line[-1] & mask,))
            repeat = 1
            while (
                repeat < 256
                and y + repeat < height_px
                and _same_line(bitmap, y + repeat, stride, mask, line)
            ):
                repeat += 1
            out.append(repeat - 1)
            out += _pack_line(line)
            y += repeat
    return bytes(out)


def _same_line(bitmap: bytes, y: int, stride: int, mask: int, line: bytes) -> bool:
    other = bitmap[y * stride : (y + 1) * stride]
    if mask != 0xFF:
        other = other[:-1] + bytes((other[-1] & mask,))
    return other == line


def read_pwg(data: bytes) -> tuple[dict, bytes]:
    """Decode the first page of a PWG raster file.

    Returns ``(header, bitmap)`` where ``header`` holds the fields PeelPrint
    writes and ``bitmap`` is the unpacked rows (``1bit`` layout for ``black_1``,
    ``gray8`` layout for ``sgray_8``).  Only 1 and 8 bits per pixel are
    supported; this is a test and debugging aid, not a general reader.
    """
    if data[:4] != SYNC_WORD:
        raise ValueError("not a PWG raster file (bad sync word)")
    header, bitmap, _ = _read_page(data, 4)
    return header, bitmap


def read_pwg_pages(data: bytes) -> list[tuple[dict, bytes]]:
    """Decode every page of a PWG raster file, as :func:`read_pwg` does the first."""
    if data[:4] != SYNC_WORD:
        raise ValueError("not a PWG raster file (bad sync word)")
    pages = []
    pos = 4
    while pos < len(data):
        header, bitmap, pos = _read_page(data, pos)
        pages.append((header, bitmap))
    return pages


def _read_page(data: bytes, start: int) -> tuple[dict, bytes, int]:
    """One page from ``start``: ``(header, bitmap, offset after the page)``."""
    if len(data) < start + HEADER_SIZE:
        raise ValueError("truncated PWG raster header")
    raw = data[start : start + HEADER_SIZE]

    def get(offset: int) -> int:
        return struct.unpack_from(">I", raw, offset)[0]

    def text(offset: int) -> str:
        return raw[offset : offset + 64].split(b"\0", 1)[0].decode("ascii", "replace")

    header = {
        "media_class": text(_OFF_MEDIA_CLASS),
        "resolution": (get(_OFF_HW_RESOLUTION), get(_OFF_HW_RESOLUTION + 4)),
        "page_size": (get(_OFF_PAGE_SIZE), get(_OFF_PAGE_SIZE + 4)),
        "width": get(_OFF_WIDTH),
        "height": get(_OFF_HEIGHT),
        "bits_per_color": get(_OFF_BITS_PER_COLOR),
        "bits_per_pixel": get(_OFF_BITS_PER_PIXEL),
        "bytes_per_line": get(_OFF_BYTES_PER_LINE),
        "color_order": get(_OFF_COLOR_ORDER),
        "color_space": get(_OFF_COLOR_SPACE),
        "num_colors": get(_OFF_NUM_COLORS),
        "total_page_count": get(_OFF_TOTAL_PAGE_COUNT),
        "cross_feed_transform": get(_OFF_CROSS_FEED_TRANSFORM),
        "feed_transform": get(_OFF_FEED_TRANSFORM),
        "page_size_name": text(_OFF_PAGE_SIZE_NAME),
    }
    if header["bits_per_pixel"] not in (1, 8):
        raise ValueError("only 1 and 8 bits per pixel are supported")
    stride = header["bytes_per_line"]
    height = header["height"]
    if stride == 0 or stride * height > 256 * 1024 * 1024:
        raise ValueError("implausible PWG raster dimensions")

    rows = bytearray()
    pos = start + HEADER_SIZE
    decoded = 0
    try:
        while decoded < height:
            repeat = data[pos] + 1
            pos += 1
            line = bytearray()
            while len(line) < stride:
                code = data[pos]
                pos += 1
                if code <= 127:
                    line += data[pos : pos + 1] * (code + 1)
                    pos += 1
                elif code == 128:
                    raise ValueError("reserved run-length code 128")
                else:
                    count = 257 - code
                    chunk = data[pos : pos + count]
                    if len(chunk) != count:
                        raise IndexError
                    line += chunk
                    pos += count
            if len(line) != stride:
                raise ValueError("a run crosses the end of a line")
            repeat = min(repeat, height - decoded)
            rows += bytes(line) * repeat
            decoded += repeat
    except IndexError:
        raise ValueError("truncated PWG raster data") from None
    return header, bytes(rows), pos
