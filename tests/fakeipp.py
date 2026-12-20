"""A fake IPP print server for tests and frontend development. Standard library only.

It serves two printers from the fixtures in ``tests/fixtures``:

``/printers/DYMO_LW450T``
    A CUPS queue for a DYMO LabelWriter 450 Turbo.  Its attributes were
    captured from real hardware.  Accepts PDF and PWG raster.
``/ipp/print``
    An IPP Everywhere label printer.  Its attributes are hand-written.  It
    accepts PWG raster only, and reports job attributes it does not support.

Supported operations: Get-Printer-Attributes, Print-Job, Get-Jobs, Cancel-Job
and CUPS-Get-Printers.  Nothing is ever printed; documents are kept in memory
and, with ``--save-dir``, written to disk for inspection.

Run it standalone with::

    python -m tests.fakeipp --port 8631 --save-dir /tmp/labels

Use it from a test with::

    with FakeIppServer() as fake:
        uri = fake.uri(DYMO_PATH)
"""

from __future__ import annotations

import argparse
import json
import threading
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import TCPServer
from typing import Any

from peelprint import ipp, pwgraster
from peelprint.ipp import Attribute, Group, Message, Op, Tag, Value

FIXTURES = Path(__file__).parent / "fixtures"
DYMO_PATH = "/printers/DYMO_LW450T"
EVERYWHERE_PATH = "/ipp/print"
TAPE_PATH = "/printers/TAPE"

STATUS_OK = 0x0000
STATUS_OK_IGNORED = 0x0001
STATUS_BAD_REQUEST = 0x0400
STATUS_NOT_POSSIBLE = 0x0404
STATUS_NOT_FOUND = 0x0406
STATUS_FORMAT_NOT_SUPPORTED = 0x040A
STATUS_ATTRIBUTES_NOT_SUPPORTED = 0x040B
STATUS_FORMAT_ERROR = 0x0411
STATUS_OPERATION_NOT_SUPPORTED = 0x0501

JOB_PENDING, JOB_PROCESSING, JOB_CANCELED, JOB_COMPLETED = 3, 5, 7, 9

_SYNTAXES = {
    "integer": Tag.INTEGER,
    "boolean": Tag.BOOLEAN,
    "enum": Tag.ENUM,
    "keyword": Tag.KEYWORD,
    "name": Tag.NAME,
    "text": Tag.TEXT,
    "uri": Tag.URI,
    "charset": Tag.CHARSET,
    "language": Tag.NATURAL_LANGUAGE,
    "mime": Tag.MIME_MEDIA_TYPE,
    "resolution": Tag.RESOLUTION,
    "range": Tag.RANGE_OF_INTEGER,
    "no-value": Tag.NO_VALUE,
    "collection": Tag.BEG_COLLECTION,
}


def _value(syntax: str, raw: Any) -> Value:
    tag = _SYNTAXES[syntax]
    if tag == Tag.BEG_COLLECTION:
        return Value(
            tag, {name: [_value(member[0], v) for v in member[1]] for name, member in raw.items()}
        )
    if tag == Tag.RESOLUTION:
        return Value.resolution(*raw)
    if tag == Tag.RANGE_OF_INTEGER:
        return Value.int_range(*raw)
    return Value(tag, raw)


def load_json_fixture(path: Path) -> list[Attribute]:
    """Attributes from a hand-written JSON fixture (see fixtures/README.md)."""
    doc = json.loads(path.read_text(encoding="utf-8"))
    return [
        Attribute(name, [_value(syntax, raw) for raw in values])
        for name, syntax, values in doc["attributes"]
    ]


def load_ipp_fixture(path: Path) -> list[Attribute]:
    """Printer attributes from a captured binary Get-Printer-Attributes response."""
    group = ipp.decode(path.read_bytes()).group(Tag.PRINTER)
    if group is None:
        raise ValueError(f"{path} holds no printer attributes")
    return group.attributes



class _Server(ThreadingHTTPServer):
    """ThreadingHTTPServer without the reverse DNS lookup in server_bind()."""

    def server_bind(self) -> None:
        TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = str(host)
        self.server_port = port

@dataclass
class FakeJob:
    id: int
    printer: str
    name: str
    user: str
    document_format: str
    document: bytes
    #: Job template attributes as sent, ``{name: [plain values]}``.
    attributes: dict[str, list[Any]]
    #: The same attributes with their IPP value tags, for assertions on syntax.
    raw_attributes: list[Attribute]
    created: float = field(default_factory=time.time)
    canceled: bool = False


