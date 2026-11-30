"""
"Net worth, as reported" from scanned OGE Form 278e reports (docs/funding.md,
"Net worth"; migration 0037). The text loader (tools/load_networth.py) leaves
a scanned report as a link; this reads one with AI, the way scanned stock
trade reports are read:

  1. The report's own OCR text layer finds the pages with assets and
     liabilities (Parts 2, 5, 6 and 8, and the schedules attached to them);
     the rest (transactions, gifts, exhibits) isn't sent.
  2. Two different models (SCAN_MODEL_A, SCAN_MODEL_B) each read those pages,
     a few at a time, and copy every line's value exactly. Each chunk's
     reading is kept in D1 (networth_scan_chunks), so a run that stops
     resumes where it left off.
  3. Code compares the readings line by line (networth.compare_readings),
     applies the same rules as the text reader (networth.report_from_lines)
     and checks every value against the page's OCR text.
  4. Pages with lines read differently are read a third time (SCAN_MODEL_C),
     automatically, within the budget. A line settles (networth.settle_lines)
     when (a) both readings agree and its value is in the OCR text, or (b) the
     third agrees exactly with one of the two and its value is in the OCR
     text, or a person picked a reading on /admin/review/networth/.
  5. Every line settled: the report publishes into networth_reports (method
     'ai'), labeled "Read by AI from the scanned report, auto-checked" (or
     ", settled by a third reading" when any line was (b)), with no person's
     check first; SPOT_CHECK_RATE (10%), or SPOT_CHECK_RATE_TIEBREAK (20%)
     with any (b) line, are marked for a spot check nothing waits on. Any
     other line holds the report for a person; a report a person rejected is
     never published by this rule.

--mode backlog (daily): rechecks every held report under the current rule (no
new AI calls for pages already read three times), then reads waiting reports
in order (current officeholders' newest, their older reports, former
officials'), until the month's spend (ai_usage step "networth-scan") reaches
--monthly-dollars (NETWORTH_SCAN_MONTHLY_DOLLARS; 0 = nothing spent).
--estimate-only lists the backlog with pages and estimated cost and spends
nothing. --max-dollars caps one run.

  python3 tools/networth_scan.py --mode backlog --estimate-only
  python3 tools/networth_scan.py --mode backlog --monthly-dollars 50
  python3 tools/networth_scan.py --mode estimate
  python3 tools/networth_scan.py --mode read --max-dollars 15
  python3 tools/networth_scan.py --mode publish

These records may not be used for commercial purposes (Ethics in Government
Act): never sell, export or put them behind a paid plan.
"""
import argparse
import base64
import datetime
import html as htmllib
import json
import os
import random
import re
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import load_trades as T  # noqa: E402  (fetching, D1)
import load_networth as L  # noqa: E402
import networth as N  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS = ROOT / "workers" / "sync" / "migrations"
# $ per million tokens (input, output), for the cap and the estimate.
PRICES = {"claude-sonnet-5-5": (2.0, 10.0), "claude-opus-5-5": (4.0, 20.0)}
WANTED = {"2", "5", "6", "8"}  # Parts with assets (2, 5, 6) and liabilities (8)
OUT_TOKENS_PER_LINE = 22       # one compact line ("848|L|12|$1,001 - $15,000|I|"), for the estimate

INSTRUCTIONS = """You transcribe the asset and liability tables of a scanned U.S. Office of Government Ethics Form 278e (financial disclosure report) for a public record. Accuracy matters more than completeness: a wrong value would be published as fact.

You get a few pages of the report. For each page, top to bottom, give one entry per table line, in order, as a single string:
  "<page>|L|<line number>|<value>|<flags>|<creditor>"
and, where an unnumbered heading groups the lines under it (for example "INVESTMENT ACCOUNT #1"), one entry before them:
  "<page>|H|<heading as printed>"

- <page>: the page number you are told, not the number printed on the page.
- A table line is a numbered line, or a line with its own value even without a number. A description that runs onto more lines is one line. Leave out column headings, page headers and footers, instructions, signatures and stamps.
- <line number>: exactly as printed ("2", "2.1", "13.4.2"); empty if none.
- <value>: the Value column (in Part 8, Liabilities: the Amount column), character for character as printed: "$1,001 - $15,000", "Over $50,000,000", "None (or less than $1,001)". A value printed over two lines is one value ("$1,000,001 - $5,000,000"). Empty if the cell is empty. Never put an income amount here.
- <flags>: any of these letters, no spaces: I if the line's income type or income amount cell has anything in it; E if the line says its value is reported elsewhere ("See attached Schedule 1", "value reported at Line 13"); N if it says its value is not readily ascertainable; U if any cell you transcribed is hard to read (blurred, cut off, overwritten), and then say which in "notes".
- <creditor>: only in Part 8: the creditor's name and the type of liability, as printed; empty otherwise.
- Do not correct, complete, round or reformat anything. Never guess silently: mark U.
- A page with no such table gives no entries."""

SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["lines", "notes"],
    "properties": {"lines": {"type": "array", "items": {"type": "string"}}, "notes": {"type": "string"}},
}


# The third reading, of only the pages the two readings differ on ("tiebreak").
TIEBREAK_MODEL = os.environ.get("SCAN_MODEL_C") or "claude-opus-5-5"
TIEBREAK_LABEL = f"{TIEBREAK_MODEL}#3"  # its chunks are stored apart from the first two readings


def models():
    return [os.environ.get("SCAN_MODEL_A") or "claude-sonnet-5-5", os.environ.get("SCAN_MODEL_B") or "claude-opus-5-5"]


def cost(model, inp, out):
    pin, pout = PRICES.get(model, (5.0, 25.0))  # an unknown model: priced high, so the cap holds
    return (inp * pin + out * pout) / 1e6


# ---------------------------------------------------------------------------
# Pages


