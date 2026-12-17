"""Build the PeelPrint website: static HTML for GitHub Pages.

    python site/build.py --out _site

The documentation pages are generated from docs/*.md, so the repository's
Markdown stays the only copy. The other pages are HTML fragments in
site/pages/, and the gallery is generated from site/gallery/. Everything is
wrapped in site/layout.html.

Needs the `markdown` package (a dev dependency; the server itself still has
none). The build fails when a page links to a page, file or heading that does
not exist.
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import shutil
import sys
from html.parser import HTMLParser
from pathlib import Path

import markdown

SITE = Path(__file__).resolve().parent
ROOT = SITE.parent
DOCS = ROOT / "docs"
FONTS = ROOT / "peelprint" / "static" / "fonts"
DEFAULT_REPO = "https://github.com/jrouvier/peelprint"

# The documentation sidebar: (group, [(file stem, short title, one-line summary)]).
DOC_NAV = [
    ("Get started", [
        ("install", "Installing", "pipx, Docker, a Proxmox LXC or a Raspberry Pi."),
        ("configuration", "Configuration",
         "The config file, the data directory, every setting and the command line."),
        ("printers", "Printer setup",
         "Calibrating the feed direction, PDF or PWG raster, and the label stock catalog."),
        ("compatibility", "Printer compatibility",
         "What has been tested, what should work, and how to report a printer."),
    ]),
    ("Make labels", [
        ("printing", "Printing",
         "One label, filling in variables, and batches from a spreadsheet."),
        ("templates", "Templates", "The template file format and variables."),
        ("fonts", "Fonts", "The bundled fonts and how to add your own."),
        ("icons", "Icons", "The icon library, how icons print, and custom outlines."),
        ("print-queue", "Print queue", "Collecting labels and printing them together."),
    ]),
    ("Connect other things", [
        ("mcp", "MCP server", "Letting an AI assistant design, preview and queue labels."),
        ("api", "HTTP API", "The endpoints and the print request."),
    ]),
    ("Run it safely", [
        ("security", "Security",
         "What the server defends against, and running behind a reverse proxy."),
        ("troubleshooting", "Troubleshooting",
         "Offline printers, sideways labels, wrong sizes, 403 and 421 answers."),
        ("faq", "Questions and answers",
         "Other printers, phones, the internet, and what PeelPrint will not do."),
    ]),
]

SITE_NAV = [
    ("index.html", "Overview"),
    ("gallery.html", "Gallery"),
    ("docs/index.html", "Documentation"),
    ("assistant.html", "AI assistant"),
]

# The gallery, in display order: (file stem in site/gallery/, what it shows).
GALLERY = [
    ("pantry-jar", "A name, an origin and a best-before date, with a serial "
     "number as text, barcode and QR code."),
    ("storage-bin", "What is in the box and where it goes. The symbol is a variable, "
     "so each bin can have its own."),
    ("cable-tag", "Which device a cable belongs to and where the other end goes."),
    ("asset-tag", "An owner line and a Code 128 asset number that a scanner can read."),
    ("freezer-bag", "What it is, how much, and the date it was frozen, filled in for you."),
    ("guest-wifi", "A QR code that joins a phone to the network, "
     "with the name and password in print."),
    ("shipping-address", "Sender, recipient and an order barcode. The address is one field: "
     "write \\n between its lines, in the form or in a spreadsheet."),
    ("return-address", "Your name and address, small, for the corner of an envelope."),
    ("fragile-parcel", "A headline you can change and three handling symbols, to stick "
     "beside the address."),
    ("name-badge", "A first name that fills the badge, with a line for a role or a team. "
     "Print a whole guest list from a spreadsheet."),
    ("numbered-ticket", "A raffle or cloakroom ticket. The number counts up by itself "
     "through a batch."),
    ("shelf-price", "A product, its price and unit price, and an EAN-13 barcode for the till."),
    ("parts-drawer", "A part, what it is and where it lives, with the stock code "
     "as a Data Matrix."),
    ("network-port", "A patch panel or wall port and where its cable ends up."),
    ("caution-bottle", "What is in the bottle and what not to do with it. "
     "The warning symbol is a variable."),
    ("service-reminder", "When something was last changed and when it is due again."),
    ("plant-marker", "A plant, its variety and the day it was sown, filled in for you."),
    ("spice-jar-lid", "A round label for the lid, so the jar can be found from above."),
    ("file-folder", "A category, a title and a year for the tab of a folder."),
    ("book-spine", "A class number, author letters, year and copy, stacked for a spine."),
]


def slugify(value: str, separator: str = "-") -> str:
    """Heading ids the way GitHub makes them, so links work in both places."""
    value = re.sub(r"[^\w\- ]", "", value.strip().lower())
    return value.replace(" ", separator)


def fill(text: str, values: dict[str, str]) -> str:
    """Replace %name% tokens. Unknown tokens are left alone."""
    return re.sub(r"%(\w+)%", lambda m: values.get(m.group(1), m.group(0)), text)


def read_page(path: Path) -> tuple[dict[str, str], str]:
    """A page fragment: leading `<!-- key: value -->` lines, then the body."""
    meta: dict[str, str] = {}
    lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
    while lines and (m := re.fullmatch(r"<!--\s*(\w+):\s*(.*?)\s*-->\s*", lines[0])):
        meta[m.group(1)] = m.group(2)
        lines.pop(0)
    return meta, "".join(lines)


class Builder:
    def __init__(self, out: Path, repo_url: str, base_path: str) -> None:
        self.out = out
        self.repo = repo_url.rstrip("/")
        self.base = base_path.rstrip("/") + "/"
        self.layout = (SITE / "layout.html").read_text(encoding="utf-8")
        self.doc_titles = {stem: title for _, items in DOC_NAV for stem, title, _ in items}

    # -- output ---------------------------------------------------------

    def write(self, rel: str, *, title: str, description: str, body: str,
              current: str, absolute: bool = False) -> None:
        """Wrap `body` in the layout and write it to `rel` (a path under out)."""
        root = self.base if absolute else "../" * rel.count("/")
        here = ' aria-current="page"'
        nav = "\n".join(
            f'      <a href="{root}{href}"{here if href == current else ""}>{label}</a>'
            for href, label in SITE_NAV
        )
        values = {"root": root, "repo": self.repo}
        page = fill(self.layout, {
            **values,
            "title": html.escape(title),
            "description": html.escape(description, quote=True),
            "nav": nav,
            "body": fill(body, values),
        })
        target = self.out / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(page, encoding="utf-8")

    # -- documentation --------------------------------------------------

    def doc_sidebar(self, current: str) -> str:
        parts = ['<nav class="docs-nav" aria-label="Documentation">']
        for group, items in DOC_NAV:
            parts.append(f"<h2>{group}</h2>\n<ul>")
            for stem, title, _ in items:
                here = ' aria-current="page"' if stem == current else ""
                parts.append(f'<li><a href="{stem}.html"{here}>{title}</a></li>')
            parts.append("</ul>")
        parts.append("</nav>")
        return "\n".join(parts)

    def rewrite_doc_link(self, href: str) -> str:
        """Links between Markdown files become links between pages; links to
        other files in the repository go to GitHub."""
        if re.match(r"[a-z][a-z0-9+.-]*:|#", href):
            return href
        path, _, fragment = href.partition("#")
        fragment = f"#{fragment}" if fragment else ""
        target = (DOCS / path).resolve()
        if path.endswith(".md") and target.parent == DOCS and target.is_file():
            return f"{target.stem}.html{fragment}"
        if target.is_relative_to(ROOT) and not target.is_relative_to(DOCS) and target.exists():
            kind = "tree" if target.is_dir() else "blob"
            return f"{self.repo}/{kind}/main/{target.relative_to(ROOT).as_posix()}{fragment}"
        return href

    def build_doc(self, stem: str, previous: str | None, following: str | None) -> None:
        source = (DOCS / f"{stem}.md").read_text(encoding="utf-8")
        md = markdown.Markdown(
            extensions=["fenced_code", "tables", "sane_lists", "toc"],
            extension_configs={"toc": {"slugify": slugify}},
            output_format="html",
        )
        body = md.convert(source)

        def relink(match: re.Match[str]) -> str:
            return f'href="{html.escape(self.rewrite_doc_link(html.unescape(match.group(1))))}"'

        body = re.sub(r'href="([^"]*)"', relink, body)
        body = body.replace("&lt;repository URL&gt;", self.repo)
        body = body.replace("<table>", '<div class="table-scroll"><table>')
        body = body.replace("</table>", "</table></div>")
        body = re.sub(r"(</h1>\s*)<p>", r'\1<p class="lede">', body, count=1)

        top = md.toc_tokens[0] if md.toc_tokens else None
        title = html.unescape(top["name"]) if top else self.doc_titles[stem]
        sections = top["children"] if top else []
        toc = ""
        if len(sections) > 1:
            links = "\n".join(f'<li><a href="#{s["id"]}">{s["name"]}</a></li>' for s in sections)
            toc = (f'<nav class="toc" aria-label="On this page">\n<h2>On this page</h2>\n'
                   f"<ul>\n{links}\n</ul>\n</nav>")

        pager = ['<nav class="pager" aria-label="Previous and next page">']
        if previous:
            pager.append(f'<a href="{previous}.html"><small>Previous</small>'
                         f"{self.doc_titles[previous]}</a>")
        if following:
            pager.append(f'<a class="next" href="{following}.html"><small>Next</small>'
                         f"{self.doc_titles[following]}</a>")
        pager.append("</nav>")

        summary = next(s for _, items in DOC_NAV for name, _, s in items if name == stem)
        self.write(
            f"docs/{stem}.html",
            title=f"{title} · PeelPrint",
            description=summary,
            current="docs/index.html",
            body="\n".join([
                '<div class="wrap docs">',
                self.doc_sidebar(stem),
                f'<main class="prose" id="main">\n{body}',
                "\n".join(pager),
                f'<p class="edit"><a href="{self.repo}/blob/main/docs/{stem}.md">'
                "Edit this page on GitHub</a></p>",
                "</main>",
                toc,
                "</div>",
            ]),
        )

    def build_docs(self) -> None:
        order = [stem for _, items in DOC_NAV for stem, _, _ in items]
        on_disk = {p.stem for p in DOCS.glob("*.md")}
        if set(order) != on_disk:
            missing = ", ".join(sorted(on_disk - set(order))) or "none"
            gone = ", ".join(sorted(set(order) - on_disk)) or "none"
            raise SystemExit(f"DOC_NAV in site/build.py does not match docs/*.md "
                             f"(not in DOC_NAV: {missing}; no such file: {gone})")
        for i, stem in enumerate(order):
            self.build_doc(stem, order[i - 1] if i else None,
                           order[i + 1] if i + 1 < len(order) else None)

        groups = []
        for group, items in DOC_NAV:
            rows = "\n".join(
                f'<div><dt><a href="{stem}.html">{title}</a></dt>'
                f"<dd>{html.escape(summary)}</dd></div>"
                for stem, title, summary in items
            )
            groups.append(f"<h2>{group}</h2>\n<dl class=\"doc-index\">\n{rows}\n</dl>")
        self.write(
            "docs/index.html",
            title="Documentation · PeelPrint",
            description="How to install, set up and use PeelPrint.",
            current="docs/index.html",
            body="\n".join([
                '<div class="wrap docs">',
                self.doc_sidebar(""),
                '<main class="prose" id="main">',
                "<h1>Documentation</h1>",
                '<p class="lede">New here? Start with <a href="install.html">Installing</a>, '
                'then <a href="printers.html">Printer setup</a>.</p>',
                "\n".join(groups),
                "</main>",
                "</div>",
            ]),
        )
        for image in DOCS.glob("*.png"):
            shutil.copy2(image, self.out / "docs" / image.name)

    # -- gallery --------------------------------------------------------

    def gallery_cards(self) -> str:
        cards = []
        for stem, blurb in GALLERY:
            template = json.loads((SITE / "gallery" / f"{stem}.json").read_text(encoding="utf-8"))
            if not (SITE / "gallery" / f"{stem}.png").is_file():
                raise SystemExit(f"site/gallery/{stem}.png is missing: "
                                 "run node site/render_gallery.mjs")
            media = template["media"]
            size = f'{media["width_mm"]:g} × {media["height_mm"]:g} mm'
            fields = ", ".join(v["label"].lower() for v in template["variables"])
            name = html.escape(template["name"])
            # 300 dots per inch on the label; 1 mm is 6 CSS px at full width.
            width = round(media["width_mm"] * 6)
            cards.append(
                f'<article class="specimen">\n'
                f'<div class="specimen-desk"><img src="gallery/{stem}.png" alt="The {name} label" '
                f'style="width:{width}px" loading="lazy"></div>\n'
                f"<h2>{name}</h2>\n"
                f"<p>{html.escape(blurb)}</p>\n"
                f"<p class=\"specimen-meta\">{size}. You fill in: {html.escape(fields)}.</p>\n"
                f'<p><a href="gallery/{stem}.json" download>Download the template</a></p>\n'
                f"</article>"
            )
        return "\n".join(cards)

    # -- everything -----------------------------------------------------

    def build(self) -> None:
        if self.out.exists():
            shutil.rmtree(self.out)
        self.out.mkdir(parents=True)

        shutil.copytree(SITE / "static", self.out, dirs_exist_ok=True)
        for family in ("archivo-black", "atkinson-hyperlegible", "jetbrains-mono"):
            shutil.copytree(FONTS / family, self.out / "fonts" / family)
        shutil.copytree(SITE / "gallery", self.out / "gallery")
        (self.out / ".nojekyll").write_text("", encoding="utf-8")

        self.build_docs()
        extra = {"gallery": self.gallery_cards()}
        for path in sorted((SITE / "pages").glob("*.html")):
            meta, body = read_page(path)
            self.write(
                path.name,
                title=meta["title"],
                description=meta.get("description", ""),
                current=meta.get("nav", path.name),
                body=fill(body, extra),
                # The 404 page is served for any address, so its links cannot be relative.
                absolute=path.name == "404.html",
            )

        problems = check_links(self.out, self.base)
        if problems:
            raise SystemExit("Broken links:\n  " + "\n  ".join(problems))


class _Collector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.ids: set[str] = set()
        self.links: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        for name, value in attrs:
            if not value:
                continue
            if name == "id":
                self.ids.add(value)
            elif name in ("href", "src", "poster"):
                self.links.append(value)
            elif name == "srcset":
                self.links.extend(part.split()[0] for part in value.split(",") if part.strip())


def check_links(out: Path, base: str = "/") -> list[str]:
    """Every local link, image and #fragment in the built site must resolve."""
    pages: dict[Path, _Collector] = {}
    for path in out.rglob("*.html"):
        collector = _Collector()
        collector.feed(path.read_text(encoding="utf-8"))
        pages[path.resolve()] = collector

    problems = []
    for page, collector in sorted(pages.items()):
        for link in collector.links:
            if re.match(r"[a-z][a-z0-9+.-]*:", link):
                continue
            path, _, fragment = link.partition("#")
            if path.startswith(base):
                target = (out / path[len(base):]).resolve()
            else:
                target = (page.parent / path).resolve() if path else page
            if target.is_dir():
                target = target / "index.html"
            where = page.relative_to(out.resolve()).as_posix()
            if not target.is_file():
                problems.append(f"{where}: {link} (no such file)")
            elif fragment and target in pages and fragment not in pages[target].ids:
                problems.append(f"{where}: {link} (no such heading)")
    return problems


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=ROOT / "_site", help="output directory")
    parser.add_argument("--repo-url", default=None,
                        help="the repository's web address (default: from $GITHUB_REPOSITORY)")
    parser.add_argument("--base-path", default="/",
                        help="the path the site is served under, such as /peelprint")
    args = parser.parse_args(argv)
    repo = args.repo_url
    if not repo:
        name = os.environ.get("GITHUB_REPOSITORY")
        repo = f"https://github.com/{name}" if name else DEFAULT_REPO
    Builder(args.out.resolve(), repo, args.base_path).build()
    print(f"Built {args.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