@dataclass
class FakePrinter:
    path: str
    attributes: list[Attribute]
    #: ``cups`` accepts any job attribute; ``everywhere`` reports unsupported ones.
    kind: str = "cups"
    #: Served at the path plus ``.ppd``, as CUPS serves a queue's PPD.
    ppd: bytes | None = None

    def get(self, name: str) -> list[Any]:
        for attribute in self.attributes:
            if attribute.name == name:
                return attribute.plain()
        return []


def _in_custom_range(printer: FakePrinter, media: str) -> bool:
    """Is ``media`` a custom size within the printer's ``media-size-supported`` range?"""
    from peelprint.printers import parse_media_keyword  # imports ipp; keep this module light

    size = parse_media_keyword(media) if isinstance(media, str) else None
    if size is None:
        return False
    for entry in printer.get("media-size-supported"):
        x, y = entry["x-dimension"][0], entry["y-dimension"][0]
        if (
            isinstance(x, ipp.IntRange) and isinstance(y, ipp.IntRange)
            and x.lower <= size[0] <= x.upper and y.lower <= size[1] <= y.upper
        ):
            return True
    return False


def default_printers() -> list[FakePrinter]:
    return [
        FakePrinter(
            DYMO_PATH,
            load_ipp_fixture(FIXTURES / "cups-dymo-lw450t.ipp"),
            "cups",
            (FIXTURES / "cups-dymo.ppd").read_bytes(),
        ),
        FakePrinter(
            EVERYWHERE_PATH,
            load_json_fixture(FIXTURES / "ipp-everywhere-label.json"),
            "everywhere",
        ),
        # A tape label maker: continuous rolls and a custom length range.
        FakePrinter(TAPE_PATH, load_json_fixture(FIXTURES / "cups-tape.json"), "cups"),
    ]


def _jsonable(value: Any) -> Any:
    if isinstance(value, ipp.Resolution):
        return f"{value.x}x{value.y}{'dpi' if value.units == 3 else 'dpcm'}"
    if isinstance(value, ipp.IntRange):
        return f"{value.lower}-{value.upper}"
    if isinstance(value, ipp.LangString):
        return value.text
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, bytes):
        return value.hex()
    if isinstance(value, dict):
        return {key: _jsonable(item) for key, item in value.items()}
    if isinstance(value, list | tuple):
        return [_jsonable(item) for item in value]
    return value


