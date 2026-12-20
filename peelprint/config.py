"""Configuration: ``config.toml`` plus the validators shared with the settings API.

``config.toml`` is read with :mod:`tomllib` and never written.  Settings that
the UI can change are stored in ``settings.json`` in the data directory and
are layered on top of the file (see :mod:`peelprint.printers`).
"""

from __future__ import annotations

import os
import re
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .ipp import parse_printer_uri

__all__ = [
    "AuthConfig",
    "Config",
    "ConfigError",
    "PrinterConfig",
    "default_data_dir",
    "find_config_file",
    "load_config",
    "parse_listen",
    "validate_printer_settings",
]

DEFAULT_LISTEN = "0.0.0.0:8080"
FEED_ROTATIONS = (0, 90, 180, 270)
FORMATS = ("auto", "pdf", "pwg-raster")
MEDIA_MODES = ("keyword", "media-col")

PRINTER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
OPTION_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,126}$")

#: Attributes PeelPrint sets itself; extra options may not override them.
RESERVED_OPTIONS = frozenset(
    {
        "attributes-charset",
        "attributes-natural-language",
        "copies",
        "document-format",
        "job-name",
        "media",
        "media-col",
        "printer-uri",
        "requesting-user-name",
    }
)

#: Printer settings that the UI may change, with their defaults.
PRINTER_SETTING_DEFAULTS: dict[str, Any] = {
    "feed_rotation": 90,
    "format": "auto",
    "default_media": None,
    "options": {},
    "media_mode": "keyword",
    "favorite_media": [],
    "lead_in_page": False,
}

#: How many label sizes a printer may have marked as favourites.
MAX_FAVORITE_MEDIA = 64

_TOP_LEVEL_KEYS = {
    "listen",
    "data_dir",
    "fonts_dir",
    "auth",
    "trusted_origins",
    "allowed_hosts",
    "allow_ui_printers",
    "printer",
    "history_limit",
    "print_rate_limit",
    "max_copies",
    "ipp_timeout",
    "ipp_user",
}
_PRINTER_KEYS = {"id", "name", "uri", "tls_verify", *PRINTER_SETTING_DEFAULTS}


class ConfigError(ValueError):
    """The configuration file is missing, unreadable or invalid."""


@dataclass(frozen=True)
class AuthConfig:
    user: str
    password_hash: str


@dataclass(frozen=True)
class PrinterConfig:
    id: str
    name: str
    uri: str
    tls_verify: bool = True
    #: Settings from the file; anything absent falls back to the defaults.
    settings: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Config:
    listen_host: str = "0.0.0.0"
    listen_port: int = 8080
    data_dir: Path = Path(".")
    #: Fonts added on this server, one folder per family (peelprint/userfonts.py).
    #: None means ``fonts`` in the data directory.
    fonts_dir: Path | None = None
    auth: AuthConfig | None = None
    trusted_origins: tuple[str, ...] = ()
    #: Extra names this server may be addressed by (the ``Host`` header), on
    #: top of the defaults; ``"*"`` turns the check off.
    allowed_hosts: tuple[str, ...] = ()
    #: May printers be added through the API: ``"first-run"`` (only while none
    #: is configured), ``True`` or ``False``.
    allow_ui_printers: bool | str = "first-run"
    printers: tuple[PrinterConfig, ...] = ()
    #: How many print jobs ``history.jsonl`` keeps.
    history_limit: int = 200
    #: Print requests allowed per client per second (0 disables the limit).
    print_rate_limit: float = 10.0
    #: Upper bound on ``copies`` in one print request.
    max_copies: int = 100
    #: Seconds to wait for a printer to answer an IPP request.
    ipp_timeout: float = 10.0
    #: The ``requesting-user-name`` sent to printers.
    ipp_user: str = "peelprint"
    #: The file this was loaded from, if any.
    source: Path | None = None
    warnings: tuple[str, ...] = ()


