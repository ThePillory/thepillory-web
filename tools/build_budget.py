#!/usr/bin/env python3
"""Build data/budget/federal.json and data/budget/agencies.json from OMB's Public Budget Database.

The Public Budget Database (PBD) is published with the President's budget on whitehouse.gov/omb:
outlays by agency, bureau and account, and receipts by source, for every year from 1962 through the
budget's estimates. This reads the newest edition's outlays and receipts files and keeps only actual
years: the latest actual fiscal year and the 10 before it. Home's nation section, the Congress and
Supreme Court spending cards and the agency pages read these files; nothing is summed on a visit.

The rules (docs/agencies.md, "OMB outlays"; docs/sitemap.md):
  - The file's own agency and bureau codes and names, as published. Nothing estimated or filled in:
    a year the file doesn't have as an actual year isn't written.
  - Actual years only: a Budget for fiscal year B has actuals through B-2. Every year kept must add up
    to the outlays and receipts in OMB's Historical Table 1.1 (the same totals /finances/ shows), within
    rounding; if one doesn't, nothing is written and the run fails, so a misread file never reaches a page.
  - Units: the PBD states dollars in thousands; the check against Table 1.1 confirms it (or the run fails).
  - The executive branch: total outlays less the Legislative Branch and the Judicial Branch agencies, as
    OMB lists them (OMB counts undistributed offsetting receipts against the total, and so does this).
  - Check before downloading: the files' ETag / Last-Modified are kept in federal.json; a run that finds
    them unchanged downloads nothing and writes nothing ("unchanged"). --force reads them anyway.

  python3 tools/build_budget.py            build (weekly in .github/workflows/budget.yml)
  python3 tools/build_budget.py --probe    print the links found, the headers and a few rows; write nothing
  python3 tools/build_budget.py --check    read and check everything, print the figures; write nothing
"""
import csv
import datetime
import io
import json
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_history as bh  # noqa: E402  fetch(), omb_links(), xlsx_rows(), num(), OMB_PAGE

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "budget"
PROBE = "--probe" in sys.argv
CHECK = "--check" in sys.argv
FORCE = "--force" in sys.argv
YEARS_BACK = 10
BUDGET_INDEX = "https://www.whitehouse.gov/omb/information-resources/budget/"
LINK = re.compile(r"https?://www\.whitehouse\.gov/wp-content/uploads/[^\"'\s<>]*?(outlays|receipts)[^\"'\s<>/]*?\.(xlsx|csv)", re.I)
GOVINFO = re.compile(r"https?://www\.govinfo\.gov/content/pkg/BUDGET-(\d{4})-DB/[^\"'\s<>]+?\.(xlsx|xls|csv)", re.I)
LEGISLATIVE = "legislative branch"
JUDICIAL = "judicial branch"
SUPREME_COURT = "supreme court of the united states"


def say(*a):
    print(*a, flush=True)


def norm(s):
    return re.sub(r"\s+", " ", str(s or "")).strip()


# ---------------------------------------------------------------------------
# Finding the files

SUBPAGE = re.compile(r"https?://www\.whitehouse\.gov/(?:omb|briefing-room|wp-content)[^\"'#?\s<>]*?budget[^\"'#?\s<>]*", re.I)


def pages():
    """The budget index, each recent budget's page by its usual address, and every budget page the index links to."""
    this = datetime.date.today().year
    out = [BUDGET_INDEX, bh.OMB_PAGE]
    for y in range(this + 2, this - 4, -1):
        out.append(f"{BUDGET_INDEX}budget-fy{y}/")
    return out


def edition_of(url, page_year=None):
    m = re.search(r"fy[_-]?(\d{4})", url, re.I) or re.search(r"BUDGET-(\d{4})", url)
    return int(m.group(1)) if m else page_year


