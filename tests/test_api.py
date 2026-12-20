"""API tests: the real server over HTTP, printing to the fake IPP printer."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import socket
import zlib
from dataclasses import replace

import pytest

from peelprint import patterns, pwgraster
from peelprint.config import PrinterConfig
from peelprint.ipp import Resolution, Tag
from tests.fakeipp import DYMO_PATH
from tests.test_store import PNG, SVG, TEMPLATE

ADDRESS = "custom_27.86x88.9mm_27.86x88.9mm"  # DYMO 30252 as CUPS names it
SHIPPING = "oe_4x6-label_4x6in"
W, H = 329, 1050  # ADDRESS at 300 dpi, page orientation
# ADDRESS margins from the queue's media-col-database, as (top, right, bottom, left) px.
MARGINS = patterns.margins_to_px(
    {"top": 5.84, "right": 1.02, "bottom": 1.52, "left": 1.52}, 300, 300
)
PER_MM = (300 / 25.4, 300 / 25.4)


def onebit(width: int = W, height: int = H) -> bytes:
    return patterns.pixel_pattern(width, height, "API TEST")


def print_body(bitmap: bytes | None = None, **overrides) -> dict:
    bitmap = onebit() if bitmap is None else bitmap
    body = {
        "media": ADDRESS,
        "width_px": W,
        "height_px": H,
        "encoding": "1bit",
        "bitmap_b64": base64.b64encode(bitmap).decode(),
        "copies": 1,
        "job_name": "Pantry jar",
    }
    body.update(overrides)
    return body


def pdf_image(document: bytes) -> bytes:
    """The decompressed image samples of a PDF written by peelprint.pdf."""
    match = re.search(rb"/Length (\d+) >>\nstream\n", document)
    return zlib.decompress(document[match.end() : match.end() + int(match.group(1))])


# -- printers -----------------------------------------------------------------


def test_list_printers(client, fake):
    reply = client.get("/api/printers")
    assert reply.status == 200
    dymo, lp200 = reply.json["printers"]
    assert set(dymo) == {
        "id", "name", "uri", "source", "state", "state_reasons", "state_message",
        "accepting_jobs", "error", "fetched_at", "settings", "resolved", "capabilities",
            "loaded_media",
    }
    assert dymo["id"] == "dymo" and dymo["source"] == "config"
    assert dymo["uri"] == fake.uri(DYMO_PATH)
    assert dymo["state"] == "idle" and dymo["error"] is None
    assert dymo["settings"] == {
        "feed_rotation": 90,
        "format": "auto",
        "default_media": "dymo-30252",
        "options": {"DymoPrintDensity": "Normal", "DymoHalftoning": "NLL"},
        "media_mode": "keyword",
        "favorite_media": [],
        "lead_in_page": False,
    }
    # default_media is a stock id in the config; it resolves to the printer's keyword.
    assert dymo["resolved"] == {
        "format": "pdf", "format_error": None, "raster_type": None, "media": ADDRESS,
    }
    caps = dymo["capabilities"]
    assert set(caps) == {
        "make_and_model", "formats", "raster_types", "raster_resolutions", "resolutions",
        "resolution_default", "dpi", "media", "media_default", "print_scaling", "copies_max",
        "driver_options",
    }
    # From the queue's PPD; PageSize and Resolution are PeelPrint's to set.
    assert [o["keyword"] for o in caps["driver_options"]] == [
        "DymoPrintDensity", "DymoContinuousPaper",
    ]
    assert lp200["capabilities"]["driver_options"] == []  # not a CUPS queue: no PPD
    assert caps["dpi"] == 300 and caps["copies_max"] == 100  # capped by max_copies
    assert len(caps["media"]) == 40
    address = next(m for m in caps["media"] if m["keyword"] == ADDRESS)
    assert address["name"] == "DYMO 30252 Address 1-1/8″ × 3-1/2″"
    assert (address["width_px"], address["height_px"]) == (W, H)

    assert lp200["resolved"] == {
        "format": "pwg-raster", "format_error": None, "raster_type": "sgray_8",
        "media": SHIPPING,
    }
    assert lp200["capabilities"]["dpi"] == 203
    assert lp200["capabilities"]["copies_max"] == 99


def test_refresh_returns_the_printer(client, fake):
    reply = client.post("/api/printers/dymo/refresh")
    assert reply.status == 200
    assert reply.json["id"] == "dymo" and reply.json["state"] == "idle"
    assert client.post("/api/printers/nope/refresh").status == 404


def test_printer_state_follows_the_printer(client, fake):
    fake.job_seconds = 60  # jobs stay in "processing"
    assert client.post("/api/printers/dymo/calibrate").status == 200
    assert client.post("/api/printers/dymo/refresh").json["state"] == "printing"


@pytest.fixture
def offline(start_server, base_config):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    dead = PrinterConfig("gone", "Unplugged", f"ipp://127.0.0.1:{port}/printers/x")
    return start_server(replace(base_config, printers=(dead,), ipp_timeout=1)).client


def test_offline_printer(offline):
    (printer,) = offline.get("/api/printers").json["printers"]
    assert printer["state"] == "offline"
    # A fixed category, never the raw socket error (which stays in the log).
    assert printer["error"] == "connection refused"
    assert printer["capabilities"] is None and printer["fetched_at"] is None
    assert printer["resolved"]["format"] is None
    reply = offline.post("/api/printers/gone/print", print_body())
    assert reply.status == 503 and reply.json["code"] == "printer_unavailable"
    assert reply.json["error"] == "connection refused"
    assert offline.post("/api/printers/gone/calibrate").status == 503
    assert offline.get("/api/printers/gone/jobs").status == 503
    assert offline.get("/api/history").json == {"history": []}


@pytest.fixture
def open_server(start_server, with_config):
    """A server that lets printers be added through the API at any time."""
    return start_server(with_config(allow_ui_printers=True))


def test_add_and_remove_a_printer(open_server, fake):
    server, client = open_server, open_server.client
    reply = client.post("/api/printers", {"uri": fake.uri(DYMO_PATH), "name": "Second DYMO"})
    assert reply.status == 201
    added = reply.json
    assert added["id"] == "second-dymo" and added["source"] == "settings"
    assert added["state"] == "idle" and len(added["capabilities"]["media"]) == 40
    stored = json.loads(server.app.store.settings_path.read_text())
    assert stored["added_printers"] == [
        {"id": "second-dymo", "name": "Second DYMO", "uri": fake.uri(DYMO_PATH),
         "tls_verify": True}
    ]
    assert [p["id"] for p in client.get("/api/printers").json["printers"]] == [
        "dymo", "lp200", "second-dymo",
    ]
    # The id is derived from the queue name when no name is given, and kept unique.
    assert client.post("/api/printers", {"uri": fake.uri(DYMO_PATH)}).json["id"] == "dymo-lw450t"
    assert client.post("/api/printers", {"uri": fake.uri(DYMO_PATH)}).json["id"] == "dymo-lw450t-2"
    duplicate = client.post("/api/printers", {"uri": fake.uri(DYMO_PATH), "id": "dymo"})
    assert duplicate.status == 409 and duplicate.json["code"] == "printer_exists"

    client.put("/api/printers/second-dymo/settings", {"feed_rotation": 0})
    assert client.delete("/api/printers/second-dymo").status == 200
    assert client.get("/api/printers/second-dymo/settings").status == 404
    assert "second-dymo" not in json.loads(server.app.store.settings_path.read_text())["printers"]
    # Printers from config.toml cannot be removed through the API.
    reply = client.delete("/api/printers/dymo")
    assert reply.status == 409 and reply.json["code"] == "printer_in_config"


@pytest.mark.parametrize(
    "body",
    [{}, {"uri": ""}, {"uri": "usb://DYMO"}, {"uri": "ipp://h/p", "id": "Bad Id"},
     {"uri": "ipp://h/p", "name": ""}, {"uri": "ipp://h/p", "tls_verify": "no"},
     {"uri": "file:///etc/passwd"}],
)
def test_add_printer_validation(open_server, body):
    assert open_server.client.post("/api/printers", body).status == 422


# -- printing -----------------------------------------------------------------


def test_print_pdf_to_a_cups_queue(client, fake):
    bitmap = onebit()
    reply = client.post("/api/printers/dymo/print", print_body(bitmap, copies=3))
    assert reply.status == 200, reply.body
    result = reply.json
    assert result == {
        "job_id": 1,
        "job_uri": f"ipp://127.0.0.1:{fake.port}/jobs/1",
        "job_state": "pending",
        "job_state_reasons": ["none"],
        "ipp_status": "successful-ok",
        "unsupported_attributes": [],
        "printer": "dymo",
        "format": "pdf",
        "document_format": "application/pdf",
        "raster_type": None,
        "document_bytes": result["document_bytes"],
        "media": ADDRESS,
        "media_sent": ADDRESS,
        "copies": 3,
        "pages": 1,
        "lead_in_page": False,
        "labels": 1,
        "dpi": {"x": 300, "y": 300},
        "width_px": W,
        "height_px": H,
        "job_name": "Pantry jar",
        "history_id": result["history_id"],
        "history_ids": [result["history_id"]],
    }
    (job,) = fake.jobs
    assert job.document_format == "application/pdf"
    assert job.name == "Pantry jar" and job.user == "peelprint"
    assert len(job.document) == result["document_bytes"]
    assert b"/MediaBox [0 0 78.96 252]" in job.document
    assert pdf_image(job.document) == bytes(255 - b for b in bitmap)
    # Job attributes (D5): media keyword, no scaling, copies, resolution, vendor options.
    assert job.attributes == {
        "media": [ADDRESS],
        "print-scaling": ["none"],
        "copies": [3],
        "printer-resolution": [Resolution(300, 300, 3)],
        "DymoPrintDensity": ["Normal"],
        "DymoHalftoning": ["NLL"],
    }
    tags = {a.name: a.values[0].tag for a in job.raw_attributes}
    assert tags["media"] == Tag.KEYWORD and tags["print-scaling"] == Tag.KEYWORD
    assert tags["copies"] == Tag.INTEGER and tags["printer-resolution"] == Tag.RESOLUTION
    assert tags["DymoPrintDensity"] == Tag.NAME  # not a legal keyword: it has capitals


def test_print_pwg_raster_to_an_ipp_everywhere_printer(client, fake):
    width, height = 812, 1218  # 4x6 in at 203 dpi
    bitmap = onebit(width, height)
    reply = client.post(
        "/api/printers/lp200/print",
        print_body(bitmap, media=SHIPPING, width_px=width, height_px=height),
    )
    assert reply.status == 200, reply.body
    result = reply.json
    assert result["format"] == "pwg-raster" and result["raster_type"] == "sgray_8"
    assert result["document_format"] == "image/pwg-raster"
    assert result["unsupported_attributes"] == [] and result["ipp_status"] == "successful-ok"
    (job,) = fake.jobs
    header, decoded = pwgraster.read_pwg(job.document)
    assert (header["width"], header["height"]) == (width, height)
    assert header["resolution"] == (203, 203)
    assert header["color_space"] == 18 and header["bits_per_pixel"] == 8
    assert header["page_size_name"] == SHIPPING
    assert decoded == pwgraster.onebit_to_gray8(bitmap, width, height)
    # This printer has one resolution and does not list print-scaling: neither is sent.
    assert job.attributes == {"media": [SHIPPING], "copies": [1]}


def test_forced_pwg_raster_on_the_cups_queue_uses_black_1(client, fake):
    assert client.put("/api/printers/dymo/settings", {"format": "pwg-raster"}).status == 200
    bitmap = onebit()
    result = client.post("/api/printers/dymo/print", print_body(bitmap)).json
    assert result["format"] == "pwg-raster" and result["raster_type"] == "black_1"
    header, decoded = pwgraster.read_pwg(fake.jobs[0].document)
    assert header["color_space"] == 3 and header["bits_per_pixel"] == 1
    assert decoded == bitmap  # the exact bits that were uploaded
    assert fake.jobs[0].attributes["print-scaling"] == ["none"]  # this queue lists it


def test_forced_format_the_printer_lacks_is_refused_clearly(client, fake):
    assert client.put("/api/printers/lp200/settings", {"format": "pdf"}).status == 200
    reply = client.post(
        "/api/printers/lp200/print",
        print_body(onebit(812, 1218), media=SHIPPING, width_px=812, height_px=1218),
    )
    assert reply.status == 409
    assert reply.json["code"] == "format_not_supported"
    assert reply.json["error"] == (
        "format is set to 'pdf' but Example LP-200 does not advertise application/pdf "
        "(document-format-supported: application/octet-stream, image/pwg-raster, image/urf)"
    )
    assert fake.jobs == []
    # The printer list says so too, before anyone tries to print.
    lp200 = client.get("/api/printers").json["printers"][1]
    assert lp200["resolved"]["format"] is None
    assert "does not advertise application/pdf" in lp200["resolved"]["format_error"]


def test_format_can_be_overridden_per_request(client, fake):
    result = client.post("/api/printers/dymo/print", print_body(format="pwg-raster")).json
    assert result["format"] == "pwg-raster"
    assert client.post("/api/printers/dymo/print", print_body(format="pdf")).json["format"] == "pdf"
    assert client.post("/api/printers/dymo/print", print_body(format="ps")).status == 422


def test_gray8_upload(client, fake):
    gray = pwgraster.onebit_to_gray8(onebit(), W, H)
    reply = client.post("/api/printers/dymo/print", print_body(gray, encoding="gray8"))
    assert reply.status == 200
    assert b"/BitsPerComponent 8" in fake.jobs[0].document
    assert pdf_image(fake.jobs[0].document) == gray
    # As PWG raster the queue prefers black_1, so the grey is thresholded.
    client.post("/api/printers/dymo/print", print_body(gray, encoding="gray8", format="pwg-raster"))
    assert pwgraster.read_pwg(fake.jobs[1].document)[1] == onebit()


def test_encoding_defaults_to_1bit(client, fake):
    body = print_body()
    del body["encoding"], body["copies"], body["job_name"]
    result = client.post("/api/printers/dymo/print", body).json
    assert result["copies"] == 1 and result["job_name"] == "PeelPrint label"


def test_media_col_mode(client, fake):
    client.put("/api/printers/dymo/settings", {"media_mode": "media-col"})
    assert client.post("/api/printers/dymo/print", print_body()).status == 200
    attributes = fake.jobs[0].attributes
    assert "media" not in attributes
    assert attributes["media-col"] == [
        {"media-size": [{"x-dimension": [2786], "y-dimension": [8890]}]}
    ]


def test_non_default_resolution(client, fake):
    height = H * 2  # 300x600 dpi
    reply = client.post(
        "/api/printers/dymo/print",
        print_body(onebit(W, height), height_px=height, dpi={"x": 300, "y": 600}),
    )
    assert reply.status == 200, reply.body
    assert fake.jobs[0].attributes["printer-resolution"] == [Resolution(300, 600, 3)]
    assert b"/MediaBox [0 0 78.96 252]" in fake.jobs[0].document  # same physical page
    reply = client.post("/api/printers/dymo/print", print_body(dpi=203))
    assert reply.status == 422 and reply.json["code"] == "resolution_not_supported"
    # PWG raster is only accepted at 300 dpi by this queue.
    reply = client.post(
        "/api/printers/dymo/print",
        print_body(onebit(W, height), height_px=height, dpi=[300, 600], format="pwg-raster"),
    )
    assert reply.status == 422 and "PWG raster only at 300 dpi" in reply.json["error"]


def test_one_label_copies_are_held_to_the_printers_limit(client, fake):
    # Within max_copies (100) but over what this printer takes (99).
    reply = client.post(
        "/api/printers/lp200/print",
        print_body(onebit(812, 1218), media=SHIPPING, width_px=812, height_px=1218, copies=100),
    )
    assert reply.status == 422 and reply.json["code"] == "copies_invalid"
    assert "at most 99 for this printer" in reply.json["error"]
    assert fake.jobs == []


def test_unsupported_vendor_options_are_reported(client, fake):
    client.put("/api/printers/lp200/settings", {"options": {"Darkness": 12, "tear-off": True}})
    reply = client.post(
        "/api/printers/lp200/print",
        print_body(onebit(812, 1218), media=SHIPPING, width_px=812, height_px=1218),
    )
    assert reply.status == 200
    assert reply.json["unsupported_attributes"] == ["Darkness", "tear-off"]
    assert reply.json["ipp_status"] == "successful-ok-ignored-or-substituted-attributes"
    tags = {a.name: a.values[0].tag for a in fake.jobs[0].raw_attributes}
    assert tags["Darkness"] == Tag.INTEGER and tags["tear-off"] == Tag.BOOLEAN


@pytest.mark.parametrize(
    ("overrides", "status", "code", "fragment"),
    [
        ({"media": "iso_a4_210x297mm"}, 422, "media_unknown", "does not advertise"),
        ({"media": None}, 422, "media_unknown", "required"),
        ({"media": "dymo-30252"}, 422, "media_unknown", "does not advertise"),
        ({"bitmap_b64": None}, 422, "bitmap_invalid", "required"),
        ({"bitmap_b64": "not base64!"}, 422, "bitmap_invalid", "base64"),
        ({"bitmap_b64": "AAAA"}, 422, "bitmap_invalid", "3 bytes"),
        ({"encoding": "rgb"}, 422, "bitmap_invalid", "'1bit' or 'gray8'"),
        ({"encoding": "gray8"}, 422, "bitmap_invalid", "345450 bytes"),
        ({"width_px": "329"}, 422, "bitmap_invalid", "width_px"),
        ({"width_px": 0}, 422, "bitmap_invalid", "width_px"),
        ({"height_px": 10**6}, 422, "bitmap_invalid", "height_px"),
        ({"copies": 0}, 422, "copies_invalid", "integer from 1 to 100"),
        ({"copies": 2.5}, 422, "copies_invalid", "integer from 1 to 100"),
        ({"copies": 101}, 422, "copies_invalid", "integer from 1 to 100"),
        ({"dpi": "high"}, 422, "dpi_invalid", "dpi"),
        ({"job_name": 5}, 422, "invalid", "job_name"),
        ({"vars": ["a"]}, 422, "invalid", "vars"),
        ({"template": {"name": "x"}}, 422, "invalid", "template"),
    ],
)
def test_print_validation(client, fake, overrides, status, code, fragment):
    reply = client.post("/api/printers/dymo/print", print_body(**overrides))
    assert reply.status == status, reply.body
    assert reply.json["code"] == code
    assert fragment in reply.json["error"]
    assert fake.jobs == []


def test_bitmap_must_fit_the_media(client, fake):
    # A landscape bitmap for a portrait page: the classic missing feed rotation.
    rotated = client.post(
        "/api/printers/dymo/print", print_body(onebit(H, W), width_px=H, height_px=W)
    )
    assert rotated.status == 422 and rotated.json["code"] == "bitmap_size_mismatch"
    assert rotated.json["error"] == (
        f"bitmap is 1050x329 px but media '{ADDRESS}' is 329x1050 px at 300 dpi. "
        "The bitmap looks rotated: it must be in page orientation (see feed_rotation)."
    )
    wrong = client.post(
        "/api/printers/dymo/print", print_body(onebit(400, 400), width_px=400, height_px=400)
    )
    assert wrong.status == 422 and "looks rotated" not in wrong.json["error"]
    assert fake.jobs == []
    # A few pixels of rounding either way are accepted (one millimetre).
    near = client.post(
        "/api/printers/dymo/print", print_body(onebit(338, 1050), width_px=338)
    )
    assert near.status == 200


def test_print_to_unknown_printer(client):
    reply = client.post("/api/printers/nope/print", print_body())
    assert reply.status == 404 and reply.json["code"] == "printer_not_found"


def test_printer_refusing_the_job(client, fake):
    fake.fail_next_print = 0x0507  # server-error-busy
    reply = client.post("/api/printers/dymo/print", print_body())
    assert reply.status == 502 and reply.json["code"] == "printer_refused"
    assert reply.json["error"] == (
        "DYMO LabelWriter 450 Turbo refused the job: "
        "printer returned an IPP error: server-error-busy"
    )
    assert client.get("/api/history").json == {"history": []}  # failures are not history


def test_print_rate_limit(start_server, with_config, fake):
    client = start_server(with_config(print_rate_limit=2)).client
    statuses = [client.post("/api/printers/dymo/calibrate").status for _ in range(5)]
    assert statuses[:2] == [200, 200]
    assert statuses.count(429) >= 2
    assert len(fake.jobs) == statuses.count(200) <= 3
    limited = client.post("/api/printers/dymo/print", print_body())
    assert limited.status == 429 and limited.json["code"] == "rate_limited"
    assert int(limited.headers["retry-after"]) >= 1
    # Reading is never limited.
    assert client.get("/api/printers").status == 200


# -- calibration and the pixel pattern -------------------------------------------


def test_calibrate_prints_the_arrow_on_the_default_media(client, fake):
    reply = client.post("/api/printers/dymo/calibrate")
    assert reply.status == 200, reply.body
    result = reply.json
    assert result["pattern"] == "arrow" and result["format"] == "pdf"
    assert result["media"] == ADDRESS  # default_media = "dymo-30252" in the config
    assert (result["width_px"], result["height_px"]) == (W, H)
    assert result["job_name"] == "PeelPrint calibration (PDF)"
    assert result["arrow_to_feed_rotation"] == {"up": 0, "left": 90, "down": 180, "right": 270}
    # Laid out inside the margins the printer advertises for this media.
    assert result["margins_source"] == "printer"
    assert result["imageable_px"] == {"x0": 18, "y0": 69, "x1": 316, "y1": 1032}
    expected = patterns.calibration_label(W, H, "329X1050 300DPI PDF", MARGINS, PER_MM)
    assert pdf_image(fake.jobs[0].document) == bytes(255 - b for b in expected)
    assert fake.jobs[0].attributes["media"] == [ADDRESS]
    assert client.get("/api/history").json == {"history": []}  # test prints are not history


def test_pixel_pattern_in_both_formats(client, fake):
    """What the M1 hardware check needs: the same pattern as PDF and as PWG raster."""
    as_pdf = client.post("/api/printers/dymo/calibrate", {"pattern": "pixels", "format": "pdf"})
    as_pwg = client.post(
        "/api/printers/dymo/calibrate", {"pattern": "pixels", "format": "pwg-raster"}
    )
    assert as_pdf.status == 200 and as_pwg.status == 200
    assert as_pdf.json["job_name"] == "PeelPrint pixel test (PDF)"
    assert as_pwg.json["job_name"] == "PeelPrint pixel test (PWG)"
    assert "arrow_to_feed_rotation" not in as_pdf.json
    pdf_job, pwg_job = fake.jobs
    # Each print is labelled with its own format; otherwise the pixels are the same.
    assert pdf_image(pdf_job.document) == bytes(
        255 - b for b in patterns.pixel_pattern(W, H, "329X1050 300DPI PDF", MARGINS, PER_MM)
    )
    assert pwgraster.read_pwg(pwg_job.document)[1] == patterns.pixel_pattern(
        W, H, "329X1050 300DPI PWG", MARGINS, PER_MM
    )
    assert as_pdf.json["imageable_px"] == as_pwg.json["imageable_px"]
    # How to read the edge combs on the print; the arrow label has none.
    assert set(as_pdf.json["combs"]) == {"top", "right", "bottom", "left"}
    assert as_pdf.json["combs"]["bottom"] == {
        "period_px": 24, "slot_px": 9, "labelled_offsets": [-5, 18],
    }
    assert "combs" not in client.post("/api/printers/dymo/calibrate").json


def test_calibrate_options(client, fake):
    reply = client.post(
        "/api/printers/dymo/calibrate",
        {"media": "custom_58.76x101.6mm_58.76x101.6mm", "copies": 2, "dpi": [300, 600]},
    )
    assert reply.status == 200, reply.body
    assert (reply.json["width_px"], reply.json["height_px"]) == (694, 2400)
    assert reply.json["copies"] == 2
    everywhere = client.post("/api/printers/lp200/calibrate")
    assert everywhere.json["format"] == "pwg-raster" and everywhere.json["media"] == SHIPPING
    assert (everywhere.json["width_px"], everywhere.json["height_px"]) == (812, 1218)
    # 1 mm margins at 203 dpi are 8 px on every side.
    assert everywhere.json["imageable_px"] == {"x0": 8, "y0": 8, "x1": 804, "y1": 1210}
    # At 300x600 dpi the top and bottom margins use the feed resolution.
    assert reply.json["imageable_px"] == {"x0": 18, "y0": 141, "x1": 681, "y1": 2364}


@pytest.mark.parametrize(
    ("body", "status", "code"),
    [
        ({"pattern": "plaid"}, 422, "invalid"),
        ({"media": "nope"}, 422, "media_unknown"),
        ({"format": "ps"}, 422, "invalid"),
        ({"copies": 0}, 422, "copies_invalid"),
        ({"dpi": 123}, 422, "resolution_not_supported"),
    ],
)
def test_calibrate_validation(client, fake, body, status, code):
    reply = client.post("/api/printers/dymo/calibrate", body)
    assert reply.status == status and reply.json["code"] == code
    assert fake.jobs == []


def test_calibrate_forced_format_not_supported(client, fake):
    reply = client.post("/api/printers/lp200/calibrate", {"pattern": "pixels", "format": "pdf"})
    assert reply.status == 409 and reply.json["code"] == "format_not_supported"


# -- settings -----------------------------------------------------------------


def test_settings_roundtrip_and_persistence(client, server, start_server, base_config):
    assert client.get("/api/printers/dymo/settings").json["feed_rotation"] == 90
    reply = client.put(
        "/api/printers/dymo/settings",
        {"feed_rotation": 270, "format": "pwg-raster", "default_media": ADDRESS,
         "options": {"DymoPrintQuality": "Graphics"}, "media_mode": "media-col"},
    )
    assert reply.status == 200
    expected = {
        "feed_rotation": 270,
        "format": "pwg-raster",
        "default_media": ADDRESS,
        "options": {"DymoPrintQuality": "Graphics"},  # replaces the table from the config
        "media_mode": "media-col",
        "favorite_media": [],
        "lead_in_page": False,
    }
    assert reply.json == expected
    assert client.get("/api/printers/dymo/settings").json == expected
    # A partial update leaves the other keys alone.
    assert client.put("/api/printers/dymo/settings", {"feed_rotation": 0}).json == {
        **expected, "feed_rotation": 0,
    }
    # Written to settings.json, never to config.toml ...
    stored = json.loads(server.app.store.settings_path.read_text())
    assert stored["printers"]["dymo"]["feed_rotation"] == 0
    # ... and read back by a new server process on the same data directory.
    other = start_server(base_config).client
    assert other.get("/api/printers/dymo/settings").json["format"] == "pwg-raster"
    # null reverts a key to the value from config.toml (or the built-in default).
    reverted = client.put(
        "/api/printers/dymo/settings", {"options": None, "format": None, "default_media": None}
    ).json
    assert reverted["options"] == {"DymoPrintDensity": "Normal", "DymoHalftoning": "NLL"}
    assert reverted["format"] == "auto" and reverted["default_media"] == "dymo-30252"


def test_favorite_media_are_stored_per_printer(client):
    saved = client.put(
        "/api/printers/dymo/settings", {"favorite_media": ["dymo-30252", ADDRESS, "dymo-30252"]}
    ).json
    assert saved["favorite_media"] == ["dymo-30252", ADDRESS]
    listed = client.get("/api/printers").json["printers"][0]["settings"]["favorite_media"]
    assert listed == ["dymo-30252", ADDRESS]
    assert client.put("/api/printers/dymo/settings", {"favorite_media": []}).json[
        "favorite_media"
    ] == []
    assert client.put("/api/printers/dymo/settings", {"favorite_media": None}).json[
        "favorite_media"
    ] == []


@pytest.mark.parametrize(
    "patch",
    [{"feed_rotation": 45}, {"format": "ps"}, {"options": {"media": "a4"}}, {"uri": "ipp://x/"},
     {"media_mode": "auto"}, {"default_media": 12}, {"favorite_media": "dymo-30252"},
     {"favorite_media": [""]}, {"favorite_media": [3]}, {"favorite_media": ["x"] * 65}],
)
def test_settings_validation(client, server, patch):
    reply = client.put("/api/printers/dymo/settings", patch)
    assert reply.status == 422 and reply.json["code"] == "invalid"
    assert not server.app.store.settings_path.exists()  # nothing was written


def test_settings_of_unknown_printer(client):
    assert client.get("/api/printers/nope/settings").status == 404
    assert client.put("/api/printers/nope/settings", {"feed_rotation": 0}).status == 404


# -- jobs ---------------------------------------------------------------------


def test_jobs_and_cancel(client, fake):
    for _ in range(3):
        assert client.post("/api/printers/dymo/calibrate").status == 200
    client.post("/api/printers/lp200/calibrate")  # another printer's job is not listed
    fake.complete(1)

    jobs = client.get("/api/printers/dymo/jobs").json["jobs"]
    # Active jobs first, newest first, then finished ones.
    assert [(j["id"], j["state"], j["active"]) for j in jobs] == [
        (3, "pending", True), (2, "pending", True), (1, "completed", False),
    ]
    assert set(jobs[0]) == {
        "id", "name", "state", "state_reasons", "user", "created", "completed", "active",
    }
    assert jobs[0]["name"] == "PeelPrint calibration (PDF)" and jobs[0]["user"] == "peelprint"
    assert re.fullmatch(r"20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00", jobs[0]["created"])
    active = client.get("/api/printers/dymo/jobs?which=active").json["jobs"]
    assert [j["id"] for j in active] == [3, 2]

    reply = client.delete("/api/printers/dymo/jobs/3")
    assert reply.status == 200 and reply.json == {"ok": True, "job_id": 3}
    states = {j["id"]: j["state"] for j in client.get("/api/printers/dymo/jobs").json["jobs"]}
    assert states == {3: "canceled", 2: "pending", 1: "completed"}

    again = client.delete("/api/printers/dymo/jobs/3")
    assert again.status == 409 and again.json["code"] == "job_not_cancelable"
    finished = client.delete("/api/printers/dymo/jobs/1")
    assert finished.status == 409 and "already finished" in finished.json["error"]
    missing = client.delete("/api/printers/dymo/jobs/999")
    assert missing.status == 404 and missing.json["code"] == "job_not_found"
    # Job 4 belongs to the other printer.
    assert client.delete("/api/printers/dymo/jobs/4").status == 404


def test_job_times_on_a_real_printer_use_date_time(client, fake):
    """time-at-creation is printer uptime there; only date-time-at-creation is usable."""
    client.post("/api/printers/lp200/calibrate")
    (job,) = client.get("/api/printers/lp200/jobs").json["jobs"]
    assert job["created"].startswith("20") and job["created"].endswith("+00:00")


def test_jobs_validation(client):
    assert client.get("/api/printers/dymo/jobs?which=mine").status == 422
    assert client.get("/api/printers/dymo/jobs?limit=x").status == 422
    assert client.get("/api/printers/nope/jobs").status == 404
    assert client.delete("/api/printers/dymo/jobs/abc").status == 404
    assert client.delete("/api/printers/dymo/jobs/-1").status == 404


# -- history ------------------------------------------------------------------


def test_history_records_prints_for_reprinting(client, server):
    client.post(
        "/api/printers/dymo/print",
        print_body(template="pantry-jar", vars={"item": "Flour", "n": 3}, copies=2),
    )
    client.post("/api/printers/dymo/print", print_body(job_name="Second"))
    client.post(
        "/api/printers/lp200/print",
        print_body(onebit(812, 1218), media=SHIPPING, width_px=812, height_px=1218),
    )
    history = client.get("/api/history").json["history"]
    assert [e["printer"] for e in history] == ["lp200", "dymo", "dymo"]  # newest first
    first = history[2]
    assert set(first) == {
        "id", "time", "printer", "job_id", "job_name", "media", "copies", "format", "dpi",
        "width_px", "height_px", "template", "vars",
    }
    assert first["template"] == "pantry-jar" and first["vars"] == {"item": "Flour", "n": 3}
    assert first["job_id"] == 1 and first["copies"] == 2 and first["format"] == "pdf"
    assert first["job_name"] == "Pantry jar" and first["media"] == ADDRESS
    assert history[1]["template"] is None and history[1]["vars"] is None
    assert "bitmap_b64" not in json.dumps(history)

    assert len(client.get("/api/history?limit=1").json["history"]) == 1
    only = client.get("/api/history?printer=lp200").json["history"]
    assert [e["printer"] for e in only] == ["lp200"]
    lines = server.app.store.history_path.read_text().splitlines()
    assert len(lines) == 3 and json.loads(lines[0])["template"] == "pantry-jar"


def test_job_name_falls_back_to_the_template(client, fake):
    body = print_body(template="pantry-jar")
    del body["job_name"]
    assert client.post("/api/printers/dymo/print", body).json["job_name"] == "pantry-jar"
    assert fake.jobs[0].name == "pantry-jar"


# -- templates ----------------------------------------------------------------


def test_template_crud_over_http(client):
    assert client.get("/api/templates").json == {"templates": []}
    created = client.put("/api/templates/pantry-jar", TEMPLATE)
    assert created.status == 201
    summary = created.json
    assert summary["slug"] == "pantry-jar" and summary["created"] is True
    assert summary["name"] == "Pantry jar" and summary["media"] == TEMPLATE["media"]

    assert client.get("/api/templates/pantry-jar").json == TEMPLATE
    listed = client.get("/api/templates").json["templates"]
    assert listed == [{k: summary[k] for k in ("slug", "name", "media", "updated", "etag")}]

    updated = client.put("/api/templates/pantry-jar", {**TEMPLATE, "name": "Spice jar"})
    assert updated.status == 200 and updated.json["created"] is False
    assert client.get("/api/templates/pantry-jar").json["name"] == "Spice jar"

    deleted = client.delete("/api/templates/pantry-jar")
    assert deleted.status == 200 and deleted.json == {"ok": True, "slug": "pantry-jar"}
    assert client.get("/api/templates/pantry-jar").status == 404
    assert client.delete("/api/templates/pantry-jar").status == 404
    assert client.get("/api/templates").json == {"templates": []}


@pytest.mark.parametrize(
    "slug", ["Upper", "-lead", "a_b", "a.json", "a" * 65, "%2e%2e", "..%2f..%2fetc%2fpasswd",
             "a%00b", "caf%C3%A9"],
)
def test_template_slug_validation_over_http(client, server, slug: str):
    for method in ("GET", "DELETE"):
        reply = client.request(method, f"/api/templates/{slug}")
        assert reply.status in (400, 404, 422), (method, slug, reply.status)
        assert reply.status != 404 or reply.json["code"] == "not_found"
    reply = client.put(f"/api/templates/{slug}", TEMPLATE)
    assert reply.status in (400, 404, 422)
    assert list(server.app.store.templates_dir.iterdir()) == []
    data_dir = server.app.store.data_dir
    assert sorted(p.name for p in data_dir.iterdir()) == ["assets", "fonts", "templates"]


def test_invalid_slug_is_reported_as_invalid(client):
    reply = client.put("/api/templates/Not-A-Slug", TEMPLATE)
    assert reply.status == 422 and "slug" in reply.json["error"]


def test_put_template_validates_the_schema(client):
    reply = client.put("/api/templates/bad", {**TEMPLATE, "peelprint": 2})
    assert reply.status == 422 and "newer than this server supports" in reply.json["error"]
    bad_object = json.loads(json.dumps(TEMPLATE))
    bad_object["objects"][0]["rotate"] = 45
    reply = client.put("/api/templates/bad", bad_object)
    assert reply.status == 422 and "objects[0].rotate" in reply.json["error"]
    assert client.put("/api/templates/bad", "just a string").status == 422
    assert client.get("/api/templates/bad").status == 404


def test_oversized_template_is_refused(client):
    big = {**TEMPLATE, "notes": "x" * (1024 * 1024)}
    reply = client.put("/api/templates/big", big)
    assert reply.status == 413


# -- assets -------------------------------------------------------------------


def test_asset_upload_as_json_and_download(client):
    digest = hashlib.sha256(PNG).hexdigest()
    reply = client.post("/api/assets", {"data_b64": base64.b64encode(PNG).decode()})
    assert reply.status == 201
    assert reply.json == {"hash": digest, "ext": "png", "mime": "image/png", "size": len(PNG)}

    fetched = client.get(f"/api/assets/{digest}")
    assert fetched.status == 200 and fetched.body == PNG
    assert fetched.headers["content-type"] == "image/png"
    assert fetched.headers["x-content-type-options"] == "nosniff"
    assert fetched.headers["content-security-policy"] == "default-src 'none'; sandbox"
    assert "immutable" in fetched.headers["cache-control"]


def test_asset_upload_as_raw_body_and_data_url(client):
    digest = hashlib.sha256(PNG).hexdigest()
    raw = client.request("POST", "/api/assets", body=PNG, headers={"Content-Type": "image/png"})
    assert raw.status == 201 and raw.json["hash"] == digest
    data_url = "data:image/png;base64," + base64.b64encode(PNG).decode()
    assert client.post("/api/assets", {"data_b64": data_url}).json["hash"] == digest


def test_svg_is_stored_but_never_served_as_svg(client):
    reply = client.request(
        "POST", "/api/assets", body=SVG, headers={"Content-Type": "image/svg+xml"}
    )
    assert reply.status == 201 and reply.json["ext"] == "svg"
    fetched = client.get(f"/api/assets/{reply.json['hash']}")
    assert fetched.body == SVG
    assert fetched.headers["content-type"] == "application/octet-stream"
    assert fetched.headers["content-disposition"].startswith("attachment")
    assert fetched.headers["x-asset-type"] == "image/svg+xml"  # for the client's own use
    assert fetched.headers["x-content-type-options"] == "nosniff"


def test_asset_type_comes_from_the_bytes_not_the_header(client):
    html = b"<html><script>alert(1)</script></html>"
    reply = client.request("POST", "/api/assets", body=html, headers={"Content-Type": "image/png"})
    assert reply.status == 422 and "unsupported image type" in reply.json["error"]
    # A GIF that claims to be a PNG is stored, and served, as a GIF.
    gif = b"GIF89a" + b"\x00" * 10
    reply = client.request("POST", "/api/assets", body=gif, headers={"Content-Type": "image/png"})
    assert reply.json["ext"] == "gif"
    assert client.get(f"/api/assets/{reply.json['hash']}").headers["content-type"] == "image/gif"


@pytest.mark.parametrize(
    ("body", "status"),
    [({}, 422), ({"data_b64": ""}, 422), ({"data_b64": "@@@"}, 422), ({"data_b64": 5}, 422),
     ({"data_b64": base64.b64encode(b"plain text").decode()}, 422)],
)
def test_asset_upload_validation(client, body, status):
    assert client.post("/api/assets", body).status == status


def test_asset_size_limit(client):
    too_big = PNG + b"\x00" * (5 * 1024 * 1024)
    reply = client.post("/api/assets", {"data_b64": base64.b64encode(too_big).decode()})
    assert reply.status == 413 and "5 MB" in reply.json["error"]


@pytest.mark.parametrize(
    "digest", ["abc", "g" * 64, "A" * 64, "..%2f..%2fsettings.json", "0" * 63, "0" * 65],
)
def test_asset_hash_validation_over_http(client, digest: str):
    reply = client.get(f"/api/assets/{digest}")
    assert reply.status in (404, 422)
    assert reply.headers["content-type"].startswith("application/json")


def test_unknown_asset(client):
    assert client.get("/api/assets/" + "0" * 64).status == 404


# -- stock --------------------------------------------------------------------


def test_stock_catalog(client):
    stock = client.get("/api/stock").json["stock"]
    by_id = {entry["id"]: entry for entry in stock}
    assert by_id["dymo-30252"] == {
        "id": "dymo-30252",
        "vendor": "DYMO",
        "part": "30252",
        "name": "Address",
        "size": "1-1/8″ × 3-1/2″",
        "width_mm": 28.57,
        "height_mm": 88.9,
        "length": "fixed",
        "shape": "rect",
        "match_sizes": [[27.86, 88.9]],
        "label": "DYMO 30252 Address 1-1/8″ × 3-1/2″",
    }
    assert by_id["brother-dk-2205"]["length"] == "auto"
    assert by_id["brother-dk-2205"]["height_mm"] is None


# -- several labels in one job, and the loaded roll ---------------------------


def other_dymo_media(client) -> dict:
    caps = client.get("/api/printers").json["printers"][0]["capabilities"]
    return next(m for m in caps["media"] if m["keyword"] != ADDRESS and m["width_px"] < 1000)


SHORT_B64 = base64.b64encode(onebit(W, 10)).decode()


def pages_body(bitmaps: list[bytes], **overrides) -> dict:
    body = print_body(**overrides)
    del body["bitmap_b64"], body["copies"]
    body["pages"] = [
        {"bitmap_b64": base64.b64encode(b).decode(), "vars": {"i": str(i)}}
        for i, b in enumerate(bitmaps)
    ]
    return body


def test_pages_print_as_one_job_with_copies_as_repeated_pages(client, fake):
    first, second = onebit(), patterns.pixel_pattern(W, H, "SECOND")
    body = pages_body([first, second])
    body["pages"][1]["copies"] = 2
    reply = client.post("/api/printers/dymo/print", body)
    assert reply.status == 200, reply.body
    assert reply.json["pages"] == 3 and reply.json["labels"] == 2 and reply.json["copies"] == 1
    (job,) = fake.jobs
    assert job.attributes["copies"] == [1]
    assert job.document.count(b"/Type /Page ") == 3
    assert b"/Count 3" in job.document
    history = client.get("/api/history").json["history"]
    assert [(e["job_id"], e["copies"], e["vars"]) for e in history] == [
        (1, 2, {"i": "1"}), (1, 1, {"i": "0"}),
    ]

    client.put("/api/printers/dymo/settings", {"format": "pwg-raster"})
    assert client.post("/api/printers/dymo/print", pages_body([first, second])).status == 200
    pages = pwgraster.read_pwg_pages(fake.jobs[1].document)
    assert [bitmap for _, bitmap in pages] == [first, second]
    assert all(header["total_page_count"] == 2 for header, _ in pages)


def test_lead_in_page_comes_before_the_first_label(client, fake):
    """D13: a blank first page, once per job, with copies sent as pages."""
    assert client.put("/api/printers/dymo/settings", {"lead_in_page": True}).json[
        "lead_in_page"
    ] is True
    client.put("/api/printers/dymo/settings", {"format": "pwg-raster"})
    first, second = onebit(), patterns.pixel_pattern(W, H, "SECOND")
    blank = bytes(len(first))

    # Several labels: the blank page, then the labels and their copies.
    body = pages_body([first, second])
    body["pages"][1]["copies"] = 2
    reply = client.post("/api/printers/dymo/print", body)
    assert reply.status == 200, reply.body
    assert reply.json["lead_in_page"] is True
    assert (reply.json["pages"], reply.json["labels"], reply.json["copies"]) == (3, 2, 1)
    pages = pwgraster.read_pwg_pages(fake.jobs[0].document)
    assert [bitmap for _, bitmap in pages] == [blank, first, second, second]
    assert fake.jobs[0].attributes["copies"] == [1]

    # One label with copies: the printer would repeat a blank first page with
    # every copy, so the copies become pages and the job is sent once.
    reply = client.post("/api/printers/dymo/print", print_body(first, copies=3))
    assert reply.status == 200, reply.body
    assert (reply.json["pages"], reply.json["copies"]) == (1, 3)
    pages = pwgraster.read_pwg_pages(fake.jobs[1].document)
    assert [bitmap for _, bitmap in pages] == [blank, first, first, first]
    assert fake.jobs[1].attributes["copies"] == [1]

    # 8-bit grey: the lead-in page is white there too (thresholded to black_1).
    gray = pwgraster.onebit_to_gray8(first, W, H)
    reply = client.post("/api/printers/dymo/print", print_body(gray, encoding="gray8"))
    assert reply.status == 200, reply.body
    pages = pwgraster.read_pwg_pages(fake.jobs[2].document)
    assert [bitmap for _, bitmap in pages] == [blank, first]

    # PDF: one more page.
    client.put("/api/printers/dymo/settings", {"format": "pdf"})
    assert client.post("/api/printers/dymo/print", print_body(first)).status == 200
    assert fake.jobs[3].document.count(b"/Type /Page ") == 2

    # Off again: no extra page.
    client.put("/api/printers/dymo/settings", {"lead_in_page": None})
    reply = client.post("/api/printers/dymo/print", print_body(first, copies=2))
    assert reply.json["lead_in_page"] is False
    assert fake.jobs[4].document.count(b"/Type /Page ") == 1
    assert fake.jobs[4].attributes["copies"] == [2]


def test_lead_in_page_setting_is_validated(client):
    reply = client.put("/api/printers/dymo/settings", {"lead_in_page": "yes"})
    assert reply.status == 422 and "lead_in_page" in reply.json["error"]


def test_lead_in_page_copies_are_held_to_the_job_limit(start_server, with_config, fake):
    """Copies sent as pages obey the same 500-label limit as a pages request."""
    client = start_server(with_config(max_copies=1000)).client
    client.put("/api/printers/dymo/settings", {"lead_in_page": True})
    reply = client.post("/api/printers/dymo/print", print_body(copies=501))
    assert reply.status == 422 and reply.json["code"] == "copies_invalid", reply.body
    assert "at most 500 labels" in reply.json["error"]
    assert fake.jobs == []
    assert client.post("/api/printers/dymo/print", print_body(copies=500)).status == 200


def test_lead_in_page_off_overrides_the_config_file(start_server, base_config, fake):
    """false in settings.json wins over true in config.toml (the checkbox sends false)."""
    printers = [replace(p, settings={**p.settings, "lead_in_page": True})
                for p in base_config.printers]
    server = start_server(replace(base_config, printers=printers))
    assert server.client.get("/api/printers/dymo/settings").json["lead_in_page"] is True
    reply = server.client.put("/api/printers/dymo/settings", {"lead_in_page": False})
    assert reply.json["lead_in_page"] is False
    reply = server.client.post("/api/printers/dymo/print", print_body())
    assert reply.json["lead_in_page"] is False


@pytest.mark.parametrize(
    ("change", "code"),
    [
        (lambda b: b.update(pages=[]), "invalid"),
        (lambda b: b.update(bitmap_b64="AAAA"), "invalid"),
        (lambda b: b["pages"][0].update(copies=0), "copies_invalid"),
        (lambda b: b["pages"][0].update(bitmap_b64="%%"), "bitmap_invalid"),
        (lambda b: b["pages"][1].update(bitmap_b64=SHORT_B64), "bitmap_invalid"),
    ],
)
def test_pages_validation(client, fake, change, code):
    body = pages_body([onebit(), onebit()])
    change(body)
    reply = client.post("/api/printers/dymo/print", body)
    assert reply.status == 422 and reply.json["code"] == code, reply.body
    assert fake.jobs == []


def test_a_new_label_size_must_be_confirmed(client, fake):
    other = other_dymo_media(client)
    other_body = print_body(
        onebit(other["width_px"], other["height_px"]),
        media=other["keyword"], width_px=other["width_px"], height_px=other["height_px"],
    )
    # Nothing printed yet: no roll is known, so nothing to confirm.
    assert client.post("/api/printers/dymo/print", print_body()).status == 200
    dymo = client.get("/api/printers").json["printers"][0]
    assert dymo["loaded_media"]["media"] == ADDRESS
    assert dymo["loaded_media"]["name"] == "DYMO 30252 Address 1-1/8″ × 3-1/2″"
    # The same size again needs nothing either.
    assert client.post("/api/printers/dymo/print", print_body()).status == 200

    refused = client.post("/api/printers/dymo/print", other_body)
    assert refused.status == 409 and refused.json["code"] == "media_change"
    assert refused.json["loaded_media"] == ADDRESS and refused.json["media"] == other["keyword"]
    assert other["name"] in refused.json["error"]
    # Confirming another size than the one asked for does not count.
    wrong = client.post("/api/printers/dymo/print", {**other_body, "confirm_media": ADDRESS})
    assert wrong.status == 409
    assert len(fake.jobs) == 2

    ok = client.post("/api/printers/dymo/print", {**other_body, "confirm_media": other["keyword"]})
    assert ok.status == 200, ok.body
    loaded = client.get("/api/printers").json["printers"][0]["loaded_media"]
    assert loaded["media"] == other["keyword"]
    # Calibration labels feed from the same roll.
    assert client.post("/api/printers/dymo/calibrate", {"media": ADDRESS}).status == 409
    assert client.post(
        "/api/printers/dymo/calibrate", {"media": ADDRESS, "confirm_media": ADDRESS}
    ).status == 200
    assert client.post("/api/printers/dymo/print", print_body()).status == 200
