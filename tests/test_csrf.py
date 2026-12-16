"""CSRF rules (DESIGN.md section 8): the Origin/Host check and the JSON requirement."""

from __future__ import annotations

import pytest

from peelprint.server import check_origin

HOST = "labels.lan:8080"


def refused(method: str, headers: dict, trusted: tuple[str, ...] = ()) -> bool:
    return check_origin(method, headers, trusted) is not None


@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_safe_methods_are_never_checked(method: str):
    assert not refused(method, {"Host": HOST, "Origin": "https://evil.example"})


@pytest.mark.parametrize("method", ["POST", "PUT", "DELETE"])
def test_cross_origin_mutations_are_refused(method: str):
    assert refused(method, {"Host": HOST, "Origin": "https://evil.example"})
    assert not refused(method, {"Host": HOST, "Origin": "http://labels.lan:8080"})


@pytest.mark.parametrize(
    ("host", "origin"),
    [
        ("labels.lan:8080", "http://labels.lan:8080"),
        ("labels.lan", "http://labels.lan"),  # default port left out on both sides
        ("labels.lan", "https://labels.lan"),
        ("labels.lan:80", "http://labels.lan"),
        ("labels.lan", "http://labels.lan:80"),
        ("labels.lan:443", "https://labels.lan"),
        ("LABELS.lan:8080", "http://labels.LAN:8080"),  # host names are case-insensitive
        ("192.168.1.5:8080", "http://192.168.1.5:8080"),
        ("[::1]:8080", "http://[::1]:8080"),
    ],
)
def test_same_origin_is_accepted(host: str, origin: str):
    assert not refused("POST", {"Host": host, "Origin": origin})


@pytest.mark.parametrize(
    ("host", "origin"),
    [
        ("labels.lan:8080", "http://labels.lan:9090"),  # another port is another origin
        ("labels.lan:8080", "http://labels.lan"),
        ("labels.lan", "http://labels.lan:8080"),
        ("labels.lan:8080", "http://evil.example:8080"),
        ("labels.lan:8080", "http://labels.lan.evil.example:8080"),
        ("labels.lan:8080", "http://evil.example/labels.lan:8080"),
        ("labels.lan:8080", "http://labels.lan:8080@evil.example"),
        ("labels.lan:8080", "null"),  # sandboxed iframes and some redirects
        ("labels.lan:8080", ""),
        ("labels.lan:8080", "file://"),
        ("labels.lan:8080", "chrome-extension://abcdef"),
        ("labels.lan:8080", "http://labels.lan:notaport"),
    ],
)
def test_other_origins_are_refused(host: str, origin: str):
    assert refused("POST", {"Host": host, "Origin": origin})


def test_referer_is_used_only_when_origin_is_absent():
    assert not refused("POST", {"Host": HOST, "Referer": "http://labels.lan:8080/index.html?x=1"})
    assert refused("POST", {"Host": HOST, "Referer": "https://evil.example/attack.html"})
    # A matching Referer does not rescue a foreign Origin.
    assert refused(
        "POST",
        {"Host": HOST, "Origin": "https://evil.example", "Referer": "http://labels.lan:8080/"},
    )


def test_requests_without_origin_or_referer_are_scripts():
    """curl and automations send neither header; browsers always send Origin cross-site."""
    assert not refused("POST", {"Host": HOST})
    assert not refused("DELETE", {"Host": HOST, "Sec-Fetch-Site": "same-origin"})
    assert not refused("POST", {"Host": HOST, "Sec-Fetch-Site": "none"})
    # ... but a browser that says the request is cross-site is believed.
    assert refused("POST", {"Host": HOST, "Sec-Fetch-Site": "cross-site"})
    assert refused("POST", {"Host": HOST, "Sec-Fetch-Site": "same-site"})


def test_missing_host_header_cannot_match():
    assert refused("POST", {"Origin": "http://labels.lan:8080"})


def test_trusted_origins():
    headers = {"Host": "127.0.0.1:8080", "Origin": "https://labels.example.com"}
    assert refused("POST", headers)
    assert not refused("POST", headers, ("https://labels.example.com",))
    assert not refused("POST", headers, ("https://other.example", "https://labels.example.com/"))
    assert not refused("POST", headers, ("labels.example.com",))  # scheme-less entry
    assert not refused("POST", headers, ("https://LABELS.example.com:443",))
    # The scheme and the port are part of a full origin.
    assert refused("POST", headers, ("http://labels.example.com",))
    assert refused("POST", headers, ("https://labels.example.com:8443",))
    assert refused("POST", headers, ("example.com",))
    assert refused("POST", headers, ("https://labels.example.com.evil.example",))


def test_refusal_message_names_the_fix():
    message = check_origin("POST", {"Host": HOST, "Origin": "https://proxy.example"})
    assert "https://proxy.example" in message and "trusted_origins" in message


# -- against a running server -------------------------------------------------


def test_cross_origin_print_is_rejected_and_nothing_prints(client, fake):
    reply = client.post(
        "/api/printers/dymo/calibrate", {}, headers={"Origin": "https://evil.example"}
    )
    assert reply.status == 403
    assert reply.json["code"] == "csrf"
    assert fake.jobs == []


def test_same_origin_print_is_accepted(client, fake):
    origin = f"http://127.0.0.1:{client.port}"
    reply = client.post("/api/printers/dymo/calibrate", {}, headers={"Origin": origin})
    assert reply.status == 200
    assert len(fake.jobs) == 1


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("PUT", "/api/templates/x"),
        ("DELETE", "/api/templates/x"),
        ("PUT", "/api/printers/dymo/settings"),
        ("DELETE", "/api/printers/dymo/jobs/1"),
        ("POST", "/api/assets"),
        ("POST", "/api/printers/dymo/refresh"),
        ("POST", "/api/printers"),
    ],
)
def test_every_mutating_endpoint_is_protected(client, method: str, path: str):
    reply = client.request(
        method, path, json_body={}, headers={"Origin": "https://evil.example"}
    )
    assert reply.status == 403 and reply.json["code"] == "csrf"


def test_trusted_origin_is_accepted_by_the_server(start_server, with_config, fake):
    running = start_server(with_config(trusted_origins=("https://labels.example.com",)))
    reply = running.client.post(
        "/api/printers/dymo/calibrate", {}, headers={"Origin": "https://labels.example.com"}
    )
    assert reply.status == 200


@pytest.mark.parametrize(
    "content_type",
    ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain", None],
)
def test_form_content_types_are_refused(client, fake, content_type):
    """An HTML form can only send these three types, never application/json."""
    headers = {"Content-Type": content_type} if content_type else {}
    reply = client.request(
        "POST", "/api/printers/dymo/calibrate", body=b"{}", headers=headers
    )
    assert reply.status == 415
    assert reply.json["code"] == "unsupported_media_type"
    assert fake.jobs == []


def test_json_content_type_may_carry_a_charset(client):
    reply = client.request(
        "POST",
        "/api/printers/dymo/refresh",
        body=b"{}",
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    assert reply.status == 200


def test_put_requires_json_too(client):
    reply = client.request(
        "PUT", "/api/templates/x", body=b"{}", headers={"Content-Type": "text/plain"}
    )
    assert reply.status == 415
