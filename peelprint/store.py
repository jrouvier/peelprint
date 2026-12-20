"""Plain-file storage: templates, assets, print history and UI settings.

Layout under the data directory (DESIGN.md, D7)::

    templates/<slug>.json    one template per file, human-readable
    assets/<sha256>.<ext>    uploaded images, content-addressed
    settings.json            settings changed in the UI
    history.jsonl            the last N print jobs, one JSON object per line
    queue.json               the shared print queue (labels waiting to print)
    loaded_media.json        the label size each printer printed on last

Every write goes to a temporary file in the same directory and is then renamed
over the target, so a crash or a full disk never leaves a half-written file.
No user input reaches a filesystem path without passing :func:`validate_slug`
or :func:`validate_asset_hash` first.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import math
import os
import re
import tempfile
import threading
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

__all__ = [
    "MAX_ASSET_BYTES",
    "NotFound",
    "PreconditionFailed",
    "SettingsCorrupt",
    "Store",
    "ValidationError",
    "atomic_write",
    "sniff_image",
    "strict_dumps",
    "strict_loads",
    "validate_asset_hash",
    "validate_queue_item",
    "validate_slug",
    "validate_template",
]

log = logging.getLogger(__name__)

TEMPLATE_VERSION = 1
MAX_ASSET_BYTES = 5 * 1024 * 1024
MAX_OBJECTS = 1000
MAX_VARIABLES = 200

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
VARIABLE_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
QUEUE_ID_RE = re.compile(r"^[0-9a-f]{32}$")

#: The print queue holds at most this many labels ...
MAX_QUEUE_ITEMS = 500
#: ... and at most this much JSON in all (each item is a template snapshot).
MAX_QUEUE_BYTES = 16 * 1024 * 1024
MAX_QUEUE_COPIES = 999
#: Keys a queue item may carry when it is added; the server sets ``id`` and ``added``.
QUEUE_ITEM_KEYS = frozenset({"template", "slug", "name", "vars", "copies", "n", "source"})

#: Asset file extension -> MIME type of the upload.
ASSET_TYPES = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "svg": "image/svg+xml",
}

OBJECT_TYPES = ("text", "barcode", "qr", "image", "icon", "rect", "line", "ellipse")

#: Longest path data of an icon object, and the characters SVG path data is made of.
MAX_ICON_PATH = 20_000
_ICON_PATH_RE = re.compile(r"[MLHVCSQTAZmlhvcsqtaz0-9eE.,+\-\s]+")

#: How much of an upload is examined to decide whether it is an SVG document.
_SVG_SNIFF_BYTES = 65_536


class ValidationError(ValueError):
    """User-supplied data failed validation; the message is safe to show."""


class NotFound(KeyError):
    """The requested template or asset does not exist."""


class PreconditionFailed(Exception):
    """An ``If-Match`` or ``If-None-Match`` condition on a template did not hold."""

    def __init__(self, slug: str, current_etag: str | None) -> None:
        super().__init__(slug)
        self.slug = slug
        #: The ETag of the stored template, or None if there is none.
        self.current_etag = current_etag


class QueueFull(Exception):
    """Adding these items would take the queue past one of its limits."""


class SettingsCorrupt(Exception):
    """``settings.json`` exists but cannot be used, so it must not be rewritten."""

    def __init__(self, path: Path, reason: str) -> None:
        super().__init__(
            f"{path} exists but cannot be read ({reason}); settings were not saved. "
            "Repair or remove that file, then try again."
        )
        self.path = path
        self.reason = reason


# ---------------------------------------------------------------------------
# Strict JSON
# ---------------------------------------------------------------------------


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not valid JSON")


def _finite_float(text: str) -> float:
    value = float(text)
    if not math.isfinite(value):
        raise ValueError(f"number {text[:40]} is out of range")
    return value


def strict_loads(data: str | bytes | bytearray) -> Any:
    """Parse JSON, refusing what RFC 8259 forbids but Python accepts.

    ``NaN``, ``Infinity`` and numbers that overflow to infinity (``1e999``)
    raise :class:`ValueError`: once stored they would be written back as text
    that no browser can parse.
    """
    if isinstance(data, bytes | bytearray):
        data = bytes(data).decode("utf-8-sig")
    return json.loads(data, parse_constant=_reject_constant, parse_float=_finite_float)


def strict_dumps(data: Any, **kwargs: Any) -> str:
    """Serialise to JSON any standard parser accepts (no ``NaN`` or ``Infinity``)."""
    kwargs.setdefault("ensure_ascii", False)
    return json.dumps(data, allow_nan=False, **kwargs)


def validate_slug(slug: Any) -> str:
    """Return ``slug`` if it is a valid template slug, else raise."""
    if not isinstance(slug, str) or not SLUG_RE.fullmatch(slug):
        raise ValidationError(
            "template slug must be 1 to 64 characters of a-z, 0-9 or '-', "
            "and must not start with '-'"
        )
    return slug


def validate_asset_hash(value: Any) -> str:
    """Return ``value`` if it is a lower-case hex SHA-256, else raise."""
    if not isinstance(value, str) or not HASH_RE.fullmatch(value):
        raise ValidationError("asset hash must be 64 lower-case hexadecimal characters")
    return value


def atomic_write(path: Path, data: bytes) -> None:
    """Replace ``path`` with ``data`` atomically (temporary file, fsync, rename)."""
    path = Path(path)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise
    # Persist the rename itself where the platform allows it.
    with contextlib.suppress(OSError):
        dir_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)


def sniff_image(data: bytes) -> str | None:
    """Identify an upload by its magic bytes; return its extension or None."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    head = bytes(data[:_SVG_SNIFF_BYTES])
    if head.startswith(b"\xef\xbb\xbf"):
        head = head[3:]
    if _starts_with_svg(head.decode("utf-8", "ignore")):
        return "svg"
    return None