PART = re.compile(r"Part\s+(\d)\s*:", re.I)
SCHEDULE = re.compile(r"Schedule\s+(\w+)\s+for\s+Part\s+(\d)", re.I)


def page_sections(page_texts):
    """{pdf page: section} for the pages to read: 'Part 6', 'Schedule 1 for Part 2'. A page without a heading continues the one before."""
    out, cur = {}, None
    for i, t in enumerate(page_texts, 1):
        head = "\n".join(t.split("\n")[:25])
        s = SCHEDULE.search(head)
        m = PART.search(head)
        if s:
            cur = (f"Schedule {s.group(1)} for Part {s.group(2)}", s.group(2))
        elif m:
            cur = (f"Part {m.group(1)}", m.group(1))
        elif re.search(r"\bExhibit\b|\bEndnotes?\b", head, re.I):
            cur = None
        if cur and cur[1] in WANTED:
            out[i] = cur[0]
    return out


def chunks(pages, size):
    """Runs of consecutive pages, at most `size` each: [(first, last)]."""
    out, run = [], []
    for p in sorted(pages):
        if run and (p != run[-1] + 1 or len(run) >= size):
            out.append((run[0], run[-1]))
            run = []
        run.append(p)
    if run:
        out.append((run[0], run[-1]))
    return out


def chunk_pdf(path, first, last, workdir):
    out = Path(workdir) / f"pages-{first}-{last}.pdf"
    if not out.exists():
        parts = []
        for p in range(first, last + 1):
            one = Path(workdir) / f"p{p}.pdf"
            subprocess.run(["pdfseparate", "-f", str(p), "-l", str(p), str(path), str(one)], check=True)
            parts.append(str(one))
        subprocess.run(["pdfunite", *parts, str(out)], check=True) if len(parts) > 1 else os.replace(parts[0], out)
    return base64.standard_b64encode(out.read_bytes()).decode()


def message(pdf_b64, first, last, sections):
    where = "; ".join(f"page {p}: {sections[p]}" for p in range(first, last + 1))
    return [
        {"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": pdf_b64}},
        {"type": "text", "text": f"These are pages {first} to {last} of the report, in order ({where}). Transcribe their asset and liability lines, following the rules."},
    ]


def parse_lines(entries, sections, first, last, grp=None):
    """
    The model's entries -> lines {page, sec, grp, n, v, inc, elsewhere, nra,
    unsure, cred}. Entries outside the chunk are dropped. `grp` ({page:
    heading}) carries headings from one chunk into the next.
    """
    out = []
    grp = {} if grp is None else grp
    for e in entries:
        f = str(e).split("|")
        try:
            page = int(f[0].strip())
        except (ValueError, IndexError):
            continue
        if not (first <= page <= last) or page not in sections:
            continue
        kind = f[1].strip().upper() if len(f) > 1 else ""
        if kind == "H":
            grp[page] = "|".join(f[2:]).strip()
            continue
        if kind != "L":
            continue
        f += [""] * (6 - len(f))
        flags = f[4].strip().upper()
        sec = sections[page]
        m = re.search(r"Part (\d)$", sec)
        out.append({
            "page": page, "sec": m.group(1) if sec.startswith("Part") else sec, "grp": grp.get(page, next((grp[q] for q in sorted(grp, reverse=True) if q < page), "")),
            "n": f[2].strip(), "v": f[3].strip(), "inc": "I" in flags, "elsewhere": "E" in flags, "nra": "N" in flags, "unsure": "U" in flags,
            "cred": "|".join(f[5:]).strip(),
        })
    return out


# ---------------------------------------------------------------------------
# The reports


def find_report(args):
    """The President's newest annual 278e that is a scan (or --report-id): the load_networth record."""
    reps = L.oge_reports(args)
    if args.report_id:
        hit = [f for f in reps if f["id"] == args.report_id]
    else:
        pres = {o["id"] for o in T.d1(args, command="SELECT id FROM officials WHERE chamber = 'us-executive' AND office LIKE 'President of the United States%'")}
        hit = sorted((f for f in reps if f["official_id"] in pres and f["kind"] == "annual" and f["url"]), key=lambda f: (f["year"], f["filed_on"] or ""))[-1:]
    if not hit:
        raise SystemExit("no such report")
    return with_upload(args, hit[0])


def with_upload(args, f):
    """A report released only on request that a person uploaded (/admin/review/networth/) is read from its uploaded copy."""
    try:
        up = T.d1(args, command=f"SELECT copy_url FROM networth_uploads WHERE report_id = {L.lit(f['id'])}")
    except SystemExit:
        up = []
    if up:
        f = {**f, "report_url": f.get("url") or f.get("request_url"), "url": up[0]["copy_url"], "uploaded": True}
    return f


# Which reports a form reader exists for. Only OGE Form 278e so far: its Parts and the prompt above.
READABLE = {"oge"}
GROUP = {"us-executive": 0, "us-house": 1, "us-senate": 1}


def current_justices():
    try:
        data = json.loads((ROOT / "data" / "scotus" / "justices.json").read_text())
        return {f"justice:{j['slug']}" for j in data.get("justices") or []}
    except (OSError, ValueError, KeyError):
        return set()


