"""Server-rendered test labels."""

from __future__ import annotations

import math

import pytest

from peelprint import patterns
from peelprint.patterns import Canvas
from peelprint.pdf import bitmap_size


def pixels(bitmap: bytes, width: int, height: int) -> list[list[int]]:
    stride = (width + 7) // 8
    return [
        [(bitmap[y * stride + x // 8] >> (7 - x % 8)) & 1 for x in range(width)]
        for y in range(height)
    ]


def test_canvas_packs_msb_first_with_row_padding():
    canvas = Canvas(10, 2)
    canvas.rect(0, 0, 1, 1)
    canvas.rect(9, 1, 10, 2)
    assert canvas.to_1bit() == bytes([0b10000000, 0b00000000, 0b00000000, 0b01000000])


def test_canvas_clips():
    canvas = Canvas(4, 4)
    canvas.rect(-5, -5, 100, 100)
    canvas.rect(3, 3, 2, 9)  # empty
    assert canvas.to_1bit() == bytes([0xF0] * 4)
    with pytest.raises(ValueError):
        Canvas(0, 5)


def test_text_glyph():
    canvas = Canvas(5, 7)
    canvas.text(0, 0, "t")  # lower case is drawn as upper case
    assert pixels(canvas.to_1bit(), 5, 7) == [
        [1, 1, 1, 1, 1],
        [0, 0, 1, 0, 0],
        [0, 0, 1, 0, 0],
        [0, 0, 1, 0, 0],
        [0, 0, 1, 0, 0],
        [0, 0, 1, 0, 0],
        [0, 0, 1, 0, 0],
    ]
    assert Canvas.text_width("TOP", 2) == 34


def test_every_glyph_is_five_by_seven():
    for char, glyph in patterns._FONT.items():
        assert len(glyph) == 14, char
        assert all(int(glyph[i : i + 2], 16) < 32 for i in range(0, 14, 2)), char


@pytest.mark.parametrize(
    ("width", "height"), [(329, 1050), (640, 263), (150, 563), (812, 1218), (300, 300), (40, 30)]
)
@pytest.mark.parametrize("pattern", patterns.PATTERNS)
def test_patterns_have_the_right_size(pattern: str, width: int, height: int):
    bitmap = patterns.render(pattern, width, height, f"{width}X{height} 300DPI PDF")
    assert len(bitmap) == bitmap_size(width, height, "1bit")
    assert any(bitmap)


def test_calibration_arrow_points_at_row_zero():
    """The arrow's tip is above its base, and it is symmetric about the centre line."""
    width, height = 329, 1050
    grid = pixels(patterns.calibration_label(width, height), width, height)
    centre = width // 2
    # Below the text block the centre column is solid ink down to the bottom margin.
    ink_rows = [y for y in range(height) if grid[y][centre]]
    assert ink_rows[-1] > height * 0.9
    # The arrow is the unbroken run of ink on the centre column around mid-height.
    tip = height // 2
    while grid[tip - 1][centre]:
        tip -= 1
    assert height * 0.1 < tip < height * 0.3  # just under the text, near row 0
    assert sum(grid[tip]) == 1  # a one-pixel point...
    widths = [sum(row) for row in grid[tip : tip + 40]]
    assert widths == sorted(widths) and widths[-1] > 20  # ...that widens downwards
    arrow_rows = [y for y in range(tip, height) if grid[y][centre]]
    shaft = sum(grid[height // 2])
    assert max(sum(grid[y]) for y in arrow_rows) > shaft  # the head is wider than the shaft
    for y in (arrow_rows[0], arrow_rows[-1]):
        row = grid[y]
        assert row == row[::-1] or sum(row[:centre]) == sum(row[centre + 1 :])
    # Nothing is drawn on the outermost pixels.
    assert not any(grid[0]) and not any(row[0] for row in grid)


def test_pixel_pattern_contents():
    width, height = 329, 1050
    grid = pixels(patterns.pixel_pattern(width, height, "329X1050 300DPI PDF"), width, height)
    inner = [tuple(row[60:-60]) for row in grid]
    rows = set(inner)
    span = width - 120
    # 1-pixel vertical lines and both phases of the 1-pixel checkerboard.
    assert {tuple((x + phase) % 2 for x in range(span)) for phase in (0, 1)} <= rows
    # 1-pixel horizontal lines: a solid row directly above an empty one.
    solid, empty = tuple([1] * span), tuple([0] * span)
    assert any(inner[y] == solid and inner[y + 1] == empty and inner[y + 2] == solid
               for y in range(height - 2))
    # 2-pixel checkerboard and lines: a row of 1100 repeated, in some phase.
    assert rows & {tuple(((x + phase) // 2) % 2 for x in range(span)) for phase in range(4)}
    # 8-pixel grid: single pixels seven apart.
    assert rows & {tuple(int((x + phase) % 8 == 0) for x in range(span)) for phase in range(8)}


# -- margins ------------------------------------------------------------------

# The DYMO 30323 as the reference queue reports it: 638x1191 px at 300 dpi.
DYMO_MARGINS_MM = {"top": 5.42, "right": 1.02, "bottom": 1.52, "left": 1.52}
MM_300 = (300 / 25.4, 300 / 25.4)
CAPTION = "638X1191 300DPI PDF"

MEDIA = [
    # width, height, margins in mm (None: the printer reported none), dpi
    (638, 1191, DYMO_MARGINS_MM, 300),
    (329, 1050, {"top": 5.84, "right": 1.02, "bottom": 1.52, "left": 1.52}, 300),
    (640, 263, {"top": 1.52, "right": 1.02, "bottom": 1.52, "left": 0.0}, 300),
    (812, 1218, {"top": 1.0, "right": 1.0, "bottom": 1.0, "left": 1.0}, 203),
    (812, 1218, None, 203),
    (150, 563, None, 300),
    (300, 300, {"top": 9.48, "right": 5.0, "bottom": 1.52, "left": 0.0}, 300),
    (60, 40, None, 300),
]


def find_text(grid: list[list[int]], text: str, scale: int) -> list[tuple[int, int]]:
    """Every ``(x, y)`` at which ``text`` is drawn at ``scale`` in ``grid``."""
    stamp = Canvas(Canvas.text_width(text, scale), 7 * scale)
    stamp.text(0, 0, text, scale)
    needle = [bytes(row) for row in stamp.rows]
    haystack = [bytes(row) for row in grid]
    found = []
    for y in range(len(haystack) - len(needle) + 1):
        x = haystack[y].find(needle[0])
        while x != -1:
            if all(haystack[y + dy][x : x + len(needle[dy])] == needle[dy]
                   for dy in range(len(needle))):
                found.append((x, y))
            x = haystack[y].find(needle[0], x + 1)
    return found


def test_margins_to_px_rounds_up_and_keeps_the_sides_apart():
    assert patterns.margins_to_px(DYMO_MARGINS_MM, 300, 300) == (65, 13, 18, 18)
    # top/bottom use the feed resolution, left/right the cross-feed resolution.
    assert patterns.margins_to_px(DYMO_MARGINS_MM, 300, 600) == (129, 13, 36, 18)
    assert patterns.margins_to_px({"top": 0, "right": 0, "bottom": 0, "left": 0}, 300, 300) == (
        0, 0, 0, 0,
    )
    assert patterns.margins_to_px({"top": 25.4, "right": 0, "bottom": 0, "left": 0}, 300, 300)[
        0
    ] == 300  # exact values are not pushed up a pixel by rounding error


def test_unknown_margins_get_a_conservative_default():
    assert patterns.DEFAULT_MARGINS_MM == {"top": 6.0, "right": 3.0, "bottom": 6.0, "left": 3.0}
    assert patterns.margins_to_px(None, 300, 300) == (71, 36, 71, 36)


def test_imageable_area():
    # (top, right, bottom, left): top is row 0, left is column 0.
    assert patterns.imageable_area(638, 1191, (65, 13, 18, 18)) == (18, 65, 625, 1173)
    assert patterns.imageable_area(100, 100, (0, 0, 0, 0)) == (0, 0, 100, 100)
    # Absurd margins are scaled back so half of each dimension stays usable.
    x0, y0, x1, y1 = patterns.imageable_area(100, 100, (400, 10, 400, 10))
    assert (x0, x1) == (10, 90) and y1 - y0 >= 50 and y0 == 100 - y1


@pytest.mark.parametrize(("width", "height", "margins_mm", "dpi"), MEDIA)
def test_arrow_stays_inside_the_imageable_area(width, height, margins_mm, dpi):
    margins = patterns.margins_to_px(margins_mm, dpi, dpi)
    x0, y0, x1, y1 = patterns.imageable_area(width, height, margins)
    grid = pixels(
        patterns.calibration_label(width, height, CAPTION, margins, (dpi / 25.4,) * 2),
        width, height,
    )
    outside = [
        (x, y) for y in range(height) for x in range(width)
        if grid[y][x] and not (x0 <= x < x1 and y0 <= y < y1)
    ]
    assert outside == []
    # ... with a safety inset: the outermost printable pixels stay clear too.
    assert not any(grid[y0][x0:x1]) and not any(grid[y1 - 1][x0:x1])
    assert not any(grid[y][x0] or grid[y][x1 - 1] for y in range(y0, y1))


def render_pixels(width, height, margins_mm, dpi):
    mm = (dpi / 25.4,) * 2
    margins = patterns.margins_to_px(margins_mm, dpi, dpi)
    area = patterns.imageable_area(width, height, margins)
    grid = pixels(patterns.pixel_pattern(width, height, CAPTION, margins, mm), width, height)
    return grid, area, patterns.comb_layout(width, height, margins, mm)


def boxes_overlap(a, b) -> bool:
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


@pytest.mark.parametrize(("width", "height", "margins_mm", "dpi"), MEDIA)
def test_only_comb_dashes_reach_into_the_margins(width, height, margins_mm, dpi):
    grid, (x0, y0, x1, y1), combs = render_pixels(width, height, margins_mm, dpi)
    allowed = set()
    for comb in combs.values():
        for bx0, by0, bx1, by1 in comb.dashes.values():
            allowed.update((x, y) for y in range(by0, by1) for x in range(bx0, bx1))
    outside = {
        (x, y) for y in range(height) for x in range(width)
        if grid[y][x] and not (x0 <= x < x1 and y0 <= y < y1)
    }
    assert outside <= allowed
    # Every dash is drawn in full, whichever side of the boundary it is on.
    assert all(grid[y][x] for x, y in allowed)


@pytest.mark.parametrize(("width", "height", "margins_mm", "dpi"), MEDIA[:5])
def test_comb_has_one_dash_per_pixel_of_distance(width, height, margins_mm, dpi):
    """From the page edge (distance 0) to 1.5 mm inside the advertised boundary."""
    grid, (x0, y0, x1, y1), combs = render_pixels(width, height, margins_mm, dpi)
    assert set(combs) == {"top", "right", "bottom", "left"}
    inside = math.ceil(1.5 * dpi / 25.4)
    margin = {"top": y0, "left": x0, "bottom": height - y1, "right": width - x1}
    for edge, comb in combs.items():
        assert sorted(comb.dashes) == list(range(-margin[edge], inside + 1)), edge
        assert comb.last == inside and comb.first == -min(margin[edge], comb.period - inside - 1)
        for offset, (bx0, by0, bx1, by1) in comb.dashes.items():
            distance = margin[edge] + offset  # from the page edge
            if edge == "top":
                assert (by0, by1) == (distance, distance + 1)
            elif edge == "bottom":
                assert (by0, by1) == (height - 1 - distance, height - distance)
            elif edge == "left":
                assert (bx0, bx1) == (distance, distance + 1)
            else:
                assert (bx0, bx1) == (width - 1 - distance, width - distance)
            # One pixel thick, and long enough to see.
            length = max(bx1 - bx0, by1 - by0)
            assert min(bx1 - bx0, by1 - by0) == 1 and length == comb.slot_px - 2 >= 4
            # Inside the area exactly when the offset is not negative.
            assert (x0 <= bx0 and bx1 <= x1 and y0 <= by0 and by1 <= y1) == (offset >= 0)


@pytest.mark.parametrize(("width", "height", "margins_mm", "dpi"), MEDIA[:5])
def test_comb_dashes_are_separately_visible(width, height, margins_mm, dpi):
    """Neighbouring offsets never touch: a dash's neighbours are in other slots."""
    _, _, combs = render_pixels(width, height, margins_mm, dpi)
    every = [box for comb in combs.values() for box in comb.dashes.values()]
    for comb in combs.values():
        for offset, (bx0, by0, bx1, by1) in comb.dashes.items():
            grown = (bx0 - 1, by0 - 1, bx1 + 1, by1 + 1)
            touching = [box for box in every if boxes_overlap(grown, box)]
            assert touching == [(bx0, by0, bx1, by1)], (comb.edge, offset)
        # A staircase: each step along the edge is one pixel further in.
        along = 0 if comb.edge in ("top", "bottom") else 1
        for offset in range(comb.first, comb.last):
            step = comb.dashes[offset + 1][along] - comb.dashes[offset][along]
            assert step == comb.slot_px
        # Dashes that share a slot are a whole period apart.
        for offset in comb.dashes:
            if offset + comb.period in comb.dashes:
                assert comb.dashes[offset][along] == comb.dashes[offset + comb.period][along]


def test_dymo_comb_geometry():
    """The reference media: 638x1191 px, imageable x 18-625, y 65-1173."""
    grid, _, combs = render_pixels(638, 1191, DYMO_MARGINS_MM, 300)
    top, bottom, left = combs["top"], combs["bottom"], combs["left"]
    assert (top.slot_px, top.period, top.first, top.last) == (18, 29, -10, 18)
    assert top.dashes[0] == (241, 65, 257, 66)  # the first row inside the area
    assert top.dashes[-1] == (223, 64, 239, 65)  # the last row of the margin
    assert top.dashes[-65] == (115, 0, 131, 1)  # the page's first row
    assert top.dashes[18][1] == 65 + 18
    # The 4.32 pt bottom margin: offset 0 is row 1172, the row the old border lost.
    assert bottom.dashes[0] == (241, 1172, 257, 1173)
    assert bottom.dashes[1][1] == 1171 and bottom.dashes[-1][1] == 1173
    assert bottom.dashes[-18][1] == 1190
    assert left.dashes[0][0] == 18 and left.dashes[-18][0] == 0
    # A triangle under the offset-0 dash points at it from inside the area.
    assert top.pointer == ((249, 67, 250, 68), (248, 68, 251, 69), (247, 69, 252, 70))
    assert all(grid[y][x] for x0, y0, x1, y1 in top.pointer
               for y in range(y0, y1) for x in range(x0, x1))


@pytest.mark.parametrize(("width", "height", "margins_mm", "dpi"), MEDIA[:5])
def test_comb_labels_are_inside_the_area_under_their_dash(width, height, margins_mm, dpi):
    grid, (x0, y0, x1, y1), combs = render_pixels(width, height, margins_mm, dpi)
    for comb in combs.values():
        texts = [text for text, _, _ in comb.labels]
        assert "0" in texts and len(texts) >= 4
        offsets = [int(text) for text in texts]
        assert offsets == sorted(offsets) and len(set(offsets)) == len(offsets)
        assert all(comb.first <= offset <= comb.last for offset in offsets)
        for text, x, y in comb.labels:
            width_px = Canvas.text_width(text)
            assert x0 < x and x + width_px < x1 and y0 < y and y + 7 < y1, (comb.edge, text)
            assert (x, y) in find_text(grid, text, 1), (comb.edge, text)
            # Centred on its dash's slot, measured along the edge.
            dash = comb.dashes[int(text)]
            if comb.edge in ("top", "bottom"):
                assert abs((x + width_px / 2) - (dash[0] + dash[2]) / 2) <= 1.5
            else:
                assert abs((y + 3.5) - (dash[1] + dash[3]) / 2) <= 1.5
        for bx0, by0, bx1, by1 in comb.pointer:
            assert x0 <= bx0 and bx1 <= x1 and y0 <= by0 and by1 <= y1


def test_no_border_on_the_boundary():
    """The boundary pixel row is too fragile to carry a mark; only its dash is there."""
    grid, (x0, y0, x1, y1), combs = render_pixels(638, 1191, DYMO_MARGINS_MM, 300)
    assert sum(grid[y1 - 1]) == 16 and sum(grid[y0]) == 16  # one dash each
    assert sum(grid[y][x0] for y in range(1191)) == 16


def test_small_labels_get_no_combs_but_keep_the_safety_inset():
    grid, (x0, y0, x1, y1), combs = render_pixels(150, 563, None, 300)
    assert combs == {}
    assert not any(grid[y0]) and not any(grid[y1 - 1])
    assert not any(row[x0] or row[x1 - 1] for row in grid)
    assert not any(any(row) for row in grid[:y0])


@pytest.mark.parametrize(("width", "height", "margins_mm", "dpi"), MEDIA[:5])
@pytest.mark.parametrize("pattern", patterns.PATTERNS)
def test_caption_is_printed_inside_the_imageable_area(pattern, width, height, margins_mm, dpi):
    margins = patterns.margins_to_px(margins_mm, dpi, dpi)
    x0, y0, x1, y1 = patterns.imageable_area(width, height, margins)
    bitmap = patterns.render(pattern, width, height, CAPTION, margins, (dpi / 25.4,) * 2)
    grid = pixels(bitmap, width, height)
    found = find_text(grid, CAPTION, 2) + find_text(grid, CAPTION, 1)
    assert found, "the size/dpi/format caption is missing"
    for x, y in found:
        assert x0 < x and y0 < y and y + 7 < y1 and x + Canvas.text_width(CAPTION, 1) < x1
    if pattern == "pixels" and height > 1000:
        assert len(found) == 2  # at the top and again at the bottom


def test_dymo_leading_edge_text_is_below_the_margin():
    """The hardware check: "TOP" and "1PX V" were cut off by the 5.42 mm top margin."""
    margins = patterns.margins_to_px(DYMO_MARGINS_MM, 300, 300)
    arrow = pixels(patterns.calibration_label(638, 1191, CAPTION, margins, MM_300), 638, 1191)
    first_ink = next(y for y in range(1191) if any(arrow[y]))
    assert first_ink >= 65 + 6  # margin plus the safety inset
    scale = next(s for s in range(12, 0, -1) if find_text(arrow, "TOP", s))
    assert find_text(arrow, "TOP", scale)[0][1] == first_ink
    pattern = pixels(patterns.pixel_pattern(638, 1191, CAPTION, margins, MM_300), 638, 1191)
    ((_, label_y),) = find_text(pattern, "1PX V", 2)
    assert label_y > 65 + 6
    assert find_text(pattern, CAPTION, 2)[0][1] > 65 + 6


def test_bands_are_not_scaled_by_margins():
    """Margins crop the test bands; the pixel pitch never changes."""
    margins = patterns.margins_to_px(DYMO_MARGINS_MM, 300, 300)
    grid = pixels(patterns.pixel_pattern(638, 1191, CAPTION, margins, MM_300), 638, 1191)
    rows = {tuple(row[80:560]) for row in grid}
    one_px = {tuple((x + p) % 2 for x in range(480)) for p in (0, 1)}
    two_px = {tuple(((x + p) // 2) % 2 for x in range(480)) for p in range(4)}
    assert one_px <= rows  # both phases: the 1-pixel checkerboard
    assert rows & two_px  # the 2-pixel lines and checkerboard


def test_caption_changes_the_bitmap():
    a = patterns.pixel_pattern(329, 600, "300DPI PDF")
    b = patterns.pixel_pattern(329, 600, "300DPI PWG")
    assert a != b


def test_unknown_pattern():
    with pytest.raises(ValueError, match="unknown pattern"):
        patterns.render("plaid", 10, 10)