def _starts_with_svg(text: str) -> bool:
    """True if ``text`` is the start of an XML document whose root is ``<svg>``.

    Skips white space, the XML declaration and other processing instructions,
    comments and a DOCTYPE (with an internal subset).  It is a single forward
    scan with :meth:`str.find`, so its cost is linear in the input; the
    regular expression it replaces backtracked exponentially on a run of
    comments.
    """
    pos, end = 0, len(text)
    while True:
        while pos < end and text[pos].isspace():
            pos += 1
        if text.startswith("<?", pos):
            stop = text.find("?>", pos + 2)
            if stop < 0:
                return False
            pos = stop + 2
        elif text.startswith("<!--", pos):
            stop = text.find("-->", pos + 4)
            if stop < 0:
                return False
            pos = stop + 3
        elif text[pos : pos + 9].lower() == "<!doctype":
            stop = text.find(">", pos + 9)
            subset = text.find("[", pos + 9)
            if 0 <= subset < stop:
                # An internal subset: the DOCTYPE ends at the first '>' after ']'.
                subset_end = text.find("]", subset + 1)
                if subset_end < 0:
                    return False
                stop = text.find(">", subset_end + 1)
            if stop < 0:
                return False
            pos = stop + 1
        else:
            break
    # Lower only the tag: lowering the whole text can change its length
    # (a capital dotted I becomes two characters) and so shift every position.
    if text[pos : pos + 4].lower() != "<svg":
        return False
    following = text[pos + 4 : pos + 5]
    return following == ">" or following.isspace()


# ---------------------------------------------------------------------------
# Template schema (DESIGN.md section 4)
# ---------------------------------------------------------------------------


def _is_number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)


class _Checker:
    """Collects the checks for one JSON object and reports the first failure."""

    def __init__(self, obj: dict, where: str) -> None:
        self.obj = obj
        self.where = where

    def fail(self, key: str, problem: str) -> None:
        raise ValidationError(f"{self.where}.{key} {problem}")

    def number(
        self,
        key: str,
        *,
        required: bool = False,
        minimum: float | None = None,
        maximum: float | None = None,
        exclusive_minimum: float | None = None,
    ) -> None:
        if key not in self.obj:
            if required:
                self.fail(key, "is required")
            return
        value = self.obj[key]
        if not _is_number(value):
            self.fail(key, "must be a number")
        if minimum is not None and value < minimum:
            self.fail(key, f"must be at least {minimum}")
        if exclusive_minimum is not None and value <= exclusive_minimum:
            self.fail(key, f"must be greater than {exclusive_minimum}")
        if maximum is not None and value > maximum:
            self.fail(key, f"must be at most {maximum}")

    def string(self, key: str, *, required: bool = False, max_length: int = 100_000) -> None:
        if key not in self.obj:
            if required:
                self.fail(key, "is required")
            return
        value = self.obj[key]
        if not isinstance(value, str):
            self.fail(key, "must be a string")
        if len(value) > max_length:
            self.fail(key, f"must be at most {max_length} characters")

    def boolean(self, key: str) -> None:
        if key in self.obj and not isinstance(self.obj[key], bool):
            self.fail(key, "must be true or false")

    def choice(self, key: str, choices: tuple, *, required: bool = False) -> None:
        if key not in self.obj:
            if required:
                self.fail(key, "is required")
            return
        value = self.obj[key]
        if isinstance(value, bool) or value not in choices:
            self.fail(key, "must be one of " + ", ".join(repr(c) for c in choices))


