#!/usr/bin/env python3
"""Tests for tools/networth_scan.py and the AI-reading rules in tools/networth.py:
choosing the pages, splitting them into chunks, reading the models' lines,
comparing two readings line by line, and adding up the agreed lines. No
network and no model: the readings here are written by hand. Every name is
invented. Standard library only.

    python3 tools/test_networth_scan.py
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import networth as N  # noqa: E402
import networth_scan as S  # noqa: E402

PAGE = "OGE Form 278e (Updated 08/2024)\nInstructions for {0}\nFiler's Name   Page Number\nExample Filer   Page {1} of 9\n{0}: Heading\n"
TEXTS = [
    "OGE Form 278e\nReport Type: Annual",                    # 1 cover
    PAGE.format("Part 1", 2),                                # 2 positions: not read
    PAGE.format("Part 2", 3) + "1.  See attached Schedule 1",
    PAGE.format("Part 6", 4) + "1   EXAMPLE FUND   $1,001 - $15,000",
    "continued table, no heading\n2   EXAMPLE BOND   $15,001 - $50,000",  # 5 continues Part 6
    PAGE.format("Part 7", 6) + "1  EXAMPLE  Sale  $1,001 - $15,000",       # transactions: not read
    PAGE.format("Part 8", 7) + "1  Example Bank  Mortgage on personal residence  $250,001 - $500,000",
    "OGE Form 278e\nSchedule 1 for Part 2\n1  EXAMPLE HOLDINGS LLC  $5,000,001 - $25,000,000",
    "OGE Form 278e\nExhibit A\nan exhibit with no values",
]


def L(page, sec, n, v, flags="", grp="", cred=""):
    return {"page": page, "sec": sec, "grp": grp, "n": n, "v": v, "inc": "I" in flags, "elsewhere": "E" in flags, "nra": "N" in flags, "unsure": "U" in flags, "cred": cred}


class Pages(unittest.TestCase):
    def test_only_asset_and_liability_pages(self):
        got = S.page_sections(TEXTS)
        self.assertEqual(got, {3: "Part 2", 4: "Part 6", 5: "Part 6", 7: "Part 8", 8: "Schedule 1 for Part 2"})

    def test_chunks_are_consecutive_runs(self):
        self.assertEqual(S.chunks({3: 0, 4: 0, 5: 0, 7: 0, 8: 0}, 2), [(3, 4), (5, 5), (7, 8)])


class Parsing(unittest.TestCase):
    def test_entries(self):
        sections = S.page_sections(TEXTS)
        grp = {}
        got = S.parse_lines(["4|H|INVESTMENT ACCOUNT #1", "4|L|1|$1,001 - $15,000|I|", "5|L|2|$15,001 - $50,000||", "6|L|1|$1,001 - $15,000||", "junk", "9|L|1|x||"], sections, 4, 5, grp)
        self.assertEqual([(x["page"], x["sec"], x["grp"], x["n"], x["v"], x["inc"]) for x in got],
                         [(4, "6", "INVESTMENT ACCOUNT #1", "1", "$1,001 - $15,000", True), (5, "6", "INVESTMENT ACCOUNT #1", "2", "$15,001 - $50,000", False)])
        # The heading carries into the next chunk.
        nxt = S.parse_lines(["7|L|1|$250,001 - $500,000||Example Bank Mortgage on personal residence"], sections, 7, 8, grp)
        self.assertEqual((nxt[0]["sec"], nxt[0]["cred"]), ("8", "Example Bank Mortgage on personal residence"))

    def test_cost(self):
        self.assertAlmostEqual(S.cost("claude-opus-5-5", 1_000_000, 100_000), 6.0)


class Comparing(unittest.TestCase):
    A = [L(3, "2", "1", "", "E"), L(4, "6", "1", "$1,001 - $15,000", "I"), L(4, "6", "2", "$15,001 - $50,000"), L(7, "8", "1", "$250,001 - $500,000", cred="Bank, Mortgage on personal residence")]

    def test_agree(self):
        got = N.compare_readings(self.A, [dict(x) for x in self.A])
        self.assertEqual((len(got["lines"]), got["disagreements"]), (4, []))

    def test_a_value_read_differently(self):
        b = [dict(x) for x in self.A]
        b[2]["v"] = "$15,001 - $50,001"
        got = N.compare_readings(self.A, b)
        self.assertEqual([d["key"] for d in got["disagreements"]], ["p4.1"])
        self.assertEqual(len(got["lines"]), 3)

    def test_unsure_never_counts(self):
        b = [dict(x) for x in self.A]
        b[1]["unsure"] = True
        self.assertEqual([d["key"] for d in N.compare_readings(self.A, b)["disagreements"]], ["p4.0"])

    def test_a_line_only_one_reading_has(self):
        got = N.compare_readings(self.A, [x for x in self.A if not (x["page"] == 4 and x["n"] == "2")])
        self.assertEqual([(d["key"], d["a"]["n"], d["b"]) for d in got["disagreements"]], [("p4.1", "2", None)])
        self.assertEqual(len(got["lines"]), 3, "the lines around it still line up")

    def test_empty_rows_one_reading_lists_are_absent(self):
        # Forms print empty numbered rows; one model lists them, the other doesn't.
        a = self.A[:1] + [L(3, "2", str(n), "") for n in range(2, 6)] + self.A[1:]
        got = N.compare_readings(a, [dict(x) for x in self.A])
        self.assertEqual(got["disagreements"], [])

    def test_flags_on_a_line_with_a_value_change_nothing(self):
        b = [dict(x) for x in self.A]
        b[1]["nra"] = True
        b[2]["elsewhere"] = True
        self.assertEqual(N.compare_readings(self.A, b)["disagreements"], [])

    def test_flags_on_a_line_without_a_value_do(self):
        a = [L(9, "6", "4", "", "E")]
        self.assertEqual(N.compare_readings(a, [L(9, "6", "4", "", "I")])["disagreements"], [], "both: not counted")
        self.assertEqual(len(N.compare_readings(a, [L(9, "6", "4", "", "N")])["disagreements"]), 1, "skipped vs open-ended")

    def test_a_trailing_period_in_the_number(self):
        b = [dict(x) for x in self.A]
        b[0]["n"] = "1."
        self.assertEqual(N.compare_readings(self.A, b)["disagreements"], [])

    def test_ranges_written_with_to(self):
        self.assertEqual(N.value_bounds(N.first_value("$1,001 to $15,000")), (1001, 15000, False))


class TieBreak(unittest.TestCase):
    def test_two_of_three_settle_a_line(self):
        dis = [
            {"key": "p9.0", "page": 9, "idx": 0, "a": L(9, "2", "4", ""), "b": L(9, "2", "4", "", "E")},         # flags differ
            {"key": "p9.1", "page": 9, "idx": 1, "a": L(9, "6", "7", "$1,001 - $15,000"), "b": None},           # only A has it
            {"key": "p9.2", "page": 9, "idx": 2, "a": None, "b": L(9, "6", "8", "$15,001 - $50,000")},          # only B has it
            {"key": "p9.3", "page": 9, "idx": 3, "a": L(9, "6", "9", "$1,001 - $15,000"), "b": L(9, "6", "9", "$15,001 - $50,000")},  # the third says neither
        ]
        third = [L(9, "2", "4", "", "E"), L(9, "6", "7", "$1,001 - $15,000"), L(9, "6", "9", "$50,001 - $100,000")]
        self.assertEqual(N.tiebreak(dis, third), {"p9.0": "b", "p9.1": "a", "p9.2": "a"})

    def test_unsure_or_two_candidates_stay_open(self):
        dis = [{"key": "p9.0", "page": 9, "idx": 0, "a": L(9, "6", "1", "$1,001 - $15,000"), "b": L(9, "6", "1", "$15,001 - $50,000")}]
        self.assertEqual(N.tiebreak(dis, [L(9, "6", "1", "$1,001 - $15,000", "U")]), {})
        self.assertEqual(N.tiebreak(dis, [L(9, "6", "1", "$1,001 - $15,000"), L(9, "6", "1", "$15,001 - $50,000")]), {})
        self.assertEqual(N.tiebreak(dis, []), {}, "a third reading without the line doesn't settle a value both have")


class Storing(unittest.TestCase):
    def test_a_page_per_row_and_each_open_line(self):
        lines = [dict(L(3, "2", "1", "", "E"), idx=0), dict(L(4, "6", "1", "$1,001 - $15,000"), idx=0), dict(L(4, "6", "2", "$15,001 - $50,000"), idx=1)]
        open_dis = [{"key": "p4.2", "page": 4, "idx": 2, "a": L(4, "6", "3", "$1,001 - $15,000"), "b": None}]
        sql = S.storage_sql("oge:x", lines, open_dis)
        self.assertEqual(len(sql), 2 + 2 + 1)
        self.assertTrue(sql[0].startswith("DELETE FROM networth_scan_pages"))
        self.assertIn("VALUES ('oge:x', 4, ", sql[3])
        self.assertIn('"idx":0', sql[3], "a line's place on the page is kept, even the first")
        self.assertIn(", NULL, NULL, NULL, NULL, 'differ');", sql[4], "a reading without the line stores NULL; no third reading yet: c NULL")
        self.assertNotIn('"inc"', sql[3], "false flags aren't stored")
        self.assertLess(max(len(x) for x in sql), 100_000)

    def test_an_empty_chunk_is_read_again_once(self):
        have = {("a", 1): {"reading": '{"lines": []}'}, ("b", 1): {"reading": '{"lines": ["1|L|1|$1|"]}'}, ("a", 7): {"reading": '{"lines": [], "retry": 1}'}, ("b", 7): {"reading": '{"lines": ["7|L|1|$1|"]}'}}
        self.assertTrue(S.empty_beside(have, ["a", "b"], "a", 1))
        self.assertFalse(S.empty_beside(have, ["a", "b"], "b", 1))
        self.assertFalse(S.empty_beside(have, ["a", "b"], "a", 7), "already read again")


class Adding(unittest.TestCase):
    def test_rules(self):
        lines = [
            L(3, "2", "1", "", "E"),                                   # see Schedule 1
            L(4, "6", "1", "$1,000,001 - $5,000,000", grp="FUND A"),   # a value covers the lines under it
            L(4, "6", "1.1", "$1,001 - $15,000", grp="FUND A"),
            L(4, "6", "2", "", grp="ACCOUNT #2"),                      # an account: its lines count
            L(4, "6", "2.1", "$15,001 - $50,000", grp="ACCOUNT #2"),
            L(5, "6", "3", "", "I"),                                    # income only
            L(5, "6", "4", "", "N"),                                    # not readily ascertainable: open
            L(8, "Schedule 1 for Part 2", "1", "Over $50,000,000"),
            L(7, "8", "1", "$250,001 - $500,000", cred="Example Bank, Mortgage on personal residence"),
            L(7, "8", "2", "$1,000,001 - $5,000,000", cred="Example Bank, Line of credit"),
        ]
        r = N.report_from_lines(lines)
        self.assertEqual([a["bounds"] for a in r["assets"]], [(1000001, 5000000, False), (15001, 50000, False), (0, None, True), (50000001, None, True)])
        s = N.summarize(r)
        self.assertEqual((s["liabilities"], s["residence_mortgages"]), (1, 1))
        self.assertEqual(s["low"], 1000001 + 15001 + 0 + 50000001 - 5000000)
        self.assertEqual(s["high_open"], 1)

    def test_a_line_with_nothing(self):
        with self.assertRaises(N.Unreadable):
            N.report_from_lines([L(4, "6", "1", "")])

    def test_a_value_that_isnt_one(self):
        with self.assertRaises(N.Unreadable):
            N.report_from_lines([L(4, "6", "1", "$1,001 - ")])

    def test_ocr_check(self):
        lines = [L(4, "6", "1", "$1,001 - $15,000"), L(5, "6", "2", "$15,001 - $50,000")]
        texts = {4: "1  EXAMPLE FUND  $1,001 - $15,000", 5: "2  EXAMPLE  $15,001 - $5O,000"}
        self.assertEqual(N.ocr_misses(lines, texts), [(5, "$15,001 - $50,000")])


class SettleRule(unittest.TestCase):
    """The publishing rule (docs/funding.md, "Net worth"): (a) both agree; (b) two of three agree and the value is in the OCR text."""

    def setUp(self):
        self.a = [L(4, "6", "1", "$1,001 - $15,000"), L(4, "6", "2", "$15,001 - $50,000"), L(4, "6", "3", "$50,001 - $100,000"), L(4, "6", "4", "$100,001 - $250,000")]
        self.b = [L(4, "6", "1", "$1,001 - $15,000"), L(4, "6", "2", "$1,001 - $15,000"), L(4, "6", "3", "$100,001 - $250,000"), L(4, "6", "4", "$250,001 - $500,000")]
        self.cmp = N.compare_readings(self.a, self.b)
        self.text = {4: "1 FUND $1,001 - $15,000\n2 BOND $15,001 - $50,000\n3 NOTE $50,001 - $100,000\n4 X $100,001 - $250,000"}

    def test_two_of_three_with_the_value_in_the_ocr_text_publishes(self):
        third = [L(4, "6", "2", "$15,001 - $50,000"), L(4, "6", "3", "$50,001 - $100,000"), L(4, "6", "4", "$500,001 - $1,000,000")]
        out = N.settle_lines(self.cmp, third, {}, self.text)
        self.assertEqual(out["counts"]["agreed"], 1)  # line 1: (a)
        self.assertEqual(out["counts"]["third"], 2)   # lines 2 and 3: (b), two of three, value in the OCR text
        self.assertEqual(out["counts"]["held"], 1)    # line 4: no two readings agree
        self.assertEqual({x["n"]: x["how"] for x in out["lines"]}, {"1": "agreed", "2": "third", "3": "third"})
        self.assertEqual([d["a"]["n"] for d in out["open"]], ["4"])

    def test_two_of_three_but_the_value_isnt_in_the_ocr_text_stays_held(self):
        text = {4: "1 FUND $1,001 - $15,000\n2 BOND (blurred)\n3 NOTE $50,001 - $100,000"}
        third = [L(4, "6", "2", "$15,001 - $50,000"), L(4, "6", "3", "$50,001 - $100,000")]
        out = N.settle_lines(self.cmp, third, {}, text)
        self.assertEqual(out["counts"]["third"], 1)
        self.assertIn("2", [d["a"]["n"] for d in out["open"]])
        self.assertTrue(out["ocr_held"])

    def test_no_third_reading_holds_every_difference(self):
        out = N.settle_lines(self.cmp, None, {}, self.text)
        self.assertEqual(out["counts"], {"agreed": 1, "third": 0, "person": 0, "held": 3})

    def test_a_persons_choice_wins_and_an_unsure_third_reading_settles_nothing(self):
        key = next(d["key"] for d in self.cmp["disagreements"] if d["a"]["n"] == "2")
        third = [L(4, "6", "3", "$50,001 - $100,000", "U")]  # marked hard to read: never agrees
        out = N.settle_lines(self.cmp, third, {key: "b"}, self.text)
        self.assertEqual(out["counts"]["person"], 1)
        self.assertEqual(out["counts"]["third"], 0)
        self.assertEqual([x["v"] for x in out["lines"] if x["n"] == "2"], ["$1,001 - $15,000"])


class ReviewPage(unittest.TestCase):
    """What /admin/review/networth/<report>/ shows beside each held line (migration 0059)."""

    def test_third_line_suggested_and_a_persons_third_choice(self):
        a = [L(4, "6", "1", "$1,001 - $15,000"), L(4, "6", "2", "$15,001 - $50,000")]
        b = [L(4, "6", "1", "$15,001 - $50,000"), L(4, "6", "2", "$50,001 - $100,000")]
        cmp = N.compare_readings(a, b)
        third = [L(4, "6", "1", "$1,001 - $15,000"), L(4, "6", "2", "$100,001 - $250,000")]
        text = {4: "1 FUND\n2 BOND"}  # the OCR text shows no values: (b) can't settle line 1
        out = N.settle_lines(cmp, third, {}, text)
        k1, k2 = (d["key"] for d in cmp["disagreements"])
        self.assertEqual(out["thirds"][k1]["v"], "$1,001 - $15,000")
        d1, d2 = out["open"]
        self.assertEqual(N.suggest(d1, out["thirds"][k1]), "a", "two of three agree on reading A")
        self.assertIsNone(N.suggest(d2, out["thirds"][k2]), "no two agree: nothing suggested")
        # A person picks the third reading for line 2 ("Matches the scan" under it): it settles with its value.
        out = N.settle_lines(cmp, third, {k1: "a", k2: "c"}, text)
        self.assertEqual(out["counts"]["person"], 2)
        self.assertEqual({x["n"]: x["v"] for x in out["lines"]}, {"1": "$1,001 - $15,000", "2": "$100,001 - $250,000"})
        # "Can't tell" leaves the line held.
        self.assertEqual(N.settle_lines(cmp, third, {k1: "x"}, text)["counts"]["held"], 2)

    def test_an_agreed_value_the_ocr_text_doesnt_show_is_its_own_held_line(self):
        a = [L(4, "6", "1", "$1,001 - $15,000")]
        cmp = N.compare_readings(a, [dict(x) for x in a])
        out = N.settle_lines(cmp, None, {}, {4: "1 FUND (blurred)"})
        self.assertEqual([(d["key"], d["kind"]) for d in out["open"]], [("ocr:p4.0", "ocr")])
        self.assertEqual(N.suggest(out["open"][0], None, False), "a")
        out = N.settle_lines(cmp, None, {"ocr:p4.0": "a"}, {4: "1 FUND (blurred)"})
        self.assertEqual((out["counts"]["held"], out["counts"]["person"]), (0, 1))

    def test_find_row_label_and_band(self):
        words = [(40, 100, 50, 110, "1"), (60, 100, 200, 110, "Apple"), (205, 100, 240, 110, "Inc."), (300, 100, 320, 110, "N/A"),
                 (400, 100, 520, 110, "$15,001"), (522, 100, 530, 110, "-"), (532, 100, 600, 110, "$50,000"), (60, 112, 200, 122, "(common"),
                 (205, 112, 240, 122, "stock)"), (40, 130, 50, 140, "2"), (60, 130, 200, 140, "Bond")]
        row = N.find_row(words, 612, L(4, "6", "1", "$15,001 - $50,000"))
        self.assertEqual(row["label"], "Apple Inc. (common stock)")
        self.assertLess(row["top"], 100)
        self.assertLess(row["bottom"], 130, "the band stops before the next numbered row")
        self.assertIsNone(N.find_row(words, 612, L(4, "6", "7", "$1")), "a number not on the page: the whole page instead")
        twice = words + [(40, 160, 50, 170, "1"), (60, 160, 200, 170, "Other")]
        self.assertEqual(N.find_row(twice, 612, L(4, "6", "1", "$15,001 - $50,000"))["label"], "Apple Inc. (common stock)", "two rows numbered 1: the one showing the value")


class Backlog(unittest.TestCase):
    def test_order_and_readers(self):
        rows = [
            {"id": "oge:old", "official_id": "p", "source": "oge", "kind": "annual", "year": 2019, "newest": 2025, "chamber": "us-executive", "active": 1, "office": "President of the United States", "status": "scan", "report_url": "https://x/1", "filed_on": "2020-05-15"},
            {"id": "oge:held", "official_id": "p", "source": "oge", "kind": "annual", "year": 2025, "newest": 2025, "chamber": "us-executive", "active": 1, "office": "President of the United States", "status": "scan", "scan_status": "disagree", "report_url": "https://x/2", "filed_on": "2026-06-13"},
            {"id": "house:9", "official_id": "h", "source": "house", "kind": "annual", "year": 2024, "newest": 2024, "chamber": "us-house", "active": 1, "office": "Representative", "status": "scan", "report_url": "https://x/3", "filed_on": "2025-05-15"},
            {"id": "oge:sec", "official_id": "c", "source": "oge", "kind": "annual", "year": 2025, "newest": 2025, "chamber": "us-executive", "active": 1, "office": "Secretary", "status": "scan", "report_url": "https://x/4", "filed_on": "2026-05-15"},
            {"id": "oge:former", "official_id": "f", "source": "oge", "kind": "annual", "year": 2023, "newest": 2023, "chamber": "us-executive", "active": 0, "office": "Secretary", "status": "scan", "report_url": "https://x/5", "filed_on": "2024-05-15"},
            {"id": "oge:req", "official_id": "c", "source": "oge", "kind": "annual", "year": 2024, "newest": 2025, "chamber": "us-executive", "active": 1, "office": "Secretary", "status": "request", "report_url": "https://x/6", "filed_on": "2025-05-15"},
            {"id": "oge:done", "official_id": "c", "source": "oge", "kind": "annual", "year": 2023, "newest": 2025, "chamber": "us-executive", "active": 1, "office": "Secretary", "status": "scan", "scan_status": "rejected", "report_url": "https://x/7", "filed_on": "2024-05-15"},
        ]
        real = S.T.d1
        S.T.d1 = lambda args, command=None, file=None: rows if "FROM networth_reports r" in (command or "") else []
        try:
            got = S.backlog(None)
        finally:
            S.T.d1 = real
        self.assertEqual([r["id"] for r in got], ["oge:held", "oge:sec", "house:9", "oge:old", "oge:former"])
        self.assertEqual([r["readable"] for r in got], [True, True, False, True, True])


if __name__ == "__main__":
    unittest.main()
