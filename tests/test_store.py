"""Store: slug and hash validation, the template schema, atomic writes, history, assets."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import threading
from pathlib import Path

import pytest

from peelprint import store as store_module
from peelprint.store import (
    NotFound,
    SettingsCorrupt,
    Store,
    ValidationError,
    atomic_write,
    sniff_image,
    validate_asset_hash,
    validate_slug,
    validate_template,
)

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
SVG = b'<?xml version="1.0"?>\n<!-- logo -->\n<svg xmlns="http://www.w3.org/2000/svg"></svg>'

TEMPLATE = {
    "peelprint": 1,
    "name": "Pantry jar",
    "media": {"width_mm": 88.9, "height_mm": 28.6, "stock": "dymo-30252"},
    "orientation": "landscape",
    "shape": "rect",
    "variables": [
        {"key": "item", "label": "Item", "default": ""},
        {"key": "date", "label": "Date", "default": "{{today}}"},
    ],
    "objects": [
        {"id": "o1", "type": "text", "x": 3, "y": 2, "w": 82, "h": 14, "rotate": 0,
         "text": "{{item}}", "font": "Inter", "size_pt": 22, "weight": 700, "italic": False,
         "align": "center", "valign": "middle", "fit": "shrink", "line_height": 1.1,
         "invert": False},
        {"id": "o2", "type": "barcode", "x": 3, "y": 17, "w": 30, "h": 9,
         "symbology": "code128", "data": "{{sku}}", "show_text": False},
        {"id": "o3", "type": "qr", "x": 70, "y": 10, "w": 16, "h": 16, "data": "https://x",
         "ecc": "M"},
        {"id": "o4", "type": "image", "x": 0, "y": 0, "w": 20, "h": 20, "asset": "ab" * 32,
         "dither": "atkinson", "threshold": 128, "invert": False, "fit": "contain"},
        {"id": "o5", "type": "rect", "x": 1, "y": 1, "w": 86, "h": 26, "stroke_mm": 0.4,
         "fill": False, "radius_mm": 2},
        {"id": "o6", "type": "line", "x": 3, "y": 16, "x2": 85, "y2": 16, "stroke_mm": 0.3},
        {"id": "o7", "type": "ellipse", "x": 0, "y": 0, "w": 10, "h": 10, "stroke_mm": 0.3,
         "fill": True},
        {"id": "o8", "type": "icon", "x": 60, "y": 2, "w": 8, "h": 8, "rotate": 90,
         "icon": "mdi:alert", "path": "M13 14H11V9H13M13 18H11V16H13M1 21H23L12 2L1 21Z",
         "invert": False},
    ],
}


@pytest.fixture
def store(tmp_path: Path) -> Store:
    return Store(tmp_path / "data", history_limit=5)


# -- slugs and hashes ---------------------------------------------------------


@pytest.mark.parametrize("slug", ["a", "pantry-jar", "0", "a" * 64, "9-lives", "a--b-"])
def test_valid_slugs(slug: str):
    assert validate_slug(slug) == slug


@pytest.mark.parametrize(
    "slug",
    [
        "", "-leading", "Upper", "under_score", "dot.json", "a" * 65, "sp ace", "a/b", "..",
        "../etc/passwd", "a\n", "a\x00", "é", "%2e%2e", None, 5, ["a"],
    ],
)
def test_invalid_slugs(slug):
    with pytest.raises(ValidationError):
        validate_slug(slug)


def test_asset_hash_validation():
    good = "0123456789abcdef" * 4
    assert validate_asset_hash(good) == good
    for bad in (good.upper(), good[:-1], good + "0", "g" * 64, "../" + good[3:], good + "\n", 7):
        with pytest.raises(ValidationError):
            validate_asset_hash(bad)


def test_store_never_touches_paths_from_bad_input(store: Store, tmp_path: Path):
    outside = tmp_path / "data" / "victim.json"
    outside.write_text("{}")
    for slug in ("../victim", "..", "templates/../../victim"):
        with pytest.raises(ValidationError):
            store.get_template(slug)
        with pytest.raises(ValidationError):
            store.delete_template(slug)
        with pytest.raises(ValidationError):
            store.put_template(slug, TEMPLATE)
    with pytest.raises(ValidationError):
        store.find_asset("../../victim")
    assert outside.read_text() == "{}"


# -- atomic writes ------------------------------------------------------------


def test_atomic_write_replaces_and_leaves_no_temp_files(tmp_path: Path):
    target = tmp_path / "file.json"
    atomic_write(target, b"one")
    atomic_write(target, b"two")
    assert target.read_bytes() == b"two"
    assert os.listdir(tmp_path) == ["file.json"]


def test_atomic_write_failure_keeps_the_old_file(tmp_path: Path, monkeypatch):
    target = tmp_path / "file.json"
    atomic_write(target, b"original")

    def boom(src, dst):
        raise OSError("disk full")

    monkeypatch.setattr(store_module.os, "replace", boom)
    with pytest.raises(OSError, match="disk full"):
        atomic_write(target, b"replacement")
    assert target.read_bytes() == b"original"
    assert os.listdir(tmp_path) == ["file.json"]  # the temporary file was removed


def test_atomic_write_goes_through_a_temp_file_in_the_same_directory(tmp_path, monkeypatch):
    target = tmp_path / "file.json"
    atomic_write(target, b"old")
    seen = {}
    real_replace = os.replace

    def spy(src, dst):
        seen["src"], seen["dst"] = Path(src), Path(dst)
        # At the moment of the rename the target still holds the old bytes
        # and the new bytes are complete in the temporary file.
        seen["target_before"] = target.read_bytes()
        seen["temp_before"] = Path(src).read_bytes()
        real_replace(src, dst)

    monkeypatch.setattr(store_module.os, "replace", spy)
    atomic_write(target, b"new")
    assert seen["dst"] == target
    assert seen["src"].parent == target.parent and seen["src"] != target
    assert seen["target_before"] == b"old" and seen["temp_before"] == b"new"
    assert target.read_bytes() == b"new"


def test_concurrent_settings_updates_do_not_lose_writes(store: Store):
    def bump(data: dict) -> None:
        data["printers"].setdefault("p", {"n": 0})["n"] += 1

    threads = [
        threading.Thread(target=lambda: [store.update_settings(bump) for _ in range(25)])
        for _ in range(4)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert store.read_settings()["printers"]["p"]["n"] == 100
    json.loads(store.settings_path.read_text())  # always a complete document


def test_settings_survive_a_failed_mutation(store: Store):
    store.update_settings(lambda data: data["printers"].update(a={"format": "pdf"}))

    def bad(data: dict) -> None:
        data["printers"]["a"]["format"] = "broken"
        raise RuntimeError("abort")

    with pytest.raises(RuntimeError):
        store.update_settings(bad)
    assert store.read_settings()["printers"]["a"] == {"format": "pdf"}


@pytest.mark.parametrize(
    "content",
    ["{not json", "", "[]", '{"printers": []}', '{"added_printers": {}}', '{"x": NaN}',
     '{"printers": {"a": {"feed_rotation": 1e999}}}'],
)
def test_corrupt_settings_file_is_read_as_empty_but_never_overwritten(
    store: Store, content: str, caplog
):
    store.settings_path.write_text(content)
    skeleton = {"version": 1, "printers": {}, "added_printers": []}
    with caplog.at_level("ERROR"):
        assert store.read_settings() == skeleton
        assert store.read_settings() == skeleton
    # Loud, names the file, and said once per version of the file.
    complaints = [r for r in caplog.records if "IS UNREADABLE" in r.getMessage()]
    assert len(complaints) == 1 and str(store.settings_path) in complaints[0].getMessage()

    called = []
    with pytest.raises(SettingsCorrupt) as caught:
        store.update_settings(called.append)
    assert called == []  # the change is not even attempted
    assert str(store.settings_path) in str(caught.value)
    assert store.settings_path.read_text() == content
    assert not list(store.data_dir.glob(".settings.json.*"))


def test_settings_work_again_once_the_file_is_repaired(store: Store):
    store.settings_path.write_text("{not json")
    with pytest.raises(SettingsCorrupt):
        store.update_settings(lambda data: None)
    store.settings_path.write_text('{"printers": {"a": {"format": "pdf"}}}')
    store.update_settings(lambda data: data["printers"]["a"].update(feed_rotation=0))
    assert store.read_settings()["printers"]["a"] == {"format": "pdf", "feed_rotation": 0}
    assert store.settings_problem() is None


# -- templates ----------------------------------------------------------------


def test_design_example_template_is_valid():
    assert validate_template(copy.deepcopy(TEMPLATE)) == TEMPLATE


def test_template_crud(store: Store):
    assert store.list_templates() == []
    summary, created = store.put_template("pantry-jar", TEMPLATE)
    assert created is True
    assert summary["slug"] == "pantry-jar" and summary["name"] == "Pantry jar"
    assert summary["media"] == TEMPLATE["media"]
    assert summary["updated"].endswith("+00:00")
    assert store.get_template("pantry-jar") == TEMPLATE
    assert store.list_templates() == [summary]

    changed = {**TEMPLATE, "name": "Spice jar"}
    summary, created = store.put_template("pantry-jar", changed)
    assert created is False and summary["name"] == "Spice jar"

    store.delete_template("pantry-jar")
    with pytest.raises(NotFound):
        store.get_template("pantry-jar")
    with pytest.raises(NotFound):
        store.delete_template("pantry-jar")


def test_templates_are_stored_human_readable(store: Store):
    store.put_template("a", {**TEMPLATE, "name": "Étiquette"})
    text = (store.templates_dir / "a.json").read_text(encoding="utf-8")
    assert text.startswith('{\n  "peelprint": 1,\n  "name": "Étiquette",')
    assert text.endswith("}\n")


def test_unknown_keys_are_preserved(store: Store):
    doc = copy.deepcopy(TEMPLATE)
    doc["future_field"] = {"keep": True}
    doc["objects"][0]["letter_spacing"] = 0.5
    store.put_template("future", doc)
    saved = store.get_template("future")
    assert saved["future_field"] == {"keep": True}
    assert saved["objects"][0]["letter_spacing"] == 0.5


def test_app_data_is_kept_and_must_be_an_object(store: Store):
    doc = copy.deepcopy(TEMPLATE)
    doc["app"] = {"goeshere": {"front_mm": [17.28, 71.28], "id": None}}
    store.put_template("with-app", doc)
    assert store.get_template("with-app")["app"] == doc["app"]
    with pytest.raises(ValidationError, match="template.app"):
        store.put_template("bad-app", {**TEMPLATE, "app": ["not", "an", "object"]})


def test_list_is_sorted_by_name_and_skips_junk(store: Store):
    store.put_template("b", {**TEMPLATE, "name": "beta"})
    store.put_template("a", {**TEMPLATE, "name": "Zeta"})
    store.put_template("c", {**TEMPLATE, "name": "Alpha"})
    (store.templates_dir / "broken.json").write_text("{nope")
    (store.templates_dir / "Not A Slug.json").write_text("{}")
    assert [t["name"] for t in store.list_templates()] == ["Alpha", "beta", "Zeta"]


def mutated(path: str, value, *, delete: bool = False) -> dict:
    """A copy of TEMPLATE with one dotted path replaced or removed."""
    doc = copy.deepcopy(TEMPLATE)
    node = doc
    keys = [int(k) if k.isdigit() else k for k in path.split(".")]
    for key in keys[:-1]:
        node = node[key]
    if delete:
        del node[keys[-1]]
    else:
        node[keys[-1]] = value
    return doc


@pytest.mark.parametrize(
    ("path", "value", "fragment"),
    [
        ("peelprint", 2, "newer than this server supports"),
        ("peelprint", "1", "must be an integer"),
        ("peelprint", 0, "must be 1"),
        ("name", "", "must not be empty"),
        ("name", 5, "must be a string"),
        ("media", [], "media must be an object"),
        ("media.width_mm", 0, "greater than 0"),
        ("media.height_mm", "28", "must be a number"),
        ("media.width_mm", float("nan"), "must be a number"),
        ("orientation", "sideways", "must be one of"),
        ("shape", "star", "must be one of"),
        ("variables", {}, "must be an array"),
        ("variables.0.key", "has space", "letter or '_'"),
        ("variables.1.key", "item", "defined more than once"),
        ("variables.0.default", 3, "must be a string"),
        ("objects", "x", "must be an array"),
        ("objects.0", "x", "must be an object"),
        ("objects.0.type", "hologram", "must be one of"),
        ("objects.1.id", "o1", "used by more than one object"),
        ("objects.0.x", "3", "must be a number"),
        ("objects.0.w", -1, "at least 0"),
        ("objects.0.rotate", 45, "must be one of"),
        ("objects.0.fit", "stretch", "must be one of"),
        ("objects.0.size_pt", 0, "greater than 0"),
        ("objects.0.italic", "no", "true or false"),
        ("objects.0.text", None, "must be a string"),
        ("objects.2.ecc", "X", "must be one of"),
        ("objects.3.asset", "../../etc/passwd", "asset hash"),
        ("objects.3.threshold", 300, "at most 255"),
        ("objects.4.stroke_mm", -0.1, "at least 0"),
        ("objects.4.fill", 1, "true or false"),
        ("objects.7.path", "", "SVG path data"),
        ("objects.7.path", "L1 1", "SVG path data"),
        ("objects.7.path", "M1 1<script>", "SVG path data"),
        ("objects.7.path", "M1 1" * 6000, "at most 20000 characters"),
        ("objects.7.path", 7, "must be a string"),
        ("objects.7.icon", "x" * 101, "at most 100 characters"),
        ("objects.7.invert", "yes", "true or false"),
        ("objects.0.padding_mm", -0.5, "at least 0"),
        ("objects.0.padding_mm", "1", "must be a number"),
        ("objects.7.padding_mm", True, "must be a number"),
    ],
)
def test_invalid_templates(path: str, value, fragment: str):
    with pytest.raises(ValidationError) as excinfo:
        validate_template(mutated(path, value))
    assert fragment in str(excinfo.value)


@pytest.mark.parametrize(
    "path",
    ["peelprint", "name", "media", "media.width_mm", "objects.0.id", "objects.0.type",
     "objects.0.x", "objects.0.w", "objects.0.text", "objects.1.symbology", "objects.2.data",
     "objects.3.asset", "objects.5.x2", "objects.7.path"],
)
def test_required_template_fields(path: str):
    with pytest.raises(ValidationError):
        validate_template(mutated(path, None, delete=True))


def test_an_icon_named_by_a_variable_needs_no_path():
    doc = copy.deepcopy(TEMPLATE)
    doc["objects"][7] = {"id": "o8", "type": "icon", "x": 1, "y": 1, "w": 8, "h": 8,
                         "icon": "{{symbol}}"}
    assert validate_template(doc) is doc
    doc["objects"][7]["path"] = "<svg>"
    with pytest.raises(ValidationError, match="SVG path data"):
        validate_template(doc)
    doc["objects"][7] = {"id": "o8", "type": "icon", "x": 1, "y": 1, "w": 8, "h": 8,
                         "icon": "mdi:alert"}
    with pytest.raises(ValidationError, match="path is required"):
        validate_template(doc)
    doc["objects"][7]["icon"] = 5
    with pytest.raises(ValidationError):
        validate_template(doc)


def test_minimal_template_is_valid():
    validate_template({"peelprint": 1, "name": "x", "media": {"width_mm": 1, "height_mm": 1}})
    with pytest.raises(ValidationError):
        validate_template([])


def test_error_messages_name_the_field():
    with pytest.raises(ValidationError, match=r"objects\[2\]\.ecc"):
        validate_template(mutated("objects.2.ecc", "Z"))


# -- assets -------------------------------------------------------------------


@pytest.mark.parametrize(
    ("data", "ext"),
    [
        (PNG, "png"),
        (b"\xff\xd8\xff\xe0\x00\x10JFIF", "jpg"),
        (b"GIF89a\x01\x00", "gif"),
        (b"GIF87a\x01\x00", "gif"),
        (b"RIFF\x24\x00\x00\x00WEBPVP8 ", "webp"),
        (SVG, "svg"),
        (b"\xef\xbb\xbf<svg viewBox='0 0 1 1'/>", "svg"),
        (b'<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n<svg>', "svg"),
        (b"<html><script>alert(1)</script></html>", None),
        (b"<p>about <svg> elements</p>", None),
        (b"RIFF\x24\x00\x00\x00WAVEfmt ", None),
        (b"%PDF-1.4", None),
        (b"MZ\x90\x00", None),
        (b"", None),
    ],
)
def test_sniff_image(data: bytes, ext):
    assert sniff_image(data) == ext


def test_assets_are_content_addressed(store: Store):
    info = store.put_asset(PNG)
    digest = hashlib.sha256(PNG).hexdigest()
    assert info == {"hash": digest, "ext": "png", "mime": "image/png", "size": len(PNG)}
    assert store.put_asset(PNG) == info  # idempotent
    path, ext = store.find_asset(digest)
    assert path == store.assets_dir / f"{digest}.png" and ext == "png"
    assert path.read_bytes() == PNG
    assert os.listdir(store.assets_dir) == [f"{digest}.png"]
    with pytest.raises(NotFound):
        store.find_asset("0" * 64)


def test_asset_rejections(store: Store):
    with pytest.raises(ValidationError, match="unsupported image type"):
        store.put_asset(b"#!/bin/sh\nrm -rf /\n")
    with pytest.raises(ValidationError, match="empty"):
        store.put_asset(b"")
    with pytest.raises(ValidationError, match="5 MB"):
        store.put_asset(PNG + b"\x00" * (5 * 1024 * 1024))
    assert os.listdir(store.assets_dir) == []


# -- history ------------------------------------------------------------------


def test_history_keeps_the_newest_n(store: Store):
    for number in range(8):
        store.append_history({"job_id": number})
    assert [e["job_id"] for e in store.history()] == [7, 6, 5, 4, 3]  # limit is 5
    assert [e["job_id"] for e in store.history(2)] == [7, 6]
    assert len(store.history_path.read_text().splitlines()) == 5


def test_history_tolerates_corrupt_lines(store: Store):
    store.append_history({"job_id": 1})
    with open(store.history_path, "a") as handle:
        handle.write("{truncated\n\n[1, 2]\n")
    store.append_history({"job_id": 2})
    assert [e["job_id"] for e in store.history()] == [2, 1]
    assert store.history_path.read_text().count("\n") == 2  # rewritten clean


def test_empty_history(store: Store):
    assert store.history() == []
