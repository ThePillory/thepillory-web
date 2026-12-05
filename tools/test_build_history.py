"""Tests for tools/build_history.py's party divisions and their fallbacks, and tools/source_note.py.
python3 tools/test_build_history.py"""
import json
import sys
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_history as B  # noqa: E402
import source_note as SN  # noqa: E402

HOUSE = "<table><tr><td>118th (2023–2025)</td><td>435</td><td>213</td><td>222</td><td>0</td></tr>" \
        "<tr><td>119th (2025–2027)</td><td>435</td><td>215</td><td>220</td><td>0</td></tr></table>"
SENATE = "118th Congress (2023–2025) Majority Party: Democrats (51 seats) ---------- " \
         "119th Congress (2025–2027) Majority Party: Republicans (53 seats) ----------"
PREVIOUS = {
    "house": {"118": {"years": [2023, 2025], "democrats": 213, "republicans": 222, "majority": "Republicans"}},
    "senate": {"118": {"years": [2023, 2025], "majority": "Democrats", "majorities": ["Democrats"], "text": ""}},
    "house_read_at": "2026-11-09", "senate_read_at": "2026-11-09",
}


def refused(url, code=403):
    return urllib.error.HTTPError(url, code, "Forbidden", {}, None)


def fetcher(pages):
    """pages: {url: text or an exception}."""
    def get(url):
        v = pages.get(url, refused(url, 404))
        if isinstance(v, Exception):
            raise v
        return v
    return get


class PartyControl(unittest.TestCase):
    def setUp(self):
        B.NOTES.clear()

    def test_both_pages_read(self):
        c = B.party_control(PREVIOUS, fetcher({B.HOUSE_PARTY: HOUSE, B.SENATE_PARTY: SENATE}), "2026-12-01")
        self.assertEqual(c["house"][119]["republicans"], 220)
        self.assertEqual(c["senate"][119]["majority"], "Republicans")
        self.assertEqual((c["house_read_at"], c["refused"]), ("2026-12-01", []))

    def test_house_refused_keeps_the_last_good_read_and_finishes(self):
        c = B.party_control(PREVIOUS, fetcher({B.HOUSE_PARTY: refused(B.HOUSE_PARTY), B.SENATE_PARTY: SENATE}), "2026-12-01")
        self.assertEqual(c["house"], {118: PREVIOUS["house"]["118"]}, "the copy in finances.json, kept")
        self.assertEqual(c["house_read_at"], "2026-11-09")
        self.assertEqual(c["senate"][119]["majority"], "Republicans", "the rest of the build goes on")
        self.assertEqual(c["refused"], [{"what": "House party divisions", "why": "403 from history.house.gov"}])
        self.assertTrue(any("House party divisions not refreshed: 403 from history.house.gov; kept the copy from 2026-11-09" in n for n in B.NOTES))

    def test_the_archived_copy_is_used_when_its_counts_agree(self):
        pages = {B.HOUSE_PARTY: refused(B.HOUSE_PARTY), B.archived(B.HOUSE_PARTY): HOUSE, B.SENATE_PARTY: SENATE}
        c = B.party_control(PREVIOUS, fetcher(pages), "2026-12-01")
        self.assertEqual(c["house"][119]["democrats"], 215, "refreshed from the Internet Archive's copy of the same page")
        self.assertEqual(c["house_read_from"], B.archived(B.HOUSE_PARTY))
        self.assertEqual(c["refused"][0]["why"], "403 from history.house.gov", "still reported: the historian's page refused")

    def test_an_archived_copy_that_disagrees_is_not_used(self):
        wrong = HOUSE.replace("<td>213</td>", "<td>212</td>")
        pages = {B.HOUSE_PARTY: refused(B.HOUSE_PARTY), B.archived(B.HOUSE_PARTY): wrong, B.SENATE_PARTY: SENATE}
        c = B.party_control(PREVIOUS, fetcher(pages), "2026-12-01")
        self.assertEqual(c["house"], {118: PREVIOUS["house"]["118"]})

    def test_timeouts_count_too(self):
        pages = {B.HOUSE_PARTY: TimeoutError("timed out"), B.archived(B.HOUSE_PARTY): TimeoutError("timed out"), B.SENATE_PARTY: SENATE}
        c = B.party_control(PREVIOUS, fetcher(pages), "2026-12-01")
        self.assertIn("TimeoutError", c["refused"][0]["why"])

    def test_no_earlier_copy_stops_the_build(self):
        with self.assertRaises(SystemExit) as e:
            B.party_control(None, fetcher({B.HOUSE_PARTY: refused(B.HOUSE_PARTY), B.SENATE_PARTY: SENATE}), "2026-12-01")
        self.assertIn("no earlier copy", str(e.exception))

    def test_a_page_that_answers_with_nothing_readable_doesnt_stop_the_build(self):
        c = B.party_control({**PREVIOUS, "senate": {}}, fetcher({B.HOUSE_PARTY: HOUSE, B.SENATE_PARTY: "<p>redesigned</p>"}), "2026-12-01")
        self.assertEqual(c["senate"], {}, "as before: no rows, a note")


class SourceNote(unittest.TestCase):
    def test_records_and_clears(self):
        sql = SN.note_sql("history", {"day": "2026-12-01", "what": ["House party divisions (403 from history.house.gov)"]})
        self.assertIn("INSERT OR REPLACE INTO sync_state (key, value) VALUES ('source_refused_history'", sql)
        self.assertEqual(json.loads(sql.split("VALUES ('source_refused_history', '")[1].rsplit("');", 1)[0])["what"][0], "House party divisions (403 from history.house.gov)")
        self.assertEqual(SN.note_sql("history", {}), "DELETE FROM sync_state WHERE key = 'source_refused_history';")
        with self.assertRaises(SystemExit):
            SN.note_sql("x'; DROP TABLE sync_state; --", {})


if __name__ == "__main__":
    unittest.main()
