"""Regression tests for the server defects found in review (one per defect)."""

from __future__ import annotations

import base64
import json
import socket
import threading
import time

import pytest

from peelprint import ipp
from peelprint import server as server_module
from peelprint.config import ConfigError, load_config
from peelprint.server import allowed_host_names, check_host
from peelprint.store import sniff_image
from tests.fakeipp import DYMO_PATH
from tests.test_store import TEMPLATE


def test_svg_sniffing_is_linear_in_the_number_of_comments():
    started = time.perf_counter()
    assert sniff_image(b"<!---->" * 40 + b"x") is None
    assert sniff_image(b"<!---->" * 40 + b"<svg>") == "svg"
    assert time.perf_counter() - started < 0.5
    doctype = b'<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "b>">]>\n<SVG width="1">'
    assert sniff_image(doctype) == "svg"
    assert sniff_image(b"<!-- <svg> -->  <html>") is None
    assert sniff_image(b"<svgx>") is None
    # Lowering the text must not move positions: a dotted capital I lowers to two characters.
    assert sniff_image("<!-- \u0130\u0130 --><svg>".encode()) == "svg"
    assert sniff_image("<!-- \u0130\u0130 --><!DOCTYPE svg>\n<SVG >".encode()) == "svg"
    assert sniff_image("<!--\u0130\u0130\u0130\u0130-->x<svg>".encode()) is None


def test_host_header_must_name_this_server(start_server, with_config, caplog):
    config = with_config(
        trusted_origins=("https://labels.example.com",), allowed_hosts=("print.lan",)
    )
    allowed = allowed_host_names(config)
    for host in ("127.0.0.1:8080", "[::1]:8080", "192.168.1.5", "localhost:1", "print.lan:99",
                 "LABELS.example.com", socket.gethostname().lower()):
        assert check_host(host, allowed) is None, host
    for host in ("evil.example:8810", "print.lan.evil.example", "", None, "a b"):
        assert check_host(host, allowed) is not None, host
    assert check_host("evil.example", allowed_host_names(with_config(allowed_hosts=("*",)))) is None

    client = start_server(with_config(allow_ui_printers=True)).client
    rebound = {"Host": f"evil.example:{client.port}", "Origin": f"http://evil.example:{client.port}"}
    with caplog.at_level("WARNING"):
        reply = client.post("/api/printers", {"uri": "ipp://127.0.0.1:1/x"}, headers=rebound)
    assert reply.status == 421 and reply.json["code"] == "host_not_allowed"
    assert any('allowed_hosts = ["evil.example"]' in r.getMessage() for r in caplog.records)
    assert client.get("/", headers={"Host": "evil.example"}).status == 421
    assert client.get("/api/printers", headers={"Host": "evil.example"}).status == 421
    assert client.get("/healthz", headers={"Host": "evil.example"}).status == 200
    assert len(client.get("/api/printers").json["printers"]) == 2  # nothing was added


def test_adding_printers_is_first_run_only_and_leaks_no_banner(
    start_server, with_config, fake, tmp_path
):
    # Default policy with printers in config.toml: closed.
    client = start_server(with_config()).client
    reply = client.post("/api/printers", {"uri": fake.uri(DYMO_PATH)})
    assert reply.status == 403 and reply.json["code"] == "printers_locked"
    assert client.get("/api/printers").json["can_add_printer"] is False

    # A listener that is not IPP: its banner must not reach the client.
    banner = socket.create_server(("127.0.0.1", 0))

    def answer() -> None:
        conn, _ = banner.accept()
        conn.sendall(b"SSH-2.0-OpenSSH_9.9 secret-banner\r\n")
        # Like a real SSH server, stay open while the client writes its request.
        # Closing at once raced the request: the client could see a reset
        # ("connection failed") before reading the banner.
        conn.settimeout(5)
        try:
            conn.recv(65536)
        except OSError:
            pass
        conn.close()

    threading.Thread(target=answer, daemon=True).start()
    port = banner.getsockname()[1]
    fresh = start_server(with_config(printers=(), data_dir=tmp_path / "fresh", ipp_timeout=2))
    client = fresh.client
    assert client.get("/api/printers").json == {"printers": [], "can_add_printer": True}
    for uri in (f"http://127.0.0.1:{port}/", f"https://127.0.0.1:{port}/admin"):
        assert client.post("/api/printers", {"uri": uri}).status == 422
    reply = client.post("/api/printers", {"uri": f"ipp://127.0.0.1:{port}/"})
    banner.close()
    assert reply.status == 201 and reply.json["error"] == "not an IPP printer"
    assert b"SSH" not in reply.body and b"secret" not in reply.body
    # One printer now exists, so first-run is over; removing it is still allowed.
    again = client.post("/api/printers", {"uri": fake.uri(DYMO_PATH)})
    assert again.status == 403 and again.json["code"] == "printers_locked"
    assert client.delete(f"/api/printers/{reply.json['id']}").status == 200

    # allow_ui_printers = true: open, up to the cap of 8.
    client = start_server(
        with_config(printers=(), data_dir=tmp_path / "open", allow_ui_printers=True)
    ).client
    statuses = [client.post("/api/printers", {"uri": fake.uri(DYMO_PATH)}).status
                for _ in range(9)]
    assert statuses == [201] * 8 + [409]
    # false: never.
    client = start_server(
        with_config(printers=(), data_dir=tmp_path / "shut", allow_ui_printers=False)
    ).client
    assert client.post("/api/printers", {"uri": fake.uri(DYMO_PATH)}).status == 403


