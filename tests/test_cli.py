"""The command line."""

from __future__ import annotations

import io
import tomllib

import pytest

import peelprint
from peelprint.__main__ import main
from peelprint.server import verify_password
from tests.fakeipp import DYMO_PATH, TAPE_PATH


def test_version(capsys):
    assert main(["version"]) == 0
    assert capsys.readouterr().out.strip() == f"peelprint {peelprint.__version__}"
    with pytest.raises(SystemExit) as excinfo:
        main(["--version"])
    assert excinfo.value.code == 0


def test_no_command_prints_help(capsys):
    assert main([]) == 2
    out = capsys.readouterr().out
    for command in ("serve", "discover", "hash-password", "version"):
        assert command in out


def test_hash_password_from_a_pipe(capsys, monkeypatch):
    monkeypatch.setattr("sys.stdin", io.StringIO("hunter2\n"))
    assert main(["hash-password"]) == 0
    encoded = capsys.readouterr().out.strip()
    assert encoded.startswith("pbkdf2_sha256$600000$")
    assert verify_password("hunter2", encoded)


def test_hash_password_refuses_an_empty_password(capsys, monkeypatch):
    monkeypatch.setattr("sys.stdin", io.StringIO("\n"))
    assert main(["hash-password"]) == 1
    assert "empty" in capsys.readouterr().err


def test_discover_lists_cups_queues_as_config(fake, capsys):
    assert main(["discover", f"127.0.0.1:{fake.port}"]) == 0
    out = capsys.readouterr().out
    assert "# DYMO LabelWriter 450 Turbo (DYMO LabelWriter 450 Turbo), idle" in out
    # The output is a valid config.toml fragment pointing back at the host that was asked.
    printer, tape = tomllib.loads(out)["printer"]
    assert tape["uri"] == fake.uri(TAPE_PATH)
    assert printer == {
        "id": "dymo-lw450t",
        "name": "DYMO LabelWriter 450 Turbo",
        "uri": fake.uri(DYMO_PATH),
    }


def test_discover_unreachable_host(capsys):
    import socket

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    assert main(["discover", f"127.0.0.1:{port}", "--timeout", "1"]) == 1
    assert "cannot reach" in capsys.readouterr().err


def test_serve_reports_config_errors(tmp_path, capsys):
    bad = tmp_path / "config.toml"
    bad.write_text('listen = "nowhere"\n')
    assert main(["serve", "--config", str(bad)]) == 2
    assert "configuration error" in capsys.readouterr().err
    assert main(["serve", "--config", str(tmp_path / "missing.toml")]) == 2
