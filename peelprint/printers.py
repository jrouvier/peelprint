"""Printer registry: configured printers, cached capabilities, stock matching, printing.

The registry merges printers from ``config.toml`` with those added in the UI
(``settings.json``), keeps the result of each printer's last
Get-Printer-Attributes, and turns an uploaded bitmap into an IPP Print-Job.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from . import ipp, pdf, ppd, pwgraster
from .config import (
    PRINTER_SETTING_DEFAULTS,
    Config,
    validate_printer_identity,
    validate_printer_settings,
)
from .ipp import Attribute, IntRange, IppClient, IppError, IppStatusError, Resolution, Value
from .store import Store

__all__ = [
    "Catalog",
    "PrintRequestError",
    "PrinterRegistry",
    "PrinterUnavailable",
    "UnknownPrinter",
    "choose_format",
    "parse_capabilities",
    "parse_media_keyword",
]

log = logging.getLogger(__name__)

MIME_PDF = "application/pdf"
MIME_PWG = "image/pwg-raster"
FORMAT_MIME = {"pdf": MIME_PDF, "pwg-raster": MIME_PWG}

#: Stock matches a media size when both dimensions agree within this many mm.
MATCH_TOLERANCE_MM = 0.5
#: A media keyword is paired with a media-col-database entry within this many mm.
_DATABASE_TOLERANCE = 30  # hundredths of a millimetre
#: Cached capabilities older than this are refreshed in the background.
CACHE_SECONDS = 15.0
MAX_BITMAP_PX = 32_768
#: The most pages (labels, copies included) one print job may hold.
MAX_JOB_PAGES = 500
#: How many printers may be added through the API (``config.toml`` has no limit).
MAX_UI_PRINTERS = 8

_MEDIA_RE = re.compile(
    r"^(?P<cls>[a-z0-9]+)_(?P<name>.+)_(?P<w>\d+(?:\.\d+)?)x(?P<h>\d+(?:\.\d+)?)(?P<unit>mm|in)$"
)
_KEYWORD_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*$")


class UnknownPrinter(KeyError):
    """No printer with this id is configured."""


class PrinterUnavailable(Exception):
    """The printer could not be reached or refused the request."""

    def __init__(self, message: str, *, code: str = "printer_unavailable") -> None:
        super().__init__(message)
        self.code = code


def public_error(exc: BaseException) -> str:
    """A description of a printer failure that is safe to return to API clients.

    One of: ``connection refused``, ``timed out``, ``host not found``,
    ``TLS error``, ``connection failed``, ``not an IPP printer`` or
    ``printer returned an IPP error: <status name>``.  Raw error text never
    leaves the server log: returned to a client it would turn "add a printer"
    into a way to read banners from, and so map, the server's network.
    """
    if isinstance(exc, IppError):
        return exc.public
    return "not an IPP printer"


class PrintRequestError(ValueError):
    """A print request cannot be carried out as asked; ``code`` names the reason."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


# ---------------------------------------------------------------------------
# Label stock catalog
# ---------------------------------------------------------------------------


class Catalog:
    """The bundled label stock catalog (``peelprint/data/stock.json``)."""

    def __init__(self, entries: list[dict]) -> None:
        self.entries = []
        for entry in entries:
            entry = dict(entry)
            entry["label"] = self.label(entry)
            self.entries.append(entry)
        self._by_id = {entry["id"]: entry for entry in self.entries}

    @classmethod
    def load(cls, path: Path | None = None) -> Catalog:
        path = path or Path(__file__).parent / "data" / "stock.json"
        with open(path, encoding="utf-8") as handle:
            return cls(json.load(handle)["stock"])

    @staticmethod
    def label(entry: dict) -> str:
        """The human name, such as ``DYMO 30252 Address 1-1/8″ × 3-1/2″``."""
        vendor = "" if entry.get("vendor") == "Generic" else entry.get("vendor", "")
        parts = [vendor, entry.get("part", ""), entry.get("name", ""), entry.get("size", "")]
        return " ".join(part for part in parts if part)

    def get(self, stock_id: str) -> dict | None:
        return self._by_id.get(stock_id)

    def match(self, width_mm: float, height_mm: float, vendor_hint: str = "") -> list[dict]:
        """Stock whose size matches, best first.

        A size matches in either orientation when both dimensions are within
        :data:`MATCH_TOLERANCE_MM`.  Given a ``vendor_hint`` (the printer's make
        and model), stock from the printer's own vendor sorts first, then
        generic stock, then other vendors'; ties go to the closest size, then
        to catalog order.  Continuous stock never matches.
        """
        hint = vendor_hint.casefold()
        ranked = []
        for index, entry in enumerate(self.entries):
            if entry.get("length") != "fixed" or entry.get("height_mm") is None:
                continue
            sizes = [(entry["width_mm"], entry["height_mm"]), *entry.get("match_sizes", [])]
            best = None
            for w, h in sizes:
                for a, b in ((w, h), (h, w)):
                    distance = max(abs(width_mm - a), abs(height_mm - b))
                    if distance <= MATCH_TOLERANCE_MM + 1e-9 and (best is None or distance < best):
                        best = distance
            if best is None:
                continue
            vendor = str(entry.get("vendor", "")).casefold()
            if not hint:
                vendor_rank = 0
            elif vendor != "generic" and vendor in hint:
                vendor_rank = 0
            else:
                vendor_rank = 1 if vendor == "generic" else 2
            ranked.append((vendor_rank, round(best, 3), index, entry))
        ranked.sort(key=lambda item: item[:3])
        return [item[3] for item in ranked]


