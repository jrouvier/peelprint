"""HTTP plumbing: static files, security headers, limits, basic auth, the rate limiter."""

from __future__ import annotations

import ast
import base64
import http.client
from dataclasses import replace
from pathlib import Path

import pytest

import peelprint
from peelprint.config import AuthConfig
from peelprint.server import (
    CONTENT_SECURITY_POLICY,
    MAX_BODY_BYTES,
    RateLimiter,
    hash_password,
    resolve_static,
    verify_password,
)

# -- static files -------------------------------------------------------------


@pytest.mark.parametrize(
    ("path", "content_type"),
    [
        ("/", "text/html; charset=utf-8"),
        ("/index.html", "text/html; charset=utf-8"),
        ("/js/main.js", "text/javascript; charset=utf-8"),  # required for ES modules
        ("/app.css", "text/css; charset=utf-8"),
        ("/js/data.json", "application/json; charset=utf-8"),
        ("/fonts/Inter.woff2", "font/woff2"),
    ],
)
def test_static_files_and_mime_types(client, path: str, content_type: str):
    reply = client.get(path)
    assert reply.status == 200
    assert reply.headers["content-type"] == content_type
    assert int(reply.headers["content-length"]) == len(reply.body) > 0


def test_static_files_are_served_from_disk_as_they_change(client, static_dir: Path):
    (static_dir / "js" / "new.js").write_text("export default 1;")
    assert client.get("/js/new.js").body == b"export default 1;"


@pytest.mark.parametrize(
    "path",
    [
        "/missing.js",
        "/../outside.txt",
        "/js/../../outside.txt",
        "/%2e%2e/outside.txt",
        "/js/%2e%2e/%2e%2e/outside.txt",
        "/..%2foutside.txt",
        "/.secret",
        "/js/.hidden/x",
        "//etc/passwd",
        "/js",  # a directory
        "/js/",  # no index.html in it
        "/index.html%00.js",
        "/js\\main.js",
    ],
)
def test_static_refuses_traversal_and_hidden_files(client, path: str):
    reply = client.get(path)
    assert reply.status in (400, 404)
    assert b"outside the static root" not in reply.body
    assert b"hidden" not in reply.body


def test_resolve_static_refuses_symlinks_out_of_the_root(static_dir: Path, tmp_path: Path):
    (static_dir / "link.txt").symlink_to(tmp_path / "outside.txt")
    assert resolve_static(static_dir, "/link.txt") is None
    assert resolve_static(static_dir, "/app.css") == (static_dir / "app.css").resolve()


def test_etag_revalidation(client):
    first = client.get("/app.css")
    assert first.headers["cache-control"] == "no-cache"
    etag = first.headers["etag"]
    again = client.get("/app.css", headers={"If-None-Match": etag})
    assert again.status == 304 and again.body == b""
    assert client.get("/app.css", headers={"If-None-Match": '"stale"'}).status == 200


def test_head_has_headers_but_no_body(client):
    reply = client.request("HEAD", "/app.css")
    assert reply.status == 200 and reply.body == b""
    assert int(reply.headers["content-length"]) > 0
    assert client.request("HEAD", "/healthz").status == 200


def test_static_files_are_read_only(client):
    reply = client.post("/index.html", {})
    assert reply.status == 405


def test_missing_frontend_gives_a_clear_message(start_server, base_config, tmp_path):
    from tests.conftest import Running

    running = Running(base_config, tmp_path / "no-static-here")
    try:
        reply = running.client.get("/")
        assert reply.status == 404 and b"web interface is not installed" in reply.body
        assert running.client.get("/healthz").status == 200
    finally:
        running.stop()


@pytest.mark.parametrize(
    "path", ["/", "/js/main.js", "/healthz", "/api/printers", "/api/nope", "/missing"]
)
def test_security_headers_on_every_response(client, path: str):
    reply = client.get(path)
    assert reply.headers["content-security-policy"] == CONTENT_SECURITY_POLICY
    assert reply.headers["x-content-type-options"] == "nosniff"
    assert reply.headers["referrer-policy"] == "same-origin"


def test_csp_is_the_one_in_the_design():
    assert CONTENT_SECURITY_POLICY == (
        "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'"
    )


def test_healthz(client):
    reply = client.get("/healthz")
    assert reply.status == 200
    assert reply.json == {"status": "ok", "version": peelprint.__version__}


# -- limits and malformed requests ---------------------------------------------


