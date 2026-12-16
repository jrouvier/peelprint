"""Command line: ``peelprint serve | discover | hash-password | version``."""

from __future__ import annotations

import argparse
import getpass
import logging
import re
import sys

from . import __version__
from .config import ConfigError, load_config
from .ipp import PRINTER_STATES, IppClient, IppError, _text


def _serve(args: argparse.Namespace) -> int:
    from .server import serve

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    try:
        config = load_config(args.config, listen=args.listen, data_dir=args.data_dir)
    except ConfigError as exc:
        print(f"peelprint: configuration error: {exc}", file=sys.stderr)
        return 2
    try:
        serve(config)
    except OSError as exc:
        print(f"peelprint: cannot start: {exc}", file=sys.stderr)
        return 1
    return 0


def _discover(args: argparse.Namespace) -> int:
    host = args.host
    uri = host if "://" in host else f"ipp://{host}"  # ipp:// defaults to port 631
    try:
        printers = IppClient(uri.rstrip("/") + "/", timeout=args.timeout).cups_get_printers()
    except (IppError, ValueError) as exc:
        print(f"peelprint: {exc}", file=sys.stderr)
        return 1
    if not printers:
        print(f"No printers found on {host}.")
        return 0
    base = uri.rstrip("/")
    for attrs in printers:
        name = _text((attrs.get("printer-name") or [""])[0])
        model = _text((attrs.get("printer-make-and-model") or [""])[0])
        info = _text((attrs.get("printer-info") or [""])[0]) or model or name
        state = PRINTER_STATES.get((attrs.get("printer-state") or [None])[0], "unknown")
        # Build the URI from the host the user gave: the one CUPS reports is
        # often a name that only resolves on the print server itself.
        printer_uri = f"{base}/printers/{name}"
        printer_id = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:64] or "printer"
        print(f"# {info} ({model or 'unknown model'}), {state}")
        print("[[printer]]")
        print(f'id = "{printer_id}"')
        print(f'name = "{info.replace(chr(92), "").replace(chr(34), "")}"')
        print(f'uri = "{printer_uri}"')
        print()
    return 0


def _hash_password(args: argparse.Namespace) -> int:
    from .server import hash_password

    if sys.stdin.isatty():
        password = getpass.getpass("Password: ")
        if getpass.getpass("Repeat password: ") != password:
            print("peelprint: the passwords do not match", file=sys.stderr)
            return 1
    else:
        password = sys.stdin.readline().rstrip("\r\n")
    if not password:
        print("peelprint: the password is empty", file=sys.stderr)
        return 1
    print(hash_password(password))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="peelprint",
        description="Self-hosted web label designer for thermal label printers.",
    )
    parser.add_argument("--version", action="version", version=f"peelprint {__version__}")
    commands = parser.add_subparsers(dest="command", metavar="COMMAND")

    serve = commands.add_parser("serve", help="run the web server")
    serve.add_argument("-c", "--config", metavar="FILE", help="path to config.toml")
    serve.add_argument("-l", "--listen", metavar="HOST:PORT", help="override the listen address")
    serve.add_argument("-d", "--data-dir", metavar="DIR", help="override the data directory")
    serve.add_argument("-v", "--verbose", action="store_true", help="log every request")
    serve.set_defaults(run=_serve)

    discover = commands.add_parser(
        "discover", help="list the printers on a CUPS server as config.toml entries"
    )
    discover.add_argument(
        "host", nargs="?", default="localhost:631", help="CUPS host[:port] (default: %(default)s)"
    )
    discover.add_argument("--timeout", type=float, default=5.0, help=argparse.SUPPRESS)
    discover.set_defaults(run=_discover)

    hasher = commands.add_parser(
        "hash-password", help="print a password hash for the 'auth' setting"
    )
    hasher.set_defaults(run=_hash_password)

    version = commands.add_parser("version", help="print the version")
    version.set_defaults(run=lambda args: print(f"peelprint {__version__}") or 0)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "run", None):
        parser.print_help()
        return 2
    return args.run(args)


if __name__ == "__main__":
    sys.exit(main())