# ---------------------------------------------------------------------------
# Capabilities
# ---------------------------------------------------------------------------


def find_media(capabilities: dict, keyword: str | None) -> dict | None:
    """The advertised media item with ``keyword``, or None."""
    return next((m for m in capabilities["media"] if m["keyword"] == keyword), None)


def parse_media_keyword(keyword: str) -> tuple[int, int] | None:
    """Dimensions, in hundredths of a millimetre, from a PWG media size name.

    ``custom_27.86x88.9mm_27.86x88.9mm`` gives ``(2786, 8890)`` and
    ``oe_business-card_2x3.5in`` gives ``(5080, 8890)``.  Returns None for
    names that carry no size (legacy names, ``custom_min_...``).
    """
    if len(keyword) > 255:  # the IPP limit for a keyword; printers send these
        return None
    match = _MEDIA_RE.match(keyword)
    if not match:
        return None
    if match["cls"] == "custom" and match["name"] in ("min", "max"):
        return None
    scale = 100.0 if match["unit"] == "mm" else 2540.0
    width, height = round(float(match["w"]) * scale), round(float(match["h"]) * scale)
    if width <= 0 or height <= 0:
        return None
    return width, height


def _first(attrs: dict[str, list], name: str, default: Any = None) -> Any:
    values = attrs.get(name)
    return values[0] if values else default


def _strings(attrs: dict[str, list], name: str) -> list[str]:
    return [ipp._text(v) for v in attrs.get(name, []) if v is not None]


def _resolutions(attrs: dict[str, list], name: str) -> list[dict[str, int]]:
    out = []
    for value in attrs.get(name, []):
        if isinstance(value, Resolution):
            x, y = value.dpi
            if x > 0 and y > 0 and {"x": x, "y": y} not in out:
                out.append({"x": x, "y": y})
    return out


def _media_database(attrs: dict[str, list]) -> list[dict]:
    """Fixed sizes and margins from ``media-col-database`` (ranges are skipped)."""
    out = []
    for col in attrs.get("media-col-database", []):
        if not isinstance(col, dict):
            continue
        size = _first(col, "media-size")
        if not isinstance(size, dict):
            continue
        x, y = _first(size, "x-dimension"), _first(size, "y-dimension")
        if isinstance(x, IntRange) or isinstance(y, IntRange):
            continue
        if not isinstance(x, int) or not isinstance(y, int):
            continue
        margins = {}
        for side in ("top", "right", "bottom", "left"):
            value = _first(col, f"media-{side}-margin")
            if isinstance(value, int) and not isinstance(value, bool):
                margins[side] = value
        out.append({"x": x, "y": y, "margins": margins if len(margins) == 4 else None})
    return out


def _length_range(attrs: dict[str, list]) -> dict | None:
    """The range of lengths the printer takes on continuous media, or None.

    A printer that prints custom lengths lists a size whose ``y-dimension``
    is a range. ``{"min": .., "max": .., "widths": .., "margins": ..}`` in
    hundredths of a millimetre; ``widths`` is the ``(least, greatest)`` width
    of a custom size, or None when any width is taken, and the margins are
    those of a custom size, when given.
    """
    for name in ("media-col-database", "media-size-supported"):
        for col in attrs.get(name, []):
            if not isinstance(col, dict):
                continue
            size = _first(col, "media-size") if name == "media-col-database" else col
            y = _first(size, "y-dimension") if isinstance(size, dict) else None
            if not isinstance(y, IntRange) or not 0 < y.lower < y.upper:
                continue
            margins = {}
            for side in ("top", "right", "bottom", "left"):
                value = _first(col, f"media-{side}-margin")
                if isinstance(value, int) and not isinstance(value, bool):
                    margins[side] = value
            x = _first(size, "x-dimension")
            return {
                "min": y.lower,
                "max": y.upper,
                "widths": (x.lower, x.upper) if isinstance(x, IntRange) else None,
                "margins": margins if len(margins) == 4 else None,
            }
    return None


#: A fixed size at least this long (hundredths of a millimetre) is a roll, not a label.
ROLL_LENGTH = 100_000


def _is_roll(width: int, height: int, lengths: dict | None) -> bool:
    """Whether a fixed size is a continuous roll that labels are cut from (DESIGN.md D14).

    The printer must take custom lengths at this width, and the size must be
    as long as the longest custom length or at least a metre long: drivers
    list a roll at its nominal length, which need not be the range's end.
    """
    if lengths is None:
        return False
    widths = lengths["widths"]
    if widths and not widths[0] - _DATABASE_TOLERANCE <= width <= widths[1] + _DATABASE_TOLERANCE:
        return False
    return height >= ROLL_LENGTH or abs(height - lengths["max"]) <= _DATABASE_TOLERANCE


def custom_media_keyword(width: int, height: int) -> str:
    """The PWG self-describing name of a custom size, in hundredths of a millimetre."""
    size = f"{width / 100:.2f}".rstrip("0").rstrip(".") + "x"
    size += f"{height / 100:.2f}".rstrip("0").rstrip(".") + "mm"
    return f"custom_{size}_{size}"