def test_body_size_cap(client):
    """A body over the route's limit is refused from its Content-Length alone."""
    connection = http.client.HTTPConnection("127.0.0.1", client.port, timeout=10)
    try:
        connection.putrequest("POST", "/api/assets")
        connection.putheader("Content-Type", "application/json")
        connection.putheader("Content-Length", str(MAX_BODY_BYTES + 1))
        connection.endheaders()
        response = connection.getresponse()
        assert response.status == 413
        assert response.getheader("Connection") == "close"
        assert b"at most 7 MB" in response.read()
    finally:
        connection.close()


def test_body_at_the_cap_is_read(client):
    # Far below the cap in practice, but proves a large body is read in full.
    reply = client.request(
        "POST",
        "/api/assets",
        body=b"x" * (6 * 1024 * 1024),
        headers={"Content-Type": "application/octet-stream"},
    )
    assert reply.status == 413 and "5 MB" in reply.json["error"]


def test_chunked_requests_are_refused(client):
    reply = client.request(
        "POST",
        "/api/printers/dymo/refresh",
        headers={"Transfer-Encoding": "chunked", "Content-Type": "application/json"},
        body=b"2\r\n{}\r\n0\r\n\r\n",
    )
    assert reply.status == 411


@pytest.mark.parametrize("length", ["-5", "abc"])
def test_bad_content_length(client, length: str):
    connection = http.client.HTTPConnection("127.0.0.1", client.port, timeout=10)
    try:
        connection.putrequest("POST", "/api/printers/dymo/refresh")
        connection.putheader("Content-Type", "application/json")
        connection.putheader("Content-Length", length)
        connection.endheaders()
        assert connection.getresponse().status == 400
    finally:
        connection.close()


def test_malformed_json_is_a_400(client):
    reply = client.request(
        "PUT",
        "/api/printers/dymo/settings",
        body=b"{not json",
        headers={"Content-Type": "application/json"},
    )
    assert reply.status == 400 and reply.json["code"] == "bad_json"
    reply = client.put("/api/printers/dymo/settings", ["a", "list"])
    assert reply.status == 400 and reply.json["code"] == "bad_request"


@pytest.mark.parametrize("method", ["PATCH", "OPTIONS", "TRACE"])
def test_other_methods_are_refused(client, method: str):
    reply = client.request(method, "/api/printers")
    assert reply.status in (405, 501)
    # No CORS headers are ever sent, so a preflight never succeeds.
    assert not any(name.startswith("access-control-") for name in reply.headers)


def test_api_errors_are_json(client):
    reply = client.get("/api/nope")
    assert reply.status == 404
    assert reply.json == {"error": "no such API endpoint", "code": "not_found"}
    reply = client.delete("/api/printers")
    assert reply.status == 405 and reply.headers["allow"] == "GET, POST"
    assert client.get("/api/printers").headers["cache-control"] == "no-store"


def test_keep_alive_connection_serves_several_requests(client):
    connection = http.client.HTTPConnection("127.0.0.1", client.port, timeout=10)
    try:
        for _ in range(3):
            connection.request("GET", "/healthz")
            response = connection.getresponse()
            assert response.status == 200
            response.read()
    finally:
        connection.close()


# -- no subprocesses ----------------------------------------------------------


