"""The user-facing options of a CUPS queue's PPD file.

CUPS does not report a driver's own options (a DYMO's ``DymoCutOptions``,
say) in Get-Printer-Attributes, but it serves the queue's PPD at
``/printers/<queue>.ppd``. This module reads the ``*OpenUI`` blocks of that
file (Adobe PPD 4.3) into plain data, so the printer settings can offer each
option as a choice. A chosen value is sent with every job as an IPP job
attribute of the same name, as ``lp -o Name=Value`` does.

Only the option list is read; the PostScript and PJL code in the file is
skipped. The parser works line by line with plain string operations.
"""

from __future__ import annotations

#: A PPD larger than this is not read.
MAX_PPD_BYTES = 2 * 1024 * 1024
MAX_OPTIONS = 64
MAX_CHOICES = 64
MAX_LABEL = 120

#: Options PeelPrint sets itself, from the label size and resolution.
SKIPPED_OPTIONS = frozenset({"PageSize", "PageRegion", "Resolution"})


def _decode(data: bytes) -> str:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("latin-1")


def _keyword_ok(keyword: str) -> bool:
    """A main or option keyword: printable ASCII, no space, '/', ':' or '.'."""
    return (
        0 < len(keyword) <= 64
        and keyword.isascii()
        and keyword.isprintable()
        and not any(c in keyword for c in " /:.\"")
    )


def _label(text: str, fallback: str) -> str:
    text = " ".join(text.split())[:MAX_LABEL]
    return text or fallback


def parse_options(data: bytes) -> list[dict]:
    """The options of a PPD, in file order.

    Each is ``{"keyword", "label", "default", "choices": [{"value", "label"}]}``.
    ``default`` is the queue's own default choice, or None. PickMany options,
    options with fewer than two choices and the ones in
    :data:`SKIPPED_OPTIONS` are left out.
    """
    if len(data) > MAX_PPD_BYTES:
        return []
    options: list[dict] = []
    defaults: dict[str, str] = {}
    current: dict | None = None
    in_string = False
    for raw in _decode(data).splitlines():
        if in_string:
            # The rest of a quoted value that spans lines; quotes cannot nest.
            in_string = '"' not in raw
            continue
        line = raw.rstrip()
        if not line.startswith("*") or line.startswith("*%"):
            continue
        head, colon, value = line[1:].partition(":")
        if not colon:
            continue
        value = value.strip()
        if value.startswith('"') and value.count('"') == 1:
            in_string = True
        keyword, _, option = head.partition(" ")
        option = option.strip()

        if keyword in ("OpenUI", "JCLOpenUI"):
            name, _, label = option.partition("/")
            name = name.removeprefix("*")
            kind = value.split()[0] if value else ""
            if current is None and _keyword_ok(name) and kind in ("PickOne", "Boolean"):
                current = {"keyword": name, "label": _label(label, name), "choices": []}
            continue
        if keyword in ("CloseUI", "JCLCloseUI"):
            if current is not None and value.removeprefix("*") == current["keyword"]:
                if len(current["choices"]) >= 2 and current["keyword"] not in SKIPPED_OPTIONS:
                    if len(options) < MAX_OPTIONS:
                        options.append(current)
                current = None
            continue
        if keyword.startswith("Default") and not option:
            name = keyword.removeprefix("Default")
            if _keyword_ok(name):
                defaults.setdefault(name, value)
            continue
        if current is not None and keyword == current["keyword"] and option:
            choice, _, label = option.partition("/")
            values = {c["value"] for c in current["choices"]}
            if _keyword_ok(choice) and choice not in values:
                if len(current["choices"]) < MAX_CHOICES:
                    current["choices"].append({"value": choice, "label": _label(label, choice)})

    for item in options:
        default = defaults.get(item["keyword"])
        item["default"] = (
            default if any(c["value"] == default for c in item["choices"]) else None
        )
    return options
