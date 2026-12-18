"""PWG raster writer: header fields and a full decode back to the input bitmap."""

from __future__ import annotations

import random
import struct

import pytest

from peelprint import patterns
from peelprint.pwgraster import (
    HEADER_SIZE,
    _pack_line,
    gray8_to_onebit,
    onebit_to_gray8,
    read_pwg,
    write_pwg,
)


def u32(data: bytes, offset: int) -> int:
    """A big-endian field of the page header (offsets per PWG 5102.4 table 3)."""
    return struct.unpack_from(">I", data, 4 + offset)[0]


def random_bitmap(width: int, height: int, seed: int = 1) -> bytes:
    rng = random.Random(seed)
    stride = (width + 7) // 8
    spare = stride * 8 - width
    rows = []
    for _ in range(height):
        row = bytearray(rng.randbytes(stride))
        row[-1] &= (0xFF << spare) & 0xFF  # keep the padding bits clear
        rows.append(bytes(row))
    return b"".join(rows)


def test_header_black_1():
    width, height = 329, 1050
    data = write_pwg(
        bytes(42 * height),
        width,
        height,
        "1bit",
        dpi_x=300,
        raster_type="black_1",
        page_size_name="custom_27.86x88.9mm_27.86x88.9mm",
    )
    assert data[:4] == b"RaS2"
    assert data[4:13] == b"PwgRaster" and data[13] == 0
    assert (u32(data, 276), u32(data, 280)) == (300, 300)  # HWResolution
    assert (u32(data, 352), u32(data, 356)) == (79, 252)  # PageSize in points
    assert (u32(data, 372), u32(data, 376)) == (329, 1050)  # cupsWidth, cupsHeight
    assert u32(data, 384) == 1  # cupsBitsPerColor
    assert u32(data, 388) == 1  # cupsBitsPerPixel
    assert u32(data, 392) == 42  # cupsBytesPerLine
    assert u32(data, 396) == 0  # cupsColorOrder: chunky
    assert u32(data, 400) == 3  # cupsColorSpace: black
    assert u32(data, 420) == 1  # cupsNumColors
    assert u32(data, 452) == 1  # TotalPageCount
    assert (u32(data, 456), u32(data, 460)) == (1, 1)  # cross-feed and feed transforms
    name = data[4 + 1732 : 4 + 1796].rstrip(b"\0")
    assert name == b"custom_27.86x88.9mm_27.86x88.9mm"
    # A blank page is one line repeated; 1050 lines need five repeat groups.
    assert len(data) == 4 + HEADER_SIZE + 5 * 3


def test_header_sgray_8():
    data = write_pwg(bytes([255]) * (812 * 4), 812, 4, "gray8", dpi_x=203, raster_type="sgray_8")
    assert (u32(data, 276), u32(data, 280)) == (203, 203)
    assert (u32(data, 372), u32(data, 376)) == (812, 4)
    assert u32(data, 384) == 8 and u32(data, 388) == 8
    assert u32(data, 392) == 812
    assert u32(data, 400) == 18  # sGray
    assert (u32(data, 352), u32(data, 356)) == (288, 1)
    header, _ = read_pwg(data)
    assert header["color_space"] == 18 and header["bits_per_pixel"] == 8


@pytest.mark.parametrize(("width", "height"), [(1, 1), (8, 3), (13, 7), (329, 60), (812, 9)])
def test_black_1_decodes_to_the_input(width: int, height: int):
    bitmap = random_bitmap(width, height)
    header, decoded = read_pwg(write_pwg(bitmap, width, height, "1bit", dpi_x=300))
    assert (header["width"], header["height"]) == (width, height)
    assert decoded == bitmap


