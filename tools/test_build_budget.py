#!/usr/bin/env python3
"""Tests for tools/build_budget.py with made-up files in the Public Budget Database's layout.

  python3 tools/test_build_budget.py
"""
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_budget as bb  # noqa: E402

HEAD_O = ["Agency Code", "Agency Name", "Bureau Code", "Bureau Name", "Account Code", "Account Name", "Treasury Agency Code", "Subfunction Code", "Subfunction Title", "BEA Category", "On- or Off- Budget", "2022", "2023", "2024", "2025", "2026"]
HEAD_R = ["Source Category Code", "Source Category Name", "Source Subcategory", "Source Subcategory Name", "Agency Code", "Agency Name", "Bureau Code", "Bureau Name", "Account Code", "Account Name", "Treasury Agency Code", "On- or Off- Budget", "2022", "2023", "2024", "2025", "2026"]


def row(a, an, b, bn, t, vals):
    return [a, an, b, bn, "1", "Account", t, "801", "x", "Discretionary", "On-budget", *vals]


# Thousands of dollars, as the PBD states. 2025 and 2026 are estimates in a Budget for FY2026.
OUTLAYS = [
    HEAD_O,
    row("001", "Legislative Branch", "05", "Senate", "000", [1_000, 1_100, 1_200, 9, 9]),
    row("001", "Legislative Branch", "10", "House of Representatives", "000", [1_500, 1_600, 1_700, 9, 9]),
    row("002", "Judicial Branch", "05", "Supreme Court of the United States", "010", [100, 110, 120, 9, 9]),
    row("002", "Judicial Branch", "15", "Courts of Appeals, District Courts, and other Judicial Services", "010", [8_000, 8_100, 8_200, 9, 9]),
    row("005", "Department of Agriculture", "03", "Office of the Secretary", "012", [90_000, 91_000, 92_000, 9, 9]),
    row("999", "Other Independent Agencies", "10", "Federal Trade Commission", "029", [400, 400, 400, 9, 9]),
]
RECEIPTS = [HEAD_R, ["10", "Individual income taxes", "", "", "015", "Department of the Treasury", "", "", "", "", "020", "On-budget", 50_000, 60_000, 70_000, 9, 9]]
OUT_TOTALS = {2022: 101_000, 2023: 102_310, 2024: 103_620}  # thousands
T11 = {y: {"outlays": v * 1000, "receipts": r * 1000} for (y, v), r in zip(OUT_TOTALS.items(), [50_000, 60_000, 70_000])}
T11[2025] = {"outlays": 1, "receipts": 1}  # never an actual year for a Budget for FY2026


def setup(tmp, t11=None, stamps=("e1", "e2")):
    bb.OUT = Path(tmp)
    bb.find_links = lambda: ({"outlays": [(2026, "https://www.whitehouse.gov/wp-content/uploads/2025/05/outlays_fy2026.xlsx")], "receipts": [(2026, "https://www.whitehouse.gov/wp-content/uploads/2025/05/receipts_fy2026.xlsx")]}, [])
    bb.stamp_of = lambda url: stamps[0] if "outlays" in url else stamps[1]
    files = {"outlays": OUTLAYS, "receipts": RECEIPTS}
    calls = []

    def rows_of(url):
        calls.append(url)
        return files["outlays" if "outlays" in url else "receipts"]

    bb.rows_of = rows_of
    bb.table_11 = lambda: (t11 or T11, "https://www.whitehouse.gov/wp-content/uploads/2025/05/hist01z1_fy2026.xlsx")
    bb.PROBE = bb.CHECK = bb.FORCE = False
    return calls


def test_build():
    with tempfile.TemporaryDirectory() as tmp:
        setup(tmp)
        bb.main()
        fed = json.loads((Path(tmp) / "federal.json").read_text())
        assert fed["latest"] == 2024, fed["latest"]
        assert fed["years"] == [2022, 2023, 2024]
        assert "2025" not in fed["outlays"], "an estimate year is never written"
        assert fed["outlays"]["2024"] == 103_620_000
        assert fed["receipts"]["2024"] == 70_000_000
        assert fed["legislative"]["outlays"]["2024"] == 2_900_000
        assert [b["name"] for b in fed["legislative"]["bureaus"]] == ["Senate", "House of Representatives"]
        assert fed["supreme_court"]["outlays"]["2024"] == 120_000
        assert fed["judicial"]["outlays"]["2024"] == 8_320_000
        assert fed["executive"]["outlays"]["2024"] == 103_620_000 - 2_900_000 - 8_320_000
        ag = json.loads((Path(tmp) / "agencies.json").read_text())
        usda = next(a for a in ag["agencies"] if a["code"] == "005")
        assert usda["treasury_codes"] == ["012"] and usda["outlays"]["2024"] == 92_000_000
        assert fed["sources"]["outlays"]["stamp"] == "e1"


def test_unchanged_downloads_nothing():
    with tempfile.TemporaryDirectory() as tmp:
        setup(tmp)
        bb.main()
        before = (Path(tmp) / "federal.json").read_text()
        calls = setup(tmp)
        bb.main()
        assert calls == [], "the same ETag: nothing downloaded"
        assert (Path(tmp) / "federal.json").read_text() == before
        calls = setup(tmp, stamps=("e3", "e2"))
        bb.main()
        assert calls, "a new ETag: read again"


def test_mismatch_writes_nothing():
    with tempfile.TemporaryDirectory() as tmp:
        bad = {y: dict(v) for y, v in T11.items()}
        bad[2023]["outlays"] += 50_000_000  # the file no longer adds up for one year
        setup(tmp, t11=bad)
        try:
            bb.main()
        except SystemExit as e:
            assert "FY2023 outlays" in str(e), e
        else:
            raise AssertionError("a year that doesn't match Table 1.1 must fail the run")
        assert not (Path(tmp) / "federal.json").exists()


def test_units():
    assert bb.scale_of(103_620, 103_620_000) == 1000
    assert bb.scale_of(103_620_000, 103_620_000) == 1
    assert bb.scale_of(5, 103_620_000) is None
    assert bb.code("5.0") == "5" and bb.code(" 001 ") == "001"


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"ok {name}")