def _mm(hundredths: int) -> float:
    return round(hundredths / 100.0, 2)


def _size_name(width: int, height: int) -> str:
    return f"{width / 100:.1f} × {height / 100:.1f} mm"


def parse_capabilities(attrs: dict[str, list], catalog: Catalog) -> dict:
    """Reduce Get-Printer-Attributes output to what the API and print path need."""
    make_and_model = ipp._text(_first(attrs, "printer-make-and-model", ""))
    resolutions = _resolutions(attrs, "printer-resolution-supported")
    default = _resolutions(attrs, "printer-resolution-default")
    raster_resolutions = _resolutions(attrs, "pwg-raster-document-resolution-supported")
    resolution_default = (
        default[0]
        if default
        else (resolutions[0] if resolutions else (raster_resolutions or [None])[0])
    )
    if resolution_default and not resolutions:
        resolutions = [resolution_default]

    database = _media_database(attrs)
    lengths = _length_range(attrs)
    media = []
    seen = set()
    for keyword in _strings(attrs, "media-supported"):
        size = parse_media_keyword(keyword)
        if size is None or keyword in seen:
            continue
        seen.add(keyword)
        width, height = size
        margins = None
        nearest = None
        for row in database:
            distance = max(abs(row["x"] - width), abs(row["y"] - height))
            if distance > _DATABASE_TOLERANCE:
                continue
            # Prefer the closest size, then the larger margins (not borderless).
            rank = (distance, -sum((row["margins"] or {}).values()))
            if nearest is None or rank < nearest[0]:
                nearest = (rank, row)
        if nearest is not None:
            row = nearest[1]
            width, height = row["x"], row["y"]
            if row["margins"]:
                margins = {side: _mm(value) for side, value in row["margins"].items()}
        # A roll at its nominal full length is not a label (D14). A label on
        # it is sent as a custom size, with a custom size's margins at its
        # ends, and can be no longer than a custom size may be.
        continuous = _is_roll(width, height, lengths)
        if continuous:
            height = min(height, lengths["max"])
        if continuous and margins and lengths["margins"]:
            margins["top"] = _mm(lengths["margins"]["top"])
            margins["bottom"] = _mm(lengths["margins"]["bottom"])
        matches = [] if continuous else catalog.match(width / 100, height / 100, make_and_model)
        item = {
            "keyword": keyword,
            "width_mm": _mm(width),
            "height_mm": _mm(height),
            "name": matches[0]["label"] if matches else _size_name(width, height),
            "stock": matches[0]["id"] if matches else None,
            "stock_also": [entry["id"] for entry in matches[1:]],
            "margins_mm": margins,
            "width_px": None,
            "height_px": None,
            "continuous": continuous,
            #: The shortest label a continuous roll takes; None for a fixed size.
            "min_height_mm": _mm(lengths["min"]) if continuous else None,
        }
        if continuous:
            item["name"] = f"{width / 100:.1f} mm continuous"
        if resolution_default:
            item["width_px"] = round(width / 2540 * resolution_default["x"])
            item["height_px"] = round(height / 2540 * resolution_default["y"])
        media.append(item)

    copies = _first(attrs, "copies-supported")
    state = _first(attrs, "printer-state")
    return {
        "make_and_model": make_and_model,
        "state": {3: "idle", 4: "printing", 5: "stopped"}.get(state, "unknown"),
        "state_reasons": _strings(attrs, "printer-state-reasons"),
        "state_message": ipp._text(_first(attrs, "printer-state-message", "")),
        "accepting_jobs": bool(_first(attrs, "printer-is-accepting-jobs", True)),
        "formats": _strings(attrs, "document-format-supported"),
        "raster_types": _strings(attrs, "pwg-raster-document-type-supported"),
        "raster_resolutions": raster_resolutions,
        "resolutions": resolutions,
        "resolution_default": resolution_default,
        "dpi": resolution_default["x"] if resolution_default else None,
        "media": media,
        "media_default": ipp._text(_first(attrs, "media-default")) or None,
        "copies_max": copies.upper if isinstance(copies, IntRange) else None,
        "print_scaling": _strings(attrs, "print-scaling-supported"),
        #: From the queue's PPD (peelprint/ppd.py), filled in by refresh().
        "driver_options": [],
    }


def choose_format(setting: str, formats: list[str], printer_name: str = "the printer") -> str:
    """Pick ``pdf`` or ``pwg-raster`` for a printer (DESIGN.md, D5).

    ``auto`` prefers PDF when the printer advertises it and falls back to PWG
    raster.  A forced format the printer does not advertise is refused.
    """
    has = {name: mime in formats for name, mime in FORMAT_MIME.items()}
    listed = ", ".join(formats) if formats else "nothing"
    if setting == "auto":
        if has["pdf"]:
            return "pdf"
        if has["pwg-raster"]:
            return "pwg-raster"
        raise PrintRequestError(
            "format_not_supported",
            f"{printer_name} advertises neither {MIME_PDF} nor {MIME_PWG} "
            f"(document-format-supported: {listed})",
        )
    if setting not in FORMAT_MIME:
        raise PrintRequestError("format_invalid", "format must be 'auto', 'pdf' or 'pwg-raster'")
    if not has[setting]:
        raise PrintRequestError(
            "format_not_supported",
            f"format is set to '{setting}' but {printer_name} does not advertise "
            f"{FORMAT_MIME[setting]} (document-format-supported: {listed})",
        )
    return setting