def find_links():
    """{ 'outlays': [(edition, url)], 'receipts': [...] } from the budget pages, newest edition first."""
    found = {"outlays": {}, "receipts": {}}
    tried = []
    queue = pages()
    seen = set()
    while queue and len(seen) < 40:
        page = queue.pop(0)
        if page in seen:
            continue
        seen.add(page)
        try:
            html = bh.fetch(page).replace("\\/", "/")
        except Exception as e:  # noqa: BLE001
            tried.append(f"{page}: {e}")
            continue
        # The index's own links to budget pages, one level down (the addresses change from year to year).
        if page in (BUDGET_INDEX, bh.OMB_PAGE):
            subs = sorted({m.group(0).rstrip("/") + "/" for m in SUBPAGE.finditer(html) if not m.group(0).lower().endswith((".pdf", ".xlsx", ".csv", ".xls", ".zip"))})
            tried.append(f"{page}: links to {len(subs)} budget pages: {subs[:25]}")
            queue.extend(u for u in subs if u not in seen)
        py = edition_of(page)
        for m in LINK.finditer(html):
            url, kind = m.group(0), m.group(1).lower()
            # Not the Historical Tables, the Analytical Perspectives' tables or other spreadsheets that mention outlays.
            name = url.rsplit("/", 1)[-1].lower()
            if "hist" in name or not re.match(r"(outlays|receipts)", name):
                continue
            ed = edition_of(url, py)
            if ed:
                found[kind].setdefault(url, ed)
        for m in GOVINFO.finditer(html):
            tried.append(f"govinfo link seen (not used unless needed): {m.group(0)}")
    out = {k: sorted(((ed, url) for url, ed in v.items()), key=lambda x: (-x[0], 0 if x[1].endswith(".xlsx") else 1)) for k, v in found.items()}
    return out, tried


def stamp_of(url):
    """ETag / Last-Modified / Content-Length, without downloading."""
    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": bh.UA})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            h = {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        say(f"HEAD {url}: {e.code}")
        return None
    except Exception as e:  # noqa: BLE001
        say(f"HEAD {url}: {e}")
        return None
    return h.get("etag") or h.get("last-modified") or h.get("content-length")


# ---------------------------------------------------------------------------
# Reading the files

def rows_of(url):
    if url.lower().endswith(".csv"):
        text = bh.fetch(url)
        return [r for r in csv.reader(io.StringIO(text))]
    return bh.xlsx_rows(url)


def table(url):
    """(header, column index by name, year columns {year: index}, data rows) for a PBD file."""
    rows = rows_of(url)
    for i, r in enumerate(rows[:50]):
        cells = [norm(c) for c in (r or [])]
        low = [c.lower() for c in cells]
        if "agency code" in low and "agency name" in low:
            cols = {c: j for j, c in enumerate(low) if c}
            years = {int(c): j for j, c in enumerate(cells) if re.fullmatch(r"\d{4}", c)}
            return cells, cols, years, rows[i + 1:]
    raise SystemExit(f"{url}: no header row with 'Agency Code' and 'Agency Name' in the first 50 rows")


def col(cols, *names):
    for n in names:
        if n in cols:
            return cols[n]
    return None


def code(v):
    s = norm(v)
    return s[:-2] if re.fullmatch(r"\d+\.0", s) else s


def read_outlays(url):
    header, cols, years, data = table(url)
    if col(cols, "source category code", "source category name") is not None:
        raise SystemExit(f"{url}: this is a receipts file, not outlays")
    ac, an = col(cols, "agency code"), col(cols, "agency name")
    bc, bn = col(cols, "bureau code"), col(cols, "bureau name")
    tc = col(cols, "treasury agency code")
    if bc is None or bn is None:
        raise SystemExit(f"{url}: no Bureau Code / Bureau Name columns")
    agencies = {}
    for r in data:
        if not r or ac >= len(r) or not norm(r[ac]):
            continue
        a = agencies.setdefault(code(r[ac]), {"code": code(r[ac]), "name": norm(r[an]), "treasury": set(), "years": {}, "bureaus": {}})
        b = a["bureaus"].setdefault(code(r[bc]), {"code": code(r[bc]), "name": norm(r[bn]), "years": {}})
        if tc is not None and tc < len(r) and norm(r[tc]):
            a["treasury"].add(code(r[tc]).zfill(3))
        for y, j in years.items():
            v = bh.num(r[j]) if j < len(r) else None
            if v is None:
                continue
            a["years"][y] = a["years"].get(y, 0) + v
            b["years"][y] = b["years"].get(y, 0) + v
    return header, years, agencies


def read_receipts(url):
    header, cols, years, data = table(url)
    if col(cols, "source category code", "source category name") is None:
        raise SystemExit(f"{url}: no Source Category columns: not the receipts file")
    total = {}
    for r in data:
        if not r or not any(norm(c) for c in r):
            continue
        for y, j in years.items():
            v = bh.num(r[j]) if j < len(r) else None
            if v is not None:
                total[y] = total.get(y, 0) + v
    return header, years, total


