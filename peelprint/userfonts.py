"""Fonts added on this server (DESIGN.md D2): one folder per family.

The fonts directory (``fonts_dir`` in config.toml, by default ``fonts/`` in the
data directory) holds one sub-folder per family, named exactly as the family
should appear in the editor::

    fonts/
      Lato/
        Lato-Regular.ttf
        Lato-Italic.ttf
        Lato-Bold.ttf
        Lato-BoldItalic.ttf

The weight and style come from the end of each file name: the part after the
last ``-`` or ``_`` (``Regular``, ``Bold``, ``SemiBoldItalic``, ``Italic``,
``Light`` ...). A name without a separator that is not itself a style word is
the regular face. TrueType, OpenType, WOFF and WOFF2 files are accepted; the
first bytes are checked, so a misnamed file is reported instead of served.

The folder is read again on every request, so fonts dropped in appear on the
next page load without a restart. Bundled families take precedence over a
folder with the same name (the client skips it).
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

__all__ = [
    "FONT_TYPES",
    "FontFace",
    "FontScan",
    "MAX_FONT_BYTES",
    "parse_style",
    "scan_fonts",
]

#: Content types by extension.
FONT_TYPES = {
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
}

#: CSS ``format()`` hints by extension.
FONT_FORMATS = {".woff2": "woff2", ".woff": "woff", ".ttf": "truetype", ".otf": "opentype"}

#: The signatures each extension may start with (sfnt version or WOFF tag).
_MAGIC = {
    ".woff2": (b"wOF2",),
    ".woff": (b"wOFF",),
    ".ttf": (b"\x00\x01\x00\x00", b"true", b"OTTO"),
    ".otf": (b"OTTO", b"\x00\x01\x00\x00"),
}

#: A font file larger than this is skipped (CJK fonts are ~20 MB as TTF).
MAX_FONT_BYTES = 32 * 1024 * 1024
#: At most this many families and faces are listed.
MAX_FAMILIES = 100
MAX_FACES_PER_FAMILY = 36

_WEIGHTS = {
    "thin": 100,
    "hairline": 100,
    "extralight": 200,
    "ultralight": 200,
    "light": 300,
    "regular": 400,
    "normal": 400,
    "book": 400,
    "roman": 400,
    "medium": 500,
    "semibold": 600,
    "demibold": 600,
    "bold": 700,
    "extrabold": 800,
    "ultrabold": 800,
    "black": 900,
    "heavy": 900,
}

#: Family names that are safe in a CSS font string and in a path segment.
_FAMILY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._&+()'-]{0,62}$")
_FACE_ID_RE = re.compile(r"^[0-9a-f]{20}$")


def parse_style(stem: str) -> tuple[int, bool] | None:
    """``(weight, italic)`` from a file name without its extension, or None.

    >>> parse_style("Lato-BoldItalic")
    (700, True)
    >>> parse_style("Lato")
    (400, False)
    """
    parts = re.split(r"[-_]", stem)
    has_separator = len(parts) > 1
    word = parts[-1].lower().replace(" ", "")
    italic = False
    for suffix in ("italic", "oblique", "it"):
        if word.endswith(suffix) and (word[: -len(suffix)] in _WEIGHTS or word == suffix):
            italic = True
            word = word[: -len(suffix)]
            break
    if word == "":
        return 400, italic
    if word in _WEIGHTS:
        return _WEIGHTS[word], italic
    if not has_separator:
        return 400, False
    return None


@dataclass(frozen=True)
class FontFace:
    family: str
    weight: int
    italic: bool
    path: Path
    ext: str

    @property
    def id(self) -> str:
        """A stable, URL-safe id: derived from the folder and file name."""
        key = f"{self.path.parent.name}/{self.path.name}".encode()
        return hashlib.sha256(key).hexdigest()[:20]

    @property
    def url(self) -> str:
        return f"/api/fonts/{self.id}{self.ext}"

    def to_json(self) -> dict:
        return {
            "weight": self.weight,
            "italic": self.italic,
            "file": self.url,
            "format": FONT_FORMATS[self.ext],
            "name": self.path.name,
        }


@dataclass(frozen=True)
class FontScan:
    families: dict[str, list[FontFace]]
    problems: list[str]

    def to_json(self) -> dict:
        return {
            "families": [
                {"family": name, "faces": [face.to_json() for face in faces]}
                for name, faces in self.families.items()
            ],
            "problems": self.problems,
        }

    def find(self, face_id: str, ext: str) -> FontFace | None:
        if not _FACE_ID_RE.fullmatch(face_id):
            return None
        for faces in self.families.values():
            for face in faces:
                if face.id == face_id and face.ext == ext:
                    return face
        return None


def _signature_ok(path: Path, ext: str) -> bool:
    try:
        with path.open("rb") as fh:
            head = fh.read(4)
    except OSError:
        return False
    return head in _MAGIC[ext]


def scan_fonts(directory: Path | None) -> FontScan:
    """List the families in ``directory``; a missing directory has none."""
    families: dict[str, list[FontFace]] = {}
    problems: list[str] = []
    if directory is None:
        return FontScan(families, problems)
    try:
        folders = sorted(p for p in directory.iterdir() if p.is_dir())
    except (FileNotFoundError, NotADirectoryError):
        return FontScan(families, problems)
    except OSError as exc:
        return FontScan(families, [f"the fonts folder cannot be read: {exc.strerror or exc}"])

    try:
        loose = sorted(p.name for p in directory.iterdir() if p.suffix.lower() in FONT_TYPES)
    except OSError:
        loose = []
    if loose:
        problems.append(
            f"font files directly in the fonts folder are ignored ({', '.join(loose[:5])}): "
            "put each family in its own folder named after it"
        )

    for folder in folders:
        name = folder.name
        if name.startswith("."):
            continue
        if not _FAMILY_RE.fullmatch(name):
            problems.append(
                f"folder {name!r}: a family name may use letters, digits, spaces "
                "and . _ & + ( ) ' - (at most 63 characters, starting with a letter or digit)"
            )
            continue
        if len(families) >= MAX_FAMILIES:
            problems.append(f"more than {MAX_FAMILIES} font families; the rest are ignored")
            break
        faces: dict[tuple[int, bool], FontFace] = {}
        try:
            files = sorted(p for p in folder.iterdir() if p.is_file())
        except OSError as exc:
            problems.append(f"{name}: cannot be read ({exc.strerror or exc})")
            continue
        for path in files:
            ext = path.suffix.lower()
            if path.name.startswith(".") or ext not in FONT_TYPES:
                continue
            where = f"{name}/{path.name}"
            style = parse_style(path.stem)
            if style is None:
                problems.append(
                    f"{where}: the weight and style cannot be told from the name; end it in "
                    "-Regular, -Italic, -Bold, -BoldItalic, -Light, -SemiBold ..."
                )
                continue
            try:
                size = path.stat().st_size
            except OSError:
                continue
            if size > MAX_FONT_BYTES:
                problems.append(f"{where}: larger than {MAX_FONT_BYTES // (1024 * 1024)} MB")
                continue
            if not _signature_ok(path, ext):
                problems.append(f"{where}: not a {ext[1:].upper()} font file")
                continue
            if style in faces:
                other = faces[style].path.name
                problems.append(f"{where}: the same weight and style as {other}; ignored")
                continue
            if len(faces) >= MAX_FACES_PER_FAMILY:
                problems.append(
                    f"{name}: more than {MAX_FACES_PER_FAMILY} faces; the rest are ignored"
                )
                break
            faces[style] = FontFace(name, style[0], style[1], path, ext)
        if faces:
            families[name] = sorted(faces.values(), key=lambda f: (f.italic, f.weight))
        else:
            problems.append(f"{name}: no usable font files")
    return FontScan(families, problems)
