from __future__ import annotations

from pathlib import Path

from peelprint import ppd
from peelprint.ipp import IppClient
from tests.fakeipp import DYMO_PATH, EVERYWHERE_PATH

FIXTURE = Path(__file__).parent / "fixtures" / "cups-dymo.ppd"


def test_options_of_a_cups_queue():
    options = ppd.parse_options(FIXTURE.read_bytes())
    assert options == [
        {
            "keyword": "DymoPrintDensity",
            "label": "Print Density",
            "choices": [
                {"value": "Light", "label": "Light"},
                {"value": "Medium", "label": "Medium"},
                {"value": "Normal", "label": "Normal"},
                {"value": "Dark", "label": "Dark"},
            ],
            "default": "Normal",
        },
        {
            "keyword": "DymoContinuousPaper",
            "label": "Continuous Paper",
            "choices": [{"value": "0", "label": "0"}, {"value": "1", "label": "1"}],
            "default": "1",
        },
    ]


def test_quoted_values_over_several_lines_are_skipped():
    data = b"\n".join([
        b'*OpenUI *Cut/Cut: PickOne',
        b'*DefaultCut: Yes',
        b'*Cut Yes/Cut after each: "line one',
        b'*Cut Fake/Not a choice: inside the string',
        b'end"',
        b'*End',
        b'*Cut No: ""',
        b'*CloseUI: *Cut',
    ])
    (option,) = ppd.parse_options(data)
    assert option["choices"] == [
        {"value": "Yes", "label": "Cut after each"},
        {"value": "No", "label": "No"},  # no translation: the keyword
    ]
    assert option["default"] == "Yes"


def test_booleans_latin1_and_unknown_defaults():
    data = "\n".join([
        "*OpenUI *Mirror/Mirror é: Boolean",
        "*DefaultMirror: Maybe",
        "*Mirror True/On: \"\"",
        "*Mirror False/Off: \"\"",
        "*CloseUI: *Mirror",
    ]).encode("latin-1")
    (option,) = ppd.parse_options(data)
    assert option["label"] == "Mirror é"
    assert option["default"] is None  # not one of the choices


def test_bad_input_gives_no_options():
    assert ppd.parse_options(b"") == []
    assert ppd.parse_options(b"\x00\xff not a ppd \n*OpenUI\n*CloseUI") == []
    assert ppd.parse_options(b"*" * (ppd.MAX_PPD_BYTES + 1)) == []
    # An unclosed block, odd keywords and repeated choices.
    data = b"\n".join([
        b"*OpenUI *A b/Bad name: PickOne",
        b"*CloseUI: *A b",
        b"*OpenUI *Twice/Twice: PickOne",
        b"*Twice X/X: \"\"",
        b"*Twice X/X again: \"\"",
        b"*Twice Y/Y: \"\"",
        b"*Twice Bad/Value/Label: \"\"",
        b"*CloseUI: *Twice",
        b"*OpenUI *Open/Never closed: PickOne",
        b"*Open X/X: \"\"",
        b"*Open Y/Y: \"\"",
    ])
    (option,) = ppd.parse_options(data)
    assert [c["value"] for c in option["choices"]] == ["X", "Y", "Bad"]


def test_option_and_choice_counts_are_capped():
    lines = []
    for i in range(ppd.MAX_OPTIONS + 5):
        lines += [f"*OpenUI *O{i}/O: PickOne", *(f'*O{i} c{j}: ""' for j in range(100)),
                  f"*CloseUI: *O{i}"]
    options = ppd.parse_options("\n".join(lines).encode())
    assert len(options) == ppd.MAX_OPTIONS
    assert all(len(o["choices"]) == ppd.MAX_CHOICES for o in options)


def test_the_client_fetches_the_ppd_of_a_cups_queue(fake):
    assert IppClient(fake.uri(DYMO_PATH)).get_ppd(ppd.MAX_PPD_BYTES) == FIXTURE.read_bytes()
    assert IppClient(fake.uri(DYMO_PATH)).get_ppd(10) is None  # too large
    # Not a CUPS queue path, or no PPD there.
    assert IppClient(fake.uri(EVERYWHERE_PATH)).get_ppd(ppd.MAX_PPD_BYTES) is None
    assert IppClient(fake.uri("/printers/NOPE")).get_ppd(ppd.MAX_PPD_BYTES) is None
    assert IppClient("ipp://127.0.0.1:9/printers/X").get_ppd(ppd.MAX_PPD_BYTES) is None
