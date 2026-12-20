"""Continuous media (DESIGN.md D14): rolls, custom lengths and short test prints."""

from __future__ import annotations

import base64
from dataclasses import replace

import pytest

from peelprint import pwgraster
from peelprint.config import PrinterConfig
from peelprint.printers import _is_roll, custom_media_keyword
from tests.fakeipp import FIXTURES, TAPE_PATH, FakePrinter, load_json_fixture

ROLL = "custom_12.14x1411.11mm_12.14x1411.11mm"
W = 86  # 12.14 mm at 180 dpi


@pytest.fixture
def tape(start_server, base_config, fake):
    """A server whose printers include the tape label maker."""
    printers = (*base_config.printers, PrinterConfig("tape", "Tape", fake.uri(TAPE_PATH)))
    return start_server(replace(base_config, printers=printers)).client


def body(height: int, width: int = W, **extra) -> dict:
    bitmap = bytes(((width + 7) // 8) * height)
    return {
        "media": ROLL, "width_px": width, "height_px": height, "encoding": "1bit",
        "bitmap_b64": base64.b64encode(bitmap).decode(), **extra,
    }


def test_the_roll_at_full_length_is_continuous(tape):
    printers = {p["id"]: p for p in tape.get("/api/printers").json["printers"]}
    media = {m["keyword"]: m for m in printers["tape"]["capabilities"]["media"]}
    roll = media[ROLL]
    assert roll["continuous"] is True and roll["min_height_mm"] == 5.64
    assert roll["name"] == "12.1 mm continuous" and roll["stock"] is None
    # Across the tape the roll's margins; at the ends a custom size's.
    assert roll["margins_mm"] == {"top": 0.0, "right": 3.25, "bottom": 0.0, "left": 3.25}
    fixed = media["custom_12.14x50.8mm_12.14x50.8mm"]
    assert fixed["continuous"] is False and fixed["min_height_mm"] is None
    assert fixed["margins_mm"]["top"] == 10.58
    assert media["custom_9.03x1411.11mm_9.03x1411.11mm"]["continuous"] is True
    # The captured DYMO LabelWriter queue: its 2.7 m "continuous" size.
    dymo = {m["keyword"]: m for m in printers["dymo"]["capabilities"]["media"]}
    long = [m for m in dymo.values() if m["continuous"]]
    assert [(m["width_mm"], m["height_mm"], m["min_height_mm"]) for m in long] == [
        (54.02, 2709.33, 3.53)
    ]
    assert sum(m["continuous"] for m in printers["lp200"]["capabilities"]["media"]) == 0


def test_a_label_on_a_roll_is_sent_as_a_custom_size_of_its_own_length(tape, fake):
    reply = tape.post("/api/printers/tape/print", body(142))  # 20.04 mm
    assert reply.status == 200, reply.body
    sent = "custom_12.14x20.04mm_12.14x20.04mm"
    assert reply.json["media"] == ROLL and reply.json["media_sent"] == sent
    job = fake.jobs[0]
    assert job.attributes["media"] == [sent]
    assert b"/MediaBox [0 0 34.4 56.8]" in job.document
    # The roll, not the length, is what is on record as loaded.
    printers = {p["id"]: p for p in tape.get("/api/printers").json["printers"]}
    assert printers["tape"]["loaded_media"]["media"] == ROLL

    # By dimensions, and as PWG raster.
    tape.put("/api/printers/tape/settings", {"media_mode": "media-col", "format": "pwg-raster"})
    assert tape.post("/api/printers/tape/print", body(71)).status == 200
    job = fake.jobs[1]
    assert job.attributes["media-col"] == [
        {"media-size": [{"x-dimension": [1214], "y-dimension": [1002]}]}
    ]
    header, _ = pwgraster.read_pwg(job.document)
    assert (header["width"], header["height"]) == (W, 71)


@pytest.mark.parametrize(
    ("height", "width", "fragment"),
    [
        (20, W, "from 5.64 to 1411.11 mm long"),      # 2.8 mm: shorter than the printer takes
        (10100, W, "from 5.64 to 1411.11 mm long"),   # longer than the roll's nominal length
        (86, 142, "px wide"),                         # turned: the length across the tape
    ],
)
def test_a_roll_label_must_fit_the_roll(tape, fake, height, width, fragment):
    reply = tape.post("/api/printers/tape/print", body(height, width))
    assert reply.status == 422 and reply.json["code"] == "bitmap_size_mismatch", reply.body
    assert fragment in reply.json["error"]
    assert fake.jobs == []


def test_a_fixed_size_on_the_tape_printer_still_needs_its_exact_length(tape, fake):
    fixed = "custom_12.14x50.8mm_12.14x50.8mm"
    assert tape.post("/api/printers/tape/print", body(360, media=fixed)).status == 200
    reply = tape.post("/api/printers/tape/print", body(142, media=fixed, confirm_media=fixed))
    assert reply.status == 422 and reply.json["code"] == "bitmap_size_mismatch"
    assert fake.jobs[0].attributes["media"] == [fixed]


@pytest.mark.parametrize("pattern", ["arrow", "pixels"])
def test_a_test_print_on_a_roll_is_a_short_label(tape, fake, pattern):
    """The printer's default media is the 1.4 m roll: the test label is 40 mm of it."""
    reply = tape.post("/api/printers/tape/calibrate", {"pattern": pattern})
    assert reply.status == 200, reply.body
    assert (reply.json["width_px"], reply.json["height_px"]) == (W, 283)
    assert reply.json["media"] == ROLL
    assert reply.json["media_sent"] == "custom_12.14x39.93mm_12.14x39.93mm"
    assert fake.jobs[0].attributes["media"] == ["custom_12.14x39.93mm_12.14x39.93mm"]
    # The ends of a custom size have no margin. (Across the tape the advertised
    # margins leave under half the width, so the pattern keeps half of it.)
    assert reply.json["imageable_px"] == {"x0": 21, "y0": 0, "x1": 65, "y1": 283}


def test_no_test_print_on_a_fixed_size_as_long_as_a_roll(start_server, base_config, fake):
    """Without a custom length range the 1.4 m size cannot be cut short: refuse it."""
    attributes = [
        a for a in load_json_fixture(FIXTURES / "cups-tape.json")
        if a.name not in ("media-size-supported", "media-col-database")
    ]
    fake.printers["/printers/OLDTAPE"] = FakePrinter("/printers/OLDTAPE", attributes, "cups")
    printers = (PrinterConfig("old", "Old tape", fake.uri("/printers/OLDTAPE")),)
    client = start_server(replace(base_config, printers=printers)).client
    media = client.get("/api/printers").json["printers"][0]["capabilities"]["media"]
    assert not any(m["continuous"] for m in media)
    reply = client.post("/api/printers/old/calibrate", {"pattern": "pixels"})
    assert reply.status == 422 and reply.json["code"] == "media_too_long", reply.body
    assert "1.4 m long" in reply.json["error"]
    assert fake.jobs == []
    # A size that is a label still prints.
    fixed = "custom_12.14x50.8mm_12.14x50.8mm"
    assert client.post("/api/printers/old/calibrate", {"media": fixed}).status == 200


def test_a_roll_is_told_by_its_length_and_by_the_widths_a_custom_size_may_have():
    """One printer under two drivers: custom lengths to 1.4 m, or to 4.5 m and 18 mm wide."""
    exact = {"min": 564, "max": 141111, "widths": (141, 1355), "margins": None}
    longer = {"min": 564, "max": 451556, "widths": (508, 1806), "margins": None}
    for lengths in (exact, longer):
        assert _is_roll(1214, 141111, lengths)  # the 12 mm roll at its nominal 1.4 m
        assert not _is_roll(1214, 8890, lengths)  # a label
        assert not _is_roll(2399, 141111, lengths)  # 24 mm: no custom size is that wide
    assert _is_roll(1214, 451556, longer)
    # A roll shorter than a metre, as long as the longest custom length; any width.
    assert _is_roll(5402, 50000, {"min": 353, "max": 50000, "widths": None, "margins": None})
    assert not _is_roll(1214, 141111, None)


def test_custom_media_keyword():
    assert custom_media_keyword(1214, 2004) == "custom_12.14x20.04mm_12.14x20.04mm"
    assert custom_media_keyword(6200, 3000) == "custom_62x30mm_62x30mm"
    assert custom_media_keyword(1210, 141111) == "custom_12.1x1411.11mm_12.1x1411.11mm"
