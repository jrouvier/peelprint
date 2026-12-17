"""The HTTP server: static files, authentication, CSRF defence and API plumbing.

Built on :class:`http.server.ThreadingHTTPServer`.  Request handling never
starts a subprocess (DESIGN.md, D3 and section 8).
"""

from __future__ import annotations

import base64
import binascii
import functools
import hashlib
import hmac
import ipaddress
import logging
import secrets
import signal
import socket
import socketserver
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from . import __version__, api
from .config import AuthConfig, Config
from .printers import Catalog, PrinterRegistry
from .store import Store

__all__ = [
    "MAX_BODY_BYTES",
    "PeelPrintServer",
    "RateLimiter",
    "allowed_host_names",
    "build_app",
    "check_host",
    "check_origin",
    "hash_password",
    "make_server",
    "serve",
    "verify_password",
]

log = logging.getLogger(__name__)
access_log = logging.getLogger("peelprint.http")

#: The largest request body any route accepts; each route has its own limit
#: (:func:`peelprint.api.body_limit`), most of them far smaller.
MAX_BODY_BYTES = max(api.MAX_ASSET_BODY_BYTES, api.MAX_QUEUE_BODY_BYTES)
#: Bodies larger than this count as "large": at most LARGE_BODY_SLOTS of them
#: are read and processed at a time, so a burst of big requests cannot grow
#: the process without bound.
LARGE_BODY_BYTES = 1024 * 1024
LARGE_BODY_SLOTS = 2
#: How long a large request waits for a slot before it is told to retry.
LARGE_BODY_WAIT_SECONDS = 3.0
#: A request body must arrive within this many seconds in total.
BODY_READ_SECONDS = 60.0
#: After refusing a request unread, up to this much of its body is read and
#: thrown away (never stored), so the client sees the error response instead
#: of a reset connection.
MAX_DISCARD_BYTES = 32 * 1024 * 1024
LINGER_SECONDS = 10.0
LINGER_IDLE_SECONDS = 2.0
PBKDF2_ITERATIONS = 600_000

CONTENT_SECURITY_POLICY = (
    "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'"
)

STATIC_DIR = Path(__file__).parent / "static"

#: Explicit MIME types, so behaviour does not depend on the host's mime.types.
MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".wasm": "application/wasm",
    ".pbm": "image/x-portable-bitmap",
}

SAFE_METHODS = frozenset({"GET", "HEAD"})
_DEFAULT_PORTS = {"http": 80, "https": 443}


# ---------------------------------------------------------------------------
# Passwords (optional basic auth)
# ---------------------------------------------------------------------------


def hash_password(
    password: str, *, iterations: int = PBKDF2_ITERATIONS, salt: bytes | None = None
) -> str:
    """Return ``pbkdf2_sha256$<iterations>$<salt>$<hash>`` (salt and hash in base64)."""
    salt = secrets.token_bytes(16) if salt is None else salt
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return "pbkdf2_sha256${}${}${}".format(
        iterations,
        base64.b64encode(salt).decode("ascii"),
        base64.b64encode(digest).decode("ascii"),
    )


def verify_password(password: str, encoded: str) -> bool:
    """Check a password against a :func:`hash_password` string, in constant time."""
    try:
        scheme, iterations_text, salt_text, hash_text = encoded.split("$")
        if scheme != "pbkdf2_sha256":
            return False
        iterations = int(iterations_text)
        salt = base64.b64decode(salt_text, validate=True)
        expected = base64.b64decode(hash_text, validate=True)
    except (ValueError, binascii.Error):
        return False
    if not 1 <= iterations <= 10_000_000 or not expected:
        return False
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return hmac.compare_digest(digest, expected)


class RateLimiter:
    """A token bucket per key: ``rate`` events per second, bursts of ``burst``."""

    def __init__(self, rate: float, burst: float | None = None) -> None:
        self.rate = rate
        self.burst = max(1.0, rate) if burst is None else burst
        self._buckets: dict[str, tuple[float, float]] = {}
        self._lock = threading.Lock()

    def check(self, key: str, now: float | None = None) -> float | None:
        """Take a token. Returns None if allowed, else the seconds until one is free."""
        if self.rate <= 0:
            return None
        now = time.monotonic() if now is None else now
        with self._lock:
            tokens, stamp = self._buckets.get(key, (self.burst, now))
            tokens = min(self.burst, tokens + (now - stamp) * self.rate)
            if tokens >= 1.0:
                self._buckets[key] = (tokens - 1.0, now)
                allowed = True
            else:
                self._buckets[key] = (tokens, now)
                allowed = False
            if len(self._buckets) > 4096:
                self._prune(now)
        return None if allowed else (1.0 - tokens) / self.rate

    def _prune(self, now: float) -> None:
        """Forget keys whose bucket has refilled; they behave like new keys."""
        full_after = self.burst / self.rate
        self._buckets = {
            key: value for key, value in self._buckets.items() if now - value[1] < full_after
        }