# ---------------------------------------------------------------------------
# The check against Historical Table 1.1

def table_11():
    links = bh.omb_links()
    if "01z1" not in links:
        raise SystemExit(f"Historical Table 1.1 not found on {bh.OMB_PAGE}")
    out = {}
    for r in bh.xlsx_rows(links["01z1"]):
        if r and re.fullmatch(r"\d{4}", str(r[0] or "").strip()):
            y = int(str(r[0]).strip())
            if bh.num(r[1]) is not None and bh.num(r[2]) is not None:
                out[y] = {"receipts": bh.num(r[1]) * 1e6, "outlays": bh.num(r[2]) * 1e6}
    return out, links["01z1"]


def scale_of(file_total, t11_total):
    """The file's unit in dollars (1000 for thousands), from one year's totals; None when it doesn't match."""
    if not file_total or not t11_total:
        return None
    for unit in (1000, 1, 1e6):
        if abs(file_total * unit - t11_total) <= max(5e6, abs(t11_total) * 0.0005):
            return unit
    return None


def matches(a, b):
    return abs(a - b) <= max(5e6, abs(b) * 0.0005)


# ---------------------------------------------------------------------------

def main():
    OUT.mkdir(parents=True, exist_ok=True)
    links, tried = find_links()
    for t in tried:
        say(f"  {t}")
    say(f"outlays files: {links['outlays'][:4]}")
    say(f"receipts files: {links['receipts'][:4]}")
    if not links["outlays"] or not links["receipts"]:
        raise SystemExit("No Public Budget Database outlays and receipts files found on the budget pages (see the pages tried above).")
    # The newest edition that has both files.
    editions = sorted({e for e, _ in links["outlays"]} & {e for e, _ in links["receipts"]}, reverse=True)
    if not editions:
        raise SystemExit("No edition with both an outlays and a receipts file.")
    ed = editions[0]
    out_url = next(u for e, u in links["outlays"] if e == ed)
    rec_url = next(u for e, u in links["receipts"] if e == ed)
    say(f"Budget for fiscal year {ed}: {out_url} · {rec_url}")
    stamps = {"outlays": stamp_of(out_url), "receipts": stamp_of(rec_url)}
    old_path = OUT / "federal.json"
    if old_path.exists() and not (FORCE or PROBE or CHECK):
        old = json.loads(old_path.read_text())
        src = old.get("sources", {})
        if (src.get("outlays", {}).get("url") == out_url and src.get("receipts", {}).get("url") == rec_url
                and stamps["outlays"] and stamps["receipts"]
                and src["outlays"].get("stamp") == stamps["outlays"] and src["receipts"].get("stamp") == stamps["receipts"]):
            say("unchanged: the same files as last time (ETag / Last-Modified); nothing downloaded or written")
            return

    o_header, o_years, agencies = read_outlays(out_url)
    r_header, r_years, receipts = read_receipts(rec_url)
    if PROBE:
        say(f"outlays header: {o_header}")
        say(f"receipts header: {r_header}")
        for a in list(agencies.values())[:5]:
            say(f"  {a['code']} {a['name']}: {len(a['bureaus'])} bureaus, treasury {sorted(a['treasury'])[:6]}, {sorted(a['years'].items())[-4:]}")
        for a in agencies.values():
            if a["name"].lower() in (LEGISLATIVE, JUDICIAL):
                say(f"  {a['code']} {a['name']}: {[(b['code'], b['name']) for b in a['bureaus'].values()]}")
        return

    t11, t11_url = table_11()
    total = {}
    for a in agencies.values():
        for y, v in a["years"].items():
            total[y] = total.get(y, 0) + v
    # Actual years: through B-2, and only where Table 1.1 has the year as actual.
    latest = max((y for y in t11 if y <= ed - 2 and y in total and y in receipts), default=None)
    if latest is None:
        raise SystemExit(f"No actual year in both the Budget for FY{ed}'s files and Table 1.1 (Table 1.1 actuals: {min(t11)}–{max(t11)}).")
    unit = scale_of(total[latest], t11[latest]["outlays"])
    if unit is None:
        raise SystemExit(f"FY{latest}: the outlays file adds up to {total[latest]:,.0f} (in its units); Table 1.1 says ${t11[latest]['outlays']:,.0f}. Not written.")
    years = [y for y in range(latest - YEARS_BACK, latest + 1) if y in total and y in receipts and y in t11]
    for y in years:
        if not matches(total[y] * unit, t11[y]["outlays"]):
            raise SystemExit(f"FY{y} outlays: the file adds up to ${total[y] * unit:,.0f}; Table 1.1 says ${t11[y]['outlays']:,.0f}. Not written.")
        if not matches(receipts[y] * unit, t11[y]["receipts"]):
            raise SystemExit(f"FY{y} receipts: the file adds up to ${receipts[y] * unit:,.0f}; Table 1.1 says ${t11[y]['receipts']:,.0f}. Not written.")
    say(f"FY{years[0]}–FY{latest}: outlays and receipts match Table 1.1 (unit ${unit:,.0f}).")

    dollars = lambda d: {str(y): round(d[y] * unit) for y in years if y in d}  # noqa: E731
    by_name = {}
    for a in agencies.values():
        by_name.setdefault(a["name"].lower(), []).append(a)

    def branch(name):
        found = by_name.get(name, [])
        if len(found) != 1:
            say(f"  {name}: {len(found)} agencies with that name; left out")
            return None
        a = found[0]
        return {
            "code": a["code"],
            "name": a["name"],
            "outlays": dollars(a["years"]),
            "bureaus": sorted(({"code": b["code"], "name": b["name"], "outlays": dollars(b["years"])} for b in a["bureaus"].values() if any(y in b["years"] for y in years)), key=lambda b: b["code"]),
        }

    leg, jud = branch(LEGISLATIVE), branch(JUDICIAL)
    fed = {
        "_readme": "Generated by tools/build_budget.py from OMB's Public Budget Database; don't edit by hand.",
        "built_on": datetime.date.today().isoformat(),
        "edition": ed,
        "latest": latest,
        "years": years,
        "sources": {
            "outlays": {"url": out_url, "stamp": stamps["outlays"], "label": f"OMB Public Budget Database, outlays (Budget of the U.S. Government, Fiscal Year {ed})"},
            "receipts": {"url": rec_url, "stamp": stamps["receipts"], "label": f"OMB Public Budget Database, receipts (Budget of the U.S. Government, Fiscal Year {ed})"},
            "check": {"url": t11_url, "label": "OMB Historical Tables, Table 1.1 (the totals every year here is checked against)"},
        },
        "outlays": dollars(total),
        "receipts": dollars(receipts),
    }
    if leg and jud:
        fed["executive"] = {
            "how": "Total outlays less the Legislative Branch and the Judicial Branch, as OMB lists them",
            "outlays": {str(y): round(total[y] * unit) - leg["outlays"].get(str(y), 0) - jud["outlays"].get(str(y), 0) for y in years},
        }
    if leg:
        fed["legislative"] = leg
    if jud:
        court = [b for b in jud["bureaus"] if b["name"].lower() == SUPREME_COURT]
        if len(court) == 1:
            fed["supreme_court"] = court[0]
        else:
            say(f"  Supreme Court bureau: {len(court)} found by name; left out")
        fed["judicial"] = jud
    ag = {
        "_readme": "Generated by tools/build_budget.py from OMB's Public Budget Database; don't edit by hand.",
        "built_on": fed["built_on"],
        "edition": ed,
        "latest": latest,
        "source": fed["sources"]["outlays"],
        "agencies": sorted(({"code": a["code"], "name": a["name"], "treasury_codes": sorted(a["treasury"]), "outlays": dollars(a["years"])} for a in agencies.values() if any(y in a["years"] for y in years)), key=lambda a: a["code"]),
    }
    say(f"FY{latest}: outlays ${fed['outlays'][str(latest)]:,}; receipts ${fed['receipts'][str(latest)]:,}"
        + (f"; executive ${fed['executive']['outlays'][str(latest)]:,}" if "executive" in fed else "")
        + (f"; legislative ${leg['outlays'].get(str(latest), 0):,}" if leg else "")
        + (f"; Supreme Court ${fed['supreme_court']['outlays'].get(str(latest), 0):,}" if "supreme_court" in fed else ""))
    if CHECK:
        say("--check: nothing written")
        return
    (OUT / "federal.json").write_text(json.dumps(fed, indent=1, sort_keys=False) + "\n")
    (OUT / "agencies.json").write_text(json.dumps(ag, indent=1, sort_keys=False) + "\n")
    say(f"wrote {OUT / 'federal.json'} and {OUT / 'agencies.json'} ({len(ag['agencies'])} agencies)")


if __name__ == "__main__":
    main()