_MAX_MM = 10_000


def _check_object(obj: Any, index: int, seen_ids: set[str]) -> None:
    where = f"objects[{index}]"
    if not isinstance(obj, dict):
        raise ValidationError(f"{where} must be an object")
    check = _Checker(obj, where)
    check.string("id", required=True, max_length=64)
    if not obj["id"]:
        check.fail("id", "must not be empty")
    if obj["id"] in seen_ids:
        check.fail("id", f"{obj['id']!r} is used by more than one object")
    seen_ids.add(obj["id"])
    check.choice("type", OBJECT_TYPES, required=True)
    kind = obj["type"]

    check.number("x", required=True, minimum=-_MAX_MM, maximum=_MAX_MM)
    check.number("y", required=True, minimum=-_MAX_MM, maximum=_MAX_MM)
    if kind == "line":
        check.number("x2", required=True, minimum=-_MAX_MM, maximum=_MAX_MM)
        check.number("y2", required=True, minimum=-_MAX_MM, maximum=_MAX_MM)
    else:
        check.number("w", required=True, minimum=0, maximum=_MAX_MM)
        check.number("h", required=True, minimum=0, maximum=_MAX_MM)
    check.choice("rotate", (0, 90, 180, 270))
    check.boolean("invert")
    check.number("padding_mm", minimum=0, maximum=_MAX_MM)

    if kind == "text":
        check.string("text", required=True)
        check.string("font", max_length=100)
        check.number("size_pt", exclusive_minimum=0, maximum=2000)
        check.number("weight", minimum=1, maximum=1000)
        check.boolean("italic")
        check.string("align", max_length=20)
        check.string("valign", max_length=20)
        check.choice("fit", ("none", "shrink", "grow"))
        check.number("line_height", exclusive_minimum=0, maximum=10)
    elif kind == "barcode":
        check.string("symbology", required=True, max_length=40)
        check.string("data", required=True)
        check.boolean("show_text")
    elif kind == "qr":
        check.string("data", required=True)
        check.choice("ecc", ("L", "M", "Q", "H"))
    elif kind == "image":
        check.string("asset", required=True)
        if not HASH_RE.fullmatch(obj["asset"]):
            check.fail("asset", "must be an asset hash (64 lower-case hexadecimal characters)")
        check.string("dither", max_length=40)
        check.number("threshold", minimum=0, maximum=255)
        check.string("fit", max_length=20)
    elif kind == "icon":
        check.string("icon", max_length=100)
        # An icon named by a variable ("{{symbol}}") is looked up when it
        # prints and needs no outline of its own.
        icon_name = obj.get("icon")
        named_by_variable = isinstance(icon_name, str) and "{{" in icon_name
        check.string("path", required=not named_by_variable, max_length=MAX_ICON_PATH)
        if "path" in obj and (
            not _ICON_PATH_RE.fullmatch(obj["path"])
            or obj["path"].lstrip()[:1] not in ("M", "m")
        ):
            check.fail("path", "must be SVG path data (the outline of the icon)")
    else:  # rect, line, ellipse
        check.number("stroke_mm", minimum=0, maximum=1000)
        check.boolean("fill")
        check.number("radius_mm", minimum=0, maximum=_MAX_MM)