class Authenticator:
    """HTTP basic auth against one configured user."""

    def __init__(self, auth: AuthConfig) -> None:
        self.auth = auth
        # PBKDF2 is slow by design; remember the header that last verified so
        # it is computed once per credential, not once per request.
        self._verified: bytes | None = None
        self._lock = threading.Lock()
        # At most a burst of 10 password checks per client, refilled every 5 s.
        self._attempts = RateLimiter(0.2, 10)

    def check(self, header: str | None, client: str) -> str:
        """Return ``"ok"``, ``"denied"`` or ``"throttled"``."""
        if not header or not header[:6].lower() == "basic ":
            return "denied"
        fingerprint = hashlib.sha256(header.encode("utf-8", "replace")).digest()
        if self._verified is not None and hmac.compare_digest(fingerprint, self._verified):
            return "ok"
        try:
            decoded = base64.b64decode(header[6:].strip(), validate=True).decode("utf-8")
        except (binascii.Error, ValueError):
            return "denied"
        user, sep, password = decoded.partition(":")
        if not sep:
            return "denied"
        if self._attempts.check(client) is not None:
            return "throttled"
        user_ok = hmac.compare_digest(user.encode("utf-8"), self.auth.user.encode("utf-8"))
        with self._lock:  # one PBKDF2 at a time keeps a burst from pinning every core
            password_ok = verify_password(password, self.auth.password_hash)
        if user_ok and password_ok:
            self._verified = fingerprint
            return "ok"
        return "denied"


# ---------------------------------------------------------------------------
# Host header (DNS rebinding)
# ---------------------------------------------------------------------------


def _expand_names(candidates: list[str]) -> set[str]:
    """Each name, its short form and ``<short>.local``, lower-case."""
    names = set()
    for name in candidates:
        name = name.strip().rstrip(".").lower()
        if name:
            names.add(name)
            short = name.split(".", 1)[0]
            names.add(short)
            names.add(f"{short}.local")
    return names


def _hostname_names() -> frozenset[str]:
    """This machine's host name and mDNS name. Never blocks on the network."""
    try:
        return frozenset(_expand_names([socket.gethostname()]))
    except OSError:
        return frozenset()


@functools.lru_cache(maxsize=1)
def _machine_names() -> frozenset[str]:
    """Names this machine goes by: its host name, FQDN and mDNS name.

    ``getfqdn`` does a reverse DNS lookup, which can stall for many seconds
    on a badly configured network; the server therefore calls this from a
    background thread, never while starting up.
    """
    candidates = []
    try:
        candidates.append(socket.gethostname())
    except OSError:
        pass
    try:
        candidates.append(socket.getfqdn())
    except OSError:
        pass
    return frozenset(_expand_names(candidates))


def _bare_host(value: str) -> str | None:
    """The lower-case host of ``host``, ``host:port`` or ``[v6]:port``, without the port."""
    parsed = _host_parts(value)
    if parsed is None:
        return None
    return parsed[0].rstrip(".")


def allowed_host_names(config: Config, *, resolve_fqdn: bool = True) -> frozenset[str]:
    """Every name a request's ``Host`` header may carry (IP literals aside).

    ``localhost``, this machine's host name, FQDN and ``<hostname>.local``,
    the hosts of ``trusted_origins``, and the ``allowed_hosts`` setting.  A
    ``"*"`` in ``allowed_hosts`` is kept as is and turns the check off.
    With ``resolve_fqdn=False`` the FQDN (a DNS lookup) is left out.
    """
    names = {"localhost", *(_machine_names() if resolve_fqdn else _hostname_names())}
    for origin in config.trusted_origins:
        if "://" in origin:
            parts = _origin_parts(origin)
            host = parts[1] if parts else None
        else:
            host = _bare_host(origin)
        if host:
            names.add(host.rstrip("."))
    for entry in config.allowed_hosts:
        if entry == "*":
            names.add("*")
            continue
        host = _bare_host(entry)
        if host:
            names.add(host)
    return frozenset(names)


