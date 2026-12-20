"""A small IPP/2.0 codec and client (RFC 8010 encoding, RFC 8011 operations).

Only what PeelPrint needs is implemented: Get-Printer-Attributes, Print-Job,
Get-Jobs, Cancel-Job and, for ``peelprint discover``, CUPS-Get-Printers.
Everything here is standard library only, and nothing shells out to ``lp``.

Data model
----------
A :class:`Message` holds a list of :class:`Group` objects, each a list of
:class:`Attribute` objects, each a list of :class:`Value` objects.  A value is
a ``(tag, python value)`` pair:

====================================  =====================================
IPP syntax                            Python value
====================================  =====================================
integer, enum                         ``int``
boolean                               ``bool``
keyword, name, text, uri, charset...  ``str``
nameWithLanguage, textWithLanguage    :class:`LangString`
resolution                            :class:`Resolution`
rangeOfInteger                        :class:`IntRange`
dateTime                              timezone-aware ``datetime``
collection                            ``dict[str, list[Value]]``
octetString and unknown syntaxes      ``bytes``
out-of-band (no-value, unknown, ...)  ``None``
====================================  =====================================
"""

from __future__ import annotations

import http.client
import itertools
import socket
import ssl
import struct
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta, timezone
from enum import IntEnum
from typing import Any, NamedTuple
from urllib.parse import urlsplit

__all__ = [
    "Attribute",
    "Group",
    "IntRange",
    "IppClient",
    "IppDecodeError",
    "IppError",
    "IppStatusError",
    "IppTransportError",
    "LangString",
    "Message",
    "Op",
    "Resolution",
    "Tag",
    "Value",
    "decode",
    "encode",
]


class Tag(IntEnum):
    """Delimiter and value tags (RFC 8010 section 3.5)."""

    # Delimiter (attribute group) tags
    OPERATION = 0x01
    JOB = 0x02
    END = 0x03
    PRINTER = 0x04
    UNSUPPORTED_GROUP = 0x05
    # Out-of-band values
    UNSUPPORTED = 0x10
    UNKNOWN = 0x12
    NO_VALUE = 0x13
    # Integer types
    INTEGER = 0x21
    BOOLEAN = 0x22
    ENUM = 0x23
    # Octet-string types
    OCTET_STRING = 0x30
    DATE_TIME = 0x31
    RESOLUTION = 0x32
    RANGE_OF_INTEGER = 0x33
    BEG_COLLECTION = 0x34
    TEXT_WITH_LANGUAGE = 0x35
    NAME_WITH_LANGUAGE = 0x36
    END_COLLECTION = 0x37
    # Character-string types
    TEXT = 0x41
    NAME = 0x42
    KEYWORD = 0x44
    URI = 0x45
    URI_SCHEME = 0x46
    CHARSET = 0x47
    NATURAL_LANGUAGE = 0x48
    MIME_MEDIA_TYPE = 0x49
    MEMBER_ATTR_NAME = 0x4A


class Op(IntEnum):
    """Operation ids used by PeelPrint."""

    PRINT_JOB = 0x0002
    CANCEL_JOB = 0x0008
    GET_JOBS = 0x000A
    GET_PRINTER_ATTRIBUTES = 0x000B
    CUPS_GET_PRINTERS = 0x4002


STATUS_NAMES = {
    0x0000: "successful-ok",
    0x0001: "successful-ok-ignored-or-substituted-attributes",
    0x0002: "successful-ok-conflicting-attributes",
    0x0400: "client-error-bad-request",
    0x0401: "client-error-forbidden",
    0x0402: "client-error-not-authenticated",
    0x0403: "client-error-not-authorized",
    0x0404: "client-error-not-possible",
    0x0405: "client-error-timeout",
    0x0406: "client-error-not-found",
    0x0407: "client-error-gone",
    0x0408: "client-error-request-entity-too-large",
    0x0409: "client-error-request-value-too-long",
    0x040A: "client-error-document-format-not-supported",
    0x040B: "client-error-attributes-or-values-not-supported",
    0x040C: "client-error-uri-scheme-not-supported",
    0x040D: "client-error-charset-not-supported",
    0x040E: "client-error-conflicting-attributes",
    0x040F: "client-error-compression-not-supported",
    0x0410: "client-error-compression-error",
    0x0411: "client-error-document-format-error",
    0x0412: "client-error-document-access-error",
    0x0500: "server-error-internal-error",
    0x0501: "server-error-operation-not-supported",
    0x0502: "server-error-service-unavailable",
    0x0503: "server-error-version-not-supported",
    0x0504: "server-error-device-error",
    0x0505: "server-error-temporary-error",
    0x0506: "server-error-not-accepting-jobs",
    0x0507: "server-error-busy",
    0x0508: "server-error-job-canceled",
    0x0509: "server-error-multiple-document-jobs-not-supported",
}