def default_data_dir() -> Path:
    """``/var/lib/peelprint`` when it is usable, otherwise the XDG data directory."""
    system = Path("/var/lib/peelprint")
    if system.is_dir() and os.access(system, os.W_OK):
        return system
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "peelprint"


def find_config_file(explicit: str | os.PathLike[str] | None = None) -> Path | None:
    """Locate ``config.toml``.

    Order: an explicit path, ``$PEELPRINT_CONFIG``, ``$PEELPRINT_DATA/config.toml``,
    ``/etc/peelprint/config.toml``, then ``config.toml`` in the default data
    directory.  An explicit path or ``$PEELPRINT_CONFIG`` must exist.
    """
    named = explicit or os.environ.get("PEELPRINT_CONFIG")
    if named:
        path = Path(named).expanduser()
        if not path.is_file():
            raise ConfigError(f"config file {path} does not exist")
        return path
    candidates = []
    if os.environ.get("PEELPRINT_DATA"):
        candidates.append(Path(os.environ["PEELPRINT_DATA"]).expanduser() / "config.toml")
    candidates.append(Path("/etc/peelprint/config.toml"))
    candidates.append(default_data_dir() / "config.toml")
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def parse_listen(value: str) -> tuple[str, int]:
    """Split ``host:port``; IPv6 hosts are written ``[::1]:8080``."""
    if not isinstance(value, str):
        raise ConfigError("listen must be a string such as '0.0.0.0:8080'")
    host, sep, port_text = value.rpartition(":")
    if not sep:
        raise ConfigError(f"listen = {value!r} must be host:port")
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    try:
        port = int(port_text)
    except ValueError:
        raise ConfigError(f"listen = {value!r} has an invalid port") from None
    if not 0 <= port <= 65535:
        raise ConfigError(f"listen = {value!r} has an invalid port")
    return host or "0.0.0.0", port


def validate_options(value: Any) -> dict[str, str | int | bool]:
    """Check a table of extra job options (``lp -o Name=Value`` equivalents)."""
    if not isinstance(value, dict):
        raise ValueError("options must be an object mapping option names to values")
    if len(value) > 64:
        raise ValueError("at most 64 extra options are allowed")
    out: dict[str, str | int | bool] = {}
    for name, option in value.items():
        if not isinstance(name, str) or not OPTION_NAME_RE.fullmatch(name):
            raise ValueError(f"invalid option name {name!r}")
        if name.lower() in RESERVED_OPTIONS:
            raise ValueError(f"option {name!r} is set by PeelPrint and cannot be overridden")
        if isinstance(option, bool):
            out[name] = option
        elif isinstance(option, int):
            if not -(2**31) <= option < 2**31:
                raise ValueError(f"option {name!r} is out of the 32-bit integer range")
            out[name] = option
        elif isinstance(option, str):
            if not option or len(option.encode("utf-8")) > 255:
                raise ValueError(f"option {name!r} must be 1 to 255 bytes long")
            if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in option):
                raise ValueError(f"option {name!r} contains control characters")
            out[name] = option
        else:
            raise ValueError(f"option {name!r} must be a string, an integer or a boolean")
    return out


