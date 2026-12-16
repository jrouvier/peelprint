"""IPP codec: round trips, collections, a hand-assembled wire example, bad input."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from peelprint import ipp
from peelprint.ipp import Attribute, Group, IntRange, LangString, Message, Resolution, Tag, Value

FIXTURE = Path(__file__).parent / "fixtures" / "cups-dymo-lw450t.ipp"


def roundtrip(message: Message) -> Message:
    return ipp.decode(ipp.encode(message))


def test_request_matches_hand_assembled_bytes():
    """Byte-for-byte check against an encoding worked out from RFC 8010."""
    message = Message(
        code=ipp.Op.GET_PRINTER_ATTRIBUTES,
        request_id=1,
        version=(1, 1),
        groups=[
            Group(
                Tag.OPERATION,
                [
                    Attribute("attributes-charset", Value.charset("utf-8")),
                    Attribute("attributes-natural-language", Value.language("en")),
                    Attribute("copies", Value.integer(3)),
                    Attribute("sides", [Value.keyword("a"), Value.keyword("b")]),
                ],
            )
        ],
    )
    expected = (
        b"\x01\x01"  # version 1.1
        b"\x00\x0b"  # Get-Printer-Attributes
        b"\x00\x00\x00\x01"  # request id
        b"\x01"  # operation-attributes-tag
        b"\x47\x00\x12attributes-charset\x00\x05utf-8"
        b"\x48\x00\x1battributes-natural-language\x00\x02en"
        b"\x21\x00\x06copies\x00\x04\x00\x00\x00\x03"
        b"\x44\x00\x05sides\x00\x01a"
        b"\x44\x00\x00\x00\x01b"  # second value of the 1setOf: empty name
        b"\x03"  # end-of-attributes-tag
    )
    assert ipp.encode(message) == expected
    assert ipp.decode(expected) == message


def test_collection_wire_format():
    """media-col encodes as begCollection / memberAttrName / endCollection (RFC 8010 3.1.6)."""
    size = Value.collection({"x-dimension": Value.integer(2786)})
    message = Message(
        code=2, groups=[Group(Tag.JOB, [Attribute("media-col", Value.collection({"s": size}))])]
    )
    body = ipp.encode(message)[8:]
    assert body == (
        b"\x02"
        b"\x34\x00\x09media-col\x00\x00"  # begCollection, named, empty value
        b"\x4a\x00\x00\x00\x01s"  # memberAttrName "s"
        b"\x34\x00\x00\x00\x00"  # nested begCollection (the member's value)
        b"\x4a\x00\x00\x00\x0bx-dimension"
        b"\x21\x00\x00\x00\x04\x00\x00\x0a\xe2"
        b"\x37\x00\x00\x00\x00"  # end of the nested collection
        b"\x37\x00\x00\x00\x00"  # end of media-col
        b"\x03"
    )


def test_roundtrip_every_syntax():
    stamp = datetime(2026, 12, 16, 2, 55, 58, 300_000, timezone(timedelta(hours=-8)))
    attributes = [
        Attribute("integer", Value.integer(-5)),
        Attribute("enum", Value.enum(3)),
        Attribute("boolean", [Value.boolean(True), Value.boolean(False)]),
        Attribute("keyword", Value.keyword("one-sided")),
        Attribute("name", Value.name("Étiquette")),
        Attribute("text", Value.text("")),
        Attribute("uri", Value.uri("ipp://example/printers/x")),
        Attribute("mime", Value.mime("application/pdf")),
        Attribute("resolution", [Value.resolution(300, 300), Value.resolution(300, 600)]),
        Attribute("range", Value.int_range(1, 9999)),
        Attribute("datetime", Value(Tag.DATE_TIME, stamp)),
        Attribute("octets", Value(Tag.OCTET_STRING, b"\x00\x01\xff")),
        Attribute("text-lang", Value(Tag.TEXT_WITH_LANGUAGE, LangString("fr", "prêt"))),
        Attribute("name-lang", Value(Tag.NAME_WITH_LANGUAGE, LangString("en", "ready"))),
        Attribute("no-value", Value.no_value()),
        Attribute("unknown", Value(Tag.UNKNOWN)),
    ]
    message = Message(code=0x0002, request_id=77, groups=[Group(Tag.JOB, attributes)], data=b"DOC")
    decoded = roundtrip(message)
    assert decoded == message
    assert decoded.data == b"DOC"
    plain = decoded.group(Tag.JOB).to_dict()
    assert plain["resolution"] == [Resolution(300, 300, 3), Resolution(300, 600, 3)]
    assert plain["range"] == [IntRange(1, 9999)]
    assert plain["datetime"] == [stamp]
    assert plain["boolean"] == [True, False]
    assert plain["no-value"] == [None]


def test_roundtrip_nested_and_multivalued_collections():
    def media(x: int, y: int) -> Value:
        return Value.collection(
            {
                "media-size": Value.collection(
                    {"x-dimension": Value.integer(x), "y-dimension": Value.integer(y)}
                ),
                "media-top-margin": Value.integer(152),
                "media-type": [Value.keyword("labels"), Value.keyword("continuous")],
            }
        )

    message = Message(
        code=0,
        groups=[
            Group(
                Tag.PRINTER,
                [
                    Attribute("media-col-database", [media(2786, 8890), media(5876, 10160)]),
                    Attribute("after", Value.keyword("still-parsed")),
                ],
            )
        ],
    )
    decoded = roundtrip(message)
    assert decoded == message
    database = decoded.group(Tag.PRINTER).to_dict()["media-col-database"]
    assert len(database) == 2
    assert database[1]["media-size"][0] == {"x-dimension": [5876], "y-dimension": [10160]}
    assert database[0]["media-type"] == ["labels", "continuous"]
    assert decoded.first(Tag.PRINTER, "after") == "still-parsed"


def test_multiple_groups_of_the_same_kind_stay_separate():
    message = Message(
        code=0,
        groups=[
            Group(Tag.OPERATION, [Attribute("attributes-charset", Value.charset("utf-8"))]),
            Group(Tag.JOB, [Attribute("job-id", Value.integer(1))]),
            Group(Tag.JOB, [Attribute("job-id", Value.integer(2))]),
        ],
    )
    decoded = roundtrip(message)
    assert [g.to_dict()["job-id"] for g in decoded.groups_of(Tag.JOB)] == [[1], [2]]


def test_captured_cups_response_reencodes_identically():
    """Decoding then encoding a real CUPS response reproduces every byte."""
    raw = FIXTURE.read_bytes()
    message = ipp.decode(raw)
    assert message.code == 0
    assert ipp.encode(message) == raw
    attrs = message.group(Tag.PRINTER).to_dict()
    assert attrs["printer-make-and-model"] == ["DYMO LabelWriter 450 Turbo"]
    assert attrs["printer-resolution-supported"] == [Resolution(300, 300), Resolution(300, 600)]
    assert attrs["printer-geo-location"] == [None]
    assert attrs["copies-supported"] == [IntRange(1, 9999)]
    assert "custom_27.86x88.9mm_27.86x88.9mm" in attrs["media-supported"]
    # The last database entry describes custom sizes with ranges.
    assert attrs["media-col-database"][-1]["media-size"][0]["x-dimension"] == [IntRange(353, 5690)]
    assert isinstance(attrs["printer-current-time"][0], datetime)


def test_resolution_in_dots_per_centimetre():
    assert Resolution(118, 118, 4).dpi == (300, 300)


@pytest.mark.parametrize(
    "data",
    [
        b"",
        b"\x02\x00\x00\x00\x00\x00\x00",  # shorter than the header
        b"\x02\x00\x00\x00\x00\x00\x00\x01\x01",  # no end tag
        b"\x02\x00\x00\x00\x00\x00\x00\x01\x01\x21\x00\x06copies\x00\x04\x00",  # truncated value
        b"\x02\x00\x00\x00\x00\x00\x00\x01\x21\x00\x01a\x00\x04\x00\x00\x00\x01\x03",  # no group
        b"\x02\x00\x00\x00\x00\x00\x00\x01\x01\x21\x00\x00\x00\x04\x00\x00\x00\x01\x03",  # no name
        b"\x02\x00\x00\x00\x00\x00\x00\x01\x01\x21\x00\x01a\x00\x02\x00\x01\x03",  # short integer
        b"\x02\x00\x00\x00\x00\x00\x00\x01\x01\x34\x00\x01a\x00\x00\x03",  # unterminated collection
    ],
)
def test_malformed_messages_raise_decode_error(data: bytes):
    with pytest.raises(ipp.IppDecodeError):
        ipp.decode(data)


def test_deeply_nested_collections_are_refused():
    body = b"\x02\x00\x00\x00\x00\x00\x00\x01\x01" + b"\x34\x00\x01a\x00\x00"
    body += (b"\x4a\x00\x00\x00\x01m" + b"\x34\x00\x00\x00\x00") * 40
    with pytest.raises(ipp.IppDecodeError):
        ipp.decode(body)


def test_encode_rejects_bad_values():
    with pytest.raises(ValueError):
        ipp.encode(Message(code=2, groups=[Group(Tag.JOB, [Attribute("copies", [])])]))
    with pytest.raises(ValueError):
        ipp.encode(
            Message(code=2, groups=[Group(Tag.JOB, [Attribute("copies", Value.integer(2**40))])])
        )
    with pytest.raises(ValueError):
        ipp.encode(
            Message(code=2, groups=[Group(Tag.JOB, [Attribute("x", Value.keyword("k" * 40000))])])
        )


@pytest.mark.parametrize(
    ("uri", "expected"),
    [
        ("ipp://host/printers/q", ("http", "host", 631, "/printers/q")),
        ("ipps://host/ipp/print", ("https", "host", 631, "/ipp/print")),
        ("http://host:8631/printers/q", ("http", "host", 8631, "/printers/q")),
        ("https://host/", ("https", "host", 443, "/")),
        ("ipp://[::1]:631/x", ("http", "::1", 631, "/x")),
        ("ipp://host", ("http", "host", 631, "/")),
    ],
)
def test_parse_printer_uri(uri: str, expected: tuple):
    assert ipp.parse_printer_uri(uri) == expected


@pytest.mark.parametrize(
    "uri", ["lpd://host/q", "host:631", "ipp:///printers/q", "ipp://user:pw@host/q", "file:///x"]
)
def test_parse_printer_uri_rejects(uri: str):
    with pytest.raises(ValueError):
        ipp.parse_printer_uri(uri)


def test_printer_uri_attribute_is_always_ipp_scheme():
    assert ipp.IppClient("http://h:631/printers/q").printer_uri == "ipp://h:631/printers/q"
    assert ipp.IppClient("ipps://h/ipp/print").printer_uri == "ipps://h:631/ipp/print"


# -- client against the fake printer ----------------------------------------


def test_client_get_printer_attributes(fake):
    from tests.fakeipp import DYMO_PATH, EVERYWHERE_PATH

    attrs = ipp.IppClient(fake.uri(DYMO_PATH)).get_printer_attributes()
    assert attrs["printer-uri-supported"] == [fake.uri(DYMO_PATH)]
    assert len(attrs["media-col-database"]) == 41
    request = fake.requests[-1]
    assert request.version == (2, 0)
    names = [a.name for a in request.group(Tag.OPERATION).attributes]
    # RFC 8011 fixes the order of the first three operation attributes.
    assert names[:3] == ["attributes-charset", "attributes-natural-language", "printer-uri"]
    # The Everywhere printer only returns the database because it is asked for by name.
    everywhere = ipp.IppClient(fake.uri(EVERYWHERE_PATH))
    assert "media-col-database" in everywhere.get_printer_attributes()
    assert "media-col-database" not in everywhere.get_printer_attributes(["all"])


def test_client_error_statuses(fake):
    from tests.fakeipp import DYMO_PATH

    client = ipp.IppClient(fake.uri(DYMO_PATH))
    with pytest.raises(ipp.IppStatusError) as excinfo:
        client.cancel_job(999)
    assert excinfo.value.status == ipp.STATUS_NOT_FOUND
    assert excinfo.value.status_name == "client-error-not-found"
    assert "999" in excinfo.value.status_message

    with pytest.raises(ipp.IppTransportError, match="no such printer"):
        ipp.IppClient(fake.uri("/printers/missing")).get_printer_attributes()


def test_client_unreachable_printer():
    import socket

    with socket.socket() as sock:  # find a port with nothing listening
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with pytest.raises(ipp.IppTransportError, match="cannot reach"):
        ipp.IppClient(f"ipp://127.0.0.1:{port}/printers/x", timeout=2).get_printer_attributes()