def test_new_config_keys(tmp_path):
    path = tmp_path / "config.toml"
    path.write_text('allowed_hosts = ["labels.lan"]\nallow_ui_printers = true\n')
    config = load_config(path, data_dir=tmp_path)
    assert config.allowed_hosts == ("labels.lan",) and config.allow_ui_printers is True
    assert not config.warnings
    path.write_text("")
    assert load_config(path, data_dir=tmp_path).allow_ui_printers == "first-run"
    for bad in ('allow_ui_printers = "yes"', "allow_ui_printers = 1",
                'allowed_hosts = ["http://x/"]', 'allowed_hosts = "x"'):
        path.write_text(bad)
        with pytest.raises(ConfigError):
            load_config(path, data_dir=tmp_path)


def test_corrupt_settings_file_refuses_writes_with_a_500(server, client):
    path = server.app.store.settings_path
    path.write_text('{"added_printers": [{"id": "x"')
    assert client.get("/api/printers").status == 200  # reads carry on with config.toml
    reply = client.put("/api/printers/dymo/settings", {"feed_rotation": 0})
    assert reply.status == 500 and reply.json["code"] == "settings_corrupt"
    assert str(path) in reply.json["error"]
    assert path.read_text() == '{"added_printers": [{"id": "x"'


def test_body_limits_per_route_and_large_body_slots(server, client, monkeypatch):
    def post(path: str, size: int) -> int:
        body = b'{"pad":"' + b"x" * (size - 10) + b'"}'
        return client.request(
            "POST", path, body=body, headers={"Content-Type": "application/json"}
        ).status

    assert post("/api/printers/dymo/refresh", 70_000) == 413  # default limit: 64 kB
    assert post("/api/printers/dymo/print", 4 * 1024 * 1024 + 1) == 413
    assert post("/api/printers/dymo/print", 3 * 1024 * 1024) == 422  # read, then validated
    assert post("/api/assets", 7 * 1024 * 1024 + 1) == 413
    too_big = client.put("/api/templates/x", {**TEMPLATE, "name": "n" * (1024 * 1024)})
    assert too_big.status == 413

    # With both slots taken, a body over 1 MB waits briefly and then gets a 503.
    monkeypatch.setattr(server_module, "LARGE_BODY_WAIT_SECONDS", 0.1)
    assert server.server.large_bodies.acquire() and server.server.large_bodies.acquire()
    try:
        body = b'{"pad":"' + b"x" * 1_100_000 + b'"}'
        reply = client.request("POST", "/api/printers/dymo/print", body=body,
                               headers={"Content-Type": "application/json"})
        assert reply.status == 503 and reply.json["code"] == "busy"
        assert reply.headers["retry-after"] == "2"
        assert post("/api/printers/dymo/print", 500_000) == 422  # small bodies are unaffected
    finally:
        server.server.large_bodies.release()
        server.server.large_bodies.release()
    assert post("/api/printers/dymo/print", 1_100_000) == 422