def validate_printer_settings(values: dict[str, Any]) -> dict[str, Any]:
    """Validate a (possibly partial) set of UI-editable printer settings.

    Returns a cleaned copy.  A value of ``None`` is kept and means "use the
    default".  Raises :class:`ValueError` naming the offending key.
    """
    if not isinstance(values, dict):
        raise ValueError("settings must be an object")
    out: dict[str, Any] = {}
    for key, value in values.items():
        if key not in PRINTER_SETTING_DEFAULTS:
            raise ValueError(
                f"unknown setting {key!r} (known: {', '.join(PRINTER_SETTING_DEFAULTS)})"
            )
        if value is None:
            out[key] = None
        elif key == "feed_rotation":
            if isinstance(value, bool) or value not in FEED_ROTATIONS:
                raise ValueError("feed_rotation must be 0, 90, 180 or 270")
            out[key] = int(value)
        elif key == "format":
            if value not in FORMATS:
                raise ValueError("format must be 'auto', 'pdf' or 'pwg-raster'")
            out[key] = value
        elif key == "media_mode":
            if value not in MEDIA_MODES:
                raise ValueError("media_mode must be 'keyword' or 'media-col'")
            out[key] = value
        elif key == "default_media":
            if not isinstance(value, str) or not 0 < len(value) <= 255:
                raise ValueError("default_media must be a media keyword or a stock id")
            out[key] = value
        elif key == "options":
            out[key] = validate_options(value)
        elif key == "lead_in_page":
            if not isinstance(value, bool):
                raise ValueError("lead_in_page must be true or false")
            out[key] = value
        elif key == "favorite_media":
            if (
                not isinstance(value, list)
                or len(value) > MAX_FAVORITE_MEDIA
                or not all(isinstance(v, str) and 0 < len(v) <= 255 for v in value)
            ):
                raise ValueError(
                    "favorite_media must be a list of at most "
                    f"{MAX_FAVORITE_MEDIA} media keywords or stock ids"
                )
            out[key] = list(dict.fromkeys(value))
    return out


def validate_printer_identity(printer_id: Any, name: Any, uri: Any) -> tuple[str, str, str]:
    """Check the id, display name and URI of a printer; return them cleaned."""
    if not isinstance(printer_id, str) or not PRINTER_ID_RE.fullmatch(printer_id):
        raise ValueError(
            "printer id must be 1 to 64 characters of a-z, 0-9, '-' or '_', "
            "starting with a letter or digit"
        )
    if not isinstance(uri, str) or len(uri) > 1024:
        raise ValueError("printer uri must be a string")
    parse_printer_uri(uri)
    if name is None:
        name = printer_id
    if not isinstance(name, str) or not 0 < len(name.strip()) <= 120:
        raise ValueError("printer name must be 1 to 120 characters")
    return printer_id, name.strip(), uri


def _number(table: dict, key: str, default: float, *, minimum: float, integer: bool) -> Any:
    value = table.get(key, default)
    wanted = int if integer else (int, float)
    if isinstance(value, bool) or not isinstance(value, wanted) or value < minimum:
        kind = "an integer" if integer else "a number"
        raise ConfigError(f"{key} must be {kind} of at least {minimum}")
    return value


def _parse_printer(index: int, table: Any) -> tuple[PrinterConfig, list[str]]:
    where = f"[[printer]] #{index + 1}"
    if not isinstance(table, dict):
        raise ConfigError(f"{where} must be a table")
    warnings = [
        f"{where}: unknown key {key!r} ignored" for key in sorted(set(table) - _PRINTER_KEYS)
    ]
    if "id" not in table or "uri" not in table:
        raise ConfigError(f"{where} needs both 'id' and 'uri'")
    try:
        printer_id, name, uri = validate_printer_identity(
            table["id"], table.get("name"), table["uri"]
        )
        settings = validate_printer_settings(
            {key: table[key] for key in PRINTER_SETTING_DEFAULTS if key in table}
        )
    except ValueError as exc:
        raise ConfigError(f"{where}: {exc}") from None
    tls_verify = table.get("tls_verify", True)
    if not isinstance(tls_verify, bool):
        raise ConfigError(f"{where}: tls_verify must be true or false")
    return PrinterConfig(printer_id, name, uri, tls_verify, settings), warnings