def validate_template(doc: Any) -> dict:
    """Validate a template against the v1 schema and return it unchanged.

    Known keys are type- and range-checked.  Unknown keys are allowed and
    preserved, so data written by a newer minor revision is never dropped.  A
    template whose ``peelprint`` version is newer than this server understands
    is rejected rather than stored half-validated.
    """
    if not isinstance(doc, dict):
        raise ValidationError("template must be a JSON object")
    version = doc.get("peelprint")
    if isinstance(version, bool) or not isinstance(version, int):
        raise ValidationError("template.peelprint (the format version) must be an integer")
    if version > TEMPLATE_VERSION:
        raise ValidationError(
            f"template format version {version} is newer than this server supports "
            f"({TEMPLATE_VERSION}); upgrade PeelPrint to save it"
        )
    if version < 1:
        raise ValidationError("template.peelprint must be 1")

    check = _Checker(doc, "template")
    check.string("name", required=True, max_length=200)
    if not doc["name"].strip():
        check.fail("name", "must not be empty")

    media = doc.get("media")
    if not isinstance(media, dict):
        raise ValidationError("template.media must be an object")
    media_check = _Checker(media, "template.media")
    media_check.number("width_mm", required=True, exclusive_minimum=0, maximum=_MAX_MM)
    media_check.number("height_mm", required=True, exclusive_minimum=0, maximum=_MAX_MM)
    if media.get("stock") is not None:
        media_check.string("stock", max_length=100)
    if "continuous" in media:
        # A label for a continuous roll (DESIGN.md D14).
        if not isinstance(media["continuous"], dict):
            raise ValidationError("template.media.continuous must be an object")
        roll_check = _Checker(media["continuous"], "template.media.continuous")
        roll_check.choice("along", ("width", "height"), required=True)
        roll_check.choice("length", ("auto", "fixed"))

    check.choice("orientation", ("landscape", "portrait"))
    check.choice("shape", ("rect", "rounded", "ellipse"))
    # Opaque data for other programs: kept as it is, only its type is checked.
    if "app" in doc and not isinstance(doc["app"], dict):
        raise ValidationError("template.app must be an object")

    variables = doc.get("variables", [])
    if not isinstance(variables, list):
        raise ValidationError("template.variables must be an array")
    if len(variables) > MAX_VARIABLES:
        raise ValidationError(f"template.variables may hold at most {MAX_VARIABLES} entries")
    keys: set[str] = set()
    for index, variable in enumerate(variables):
        where = f"variables[{index}]"
        if not isinstance(variable, dict):
            raise ValidationError(f"{where} must be an object")
        var_check = _Checker(variable, where)
        var_check.string("key", required=True)
        if not VARIABLE_KEY_RE.fullmatch(variable["key"]):
            var_check.fail("key", "must be a letter or '_' followed by letters, digits or '_'")
        if variable["key"] in keys:
            var_check.fail("key", f"{variable['key']!r} is defined more than once")
        keys.add(variable["key"])
        var_check.string("label", max_length=200)
        var_check.string("default", max_length=10_000)

    objects = doc.get("objects", [])
    if not isinstance(objects, list):
        raise ValidationError("template.objects must be an array")
    if len(objects) > MAX_OBJECTS:
        raise ValidationError(f"template.objects may hold at most {MAX_OBJECTS} entries")
    seen_ids: set[str] = set()
    for index, obj in enumerate(objects):
        _check_object(obj, index, seen_ids)
    return doc


def validate_queue_item(item: Any, where: str = "item") -> dict:
    """Check one label to be queued and return it normalised (without id/added).

    ``template`` is a full template document, validated like a saved one; it
    is a snapshot, so what was queued is what prints.  ``vars`` maps variable
    keys to strings or numbers.  ``n`` is the serial counter for ``{{n}}``.
    """
    if not isinstance(item, dict):
        raise ValidationError(f"{where} must be an object")
    unknown = sorted(set(item) - QUEUE_ITEM_KEYS)
    if unknown:
        raise ValidationError(f"{where} has unknown keys: {', '.join(unknown)}")
    template = item.get("template")
    try:
        validate_template(template)
    except ValidationError as exc:
        raise ValidationError(f"{where}: {exc}") from None
    check = _Checker(item, where)
    slug = item.get("slug")
    if slug is not None:
        try:
            validate_slug(slug)
        except ValidationError as exc:
            raise ValidationError(f"{where}.slug: {exc}") from None
    check.string("name", max_length=200)
    name = item.get("name")
    if not isinstance(name, str) or not name.strip():
        name = template["name"]
    check.string("source", max_length=40)
    source = item.get("source")
    if not isinstance(source, str) or not source.strip():
        source = "api"
    variables = item.get("vars", {})
    if variables is None:
        variables = {}
    if not isinstance(variables, dict):
        raise ValidationError(f"{where}.vars must be an object")
    for key, value in variables.items():
        if not isinstance(value, str) and not _is_number(value):
            raise ValidationError(f"{where}.vars.{key} must be a string or a number")
    if len(strict_dumps(variables)) > 65_536:
        raise ValidationError(f"{where}.vars must be at most 64 kB")
    for key, default, maximum in (("copies", 1, MAX_QUEUE_COPIES), ("n", 1, 999_999_999)):
        value = item.get(key, default)
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValidationError(f"{where}.{key} must be an integer")
        if not (1 if key == "copies" else 0) <= value <= maximum:
            low = 1 if key == "copies" else 0
            raise ValidationError(f"{where}.{key} must be between {low} and {maximum}")
    return {
        "source": source.strip()[:40],
        "name": name.strip()[:200],
        "template": template,
        "slug": slug,
        "vars": variables,
        "copies": item.get("copies", 1),
        "n": item.get("n", 1),
    }