@pytest.mark.parametrize("literal", ["NaN", "Infinity", "-Infinity", "1e999"])
def test_non_finite_numbers_are_refused(client, server, fake, literal: str):
    headers = {"Content-Type": "application/json"}
    body = json.dumps({"bitmap_b64": base64.b64encode(b"\0").decode(), "vars": {"x": 0}})
    body = body.replace('"x": 0', f'"x": {literal}').encode()
    reply = client.request("POST", "/api/printers/dymo/print", body=body, headers=headers)
    assert reply.status == 400 and reply.json["code"] == "bad_json"
    template = json.dumps({**TEMPLATE, "extra": 0}).replace('"extra": 0', f'"extra": {literal}')
    reply = client.request("PUT", "/api/templates/t", body=template.encode(), headers=headers)
    assert reply.status == 400
    assert fake.jobs == [] and client.get("/api/history").json == {"history": []}
    # A line written by an older version is skipped rather than served.
    server.app.store.history_path.write_text('{"id": "a", "vars": {"x": NaN}}\n{"id": "b"}\n')
    assert client.get("/api/history").json == {"history": [{"id": "b"}]}


def test_name_and_text_values_are_truncated_on_a_character_boundary(client, fake):
    assert ipp.truncate_utf8("標" * 200, 255) == "標" * 85
    assert ipp.truncate_utf8("aé" * 200, 255).encode() == ("aé" * 85).encode()
    message = ipp.Message(code=2, request_id=1, groups=[ipp.Group(ipp.Tag.OPERATION, [
        ipp.Attribute("job-name", ipp.Value.name("標" * 200)),
        ipp.Attribute("note", ipp.Value.text("é" * 2000)),
    ])])
    decoded = ipp.decode(ipp.encode(message)).group(ipp.Tag.OPERATION).to_dict()
    assert decoded["job-name"] == ["標" * 85]
    assert len(decoded["note"][0].encode()) == 1022
    # ... and over HTTP: 200 three-byte characters used to go out as 360 octets.
    from tests.test_api import print_body

    reply = client.post("/api/printers/dymo/print", {**print_body(), "job_name": "標" * 200})
    assert reply.status == 200
    assert reply.json["job_name"] == fake.jobs[0].name == "標" * 85


def test_template_optimistic_concurrency(client):
    assert client.put("/api/templates/t", TEMPLATE, headers={"If-Match": '"nope"'}).status == 412
    created = client.put("/api/templates/t", TEMPLATE, headers={"If-None-Match": "*"})
    assert created.status == 201
    etag = created.headers["etag"]
    assert etag == created.json["etag"] and etag.startswith('"')
    got = client.get("/api/templates/t")
    assert got.headers["etag"] == etag and got.json == TEMPLATE
    assert client.get("/api/templates/t", headers={"If-None-Match": etag}).status == 304

    clash = client.put("/api/templates/t", TEMPLATE, headers={"If-None-Match": "*"})
    assert clash.status == 412 and clash.headers["etag"] == etag
    assert clash.json["code"] == "precondition_failed" and clash.json["current_etag"] == etag

    changed = {**TEMPLATE, "name": "Second"}
    saved = client.put("/api/templates/t", changed, headers={"If-Match": etag})
    assert saved.status == 200 and saved.headers["etag"] != etag
    stale = client.put("/api/templates/t", TEMPLATE, headers={"If-Match": etag})
    assert stale.status == 412 and stale.json["current_etag"] == saved.headers["etag"]
    assert client.get("/api/templates/t").json["name"] == "Second"
    # Without the headers the last write still wins, as before.
    assert client.put("/api/templates/t", TEMPLATE).status == 200
    stale_etag = saved.headers["etag"]  # ETags are content hashes; this content is gone
    assert client.delete("/api/templates/t", headers={"If-Match": stale_etag}).status == 412
    assert client.delete("/api/templates/t").status == 200


def test_startup_does_not_wait_for_the_fqdn_lookup(with_config, monkeypatch):
    # Regression: socket.getfqdn() (reverse DNS) stalled server start-up on
    # GitHub's macOS runners. Start-up must not call it.
    import peelprint.server as server_module

    def slow():
        raise AssertionError("getfqdn called during start-up")

    monkeypatch.setattr(server_module.socket, "getfqdn", slow)
    names = server_module.allowed_host_names(with_config(), resolve_fqdn=False)
    assert "localhost" in names