def option_value(value: str | int | bool) -> Value:
    """The IPP value for an extra vendor option (``lp -o Name=Value``)."""
    if isinstance(value, bool):
        return Value.boolean(value)
    if isinstance(value, int):
        return Value.integer(value)
    if _KEYWORD_RE.fullmatch(value):
        return Value.keyword(value)
    return Value.name(value)


def normalise_dpi(value: Any) -> dict[str, int] | None:
    """Accept ``300``, ``[300, 600]`` or ``{"x": 300, "y": 600}``; None if absent."""
    if value is None:
        return None
    if isinstance(value, dict):
        pair = (value.get("x"), value.get("y"))
    elif isinstance(value, list | tuple) and len(value) == 2:
        pair = tuple(value)
    else:
        pair = (value, value)
    for number in pair:
        if isinstance(number, bool) or not isinstance(number, int) or not 1 <= number <= 9600:
            raise PrintRequestError(
                "dpi_invalid", 'dpi must be an integer, [x, y] or {"x": .., "y": ..}'
            )
    return {"x": pair[0], "y": pair[1]}


# ---------------------------------------------------------------------------
# Registry
# ---------------------------------------------------------------------------


@dataclass
class PrinterEntry:
    id: str
    name: str
    uri: str
    tls_verify: bool
    source: str  # "config" or "settings"
    file_settings: dict[str, Any] = field(default_factory=dict)


@dataclass
class _Cache:
    capabilities: dict | None = None
    error: str | None = None
    fetched_at: float | None = None  # last successful fetch (wall clock)
    attempted_at: float | None = None  # last attempt (monotonic)
    lock: threading.Lock = field(default_factory=threading.Lock)
    refreshing: bool = False


def _iso(timestamp: float | None) -> str | None:
    if timestamp is None:
        return None
    return datetime.fromtimestamp(timestamp, UTC).isoformat(timespec="seconds")