STATUS_NOT_POSSIBLE = 0x0404
STATUS_NOT_FOUND = 0x0406

#: Job states (RFC 8011 section 5.3.7), as the lower-case names the API returns.
JOB_STATES = {
    3: "pending",
    4: "held",
    5: "processing",
    6: "stopped",
    7: "canceled",
    8: "aborted",
    9: "completed",
}

#: Printer states (RFC 8011 section 5.4.11).
PRINTER_STATES = {3: "idle", 4: "processing", 5: "stopped"}

MAX_RESPONSE_BYTES = 16 * 1024 * 1024
_MAX_COLLECTION_DEPTH = 16

_STRING_TAGS = frozenset(
    {
        Tag.TEXT,
        Tag.NAME,
        Tag.KEYWORD,
        Tag.URI,
        Tag.URI_SCHEME,
        Tag.CHARSET,
        Tag.NATURAL_LANGUAGE,
        Tag.MIME_MEDIA_TYPE,
    }
)
_OUT_OF_BAND_TAGS = frozenset({Tag.UNSUPPORTED, Tag.UNKNOWN, Tag.NO_VALUE})


class IppError(Exception):
    """Base class for every error raised by this module.

    ``str(error)`` is the full detail, for logs and the command line.  It can
    contain whatever the peer sent (a banner from some other service, say), so
    it must never be returned to an API client.  :attr:`public` is one of a
    fixed set of categories and is safe to show to anyone.
    """

    public = "not an IPP printer"


class IppDecodeError(IppError):
    """The peer sent bytes that are not a well-formed IPP message."""


class IppTransportError(IppError):
    """The printer could not be reached, or answered with an HTTP-level error."""

    def __init__(self, message: str, public: str = "connection failed") -> None:
        super().__init__(message)
        self.public = public


class IppStatusError(IppError):
    """The printer answered with an IPP error status."""

    def __init__(self, status: int, message: str = "") -> None:
        self.status = status
        self.status_name = STATUS_NAMES.get(status, f"0x{status:04x}")
        self.status_message = message
        self.public = f"printer returned an IPP error: {self.status_name}"
        text = self.status_name
        if message:
            text = f"{text}: {message}"
        super().__init__(text)


def _transport_category(exc: BaseException) -> str:
    """The public category for a failure to exchange HTTP with a printer."""
    if isinstance(exc, TimeoutError):
        return "timed out"
    if isinstance(exc, ssl.SSLError):
        return "TLS error"
    if isinstance(exc, socket.gaierror):
        return "host not found"
    if isinstance(exc, ConnectionRefusedError):
        return "connection refused"
    if isinstance(exc, http.client.HTTPException):
        return "not an IPP printer"  # it answered, but not with HTTP
    return "connection failed"


#: Octet limits of the IPP string syntaxes PeelPrint sends (RFC 8011, 5.1).
MAX_NAME_OCTETS = 255
MAX_TEXT_OCTETS = 1023


def truncate_utf8(text: str, max_octets: int) -> str:
    """Shorten ``text`` so its UTF-8 encoding fits in ``max_octets``.

    The cut is made between characters, never inside one.
    """
    encoded = text.encode("utf-8")
    if len(encoded) <= max_octets:
        return text
    return encoded[:max_octets].decode("utf-8", "ignore")


_STRING_LIMITS = {
    Tag.NAME: MAX_NAME_OCTETS,
    Tag.NAME_WITH_LANGUAGE: MAX_NAME_OCTETS,
    Tag.TEXT: MAX_TEXT_OCTETS,
    Tag.TEXT_WITH_LANGUAGE: MAX_TEXT_OCTETS,
}


