"""config.toml loading and the settings validators."""

from __future__ import annotations

from pathlib import Path

import pytest

from peelprint.config import (
    ConfigError,
    load_config,
    parse_listen,
    validate_options,
    validate_printer_settings,
)

SAMPLE = """
listen = "0.0.0.0:8080"
data_dir = "/var/lib/peelprint"
auth = { user = "admin", password_hash = "pbkdf2_sha256$1$c2FsdA==$aGFzaA==" }
trusted_origins = ["https://labels.example.com"]

[[printer]]
id = "dymo"
name = "DYMO LabelWriter 450 Turbo"
uri = "ipp://localhost:631/printers/DYMO_LW450T"
feed_rotation = 90
format = "auto"               # auto | pdf | pwg-raster (D5)
default_media = "dymo-30252"
options = { DymoPrintDensity = "Normal", DymoPrintQuality = "Text", DymoHalftoning = "NLL" }
"""


@pytest.fixture(autouse=True)
def clean_environment(monkeypatch, tmp_path):
    monkeypatch.delenv("PEELPRINT_CONFIG", raising=False)
    monkeypatch.delenv("PEELPRINT_DATA", raising=False)
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))


def write(tmp_path: Path, text: str) -> Path:
    path = tmp_path / "config.toml"
    path.write_text(text)
    return path


def test_design_sample_config(tmp_path):
    config = load_config(write(tmp_path, SAMPLE))
    assert (config.listen_host, config.listen_port) == ("0.0.0.0", 8080)
    assert config.data_dir == Path("/var/lib/peelprint")
    assert config.auth.user == "admin"
    assert config.trusted_origins == ("https://labels.example.com",)
    (printer,) = config.printers
    assert printer.id == "dymo"
    assert printer.uri == "ipp://localhost:631/printers/DYMO_LW450T"
    assert printer.settings == {
        "feed_rotation": 90,
        "format": "auto",
        "default_media": "dymo-30252",
        "options": {
            "DymoPrintDensity": "Normal",
            "DymoPrintQuality": "Text",
            "DymoHalftoning": "NLL",
        },
    }
    assert config.warnings == ()


def test_defaults_without_a_config_file(tmp_path, monkeypatch):
    monkeypatch.setattr("peelprint.config.Path.is_file", lambda self: False)
    config = load_config()
    assert config.source is None
    assert (config.listen_host, config.listen_port) == ("0.0.0.0", 8080)
    assert config.data_dir == tmp_path / "xdg" / "peelprint"
    assert config.printers == () and config.auth is None
    assert config.print_rate_limit == 10 and config.history_limit == 200


def test_overrides_and_environment(tmp_path, monkeypatch):
    path = write(tmp_path, 'listen = "127.0.0.1:9000"\ndata_dir = "/from/file"\n')
    assert load_config(path).data_dir == Path("/from/file")
    monkeypatch.setenv("PEELPRINT_DATA", str(tmp_path / "env"))
    assert load_config(path).data_dir == tmp_path / "env"
    config = load_config(path, listen="[::1]:7000", data_dir=tmp_path / "flag")
    assert (config.listen_host, config.listen_port) == ("::1", 7000)
    assert config.data_dir == tmp_path / "flag"


def test_config_is_found_through_the_environment(tmp_path, monkeypatch):
    path = write(tmp_path, 'listen = "127.0.0.1:1234"\n')
    monkeypatch.setenv("PEELPRINT_CONFIG", str(path))
    assert load_config().listen_port == 1234
    assert load_config().source == path
    monkeypatch.setenv("PEELPRINT_CONFIG", str(tmp_path / "missing.toml"))
    with pytest.raises(ConfigError, match="does not exist"):
        load_config()


def test_config_in_the_data_directory(tmp_path, monkeypatch):
    """D7: config.toml may live in $PEELPRINT_DATA."""
    write(tmp_path, 'listen = "127.0.0.1:4321"\n')
    monkeypatch.setenv("PEELPRINT_DATA", str(tmp_path))
    config = load_config()
    assert config.listen_port == 4321 and config.data_dir == tmp_path


def test_unknown_keys_warn_but_load(tmp_path):
    config = load_config(
        write(tmp_path, 'colour = "red"\n[[printer]]\nid = "a"\nuri = "ipp://h/p"\nspeed = 3\n')
    )
    assert config.warnings == (
        "unknown key 'colour' ignored",
        "[[printer]] #1: unknown key 'speed' ignored",
    )
    assert config.printers[0].name == "a"  # the name defaults to the id