def check_host(header: str | None, allowed: frozenset[str]) -> str | None:
    """Defence against DNS rebinding: is this ``Host`` header one of our names?

    Returns None when the request may proceed, otherwise the host that was
    refused (for the log and the error message).

    A page on ``evil.example`` can point that name at this server's address
    and then talk to it "same-origin"; the only thing that gives it away is
    the ``Host`` header, which still says ``evil.example``.  IP literals are
    always accepted (a rebinding attack needs a name), and the port is never
    compared.
    """
    if "*" in allowed:
        return None
    if not header or not header.strip():
        return "(no Host header)"
    host = _bare_host(header)
    if host is None:
        return header.strip()[:100]
    if host in allowed:
        return None
    try:
        ipaddress.ip_address(host)
    except ValueError:
        return host[:100]
    return None


# ---------------------------------------------------------------------------
# CSRF
# ---------------------------------------------------------------------------


def _origin_parts(url: str) -> tuple[str, str, int] | None:
    """``(scheme, host, port)`` of an Origin or Referer value, or None."""
    try:
        parts = urlsplit(url.strip())
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in _DEFAULT_PORTS or not parts.hostname:
        return None
    return scheme, parts.hostname.lower(), port or _DEFAULT_PORTS[scheme]


def _host_parts(host: str) -> tuple[str, int | None] | None:
    """``(host, port)`` of a Host header or a scheme-less trusted origin."""
    try:
        parts = urlsplit("//" + host.strip())
        port = parts.port
    except ValueError:
        return None
    if not parts.hostname or parts.path or parts.query or parts.username:
        return None
    return parts.hostname.lower(), port


def _matches_host(origin: tuple[str, str, int], host: str | None) -> bool:
    if not host:
        return False
    parsed = _host_parts(host)
    if parsed is None or parsed[0] != origin[1]:
        return False
    if parsed[1] is None:
        return origin[2] == _DEFAULT_PORTS[origin[0]]
    return parsed[1] == origin[2]


def check_origin(method: str, headers: Any, trusted_origins: tuple[str, ...] = ()) -> str | None:
    """CSRF defence for mutating requests (DESIGN.md, section 8).

    Returns None when the request may proceed, otherwise the reason it is
    refused.  A mutating request is accepted when its ``Origin`` (or, if that
    header is absent, its ``Referer``) names the same host and port as the
    ``Host`` header, or matches an entry in ``trusted_origins``.

    A request with neither header did not come from a browser page (browsers
    always send ``Origin`` on cross-origin POST, PUT and DELETE), so scripts
    and ``curl`` keep working; it is still refused if the browser-only
    ``Sec-Fetch-Site`` header says it is cross-site.
    """
    if method in SAFE_METHODS:
        return None
    source = headers.get("Origin")
    which = "Origin"
    if source is None:
        source = headers.get("Referer")
        which = "Referer"
    if source is None:
        site = (headers.get("Sec-Fetch-Site") or "").strip().lower()
        if site and site not in ("same-origin", "none"):
            return f"cross-site request refused (Sec-Fetch-Site: {site})"
        return None
    origin = _origin_parts(source)
    if origin is None:
        return f"request refused: unusable {which} header {source[:100]!r}"
    if _matches_host(origin, headers.get("Host")):
        return None
    for trusted in trusted_origins:
        if "://" in trusted:
            if _origin_parts(trusted) == origin:
                return None
        elif _matches_host(origin, trusted):
            return None
    return (
        f"cross-origin request refused: {which} {source[:100]!r} does not match "
        f"Host {headers.get('Host')!r}; add the origin to trusted_origins if this is "
        "your reverse proxy"
    )


# ---------------------------------------------------------------------------
# Static files
# ---------------------------------------------------------------------------