class Resolution(NamedTuple):
    """A ``resolution`` value. ``units`` is 3 for dots per inch, 4 for dots per cm."""

    x: int
    y: int
    units: int = 3

    @property
    def dpi(self) -> tuple[int, int]:
        """The resolution in dots per inch, whatever the units on the wire."""
        if self.units == 4:
            return round(self.x * 2.54), round(self.y * 2.54)
        return self.x, self.y


class IntRange(NamedTuple):
    """A ``rangeOfInteger`` value."""

    lower: int
    upper: int


class LangString(NamedTuple):
    """A ``textWithLanguage`` or ``nameWithLanguage`` value."""

    language: str
    text: str


@dataclass(frozen=True)
class Value:
    """One attribute value: an IPP value tag and its Python representation."""

    tag: int
    value: Any = None

    # Constructors for the syntaxes PeelPrint sends.
    @classmethod
    def integer(cls, value: int) -> Value:
        return cls(Tag.INTEGER, int(value))

    @classmethod
    def enum(cls, value: int) -> Value:
        return cls(Tag.ENUM, int(value))

    @classmethod
    def boolean(cls, value: bool) -> Value:
        return cls(Tag.BOOLEAN, bool(value))

    @classmethod
    def keyword(cls, value: str) -> Value:
        return cls(Tag.KEYWORD, value)

    @classmethod
    def name(cls, value: str) -> Value:
        return cls(Tag.NAME, value)

    @classmethod
    def text(cls, value: str) -> Value:
        return cls(Tag.TEXT, value)

    @classmethod
    def uri(cls, value: str) -> Value:
        return cls(Tag.URI, value)

    @classmethod
    def charset(cls, value: str) -> Value:
        return cls(Tag.CHARSET, value)

    @classmethod
    def language(cls, value: str) -> Value:
        return cls(Tag.NATURAL_LANGUAGE, value)

    @classmethod
    def mime(cls, value: str) -> Value:
        return cls(Tag.MIME_MEDIA_TYPE, value)

    @classmethod
    def resolution(cls, x: int, y: int, units: int = 3) -> Value:
        return cls(Tag.RESOLUTION, Resolution(int(x), int(y), int(units)))

    @classmethod
    def int_range(cls, lower: int, upper: int) -> Value:
        return cls(Tag.RANGE_OF_INTEGER, IntRange(int(lower), int(upper)))

    @classmethod
    def collection(cls, members: dict[str, Value | list[Value]]) -> Value:
        """Build a collection; each member may be one value or a list of values."""
        normalised = {
            key: list(val) if isinstance(val, list | tuple) else [val]
            for key, val in members.items()
        }
        return cls(Tag.BEG_COLLECTION, normalised)

    @classmethod
    def no_value(cls) -> Value:
        return cls(Tag.NO_VALUE, None)

    def plain(self) -> Any:
        """The value without its tag; collections become ``{name: [plain, ...]}``."""
        if self.tag == Tag.BEG_COLLECTION:
            return {key: [v.plain() for v in vals] for key, vals in self.value.items()}
        return self.value


@dataclass
class Attribute:
    """A named attribute with one or more values (``1setOf``)."""

    name: str
    values: list[Value]

    def __init__(self, name: str, values: Value | list[Value]) -> None:
        self.name = name
        self.values = list(values) if isinstance(values, list | tuple) else [values]

    def plain(self) -> list[Any]:
        return [v.plain() for v in self.values]


@dataclass
class Group:
    """An attribute group: a delimiter tag and its attributes, in order."""

    tag: int
    attributes: list[Attribute] = field(default_factory=list)

    def get(self, name: str) -> Attribute | None:
        for attr in self.attributes:
            if attr.name == name:
                return attr
        return None

    def to_dict(self) -> dict[str, list[Any]]:
        """``{name: [plain values]}``. Later duplicates of a name are ignored."""
        out: dict[str, list[Any]] = {}
        for attr in self.attributes:
            out.setdefault(attr.name, attr.plain())
        return out