def backlog(args):
    """
    Every scanned annual report waiting, in the order they're read (docs/funding.md, "Net worth"):
      1. reports held for a person (re-checked under the current rule first; the President's first)
      2. current officeholders' newest report (the executive branch, Congress, justices)
      3. each current official's older reports, newest first
      4. former officials' reports, newest first
    -> [record], each with tier, group and why it can or can't be read yet.
    """
    rows = T.d1(args, command="""SELECT r.id, r.official_id, r.source, r.kind, r.amended, r.year, r.filed_on, r.report_url, r.status, r.reason,
        o.chamber, o.active, o.office, o.term_start, s.status AS scan_status,
        (SELECT MAX(x.year) FROM networth_reports x WHERE x.official_id = r.official_id AND x.kind = 'annual') AS newest
      FROM networth_reports r LEFT JOIN officials o ON o.id = r.official_id LEFT JOIN networth_scans s ON s.report_id = r.id
      WHERE r.kind = 'annual' AND r.status IN ('scan', 'request')""")
    justices = current_justices()
    try:
        uploads = {u["report_id"]: u["copy_url"] for u in T.d1(args, command="SELECT report_id, copy_url FROM networth_uploads")}
    except SystemExit:
        uploads = {}
    out = []
    for r in rows:
        if r.get("scan_status") in ("approved", "rejected"):
            continue  # a person confirmed or took it down: never read again by this rule
        if r["status"] == "request" and r["id"] not in uploads:
            continue  # listed on /admin/health/ to request from OGE; nothing to read yet
        current = bool(r.get("active")) or r["official_id"] in justices
        group = GROUP.get(r.get("chamber") or "", 2 if r["official_id"].startswith("justice:") else 3)
        held = r.get("scan_status") == "disagree"
        tier = 0 if held else (1 if r["year"] == r["newest"] else 2) if current else 3
        president = (r.get("office") or "").startswith("President of the United States")
        url = uploads.get(r["id"]) or r["report_url"]
        out.append({**r, "url": url, "tier": tier, "group": group, "president": president,
                    "readable": r["source"] in READABLE, "why_not": None if r["source"] in READABLE else f"no reader for {r['source']} forms yet"})
    out.sort(key=lambda r: (r["tier"], not r["president"], r["group"], -(r["year"] or 0), r["filed_on"] or ""))
    return out


def empty_beside(have, ms, model, first):
    """True when this model's chunk came back with no lines, the other model's
    has some, and it hasn't been read again yet (a chunk is read again once)."""
    mine = json.loads(have[(model, first)]["reading"])
    if mine.get("retry") or mine.get("lines"):
        return False
    return any(json.loads(have[(m, first)]["reading"]).get("lines") for m in ms if m != model and (m, first) in have)


def stored_chunks(args, report_id):
    try:
        rows = T.d1(args, command=f"SELECT model, first_page, last_page, reading, cost_cents FROM networth_scan_chunks WHERE report_id = {L.lit(report_id)}")
    except SystemExit:
        return {}
    return {(r["model"], r["first_page"]): r for r in rows}


def apply_migrations(args):
    for name in ("0036_networth.sql", "0037_networth_scans.sql", "0039_networth_scan_pages.sql"):
        T.d1(args, file=MIGRATIONS / name)
        T.d1(args, command=f"INSERT OR IGNORE INTO d1_migrations (name) VALUES ('{name}')")


def read_chunk(client, model, pdf_b64, first, last, sections):
    with client.messages.stream(
        model=model,
        max_tokens=64000,
        system=INSTRUCTIONS,
        output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
        messages=[{"role": "user", "content": message(pdf_b64, first, last, sections)}],
    ) as stream:
        msg = stream.get_final_message()
    if msg.stop_reason == "refusal":
        raise RuntimeError(f"{model} declined to read pages {first}-{last}")
    if msg.stop_reason == "max_tokens":
        raise RuntimeError(f"{model}'s answer for pages {first}-{last} was cut off")
    data = json.loads("".join(b.text for b in msg.content if b.type == "text"))
    return data, msg.usage.input_tokens, msg.usage.output_tokens


# ---------------------------------------------------------------------------
# Spending: per run (--max-dollars) and per month (NETWORTH_SCAN_MONTHLY_DOLLARS), logged in ai_usage


STEP = "networth-scan"


class Budget:
    def __init__(self, args, run_cap, month_cap=None):
        self.args, self.run_cap, self.month_cap = args, run_cap, month_cap
        self.run_spent = 0.0
        self.month_spent = month_spent(args) if month_cap is not None else 0.0

    def allows(self, likely):
        if self.run_spent + likely > self.run_cap:
            return False
        return self.month_cap is None or self.month_spent + likely <= self.month_cap

    def why_not(self):
        if self.month_cap is not None and self.month_spent >= self.month_cap - 0.01:
            return f"the month's cap (NETWORTH_SCAN_MONTHLY_DOLLARS ${self.month_cap:.2f}) is reached: ${self.month_spent:.2f} spent this month"
        return f"${self.run_spent:.2f} spent this run (cap ${self.run_cap:.2f}); ${self.month_spent:.2f} this month"

    def spend(self, model, inp, out, c):
        self.run_spent += c
        self.month_spent += c
        log_usage(self.args, model, inp, out, c)


def month_spent(args):
    first = datetime.date.today().replace(day=1).isoformat()
    try:
        rows = T.d1(args, command=f"SELECT COALESCE(SUM(cost_usd), 0) AS d FROM ai_usage WHERE step = '{STEP}' AND day >= '{first}'")
    except SystemExit:
        return 0.0
    return float(rows[0]["d"] or 0) if rows else 0.0


def log_usage(args, model, inp, out, c):
    """One call into ai_usage (migration 0045): calls, tokens and list-price dollars by day, step and model."""
    day = datetime.datetime.utcnow().date().isoformat()
    T.run_sql(args, [
        "INSERT INTO ai_usage (day, step, model, calls, input_tokens, output_tokens, cost_usd) VALUES ("
        + ", ".join(L.lit(v) for v in (day, STEP, model, 1, inp, out, round(c, 6)))
        + ") ON CONFLICT(day, step, model) DO UPDATE SET calls = calls + 1, input_tokens = input_tokens + excluded.input_tokens,"
        " output_tokens = output_tokens + excluded.output_tokens, cost_usd = cost_usd + excluded.cost_usd;"])