class FakeIppServer:
    """An in-process fake print server. Use as a context manager."""

    def __init__(
        self,
        port: int = 0,
        host: str = "127.0.0.1",
        *,
        printers: list[FakePrinter] | None = None,
        save_dir: Path | str | None = None,
        job_seconds: float | None = None,
    ) -> None:
        """``job_seconds`` is how long a job takes to "print".

        ``None`` (the default, for tests) leaves jobs pending until
        :meth:`complete` or a Cancel-Job.
        """
        self.printers = {p.path: p for p in (printers or default_printers())}
        self.save_dir = Path(save_dir) if save_dir else None
        if self.save_dir:
            self.save_dir.mkdir(parents=True, exist_ok=True)
        self.job_seconds = job_seconds
        self.jobs: list[FakeJob] = []
        self.requests: list[Message] = []
        #: Set to an IPP status code to make the next Print-Job fail with it.
        self.fail_next_print: int | None = None
        self.started = time.time()
        self._completed: set[int] = set()
        self._lock = threading.Lock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                if self.headers.get("Content-Type") != "application/ipp":
                    return self._send(400, b"")
                if self.path not in fake.printers and self.path != "/":
                    return self._send(404, b"")
                try:
                    request = ipp.decode(body)
                except ipp.IppDecodeError:
                    return self._send(400, b"")
                self._send(200, ipp.encode(fake.handle(self.path, request)))

            def do_GET(self) -> None:
                printer = fake.printers.get(self.path.removesuffix(".ppd"))
                if not self.path.endswith(".ppd") or printer is None or printer.ppd is None:
                    return self._send(404, b"", "text/plain")
                self._send(200, printer.ppd, "application/vnd.cups-ppd")

            def _send(self, status: int, body: bytes, kind: str = "application/ipp") -> None:
                self.send_response(status)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self.httpd = _Server((host, port), Handler)
        self.httpd.daemon_threads = True
        self.host = host
        self.port = self.httpd.server_address[1]
        self._thread: threading.Thread | None = None

    # -- lifecycle ---------------------------------------------------------

    def start(self) -> FakeIppServer:
        self._thread = threading.Thread(
            target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        self._thread.start()
        return self

    def stop(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        if self._thread:
            self._thread.join(5)

    def __enter__(self) -> FakeIppServer:
        return self.start()

    def __exit__(self, *exc: Any) -> None:
        self.stop()

    def uri(self, path: str = DYMO_PATH) -> str:
        return f"ipp://{self.host}:{self.port}{path}"

    # -- job state ---------------------------------------------------------

    def complete(self, job_id: int) -> None:
        """Mark a job as printed (for tests that leave ``job_seconds`` unset)."""
        self._completed.add(job_id)

    def job_state(self, job: FakeJob) -> int:
        if job.canceled:
            return JOB_CANCELED
        if job.id in self._completed:
            return JOB_COMPLETED
        if self.job_seconds is None:
            return JOB_PENDING
        if time.time() - job.created >= self.job_seconds:
            return JOB_COMPLETED
        return JOB_PROCESSING

    def _state_reason(self, state: int) -> str:
        return {
            JOB_PROCESSING: "job-printing",
            JOB_CANCELED: "job-canceled-by-user",
            JOB_COMPLETED: "job-completed-successfully",
        }.get(state, "none")

    def _job_attributes(self, job: FakeJob, kind: str) -> list[Attribute]:
        state = self.job_state(job)
        attributes = [
            Attribute("job-id", Value.integer(job.id)),
            Attribute("job-uri", Value.uri(f"ipp://{self.host}:{self.port}/jobs/{job.id}")),
            Attribute("job-name", Value.name(job.name)),
            Attribute("job-originating-user-name", Value.name(job.user)),
            Attribute("job-state", Value.enum(state)),
            Attribute("job-state-reasons", Value.keyword(self._state_reason(state))),
        ]
        if kind == "cups":
            # CUPS reports job times as seconds since the Unix epoch.
            attributes.append(Attribute("time-at-creation", Value.integer(int(job.created))))
        else:
            # A real printer counts from power-on and adds date-time attributes.
            uptime = int(job.created - self.started) + 1
            created = datetime.fromtimestamp(int(job.created), UTC)
            attributes.append(Attribute("time-at-creation", Value.integer(uptime)))
            attributes.append(Attribute("date-time-at-creation", Value(Tag.DATE_TIME, created)))
        return attributes

    # -- IPP ---------------------------------------------------------------

    def handle(self, path: str, request: Message) -> Message:
        with self._lock:
            self.requests.append(request)
            operation = request.group(Tag.OPERATION)
            op_attrs = operation.to_dict() if operation else {}
            if "attributes-charset" not in op_attrs:
                return self._reply(request, STATUS_BAD_REQUEST, "missing attributes-charset")
            if request.code == Op.CUPS_GET_PRINTERS:
                return self._cups_get_printers(request)
            printer = self.printers.get(path)
            if printer is None:
                return self._reply(request, STATUS_NOT_FOUND, "The printer was not found.")
            if request.code == Op.GET_PRINTER_ATTRIBUTES:
                return self._get_printer_attributes(request, printer, op_attrs)
            if request.code == Op.PRINT_JOB:
                return self._print_job(request, printer, op_attrs)
            if request.code == Op.GET_JOBS:
                return self._get_jobs(request, printer, op_attrs)
            if request.code == Op.CANCEL_JOB:
                return self._cancel_job(request, printer, op_attrs)
            return self._reply(request, STATUS_OPERATION_NOT_SUPPORTED, "operation not supported")

    @staticmethod
    def _reply(
        request: Message, status: int, message: str = "", groups: list[Group] | None = None
    ) -> Message:
        attributes = [
            Attribute("attributes-charset", Value.charset("utf-8")),
            Attribute("attributes-natural-language", Value.language("en")),
        ]
        if message:
            attributes.append(Attribute("status-message", Value.text(message)))
        return Message(
            code=status,
            request_id=request.request_id,
            groups=[Group(Tag.OPERATION, attributes), *(groups or [])],
        )

    def _live_attributes(self, printer: FakePrinter) -> dict[str, Value]:
        active = [
            job
            for job in self.jobs
            if job.printer == printer.path and self.job_state(job) < JOB_CANCELED
        ]
        processing = any(self.job_state(job) == JOB_PROCESSING for job in active)
        return {
            "printer-uri-supported": Value.uri(self.uri(printer.path)),
            "printer-state": Value.enum(4 if processing else 3),
            "printer-state-reasons": Value.keyword("none"),
            "printer-is-accepting-jobs": Value.boolean(True),
            "queued-job-count": Value.integer(len(active)),
        }

    def _get_printer_attributes(
        self, request: Message, printer: FakePrinter, op_attrs: dict
    ) -> Message:
        requested = op_attrs.get("requested-attributes") or ["all"]
        live = self._live_attributes(printer)
        out = []
        for attribute in printer.attributes:
            name = attribute.name
            if name not in requested:
                if "all" not in requested:
                    continue
                # IPP Everywhere printers leave the (large) database out of "all".
                if printer.kind == "everywhere" and name == "media-col-database":
                    continue
            out.append(Attribute(name, live[name]) if name in live else attribute)
        return self._reply(request, STATUS_OK, groups=[Group(Tag.PRINTER, out)])

    def _cups_get_printers(self, request: Message) -> Message:
        groups = []
        for printer in self.printers.values():
            if printer.kind != "cups":
                continue
            live = self._live_attributes(printer)
            names = ("printer-name", "printer-info", "printer-location", "printer-make-and-model")
            attributes = [a for a in printer.attributes if a.name in names]
            attributes.append(Attribute("printer-uri-supported", live["printer-uri-supported"]))
            attributes.append(Attribute("printer-state", live["printer-state"]))
            groups.append(Group(Tag.PRINTER, attributes))
        return self._reply(request, STATUS_OK, groups=groups)

    def _print_job(self, request: Message, printer: FakePrinter, op_attrs: dict) -> Message:
        if self.fail_next_print is not None:
            status, self.fail_next_print = self.fail_next_print, None
            return self._reply(request, status, "simulated failure")
        document_format = (op_attrs.get("document-format") or ["application/octet-stream"])[0]
        if document_format not in printer.get("document-format-supported"):
            return self._reply(
                request,
                STATUS_FORMAT_NOT_SUPPORTED,
                f"Unsupported document-format \"{document_format}\".",
            )
        if not request.data:
            return self._reply(request, STATUS_BAD_REQUEST, "No file in print request.")
        magic = {"application/pdf": b"%PDF-", "image/pwg-raster": b"RaS2"}.get(document_format)
        if magic and not request.data.startswith(magic):
            return self._reply(request, STATUS_FORMAT_ERROR, "document does not match its format")

        job_group = request.group(Tag.JOB)
        raw_attributes = job_group.attributes if job_group else []
        attributes = job_group.to_dict() if job_group else {}

        copies = (attributes.get("copies") or [1])[0]
        limit = (printer.get("copies-supported") or [None])[0]
        if isinstance(limit, ipp.IntRange) and not limit.lower <= copies <= limit.upper:
            return self._reply(
                request, STATUS_ATTRIBUTES_NOT_SUPPORTED, f"Bad copies value {copies}."
            )
        media = (attributes.get("media") or [None])[0]
        if (
            media is not None
            and media not in printer.get("media-supported")
            and not _in_custom_range(printer, media)
        ):
            return self._reply(
                request, STATUS_ATTRIBUTES_NOT_SUPPORTED, f"Unsupported media \"{media}\"."
            )

        unsupported = []
        if printer.kind == "everywhere":
            supported = set(printer.get("job-creation-attributes-supported"))
            unsupported = [a for a in raw_attributes if a.name not in supported]

        job = FakeJob(
            id=len(self.jobs) + 1,
            printer=printer.path,
            name=ipp._text((op_attrs.get("job-name") or ["untitled"])[0]),
            user=ipp._text((op_attrs.get("requesting-user-name") or ["anonymous"])[0]),
            document_format=document_format,
            document=request.data,
            attributes=attributes,
            raw_attributes=list(raw_attributes),
        )
        self.jobs.append(job)
        self._save(job)

        groups = []
        if unsupported:
            groups.append(Group(Tag.UNSUPPORTED_GROUP, unsupported))
        state = self.job_state(job)
        groups.append(
            Group(
                Tag.JOB,
                [
                    Attribute("job-id", Value.integer(job.id)),
                    Attribute("job-uri", Value.uri(f"ipp://{self.host}:{self.port}/jobs/{job.id}")),
                    Attribute("job-state", Value.enum(state)),
                    Attribute("job-state-reasons", Value.keyword(self._state_reason(state))),
                ],
            )
        )
        return self._reply(
            request, STATUS_OK_IGNORED if unsupported else STATUS_OK, groups=groups
        )

    def _get_jobs(self, request: Message, printer: FakePrinter, op_attrs: dict) -> Message:
        which = (op_attrs.get("which-jobs") or ["not-completed"])[0]
        limit = (op_attrs.get("limit") or [None])[0]
        selected = []
        for job in self.jobs:
            if job.printer != printer.path:
                continue
            finished = self.job_state(job) >= JOB_CANCELED
            if which == "all" or (which == "completed") == finished:
                selected.append(job)
        if limit:
            selected = selected[:limit]  # oldest first, as CUPS does
        groups = [Group(Tag.JOB, self._job_attributes(job, printer.kind)) for job in selected]
        return self._reply(request, STATUS_OK, groups=groups)

    def _cancel_job(self, request: Message, printer: FakePrinter, op_attrs: dict) -> Message:
        job_id = (op_attrs.get("job-id") or [None])[0]
        job = next(
            (j for j in self.jobs if j.id == job_id and j.printer == printer.path), None
        )
        if job is None:
            return self._reply(request, STATUS_NOT_FOUND, f"Job #{job_id} does not exist.")
        state = self.job_state(job)
        if state >= JOB_CANCELED:
            word = "canceled" if state == JOB_CANCELED else "completed"
            return self._reply(
                request,
                STATUS_NOT_POSSIBLE,
                f"Job #{job_id} is already {word} - can't cancel.",
            )
        job.canceled = True
        return self._reply(request, STATUS_OK)

    # -- saving ------------------------------------------------------------

    def _save(self, job: FakeJob) -> None:
        """Write the document, its attributes and a viewable bitmap to ``save_dir``."""
        if not self.save_dir:
            return
        stem = self.save_dir / f"job-{job.id:04d}"
        suffix = {"application/pdf": ".pdf", "image/pwg-raster": ".pwg"}.get(
            job.document_format, ".bin"
        )
        stem.with_suffix(suffix).write_bytes(job.document)
        info = {
            "job_id": job.id,
            "printer": job.printer,
            "job_name": job.name,
            "user": job.user,
            "document_format": job.document_format,
            "document_bytes": len(job.document),
            "attributes": _jsonable(job.attributes),
        }
        if suffix == ".pwg":
            try:
                pages = pwgraster.read_pwg_pages(job.document)
            except ValueError as exc:
                info["pwg_error"] = str(exc)
            else:
                info["pwg_header"] = _jsonable(pages[0][0])
                info["pwg_pages"] = len(pages)
                for number, (header, bitmap) in enumerate(pages, 1):
                    # The first page keeps the plain name; later ones get -p2, -p3...
                    page_stem = stem if number == 1 else stem.with_name(f"{stem.name}-p{number}")
                    size = f"{header['width']} {header['height']}\n".encode()
                    if header["bits_per_pixel"] == 1:
                        page_stem.with_suffix(".pbm").write_bytes(b"P4\n" + size + bitmap)
                    else:
                        page_stem.with_suffix(".pgm").write_bytes(
                            b"P5\n" + size + b"255\n" + bitmap
                        )
        stem.with_suffix(".json").write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m tests.fakeipp", description="Run the fake IPP print server."
    )
    parser.add_argument("--port", type=int, default=8631, help="TCP port (default: %(default)s)")
    parser.add_argument("--host", default="127.0.0.1", help="bind address (default: %(default)s)")
    parser.add_argument(
        "--save-dir", metavar="DIR", help="write each received document and its attributes here"
    )
    parser.add_argument(
        "--job-seconds",
        type=float,
        default=3.0,
        help="how long a job stays in 'processing' before it completes (default: %(default)s)",
    )
    args = parser.parse_args(argv)
    fake = FakeIppServer(
        args.port, args.host, save_dir=args.save_dir, job_seconds=args.job_seconds
    )
    print("Fake IPP print server (nothing is really printed). Printers:", flush=True)
    for printer in fake.printers.values():
        model = ipp._text((printer.get("printer-make-and-model") or ["?"])[0])
        print(f"  {fake.uri(printer.path)}   {model} ({printer.kind})", flush=True)
    if fake.save_dir:
        print(f"Saving documents to {fake.save_dir}", flush=True)
    try:
        fake.httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        fake.httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