@dataclass
class Message:
    """An IPP request or response.

    ``code`` is the operation id in a request and the status code in a
    response.  ``data`` is whatever follows the end-of-attributes tag (the
    document, for Print-Job).
    """

    code: int
    request_id: int = 1
    groups: list[Group] = field(default_factory=list)
    data: bytes = b""
    version: tuple[int, int] = (2, 0)

    def group(self, tag: int) -> Group | None:
        """The first group with this delimiter tag."""
        for group in self.groups:
            if group.tag == tag:
                return group
        return None

    def groups_of(self, tag: int) -> list[Group]:
        return [g for g in self.groups if g.tag == tag]

    def first(self, tag: int, name: str, default: Any = None) -> Any:
        """The first plain value of attribute ``name`` in the first ``tag`` group."""
        group = self.group(tag)
        attr = group.get(name) if group else None
        if attr is None or not attr.values:
            return default
        return attr.values[0].plain()


# ---------------------------------------------------------------------------
# Encoding
# ---------------------------------------------------------------------------


def _encode_datetime(value: datetime) -> bytes:
    offset = value.utcoffset() or timedelta(0)
    minutes = int(offset.total_seconds() // 60)
    sign = b"+" if minutes >= 0 else b"-"
    minutes = abs(minutes)
    return (
        struct.pack(
            ">HBBBBBB",
            value.year,
            value.month,
            value.day,
            value.hour,
            value.minute,
            value.second,
            value.microsecond // 100_000,
        )
        + sign
        + bytes((minutes // 60, minutes % 60))
    )


def _encode_scalar(tag: int, value: Any) -> bytes:
    try:
        if tag in (Tag.INTEGER, Tag.ENUM):
            return struct.pack(">i", value)
        if tag == Tag.BOOLEAN:
            return b"\x01" if value else b"\x00"
        if tag in _OUT_OF_BAND_TAGS:
            return b""
        if tag == Tag.RESOLUTION:
            return struct.pack(">iib", value[0], value[1], value[2])
        if tag == Tag.RANGE_OF_INTEGER:
            return struct.pack(">ii", value[0], value[1])
        if tag == Tag.DATE_TIME:
            return _encode_datetime(value)
        # Every name and text value that leaves this process passes through
        # here, so this is the one place their octet limits are enforced.
        if tag in (Tag.TEXT_WITH_LANGUAGE, Tag.NAME_WITH_LANGUAGE):
            lang = value[0].encode("utf-8")
            text = truncate_utf8(value[1], _STRING_LIMITS[tag]).encode("utf-8")
            return struct.pack(">H", len(lang)) + lang + struct.pack(">H", len(text)) + text
        if isinstance(value, str):
            if tag in _STRING_LIMITS:
                value = truncate_utf8(value, _STRING_LIMITS[tag])
            return value.encode("utf-8")
        if isinstance(value, bytes | bytearray):
            return bytes(value)
    except (struct.error, TypeError, IndexError, AttributeError) as exc:
        raise ValueError(f"cannot encode {value!r} with value tag 0x{tag:02x}: {exc}") from exc
    raise ValueError(f"cannot encode {value!r} with value tag 0x{tag:02x}")


def _put(out: bytearray, tag: int, name: bytes, value: bytes) -> None:
    if len(name) > 0x7FFF or len(value) > 0x7FFF:
        raise ValueError("IPP attribute name or value longer than 32767 bytes")
    out.append(tag)
    out += struct.pack(">H", len(name))
    out += name
    out += struct.pack(">H", len(value))
    out += value


def _encode_value(out: bytearray, name: str, value: Value) -> None:
    if value.tag == Tag.BEG_COLLECTION:
        _put(out, Tag.BEG_COLLECTION, name.encode("utf-8"), b"")
        for member, member_values in value.value.items():
            _put(out, Tag.MEMBER_ATTR_NAME, b"", member.encode("utf-8"))
            for member_value in member_values:
                _encode_value(out, "", member_value)
        _put(out, Tag.END_COLLECTION, b"", b"")
    else:
        _put(out, value.tag, name.encode("utf-8"), _encode_scalar(value.tag, value.value))


def encode(message: Message) -> bytes:
    """Serialise a message, including any document data, to bytes."""
    out = bytearray(
        struct.pack(
            ">BBHI",
            message.version[0],
            message.version[1],
            message.code,
            message.request_id,
        )
    )
    for group in message.groups:
        out.append(group.tag)
        for attr in group.attributes:
            if not attr.values:
                raise ValueError(f"attribute {attr.name!r} has no values")
            for index, value in enumerate(attr.values):
                # Additional values of a 1setOf carry an empty name.
                _encode_value(out, attr.name if index == 0 else "", value)
    out.append(Tag.END)
    out += message.data
    return bytes(out)


# ---------------------------------------------------------------------------
# Decoding
# ---------------------------------------------------------------------------


def _decode_datetime(raw: bytes) -> datetime | bytes:
    if len(raw) != 11:
        return raw
    year, month, day, hour, minute, second, deci = struct.unpack(">HBBBBBB", raw[:8])
    offset = timedelta(hours=raw[9], minutes=raw[10])
    if raw[8:9] == b"-":
        offset = -offset
    try:
        return datetime(
            year, month, day, hour, minute, min(second, 59), deci * 100_000, timezone(offset)
        )
    except ValueError:
        return raw


def _decode_scalar(tag: int, raw: bytes) -> Any:
    try:
        if tag in (Tag.INTEGER, Tag.ENUM):
            return struct.unpack(">i", raw)[0]
        if tag == Tag.BOOLEAN:
            if len(raw) != 1:
                raise IppDecodeError("boolean value is not one byte long")
            return raw != b"\x00"
        if tag in _OUT_OF_BAND_TAGS:
            return None
        if tag == Tag.RESOLUTION:
            return Resolution(*struct.unpack(">iib", raw))
        if tag == Tag.RANGE_OF_INTEGER:
            return IntRange(*struct.unpack(">ii", raw))
        if tag == Tag.DATE_TIME:
            return _decode_datetime(raw)
        if tag in (Tag.TEXT_WITH_LANGUAGE, Tag.NAME_WITH_LANGUAGE):
            (lang_len,) = struct.unpack_from(">H", raw, 0)
            lang = raw[2 : 2 + lang_len]
            (text_len,) = struct.unpack_from(">H", raw, 2 + lang_len)
            text = raw[4 + lang_len : 4 + lang_len + text_len]
            if len(lang) != lang_len or len(text) != text_len:
                raise IppDecodeError("truncated string-with-language value")
            return LangString(lang.decode("utf-8", "replace"), text.decode("utf-8", "replace"))
    except struct.error as exc:
        raise IppDecodeError(f"malformed value for tag 0x{tag:02x}") from exc
    if tag in _STRING_TAGS:
        return raw.decode("utf-8", "replace")
    return raw


class _Reader:
    def __init__(self, data: bytes, pos: int) -> None:
        self.data = data
        self.pos = pos

    def byte(self) -> int:
        if self.pos >= len(self.data):
            raise IppDecodeError("message ends before the end-of-attributes tag")
        value = self.data[self.pos]
        self.pos += 1
        return value

    def field(self) -> bytes:
        """A 2-byte length followed by that many bytes."""
        end = self.pos + 2
        if end > len(self.data):
            raise IppDecodeError("truncated length field")
        (length,) = struct.unpack_from(">H", self.data, self.pos)
        self.pos = end
        end = self.pos + length
        if end > len(self.data):
            raise IppDecodeError("truncated attribute name or value")
        raw = self.data[self.pos : end]
        self.pos = end
        return raw


def _decode_collection(reader: _Reader, depth: int) -> dict[str, list[Value]]:
    if depth > _MAX_COLLECTION_DEPTH:
        raise IppDecodeError("collections nested too deeply")
    members: dict[str, list[Value]] = {}
    current: list[Value] | None = None
    while True:
        tag = reader.byte()
        if tag < 0x10:
            raise IppDecodeError("delimiter tag inside a collection")
        reader.field()  # member entries always carry an empty name
        raw = reader.field()
        if tag == Tag.END_COLLECTION:
            return members
        if tag == Tag.MEMBER_ATTR_NAME:
            current = members.setdefault(raw.decode("utf-8", "replace"), [])
            continue
        if current is None:
            raise IppDecodeError("collection member value without a member name")
        if tag == Tag.BEG_COLLECTION:
            current.append(Value(tag, _decode_collection(reader, depth + 1)))
        else:
            current.append(Value(tag, _decode_scalar(tag, raw)))


def decode(data: bytes) -> Message:
    """Parse a message. Bytes after the end-of-attributes tag become ``data``."""
    if len(data) < 9:
        raise IppDecodeError("message shorter than the IPP header")
    major, minor, code, request_id = struct.unpack_from(">BBHI", data, 0)
    message = Message(code=code, request_id=request_id, version=(major, minor))
    reader = _Reader(data, 8)
    group: Group | None = None
    attribute: Attribute | None = None
    while True:
        tag = reader.byte()
        if tag == Tag.END:
            break
        if tag < 0x10:
            group = Group(tag)
            attribute = None
            message.groups.append(group)
            continue
        name = reader.field()
        raw = reader.field()
        if tag == Tag.BEG_COLLECTION:
            value = Value(tag, _decode_collection(reader, 1))
        else:
            value = Value(tag, _decode_scalar(tag, raw))
        if group is None:
            raise IppDecodeError("attribute before the first group tag")
        if name:
            attribute = Attribute(name.decode("utf-8", "replace"), [value])
            group.attributes.append(attribute)
        elif attribute is None:
            raise IppDecodeError("additional value without a preceding attribute")
        else:
            attribute.values.append(value)
    message.data = bytes(data[reader.pos :])
    return message


# ---------------------------------------------------------------------------
# Client
# ---------------------------------------------------------------------------

_request_ids = itertools.count(1)

_HTTP_HINTS = {
    400: "bad request (CUPS rejects unknown Host names; add a ServerAlias in cupsd.conf)",
    401: "the print server requires authentication, which PeelPrint does not support",
    403: "forbidden (on CUPS, allow this host with 'cupsctl --remote-any' or a <Location> rule)",
    404: "no such printer or queue at this URI",
    426: "the print server requires encryption; use an ipps:// URI",
}

#: Attributes requested from Get-Jobs.
JOB_ATTRIBUTES = [
    "job-id",
    "job-name",
    "job-state",
    "job-state-reasons",
    "job-originating-user-name",
    "time-at-creation",
    "time-at-completed",
    "date-time-at-creation",
    "date-time-at-completed",
]


@dataclass(frozen=True)
class PrintResult:
    """What a printer said in answer to Print-Job."""

    job_id: int
    job_uri: str | None
    job_state: str
    job_state_reasons: list[str]
    status: str
    unsupported: list[str]


def parse_printer_uri(uri: str) -> tuple[str, str, int, str]:
    """Split a printer URI into ``(http scheme, host, port, path)``.

    ``ipp`` and ``ipps`` default to port 631; ``http`` and ``https`` are
    accepted too, with their usual default ports.
    """
    parts = urlsplit(uri)
    scheme = parts.scheme.lower()
    if scheme not in ("ipp", "ipps", "http", "https"):
        raise ValueError(f"unsupported printer URI scheme {parts.scheme!r} (use ipp:// or ipps://)")
    if not parts.hostname:
        raise ValueError("printer URI has no host")
    if parts.username or parts.password:
        raise ValueError("printer URIs with embedded credentials are not supported")
    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError("printer URI has an invalid port") from exc
    secure = scheme in ("ipps", "https")
    if port is None:
        port = 631 if scheme in ("ipp", "ipps") else (443 if secure else 80)
    path = parts.path or "/"
    if parts.query:
        path = f"{path}?{parts.query}"
    return ("https" if secure else "http"), parts.hostname, port, path


class IppClient:
    """Talks to one printer (or CUPS queue) over IPP."""

    def __init__(
        self,
        uri: str,
        *,
        timeout: float = 10.0,
        user: str = "peelprint",
        tls_verify: bool = True,
    ) -> None:
        self.uri = uri
        self.timeout = timeout
        self.user = user
        self.tls_verify = tls_verify
        self._scheme, self._host, self._port, self._path = parse_printer_uri(uri)
        host = f"[{self._host}]" if ":" in self._host else self._host
        ipp_scheme = "ipps" if self._scheme == "https" else "ipp"
        #: The ``printer-uri`` operation attribute, always in ipp(s):// form.
        self.printer_uri = f"{ipp_scheme}://{host}:{self._port}{self._path}"

    # -- transport ---------------------------------------------------------

    def _connection(self) -> http.client.HTTPConnection:
        if self._scheme == "https":
            context = ssl.create_default_context()
            if not self.tls_verify:
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
            return http.client.HTTPSConnection(
                self._host, self._port, timeout=self.timeout, context=context
            )
        return http.client.HTTPConnection(self._host, self._port, timeout=self.timeout)

    def _post(self, body: bytes) -> bytes:
        connection = self._connection()
        try:
            connection.request(
                "POST",
                self._path,
                body=body,
                headers={"Content-Type": "application/ipp", "Accept": "application/ipp"},
            )
            response = connection.getresponse()
            payload = response.read(MAX_RESPONSE_BYTES + 1)
        except (OSError, http.client.HTTPException) as exc:
            reason = str(exc) or exc.__class__.__name__
            raise IppTransportError(
                f"cannot reach {self.uri}: {reason}", _transport_category(exc)
            ) from exc
        finally:
            connection.close()
        if response.status != 200:
            hint = _HTTP_HINTS.get(response.status, response.reason or "unexpected response")
            raise IppTransportError(
                f"{self.uri} answered HTTP {response.status}: {hint}", "not an IPP printer"
            )
        if len(payload) > MAX_RESPONSE_BYTES:
            raise IppTransportError(
                f"{self.uri} sent an IPP response larger than 16 MB", "not an IPP printer"
            )
        return payload

    def get_ppd(self, max_bytes: int) -> bytes | None:
        """The queue's PPD file, for a CUPS queue (``/printers/<name>``).

        CUPS serves it at the queue's path plus ``.ppd``. None for any other
        printer, or when there is no PPD (a driverless queue) or no answer:
        the PPD only adds driver options, so its absence is not an error.
        """
        segments = self._path.split("?")[0].strip("/").split("/")
        if len(segments) != 2 or segments[0] not in ("printers", "classes"):
            return None
        connection = self._connection()
        try:
            connection.request("GET", f"/{segments[0]}/{segments[1]}.ppd")
            response = connection.getresponse()
            if response.status != 200:
                return None
            payload = response.read(max_bytes + 1)
        except (OSError, http.client.HTTPException):
            return None
        finally:
            connection.close()
        return payload if len(payload) <= max_bytes else None

    def request(
        self,
        operation: int,
        operation_attributes: list[Attribute] | None = None,
        job_attributes: list[Attribute] | None = None,
        data: bytes = b"",
    ) -> Message:
        """Send one request and return the response; raise on an IPP error status."""
        op_group = Group(
            Tag.OPERATION,
            [
                Attribute("attributes-charset", Value.charset("utf-8")),
                Attribute("attributes-natural-language", Value.language("en")),
                Attribute("printer-uri", Value.uri(self.printer_uri)),
                Attribute("requesting-user-name", Value.name(self.user)),
                *(operation_attributes or []),
            ],
        )
        groups = [op_group]
        if job_attributes:
            groups.append(Group(Tag.JOB, list(job_attributes)))
        message = Message(code=operation, request_id=next(_request_ids), groups=groups, data=data)
        response = decode(self._post(encode(message)))
        if response.code >= 0x0100:
            raise IppStatusError(
                response.code, _text(response.first(Tag.OPERATION, "status-message", ""))
            )
        return response

    # -- operations --------------------------------------------------------

    def get_printer_attributes(self, requested: list[str] | None = None) -> dict[str, list[Any]]:
        """Get-Printer-Attributes, as ``{name: [plain values]}``.

        ``media-col-database`` is requested by name because IPP Everywhere
        printers leave it out of ``all``.
        """
        names = requested or ["all", "media-col-database"]
        response = self.request(
            Op.GET_PRINTER_ATTRIBUTES,
            [Attribute("requested-attributes", [Value.keyword(n) for n in names])],
        )
        group = response.group(Tag.PRINTER)
        return group.to_dict() if group else {}

    def print_job(
        self,
        document: bytes,
        document_format: str,
        job_name: str,
        job_attributes: list[Attribute] | None = None,
    ) -> PrintResult:
        """Print-Job: submit a single-document job."""
        response = self.request(
            Op.PRINT_JOB,
            [
                Attribute("job-name", Value.name(job_name)),
                Attribute("document-format", Value.mime(document_format)),
            ],
            job_attributes,
            document,
        )
        job = response.group(Tag.JOB)
        attrs = job.to_dict() if job else {}
        job_id = (attrs.get("job-id") or [None])[0]
        if not isinstance(job_id, int):
            raise IppDecodeError("Print-Job response carries no job-id")
        unsupported = [
            attr.name for group in response.groups_of(Tag.UNSUPPORTED_GROUP)
            for attr in group.attributes
        ]
        state = (attrs.get("job-state") or [None])[0]
        return PrintResult(
            job_id=job_id,
            job_uri=(attrs.get("job-uri") or [None])[0],
            job_state=JOB_STATES.get(state, "unknown"),
            job_state_reasons=[_text(r) for r in attrs.get("job-state-reasons", [])],
            status=STATUS_NAMES.get(response.code, f"0x{response.code:04x}"),
            unsupported=unsupported,
        )

    def get_jobs(self, which: str = "not-completed", limit: int | None = None) -> list[dict]:
        """Get-Jobs for every user; returns one normalised dict per job."""
        attributes = [
            Attribute("which-jobs", Value.keyword(which)),
            Attribute("my-jobs", Value.boolean(False)),
            Attribute("requested-attributes", [Value.keyword(n) for n in JOB_ATTRIBUTES]),
        ]
        if limit is not None:
            attributes.insert(0, Attribute("limit", Value.integer(limit)))
        response = self.request(Op.GET_JOBS, attributes)
        return [_job_summary(group.to_dict()) for group in response.groups_of(Tag.JOB)]

    def cancel_job(self, job_id: int) -> None:
        """Cancel-Job. Raises :class:`IppStatusError` if the printer refuses."""
        self.request(Op.CANCEL_JOB, [Attribute("job-id", Value.integer(job_id))])

    def cups_get_printers(self) -> list[dict[str, list[Any]]]:
        """CUPS-Get-Printers: the queues on a CUPS server (``peelprint discover``)."""
        names = [
            "printer-name",
            "printer-uri-supported",
            "printer-info",
            "printer-location",
            "printer-make-and-model",
            "printer-state",
        ]
        response = self.request(
            Op.CUPS_GET_PRINTERS,
            [Attribute("requested-attributes", [Value.keyword(n) for n in names])],
        )
        return [group.to_dict() for group in response.groups_of(Tag.PRINTER)]


def _text(value: Any) -> str:
    """A display string for a text/name value that may carry a language."""
    if isinstance(value, LangString):
        return value.text
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return "" if value is None else str(value)


def _timestamp(attrs: dict[str, list[Any]], which: str) -> str | None:
    """ISO 8601 time for ``time-at-<which>``, or None when it cannot be known.

    ``date-time-at-*`` is preferred.  ``time-at-*`` is seconds since the
    printer booted on a real printer and is useless without its uptime, but
    CUPS reports seconds since the Unix epoch, which is recognisable by size.
    """
    stamp = (attrs.get(f"date-time-at-{which}") or [None])[0]
    if isinstance(stamp, datetime):
        return stamp.astimezone(UTC).isoformat(timespec="seconds")
    seconds = (attrs.get(f"time-at-{which}") or [None])[0]
    if isinstance(seconds, int) and seconds > 1_000_000_000:
        return datetime.fromtimestamp(seconds, UTC).isoformat(timespec="seconds")
    return None


def _job_summary(attrs: dict[str, list[Any]]) -> dict:
    state = (attrs.get("job-state") or [None])[0]
    return {
        "id": (attrs.get("job-id") or [None])[0],
        "name": _text((attrs.get("job-name") or [""])[0]),
        "state": JOB_STATES.get(state, "unknown"),
        "state_reasons": [_text(r) for r in attrs.get("job-state-reasons", [])],
        "user": _text((attrs.get("job-originating-user-name") or [""])[0]),
        "created": _timestamp(attrs, "creation"),
        "completed": _timestamp(attrs, "completed"),
    }