def ensure_schema(args):
    """The migrations this tool writes to, applied here too (the Worker may not have run yet). 0058's ALTERs only when missing."""
    apply_migrations(args)
    cols = lambda t: {c["name"] for c in T.d1(args, command=f"PRAGMA table_info({t})")}
    have = {t: cols(t) for t in ("networth_scans", "trade_scans", "trades")}
    adds = [("networth_scans", c, "INTEGER") for c in ("lines_agreed", "lines_third", "lines_held")] + \
           [("trade_scans", c, "INTEGER") for c in ("rows_agreed", "rows_third", "rows_held")] + [("trades", "settled", "TEXT")]
    stmts = [f"ALTER TABLE {t} ADD COLUMN {c} {ty};" for t, c, ty in adds if c not in have[t]]
    stmts.append("CREATE TABLE IF NOT EXISTS networth_uploads (report_id TEXT PRIMARY KEY, copy_key TEXT NOT NULL, copy_url TEXT NOT NULL CHECK (copy_url LIKE 'http%'), uploaded_by TEXT NOT NULL, uploaded_at TEXT NOT NULL DEFAULT (datetime('now')));")
    T.run_sql(args, stmts)
    if stmts[:-1]:
        T.d1(args, command="INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0058_scan_third_reading.sql')")
    # 0059: the review page's columns and the line pictures (the Worker skips any column already added).
    have = {t: cols(t) for t in ("networth_scan_open", "networth_scans")}
    adds = [("networth_scan_open", c, "TEXT") for c in ("c", "suggested", "label", "kind")] + [("networth_scans", c, "TEXT") for c in ("publish_requested", "publish_tried")]
    stmts = [f"ALTER TABLE {t} ADD COLUMN {c} {ty};" for t, c, ty in adds if c not in have[t]]
    stmts.append("CREATE TABLE IF NOT EXISTS networth_scan_crops (report_id TEXT NOT NULL, key TEXT NOT NULL, part INTEGER NOT NULL, whole INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL, PRIMARY KEY (report_id, key, part));")
    T.run_sql(args, stmts)
    if stmts[:-1]:
        T.d1(args, command="INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0059_networth_settle_page.sql')")


# ---------------------------------------------------------------------------
# One report


class Stop(Exception):
    """The budget doesn't allow the next call: the run stops here and resumes next time."""


def call_chunk(client, budget, args, have, f, label, model, pdf, first, last, sections, work, say):
    pdf_b64 = chunk_pdf(pdf, first, last, work)
    inp = client.messages.count_tokens(model=model, system=INSTRUCTIONS, messages=[{"role": "user", "content": message(pdf_b64, first, last, sections)}]).input_tokens
    likely = cost(model, inp, 6000 * (last - first + 1))
    if not budget.allows(likely):
        raise Stop(f"Stopped before pages {first}-{last} ({label}): {budget.why_not()}. The next run resumes here.")
    data, i_tok, o_tok = read_chunk(client, model, pdf_b64, first, last, sections)
    c = cost(model, i_tok, o_tok)
    budget.spend(model, i_tok, o_tok, c)
    T.run_sql(args, [
        "INSERT OR REPLACE INTO networth_scan_chunks (report_id, model, first_page, last_page, reading, input_tokens, output_tokens, cost_cents) VALUES ("
        + ", ".join(L.lit(v) for v in (f["id"], label, first, last, json.dumps(data), i_tok, o_tok, round(c * 100))) + ");"])
    say(f"  {label} pages {first}-{last}: {len(data.get('lines', []))} entries, ${c:.2f} (this run ${budget.run_spent:.2f})")
    return data


def process(f, args, client, budget, say, mode):
    """
    Read (what's missing, within the budget), compare, settle by the rule, then publish or hold.
    mode: read (read what's missing, then a third reading of the pages read differently), recheck (no
    first or second readings; a third only where it's missing, within the budget), publish (no AI calls),
    diagnose (writes nothing). Returns the outcome: 'published', 'held', 'stopped' or 'skipped'.
    """
    say(f"Report: {f['id']} ({f['official_id']}, {f['kind']} {f['year']}, filed {f.get('filed_on')}) {f['url']}")
    prior = T.d1(args, command=f"SELECT status, settled FROM networth_scans WHERE report_id = {L.lit(f['id'])}")
    if prior and prior[0]["status"] in ("approved", "rejected"):
        say(f"  A person already {'confirmed' if prior[0]['status'] == 'approved' else 'took down'} this report: never republished by this rule.")
        return "skipped"
    work = tempfile.mkdtemp()
    pdf = Path(work) / "report.pdf"
    pdf.write_bytes(T.get(f["url"], timeout=600))
    texts = subprocess.run(["pdftotext", "-layout", str(pdf), "-"], capture_output=True, text=True).stdout.split("\f")
    sections = page_sections(texts)
    if not sections:
        say("  No asset or liability pages found in the report's own text: left as a link.")
        return "skipped"
    plan = chunks(sections, args.chunk_pages)
    by_sec = {}
    for p, sname in sections.items():
        by_sec.setdefault(sname, []).append(p)
    ms = models()
    have = stored_chunks(args, f["id"])
    try:
        if mode == "read":
            for model in ms:
                for first, last in plan:
                    if (model, first) in have and not empty_beside(have, ms, model, first):
                        continue
                    retry = (model, first) in have
                    data = call_chunk(client, budget, args, have, f, model, model, pdf, first, last, sections, work, say)
                    if retry:
                        data["retry"] = 1  # read again once because the first answer was empty
                        T.run_sql(args, [f"UPDATE networth_scan_chunks SET reading = {L.lit(json.dumps(data))} WHERE report_id = {L.lit(f['id'])} AND model = {L.lit(model)} AND first_page = {int(first)};"])
                    have[(model, first)] = {"reading": json.dumps(data)}
        if any((m, first) not in have for m in ms for first, _ in plan):
            say("  Not every chunk is read yet: nothing to compare.")
            return "stopped" if mode == "read" else "skipped"
        readings = []
        for model in ms:
            lines, grp = [], {}
            for first, last in plan:
                lines += parse_lines(json.loads(have[(model, first)]["reading"]).get("lines", []), sections, first, last, grp)
            readings.append(lines)
        cmp = N.compare_readings(*readings)
        if mode == "diagnose":
            diagnose(cmp, readings, texts, [])
            return "skipped"
        settled = json.loads(prior[0]["settled"]) if prior and prior[0].get("settled") else {}
        # The third reading: only the pages with lines still read differently. Automatic, within the budget.
        open_pages = {d["page"] for d in cmp["disagreements"] if settled.get(d["key"]) not in ("a", "b", "c")}
        tplan = chunks(open_pages, args.chunk_pages)
        if mode in ("read", "recheck") and client is not None:
            for first, last in tplan:
                if (TIEBREAK_LABEL, first) not in have:
                    data = call_chunk(client, budget, args, have, f, TIEBREAK_LABEL, TIEBREAK_MODEL, pdf, first, last, sections, work, say)
                    have[(TIEBREAK_LABEL, first)] = {"reading": json.dumps(data)}
    except Stop as e:
        say(f"  {e}")
        if mode == "read" and not all((m, first) in have for m in ms for first, _ in plan):
            return "stopped"
        stopped = str(e)
    else:
        stopped = None
    third = None
    if tplan and all((TIEBREAK_LABEL, first) in have for first, _ in tplan):
        third, grp = [], {}
        for first, last in tplan:
            third += parse_lines(json.loads(have[(TIEBREAK_LABEL, first)]["reading"]).get("lines", []), sections, first, last, grp)
    return settle_and_store(f, args, cmp, third, settled, texts, sections, by_sec, ms, say, stopped, pdf=pdf, work=work)