def resolve_static(root: Path, url_path: str) -> Path | None:
    """Map a URL path to a file under ``root``, or None if there is no such file."""
    relative = url_path.lstrip("/")
    if relative == "" or relative.endswith("/"):
        relative += "index.html"
    segments = relative.split("/")
    for segment in segments:
        if not segment or segment.startswith(".") or "\\" in segment or "\x00" in segment:
            return None
    try:
        base = root.resolve()
        candidate = base.joinpath(*segments).resolve()
    except (OSError, ValueError):
        return None
    if not candidate.is_relative_to(base) or not candidate.is_file():
        return None
    return candidate


def static_response(root: Path, url_path: str, headers: Any) -> api.Response:
    path = resolve_static(root, url_path)
    if path is None:
        if url_path in ("", "/") or url_path.endswith("/index.html"):
            message = "PeelPrint is running, but its web interface is not installed.\n"
        else:
            message = "Not found.\n"
        return api.Response(404, message.encode(), "text/plain; charset=utf-8")
    try:
        stat = path.stat()
        etag = f'"{stat.st_mtime_ns:x}-{stat.st_size:x}"'
        cache = {"Cache-Control": "no-cache", "ETag": etag}
        if headers.get("If-None-Match") == etag:
            return api.Response(304, b"", MIME_TYPES.get(path.suffix.lower(), ""), cache)
        data = path.read_bytes()
    except OSError:
        return api.Response(404, b"Not found.\n", "text/plain; charset=utf-8")
    content_type = MIME_TYPES.get(path.suffix.lower(), "application/octet-stream")
    return api.Response(200, data, content_type, cache)


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = f"PeelPrint/{__version__}"
    sys_version = ""
    #: Idle and slow connections are dropped after this many seconds.
    timeout = 30

    server: PeelPrintServer

    def do_GET(self) -> None:
        self._handle()

    do_HEAD = do_POST = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_GET

    # -- request processing ------------------------------------------------

    def _handle(self) -> None:
        try:
            response = self._respond()
        except (ConnectionError, TimeoutError):
            self.close_connection = True
            return
        except Exception:
            log.exception("unhandled error serving %s %s", self.command, self.path)
            response = api.error_response(
                api.ApiError(500, "internal_error", "internal server error")
            )
            self.close_connection = True
        try:
            self._send(response)
            if self._body_unread:
                self._linger()
        except (OSError, ValueError):
            self.close_connection = True

    #: Set when a request is refused before its body has been read.
    _body_unread = False

    def _reject(self, status: int, code: str, message: str, **headers: str) -> api.Response:
        # The request body, if any, has not been read, so the connection
        # cannot be reused.
        self.close_connection = True
        self._body_unread = bool(
            self.headers.get("Transfer-Encoding")
            or (self.headers.get("Content-Length") or "0").strip() not in ("", "0")
        )
        return api.error_response(api.ApiError(status, code, message, headers))

    def _linger(self) -> None:
        """Let a client that is still sending a refused body read our answer.

        Closing a socket with unread data makes the kernel reset the
        connection, and the client then reports a network error instead of the
        413 or 503 it was sent.  So: finish our side, then read and throw away
        what arrives, briefly and without keeping any of it.
        """
        connection = self.connection
        connection.shutdown(socket.SHUT_WR)
        connection.settimeout(LINGER_IDLE_SECONDS)
        deadline = time.monotonic() + LINGER_SECONDS
        remaining = MAX_DISCARD_BYTES
        while remaining > 0 and time.monotonic() < deadline:
            chunk = connection.recv(65_536)
            if not chunk:
                break
            remaining -= len(chunk)

    def _respond(self) -> api.Response:
        server = self.server
        try:
            parts = urlsplit(self.path)
            path = unquote(parts.path, errors="strict")
        except ValueError:
            return self._reject(400, "bad_request", "malformed request path")
        if "\x00" in path or not path.startswith("/"):
            return self._reject(400, "bad_request", "malformed request path")
        client = self.client_address[0]

        if path != "/healthz":
            refused_host = check_host(self.headers.get("Host"), server.allowed_hosts)
            if refused_host is not None:
                server.note_refused_host(refused_host, client)
                return self._reject(
                    421,
                    "host_not_allowed",
                    f"this server does not answer to the host name {refused_host!r}; "
                    "if that is its name or its reverse proxy, add it to allowed_hosts "
                    "in config.toml",
                )

        if server.authenticator is not None and path != "/healthz":
            verdict = server.authenticator.check(self.headers.get("Authorization"), client)
            if verdict == "throttled":
                return self._reject(
                    429, "rate_limited", "too many failed sign-in attempts", **{"Retry-After": "5"}
                )
            if verdict != "ok":
                return self._reject(
                    401,
                    "unauthorized",
                    "authentication required",
                    **{"WWW-Authenticate": 'Basic realm="PeelPrint", charset="UTF-8"'},
                )

        if self.command not in ("GET", "HEAD", "POST", "PUT", "DELETE"):
            return self._reject(405, "method_not_allowed", f"{self.command} is not supported")

        refusal = check_origin(self.command, self.headers, server.app.config.trusted_origins)
        if refusal is not None:
            log.warning("%s %s from %s: %s", self.command, path, client, refusal)
            return self._reject(403, "csrf", refusal)

        if self.headers.get("Transfer-Encoding"):
            return self._reject(411, "length_required", "send a Content-Length header")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._reject(400, "bad_request", "invalid Content-Length")
        if length < 0:
            return self._reject(400, "bad_request", "invalid Content-Length")
        limit = api.body_limit(self.command, path)
        if length > limit:
            return self._reject(
                413, "too_large", f"this request's body may be at most {_size(limit)}"
            )

        # Large bodies are read and processed a few at a time.  The slot is
        # held until the response has been built, by which time the body and
        # everything decoded from it has been released.
        large = length > LARGE_BODY_BYTES
        if large and not server.large_bodies.acquire(timeout=LARGE_BODY_WAIT_SECONDS):
            log.warning("%s %s from %s: busy with other large requests", self.command, path, client)
            return self._reject(
                503,
                "busy",
                "the server is busy with other large requests; retry shortly",
                **{"Retry-After": "2"},
            )
        try:
            return self._route(path, parts.query, self._read_body(length), client)
        finally:
            if large:
                server.large_bodies.release()

    def _route(self, path: str, query_string: str, body: bytes, client: str) -> api.Response:
        if api.is_api_path(path):
            query = {}
            for pair in query_string.split("&"):
                key, _, value = pair.partition("=")
                if key:
                    query.setdefault(unquote(key), unquote(value.replace("+", " ")))
            request = api.Request(self.command, path, query, self.headers, body, client)
            del body  # the handler may drop the request's copy; do not pin it here
            return api.dispatch(self.server.app, request)

        if self.command not in SAFE_METHODS:
            return api.error_response(
                api.ApiError(405, "method_not_allowed", "static files are read-only")
            )
        return static_response(self.server.static_dir, path, self.headers)

    def _read_body(self, length: int) -> bytes:
        """Read exactly ``length`` bytes, within :data:`BODY_READ_SECONDS` overall."""
        if length <= 65_536:
            body = self.rfile.read(length) if length else b""
            if len(body) != length:
                raise ConnectionError("client closed the connection mid-body")
            return body
        deadline = time.monotonic() + BODY_READ_SECONDS
        chunks = []
        remaining = length
        while remaining:
            chunk = self.rfile.read(min(remaining, 262_144))
            if not chunk:
                raise ConnectionError("client closed the connection mid-body")
            chunks.append(chunk)
            remaining -= len(chunk)
            if remaining and time.monotonic() > deadline:
                raise TimeoutError("request body arrived too slowly")
        return b"".join(chunks)

    def _send(self, response: api.Response) -> None:
        self.send_response(response.status)
        headers = {
            "Content-Security-Policy": CONTENT_SECURITY_POLICY,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "same-origin",
            "Cross-Origin-Resource-Policy": "same-origin",
        }
        if response.content_type:
            headers["Content-Type"] = response.content_type
        headers.update(response.headers)
        for name, value in headers.items():
            self.send_header(name, value)
        if response.status != 304:
            self.send_header("Content-Length", str(len(response.body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD" and response.status != 304:
            self.wfile.write(response.body)

    # -- logging -----------------------------------------------------------

    def log_request(self, code: Any = "-", size: Any = "-") -> None:
        path = self.path.split("?", 1)[0]
        level = logging.INFO if api.is_api_path(path) and path != "/healthz" else logging.DEBUG
        status = getattr(code, "value", code)
        access_log.log(level, "%s %s %s %s", self.client_address[0], self.command, path, status)

    def log_message(self, format: str, *args: Any) -> None:
        access_log.debug("%s %s", self.client_address[0], format % args)


def _size(count: int) -> str:
    if count >= 1024 * 1024:
        return f"{count / (1024 * 1024):g} MB"
    return f"{count // 1024} kB"


class PeelPrintServer(ThreadingHTTPServer):
    """The HTTP server plus the application state its handlers share."""

    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(self, address: tuple[str, int], app: api.App, static_dir: Path) -> None:
        if ":" in address[0]:
            self.address_family = socket.AF_INET6
        self.app = app
        self.static_dir = static_dir
        auth = app.config.auth
        self.authenticator = Authenticator(auth) if auth else None
        # The FQDN needs a reverse DNS lookup that can stall; start without it
        # and add it from a background thread.
        self.allowed_hosts = allowed_host_names(app.config, resolve_fqdn=False)
        threading.Thread(
            target=self._add_fqdn, name="peelprint-fqdn", daemon=True
        ).start()
        self.large_bodies = threading.BoundedSemaphore(LARGE_BODY_SLOTS)
        self._refused_hosts: set[str] = set()
        super().__init__(address, Handler)

    def server_bind(self) -> None:
        # HTTPServer.server_bind() calls socket.getfqdn() on the bind address: a
        # reverse DNS lookup that can stall start-up (it did on GitHub's macOS
        # runners). Nothing here uses server_name, so skip the lookup.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = str(host)
        self.server_port = port

    def _add_fqdn(self) -> None:
        try:
            self.allowed_hosts = allowed_host_names(self.app.config)
        except Exception:  # never let a name lookup take the server down
            log.debug("could not look up this machine's FQDN", exc_info=True)

    def note_refused_host(self, host: str, client: str) -> None:
        """Log a refused ``Host``: loudly the first time, quietly after that."""
        first = host not in self._refused_hosts
        if first and len(self._refused_hosts) < 256:
            self._refused_hosts.add(host)
        log.log(
            logging.WARNING if first else logging.DEBUG,
            "refused a request from %s for host %r, which is not one of this server's "
            "names. If you reach PeelPrint under that name (a DNS name, or through a "
            'reverse proxy), add it to config.toml: allowed_hosts = ["%s"]',
            client,
            host,
            host,
        )


def build_app(config: Config) -> api.App:
    """Create the store, catalog, registry and rate limiter for a configuration."""
    store = Store(config.data_dir, config.history_limit)
    if config.fonts_dir is None:
        # Created empty so there is an obvious place to drop fonts (docs/fonts.md).
        try:
            api.fonts_dir(config).mkdir(exist_ok=True)
        except OSError as exc:
            log.warning("could not create the fonts folder: %s", exc)
    catalog = Catalog.load()
    registry = PrinterRegistry(config, store, catalog)
    limiter = RateLimiter(config.print_rate_limit)
    return api.App(config, store, registry, catalog, limiter.check)


def make_server(config: Config, static_dir: Path | None = None) -> PeelPrintServer:
    """Bind the listening socket; call ``serve_forever()`` on the result."""
    app = build_app(config)
    return PeelPrintServer(
        (config.listen_host, config.listen_port), app, static_dir or STATIC_DIR
    )


def serve(config: Config) -> None:
    """Run the server until interrupted (SIGINT or SIGTERM)."""
    server = make_server(config)
    for warning in config.warnings:
        log.warning("config: %s", warning)
    host, port = server.server_address[:2]
    shown = f"[{host}]" if ":" in str(host) else host
    log.info("PeelPrint %s listening on http://%s:%s", __version__, shown, port)
    log.info("data directory: %s", config.data_dir)
    if config.source:
        log.info("config file: %s", config.source)
    if not server.app.registry.entries():
        log.warning("no printers configured; add a [[printer]] to config.toml or use the UI")
    if "*" in server.allowed_hosts:
        log.warning('allowed_hosts contains "*": the Host header is not checked')
    else:
        log.info(
            "answering to IP addresses and to: %s", ", ".join(sorted(server.allowed_hosts))
        )
    if config.auth is None and host not in ("127.0.0.1", "::1", "localhost"):
        log.warning(
            "no authentication is configured: anyone who can reach this port can print. "
            "Keep PeelPrint on a trusted LAN or behind an authenticating reverse proxy."
        )
    for entry in server.app.registry.entries():
        server.app.registry.refresh_in_background(entry.id)

    def stop(signum: int, frame: Any) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log.info("shutting down")
    finally:
        server.server_close()