def test_no_module_uses_subprocesses():
    """DESIGN.md D3 and section 8: nothing on the request path may shell out."""
    package = Path(peelprint.__file__).parent
    banned_modules = {"subprocess", "pty", "popen2", "commands", "multiprocessing"}
    banned_calls = {"system", "popen", "spawnl", "spawnv", "execv", "execl", "fork"}
    for source in package.glob("*.py"):
        tree = ast.parse(source.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = {alias.name.split(".")[0] for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                names = {(node.module or "").split(".")[0]}
            else:
                names = set()
            assert not names & banned_modules, f"{source.name} imports {names & banned_modules}"
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                assert not (node.value.id == "os" and node.attr in banned_calls), source.name


def test_printing_starts_no_process(client, fake, monkeypatch):
    import os
    import subprocess

    def forbidden(*args, **kwargs):
        raise AssertionError("a subprocess was started on the request path")

    monkeypatch.setattr(subprocess, "Popen", forbidden)
    monkeypatch.setattr(os, "system", forbidden)
    monkeypatch.setattr(os, "posix_spawn", forbidden, raising=False)
    assert client.post("/api/printers/dymo/calibrate", {}).status == 200
    assert client.get("/api/printers/dymo/jobs").status == 200


# -- passwords and basic auth ---------------------------------------------------


def test_password_hash_format_and_verification():
    encoded = hash_password("correct horse", iterations=1000)
    scheme, iterations, salt, digest = encoded.split("$")
    assert scheme == "pbkdf2_sha256" and iterations == "1000"
    assert len(base64.b64decode(salt)) == 16 and len(base64.b64decode(digest)) == 32
    assert verify_password("correct horse", encoded)
    assert not verify_password("Correct horse", encoded)
    assert not verify_password("", encoded)
    assert hash_password("correct horse", iterations=1000) != encoded  # random salt


def test_password_hash_known_answer():
    """PBKDF2-HMAC-SHA256 test vector (password "password", salt "salt", 1 iteration)."""
    encoded = hash_password("password", iterations=1, salt=b"salt")
    assert encoded == "pbkdf2_sha256$1$c2FsdA==$Eg+2z/z4syxD5yJSVsT4N6hlSMkszDVICAWYfLcL4Xs="


def test_default_iteration_count_is_strong():
    assert hash_password("x").split("$")[1] == "600000"


@pytest.mark.parametrize(
    "encoded",
    ["", "plaintext", "pbkdf2_sha256$x$c2FsdA==$aGFzaA==", "md5$1$c2FsdA==$aGFzaA==",
     "pbkdf2_sha256$1$c2FsdA==", "pbkdf2_sha256$1$!!!$aGFzaA==",
     "pbkdf2_sha256$0$c2FsdA==$aGFzaA==", "pbkdf2_sha256$1$c2FsdA==$"],
)
def test_malformed_hashes_never_verify(encoded: str):
    assert verify_password("password", encoded) is False


def basic(user: str, password: str) -> dict[str, str]:
    token = base64.b64encode(f"{user}:{password}".encode()).decode()
    return {"Authorization": f"Basic {token}"}


@pytest.fixture
def auth_client(start_server, base_config):
    auth = AuthConfig("admin", hash_password("s3cret:with:colons", iterations=1000))
    return start_server(replace(base_config, auth=auth)).client


def test_auth_is_required_everywhere_but_healthz(auth_client):
    for path in ("/", "/js/main.js", "/api/printers", "/api/stock", "/api/nope"):
        reply = auth_client.get(path)
        assert reply.status == 401, path
        assert reply.headers["www-authenticate"] == 'Basic realm="PeelPrint", charset="UTF-8"'
        assert reply.json["code"] == "unauthorized"
    assert auth_client.get("/healthz").status == 200


def test_auth_accepts_the_right_credentials(auth_client):
    good = basic("admin", "s3cret:with:colons")
    assert auth_client.get("/api/stock", headers=good).status == 200
    assert auth_client.get("/", headers=good).status == 200
    assert auth_client.get("/api/stock", headers=good).status == 200  # cached verification


@pytest.mark.parametrize(
    "headers",
    [
        basic("admin", "wrong"),
        basic("root", "s3cret:with:colons"),
        basic("admin", ""),
        {"Authorization": "Basic !!!not-base64!!!"},
        {"Authorization": "Basic " + base64.b64encode(b"no-colon").decode()},
        {"Authorization": "Bearer abc"},
        {"Authorization": ""},
    ],
)
def test_auth_rejects_bad_credentials(auth_client, headers):
    assert auth_client.get("/api/stock", headers=headers).status == 401


def test_auth_is_checked_before_csrf_and_before_printing(auth_client, fake):
    reply = auth_client.post("/api/printers/dymo/calibrate", {})
    assert reply.status == 401
    assert fake.jobs == []


def test_password_guessing_is_throttled(auth_client):
    statuses = [
        auth_client.get("/api/stock", headers=basic("admin", f"guess{n}")).status
        for n in range(14)
    ]
    assert statuses[:10] == [401] * 10
    assert 429 in statuses[10:]
    # The right password is throttled too: no oracle, and no bypass.
    assert auth_client.get(
        "/api/stock", headers=basic("admin", "s3cret:with:colons")
    ).status == 429


# -- rate limiter ---------------------------------------------------------------


def test_rate_limiter_allows_a_burst_then_refills():
    limiter = RateLimiter(10)
    assert [limiter.check("a", now=0.0) for _ in range(10)] == [None] * 10
    wait = limiter.check("a", now=0.0)
    assert wait == pytest.approx(0.1)
    assert limiter.check("b", now=0.0) is None  # clients are independent
    assert limiter.check("a", now=0.05) is not None
    assert limiter.check("a", now=0.2) is None  # one token back after 0.1 s
    assert [limiter.check("a", now=100.0) for _ in range(11)].count(None) == 10  # capped


def test_rate_limiter_can_be_disabled():
    limiter = RateLimiter(0)
    assert all(limiter.check("a", now=0.0) is None for _ in range(1000))


def test_rate_limiter_forgets_idle_clients():
    limiter = RateLimiter(10)
    for n in range(5000):
        limiter.check(f"client-{n}", now=float(n))
    assert len(limiter._buckets) < 4200
