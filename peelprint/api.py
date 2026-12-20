"""HTTP API handlers (DESIGN.md, section 5).

Handlers are plain functions from a :class:`Request` to a :class:`Response`;
:mod:`peelprint.server` does the HTTP plumbing, authentication and the
Origin check before calling :func:`dispatch`.

Errors are always JSON of the form ``{"error": "<message>", "code": "<code>"}``.
"""

from __future__ import annotations

import base64
import binascii
import logging
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from . import __version__, patterns
from .config import Config
from .ipp import MAX_NAME_OCTETS, truncate_utf8
from .printers import (
    MAX_JOB_PAGES,
    Catalog,
    PrinterRegistry,
    PrinterUnavailable,
    PrintRequestError,
    UnknownPrinter,
    choose_format,
    find_media,
    normalise_dpi,
)
from .store import (
    ASSET_TYPES,
    MAX_ASSET_BYTES,
    MAX_QUEUE_ITEMS,
    QUEUE_ID_RE,
    NotFound,
    PreconditionFailed,
    QueueFull,
    SettingsCorrupt,
    Store,
    ValidationError,
    etag_matches,
    strict_dumps,
    strict_loads,
    validate_queue_item,
)
from .userfonts import FONT_TYPES, scan_fonts

__all__ = ["ApiError", "App", "Request", "Response", "dispatch", "json_response"]

log = logging.getLogger(__name__)

MAX_TEMPLATE_BYTES = 1024 * 1024
#: Request body limits, enforced from Content-Length before a byte is read.
#: Print and calibrate carry a base64 bitmap; assets carry up to 5 MB of image,
#: which is just under 7 MB as base64 in JSON.
DEFAULT_BODY_BYTES = 64 * 1024
MAX_PRINT_BODY_BYTES = 4 * 1024 * 1024
MAX_ASSET_BODY_BYTES = 7 * 1024 * 1024
#: How long a calibration or pixel test label is on a continuous roll.
TEST_LABEL_MM = 40.0
#: A fixed size longer than this is a roll, not a label: no test print on it.
MAX_TEST_LABEL_MM = 500.0
#: Adding to the print queue carries template snapshots (each at most 1 MB).
MAX_QUEUE_BODY_BYTES = 8 * 1024 * 1024
#: Which way the calibration arrow points, seen with the label held in design
#: orientation, and the ``feed_rotation`` that answer implies.  ``feed_rotation``
#: is the clockwise rotation that turns the design bitmap into the page bitmap.
ARROW_TO_FEED_ROTATION = {"up": 0, "left": 90, "down": 180, "right": 270}

_RAW_UPLOAD_TYPES = frozenset({*ASSET_TYPES.values(), "application/octet-stream"})

_STATUS_BY_CODE = {
    "format_not_supported": 409,
    "job_not_cancelable": 409,
    "job_not_found": 404,
    "printer_exists": 409,
    "printer_in_config": 409,
    "printer_limit": 409,
    "printers_locked": 403,
}


