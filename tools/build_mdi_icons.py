"""Build the vendored icon library from the @mdi/svg npm package.

    npm pack @mdi/svg && mkdir mdi && tar -xzf mdi-svg-*.tgz -C mdi
    python3 tools/build_mdi_icons.py mdi/package peelprint/static/vendor/mdi

Writes icons.json and copies LICENSE.  Icons the package marks as deprecated
are left out: at the time of writing those are the brand logos, which are
trademarks and which Pictogrammers is removing.  Development tooling only.
"""

import json
import re
import shutil
import sys
from pathlib import Path

PATH_RE = re.compile(r'<path d="([^"]+)" ?/>')


def build(package: Path, out_dir: Path) -> None:
    meta = json.loads((package / "meta.json").read_text(encoding="utf-8"))
    version = json.loads((package / "package.json").read_text(encoding="utf-8"))["version"]
    tags: list[str] = []
    icons = []
    for entry in sorted(meta, key=lambda e: e["name"]):
        if entry["deprecated"]:
            continue
        svg = (package / "svg" / f"{entry['name']}.svg").read_text(encoding="utf-8")
        paths = PATH_RE.findall(svg)
        if len(paths) != 1 or 'viewBox="0 0 24 24"' not in svg:
            raise SystemExit(f"{entry['name']}: not a single path on a 24 x 24 grid")
        for tag in entry["tags"]:
            if tag not in tags:
                tags.append(tag)
        icons.append(
            [
                entry["name"],
                paths[0],
                " ".join(entry["aliases"]),
                [tags.index(tag) for tag in entry["tags"]],
            ]
        )
    doc = {
        "set": "mdi",
        "name": "Material Design Icons",
        "version": version,
        "grid": 24,
        "tags": tags,
        "icons": icons,
    }
    out_dir.mkdir(parents=True, exist_ok=True)
    with (out_dir / "icons.json").open("w", encoding="utf-8") as f:
        json.dump(doc, f, separators=(",", ":"), ensure_ascii=False)
        f.write("\n")
    shutil.copyfile(package / "LICENSE", out_dir / "LICENSE")
    print(f"{version}: {len(icons)} icons, longest path {max(len(i[1]) for i in icons)}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    build(Path(sys.argv[1]), Path(sys.argv[2]))