def settle_and_store(f, args, cmp, third, settled, texts, sections, by_sec, ms, say, stopped=None, pdf=None, work=None):
    page_text = {p: texts[p - 1] for p in sections}
    rule = N.settle_lines(cmp, third, settled, page_text)
    lines, open_dis, counts = rule["lines"], rule["open"], rule["counts"]
    problems = []
    if counts["third"]:
        problems.append({"kind": "look", "text": f"{counts['third']} lines the first two readings differed on were settled by a third reading ({TIEBREAK_MODEL}): two of the three agree exactly and every value is in the page's OCR text."})
    if rule["ocr_held"]:
        problems.append({"kind": "look", "text": f"{len(rule['ocr_held'])} lines a third reading agreed on are held: the value isn't in the page's OCR text, for example page {rule['ocr_held'][0][0]}: {rule['ocr_held'][0][1]}."})
    # Lines both readings agreed on count without a person only when the page's own text backs every value;
    # any other is held as its own line for a person to compare with the scan (settle_lines, kind "ocr").
    ocr_open = [d for d in open_dis if d.get("kind") == "ocr"]
    if ocr_open:
        problems.append({"kind": "look", "text": f"{len(ocr_open)} lines both readings agreed on are held: the value isn't in the page's OCR text, for example page {ocr_open[0]['page']}: {N._norm_value((ocr_open[0].get('a') or {}).get('v'))}."})
    # What the review page shows beside each held line: the third reading, which reading two of three agree on.
    thirds = rule.get("thirds", {})
    for d in open_dis:
        if d.get("kind") == "ocr":
            d["c"], d["third_read"] = None, False
        else:
            d["third_read"] = third is not None and d["key"] in thirds
            d["c"] = thirds.get(d["key"]) if d["third_read"] else None
        d["suggested"] = N.suggest(d, d["c"], d["third_read"])
    if open_dis and third is None:
        problems.append({"kind": "look", "text": f"{len(open_dis)} lines read differently are waiting for a third reading{f' ({stopped})' if stopped else ''}."})
    total_lines = len(lines) + len(open_dis)
    say(f"  Lines: {counts['agreed']} agreed by both readings (a), {counts['third']} settled by a third reading (b), {counts['person']} by a person, {counts['held']} held")
    summ, read_err = None, None
    if not open_dis:
        try:
            summ = N.summarize(N.report_from_lines([{k: v for k, v in x.items() if k != "how"} for x in lines]))
        except N.Unreadable as e:
            read_err = str(e)
            problems.append({"kind": "block", "text": read_err})
    publish = summ is not None and not any(p["kind"] == "block" for p in problems)
    checked = counts["person"] > 0 and publish
    status = "approved" if checked else "agreed" if publish else "disagree"
    # A share of the reports published without a person go to the spot-check queue; nothing waits on it.
    rate = float(os.environ.get("SPOT_CHECK_RATE_TIEBREAK" if counts["third"] else "SPOT_CHECK_RATE", "0.2" if counts["third"] else "0.1"))
    spot = 1 if status == "agreed" and random.random() < rate else 0
    # The held lines' pictures and their own words from the scan (into each line's "label"), before they're stored.
    crops = crop_sql(args, f["id"], open_dis, pdf, work, say)
    pages_json = json.dumps({sname: [min(v), max(v)] for sname, v in by_sec.items()})
    spent_cents = sum((r.get("cost_cents") or 0) for r in stored_chunks(args, f["id"]).values())
    stmts = [
        # The lines and the open disagreements go in their own rows (one JSON
        # column ran past D1's 100 KB statement limit); networth_scans keeps
        # only the keys of the lines still open.
        "INSERT INTO networth_scans (report_id, official_id, report_url, year, status, pages, lines_total, disagreements, reading, problems, models, cost_cents, spot_check, lines_agreed, lines_third, lines_held, read_at) VALUES ("
        + ", ".join(L.lit(v) for v in (f["id"], f["official_id"], f["url"], f["year"], status, pages_json, total_lines, json.dumps([d["key"] for d in open_dis]), "[]", json.dumps(problems), ", ".join(ms), spent_cents, spot, counts["agreed"], counts["third"], counts["held"]))
        + ", datetime('now')) ON CONFLICT(report_id) DO UPDATE SET status = excluded.status, pages = excluded.pages, lines_total = excluded.lines_total, disagreements = excluded.disagreements, reading = excluded.reading, problems = excluded.problems, models = excluded.models, cost_cents = excluded.cost_cents,"
        " spot_check = CASE WHEN networth_scans.status = excluded.status THEN networth_scans.spot_check ELSE excluded.spot_check END, lines_agreed = excluded.lines_agreed, lines_third = excluded.lines_third, lines_held = excluded.lines_held, read_at = excluded.read_at;",
        *storage_sql(f["id"], lines, open_dis),
        # Checked after the last held line was settled on the review page (a queued publish), or any other run.
        f"UPDATE networth_scans SET publish_tried = datetime('now') WHERE report_id = {L.lit(f['id'])};",
        *crops,
    ]
    if publish:
        # The record keeps OGE's own link (an uploaded copy is only what was read).
        rec = {**f, "kind": f["kind"], "url": f.get("report_url") or f["url"]}
        stmts.append(L.row_sql(rec, "read", None, "ai", summ, L.before_office(rec, {}, {})))
        say(f"  Published: {summ['assets']} assets, {summ['liabilities']} liabilities; {N.fmt_money(summ['low'])} to {N.fmt_money(summ['high'])}{' or more' if summ['high_open'] else ''}"
            f"{' (checked by a person)' if checked else ' (read by AI, settled by a third reading)' if counts['third'] else ' (read by AI, auto-checked)'}{'; picked for a spot check' if spot else ''}")
    else:
        reason = read_err or (f"Read by AI: {len(open_dis)} lines read differently; waiting for a person" if open_dis else "Read by AI: held for a person (a check didn't pass)")
        stmts.append(L.row_sql({**f, "url": f.get("report_url") or f["url"]}, "scan", reason[:300], None, None, 0))
        say(f"  Held: {reason}")
    for p in problems:
        say(f"    {p['kind']}: {p['text']}")
    T.run_sql(args, stmts)
    return "published" if publish else "held"


