"""Server-rendered test labels: the orientation calibration and a pixel-exactness pattern.

These are the only bitmaps the server draws itself.  Everything else is
rendered in the browser (DESIGN.md, D1), but the calibration label must work
before the client knows which way the printer feeds (D6), and the
pixel-exactness pattern has to be identical no matter which browser asks for
it (D5).

Both functions return a ``1bit`` bitmap in page orientation: row 0 is the edge
the printer treats as the top of the page (the leading edge, confirmed on a
DYMO LabelWriter), and a set bit is black.  Both keep their content inside the
printer's imageable area: what lies in a margin is not shifted, just not
printed.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

__all__ = [
    "DEFAULT_MARGINS_MM",
    "PATTERNS",
    "Canvas",
    "Comb",
    "calibration_label",
    "comb_layout",
    "imageable_area",
    "margins_to_px",
    "pixel_pattern",
    "render",
]

PATTERNS = ("arrow", "pixels")

# A 5x7 dot-matrix font, one string of seven hex digit pairs per glyph (each
# pair is a row, the five low bits are the columns, left to right).
_FONT = {
    " ": "00000000000000",
    "A": "0E11111F111111",
    "B": "1E11111E11111E",
    "C": "0E11101010110E",
    "D": "1E11111111111E",
    "E": "1F10101E10101F",
    "F": "1F10101E101010",
    "G": "0E11101711110F",
    "H": "1111111F111111",
    "I": "0E04040404040E",
    "J": "0702020202120C",
    "K": "11121418141211",
    "L": "1010101010101F",
    "M": "111B1515111111",
    "N": "11191513111111",
    "O": "0E11111111110E",
    "P": "1E11111E101010",
    "Q": "0E11111115120D",
    "R": "1E11111E141211",
    "S": "0F10100E01011E",
    "T": "1F040404040404",
    "U": "1111111111110E",
    "V": "11111111110A04",
    "W": "11111115151B11",
    "X": "11110A040A1111",
    "Y": "11110A04040404",
    "Z": "1F01020408101F",
    "0": "0E11131519110E",
    "1": "040C040404040E",
    "2": "0E11010204081F",
    "3": "1E01010E01011E",
    "4": "02060A121F0202",
    "5": "1F101E0101110E",
    "6": "0608101E11110E",
    "7": "1F010204080808",
    "8": "0E11110E11110E",
    "9": "0E11110F01020C",
    "-": "0000001F000000",
    "+": "0004041F040400",
    ".": "00000000000C0C",
    "/": "01020204080810",
    ":": "000C0C000C0C00",
}
_GLYPH_W, _GLYPH_H, _ADVANCE = 5, 7, 6


class Canvas:
    """A minimal 1-bit drawing surface: rectangles, triangles and block text."""

    def __init__(self, width: int, height: int) -> None:
        if width <= 0 or height <= 0:
            raise ValueError("canvas dimensions must be positive")
        self.width = width
        self.height = height
        self.rows = [bytearray(width) for _ in range(height)]

    def rect(self, x0: int, y0: int, x1: int, y1: int, ink: int = 1) -> None:
        """Fill the half-open box ``[x0, x1) x [y0, y1)``, clipped to the canvas."""
        x0, x1 = max(0, x0), min(self.width, x1)
        y0, y1 = max(0, y0), min(self.height, y1)
        if x0 >= x1:
            return
        fill = bytes((ink,)) * (x1 - x0)
        for y in range(y0, y1):
            self.rows[y][x0:x1] = fill

    def frame(self, x0: int, y0: int, x1: int, y1: int, thickness: int = 1) -> None:
        """Outline a box with lines ``thickness`` pixels wide."""
        self.rect(x0, y0, x1, y0 + thickness)
        self.rect(x0, y1 - thickness, x1, y1)
        self.rect(x0, y0, x0 + thickness, y1)
        self.rect(x1 - thickness, y0, x1, y1)

    def triangle_up(self, cx: int, tip_y: int, base_y: int, half_width: int) -> None:
        """A filled isosceles triangle with its tip at ``(cx, tip_y)`` pointing up."""
        span = max(1, base_y - tip_y)
        for y in range(tip_y, base_y):
            half = (y - tip_y) * half_width // span
            self.rect(cx - half, y, cx + half + 1, y + 1)

    def text(self, x: int, y: int, text: str, scale: int = 1) -> None:
        """Draw upper-case block text with its top-left corner at ``(x, y)``."""
        for char in text.upper():
            glyph = _FONT.get(char, _FONT[" "])
            for row in range(_GLYPH_H):
                bits = int(glyph[row * 2 : row * 2 + 2], 16)
                for col in range(_GLYPH_W):
                    if bits & (0x10 >> col):
                        px, py = x + col * scale, y + row * scale
                        self.rect(px, py, px + scale, py + scale)
            x += _ADVANCE * scale

    @staticmethod
    def text_width(text: str, scale: int = 1) -> int:
        return max(0, len(text) * _ADVANCE - 1) * scale

    def text_centered(self, y: int, text: str, scale: int = 1) -> None:
        self.text((self.width - self.text_width(text, scale)) // 2, y, text, scale)

    def to_1bit(self) -> bytes:
        """Pack to the ``1bit`` layout: MSB first, rows padded to whole bytes."""
        stride = (self.width + 7) // 8
        pad = bytes(stride * 8 - self.width)
        table = bytes.maketrans(b"\x00\x01", b"01")
        return b"".join(
            int((bytes(row) + pad).translate(table), 2).to_bytes(stride, "big")
            for row in self.rows
        )


#: ``(top, right, bottom, left)`` in pixels of the page raster.  Top is row 0,
#: the leading edge; left is column 0.
Margins = tuple[int, int, int, int]

#: Assumed when a printer reports no margins: generous at the leading and
#: trailing edges, where label printers lose the most.
DEFAULT_MARGINS_MM = {"top": 6.0, "right": 3.0, "bottom": 6.0, "left": 3.0}
_SAFETY_MM = 0.5


def margins_to_px(margins_mm: dict | None, dpi_x: float, dpi_y: float) -> Margins:
    """Convert ``{top, right, bottom, left}`` in mm to pixels, rounding up.

    ``None`` (the printer reported nothing) gives :data:`DEFAULT_MARGINS_MM`.
    """
    mm = margins_mm or DEFAULT_MARGINS_MM
    return (
        math.ceil(mm["top"] / 25.4 * dpi_y - 1e-9),
        math.ceil(mm["right"] / 25.4 * dpi_x - 1e-9),
        math.ceil(mm["bottom"] / 25.4 * dpi_y - 1e-9),
        math.ceil(mm["left"] / 25.4 * dpi_x - 1e-9),
    )


def imageable_area(width_px: int, height_px: int, margins: Margins) -> tuple[int, int, int, int]:
    """The half-open box ``(x0, y0, x1, y1)`` inside the margins.

    Implausibly large margins are scaled down so that at least half of each
    dimension stays usable.
    """
    top, right, bottom, left = (max(0, int(value)) for value in margins)
    if top + bottom > height_px // 2:
        scale = (height_px // 2) / (top + bottom)
        top, bottom = int(top * scale), int(bottom * scale)
    if left + right > width_px // 2:
        scale = (width_px // 2) / (left + right)
        left, right = int(left * scale), int(right * scale)
    return left, top, width_px - right, height_px - bottom


def _content_box(
    area: tuple[int, int, int, int], mm: tuple[float, float]
) -> tuple[int, int, int, int]:
    """The imageable area less a safety inset."""
    x0, y0, x1, y1 = area
    inset_x = max(2, round(_SAFETY_MM * mm[0]))
    inset_y = max(2, round(_SAFETY_MM * mm[1]))
    return x0 + inset_x, y0 + inset_y, x1 - inset_x, y1 - inset_y


def _fit_scale(width: int, columns: int, height: int, rows: int) -> int:
    """The largest integer text scale that fits ``columns`` x ``rows`` font dots."""
    return max(1, min(width // max(1, columns), height // max(1, rows)))


def _centered_text(canvas: Canvas, x0: int, x1: int, y: int, text: str, scale: int) -> int:
    """Draw ``text`` centred between ``x0`` and ``x1``, never outside them.

    The scale drops to 1 if the text is too wide, and at scale 1 the text is
    cut to what fits.  Returns the scale used.
    """
    if canvas.text_width(text, scale) > x1 - x0:
        scale = 1
    text = text[: max(0, (x1 - x0 + 1) // _ADVANCE)]
    canvas.text(x0 + (x1 - x0 - canvas.text_width(text, scale)) // 2, y, text, scale)
    return scale


def calibration_label(
    width_px: int,
    height_px: int,
    caption: str = "",
    margins: Margins = (0, 0, 0, 0),
    mm: tuple[float, float] = (12.0, 12.0),
) -> bytes:
    """The orientation calibration label (DESIGN.md, D6).

    A large arrow points at row 0 of the page raster, under the words "TOP" and
    "THIS EDGE OUT FIRST".  The label is deliberately not rotated: the user
    holds the printed label the way they want to design on it and reports
    which way the arrow points, and that answer fixes ``feed_rotation``.

    Everything is drawn inside the imageable area given by ``margins`` (pixels
    of the page raster) less a small safety inset, because a printer simply
    does not print what falls in its margins.  ``mm`` is the number of pixels
    per millimetre, across and along the feed.
    """
    canvas = Canvas(width_px, height_px)
    x0, y0, x1, y1 = _content_box(imageable_area(width_px, height_px, margins), mm)
    box_w, box_h = x1 - x0, y1 - y0
    if box_w < 8 or box_h < 8:
        return canvas.to_1bit()
    lines = ["TOP", "THIS EDGE", "OUT FIRST"]
    columns = max(len(line) for line in lines) * _ADVANCE - 1
    line_rows = _GLYPH_H + 3
    text_budget = max(_GLYPH_H * 3, int(box_h * 0.42))
    scale = _fit_scale(box_w, columns, text_budget, len(lines) * line_rows)

    y = y0
    if columns * scale <= box_w and len(lines) * line_rows * scale <= box_h:
        for line in lines:
            _centered_text(canvas, x0, x1, y, line, scale)
            y += line_rows * scale

    caption_scale = 1 if min(box_w, box_h) < 240 else 2
    caption_h = (_GLYPH_H + 2) * caption_scale if caption else 0
    if y + caption_h > y1:
        caption, caption_h = "", 0

    # The arrow fills what is left between the text and the caption.
    top, bottom = y + scale, y1 - caption_h
    if bottom - top >= 12:
        half = max(4, min(box_w // 2, (bottom - top)) * 4 // 10)
        half = min(half, (box_w - 1) // 2)
        head = min((bottom - top) * 55 // 100, half * 12 // 10)
        cx = (x0 + x1) // 2
        canvas.triangle_up(cx, top, top + head, half)
        shaft = max(2, half * 4 // 10)
        canvas.rect(cx - shaft, top + head, cx + shaft + 1, bottom)

    if caption:
        _centered_text(canvas, x0, x1, y1 - _GLYPH_H * caption_scale, caption, caption_scale)
    return canvas.to_1bit()


def _vertical_lines(canvas: Canvas, x0: int, y0: int, x1: int, y1: int, on: int, off: int) -> None:
    for x in range(x0, x1, on + off):
        canvas.rect(x, y0, min(x + on, x1), y1)


def _horizontal_lines(
    canvas: Canvas, x0: int, y0: int, x1: int, y1: int, on: int, off: int
) -> None:
    for y in range(y0, y1, on + off):
        canvas.rect(x0, y, x1, min(y + on, y1))


def _checkerboard(canvas: Canvas, x0: int, y0: int, x1: int, y1: int, cell: int) -> None:
    x0, x1 = max(0, x0), min(canvas.width, x1)
    if x0 >= x1:
        return
    even = bytes(((x // cell) + 1) & 1 for x in range(x1 - x0))
    odd = bytes(1 - value for value in even)
    for y in range(max(0, y0), min(canvas.height, y1)):
        canvas.rows[y][x0:x1] = odd if ((y - y0) // cell) & 1 else even


@dataclass(frozen=True)
class Comb:
    """An edge-offset comb: the geometry of one edge's dashes, pointer and labels.

    Each dash is a 1-pixel line parallel to the edge at its own distance from
    it.  ``dashes`` maps the dash's offset, in pixels relative to the advertised
    imageable boundary, to its rectangle ``(x0, y0, x1, y1)``: offset 0 is the
    first pixel row (or column) inside the area, negative offsets lie in the
    margin and positive ones further inside.
    """

    edge: str
    dashes: dict[int, tuple[int, int, int, int]]
    #: Small rectangles forming a triangle under the offset-0 dash, apex towards it.
    pointer: tuple[tuple[int, int, int, int], ...]
    #: ``(text, x, y)`` at text scale 1, all inside the imageable area.
    labels: tuple[tuple[str, int, int], ...]
    #: Width of one slot along the edge; dashes are two pixels shorter.
    slot_px: int
    #: Slots per staircase: dashes ``period`` offsets apart share a slot.
    period: int
    #: The offsets of the labelled (innermost) staircase.
    first: int
    last: int


_EDGES = ("top", "right", "bottom", "left")
_COMB_INSIDE_MM = 1.5
_LABEL_W = 17  # "+18" or "-14" at scale 1


def _comb_depths(mm: tuple[float, float]) -> tuple[int, int, int, int]:
    """``(inside_x, inside_y, depth_x, depth_y)`` in pixels.

    ``inside`` is how far past the advertised boundary the dashes go (1.5 mm);
    ``depth`` is the whole strip a comb occupies inside the area, labels included.
    """
    inside_x = math.ceil(_COMB_INSIDE_MM * mm[0])
    inside_y = math.ceil(_COMB_INSIDE_MM * mm[1])
    return inside_x, inside_y, inside_x + 3 + _LABEL_W + 3, inside_y + 3 + _GLYPH_H + 3


def comb_layout(
    width_px: int, height_px: int, margins: Margins, mm: tuple[float, float]
) -> dict[str, Comb]:
    """The combs drawn by :func:`pixel_pattern`, keyed by edge.

    Empty when the imageable area is too small to hold them; an edge is left
    out when its side is too short for a readable comb.
    """
    x0, y0, x1, y1 = imageable_area(width_px, height_px, margins)
    inside_x, inside_y, depth_x, depth_y = _comb_depths(mm)
    if x1 - x0 - 2 * depth_x < 60 or y1 - y0 - 2 * depth_y < 60:
        return {}
    combs = {}
    for edge in _EDGES:
        horizontal = edge in ("top", "bottom")
        # ``a`` runs along the edge (clear of the corner combs), ``d`` is the
        # distance from the page edge towards the middle of the page.
        if horizontal:
            a0, a1 = x0 + depth_x, x1 - depth_x
            margin = y0 if edge == "top" else height_px - y1
            inside, along_mm = inside_y, mm[0]
        else:
            a0, a1 = y0 + depth_y, y1 - depth_y
            margin = x0 if edge == "left" else width_px - x1
            inside, along_mm = inside_x, mm[1]
        needed = inside + 1 + 4
        slot = max(6, round(_COMB_INSIDE_MM * along_mm))
        if (a1 - a0) // slot < needed:
            slot = (a1 - a0) // needed
            if slot < 6:
                continue
        period = (a1 - a0) // slot
        before = min(margin, period - inside - 1)  # labelled offsets in the margin
        used = min(period, margin + inside + 1)
        start = a0 + (a1 - a0 - used * slot) // 2

        def place(a_lo: int, a_hi: int, d_lo: int, d_hi: int, edge: str = edge):
            """A box given along the edge and by distance from it, as page pixels."""
            if edge == "top":
                return a_lo, d_lo, a_hi, d_hi
            if edge == "bottom":
                return a_lo, height_px - d_hi, a_hi, height_px - d_lo
            if edge == "left":
                return d_lo, a_lo, d_hi, a_hi
            return width_px - d_hi, a_lo, width_px - d_lo, a_hi

        def slot_start(offset: int, start: int = start, before: int = before,
                       period: int = period, slot: int = slot) -> int:
            return start + ((offset + before) % period) * slot

        dashes = {}
        for distance in range(margin + inside + 1):
            offset = distance - margin
            lo = slot_start(offset) + 1
            dashes[offset] = place(lo, lo + slot - 2, distance, distance + 1)

        centre = slot_start(0) + slot // 2
        pointer = tuple(
            place(centre - n, centre + n + 1, margin + 2 + n, margin + 3 + n) for n in range(3)
        )

        interval = next(n for n in (2, 4, 5, 10, 20) if n * slot >= 20 or n == 20)
        labels = []
        for offset in range(-before, inside + 1):
            if offset % interval:
                continue
            text = "0" if offset == 0 else f"{offset:+d}"
            text_w = Canvas.text_width(text)
            middle = slot_start(offset) + slot // 2
            near, far = margin + inside + 3, margin + inside + 3 + (
                _GLYPH_H if horizontal else text_w
            )
            if horizontal:
                box = place(middle - text_w // 2, middle - text_w // 2 + text_w, near, far)
            else:
                box = place(middle - _GLYPH_H // 2, middle - _GLYPH_H // 2 + _GLYPH_H, near, far)
            labels.append((text, box[0], box[1]))
        combs[edge] = Comb(
            edge, dashes, pointer, tuple(labels), slot, period, -before, inside
        )
    return combs


def _draw_combs(canvas: Canvas, combs: dict[str, Comb]) -> None:
    for comb in combs.values():
        for box in comb.dashes.values():
            canvas.rect(*box)
        for box in comb.pointer:
            canvas.rect(*box)
        for text, x, y in comb.labels:
            canvas.text(x, y, text)


def pixel_pattern(
    width_px: int,
    height_px: int,
    caption: str = "",
    margins: Margins = (0, 0, 0, 0),
    mm: tuple[float, float] = (12.0, 12.0),
) -> bytes:
    """A pattern that shows at a glance whether pixels reach the head 1:1.

    Inside the imageable area, from the top: the caption, then bands of
    1-pixel vertical lines, 1-pixel horizontal lines, a 1-pixel checkerboard,
    a 2-pixel checkerboard, 2-pixel vertical lines and isolated 1-pixel lines
    on an 8-pixel grid, then the caption again (so one survives if either end
    of the label is lost).  Printed 1:1 the fine bands look like an even grey
    with crisp edges; any rescaling on the way to the print head shows up as
    moire bands.  The bands are never scaled: a smaller area just crops them.

    Along each edge of the imageable area given by ``margins`` (pixels of the
    page raster) runs a comb that measures where the printer really starts to
    print.  A driver clips everything in its margins, so a mark in a margin can
    never show how wide the margin is; a comb can.  It is a staircase of short
    1-pixel dashes parallel to the edge, one for every pixel of distance from
    the page edge up to 1.5 mm inside the advertised boundary, each in its own
    slot along the edge.  The dashes in the real margin vanish, and the first
    one that prints marks the true boundary to the pixel.  Numbers under the
    slots give each dash's offset from the advertised boundary (negative in
    the margin), and a small triangle sits under the dash at offset 0.  Where
    the margin is wider than one staircase the dashes wrap, and each extra
    staircase visible further out is one ``period`` more.  The comb dashes
    are the only ink outside the imageable area.  See :func:`comb_layout`.

    ``mm`` is the number of pixels per millimetre, across and along the feed.
    """
    canvas = Canvas(width_px, height_px)
    area = imageable_area(width_px, height_px, margins)
    combs = comb_layout(width_px, height_px, margins, mm)
    _draw_combs(canvas, combs)
    x0, y0, x1, y1 = _content_box(area, mm)
    if combs:
        _, _, depth_x, depth_y = _comb_depths(mm)
        x0, y0, x1, y1 = area[0] + depth_x, area[1] + depth_y, area[2] - depth_x, area[3] - depth_y
    box_w, box_h = x1 - x0, y1 - y0
    if box_w < 8 or box_h < 8:
        return canvas.to_1bit()
    label_scale = 1 if min(box_w, box_h) < 240 else 2
    label_h = (_GLYPH_H + 2) * label_scale

    y, bottom = y0, y1
    if caption and box_h >= 3 * label_h:
        used = _centered_text(canvas, x0, x1, y, caption, label_scale)
        y += label_h + label_scale
        if box_h >= 12 * label_h:
            _centered_text(canvas, x0, x1, y1 - _GLYPH_H * used, caption, used)
            bottom = y1 - label_h - label_scale

    bands = [
        ("1PX V", lambda *box: _vertical_lines(canvas, *box, 1, 1)),
        ("1PX H", lambda *box: _horizontal_lines(canvas, *box, 1, 1)),
        ("CHK 1", lambda *box: _checkerboard(canvas, *box, 1)),
        ("CHK 2", lambda *box: _checkerboard(canvas, *box, 2)),
        ("2PX V", lambda *box: _vertical_lines(canvas, *box, 2, 2)),
        ("GRID 8", None),
    ]
    band_h = (bottom - y) // len(bands)
    if band_h >= label_h + 8 and box_w >= canvas.text_width("GRID 8", label_scale):
        for name, draw in bands:
            canvas.text(x0, y, name, label_scale)
            top, end = y + label_h, y + band_h - label_scale * 2
            if draw is None:
                _vertical_lines(canvas, x0, top, x1, end, 1, 7)
                _horizontal_lines(canvas, x0, top, x1, end, 1, 7)
            else:
                draw(x0, top, x1, end)
            y += band_h
    else:
        # Too small for labelled bands: fill the area with the strictest test.
        _checkerboard(canvas, x0, y, x1, bottom, 1)
    return canvas.to_1bit()


def render(
    pattern: str,
    width_px: int,
    height_px: int,
    caption: str = "",
    margins: Margins = (0, 0, 0, 0),
    mm: tuple[float, float] = (12.0, 12.0),
) -> bytes:
    """Render one of :data:`PATTERNS` as a ``1bit`` page-orientation bitmap."""
    if pattern == "arrow":
        return calibration_label(width_px, height_px, caption, margins, mm)
    if pattern == "pixels":
        return pixel_pattern(width_px, height_px, caption, margins, mm)
    raise ValueError(f"unknown pattern {pattern!r} (expected one of {', '.join(PATTERNS)})")
