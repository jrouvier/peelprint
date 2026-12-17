"""Fonts added on the server: the fonts folder, /api/fonts and the font files."""

from __future__ import annotations

from pathlib import Path

import pytest

from peelprint.config import load_config
from peelprint.userfonts import parse_style, scan_fonts

WOFF2 = b"wOF2" + bytes(60)
TTF = b"\x00\x01\x00\x00" + bytes(60)
OTF = b"OTTO" + bytes(60)


@pytest.mark.parametrize(
    ("stem", "expected"),
    [
        ("Lato-Regular", (400, False)),
        ("Lato-Italic", (400, True)),
        ("Lato-Bold", (700, False)),
        ("Lato-BoldItalic", (700, True)),
        ("Lato_LightItalic", (300, True)),
        ("Open Sans-SemiBold", (600, False)),
        ("Font-ExtraBoldIt", (800, True)),
        ("Font-Black", (900, False)),
        ("Font-Light", (300, False)),
        ("Bold", (700, False)),
        ("Lato", (400, False)),
        ("Lato-Variable", None),
        ("Lato-Condensed", None),
    ],
)
def test_style_from_the_file_name(stem, expected):
    assert parse_style(stem) == expected


def make_fonts(root: Path) -> Path:
    fonts = root / "fonts"
    (fonts / "Lato").mkdir(parents=True)
    (fonts / "Lato" / "Lato-Regular.ttf").write_bytes(TTF)
    (fonts / "Lato" / "Lato-BoldItalic.woff2").write_bytes(WOFF2)
    (fonts / "Lato" / "Lato-Bold.otf").write_bytes(OTF)
    (fonts / "Lato" / "Lato-Heavy.ttf").write_bytes(b"<html>not a font")
    (fonts / "Lato" / "Lato-Variable.ttf").write_bytes(TTF)
    (fonts / "Lato" / "OFL.txt").write_text("licence")
    (fonts / "Lato" / "Lato-Book.ttf").write_bytes(TTF)  # same face as Regular
    (fonts / "Empty").mkdir()
    (fonts / 'Bad"Name').mkdir()
    (fonts / "Stray-Regular.ttf").write_bytes(TTF)
    return fonts


def test_scan_lists_families_and_explains_what_it_skipped(tmp_path):
    scan = scan_fonts(make_fonts(tmp_path))
    assert list(scan.families) == ["Lato"]
    faces = scan.families["Lato"]
    assert [(f.weight, f.italic, f.path.name) for f in faces] == [
        (400, False, "Lato-Book.ttf"),
        (700, False, "Lato-Bold.otf"),
        (700, True, "Lato-BoldItalic.woff2"),
    ]
    problems = "\n".join(scan.problems)
    assert "Stray-Regular.ttf" in problems and "own folder" in problems
    assert "Lato/Lato-Heavy.ttf: not a TTF font file" in problems
    assert "Lato/Lato-Variable.ttf: the weight and style cannot be told" in problems
    assert "Lato/Lato-Regular.ttf: the same weight and style as Lato-Book.ttf" in problems
    assert "Empty: no usable font files" in problems
    assert "folder 'Bad\"Name'" in problems


def test_a_missing_folder_has_no_fonts(tmp_path):
    assert scan_fonts(tmp_path / "nope").to_json() == {"families": [], "problems": []}
    assert scan_fonts(None).families == {}


def test_api_lists_and_serves_fonts(start_server, with_config, tmp_path):
    fonts = make_fonts(tmp_path)
    client = start_server(with_config(fonts_dir=fonts)).client
    listing = client.get("/api/fonts").json
    (lato,) = listing["families"]
    assert lato["family"] == "Lato"
    bold_italic = next(f for f in lato["faces"] if f["italic"])
    assert bold_italic["format"] == "woff2" and bold_italic["weight"] == 700
    assert bold_italic["file"].startswith("/api/fonts/") and bold_italic["file"].endswith(".woff2")
    assert listing["problems"]

    reply = client.get(bold_italic["file"])
    assert reply.status == 200 and reply.body == WOFF2
    assert reply.headers["content-type"] == "font/woff2"
    etag = reply.headers["etag"]
    assert client.get(bold_italic["file"], headers={"If-None-Match": etag}).status == 304

    # Only listed faces are served: the wrong extension, unknown ids and
    # anything path-like are 404s.
    assert client.get(bold_italic["file"].replace(".woff2", ".ttf")).status == 404
    assert client.get("/api/fonts/" + "0" * 20 + ".ttf").status == 404
    assert client.get("/api/fonts/../config.toml").status == 404
    assert client.get("/api/fonts/Lato/Lato-Regular.ttf").status == 404

    # A font dropped in shows up without a restart.
    (fonts / "Lato" / "Lato-Italic.ttf").write_bytes(TTF)
    faces = client.get("/api/fonts").json["families"][0]["faces"]
    assert (400, True) in {(f["weight"], f["italic"]) for f in faces}


def test_the_default_fonts_folder_is_created_in_the_data_dir(start_server, base_config):
    client = start_server(base_config).client
    assert (base_config.data_dir / "fonts").is_dir()
    assert client.get("/api/fonts").json == {"families": [], "problems": []}


def test_fonts_dir_in_the_config_file(tmp_path):
    path = tmp_path / "config.toml"
    path.write_text('fonts_dir = "~/my-fonts"\n')
    assert load_config(path).fonts_dir == Path("~/my-fonts").expanduser()
    path.write_text("fonts_dir = 3\n")
    with pytest.raises(ValueError, match="fonts_dir must be a path"):
        load_config(path)
