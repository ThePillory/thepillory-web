"""
Record (or clear) a loading workflow's note that a source refused it, for source health
(workers/sync/src/health/: sync_state `source_refused_<id>`, yellow on /admin/health/ and in the
alert email; docs/data-sync.md "Source health"). The note is a JSON file a build tool wrote:
{"day": "YYYY-MM-DD", "what": ["House party divisions (403 from history.house.gov)", ...]};
an empty object, or no file, clears it (the source answered this run).

  python3 tools/source_note.py history history-refused.json
"""
import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import load_trades as T  # noqa: E402  (D1)


def note_sql(source_id, note):
    """The one statement that records the note, or clears it when nothing was refused. Pure."""
    if not re.fullmatch(r"[a-z0-9-]+", source_id):
        raise SystemExit(f"bad source id {source_id!r}")
    key = f"source_refused_{source_id}"
    if not note or not note.get("what"):
        return f"DELETE FROM sync_state WHERE key = '{key}';"
    value = json.dumps({"day": note.get("day", ""), "what": [str(x)[:200] for x in note["what"]][:10]})
    return f"INSERT OR REPLACE INTO sync_state (key, value) VALUES ('{key}', '{value.replace(chr(39), chr(39) * 2)}');"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source_id")
    ap.add_argument("file")
    ap.add_argument("--database", default="pillory")
    args = ap.parse_args()
    p = Path(args.file)
    note = json.loads(p.read_text()) if p.exists() and p.read_text().strip() else {}
    sql = note_sql(args.source_id, note)
    print(sql)
    T.run_sql(args, [sql])


if __name__ == "__main__":
    main()
