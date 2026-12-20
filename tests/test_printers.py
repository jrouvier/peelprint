"""Catalog matching, media parsing, capability parsing and format selection."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

import peelprint
from peelprint import ipp
from peelprint.ipp import Tag, Value
from peelprint.printers import (
    Catalog,
    PrintRequestError,
    choose_format,
    normalise_dpi,
    option_value,
    parse_capabilities,
    parse_media_keyword,
)
from tests.fakeipp import FIXTURES, load_ipp_fixture, load_json_fixture

STOCK = Path(peelprint.__file__).parent / "data" / "stock.json"


@pytest.fixture(scope="module")
def catalog() -> Catalog:
    return Catalog.load()


def attrs_of(attributes) -> dict:
    return {a.name: a.plain() for a in attributes}


@pytest.fixture(scope="module")
def dymo(catalog) -> dict:
    return parse_capabilities(
        attrs_of(load_ipp_fixture(FIXTURES / "cups-dymo-lw450t.ipp")), catalog
    )


@pytest.fixture(scope="module")
def everywhere(catalog) -> dict:
    return parse_capabilities(
        attrs_of(load_json_fixture(FIXTURES / "ipp-everywhere-label.json")), catalog
    )


# -- catalog ----------------------------------------------------------------


def test_catalog_file_is_well_formed():
    doc = json.loads(STOCK.read_text(encoding="utf-8"))
    ids = [entry["id"] for entry in doc["stock"]]
    assert len(ids) == len(set(ids))
    for entry in doc["stock"]:
        assert set(entry) <= {
            "id", "vendor", "part", "name", "size", "width_mm", "height_mm",
            "length", "shape", "match_sizes", "note",
        }
        assert entry["length"] in ("fixed", "auto")
        assert entry["width_mm"] > 0
        if entry["length"] == "fixed":
            assert entry["height_mm"] > 0
        else:
            assert entry["height_mm"] is None


def test_catalog_contains_the_seed_stock(catalog):
    for part in ("30252", "30256", "30321", "30323", "30324", "30327", "30330", "30332",
                 "30334", "30336", "30346", "30347", "30364", "30374", "30383", "30320",
                 "99010", "99012", "99014", "1744907", "s0722550",
                 "30251", "30340", "30254", "30578", "1763982", "1933088", "1933086", "1933087",
                 "30857", "30911", "30856", "30326", "30370", "1933081", "1976411", "1933084",
                 "1933083", "1933085", "30373", "30270"):
        assert catalog.get(f"dymo-{part}") is not None, part
    for part in ("1201", "1202", "1203", "1204", "1208", "1209", "1221", "2205", "2210", "2251"):
        assert catalog.get(f"brother-dk-{part}") is not None, part
    for stock_id in ("generic-4x6", "generic-2x1", "generic-2.25x1.25", "generic-1x1"):
        assert catalog.get(stock_id) is not None


def test_match_names_the_design_example(catalog):
    """DESIGN.md D4: a 28.6 x 88.9 mm item is the DYMO 30252 address label."""
    best = catalog.match(28.6, 88.9)[0]
    assert best["id"] == "dymo-30252"
    assert best["label"] == "DYMO 30252 Address 1-1/8″ × 3-1/2″"


def test_match_is_orientation_independent(catalog):
    assert catalog.match(88.9, 28.6)[0]["id"] == "dymo-30252"
    assert catalog.match(100, 62)[0]["id"] == "brother-dk-1202"


def test_match_tolerance_is_half_a_millimetre(catalog):
    assert catalog.match(62.5, 100.5)[0]["id"] == "brother-dk-1202"
    assert catalog.match(62.6, 100) == []
    assert catalog.match(62, 100.6) == []
    assert catalog.match(5, 5) == []


def test_match_uses_driver_reported_sizes(catalog):
    """CUPS reports the 30252 as 27.86 mm wide, more than 0.5 mm off its nominal size."""
    ids = [entry["id"] for entry in catalog.match(27.86, 88.9, "DYMO LabelWriter 450 Turbo")]
    assert ids == ["dymo-30252", "dymo-30320", "dymo-30251", "dymo-30340", "dymo-30254",
                   "dymo-99010"]


def test_match_prefers_the_printers_own_vendor(catalog):
    # On another vendor's printer, generic stock beats a competitor's part number.
    assert [e["id"] for e in catalog.match(25.4, 25.4, "Zebra ZD420")] == [
        "generic-1x1",
        "dymo-30332",
        "dymo-1933083",
    ]
    # Without a hint, catalog order decides.
    assert catalog.match(25.4, 25.4)[0]["id"] == "dymo-30332"
    assert catalog.match(25.4, 25.4, "DYMO LabelWriter 450")[0]["id"] == "dymo-30332"
    assert catalog.match(101.6, 152.4, "Rollo X1038")[0]["id"] == "generic-4x6"
    assert catalog.match(101.6, 152.4, "DYMO LabelWriter 4XL")[0]["id"] == "dymo-1744907"


def test_continuous_stock_is_never_matched(catalog):
    assert catalog.get("brother-dk-2205")["length"] == "auto"
    for width, height in ((62, 100), (62, 30.48), (29, 90)):
        assert all(e["length"] == "fixed" for e in catalog.match(width, height))


def test_generic_label_has_no_vendor_prefix(catalog):
    assert catalog.get("generic-4x6")["label"] == "Direct Thermal Shipping 4″ × 6″"


# -- media keywords -----------------------------------------------------------


@pytest.mark.parametrize(
    ("keyword", "size"),
    [
        ("custom_27.86x88.9mm_27.86x88.9mm", (2786, 8890)),
        ("oe_business-card_2x3.5in", (5080, 8890)),
        ("custom_1x1in_1x1in", (2540, 2540)),
        ("na_index-4x6_4x6in", (10160, 15240)),
        ("iso_a4_210x297mm", (21000, 29700)),
        ("om_50x30-label_50x30mm", (5000, 3000)),
        ("custom_min_3.53x3.53mm", None),
        ("custom_max_56.9x2709.33mm", None),
        ("a4", None),
        ("", None),
        ("custom_0x10mm_0x10mm", None),
    ],
)
def test_parse_media_keyword(keyword: str, size):
    assert parse_media_keyword(keyword) == size


# -- capabilities -------------------------------------------------------------


def test_dymo_capabilities(dymo):
    assert dymo["make_and_model"] == "DYMO LabelWriter 450 Turbo"
    assert dymo["state"] == "idle" and dymo["accepting_jobs"] is True
    assert dymo["dpi"] == 300
    assert dymo["resolutions"] == [{"x": 300, "y": 300}, {"x": 300, "y": 600}]
    assert dymo["raster_resolutions"] == [{"x": 300, "y": 300}]
    assert dymo["raster_types"] == ["black_1", "sgray_8"]
    assert "application/pdf" in dymo["formats"] and "image/pwg-raster" in dymo["formats"]
    assert dymo["media_default"] == "custom_58.76x101.6mm_58.76x101.6mm"
    assert dymo["copies_max"] == 9999
    assert "none" in dymo["print_scaling"]
    # 42 keywords, less custom_min and custom_max.
    assert len(dymo["media"]) == 40


def test_dymo_media_are_matched_and_measured(dymo):
    media = {item["keyword"]: item for item in dymo["media"]}
    address = media["custom_27.86x88.9mm_27.86x88.9mm"]
    assert address == {
        "keyword": "custom_27.86x88.9mm_27.86x88.9mm",
        "width_mm": 27.86,
        "height_mm": 88.9,
        "name": "DYMO 30252 Address 1-1/8″ × 3-1/2″",
        "stock": "dymo-30252",
        "stock_also": ["dymo-30320", "dymo-30251", "dymo-30340", "dymo-30254", "dymo-99010"],
        # From media-col-database, in millimetres.
        "margins_mm": {"top": 5.84, "right": 1.02, "bottom": 1.52, "left": 1.52},
        "width_px": 329,
        "height_px": 1050,
        "continuous": False,
        "min_height_mm": None,
    }
    assert media["custom_58.76x101.6mm_58.76x101.6mm"]["stock"] == "dymo-30256"
    assert media["custom_54.02x100.84mm_54.02x100.84mm"]["stock"] == "dymo-30323"
    assert media["oe_business-card_2x3.5in"]["stock"] == "dymo-30374"
    assert media["custom_1x1in_1x1in"]["stock"] == "dymo-30332"
    assert media["custom_1x1in_1x1in"]["stock_also"] == ["dymo-1933083", "generic-1x1"]
    # Unmatched sizes show their dimensions.
    odd = media["custom_54.19x22.27mm_54.19x22.27mm"]
    assert odd["stock"] is None and odd["name"] == "54.2 × 22.3 mm"


def test_everywhere_capabilities(everywhere):
    assert everywhere["dpi"] == 203
    assert everywhere["formats"] == ["application/octet-stream", "image/pwg-raster", "image/urf"]
    assert everywhere["raster_types"] == ["sgray_8"]
    assert everywhere["print_scaling"] == []
    assert everywhere["copies_max"] == 99
    media = {item["keyword"]: item for item in everywhere["media"]}
    assert list(media) == [
        "oe_4x6-label_4x6in",
        "oe_2x1-label_2x1in",
        "oe_2.25x1.25-label_2.25x1.25in",
        "oe_1x1-label_1x1in",
        "om_50x30-label_50x30mm",
    ]
    shipping = media["oe_4x6-label_4x6in"]
    assert shipping["stock"] == "generic-4x6"
    assert (shipping["width_px"], shipping["height_px"]) == (812, 1218)
    assert shipping["margins_mm"] == {"top": 1.0, "right": 1.0, "bottom": 1.0, "left": 1.0}


def test_capabilities_of_a_minimal_printer(catalog):
    """A printer that reports almost nothing must not crash the parser."""
    caps = parse_capabilities(
        {"media-supported": ["om_50x30-label_50x30mm", "a4"], "printer-state": [5]}, catalog
    )
    assert caps["state"] == "stopped"
    assert caps["dpi"] is None and caps["resolutions"] == []
    assert [m["keyword"] for m in caps["media"]] == ["om_50x30-label_50x30mm"]
    assert caps["media"][0]["margins_mm"] is None
    assert caps["media"][0]["width_px"] is None
    assert parse_capabilities({}, catalog)["media"] == []


def test_state_names(catalog):
    for code, name in ((3, "idle"), (4, "printing"), (5, "stopped"), (99, "unknown")):
        assert parse_capabilities({"printer-state": [code]}, catalog)["state"] == name


def test_resolution_falls_back_to_the_raster_resolution(catalog):
    caps = parse_capabilities(
        {"pwg-raster-document-resolution-supported": [ipp.Resolution(203, 203, 3)]}, catalog
    )
    assert caps["dpi"] == 203 and caps["resolutions"] == [{"x": 203, "y": 203}]


# -- format selection (D5) ----------------------------------------------------

PDF, PWG = "application/pdf", "image/pwg-raster"


def test_auto_prefers_pdf_then_pwg_raster():
    assert choose_format("auto", [PWG, PDF]) == "pdf"
    assert choose_format("auto", [PWG, "image/urf"]) == "pwg-raster"


def test_forced_format_must_be_advertised():
    assert choose_format("pdf", [PDF]) == "pdf"
    assert choose_format("pwg-raster", [PDF, PWG]) == "pwg-raster"
    with pytest.raises(PrintRequestError) as excinfo:
        choose_format("pwg-raster", [PDF, "image/png"], "Front desk")
    assert excinfo.value.code == "format_not_supported"
    message = str(excinfo.value)
    assert "Front desk does not advertise image/pwg-raster" in message
    assert "application/pdf, image/png" in message  # says what the printer does take
    with pytest.raises(PrintRequestError, match="application/pdf"):
        choose_format("pdf", [PWG])


def test_auto_with_no_usable_format():
    with pytest.raises(PrintRequestError) as excinfo:
        choose_format("auto", ["image/urf"])
    assert excinfo.value.code == "format_not_supported"
    with pytest.raises(PrintRequestError):
        choose_format("auto", [])
    with pytest.raises(PrintRequestError):
        choose_format("postscript", [PDF])


# -- small helpers -------------------------------------------------------------


def test_option_value_syntax():
    assert option_value("Normal") == Value(Tag.NAME, "Normal")
    assert option_value("one-sided") == Value(Tag.KEYWORD, "one-sided")
    assert option_value(3) == Value(Tag.INTEGER, 3)
    assert option_value(True) == Value(Tag.BOOLEAN, True)


def test_normalise_dpi():
    assert normalise_dpi(None) is None
    assert normalise_dpi(300) == {"x": 300, "y": 300}
    assert normalise_dpi([300, 600]) == {"x": 300, "y": 600}
    assert normalise_dpi({"x": 203, "y": 203}) == {"x": 203, "y": 203}
    for bad in (0, -1, "300", 3.5, True, [300], {"x": 300}, 100_000):
        with pytest.raises(PrintRequestError):
            normalise_dpi(bad)
