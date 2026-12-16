"""Shared fixtures: a fake IPP print server and a real PeelPrint server on top of it."""

from __future__ import annotations

import http.client
import json
import threading
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import pytest

from peelprint.config import Config, PrinterConfig
from peelprint.server import PeelPrintServer, make_server
from tests.fakeipp import DYMO_PATH, EVERYWHERE_PATH, FakeIppServer


@dataclass
class Reply:
    status: int
    headers: dict[str, str]
    body: bytes

    @property
    def json(self) -> Any:
        return json.loads(self.body)


class Client:
    """A tiny HTTP client that sends exactly the headers a test asks for."""

    def __init__(self, port: int) -> None:
        self.port = port

    def request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> Reply:
        send_headers = dict(headers or {})
        if json_body is not None:
            body = json.dumps(json_body).encode()
            send_headers.setdefault("Content-Type", "application/json")
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        try:
            connection.request(method, path, body=body, headers=send_headers)
            response = connection.getresponse()
            return Reply(
                response.status,
                {key.lower(): value for key, value in response.getheaders()},
                response.read(),
            )
        finally:
            connection.close()

    def get(self, path: str, **kwargs: Any) -> Reply:
        return self.request("GET", path, **kwargs)

    def post(self, path: str, json_body: Any = None, **kwargs: Any) -> Reply:
        return self.request("POST", path, json_body={} if json_body is None else json_body,
                            **kwargs)

    def put(self, path: str, json_body: Any, **kwargs: Any) -> Reply:
        return self.request("PUT", path, json_body=json_body, **kwargs)

    def delete(self, path: str, **kwargs: Any) -> Reply:
        return self.request("DELETE", path, **kwargs)


@pytest.fixture
def fake() -> FakeIppServer:
    with FakeIppServer() as server:
        yield server


@pytest.fixture
def static_dir(tmp_path: Path) -> Path:
    """A stand-in for the frontend, which another package directory provides."""
    root = tmp_path / "static"
    (root / "js").mkdir(parents=True)
    (root / "fonts").mkdir()
    (root / "index.html").write_text("<!doctype html><title>PeelPrint</title>")
    (root / "app.css").write_text("body { margin: 0 }")
    (root / "js" / "main.js").write_text("export const ok = true;\n")
    (root / "js" / "data.json").write_text("{}")
    (root / "fonts" / "Inter.woff2").write_bytes(b"wOF2\x00\x01")
    (root / ".secret").write_text("hidden")
    (tmp_path / "outside.txt").write_text("outside the static root")
    return root


@pytest.fixture
def base_config(tmp_path: Path, fake: FakeIppServer) -> Config:
    return Config(
        listen_host="127.0.0.1",
        listen_port=0,
        data_dir=tmp_path / "data",
        printers=(
            PrinterConfig(
                "dymo",
                "DYMO LabelWriter 450 Turbo",
                fake.uri(DYMO_PATH),
                settings={
                    "default_media": "dymo-30252",
                    "options": {"DymoPrintDensity": "Normal", "DymoHalftoning": "NLL"},
                },
            ),
            PrinterConfig("lp200", "Example LP-200", fake.uri(EVERYWHERE_PATH)),
        ),
        print_rate_limit=0,
        ipp_timeout=5,
    )


class Running:
    """A PeelPrint server running in a background thread."""

    def __init__(self, config: Config, static_dir: Path) -> None:
        self.server: PeelPrintServer = make_server(config, static_dir)
        self.port = self.server.server_address[1]
        self.app = self.server.app
        self.client = Client(self.port)
        self._thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self._thread.join(5)


@pytest.fixture
def start_server(static_dir: Path):
    """Factory fixture: ``start_server(config)`` returns a :class:`Running` server."""
    running: list[Running] = []

    def start(config: Config) -> Running:
        instance = Running(config, static_dir)
        running.append(instance)
        return instance

    yield start
    for instance in running:
        instance.stop()


@pytest.fixture
def server(start_server, base_config: Config) -> Running:
    return start_server(base_config)


@pytest.fixture
def client(server: Running) -> Client:
    return server.client


@pytest.fixture
def with_config(base_config: Config):
    """``with_config(print_rate_limit=2)`` returns a modified copy of the base config."""
    return lambda **changes: replace(base_config, **changes)