def test_sgray_8_decodes_to_the_input():
    rng = random.Random(7)
    width, height = 257, 20
    rows = [bytes(rng.choice((0, 0, 255, 128)) for _ in range(width)) for _ in range(height // 2)]
    bitmap = b"".join(row * 2 for row in rows)  # every row twice, to exercise line repeats
    _, decoded = read_pwg(
        write_pwg(bitmap, width, height, "gray8", dpi_x=203, raster_type="sgray_8")
    )
    assert decoded == bitmap


def test_real_patterns_survive_both_raster_types():
    width, height = 329, 400
    bitmap = patterns.pixel_pattern(width, height, "TEST")
    _, black = read_pwg(write_pwg(bitmap, width, height, "1bit", dpi_x=300))
    assert black == bitmap
    _, gray = read_pwg(write_pwg(bitmap, width, height, "1bit", dpi_x=300, raster_type="sgray_8"))
    assert gray == onebit_to_gray8(bitmap, width, height)
    assert gray8_to_onebit(gray, width, height) == bitmap


def test_conversion_polarity():
    # One row, ten pixels: black, white, black, then white.
    onebit = bytes([0b10100000, 0b00000000])
    gray = onebit_to_gray8(onebit, 10, 1)
    assert gray == bytes([0, 255, 0, 255, 255, 255, 255, 255, 255, 255])
    assert gray8_to_onebit(gray, 10, 1) == onebit
    # Thresholding: below 128 is black.
    assert gray8_to_onebit(bytes([127, 128]), 2, 1) == bytes([0b10000000])


def test_gray_input_to_black_1():
    gray = bytes([0, 255, 0, 255, 200, 20, 255, 255, 0])
    _, decoded = read_pwg(write_pwg(gray, 9, 1, "gray8", dpi_x=300, raster_type="black_1"))
    assert decoded == bytes([0b10100100, 0b10000000])


def test_padding_bits_never_become_ink():
    # The caller left rubbish in the three padding bits of a 5-pixel-wide row.
    _, decoded = read_pwg(write_pwg(bytes([0b10001111]), 5, 1, "1bit", dpi_x=300))
    assert decoded == bytes([0b10001000])


def test_line_repeat_counts_split_at_256():
    line = bytes([0xAA, 0x55])
    data = write_pwg(line * 600, 16, 600, "1bit", dpi_x=300)
    body = data[4 + HEADER_SIZE :]
    packed = _pack_line(line)
    assert body == (bytes([255]) + packed) * 2 + bytes([600 - 512 - 1]) + packed


@pytest.mark.parametrize(
    ("line", "packed"),
    [
        (b"\x00" * 5, b"\x04\x00"),  # a run of five
        (b"\x01\x02\x03", b"\xfe\x01\x02\x03"),  # three literals: 257 - 3
        (b"\x07", b"\x00\x07"),  # a single pixel is a run of one
        (b"\x00" * 130, b"\x7f\x00\x01\x00"),  # runs split at 128
        (b"\x00" * 129, b"\x7f\x00\x00\x00"),  # ... leaving a run of one
        (b"\x01\x01\x02\x03\x03", b"\x01\x01\x00\x02\x01\x03"),
    ],
)
def test_pack_line(line: bytes, packed: bytes):
    assert _pack_line(line) == packed


def test_long_literal_runs_split_at_128():
    line = bytes(range(200))
    packed = _pack_line(line)
    assert packed == bytes([257 - 128]) + line[:128] + bytes([257 - 72]) + line[128:]


@pytest.mark.parametrize(
    "kwargs",
    [
        {"raster_type": "srgb_8"},
        {"dpi_x": 0},
    ],
)
def test_invalid_arguments(kwargs):
    arguments = {"dpi_x": 300, **kwargs}
    with pytest.raises(ValueError):
        write_pwg(b"\x00", 8, 1, "1bit", **arguments)
    with pytest.raises(ValueError):
        write_pwg(b"\x00\x00", 8, 1, "1bit", dpi_x=300)


def test_read_rejects_garbage():
    with pytest.raises(ValueError):
        read_pwg(b"%PDF-1.4")
    good = write_pwg(random_bitmap(64, 8), 64, 8, "1bit", dpi_x=300)
    with pytest.raises(ValueError):
        read_pwg(good[:-3])


def test_several_pages():
    from peelprint import pwgraster as pwg

    a = bytes([0xF0]) * 20
    b = bytes([0x0F]) * 20
    data = pwg.write_pwg_pages([a, b, a], 8, 20, "1bit", dpi_x=300, page_size_name="x")
    pages = pwg.read_pwg_pages(data)
    assert [bitmap for _, bitmap in pages] == [a, b, a]
    assert [header["total_page_count"] for header, _ in pages] == [3, 3, 3]
    assert pwg.read_pwg(data)[1] == a
    gray = pwg.write_pwg_pages([a, b], 8, 20, "1bit", dpi_x=300, raster_type="sgray_8")
    assert [bitmap for _, bitmap in pwg.read_pwg_pages(gray)] == [
        pwg.onebit_to_gray8(a, 8, 20), pwg.onebit_to_gray8(b, 8, 20),
    ]