class PrinterRegistry:
    """Configured printers and what is known about them. Thread-safe."""

    def __init__(self, config: Config, store: Store, catalog: Catalog) -> None:
        self.config = config
        self.store = store
        self.catalog = catalog
        self._lock = threading.Lock()
        self._caches: dict[str, _Cache] = {}

    # -- printers ----------------------------------------------------------

    def entries(self) -> list[PrinterEntry]:
        """Printers from the config file, then those added in the UI."""
        out = [
            PrinterEntry(p.id, p.name, p.uri, p.tls_verify, "config", dict(p.settings))
            for p in self.config.printers
        ]
        taken = {entry.id for entry in out}
        for added in self.store.read_settings()["added_printers"]:
            try:
                printer_id, name, uri = validate_printer_identity(
                    added.get("id"), added.get("name"), added.get("uri")
                )
            except (ValueError, AttributeError) as exc:
                log.warning("ignoring an invalid printer in settings.json: %s", exc)
                continue
            if printer_id in taken:
                continue
            taken.add(printer_id)
            tls_verify = added.get("tls_verify", True) is not False
            out.append(PrinterEntry(printer_id, name, uri, tls_verify, "settings"))
        return out

    def get(self, printer_id: str) -> PrinterEntry:
        for entry in self.entries():
            if entry.id == printer_id:
                return entry
        raise UnknownPrinter(printer_id)

    def add_refusal(self, added: list | None = None) -> tuple[str, str] | None:
        """Why a printer may not be added through the API now, as ``(code, message)``.

        Governed by ``allow_ui_printers``: ``True`` always allows it, ``False``
        never does, and ``"first-run"`` (the default) allows it only while no
        printer is configured at all, in ``config.toml`` or in the UI.  Adding
        a printer makes the server connect to an address of the caller's
        choosing, so it is not left open on a server that is already set up.
        """
        policy = self.config.allow_ui_printers
        if added is None:
            added = self.store.read_settings()["added_printers"]
        if policy is False:
            return (
                "printers_locked",
                "adding printers in the web interface is turned off "
                "(allow_ui_printers = false); add a [[printer]] to config.toml",
            )
        if policy is not True and (self.config.printers or added):
            return (
                "printers_locked",
                "a printer is already configured, so more can only be added in config.toml "
                "(or set allow_ui_printers = true)",
            )
        if len(added) >= MAX_UI_PRINTERS:
            return (
                "printer_limit",
                f"at most {MAX_UI_PRINTERS} printers can be added in the web interface; "
                "add more as [[printer]] tables in config.toml",
            )
        return None

    def add_printer(
        self, printer_id: Any, name: Any, uri: Any, tls_verify: bool = True
    ) -> PrinterEntry:
        """Add a printer to ``settings.json`` (the first-run setup card).

        Only ``ipp://`` and ``ipps://`` URIs are accepted here; ``http://`` and
        ``https://`` remain available in ``config.toml``.
        """
        printer_id, name, uri = validate_printer_identity(printer_id, name, uri)
        if urlsplit(uri).scheme.lower() not in ("ipp", "ipps"):
            raise ValueError("printer URI must start with ipp:// or ipps://")
        refusal = self.add_refusal()
        if refusal is not None:
            raise PrintRequestError(*refusal)
        if any(entry.id == printer_id for entry in self.entries()):
            raise PrintRequestError("printer_exists", f"a printer with id {printer_id!r} exists")

        def mutate(data: dict) -> None:
            # Checked again under the settings lock, so two requests racing
            # each other cannot both pass.
            refusal = self.add_refusal(data["added_printers"])
            if refusal is not None:
                raise PrintRequestError(*refusal)
            if any(p.get("id") == printer_id for p in data["added_printers"]):
                raise PrintRequestError(
                    "printer_exists", f"a printer with id {printer_id!r} exists"
                )
            data["added_printers"].append(
                {"id": printer_id, "name": name, "uri": uri, "tls_verify": bool(tls_verify)}
            )

        self.store.update_settings(mutate)
        return self.get(printer_id)

    def remove_printer(self, printer_id: str) -> None:
        """Remove a printer that was added in the UI, with its settings."""
        entry = self.get(printer_id)
        if entry.source != "settings":
            raise PrintRequestError(
                "printer_in_config",
                f"printer {printer_id!r} is defined in config.toml and cannot be removed here",
            )

        def mutate(data: dict) -> None:
            data["added_printers"] = [
                p for p in data["added_printers"] if p.get("id") != printer_id
            ]
            data["printers"].pop(printer_id, None)

        self.store.update_settings(mutate)
        with self._lock:
            self._caches.pop(printer_id, None)

    # -- settings ----------------------------------------------------------

    def settings(self, entry: PrinterEntry) -> dict[str, Any]:
        """Effective settings: defaults, then config.toml, then settings.json."""
        merged = dict(PRINTER_SETTING_DEFAULTS)
        merged["options"] = {}
        merged["favorite_media"] = []
        layers = [entry.file_settings, self.store.read_settings()["printers"].get(entry.id, {})]
        for layer in layers:
            if not isinstance(layer, dict):
                continue
            try:
                layer = validate_printer_settings(
                    {k: v for k, v in layer.items() if k in PRINTER_SETTING_DEFAULTS}
                )
            except ValueError as exc:
                log.warning("ignoring invalid stored settings for %s: %s", entry.id, exc)
                continue
            for key, value in layer.items():
                if value is not None:
                    merged[key] = value
        return merged

    def update_settings(self, printer_id: str, patch: dict) -> dict[str, Any]:
        """Apply a partial settings update; ``None`` reverts a key to its default."""
        entry = self.get(printer_id)
        clean = validate_printer_settings(patch)

        def mutate(data: dict) -> None:
            stored = data["printers"].setdefault(printer_id, {})
            for key, value in clean.items():
                if value is None:
                    stored.pop(key, None)
                else:
                    stored[key] = value
            if not stored:
                del data["printers"][printer_id]

        self.store.update_settings(mutate)
        return self.settings(entry)

    # -- capabilities ------------------------------------------------------

    def client(self, entry: PrinterEntry) -> IppClient:
        return IppClient(
            entry.uri,
            timeout=self.config.ipp_timeout,
            user=self.config.ipp_user,
            tls_verify=entry.tls_verify,
        )

    def _cache(self, printer_id: str) -> _Cache:
        with self._lock:
            return self._caches.setdefault(printer_id, _Cache())

    def refresh(self, printer_id: str) -> dict | None:
        """Query the printer now. Returns its capabilities, or None if unreachable."""
        entry = self.get(printer_id)
        cache = self._cache(printer_id)
        with cache.lock:
            try:
                client = self.client(entry)
                attrs = client.get_printer_attributes()
                capabilities = parse_capabilities(attrs, self.catalog)
                ppd_data = client.get_ppd(ppd.MAX_PPD_BYTES)
                capabilities["driver_options"] = ppd.parse_options(ppd_data) if ppd_data else []
            except (IppError, ValueError) as exc:
                # The detail stays in the log: it can hold whatever answered
                # at that address. Clients get a fixed category.
                cache.error = public_error(exc)
                cache.attempted_at = time.monotonic()
                log.warning("printer %s (%s): %s", printer_id, entry.uri, exc)
                return None
            cache.capabilities = capabilities
            cache.error = None
            cache.fetched_at = time.time()
            cache.attempted_at = time.monotonic()
            return capabilities

    def refresh_in_background(self, printer_id: str) -> threading.Thread | None:
        """Start a refresh unless one is already running for this printer."""
        cache = self._cache(printer_id)
        with self._lock:
            if cache.refreshing:
                return None
            cache.refreshing = True

        def run() -> None:
            try:
                self.refresh(printer_id)
            except UnknownPrinter:
                pass
            except Exception:  # a background thread must not die silently
                log.exception("refreshing printer %s failed", printer_id)
            finally:
                cache.refreshing = False

        thread = threading.Thread(target=run, name=f"refresh-{printer_id}", daemon=True)
        thread.start()
        return thread

    def ensure_fresh(self, wait: float = 3.0) -> None:
        """Refresh stale printers in the background.

        Printers that have never been queried are waited for (up to ``wait``
        seconds in total) so the first page load shows real data.
        """
        pending = []
        now = time.monotonic()
        for entry in self.entries():
            cache = self._cache(entry.id)
            if cache.attempted_at is None:
                thread = self.refresh_in_background(entry.id)
                pending.append((cache, thread))
            elif now - cache.attempted_at > CACHE_SECONDS:
                self.refresh_in_background(entry.id)
        deadline = time.monotonic() + wait
        for cache, thread in pending:
            while cache.attempted_at is None and time.monotonic() < deadline:
                if thread is not None:
                    thread.join(0.05)
                else:
                    time.sleep(0.05)

    def capabilities(self, printer_id: str) -> dict:
        """Cached capabilities, querying the printer if there are none yet."""
        cache = self._cache(printer_id)
        if cache.capabilities is None:
            self.refresh(printer_id)
        if cache.capabilities is None:
            raise PrinterUnavailable(cache.error or "the printer has not answered yet")
        return cache.capabilities

    def resolve_default_media(self, settings: dict, capabilities: dict | None) -> str | None:
        """The media keyword to preselect.

        ``default_media`` may be a media keyword or a stock id (as in the
        sample config); failing that, the printer's own ``media-default``.
        """
        if not capabilities:
            return None
        media = capabilities["media"]
        wanted = settings.get("default_media")
        if wanted:
            for item in media:
                if item["keyword"] == wanted:
                    return item["keyword"]
            for item in media:
                if item["stock"] == wanted:
                    return item["keyword"]
            for item in media:
                if wanted in item["stock_also"]:
                    return item["keyword"]
        keywords = [item["keyword"] for item in media]
        if capabilities["media_default"] in keywords:
            return capabilities["media_default"]
        return keywords[0] if keywords else None

    def describe(self, entry: PrinterEntry) -> dict:
        """The printer object served by ``GET /api/printers``."""
        cache = self._cache(entry.id)
        capabilities = cache.capabilities
        settings = self.settings(entry)
        resolved: dict[str, Any] = {
            "format": None,
            "format_error": None,
            "raster_type": None,
            "media": None,
        }
        public = None
        if capabilities:
            try:
                resolved["format"] = choose_format(
                    settings["format"], capabilities["formats"], entry.name
                )
            except PrintRequestError as exc:
                resolved["format_error"] = str(exc)
            if resolved["format"] == "pwg-raster":
                resolved["raster_type"] = self._raster_type(capabilities)
            resolved["media"] = self.resolve_default_media(settings, capabilities)
            public = {
                key: capabilities[key]
                for key in (
                    "make_and_model",
                    "formats",
                    "raster_types",
                    "raster_resolutions",
                    "resolutions",
                    "resolution_default",
                    "dpi",
                    "media",
                    "media_default",
                    "print_scaling",
                    "driver_options",
                )
            }
            public["copies_max"] = self._copies_max(capabilities)
        if cache.error is not None:
            state = "offline"
        elif capabilities:
            state = capabilities["state"]
        else:
            state = "unknown"
        return {
            "id": entry.id,
            "name": entry.name,
            "uri": entry.uri,
            "source": entry.source,
            "state": state,
            "state_reasons": capabilities["state_reasons"] if capabilities else [],
            "state_message": capabilities["state_message"] if capabilities else "",
            "accepting_jobs": capabilities["accepting_jobs"] if capabilities else None,
            "error": cache.error,
            "fetched_at": _iso(cache.fetched_at),
            "settings": settings,
            "resolved": resolved,
            "capabilities": public,
        }

    def _copies_max(self, capabilities: dict) -> int:
        limit = self.config.max_copies
        if capabilities.get("copies_max"):
            limit = min(limit, capabilities["copies_max"])
        return max(1, limit)

    @staticmethod
    def _raster_type(capabilities: dict) -> str:
        return "black_1" if "black_1" in capabilities["raster_types"] else "sgray_8"

    # -- printing ----------------------------------------------------------

    def submit(
        self,
        printer_id: str,
        bitmap: bytes | list[bytes],
        width_px: int,
        height_px: int,
        encoding: str,
        *,
        media: str | None,
        copies: int = 1,
        job_name: str = "PeelPrint label",
        dpi: Any = None,
        format_override: str | None = None,
    ) -> dict:
        """Wrap page-orientation bitmaps in a document and send it as one Print-Job.

        ``bitmap`` is one bitmap, or a list of them of the same size: each is a
        page of the job, so a label printer feeds them without stopping.
        """
        pages = [bitmap] if isinstance(bitmap, (bytes, bytearray, memoryview)) else list(bitmap)
        if not pages:
            raise PrintRequestError("bitmap_invalid", "a print job needs at least one page")
        entry = self.get(printer_id)
        capabilities = self.capabilities(printer_id)
        settings = self.settings(entry)

        if media is None:
            media = self.resolve_default_media(settings, capabilities)
        item = find_media(capabilities, media)
        if item is None:
            raise PrintRequestError(
                "media_unknown", f"{entry.name} does not advertise the media {media!r}"
            )

        resolution = normalise_dpi(dpi) or capabilities["resolution_default"]
        if resolution is None:
            raise PrintRequestError(
                "dpi_required",
                f"{entry.name} does not report a resolution; pass 'dpi' in the request",
            )
        if capabilities["resolutions"] and resolution not in capabilities["resolutions"]:
            supported = ", ".join(_dpi_text(r) for r in capabilities["resolutions"])
            raise PrintRequestError(
                "resolution_not_supported",
                f"{entry.name} does not support {_dpi_text(resolution)} (supported: {supported})",
            )

        if isinstance(copies, bool) or not isinstance(copies, int) or copies < 1:
            raise PrintRequestError("copies_invalid", "copies must be a positive integer")
        copies_max = self._copies_max(capabilities)
        if copies > copies_max:
            raise PrintRequestError(
                "copies_invalid", f"copies must be at most {copies_max} for this printer"
            )

        for page in pages:
            _check_bitmap(page, width_px, height_px, encoding)
        _check_size(item, width_px, height_px, resolution)
        if item["continuous"]:
            # A label on a continuous roll is as long as its bitmap: the
            # printer is told a custom size of that length, never the roll's.
            length = round(height_px / resolution["y"] * 2540)
            item = {
                **item,
                "height_mm": _mm(length),
                "keyword": custom_media_keyword(round(item["width_mm"] * 100), length),
            }
        requested = {"copies": copies, "pages": len(pages)}

        # A blank first page, so a printer that feeds tape before a job's
        # first label marks where that label starts (DESIGN.md D13). The
        # copies become pages, or the printer would repeat the blank page
        # with every copy.
        lead_in = settings["lead_in_page"]
        if lead_in:
            if len(pages) * copies > MAX_JOB_PAGES:
                raise PrintRequestError(
                    "copies_invalid",
                    f"with the lead-in page on, a job may hold at most {MAX_JOB_PAGES} labels, "
                    "copies included",
                )
            pages = [blank_page(width_px, height_px, encoding)] + pages * copies
            copies = 1

        fmt = choose_format(format_override or settings["format"], capabilities["formats"],
                            entry.name)
        raster_type = None
        if fmt == "pdf":
            document = pdf.write_pdf_pages(
                pages, width_px, height_px, encoding, dpi_x=resolution["x"], dpi_y=resolution["y"]
            )
        else:
            allowed = capabilities["raster_resolutions"]
            if allowed and resolution not in allowed:
                supported = ", ".join(_dpi_text(r) for r in allowed)
                raise PrintRequestError(
                    "resolution_not_supported",
                    f"{entry.name} accepts PWG raster only at {supported}, "
                    f"not {_dpi_text(resolution)}",
                )
            raster_type = self._raster_type(capabilities)
            document = pwgraster.write_pwg_pages(
                pages,
                width_px,
                height_px,
                encoding,
                dpi_x=resolution["x"],
                dpi_y=resolution["y"],
                raster_type=raster_type,
                page_size_name=item["keyword"],
            )

        attributes = self._job_attributes(
            settings, capabilities, item, fmt, copies, resolution
        )
        try:
            result = self.client(entry).print_job(
                document, FORMAT_MIME[fmt], job_name, attributes
            )
        except IppStatusError as exc:
            log.warning("printer %s refused a job: %s", printer_id, exc)
            raise PrinterUnavailable(
                f"{entry.name} refused the job: {public_error(exc)}", code="printer_refused"
            ) from exc
        except IppError as exc:
            log.warning("printer %s: %s", printer_id, exc)
            raise PrinterUnavailable(public_error(exc)) from exc

        log.info(
            "printed job %s on %s: %s, %d page(s) of %dx%d px, %s, copies=%d%s",
            result.job_id, printer_id, fmt, len(pages), width_px, height_px, media, copies,
            ", with a lead-in page" if lead_in else "",
        )
        return {
            "job_id": result.job_id,
            "job_uri": result.job_uri,
            "job_state": result.job_state,
            "job_state_reasons": result.job_state_reasons,
            "ipp_status": result.status,
            "unsupported_attributes": result.unsupported,
            "printer": printer_id,
            "format": fmt,
            "document_format": FORMAT_MIME[fmt],
            "raster_type": raster_type,
            "document_bytes": len(document),
            "media": media,
            # What the printer was told: on a continuous roll, a custom size
            # of the label's own length.
            "media_sent": item["keyword"],
            # As asked for; with a lead-in page the job holds one more page,
            # and the copies are sent as pages.
            **requested,
            "lead_in_page": lead_in,
            "dpi": resolution,
            "width_px": width_px,
            "height_px": height_px,
            "job_name": job_name,
        }

    def _job_attributes(
        self,
        settings: dict,
        capabilities: dict,
        media_item: dict,
        fmt: str,
        copies: int,
        resolution: dict[str, int],
    ) -> list[Attribute]:
        attributes = []
        if settings["media_mode"] == "media-col":
            size = Value.collection(
                {
                    "x-dimension": Value.integer(round(media_item["width_mm"] * 100)),
                    "y-dimension": Value.integer(round(media_item["height_mm"] * 100)),
                }
            )
            attributes.append(Attribute("media-col", Value.collection({"media-size": size})))
        else:
            attributes.append(Attribute("media", Value.keyword(media_item["keyword"])))
        # Scaling is meaningless for a raster the printer cannot rescale, so it
        # is sent with PWG raster only to printers that list the attribute.
        if fmt == "pdf" or "none" in capabilities["print_scaling"]:
            attributes.append(Attribute("print-scaling", Value.keyword("none")))
        attributes.append(Attribute("copies", Value.integer(copies)))
        if len(capabilities["resolutions"]) > 1:
            attributes.append(
                Attribute("printer-resolution", Value.resolution(resolution["x"], resolution["y"]))
            )
        for name, value in settings["options"].items():
            attributes.append(Attribute(name, option_value(value)))
        return attributes

    # -- jobs --------------------------------------------------------------

    def jobs(self, printer_id: str, which: str = "all", limit: int = 50) -> list[dict]:
        """Active jobs, plus recently completed ones unless ``which`` is ``active``."""
        client = self.client(self.get(printer_id))
        try:
            jobs = client.get_jobs("not-completed")
            if which != "active":
                # No IPP ``limit`` here: servers apply it oldest-first, which
                # would hide exactly the recent jobs this list is for.
                jobs += client.get_jobs("completed")
        except IppError as exc:
            log.warning("printer %s: listing jobs failed: %s", printer_id, exc)
            raise PrinterUnavailable(public_error(exc)) from exc
        unique = {job["id"]: job for job in jobs if isinstance(job["id"], int)}
        ordered = sorted(unique.values(), key=lambda job: job["id"], reverse=True)
        active = [job for job in ordered if job["state"] in ACTIVE_JOB_STATES]
        finished = [job for job in ordered if job["state"] not in ACTIVE_JOB_STATES]
        for job in ordered:
            job["active"] = job["state"] in ACTIVE_JOB_STATES
        return (active + finished)[: max(limit, len(active))]

    def cancel_job(self, printer_id: str, job_id: int) -> None:
        client = self.client(self.get(printer_id))
        try:
            client.cancel_job(job_id)
        except IppStatusError as exc:
            if exc.status == ipp.STATUS_NOT_FOUND:
                raise PrintRequestError(
                    "job_not_found", f"no job {job_id} on this printer"
                ) from exc
            if exc.status == ipp.STATUS_NOT_POSSIBLE:
                raise PrintRequestError(
                    "job_not_cancelable",
                    f"job {job_id} can no longer be cancelled; it has already finished",
                ) from exc
            log.warning("printer %s refused to cancel job %s: %s", printer_id, job_id, exc)
            raise PrinterUnavailable(
                f"the printer refused to cancel job {job_id}: {public_error(exc)}",
                code="printer_refused",
            ) from exc
        except IppError as exc:
            log.warning("printer %s: cancelling job %s failed: %s", printer_id, job_id, exc)
            raise PrinterUnavailable(public_error(exc)) from exc