@pytest.mark.parametrize(
    ("text", "fragment"),
    [
        ("listen = 8080", "listen must be a string"),
        ('listen = "nowhere"', "host:port"),
        ('listen = "host:http"', "invalid port"),
        ("this is not toml", "config.toml"),
        ('auth = { user = "a" }', "password_hash"),
        ('auth = { user = "a:b", password_hash = "pbkdf2_sha256$1$a$b" }', "':'"),
        ('auth = { user = "a", password_hash = "plaintext" }', "hash-password"),
        ('trusted_origins = "https://x"', "list of strings"),
        ("history_limit = 0", "history_limit"),
        ('max_copies = "many"', "max_copies"),
        ("print_rate_limit = -1", "print_rate_limit"),
        ('[printer]\nid = "a"', "[[printer]]"),
        ('[[printer]]\nid = "a"', "needs both 'id' and 'uri'"),
        ('[[printer]]\nid = "Bad Id"\nuri = "ipp://h/p"', "printer id"),
        ('[[printer]]\nid = "a"\nuri = "usb://DYMO"', "scheme"),
        ('[[printer]]\nid = "a"\nuri = "ipp://u:p@h/p"', "credentials"),
        ('[[printer]]\nid = "a"\nuri = "ipp://h/p"\nfeed_rotation = 45', "feed_rotation"),
        ('[[printer]]\nid = "a"\nuri = "ipp://h/p"\nformat = "ps"', "format"),
        ('[[printer]]\nid = "a"\nuri = "ipp://h/p"\noptions = { media = "x" }', "cannot be"),
        ('[[printer]]\nid = "a"\nuri = "ipp://h/p"\ntls_verify = "no"', "tls_verify"),
        (
            '[[printer]]\nid = "a"\nuri = "ipp://h/p"\n[[printer]]\nid = "a"\nuri = "ipp://h/q"',
            "more than once",
        ),
    ],
)
def test_invalid_config(tmp_path, text: str, fragment: str):
    with pytest.raises(ConfigError) as excinfo:
        load_config(write(tmp_path, text))
    assert fragment in str(excinfo.value)


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("0.0.0.0:8080", ("0.0.0.0", 8080)),
        (":8080", ("0.0.0.0", 8080)),
        ("[::]:80", ("::", 80)),
        ("localhost:0", ("localhost", 0)),
    ],
)
def test_parse_listen(value: str, expected):
    assert parse_listen(value) == expected


def test_validate_printer_settings():
    clean = validate_printer_settings(
        {"feed_rotation": 270, "format": "pwg-raster", "media_mode": "media-col",
         "default_media": "oe_4x6-label_4x6in", "options": {"Darkness": 12, "Cut": True}}
    )
    assert clean["feed_rotation"] == 270 and clean["options"] == {"Darkness": 12, "Cut": True}
    assert validate_printer_settings({"format": None}) == {"format": None}
    assert validate_printer_settings({}) == {}


@pytest.mark.parametrize(
    "patch",
    [
        {"feed_rotation": 45},
        {"feed_rotation": "90"},
        {"feed_rotation": True},
        {"format": "postscript"},
        {"media_mode": "both"},
        {"default_media": ""},
        {"default_media": 5},
        {"options": ["a"]},
        {"uri": "ipp://elsewhere/"},  # not editable through settings
        {"unknown": 1},
    ],
)
def test_invalid_printer_settings(patch: dict):
    with pytest.raises(ValueError):
        validate_printer_settings(patch)


@pytest.mark.parametrize(
    "options",
    [
        {"bad name": "x"},
        {"": "x"},
        {"a=b": "x"},
        {"Name": ""},
        {"Name": "line\nbreak"},
        {"Name": 1.5},
        {"Name": None},
        {"Name": 2**31},
        {"Name": "x" * 256},
        {"media": "a4"},
        {"Copies": 5},
        {"job-name": "x"},
        {f"o{i}": "x" for i in range(65)},
    ],
)
def test_invalid_options(options: dict):
    with pytest.raises(ValueError):
        validate_options(options)


def test_allowed_hosts_do_not_change_the_listen_host(tmp_path):
    # Regression: the allowed_hosts check reused the name of the listen host, so
    # the server tried to bind to the last allowed host name.
    path = write(
        tmp_path, 'listen = "0.0.0.0:80"\nallowed_hosts = ["a.example.lan", "b.example.lan"]\n'
    )
    config = load_config(path)
    assert (config.listen_host, config.listen_port) == ("0.0.0.0", 80)
    assert load_config(path, listen="127.0.0.1:8099").listen_host == "127.0.0.1"