class ApiError(Exception):
    """An error to report to the client as JSON."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        headers: dict[str, str] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.headers = headers or {}
        #: Further members for the JSON error object.
        self.extra = extra or {}


@dataclass
class Request:
    method: str
    path: str
    query: dict[str, str]
    headers: Any  # anything with a case-insensitive .get(), such as http.client.HTTPMessage
    body: bytes = b""
    client: str = ""

    @property
    def content_type(self) -> str:
        return (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()

    def json(self) -> Any:
        """The body parsed as strict JSON; an empty body is an empty object.

        ``NaN``, ``Infinity`` and out-of-range numbers are refused.  The raw
        body is dropped once parsed (call this once): a print request is
        megabytes of base64, and there is no reason to hold it twice.
        """
        body, self.body = self.body, b""
        if not body.strip():
            return {}
        try:
            text = body.decode("utf-8-sig")
            del body
            return strict_loads(text)
        except RecursionError:
            raise ApiError(400, "bad_json", "request body is nested too deeply") from None
        except ValueError as exc:  # includes UnicodeDecodeError
            raise ApiError(400, "bad_json", f"request body is not valid JSON: {exc}") from None

    def json_object(self) -> dict:
        data = self.json()
        if not isinstance(data, dict):
            raise ApiError(400, "bad_request", "request body must be a JSON object")
        return data


@dataclass
class Response:
    status: int = 200
    body: bytes = b""
    content_type: str = "application/json; charset=utf-8"
    headers: dict[str, str] = field(default_factory=dict)


@dataclass
class App:
    """Everything a handler needs."""

    config: Config
    store: Store
    registry: PrinterRegistry
    catalog: Catalog
    #: Returns None to allow a print, or the seconds to wait before retrying.
    print_limiter: Callable[[str], float | None] = lambda client: None


def json_response(data: Any, status: int = 200, headers: dict[str, str] | None = None) -> Response:
    body = strict_dumps(data, separators=(",", ":")).encode("utf-8")
    merged = {"Cache-Control": "no-store"}
    merged.update(headers or {})
    return Response(status, body, "application/json; charset=utf-8", merged)


def error_response(error: ApiError) -> Response:
    payload = {"error": error.message, "code": error.code, **error.extra}
    return json_response(payload, error.status, error.headers)


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# Printers
# ---------------------------------------------------------------------------


def _describe(app: App, entry: Any, loaded_media: dict | None = None) -> dict:
    """A printer for the client, with the label size it last printed on."""
    described = app.registry.describe(entry)
    if loaded_media is None:
        loaded_media = app.store.loaded_media()
    loaded = loaded_media.get(entry.id)
    described["loaded_media"] = (
        {"media": loaded["media"], "name": loaded.get("name"), "time": loaded.get("time")}
        if loaded
        else None
    )
    return described


def list_printers(app: App, req: Request) -> Response:
    app.registry.ensure_fresh()
    loaded_media = app.store.loaded_media()
    return json_response(
        {
            "printers": [_describe(app, e, loaded_media) for e in app.registry.entries()],
            # False when POST /api/printers would be refused (allow_ui_printers).
            "can_add_printer": app.registry.add_refusal() is None,
        }
    )


def _slugify(text: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:48]
    return slug or "printer"


def add_printer(app: App, req: Request) -> Response:
    """Add a printer by IPP URI (first-run setup); it is stored in settings.json."""
    body = req.json_object()
    refusal = app.registry.add_refusal()
    if refusal is not None:
        raise PrintRequestError(*refusal)
    uri = body.get("uri")
    if not isinstance(uri, str) or not uri:
        raise ApiError(422, "invalid", "uri is required")
    name = body.get("name")
    printer_id = body.get("id")
    if printer_id is None:
        last_segment = urlsplit(uri).path.rstrip("/").rsplit("/", 1)[-1]
        base = _slugify(name if isinstance(name, str) and name.strip() else last_segment)
        taken = {entry.id for entry in app.registry.entries()}
        printer_id, counter = base, 2
        while printer_id in taken:
            printer_id = f"{base}-{counter}"
            counter += 1
    tls_verify = body.get("tls_verify", True)
    if not isinstance(tls_verify, bool):
        raise ApiError(422, "invalid", "tls_verify must be true or false")
    try:
        entry = app.registry.add_printer(printer_id, name, uri, tls_verify)
    except PrintRequestError:
        raise
    except ValueError as exc:
        raise ApiError(422, "invalid", str(exc)) from None
    app.registry.refresh(entry.id)
    return json_response(_describe(app, entry), 201)


def delete_printer(app: App, req: Request, printer: str) -> Response:
    app.registry.remove_printer(printer)
    return json_response({"ok": True, "id": printer})


def refresh_printer(app: App, req: Request, printer: str) -> Response:
    app.registry.refresh(printer)
    return json_response(_describe(app, app.registry.get(printer)))


def get_settings(app: App, req: Request, printer: str) -> Response:
    return json_response(app.registry.settings(app.registry.get(printer)))


def put_settings(app: App, req: Request, printer: str) -> Response:
    try:
        settings = app.registry.update_settings(printer, req.json_object())
    except ValueError as exc:
        raise ApiError(422, "invalid", str(exc)) from None
    return json_response(settings)


def list_jobs(app: App, req: Request, printer: str) -> Response:
    which = req.query.get("which", "all")
    if which not in ("all", "active"):
        raise ApiError(422, "invalid", "which must be 'all' or 'active'")
    limit = _int_query(req, "limit", 50, 1, 500)
    return json_response({"jobs": app.registry.jobs(printer, which, limit)})


def cancel_job(app: App, req: Request, printer: str, job: str) -> Response:
    app.registry.cancel_job(printer, int(job))
    return json_response({"ok": True, "job_id": int(job)})


def _int_query(req: Request, name: str, default: int, minimum: int, maximum: int) -> int:
    raw = req.query.get(name)
    if raw is None:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ApiError(422, "invalid", f"{name} must be an integer") from None
    return max(minimum, min(maximum, value))


def _rate_limit(app: App, req: Request) -> None:
    wait = app.print_limiter(req.client)
    if wait is not None:
        raise ApiError(
            429,
            "rate_limited",
            "too many print requests; slow down and retry",
            {"Retry-After": str(max(1, round(wait + 0.5)))},
        )


def _optional_string(body: dict, key: str, default: str | None, max_length: int) -> str | None:
    value = body.get(key)
    if value is None:
        return default
    if not isinstance(value, str) or len(value) > max_length:
        raise ApiError(422, "invalid", f"{key} must be a string of at most {max_length} characters")
    return value


def _job_name(text: str) -> str:
    """A printable job name that fits the IPP name syntax (255 octets, not characters)."""
    cleaned = "".join(ch for ch in text if ch.isprintable()).strip()
    return truncate_utf8(cleaned[:120], MAX_NAME_OCTETS).strip() or "PeelPrint label"


def _format_override(body: dict) -> str | None:
    value = body.get("format")
    if value is not None and value not in ("auto", "pdf", "pwg-raster"):
        raise ApiError(422, "invalid", "format must be 'auto', 'pdf' or 'pwg-raster'")
    return value


def _decode_bitmap(value: Any, where: str) -> bytes:
    if not isinstance(value, str) or not value:
        raise ApiError(422, "bitmap_invalid", f"{where} is required")
    try:
        return base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError):
        raise ApiError(422, "bitmap_invalid", f"{where} is not valid base64") from None


def _variables(value: Any, where: str) -> dict | None:
    if value is not None and (not isinstance(value, dict) or len(strict_dumps(value)) > 65_536):
        raise ApiError(422, "invalid", f"{where} must be an object of at most 64 kB")
    return value


def _media_name(app: App, printer: str, media: str) -> str:
    try:
        item = find_media(app.registry.capabilities(printer), media)
    except Exception:  # noqa: BLE001 - only used for a friendlier name
        item = None
    return (item or {}).get("name") or media


def _check_loaded_media(app: App, printer: str, media: str, confirm: Any) -> None:
    """Refuse a print on another label size than the printer last used, unless confirmed.

    The last size printed stands for the roll in the printer (DESIGN.md D12).
    A different size means the roll has to be changed first, so the client is
    asked to confirm that it has been, by sending ``confirm_media`` with the
    new size's keyword.
    """
    if confirm is not None and not isinstance(confirm, str):
        raise ApiError(422, "invalid", "confirm_media must be a media keyword")
    loaded = app.store.loaded_media().get(printer)
    if loaded is None or loaded["media"] == media or confirm == media:
        return
    loaded_name = loaded.get("name") or _media_name(app, printer, loaded["media"])
    name = _media_name(app, printer, media)
    raise ApiError(
        409,
        "media_change",
        f"The printer last printed on {loaded_name} labels, and this is for {name} labels. "
        f"Load a roll of {name} labels, then send it again with confirm_media "
        f"set to {media!r}.",
        extra={
            "loaded_media": loaded["media"],
            "loaded_media_name": loaded_name,
            "media": media,
            "media_name": name,
        },
    )


def _record_loaded_media(app: App, printer: str, media: str) -> None:
    try:
        app.store.set_loaded_media(printer, media, _media_name(app, printer, media))
    except OSError as exc:  # the label is already printing; do not report a failure
        log.error("could not record the media loaded in %s: %s", printer, exc)


def _page(raw: Any, where: str, max_copies: int) -> dict:
    """One label of a print request: ``{bitmap, copies, queue_id, vars, template}``."""
    if not isinstance(raw, dict):
        raise ApiError(422, "invalid", f"{where or 'page'} must be an object")
    prefix = f"{where}." if where else ""
    bitmap = _decode_bitmap(raw.pop("bitmap_b64", None), f"{prefix}bitmap_b64")
    copies = raw.get("copies", 1)
    if isinstance(copies, bool) or not isinstance(copies, int) or not 1 <= copies <= max_copies:
        raise ApiError(
            422, "copies_invalid", f"{prefix}copies must be an integer from 1 to {max_copies}"
        )
    queue_id = raw.get("queue_id")
    if queue_id is not None and (
        not isinstance(queue_id, str) or not QUEUE_ID_RE.fullmatch(queue_id)
    ):
        raise ApiError(422, "invalid", f"{prefix}queue_id must be the id of a queued label")
    return {
        "bitmap": bitmap,
        "copies": copies,
        "queue_id": queue_id,
        "vars": _variables(raw.get("vars"), f"{prefix}vars"),
        # A one-label request's template is the request's own (read by print_label).
        "template": _optional_string(raw, "template", None, 200) if where else None,
    }


def _pages(body: dict, max_copies: int) -> list[dict]:
    """The labels of a print request.

    A request holds either one label (``bitmap_b64`` with ``copies``,
    ``queue_id`` and ``vars`` at the top level) or several (``pages``).
    """
    raw = body.pop("pages", None)
    if raw is None:
        return [_page(body, "", max_copies)]
    if "bitmap_b64" in body or "queue_id" in body:
        raise ApiError(422, "invalid", "send either pages or bitmap_b64 and queue_id, not both")
    if not isinstance(raw, list) or not raw:
        raise ApiError(422, "invalid", "pages must be a non-empty array")
    if len(raw) > MAX_JOB_PAGES:
        raise ApiError(422, "invalid", f"a print job may hold at most {MAX_JOB_PAGES} pages")
    pages = [_page(page, f"pages[{i}]", max_copies) for i, page in enumerate(raw)]
    if sum(p["copies"] for p in pages) > MAX_JOB_PAGES:
        raise ApiError(
            422, "invalid", f"a print job may hold at most {MAX_JOB_PAGES} labels, copies included"
        )
    return pages


def print_label(app: App, req: Request, printer: str) -> Response:
    """Print bitmaps the browser rendered, already in page orientation, as one job.

    Several labels of one size (``pages``) go to the printer as one job of
    several pages, which a label printer feeds without stopping in between.
    """
    _rate_limit(app, req)
    body = req.json_object()
    # A "pages" request gets the several-label job and reply, however many
    # of its labels are left to print.
    several = "pages" in body
    pages = _pages(body, app.config.max_copies)

    template = _optional_string(body, "template", None, 200)
    media = _optional_string(body, "media", None, 255)
    if media is None:
        raise ApiError(422, "media_unknown", "media (a keyword the printer advertises) is required")
    job_name = _job_name(_optional_string(body, "job_name", None, 255) or template or "")

    # A label already printed from the queue (perhaps by another client) is
    # not printed again: its page is left out of the job.
    queue_ids = [p["queue_id"] for p in pages if p["queue_id"] is not None]
    if len(set(queue_ids)) != len(queue_ids):
        twice = next(q for q in queue_ids if queue_ids.count(q) > 1)
        raise ApiError(422, "invalid", f"queue_id {twice} appears twice")
    queued = app.store.get_queue_items(queue_ids) if queue_ids else {}
    skipped = [q for q in queue_ids if q not in queued]
    pages = [p for p in pages if p["queue_id"] is None or p["queue_id"] in queued]
    if not pages:
        raise ApiError(404, "queue_item_not_found", "that label is no longer in the queue")

    _check_loaded_media(app, printer, media, body.get("confirm_media"))

    if not several:
        # One label: its copies are the job's copies.
        bitmaps: bytes | list[bytes] = pages[0]["bitmap"]
        copies = pages[0]["copies"]
    else:
        bitmaps = [p["bitmap"] for p in pages for _ in range(p["copies"])]
        copies = 1
    result = app.registry.submit(
        printer,
        bitmaps,
        body.get("width_px"),
        body.get("height_px"),
        body.get("encoding", "1bit"),
        media=media,
        copies=copies,
        job_name=job_name,
        dpi=body.get("dpi"),
        format_override=_format_override(body),
    )
    del bitmaps
    _record_loaded_media(app, printer, media)

    time = _now()
    entries = []
    for page in pages:
        entry = {
            "id": uuid.uuid4().hex,
            "time": time,
            "printer": printer,
            "job_id": result["job_id"],
            "job_name": job_name,
            "media": media,
            "copies": page["copies"],
            "format": result["format"],
            "dpi": result["dpi"],
            "width_px": result["width_px"],
            "height_px": result["height_px"],
            "template": page["template"] or template,
            "vars": page["vars"],
        }
        if page["queue_id"] is not None:
            entry["queue_id"] = page["queue_id"]
            entry["queue_source"] = queued[page["queue_id"]].get("source")
        entries.append(entry)
    removed: list[str] = []
    if queued:
        try:
            removed = app.store.remove_from_queue(*(p["queue_id"] for p in pages if p["queue_id"]))
        except OSError as exc:  # printed; the items stay queued
            log.error("could not remove printed labels from the queue: %s", exc)
    try:
        app.store.append_history(*entries)
        history_ids: list[str | None] = [e["id"] for e in entries]
    except OSError as exc:  # the labels are already printing; do not report a failure
        log.error("could not record print history: %s", exc)
        history_ids = [None] * len(entries)
    result["labels"] = len(pages)
    if several:
        result["copies"] = 1
    if any(p["queue_id"] for p in pages):
        result["queue_removed"] = removed if several else bool(removed)
    if skipped:
        result["queue_skipped"] = skipped
    result["history_id"] = None if several else history_ids[0]
    result["history_ids"] = history_ids
    return json_response(result)


def calibrate(app: App, req: Request, printer: str) -> Response:
    """Print a server-rendered test label: the calibration arrow or the pixel pattern."""
    _rate_limit(app, req)
    body = req.json_object()
    pattern = body.get("pattern", "arrow")
    if pattern not in patterns.PATTERNS:
        raise ApiError(
            422, "invalid", "pattern must be one of: " + ", ".join(patterns.PATTERNS)
        )
    registry = app.registry
    entry = registry.get(printer)
    capabilities = registry.capabilities(printer)
    settings = registry.settings(entry)
    media = _optional_string(body, "media", None, 255) or registry.resolve_default_media(
        settings, capabilities
    )
    item = find_media(capabilities, media)
    if item is None:
        raise PrintRequestError(
            "media_unknown",
            f"{entry.name} does not advertise the media {media!r}"
            if media
            else f"{entry.name} advertises no usable media sizes",
        )
    _check_loaded_media(app, printer, media, body.get("confirm_media"))
    resolution = normalise_dpi(body.get("dpi")) or capabilities["resolution_default"]
    if resolution is None:
        raise PrintRequestError(
            "dpi_required", f"{entry.name} does not report a resolution; pass 'dpi' in the request"
        )
    override = _format_override(body)
    fmt = choose_format(override or settings["format"], capabilities["formats"], entry.name)
    # A continuous roll is listed at its full length, which is never printed:
    # the test label takes a short piece of it (D14).
    length_mm = item["height_mm"]
    if item["continuous"]:
        length_mm = min(max(TEST_LABEL_MM, item["min_height_mm"]), item["height_mm"])
    elif length_mm > MAX_TEST_LABEL_MM:
        raise PrintRequestError(
            "media_too_long",
            f"{item['name']} is {length_mm / 1000:.1f} m long, which is a whole roll, "
            "not a label. Choose a shorter label size for the test print.",
        )
    width_px = max(1, round(item["width_mm"] / 25.4 * resolution["x"]))
    height_px = max(1, round(length_mm / 25.4 * resolution["y"]))
    if width_px * height_px > 64_000_000:
        raise PrintRequestError("bitmap_invalid", f"media {media!r} is too large for a test label")

    dpi_text = (
        str(resolution["x"])
        if resolution["x"] == resolution["y"]
        else f"{resolution['x']}X{resolution['y']}"
    )
    short_format = "PDF" if fmt == "pdf" else "PWG"
    caption = f"{width_px}X{height_px} {dpi_text}DPI {short_format}"
    # Printers do not print in their margins, so the pattern is laid out inside
    # them. In the page raster "top" is row 0, the leading edge.
    margins = patterns.margins_to_px(item["margins_mm"], resolution["x"], resolution["y"])
    per_mm = (resolution["x"] / 25.4, resolution["y"] / 25.4)
    bitmap = patterns.render(pattern, width_px, height_px, caption, margins, per_mm)
    title = "calibration" if pattern == "arrow" else "pixel test"
    result = registry.submit(
        printer,
        bitmap,
        width_px,
        height_px,
        "1bit",
        media=media,
        copies=body.get("copies", 1),
        job_name=f"PeelPrint {title} ({short_format})",
        dpi=resolution,
        format_override=fmt,
    )
    _record_loaded_media(app, printer, media)
    result["pattern"] = pattern
    area = patterns.imageable_area(width_px, height_px, margins)
    result["imageable_px"] = {"x0": area[0], "y0": area[1], "x1": area[2], "y1": area[3]}
    result["margins_source"] = "printer" if item["margins_mm"] else "default"
    if pattern == "pixels":
        # How to read each edge's comb: see patterns.pixel_pattern.
        result["combs"] = {
            edge: {
                "period_px": comb.period,
                "slot_px": comb.slot_px,
                "labelled_offsets": [comb.first, comb.last],
            }
            for edge, comb in patterns.comb_layout(width_px, height_px, margins, per_mm).items()
        }
    if pattern == "arrow":
        result["arrow_to_feed_rotation"] = ARROW_TO_FEED_ROTATION
    return json_response(result)


# ---------------------------------------------------------------------------
# Templates, assets, stock, history
# ---------------------------------------------------------------------------


def list_templates(app: App, req: Request) -> Response:
    return json_response({"templates": app.store.list_templates()})


def get_template(app: App, req: Request, slug: str) -> Response:
    """The template document, with its ``ETag`` for a later conditional save."""
    doc, etag = app.store.get_template_with_etag(slug)
    condition = req.headers.get("If-None-Match")
    if condition is not None and etag_matches(condition, etag):
        return Response(304, b"", "", {"ETag": etag, "Cache-Control": "no-store"})
    return json_response(doc, headers={"ETag": etag})


def put_template(app: App, req: Request, slug: str) -> Response:
    """Save a template.

    Unconditional by default (last write wins).  With ``If-Match: <etag>`` it
    is saved only if the stored template still has that ETag, and with
    ``If-None-Match: *`` only if there is no such template yet; otherwise the
    answer is 412 and nothing is written.
    """
    if len(req.body) > MAX_TEMPLATE_BYTES:
        raise ApiError(413, "too_large", "templates may be at most 1 MB")
    summary, created = app.store.put_template(
        slug,
        req.json(),
        if_match=req.headers.get("If-Match"),
        if_none_match=req.headers.get("If-None-Match"),
    )
    summary["created"] = created
    return json_response(summary, 201 if created else 200, {"ETag": summary["etag"]})


def delete_template(app: App, req: Request, slug: str) -> Response:
    app.store.delete_template(slug, if_match=req.headers.get("If-Match"))
    return json_response({"ok": True, "slug": slug})


def upload_asset(app: App, req: Request) -> Response:
    """Store an image; JSON ``{"data_b64": ...}`` or the raw image as the body."""
    if req.content_type == "application/json":
        encoded = req.json_object().get("data_b64")
        if not isinstance(encoded, str) or not encoded:
            raise ApiError(422, "invalid", "data_b64 is required")
        if "," in encoded[:100] and encoded.startswith("data:"):
            encoded = encoded.split(",", 1)[1]  # tolerate a data: URL
        try:
            data = base64.b64decode(encoded, validate=True)
        except (binascii.Error, ValueError):
            raise ApiError(422, "invalid", "data_b64 is not valid base64") from None
    else:
        data = req.body
    if len(data) > MAX_ASSET_BYTES:
        raise ApiError(413, "too_large", "images may be at most 5 MB")
    return json_response(app.store.put_asset(data), 201)


def get_asset(app: App, req: Request, digest: str) -> Response:
    path, ext = app.store.find_asset(digest)
    try:
        data = path.read_bytes()
    except OSError:
        raise NotFound(digest) from None
    headers = {
        "Cache-Control": "private, max-age=31536000, immutable",
        # Uploads are untrusted: never let one run script or load anything.
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Asset-Type": ASSET_TYPES[ext],
    }
    if ext == "svg":
        # Never served as image/svg+xml (DESIGN.md, section 8). The client
        # reads the bytes and rasterises them itself.
        headers["Content-Disposition"] = f'attachment; filename="{digest}.svg"'
        return Response(200, data, "application/octet-stream", headers)
    return Response(200, data, ASSET_TYPES[ext], headers)


def fonts_dir(config: Config) -> Path:
    return config.fonts_dir if config.fonts_dir is not None else config.data_dir / "fonts"


def list_fonts(app: App, req: Request) -> Response:
    """Families added on this server (``fonts_dir``), read afresh each time."""
    return json_response(scan_fonts(fonts_dir(app.config)).to_json())


def get_font(app: App, req: Request, face: str, ext: str) -> Response:
    found = scan_fonts(fonts_dir(app.config)).find(face, f".{ext}")
    if found is None:
        raise NotFound(face)
    try:
        data = found.path.read_bytes()
        stat = found.path.stat()
    except OSError:
        raise NotFound(face) from None
    etag = f'"f-{int(stat.st_mtime_ns)}-{len(data)}"'
    headers = {"Cache-Control": "no-cache", "ETag": etag}
    condition = req.headers.get("If-None-Match")
    if condition is not None and etag_matches(condition, etag):
        return Response(304, b"", "", headers)
    return Response(200, data, FONT_TYPES[found.ext], headers)


def get_stock(app: App, req: Request) -> Response:
    return json_response({"stock": app.catalog.entries})


def get_history(app: App, req: Request) -> Response:
    limit = _int_query(req, "limit", 50, 1, 1000)
    entries = app.store.history()
    printer = req.query.get("printer")
    if printer:
        entries = [entry for entry in entries if entry.get("printer") == printer]
    return json_response({"history": entries[:limit]})


def get_queue(app: App, req: Request) -> Response:
    """The shared print queue, oldest first, with an ETag for cheap polling."""
    items, revision = app.store.queue()
    etag = f'"q-{revision}"'
    condition = req.headers.get("If-None-Match")
    if condition is not None and etag_matches(condition, etag):
        return Response(304, b"", "", {"ETag": etag, "Cache-Control": "no-store"})
    return json_response(
        {"items": items, "count": len(items), "max_items": MAX_QUEUE_ITEMS},
        headers={"ETag": etag},
    )


def add_to_queue(app: App, req: Request) -> Response:
    """Add labels: ``{"items": [{template, slug?, name?, vars?, copies?, n?, source?}]}``."""
    body = req.json_object()
    items = body.get("items")
    if not isinstance(items, list) or not items:
        raise ApiError(422, "invalid", "items must be a non-empty array")
    if len(items) > MAX_QUEUE_ITEMS:
        raise ApiError(422, "invalid", f"at most {MAX_QUEUE_ITEMS} items at a time")
    checked = [validate_queue_item(item, f"items[{i}]") for i, item in enumerate(items)]
    try:
        created, count = app.store.add_to_queue(checked)
    except QueueFull as exc:
        raise ApiError(409, "queue_full", str(exc)) from None
    return json_response({"items": created, "count": count}, 201)


def replace_queue_item(app: App, req: Request, item: str) -> Response:
    """Replace one queued label, keeping its place: ``{"item": {...}}``.

    The stored item gets a new id; 404 when the old one has left the queue
    (printed or removed meanwhile).
    """
    if not QUEUE_ID_RE.fullmatch(item):
        raise ApiError(404, "queue_item_not_found", "that label is not in the queue")
    body = req.json_object()
    checked = validate_queue_item(body.get("item"), "item")
    try:
        replaced = app.store.replace_queue_item(item, checked)
    except QueueFull as exc:
        raise ApiError(409, "queue_full", str(exc)) from None
    if replaced is None:
        raise ApiError(404, "queue_item_not_found", "that label is no longer in the queue")
    stored, count = replaced
    return json_response({"item": stored, "replaced": item, "count": count})


def remove_from_queue(app: App, req: Request, item: str) -> Response:
    if not QUEUE_ID_RE.fullmatch(item) or not app.store.remove_from_queue(item):
        raise ApiError(404, "queue_item_not_found", "that label is not in the queue")
    return json_response({"ok": True, "id": item})


def clear_queue(app: App, req: Request) -> Response:
    return json_response({"ok": True, "removed": app.store.clear_queue()})


def healthz(app: App, req: Request) -> Response:
    return json_response({"status": "ok", "version": __version__})


# ---------------------------------------------------------------------------
# Routing
# ---------------------------------------------------------------------------

_ID = r"(?P<printer>[a-z0-9][a-z0-9_-]{0,63})"
# Deliberately loose: an invalid slug or hash must reach the handler and be
# reported as such, not as an unknown route.
_SLUG = r"(?P<slug>[^/]+)"
_DIGEST = r"(?P<digest>[^/]+)"


@dataclass(frozen=True)
class Route:
    method: str
    pattern: re.Pattern[str]
    handler: Callable[..., Response]
    #: Accept a raw (non-JSON) body with one of these content types.
    raw_types: frozenset[str] = frozenset()
    #: The largest request body this route reads.
    max_body: int = DEFAULT_BODY_BYTES


def _route(method: str, path: str, handler: Callable[..., Response], **kwargs: Any) -> Route:
    return Route(method, re.compile(path), handler, **kwargs)


ROUTES = [
    _route("GET", "/healthz", healthz),
    _route("GET", "/api/printers", list_printers),
    _route("POST", "/api/printers", add_printer),
    _route("DELETE", f"/api/printers/{_ID}", delete_printer),
    _route("POST", f"/api/printers/{_ID}/refresh", refresh_printer),
    _route("GET", f"/api/printers/{_ID}/jobs", list_jobs),
    _route("DELETE", f"/api/printers/{_ID}/jobs/(?P<job>[0-9]{{1,9}})", cancel_job),
    _route("POST", f"/api/printers/{_ID}/print", print_label, max_body=MAX_PRINT_BODY_BYTES),
    _route("POST", f"/api/printers/{_ID}/calibrate", calibrate, max_body=MAX_PRINT_BODY_BYTES),
    _route("GET", f"/api/printers/{_ID}/settings", get_settings),
    _route("PUT", f"/api/printers/{_ID}/settings", put_settings),
    _route("GET", "/api/templates", list_templates),
    _route("GET", f"/api/templates/{_SLUG}", get_template),
    _route("PUT", f"/api/templates/{_SLUG}", put_template, max_body=MAX_TEMPLATE_BYTES),
    _route("DELETE", f"/api/templates/{_SLUG}", delete_template),
    _route(
        "POST",
        "/api/assets",
        upload_asset,
        raw_types=_RAW_UPLOAD_TYPES,
        max_body=MAX_ASSET_BODY_BYTES,
    ),
    _route("GET", f"/api/assets/{_DIGEST}", get_asset),
    _route("GET", "/api/stock", get_stock),
    _route("GET", "/api/fonts", list_fonts),
    _route("GET", "/api/fonts/(?P<face>[0-9a-f]{20})\\.(?P<ext>woff2|woff|ttf|otf)", get_font),
    _route("GET", "/api/history", get_history),
    _route("GET", "/api/queue", get_queue),
    _route("POST", "/api/queue", add_to_queue, max_body=MAX_QUEUE_BODY_BYTES),
    _route("DELETE", "/api/queue", clear_queue),
    _route(
        "PUT", "/api/queue/(?P<item>[^/]+)", replace_queue_item, max_body=MAX_TEMPLATE_BYTES * 2
    ),
    _route("DELETE", "/api/queue/(?P<item>[^/]+)", remove_from_queue),
]


def is_api_path(path: str) -> bool:
    return path == "/healthz" or path == "/api" or path.startswith("/api/")


def body_limit(method: str, path: str) -> int:
    """The largest body, in bytes, that a request to this route may carry.

    The server asks before reading anything, so an oversized request costs no
    memory.  Paths that match no route get the small default.
    """
    for route in ROUTES:
        if route.method == method and route.pattern.fullmatch(path):
            return route.max_body
    return DEFAULT_BODY_BYTES


def _check_content_type(req: Request, route: Route) -> None:
    """Mutating requests must be JSON, which a cross-site HTML form cannot send."""
    if req.method not in ("POST", "PUT") and not req.body:
        return
    kind = req.content_type
    if kind == "application/json" or kind in route.raw_types:
        return
    raise ApiError(
        415,
        "unsupported_media_type",
        "this request must be sent with Content-Type: application/json",
    )


def dispatch(app: App, req: Request) -> Response:
    """Route a request to its handler and turn every failure into a JSON error."""
    try:
        allowed = []
        for route in ROUTES:
            match = route.pattern.fullmatch(req.path)
            if not match:
                continue
            method = "GET" if req.method == "HEAD" else req.method
            if route.method != method:
                allowed.append(route.method)
                continue
            _check_content_type(req, route)
            return route.handler(app, req, **match.groupdict())
        if allowed:
            raise ApiError(
                405,
                "method_not_allowed",
                f"{req.method} is not allowed here",
                {"Allow": ", ".join(sorted(set(allowed)))},
            )
        raise ApiError(404, "not_found", "no such API endpoint")
    except ApiError as exc:
        return error_response(exc)
    except UnknownPrinter as exc:
        return error_response(ApiError(404, "printer_not_found", f"no printer {exc.args[0]!r}"))
    except NotFound:
        return error_response(ApiError(404, "not_found", "not found"))
    except PreconditionFailed as exc:
        if exc.current_etag is None:
            message = f"template {exc.slug!r} does not exist"
        else:
            message = (
                f"template {exc.slug!r} has changed or already exists; "
                "load it again before saving"
            )
        headers = {"ETag": exc.current_etag} if exc.current_etag else {}
        return error_response(
            ApiError(
                412,
                "precondition_failed",
                message,
                headers,
                {"slug": exc.slug, "current_etag": exc.current_etag},
            )
        )
    except SettingsCorrupt as exc:
        log.error("%s", exc)
        return error_response(ApiError(500, "settings_corrupt", str(exc)))
    except ValidationError as exc:
        return error_response(ApiError(422, "invalid", str(exc)))
    except PrintRequestError as exc:
        return error_response(ApiError(_STATUS_BY_CODE.get(exc.code, 422), exc.code, str(exc)))
    except PrinterUnavailable as exc:
        status = 502 if exc.code == "printer_refused" else 503
        return error_response(ApiError(status, exc.code, str(exc)))
    except Exception:
        log.exception("unhandled error in %s %s", req.method, req.path)
        return error_response(ApiError(500, "internal_error", "internal server error"))