ACTIVE_JOB_STATES = ("pending", "held", "processing", "stopped")


def _dpi_text(resolution: dict[str, int]) -> str:
    if resolution["x"] == resolution["y"]:
        return f"{resolution['x']} dpi"
    return f"{resolution['x']}x{resolution['y']} dpi"


def blank_page(width_px: int, height_px: int, encoding: str) -> bytes:
    """A page with nothing printed on it, in ``encoding``."""
    size = pdf.bitmap_size(width_px, height_px, encoding)
    return bytes(size) if encoding == "1bit" else b"\xff" * size


def _check_bitmap(bitmap: bytes, width_px: Any, height_px: Any, encoding: Any) -> None:
    for label, value in (("width_px", width_px), ("height_px", height_px)):
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_BITMAP_PX:
            raise PrintRequestError(
                "bitmap_invalid", f"{label} must be an integer from 1 to {MAX_BITMAP_PX}"
            )
    if encoding not in pdf.ENCODINGS:
        raise PrintRequestError("bitmap_invalid", "encoding must be '1bit' or 'gray8'")
    expected = pdf.bitmap_size(width_px, height_px, encoding)
    if len(bitmap) != expected:
        raise PrintRequestError(
            "bitmap_invalid",
            f"bitmap is {len(bitmap)} bytes but a {width_px}x{height_px} {encoding} bitmap "
            f"is {expected} bytes",
        )