# ---------------------------------------------------------------------------
# The store
# ---------------------------------------------------------------------------


def template_etag(raw: bytes) -> str:
    """The strong ETag of a stored template: a quoted digest of its bytes."""
    return '"' + hashlib.sha256(raw).hexdigest()[:32] + '"'


def etag_matches(header: str, current: str | None) -> bool:
    """Does an ``If-Match`` / ``If-None-Match`` value select the current ETag?

    ``*`` matches anything that exists.  A weak prefix (``W/``), which some
    proxies add when they compress a response, is ignored.
    """
    if current is None:
        return False
    for candidate in header.split(","):
        candidate = candidate.strip()
        if candidate == "*":
            return True
        if candidate[:2] in ("W/", "w/"):
            candidate = candidate[2:]
        if candidate == current:
            return True
    return False


def _iso(timestamp: float) -> str:
    return datetime.fromtimestamp(timestamp, UTC).isoformat(timespec="seconds")


class Store:
    """All on-disk state. Safe to use from several threads."""

    def __init__(self, data_dir: Path, history_limit: int = 200) -> None:
        self.data_dir = Path(data_dir)
        self.templates_dir = self.data_dir / "templates"
        self.assets_dir = self.data_dir / "assets"
        self.settings_path = self.data_dir / "settings.json"
        self.history_path = self.data_dir / "history.jsonl"
        self.queue_path = self.data_dir / "queue.json"
        self.loaded_media_path = self.data_dir / "loaded_media.json"
        self.history_limit = history_limit
        self._lock = threading.RLock()
        #: Signature of the unreadable settings.json last complained about.
        self._settings_complaint: tuple[int, int] | None = None
        self.templates_dir.mkdir(parents=True, exist_ok=True)
        self.assets_dir.mkdir(parents=True, exist_ok=True)

    # -- templates ---------------------------------------------------------

    def _template_path(self, slug: str) -> Path:
        return self.templates_dir / f"{validate_slug(slug)}.json"

    @staticmethod
    def _summary(slug: str, doc: dict, mtime: float, etag: str) -> dict:
        return {
            "slug": slug,
            "name": doc.get("name", slug),
            "media": doc.get("media"),
            "updated": _iso(mtime),
            "etag": etag,
        }

    def list_templates(self) -> list[dict]:
        """``{slug, name, media, updated}`` for every template, sorted by name."""
        out = []
        for path in self.templates_dir.glob("*.json"):
            slug = path.stem
            if not SLUG_RE.fullmatch(slug):
                continue
            try:
                raw = path.read_bytes()
                doc = strict_loads(raw)
                mtime = path.stat().st_mtime
            except (OSError, ValueError) as exc:
                log.warning("skipping unreadable template %s: %s", path.name, exc)
                continue
            if isinstance(doc, dict):
                out.append(self._summary(slug, doc, mtime, template_etag(raw)))
        out.sort(key=lambda item: (str(item["name"]).casefold(), item["slug"]))
        return out

    def get_template(self, slug: str) -> dict:
        return self.get_template_with_etag(slug)[0]

    def get_template_with_etag(self, slug: str) -> tuple[dict, str]:
        """A template and the ETag of the bytes it is stored as."""
        path = self._template_path(slug)
        try:
            raw = path.read_bytes()
            doc = strict_loads(raw)
        except FileNotFoundError:
            raise NotFound(slug) from None
        except ValueError as exc:
            raise ValidationError(f"template {slug!r} on disk is not valid JSON: {exc}") from None
        return doc, template_etag(raw)

    def _current_etag(self, path: Path) -> str | None:
        try:
            return template_etag(path.read_bytes())
        except FileNotFoundError:
            return None

    def _check_preconditions(
        self, slug: str, path: Path, if_match: str | None, if_none_match: str | None
    ) -> None:
        """Enforce ``If-Match`` and ``If-None-Match``; call with the lock held."""
        if if_match is None and if_none_match is None:
            return
        current = self._current_etag(path)
        if if_match is not None and not etag_matches(if_match, current):
            raise PreconditionFailed(slug, current)
        if if_none_match is not None and etag_matches(if_none_match, current):
            raise PreconditionFailed(slug, current)

    def put_template(
        self,
        slug: str,
        doc: Any,
        *,
        if_match: str | None = None,
        if_none_match: str | None = None,
    ) -> tuple[dict, bool]:
        """Validate and save a template. Returns ``(summary, created)``.

        ``if_match`` and ``if_none_match`` are the request headers of the same
        names; if either does not hold, :class:`PreconditionFailed` is raised
        and nothing is written.  The check and the write happen under one lock.
        """
        path = self._template_path(slug)
        validate_template(doc)
        try:
            data = (strict_dumps(doc, indent=2) + "\n").encode("utf-8")
        except ValueError as exc:
            raise ValidationError(f"template cannot be stored as JSON: {exc}") from None
        with self._lock:
            self._check_preconditions(slug, path, if_match, if_none_match)
            created = not path.exists()
            atomic_write(path, data)
            mtime = path.stat().st_mtime
        return self._summary(slug, doc, mtime, template_etag(data)), created

    def delete_template(self, slug: str, *, if_match: str | None = None) -> None:
        path = self._template_path(slug)
        with self._lock:
            if not path.exists():
                raise NotFound(slug)
            self._check_preconditions(slug, path, if_match, None)
            try:
                path.unlink()
            except FileNotFoundError:
                raise NotFound(slug) from None

    # -- assets ------------------------------------------------------------

    def put_asset(self, data: bytes) -> dict:
        """Store an uploaded image; returns ``{hash, ext, mime, size}``."""
        if not data:
            raise ValidationError("the upload is empty")
        if len(data) > MAX_ASSET_BYTES:
            raise ValidationError("images may be at most 5 MB")
        ext = sniff_image(data)
        if ext is None:
            raise ValidationError("unsupported image type (expected PNG, JPEG, GIF, WebP or SVG)")
        digest = hashlib.sha256(data).hexdigest()
        path = self.assets_dir / f"{digest}.{ext}"
        with self._lock:
            if not path.exists():
                atomic_write(path, data)
        return {"hash": digest, "ext": ext, "mime": ASSET_TYPES[ext], "size": len(data)}

    def find_asset(self, digest: str) -> tuple[Path, str]:
        """Return ``(path, extension)`` for a stored asset."""
        validate_asset_hash(digest)
        for ext in ASSET_TYPES:
            path = self.assets_dir / f"{digest}.{ext}"
            if path.is_file():
                return path, ext
        raise NotFound(digest)

    # -- settings ----------------------------------------------------------

    def _load_settings(self) -> tuple[dict, str | None]:
        """``(settings, problem)``; ``problem`` says why the file is unusable."""
        problem = None
        data: Any = {}
        try:
            data = strict_loads(self.settings_path.read_bytes())
        except FileNotFoundError:
            pass
        except (OSError, ValueError) as exc:
            problem = str(exc) or exc.__class__.__name__
        else:
            if not isinstance(data, dict):
                problem = "it is not a JSON object"
            elif not isinstance(data.get("printers", {}), dict):
                problem = "'printers' is not an object"
            elif not isinstance(data.get("added_printers", []), list):
                problem = "'added_printers' is not an array"
        if problem is not None:
            data = {}
        data.setdefault("printers", {})
        data.setdefault("added_printers", [])
        data.setdefault("version", 1)
        return data, problem

    def _settings_signature(self) -> tuple[int, int] | None:
        try:
            stat = self.settings_path.stat()
        except OSError:
            return None
        return stat.st_mtime_ns, stat.st_size

    def read_settings(self) -> dict:
        """The contents of ``settings.json`` (an empty skeleton if absent).

        An unusable file reads as the empty skeleton, so the server carries on
        with what ``config.toml`` says; :meth:`update_settings` refuses to
        replace such a file.
        """
        with self._lock:
            data, problem = self._load_settings()
            if problem is None:
                self._settings_complaint = None
            else:
                # Say so loudly, but once per version of the file rather than
                # on every request.
                signature = self._settings_signature()
                if signature != self._settings_complaint:
                    self._settings_complaint = signature
                    log.error(
                        "%s IS UNREADABLE (%s). Printers added and settings changed in the "
                        "web interface are NOT in effect, and nothing will be saved until "
                        "the file is repaired or removed. It has not been modified.",
                        self.settings_path,
                        problem,
                    )
        return data

    def settings_problem(self) -> str | None:
        """Why ``settings.json`` cannot be used, or None if it is fine or absent."""
        with self._lock:
            return self._load_settings()[1]

    def update_settings(self, mutate: Callable[[dict], Any]) -> Any:
        """Read, change and atomically rewrite ``settings.json`` under a lock.

        ``mutate`` receives the settings dict, edits it in place, and its
        return value is passed through.  If it raises, nothing is written.

        If the file exists but cannot be parsed, :class:`SettingsCorrupt` is
        raised and the file is left exactly as it is: rewriting it from an
        empty skeleton would silently discard every added printer and every
        calibration.
        """
        with self._lock:
            data, problem = self._load_settings()
            if problem is not None:
                raise SettingsCorrupt(self.settings_path, problem)
            result = mutate(data)
            payload = strict_dumps(data, indent=2, sort_keys=True) + "\n"
            atomic_write(self.settings_path, payload.encode("utf-8"))
            return result

    # -- loaded media --------------------------------------------------------
    #
    # The label size each printer last printed on stands for the roll that is
    # in it: a print on another size has to be confirmed first (DESIGN.md D12).

    def _read_loaded_media(self) -> dict:
        try:
            data = strict_loads(self.loaded_media_path.read_bytes())
        except FileNotFoundError:
            return {}
        except (OSError, ValueError) as exc:
            log.warning("ignoring unreadable %s: %s", self.loaded_media_path, exc)
            return {}
        return data if isinstance(data, dict) else {}

    def loaded_media(self) -> dict[str, dict]:
        """Printer id to ``{"media": keyword, "name": ..., "time": ...}`` last printed on."""
        with self._lock:
            data = self._read_loaded_media()
        return {
            printer: entry
            for printer, entry in data.items()
            if isinstance(entry, dict) and isinstance(entry.get("media"), str)
        }

    def set_loaded_media(self, printer_id: str, media: str, name: str | None = None) -> None:
        """Record that ``printer_id`` has just printed on ``media``."""
        with self._lock:
            data = self._read_loaded_media()
            current = data.get(printer_id)
            if isinstance(current, dict) and current.get("media") == media:
                return
            data[printer_id] = {
                "media": media,
                "name": name,
                "time": _iso(datetime.now(UTC).timestamp()),
            }
            payload = strict_dumps(data, indent=2, sort_keys=True) + "\n"
            atomic_write(self.loaded_media_path, payload.encode("utf-8"))

    # -- history -----------------------------------------------------------

    def _read_history(self) -> list[dict]:
        try:
            lines = self.history_path.read_bytes().splitlines()
        except FileNotFoundError:
            return []
        entries = []
        for line in lines:
            if not line.strip():
                continue
            try:
                entry = strict_loads(line)
            except ValueError:
                log.warning("skipping a corrupt line in %s", self.history_path)
                continue
            if isinstance(entry, dict):
                entries.append(entry)
        return entries

    def append_history(self, *new: dict) -> None:
        """Add prints to the history, keeping only the newest ``history_limit``."""
        with self._lock:
            entries = self._read_history()
            entries.extend(new)
            entries = entries[-self.history_limit :]
            payload = "".join(
                strict_dumps(item, separators=(",", ":")) + "\n"
                for item in entries
            )
            atomic_write(self.history_path, payload.encode("utf-8"))

    def history(self, limit: int | None = None) -> list[dict]:
        """The most recent prints, newest first."""
        with self._lock:
            entries = self._read_history()
        entries.reverse()
        return entries if limit is None else entries[:limit]

    # -- print queue -------------------------------------------------------

    def _read_queue(self) -> tuple[list[dict], str]:
        """The queued items and the revision tag of the stored queue."""
        try:
            raw = self.queue_path.read_bytes()
        except FileNotFoundError:
            return [], "empty"
        try:
            data = strict_loads(raw)
            items = data["items"]
            revision = data.get("revision") or template_etag(raw).strip('"')
            if not isinstance(items, list) or not all(isinstance(i, dict) for i in items):
                raise ValueError("items is not a list of objects")
        except (ValueError, KeyError, TypeError) as exc:
            # Keep the damaged file for inspection rather than overwrite it.
            stamp = int(datetime.now(UTC).timestamp())
            aside = self.queue_path.with_name(f"queue.json.corrupt-{stamp}")
            log.error("%s is unreadable (%s); moved aside to %s", self.queue_path, exc, aside.name)
            with contextlib.suppress(OSError):
                os.replace(self.queue_path, aside)
            return [], "empty"
        return items, str(revision)

    def _write_queue(self, items: list[dict]) -> str:
        revision = os.urandom(8).hex()
        payload = strict_dumps({"revision": revision, "items": items}, separators=(",", ":"))
        atomic_write(self.queue_path, payload.encode("utf-8"))
        return revision

    def queue(self) -> tuple[list[dict], str]:
        """``(items, revision)``: the queue in order, oldest first."""
        with self._lock:
            return self._read_queue()

    def add_to_queue(self, items: list[dict]) -> tuple[list[dict], int]:
        """Append validated items (see :func:`validate_queue_item`).

        Returns the stored items, with ``id`` and ``added`` set, and the new
        queue length.  Raises :class:`QueueFull` past the limits.
        """
        with self._lock:
            current, _ = self._read_queue()
            if len(current) + len(items) > MAX_QUEUE_ITEMS:
                raise QueueFull(
                    f"the queue holds at most {MAX_QUEUE_ITEMS} labels "
                    f"({len(current)} queued, {len(items)} more asked for)"
                )
            added = _iso(datetime.now(UTC).timestamp())
            created = [
                {"id": uuid.uuid4().hex, "added": added, **item} for item in items
            ]
            combined = current + created
            if len(strict_dumps(combined)) > MAX_QUEUE_BYTES:
                raise QueueFull(
                    f"the queue may hold at most {MAX_QUEUE_BYTES // (1024 * 1024)} MB of templates"
                )
            self._write_queue(combined)
            return created, len(combined)

    def replace_queue_item(self, item_id: str, item: dict) -> tuple[dict, int] | None:
        """Put a validated item in place of a queued one, keeping its position.

        The replacement gets a new ``id`` (an item never changes once queued,
        so clients may cache by id) and keeps the original ``added`` time.
        Returns ``(stored item, queue length)``, or None when ``item_id`` is
        not (or no longer) queued.  Raises :class:`QueueFull` past the size limit.
        """
        with self._lock:
            items, _ = self._read_queue()
            index = next((i for i, it in enumerate(items) if it.get("id") == item_id), None)
            if index is None:
                return None
            stored = {"id": uuid.uuid4().hex, "added": items[index].get("added"), **item}
            combined = [*items[:index], stored, *items[index + 1 :]]
            if len(strict_dumps(combined)) > MAX_QUEUE_BYTES:
                raise QueueFull(
                    f"the queue may hold at most {MAX_QUEUE_BYTES // (1024 * 1024)} MB of templates"
                )
            self._write_queue(combined)
            return stored, len(combined)

    def get_queue_items(self, item_ids: list[str]) -> dict[str, dict]:
        """The queued items among ``item_ids``, by id; ids no longer queued are left out."""
        wanted = set(item_ids)
        with self._lock:
            items, _ = self._read_queue()
        return {i["id"]: i for i in items if i.get("id") in wanted}

    def remove_from_queue(self, *item_ids: str) -> list[str]:
        """Remove items; returns the ids that were queued (and are now removed)."""
        wanted = set(item_ids)
        with self._lock:
            items, _ = self._read_queue()
            kept = [i for i in items if i.get("id") not in wanted]
            if len(kept) == len(items):
                return []
            self._write_queue(kept)
            removed = {i["id"] for i in items if i.get("id") in wanted}
            return [i for i in item_ids if i in removed]

    def clear_queue(self) -> int:
        """Empty the queue; returns how many items were removed."""
        with self._lock:
            items, _ = self._read_queue()
            if items:
                self._write_queue([])
            return len(items)