def estimate(f, args, client, say):
    """Counts one report's input tokens (free) and estimates both readings' cost; spends nothing. -> dollars, pages."""
    work = tempfile.mkdtemp()
    pdf = Path(work) / "report.pdf"
    pdf.write_bytes(T.get(f["url"], timeout=600))
    texts = subprocess.run(["pdftotext", "-layout", str(pdf), "-"], capture_output=True, text=True).stdout.split("\f")
    sections = page_sections(texts)
    if not sections:
        say(f"  {f['id']}: no asset or liability pages found in its text ({len(texts)} pages): can't be estimated or read this way")
        return 0.0, 0
    plan = chunks(sections, args.chunk_pages)
    est_lines = sum(len(re.findall(r"(?m)^\s*\d+(?:\.\d+)*\.?\s{2,}\S", texts[p - 1])) for p in sections)
    have = stored_chunks(args, f["id"])
    total = 0.0
    for model in models():
        inp = 0
        for first, last in plan:
            if (model, first) in have:
                continue
            inp += client.messages.count_tokens(model=model, system=INSTRUCTIONS, messages=[{"role": "user", "content": message(chunk_pdf(pdf, first, last, work), first, last, sections)}]).input_tokens
        total += cost(model, inp, int(est_lines * OUT_TOKENS_PER_LINE * 1.3)) if inp else 0.0
    return total, len(sections)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=("estimate", "read", "tiebreak", "publish", "publish-queued", "diagnose", "backlog", "recheck"), default="estimate")
    ap.add_argument("--report-id", default="", help="a networth_reports id; default: the President's newest annual report")
    ap.add_argument("--max-dollars", type=float, default=15.0)
    ap.add_argument("--monthly-dollars", type=float, default=None, help="the month's cap (NETWORTH_SCAN_MONTHLY_DOLLARS); 0 spends nothing")
    ap.add_argument("--estimate-only", action="store_true", help="backlog: list and estimate, spend nothing")
    ap.add_argument("--chunk-pages", type=int, default=6)
    ap.add_argument("--database", default="pillory")
    args = ap.parse_args()
    log = []
    say = lambda s: (print(s, flush=True), log.append(s))
    needs_ai = args.mode not in ("diagnose", "publish", "publish-queued")
    if needs_ai and not os.environ.get("ANTHROPIC_API_KEY"):
        raise SystemExit("ANTHROPIC_API_KEY isn't set: add it under the repository's Settings -> Secrets and variables -> Actions")
    client = None
    if needs_ai:
        import anthropic  # only this tool needs it (pip install anthropic in the workflow)
        client = anthropic.Anthropic()
    if args.mode != "diagnose":
        ensure_schema(args)

    if args.mode == "backlog":
        return run_backlog(args, client, say, log)
    if args.mode == "publish-queued":
        return run_queued(args, say, log)

    f = find_report(args)
    if args.mode == "estimate":
        c, pages = estimate(f, args, client, say)
        say(f"{f['id']}: {pages} pages to read; estimated ${c:.2f} for both readings (a third reading of any pages read differently comes on top)")
        return summary(log)
    # One report by hand: max_dollars, and the month's cap when one is set (0 turns the daily job off, not hand runs).
    budget = Budget(args, args.max_dollars, args.monthly_dollars if args.monthly_dollars and args.monthly_dollars > 0 else None)
    mode = {"tiebreak": "recheck"}.get(args.mode, args.mode)
    process(f, args, client, budget, say, mode)
    return summary(log)


