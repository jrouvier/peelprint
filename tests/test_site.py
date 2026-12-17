"""The website builds, and every link in it resolves."""

import importlib.util
from pathlib import Path

import pytest

pytest.importorskip("markdown")

ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture(scope="module")
def build():
    spec = importlib.util.spec_from_file_location("site_build", ROOT / "site" / "build.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_site_builds(build, tmp_path):
    out = tmp_path / "site"
    # Raises SystemExit, listing them, if a link, image or #heading is broken
    # or a page in docs/ is missing from the sidebar.
    build.Builder(out, "https://example.com/repo", "/peelprint").build()

    for page in ("index.html", "gallery.html", "assistant.html", "404.html", "docs/index.html"):
        assert (out / page).is_file(), page
    for doc in (ROOT / "docs").glob("*.md"):
        assert (out / "docs" / f"{doc.stem}.html").is_file(), doc.name

    install = (out / "docs" / "install.html").read_text(encoding="utf-8")
    assert 'href="configuration.html"' in install
    assert "https://example.com/repo/blob/main/contrib/proxmox-lxc.md" in install
    assert "repository URL" not in install
    # Served for any address, so its links are absolute.
    assert 'href="/peelprint/site.css"' in (out / "404.html").read_text(encoding="utf-8")


def test_broken_link_is_reported(build, tmp_path):
    (tmp_path / "a.html").write_text('<a href="b.html#x">b</a><a href="c.html">c</a>')
    (tmp_path / "b.html").write_text('<h2 id="y">y</h2>')
    problems = build.check_links(tmp_path)
    assert problems == ["a.html: b.html#x (no such heading)", "a.html: c.html (no such file)"]


def test_slugify_matches_github(build):
    assert build.slugify("Print format: PDF or PWG raster") == "print-format-pdf-or-pwg-raster"
    assert build.slugify("1. pipx, on the same host as CUPS") == "1-pipx-on-the-same-host-as-cups"