def load_config(
    path: str | os.PathLike[str] | None = None,
    *,
    listen: str | None = None,
    data_dir: str | os.PathLike[str] | None = None,
) -> Config:
    """Load the configuration.

    ``path`` overrides the search described in :func:`find_config_file`.
    ``listen`` and ``data_dir`` (command-line flags) override the file, and
    ``$PEELPRINT_DATA`` overrides the file's ``data_dir``.
    """
    source = find_config_file(path)
    raw: dict[str, Any] = {}
    if source is not None:
        try:
            with open(source, "rb") as handle:
                raw = tomllib.load(handle)
        except OSError as exc:
            raise ConfigError(f"cannot read {source}: {exc}") from None
        except tomllib.TOMLDecodeError as exc:
            raise ConfigError(f"{source}: {exc}") from None

    warnings = [f"unknown key {key!r} ignored" for key in sorted(set(raw) - _TOP_LEVEL_KEYS)]

    host, port = parse_listen(listen or raw.get("listen", DEFAULT_LISTEN))

    chosen_dir = data_dir or os.environ.get("PEELPRINT_DATA") or raw.get("data_dir")
    if chosen_dir is not None and not isinstance(chosen_dir, str | os.PathLike):
        raise ConfigError("data_dir must be a path")
    data_path = Path(chosen_dir).expanduser() if chosen_dir else default_data_dir()

    fonts_dir = raw.get("fonts_dir")
    if fonts_dir is not None and (not isinstance(fonts_dir, str) or not fonts_dir.strip()):
        raise ConfigError("fonts_dir must be a path")

    auth = None
    if "auth" in raw:
        table = raw["auth"]
        if (
            not isinstance(table, dict)
            or not isinstance(table.get("user"), str)
            or not isinstance(table.get("password_hash"), str)
            or not table["user"]
        ):
            raise ConfigError("auth must be a table with 'user' and 'password_hash' strings")
        if ":" in table["user"]:
            raise ConfigError("auth.user must not contain ':'")
        if not table["password_hash"].startswith("pbkdf2_sha256$"):
            raise ConfigError(
                "auth.password_hash must start with 'pbkdf2_sha256$'; "
                "generate one with 'peelprint hash-password'"
            )
        auth = AuthConfig(table["user"], table["password_hash"])

    origins = raw.get("trusted_origins", [])
    if not isinstance(origins, list) or not all(isinstance(o, str) and o for o in origins):
        raise ConfigError("trusted_origins must be a list of strings")

    hosts = raw.get("allowed_hosts", [])
    if not isinstance(hosts, list) or not all(isinstance(h, str) and h.strip() for h in hosts):
        raise ConfigError("allowed_hosts must be a list of host names")
    for entry in hosts:
        if "/" in entry or entry.strip() != entry:
            raise ConfigError(
                f"allowed_hosts entry {entry!r} must be a bare host name such as "
                "'labels.example.lan' (no scheme, no path)"
            )

    allow_ui_printers = raw.get("allow_ui_printers", "first-run")
    if not isinstance(allow_ui_printers, bool) and allow_ui_printers != "first-run":
        raise ConfigError('allow_ui_printers must be "first-run", true or false')

    tables = raw.get("printer", [])
    if not isinstance(tables, list):
        raise ConfigError("printers must be declared as [[printer]] tables")
    printers = []
    for index, table in enumerate(tables):
        printer, printer_warnings = _parse_printer(index, table)
        if any(printer.id == other.id for other in printers):
            raise ConfigError(f"printer id {printer.id!r} is used more than once")
        printers.append(printer)
        warnings += printer_warnings

    ipp_user = raw.get("ipp_user", "peelprint")
    if not isinstance(ipp_user, str) or not 0 < len(ipp_user) <= 255:
        raise ConfigError("ipp_user must be a non-empty string")

    return Config(
        listen_host=host,
        listen_port=port,
        data_dir=data_path,
        fonts_dir=Path(fonts_dir).expanduser() if fonts_dir else None,
        auth=auth,
        trusted_origins=tuple(origins),
        allowed_hosts=tuple(hosts),
        allow_ui_printers=allow_ui_printers,
        printers=tuple(printers),
        history_limit=_number(raw, "history_limit", 200, minimum=1, integer=True),
        print_rate_limit=float(_number(raw, "print_rate_limit", 10, minimum=0, integer=False)),
        max_copies=_number(raw, "max_copies", 100, minimum=1, integer=True),
        ipp_timeout=float(_number(raw, "ipp_timeout", 10, minimum=0.1, integer=False)),
        ipp_user=ipp_user,
        source=source,
        warnings=tuple(warnings),
    )