QUEUED = ("SELECT report_id FROM networth_scans WHERE status = 'disagree' AND publish_requested IS NOT NULL "
          "AND (publish_tried IS NULL OR publish_tried < publish_requested) ORDER BY publish_requested")


def run_queued(args, say, log):
    """
    Reports a person finished settling on /admin/review/networth/<report>/ (the page sets publish_requested
    when the last held line is settled): each checked as --mode publish does, with no AI calls, then
    published or left held with what blocks it (shown on the review page). The workflow checks hourly.
    """
    rows = T.d1(args, command=QUEUED)
    say(f"Reports queued to publish after a person settled every held line: {len(rows)}")
    for r in rows:
        args.report_id = r["report_id"]
        try:
            res = process(find_report(args), args, None, Budget(args, 0.0, None), say, "publish")
        except (Exception, SystemExit) as e:  # noqa: BLE001  one report's failure doesn't stop the rest
            res = "failed"
            T.run_sql(args, [f"UPDATE networth_scans SET publish_tried = datetime('now'), problems = {L.lit(json.dumps([{'kind': 'block', 'text': f'The publish check failed: {str(e)[:200]}'}]))} WHERE report_id = {L.lit(r['report_id'])};"])
            say(f"  failed: {str(e)[:300]}")
        say(f"  {r['report_id']}: {res}")
    return summary(log)


def run_backlog(args, client, say, log):
    """
    The daily job: first every held report re-checked under the current rule (third readings that exist
    are used; missing ones are read within the budget), then the waiting reports in order, until the
    month's spend reaches its cap. --estimate-only lists them with page counts and estimated cost.
    """
    items = backlog(args)
    readable = [r for r in items if r["readable"]]
    say(f"Scanned annual reports waiting: {len(items)} ({sum(1 for r in items if r['tier'] == 0)} held for a person, "
        f"{sum(1 for r in items if r['tier'] == 1)} current officials' newest, {sum(1 for r in items if r['tier'] == 2)} their older reports, "
        f"{sum(1 for r in items if r['tier'] == 3)} former officials'); {len(items) - len(readable)} need a form reader that doesn't exist yet "
        + ", ".join(f"{k}: {sum(1 for r in items if r['source'] == k and not r['readable'])}" for k in sorted({r['source'] for r in items if not r['readable']})))
    if args.estimate_only:
        total, cum = 0.0, []
        for r in readable:
            c, pages = estimate(r, args, client, say)
            total += c
            say(f"  {r['tier']}. {r['id']} ({r['official_id']}, {r['year']}): {pages} pages, about ${c:.2f}; ${total:.2f} so far")
        say(f"Estimated cost to read every readable report waiting, in this order: ${total:.2f} (third readings come on top, for pages read differently). Spent nothing.")
        return summary(log)
    cap = args.monthly_dollars if args.monthly_dollars is not None else float(os.environ.get("NETWORTH_SCAN_MONTHLY_DOLLARS") or 0)
    budget = Budget(args, args.max_dollars, cap)
    say(f"This month: ${budget.month_spent:.2f} of ${cap:.2f} (NETWORTH_SCAN_MONTHLY_DOLLARS){'; reading is off' if cap <= 0 else ''}")
    out = {}
    for r in readable:
        mode = "recheck" if r["tier"] == 0 else "read"
        if mode == "read" and not budget.allows(0.01):
            say(f"Stopped: {budget.why_not()}.")
            break
        f = {**r, "url": r["url"], "report_url": r["report_url"]}
        try:
            res = process(f, args, client, budget, say, mode)
        except Exception as e:  # noqa: BLE001  one report's failure doesn't stop the rest
            res = "failed"
            say(f"  failed: {str(e)[:300]}")
        out[res] = out.get(res, 0) + 1
        if res == "stopped":
            break
    say(f"Done: {', '.join(f'{v} {k}' for k, v in out.items()) or 'nothing to do'}; spent ${budget.run_spent:.2f} this run, ${budget.month_spent:.2f} this month.")
    return summary(log)


KEEP = ("sec", "grp", "n", "v", "inc", "elsewhere", "nra", "unsure", "cred", "idx", "page")


def storage_sql(report_id, lines, open_dis):
    """Statements that replace a report's stored reading: the agreed lines a
    page per row, and one row per line still read differently. Each statement
    stays far under D1's 100 KB limit."""
    rid = L.lit(report_id)
    slim = lambda x: None if x is None else {k: x[k] for k in KEEP if k in x and x[k] is not None and x[k] != "" and x[k] is not False}
    out = [f"DELETE FROM networth_scan_pages WHERE report_id = {rid};", f"DELETE FROM networth_scan_open WHERE report_id = {rid};"]
    by_page = {}
    for x in lines:
        by_page.setdefault(x["page"], []).append(slim(x))
    for page, xs in sorted(by_page.items()):
        out.append(f"INSERT INTO networth_scan_pages (report_id, page, lines) VALUES ({rid}, {int(page)}, {L.lit(json.dumps(xs, separators=(',', ':')))});")
    js = lambda x: "NULL" if x is None else L.lit(json.dumps(x, separators=(",", ":")))
    for d in open_dis:
        a, b = slim(d.get("a")), slim(d.get("b"))
        # c: the third reading's line; "null" when it read the line as not there; NULL before a third reading.
        c = L.lit(json.dumps(slim(d.get("c")), separators=(",", ":"))) if d.get("third_read") else "NULL"
        out.append(f"INSERT INTO networth_scan_open (report_id, key, page, idx, a, b, c, suggested, label, kind) VALUES ({rid}, {L.lit(d['key'])}, {int(d['page'])}, {int(d['idx'])}, "
                   f"{js(a)}, {js(b)}, {c}, {L.lit(d.get('suggested'))}, {L.lit(d.get('label'))}, {L.lit(d.get('kind') or 'differ')});")
    return out