def _check_size(media_item: dict, width_px: int, height_px: int, resolution: dict) -> None:
    """Refuse a bitmap that does not fit the media at this resolution.

    The usual cause is a bitmap that was not rotated into page orientation,
    which would otherwise print clipped or scaled. On a continuous roll the
    width must fit, and the length may be anything the printer takes.
    """
    want_w = media_item["width_mm"] / 25.4 * resolution["x"]
    want_h = media_item["height_mm"] / 25.4 * resolution["y"]
    slack_w = max(2.0, resolution["x"] / 25.4)  # one millimetre, at least two pixels
    slack_h = max(2.0, resolution["y"] / 25.4)
    if media_item["continuous"]:
        least = media_item["min_height_mm"] / 25.4 * resolution["y"]
        if abs(width_px - want_w) > slack_w:
            raise PrintRequestError(
                "bitmap_size_mismatch",
                f"bitmap is {width_px} px wide but the continuous media "
                f"{media_item['keyword']!r} is {round(want_w)} px wide at "
                f"{_dpi_text(resolution)}. It must be in page orientation, with its length "
                "along the feed (see feed_rotation).",
            )
        if not least - slack_h <= height_px <= want_h + slack_h:
            raise PrintRequestError(
                "bitmap_size_mismatch",
                f"a label on {media_item['keyword']!r} must be from "
                f"{media_item['min_height_mm']} to {media_item['height_mm']} mm long, not "
                f"{height_px / resolution['y'] * 25.4:.1f} mm",
            )
        return
    if abs(width_px - want_w) <= slack_w and abs(height_px - want_h) <= slack_h:
        return
    hint = ""
    if abs(height_px - want_w) <= slack_w and abs(width_px - want_h) <= slack_h:
        hint = " The bitmap looks rotated: it must be in page orientation (see feed_rotation)."
    raise PrintRequestError(
        "bitmap_size_mismatch",
        f"bitmap is {width_px}x{height_px} px but media {media_item['keyword']!r} is "
        f"{round(want_w)}x{round(want_h)} px at {_dpi_text(resolution)}.{hint}",
    )