# ---------------------------------------------------------------------------
# Pictures of the held lines, for /admin/review/networth/<report>/ (the page can't render a PDF).

CROP_DPI = 150
PART_CHARS = 60000  # base64 per row, well under D1's 100 KB statement limit
CROP_MAX_CHARS = 8 * PART_CHARS


def page_words(pdf, page, work):
    """The page's OCR words with their boxes (pdftotext -bbox), in points, and the page's width."""
    out = Path(work) / f"bbox-{page}.html"
    subprocess.run(["pdftotext", "-bbox", "-f", str(page), "-l", str(page), str(pdf), str(out)], capture_output=True)
    if not out.exists():
        return [], 0, 0
    doc = out.read_text(errors="replace")
    m = re.search(r'<page width="([\d.]+)" height="([\d.]+)"', doc)
    words = [(float(a), float(b), float(c), float(d), htmllib.unescape(t))
             for a, b, c, d, t in re.findall(r'<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">(.*?)</word>', doc)]
    return words, (float(m.group(1)) if m else 612.0), (float(m.group(2)) if m else 792.0)


def render(pdf, page, row, width, work, name):
    """A JPEG of the line's band of the page (full width), or the whole page scaled down. -> base64 or None."""
    base = Path(work) / name
    k = CROP_DPI / 72
    cmd = ["pdftoppm", "-f", str(page), "-l", str(page), "-gray", "-jpeg", "-singlefile"]
    if row:
        # The line's band, from its first word to its last (the text's own width, so it reads at a phone's size).
        x0, x1 = row.get("left", 0), row.get("right", width)
        cmd += ["-r", str(CROP_DPI), "-x", str(int(x0 * k)), "-y", str(int(max(row["top"], 0) * k)), "-W", str(int((x1 - x0) * k) + 1), "-H", str(int((row["bottom"] - row["top"]) * k) + 1), "-jpegopt", "quality=75"]
    else:
        cmd += ["-scale-to", "1000", "-jpegopt", "quality=55"]
    subprocess.run(cmd + [str(pdf), str(base)], capture_output=True)
    img = Path(f"{base}.jpg")  # pdftoppm -singlefile adds .jpg (the key's dots aren't a suffix)
    if not img.exists():
        return None
    b64 = base64.b64encode(img.read_bytes()).decode()
    return b64 if len(b64) <= CROP_MAX_CHARS else None


def crop_sql(args, report_id, open_dis, pdf, work, say):
    """
    Each held line's picture and its own words from the scan's OCR text (into d["label"], stored with the
    line): only for lines that don't have a picture yet, and the pictures of lines no longer held removed,
    so a daily re-check writes nothing new.
    """
    if not open_dis or pdf is None:
        return [f"DELETE FROM networth_scan_crops WHERE report_id = {L.lit(report_id)};"] if pdf is not None else []
    rid = L.lit(report_id)
    try:
        have = {r["key"] for r in T.d1(args, command=f"SELECT DISTINCT key FROM networth_scan_crops WHERE report_id = {rid}")}
    except SystemExit:
        have = set()
    keys = {d["key"] for d in open_dis}
    out = [f"DELETE FROM networth_scan_crops WHERE report_id = {rid} AND key = {L.lit(k)};" for k in sorted(have - keys)]
    made = 0
    for page in sorted({d["page"] for d in open_dis}):
        words, width, _ = page_words(pdf, page, work)
        for d in (d for d in open_dis if d["page"] == page):
            line = d.get("a") or d.get("b") or d.get("c")
            row = N.find_row(words, width, line) if words and isinstance(line, dict) else None
            d["label"] = row["label"] if row and row["label"] else None
            if d["key"] in have:
                continue
            b64 = render(pdf, page, row, width, work, re.sub(r"[^\w.-]", "_", d["key"]))
            if not b64:
                continue
            made += 1
            for i in range(0, len(b64), PART_CHARS):
                out.append(f"INSERT INTO networth_scan_crops (report_id, key, part, whole, data) VALUES ({rid}, {L.lit(d['key'])}, {i // PART_CHARS}, {0 if row else 1}, {L.lit(b64[i:i + PART_CHARS])}) "
                           "ON CONFLICT(report_id, key, part) DO UPDATE SET whole = excluded.whole, data = excluded.data;")
    if made:
        say(f"  {made} pictures of held lines made for the review page")
    return out


def diagnose(cmp, readings, texts, log):
    """The disagreements by kind, with examples; writes nothing."""
    say = lambda s: (print(s, flush=True), log.append(s))
    kinds = {}
    for d in cmp["disagreements"]:
        a, b = d.get("a"), d.get("b")
        if a is None or b is None:
            k = "a line only one reading has"
        else:
            diff = [f for f in ("sec", "n", "v", "inc", "elsewhere", "nra") if str(a.get(f)) != str(b.get(f))]
            if a.get("unsure") or b.get("unsure"):
                diff.append("marked unsure")
            k = "differ in " + ", ".join(diff) if diff else "same fields (case/space only)"
        kinds.setdefault(k, []).append(d)
    say(f"{len(cmp['lines'])} lines agreed; {len(cmp['disagreements'])} not. By kind:")
    show = lambda x: json.dumps(None if x is None else {f: x.get(f) for f in ("n", "v", "inc", "elsewhere", "nra", "unsure")})
    for k, ds in sorted(kinds.items(), key=lambda x: -len(x[1])):
        say(f"  {len(ds)}: {k}")
        for d in ds[:6]:
            say(f"    page {d['page']} #{d['idx']}: A {show(d.get('a'))}")
            say(f"    {' ' * (len(str(d['page'])) + len(str(d['idx'])) + 8)}B {show(d.get('b'))}")
    return summary(log)


def summary(log):
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a") as fh:
            fh.write("## Scanned net worth report\n\n```\n" + "\n".join(log) + "\n```\n")


if __name__ == "__main__":
    main()
