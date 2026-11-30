"""
Accuracy audit: checks what ThePillory shows against its sources and writes a
report (markdown) to stdout and, in GitHub Actions, the run summary. It reads
D1 and the sources; it changes nothing.

  1. Hand-entered data: each county official, California statewide officer and
     Cabinet member, looked for on the official page it cites.
  2. Name matching: 50 matches per source (Cal-Access committees, stock trade
     reports, candidates' offices held, LD-203 honorees), compared with the
     name in the original record.
  3. Bill summaries: the summary each bill page shows (billSummary() in
     functions/_lib/bill-page.js), counted when it's empty, a short title or a
     section heading.
  4. AI content: 20 constitutional analyses (quotes against
     data/constitution.json), 20 promises and 20 Platform excerpts (quotes
     against their source pages, as stored and as live today).
  5. Freshness: the newest vote and bill per state, and Congress against
     senate.gov and the House Clerk.
  6. Coverage: stock trade, net worth and disclosure reports by status (read
     and public, waiting for a person, held, waiting to be read, link only),
     the President's reports one by one, and what people decided on the
     reports already reviewed.
  7. Sync cost by step: each sync step's D1 rows read and written (usage_steps)
     and AI calls (ai_usage), the last 30 days, with how many days it did work,
     found nothing, or skipped (sync_log).
  8. Tax laws: each law in data/taxes/corporate-tax-laws.json as Congress.gov's API gives
     it (official and short titles, the CRS summary's first sentence, the public law, every
     recorded vote), to check the hand-kept file against.
  9. One company's taxes (TAX_CIK, default Tesla, 1318605): its rows in D1 as JSON, and
     every income-taxes-paid fact in its latest 10-K's XBRL with every dimension, to check
     how the 10-K breaks taxes paid down (federal, state, foreign, places, "other").

  python3 tools/accuracy_audit.py > audit.md   (or Actions -> Accuracy audit)
"""
import argparse
import html as htmlmod
import datetime
import json
import os
import random
import re
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import load_trades as T  # noqa: E402  (D1)

ROOT = Path(__file__).resolve().parent.parent
UA = "Mozilla/5.0 (compatible; ThePillory accuracy audit; +https://thepillory.co)"
random.seed(20261012)
OUT = []


def say(s=""):
    OUT.append(s)
    print(s, flush=True)


def q(args, sql):
    try:
        return T.d1(args, command=sql)
    except SystemExit as e:
        say(f"> Query failed: {str(e)[:300]}")
        return []


def fetch(url, timeout=30):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/xml,*/*"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read(4_000_000)
        return raw.decode("utf-8", "replace")
    except Exception as e:  # noqa: BLE001  (reported, not hidden)
        return f"__FETCH_FAILED__ {type(e).__name__}: {str(e)[:120]}"


def text_of(page):
    page = re.sub(r"(?is)<(script|style|noscript)[^>]*>.*?</\1>", " ", page)
    return htmlmod.unescape(re.sub(r"<[^>]+>", " ", page))


def norm(s):
    s = unicodedata.normalize("NFKD", str(s or "")).encode("ascii", "ignore").decode()
    s = s.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9$%'\" ]+", " ", s.lower())).strip()


NICK = {"bill": "william", "bob": "robert", "jim": "james", "mike": "michael", "tom": "thomas", "joe": "joseph", "dan": "daniel", "dave": "david",
        "chris": "christopher", "pat": "patrick", "rick": "richard", "dick": "richard", "ted": "edward", "ed": "edward", "tim": "timothy", "steve": "steven",
        "matt": "matthew", "nick": "nicholas", "ben": "benjamin", "andy": "andrew", "tony": "anthony", "ron": "ronald", "don": "donald", "ken": "kenneth",
        "greg": "gregory", "jeff": "jeffrey", "sam": "samuel", "liz": "elizabeth", "beth": "elizabeth", "kate": "katherine", "kathy": "katherine",
        "chuck": "charles", "charlie": "charles", "jerry": "gerald", "larry": "lawrence", "jack": "john", "jon": "jonathan", "rob": "robert"}


def parts(name):
    n = norm(re.sub(r"\([^)]*\)", " ", str(name or "")))
    n = re.sub(r"\b(congressman|congresswoman|congressmember|assemblymember|assembly member|delegate|senator|sen|rep)\b", " ", n)
    n = re.sub(r"\b(jr|sr|ii|iii|iv|hon|honorable|rep|sen|senator|representative|mr|mrs|ms|dr)\b", " ", n)
    w = [x for x in n.replace(",", " ").split() if len(x) > 1 or x.isalpha()]
    return w


def first_last(name):
    """(first, last) from "First M. Last" or "Last, First M."."""
    raw = str(name or "")
    if "," in raw:
        last_part, first_part = raw.split(",", 1)
        f, l = parts(first_part), parts(last_part)
        if f and l:
            return f[0], l[-1]
    p = parts(raw)
    return (p[0], p[-1]) if len(p) >= 2 else (None, None)


def same_person(a, b):
    """First and last name agree (allowing "Last, First", a middle name and common nicknames)."""
    fa, la = first_last(a)
    fb, lb = first_last(b)
    if not (fa and fb and la and lb):
        return False
    return la == lb and (fa == fb or NICK.get(fa, fa) == NICK.get(fb, fb) or fa[0] == fb[0] and (fa.startswith(fb) or fb.startswith(fa)))


def rate(bad, total):
    return f"{bad} of {total}" + (f" ({100 * bad / total:.0f}%)" if total else "")


# ---------------------------------------------------------------------------
# 1. Hand-entered data


def name_on_page(name, page):
    t = norm(text_of(page))
    p = parts(name)
    if not p:
        return False
    last = p[-1]
    return last in t.split() and any((f in t.split()) for f in {p[0], NICK.get(p[0], p[0])})


def hand_entered(args):
    say("## 1. Hand-entered data")
    say()
    say("Each person looked for, by first and last name, on the official page their entry cites (fetched today).")
    say()
    rows = []
    for fname, label in (("data/county-officials.json", "County officials"), ("data/state-executive-officials.json", "California statewide officers")):
        data = json.loads((ROOT / fname).read_text())
        people = data.get("officials") if isinstance(data, dict) else data
        if isinstance(people, dict):
            people = list(people.values())
        for o in people or []:
            if isinstance(o, dict) and o.get("name"):
                rows.append((label, o.get("name"), o.get("office") or o.get("title") or "", o.get("source_url") or o.get("source") or ""))
    for o in q(args, "SELECT name, office, source_url FROM officials WHERE chamber = 'us-executive' AND active = 1 ORDER BY office"):
        rows.append(("Executive branch (synced from whitehouse.gov and congress-legislators)", o["name"], o["office"], o["source_url"]))
    cache, problems = {}, []
    for label, name, office, url in rows:
        if not re.match(r"https?://", url or ""):
            problems.append((label, name, office, url, "no source link"))
            continue
        if url not in cache:
            cache[url] = fetch(url)
            time.sleep(0.5)
        page = cache[url]
        if page.startswith("__FETCH_FAILED__"):
            problems.append((label, name, office, url, f"source didn't load ({page[17:]})"))
        elif not name_on_page(name, page):
            problems.append((label, name, office, url, "name not found on the page"))
    say(f"Checked {len(rows)} entries against {len(cache)} pages: {rate(len(problems), len(rows))} need a look.")
    say()
    if problems:
        say("| Group | Name | Office | Problem | Source |")
        say("|---|---|---|---|---|")
        for label, name, office, url, why in problems:
            say(f"| {label} | {name} | {office} | {why} | {url} |")
        say()
    say("A name not found can mean the person left office, or that the page spells or lays out the name differently: each needs a person to open the page.")
    say()


# ---------------------------------------------------------------------------
# 2. Name matching


def matching(args):
    say("## 2. Name matching")
    say()
    say("50 matches per source where there are that many, chosen at random; each compared with the name in the original record (first and last name, allowing a middle name, \"Last, First\" and common nicknames). A mismatch here is a match a person should check, not proof it's wrong.")
    say()
    summary = []

    # Cal-Access: each committee attached to an official should carry that official's name.
    data = json.loads((ROOT / "data" / "ca-campaign.json").read_text())
    pairs = []
    for key, o in (data.get("officials") or {}).items():
        for c in o.get("committees") or []:
            pairs.append((o.get("name"), c.get("name"), c.get("source_url")))
    for seat, people in (data.get("seats") or {}).items():
        for o in people if isinstance(people, list) else [people]:
            for c in (o or {}).get("committees") or []:
                pairs.append((o.get("name"), c.get("name"), c.get("source_url")))
    sample = random.sample(pairs, min(50, len(pairs)))
    bad = [p for p in sample if not (parts(p[0]) and set(parts(p[0])[1:]) & set(parts(p[1])))]
    summary.append(("Cal-Access committees → California officials", len(sample), len(bad), len(pairs)))
    say(f"### Cal-Access committees ({len(pairs)} matched; {len(sample)} checked)")
    say(f"Committee name doesn't contain the official's last name: {rate(len(bad), len(sample))}.")
    for o, c, u in bad[:15]:
        say(f"- {o} ← \"{c}\" ({u})")
    say()

    # Stock trade reports: the filer's name on the report vs the official it's attached to.
    tr = q(args, "SELECT r.id, r.filer_name, r.report_url, o.name FROM trade_reports r JOIN officials o ON o.id = r.official_id WHERE r.official_id IS NOT NULL ORDER BY random() LIMIT 50")
    bad = [r for r in tr if not same_person(r["filer_name"], r["name"])]
    total = (q(args, "SELECT COUNT(*) AS n FROM trade_reports WHERE official_id IS NOT NULL") or [{"n": 0}])[0]["n"]
    summary.append(("Stock trade reports → members of Congress", len(tr), len(bad), total))
    say(f"### Stock trade reports ({total} matched; {len(tr)} checked)")
    say(f"Filer's name and member's name disagree: {rate(len(bad), len(tr))}.")
    for r in bad[:15]:
        say(f"- \"{r['filer_name']}\" → {r['name']} ({r['report_url']})")
    say()

    # LD-203: the honoree as written on the report vs the official it's attached to.
    ld = q(args, "SELECT l.honoree_name, l.contributor_name, l.filing_uuid, o.name FROM lobby_contributions l JOIN officials o ON o.id = l.official_id ORDER BY random() LIMIT 50")
    bad = [r for r in ld if not same_person(r["honoree_name"], r["name"])]
    total = (q(args, "SELECT COUNT(*) AS n FROM lobby_contributions") or [{"n": 0}])[0]["n"]
    summary.append(("LD-203 honorees → officials", len(ld), len(bad), total))
    say(f"### LD-203 contributions honoring an official ({total} matched; {len(ld)} checked)")
    say(f"Honoree as written and the official disagree: {rate(len(bad), len(ld))}.")
    for r in bad[:15]:
        say(f"- \"{r['honoree_name']}\" → {r['name']} (filing {r['filing_uuid']})")
    say()

    # Candidates' offices held, matched by name among the state's officials (officesHeld() in candidates.js).
    officials = q(args, "SELECT name, last_name, office, state, chamber FROM officials WHERE active = 1 AND state IS NOT NULL")
    by_state = {}
    for o in officials:
        by_state.setdefault(o["state"], []).append(o)
    cands = []
    for f in sorted((ROOT / "data" / "candidates" / "2026").glob("*.json")):
        if f.name in ("names.json", "websites.json"):
            continue
        try:
            d = json.loads(f.read_text())
        except ValueError:
            continue
        cs = d.get("candidates") or {}
        for c in (cs.values() if isinstance(cs, dict) else cs):
            cands.append((d.get("state") or f.stem.upper(), c))
    hits = []
    for st, c in cands:
        name = c.get("name") or ""
        p = parts(name.split(",")[1] + " " + name.split(",")[0]) if "," in name else parts(name)
        if len(p) < 2:
            continue
        first, last = p[0], p[-1]
        found = [o for o in by_state.get(st, []) if parts(o["name"]) and parts(o["name"])[-1] == last and parts(o["name"])[0] in (first, NICK.get(first, first))]
        if len(found) == 1 and not c.get("incumbent"):
            hits.append((name, c.get("id"), found[0]))
    sample = random.sample(hits, min(50, len(hits)))
    # The FEC record doesn't say what other office someone holds, so these can't be confirmed automatically.
    summary.append(("Candidates' offices held (by name)", len(sample), None, len(hits)))
    say(f"### Candidates' offices held, matched by name ({len(hits)} matches; {len(sample)} listed)")
    say("The FEC record doesn't say what other office a candidate holds, so these can't be checked in code: each needs a person to confirm it's the same person (for example from the campaign website).")
    for name, cid, o in sample[:50]:
        say(f"- {name} ({cid}) → {o['name']}, {o['office']}")
    say()
    return summary


# ---------------------------------------------------------------------------
# 3. Bill summaries


THIS_BILL = re.compile(r"\bThis (bill|act|measure|joint resolution|concurrent resolution|resolution) (would |)[a-z]")
SHORT_TITLE = re.compile(r"may be cited as|\bshort title\b", re.I)
HEADING = re.compile(r"^\s*(SECTION|SEC\.)\s*\d|^\s*(TITLE|DIVISION)\s+[IVX\d]+\b", re.I)


# firstSentences() in functions/_lib/summary.js, line for line.
ABBREV = re.compile(r"\b(?:U\.S|Sec|No|Nos|Mr|Mrs|Ms|Dr|St|Jr|Sr|Inc|Co|Corp|Gov|Rep|Sen|Hon|Rev|Lt|Gen|Col|Maj|Capt|Cpt|Sgt|Adm|Cmdr|Ft|Mt|Stat|Pub|L|U\.S\.C|e\.g|i\.e|etc|vs|v|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec|[A-Z])\.$")


def first_sentences(t, n=2):
    t = re.sub(r"\s+", " ", t or "").strip()
    out, start = [], 0
    for m in re.finditer(r"[.!?][\"”’)]?\s+(?=[\"“(]?[A-Z0-9])", t):
        if len(out) >= n:
            break
        piece = t[start:m.start() + len(m.group(0).rstrip())]
        if ABBREV.search(piece):
            continue
        out.append(piece.strip())
        start = m.end()
    if len(out) < n and start < len(t):
        out.append(t[start:].strip())
    return " ".join(out)


def shown_summary(b):
    """What billSummary() in functions/_lib/bill-page.js shows: (text, source)."""
    if (b.get("summary") or "").strip():
        return first_sentences(b["summary"]), "written"
    off, label = b.get("official_summary") or "", b.get("official_summary_label") or ""
    crs, digest = bool(re.match(r"CRS summary", label, re.I)), bool(re.search(r"Legislative Counsel", label, re.I))
    if off and (crs or digest):
        m = THIS_BILL.search(off)
        if m or crs:
            return first_sentences(off[m.start():] if m else off), "crs" if crs else "digest"
    if (b.get("plain_summary") or "").strip():
        return first_sentences(b["plain_summary"]), "analysis"
    return "", "none"


def kind_of(text, b):
    if not text:
        return "empty"
    if SHORT_TITLE.search(text):
        return "short title"
    if HEADING.search(text):
        return "section heading"
    title = norm(b.get("title"))
    if title and norm(text).rstrip(".") == title.rstrip("."):
        return "the title again"
    if len(text.split()) <= 6:
        return "too short to be a summary"
    return "ok"


def summaries(args):
    say("## 3. Bill summaries")
    say()
    total = q(args, "SELECT level, COUNT(*) AS n FROM bills GROUP BY level")
    say("Bills in D1: " + ", ".join(f"{r['level']} {r['n']:,}" for r in total))
    say()
    # Every bill page anyone can reach from a list: the bills with a recorded vote (bill_list), all of them.
    counts, examples = {}, {}
    offset, step = 0, 2000
    while True:
        rows = q(args, f"""SELECT b.id, b.level, b.title, substr(b.summary, 1, 600) AS summary, CASE WHEN instr(b.official_summary, 'This bill') > 0 THEN substr(b.official_summary, instr(b.official_summary, 'This bill'), 800) ELSE substr(b.official_summary, 1, 800) END AS official_summary,
                 b.official_summary_label, substr(a.plain_summary, 1, 600) AS plain_summary, l.st
          FROM bill_list l JOIN bills b ON b.id = l.bill_id
          LEFT JOIN bill_analyses a ON a.bill_id = b.id AND a.current = 1 AND (a.status = 'reviewed' OR (a.status = 'ai_draft' AND a.ai_review = 'pass'))
          ORDER BY l.bill_id LIMIT {step} OFFSET {offset}""")
        for b in rows:
            text, src = shown_summary(b)
            k = kind_of(text, b)
            key = (b.get("st") or b["level"], src, k)
            counts[key] = counts.get(key, 0) + 1
            if k != "ok" and k != "empty" and len(examples.setdefault(k, [])) < 8:
                examples[k].append((b["id"], src, text[:160]))
            if k == "ok" and b["level"] == "federal" and random.random() < 0.02 and len(examples.setdefault("federal, shown", [])) < 12:
                examples["federal, shown"].append((b["id"], src, text[:200]))
        if len(rows) < step:
            break
        offset += step
    by_kind, by_where = {}, {}
    for (where, src, k), n in counts.items():
        by_kind[k] = by_kind.get(k, 0) + n
        if k != "ok":
            by_where.setdefault(where, {}).setdefault(k, 0)
            by_where[where][k] += n
    n_all = sum(by_kind.values())
    say(f"Bill pages with a recorded vote (every bill reachable from a list): {n_all:,}.")
    say()
    say("| What the summary at the top is | Bills |")
    say("|---|---|")
    for k in ("ok", "empty", "short title", "section heading", "the title again", "too short to be a summary"):
        if by_kind.get(k):
            say(f"| {k} | {by_kind[k]:,} ({100 * by_kind[k] / n_all:.1f}%) |")
    say()
    src_tot = {}
    for (where, src, k), n in counts.items():
        if k != "ok":
            src_tot[(src, k)] = src_tot.get((src, k), 0) + n
    say("Problems by where the summary came from: " + "; ".join(f"{k} from {src}: {n:,}" for (src, k), n in sorted(src_tot.items(), key=lambda x: -x[1])) + ".")
    say()
    say("By state (or federal): " + "; ".join(f"{w}: " + ", ".join(f"{k} {n:,}" for k, n in sorted(v.items())) for w, v in sorted(by_where.items(), key=lambda x: -sum(x[1].values()))[:20]) + ".")
    say()
    for k, ex in examples.items():
        say(f"Examples, {k}:")
        for bid, src, t in ex:
            say(f"- {bid} ({src}): \"{t}\"")
        say()
    return by_kind, n_all


# ---------------------------------------------------------------------------
# 4. AI content


def constitution_text():
    data = json.loads((ROOT / "data" / "constitution.json").read_text())
    return {p["id"]: p.get("text", "") for p in data["provisions"]}


def contained(quote, text):
    strip = lambda t: re.sub(r"[\"']", "", norm(t))
    nq, nt = strip(quote), strip(text)
    return bool(nq) and nq in nt


def ai_content(args):
    say("## 4. AI content")
    say()
    out = {}
    con = constitution_text()
    rows = q(args, "SELECT a.id, a.bill_id, a.status, a.clauses FROM bill_analyses a WHERE a.current = 1 AND (a.status = 'reviewed' OR (a.status = 'ai_draft' AND a.ai_review = 'pass')) ORDER BY random() LIMIT 20")
    quotes = bad = 0
    bad_list = []
    for r in rows:
        try:
            clauses = json.loads(r["clauses"] or "[]")
        except ValueError:
            clauses = []
        for c in clauses:
            quotes += 1
            if not contained(c.get("quote"), con.get(c.get("id"), "")):
                bad += 1
                bad_list.append((r["bill_id"], c.get("id"), c.get("quote")))
    out["analyses"] = (len(rows), quotes, bad)
    say(f"### Constitutional analyses: {len(rows)} published, {quotes} quotes")
    say(f"Quotes not found word for word in their provision in data/constitution.json: {rate(bad, quotes)}.")
    for bid, pid, qt in bad_list[:10]:
        say(f"- {bid}, {pid}: \"{qt}\"")
    say()

    rows = q(args, "SELECT p.id, p.quote, p.source_url, p.review, o.name FROM promises p JOIN officials o ON o.id = p.official_id WHERE p.review IN ('auto', 'approved') ORDER BY random() LIMIT 20")
    bad_list = []
    for r in rows:
        url = r["source_url"] or ""
        m = re.match(r"https?://www\.govinfo\.gov/app/details/([A-Z]+-\d+)", url)
        if m:  # the detail page is built in the browser; the document's text is here
            url = f"https://www.govinfo.gov/content/pkg/{m.group(1)}/html/{m.group(1)}.htm"
        page = fetch(url)
        time.sleep(0.5)
        if page.startswith("__FETCH_FAILED__"):
            bad_list.append((r, "source didn't load"))
        elif not contained(r["quote"], text_of(page)):
            bad_list.append((r, "quote not on the page today"))
    out["promises"] = (len(rows), len(bad_list))
    say(f"### Promises: {len(rows)} published")
    say(f"Quote not found word for word on its source page today: {rate(len(bad_list), len(rows))}.")
    for r, why in bad_list:
        say(f"- #{r['id']} {r['name']} ({why}): \"{(r['quote'] or '')[:140]}\" {r['source_url']}")
    say()

    rows = q(args, "SELECT url, excerpt, page_text, o.name FROM promise_pages p JOIN officials o ON o.id = p.official_id WHERE excerpt IS NOT NULL AND excerpt != '' ORDER BY random() LIMIT 20")
    stored_bad, live_bad = [], []
    for r in rows:
        if not contained(r["excerpt"], r.get("page_text") or ""):
            stored_bad.append(r)
        page = fetch(r["url"])
        time.sleep(0.5)
        if page.startswith("__FETCH_FAILED__") or not contained(r["excerpt"], text_of(page)):
            live_bad.append((r, "page didn't load" if page.startswith("__FETCH_FAILED__") else "excerpt no longer on the page"))
    out["excerpts"] = (len(rows), len(stored_bad), len(live_bad))
    say(f"### Platform excerpts (\"In their own words\"): {len(rows)} shown")
    say(f"Not word for word in the page as it was read: {rate(len(stored_bad), len(rows))}. Not on the live page today: {rate(len(live_bad), len(rows))} (pages change; the excerpt is refreshed monthly).")
    for r in stored_bad:
        say(f"- As read: {r['name']}: \"{(r['excerpt'] or '')[:160]}\" {r['url']}")
    for r, why in live_bad:
        say(f"- {r['name']} ({why}): \"{(r['excerpt'] or '')[:140]}\" {r['url']}")
    say()
    return out


# ---------------------------------------------------------------------------
# 5. Freshness


def freshness(args):
    say("## 5. Data freshness")
    say()
    fed = q(args, "SELECT chamber, MAX(vote_date) AS last FROM votes WHERE chamber IN ('us-house', 'us-senate') GROUP BY chamber")
    ours = {r["chamber"]: r["last"] for r in fed}
    senate = fetch("https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml")
    m = re.search(r"<vote_date>([^<]+)</vote_date>", senate)
    key = os.environ.get("CONGRESS_API_KEY", "")
    house = fetch(f"https://api.congress.gov/v3/house-vote/119/2?format=json&limit=250&api_key={key}") if key else "__FETCH_FAILED__ no key"
    try:
        hv = json.loads(house).get("houseRollCallVotes") or []
        hm = sorted((v.get("startDate") or "")[:10] for v in hv)[-1:]
    except ValueError:
        hm = []
    say("| | Newest on ThePillory | Newest at the source |")
    say("|---|---|---|")
    say(f"| U.S. Senate roll calls | {ours.get('us-senate', '—')} | {m.group(1) + ' (senate.gov, day-month)' if m else 'source didn’t load'} |")
    say(f"| U.S. House roll calls | {ours.get('us-house', '—')} | {hm[0] + ' (Congress.gov, first 250 roll calls of the session)' if hm else 'source didn’t load'} |")
    say()
    rows = q(args, "SELECT st, bills, votes, last_vote, updated_at FROM state_coverage ORDER BY st")
    say("Each state's newest recorded vote on ThePillory. Comparing with each legislature's own site isn't automated (50 different sites; Open States' API key isn't available to GitHub Actions); a state's legislature may simply be out of session.")
    say()
    say("| State | Bills | Votes | Newest vote | Updated |")
    say("|---|---|---|---|---|")
    for r in rows:
        say(f"| {r['st']} | {r['bills'] or 0:,} | {r['votes'] or 0:,} | {r['last_vote'] or '—'} | {(r['updated_at'] or '')[:10]} |")
    say()


TRADE_STATUS = """CASE
  WHEN s.status = 'approved' THEN 'read (scan, checked by a person)'
  WHEN s.status = 'agreed' THEN 'waiting for a person'
  WHEN s.status = 'disagree' THEN 'held (readings disagree or failed)'
  WHEN s.status = 'pending' THEN 'waiting to be read'
  WHEN s.status = 'rejected' THEN 'taken down by a person'
  WHEN r.parsed = 1 THEN 'read and public'
  WHEN r.paper = 1 THEN 'link only: paper'
  WHEN r.report_url IS NULL AND r.request_url IS NOT NULL THEN 'link only: on request'
  ELSE 'link only: not read' END"""

NW_STATUS = """CASE
  WHEN s.status = 'approved' THEN 'read (scan, checked by a person)'
  WHEN s.status = 'agreed' THEN 'waiting for a person'
  WHEN s.status = 'disagree' THEN 'held (readings disagree)'
  WHEN s.status = 'rejected' THEN 'taken down by a person'
  WHEN n.status = 'read' THEN 'read and public'
  WHEN n.status = 'scan' THEN 'waiting to be read (scan)'
  ELSE 'link only: ' || n.status END"""

PRESIDENT = "SELECT id FROM officials WHERE office LIKE 'President of the United States%' AND active = 1"


def table(rows, cols, heads):
    say("| " + " | ".join(heads) + " |")
    say("|" + "---|" * len(heads))
    for r in rows:
        say("| " + " | ".join(str(r.get(c) if r.get(c) is not None else "—") for c in cols) + " |")
    say()


def pivot(rows, key):
    """rows of {key, status, n} -> one row per key, a column per status."""
    statuses = sorted({r["status"] for r in rows})
    out = {}
    for r in rows:
        out.setdefault(r[key], {key: r[key], "total": 0})
        out[r[key]][r["status"]] = r["n"]
        out[r[key]]["total"] += r["n"]
    return list(out.values()), statuses


def coverage(args):
    say("## 6. Coverage: trades, net worth, disclosures")
    say()
    say("### Stock trade reports (278-T, House and Senate PTRs)")
    say()
    rows = q(args, f"""SELECT r.chamber AS who, {TRADE_STATUS} AS status, COUNT(*) AS n
      FROM trade_reports r LEFT JOIN trade_scans s ON s.report_id = r.id
      WHERE r.official_id IS NOT NULL GROUP BY 1, 2""")
    piv, st = pivot(rows, "who")
    table(piv, ["who", "total"] + st, ["Chamber", "Reports"] + st)
    unmatched = q(args, "SELECT chamber, COUNT(*) AS n FROM trade_reports WHERE official_id IS NULL GROUP BY chamber")
    say("Reports not tied to any official (no single name match): " + (", ".join(f"{r['chamber']} {r['n']:,}" for r in unmatched) or "none") + ".")
    say()
    say("Supreme Court justices: from `data/scotus/trades.json`, not D1.")
    try:
        sc = json.loads((ROOT / "data" / "scotus" / "trades.json").read_text())
        reps = [r for j in sc["justices"].values() for r in j.get("reports", [])]
        by = {}
        for r in reps:
            by[r.get("status")] = by.get(r.get("status"), 0) + 1
        say(f"{len(reps)} annual reports since 2023: " + ", ".join(f"{k} {v}" for k, v in sorted(by.items())) + f" (built {sc.get('built_on')}).")
    except Exception as e:  # noqa: BLE001
        say(f"> Couldn't read it: {e}")
    say()

    say("### Net worth (annual financial disclosure reports)")
    say()
    rows = q(args, f"""SELECT n.source AS who, {NW_STATUS} AS status, COUNT(*) AS n
      FROM networth_reports n LEFT JOIN networth_scans s ON s.report_id = n.id GROUP BY 1, 2""")
    piv, st = pivot(rows, "who")
    table(piv, ["who", "total"] + st, ["Source", "Reports"] + st)
    reasons = q(args, "SELECT source, status, COALESCE(reason, '') AS reason, COUNT(*) AS n FROM networth_reports WHERE status <> 'read' GROUP BY 1, 2, 3 ORDER BY n DESC LIMIT 15")
    say("Why reports aren't read (top 15 reasons):")
    say()
    table(reasons, ["source", "status", "reason", "n"], ["Source", "Status", "Reason", "Reports"])
    people = q(args, """SELECT COUNT(DISTINCT official_id) AS any_report,
      COUNT(DISTINCT CASE WHEN status = 'read' THEN official_id END) AS any_read FROM networth_reports""")
    if people:
        say(f"People with at least one report: {people[0]['any_report']:,}; with at least one read: {people[0]['any_read']:,}.")
        say()

    say("### Disclosures listed (OGE for the executive branch, FPPC Form 700 for California)")
    say()
    rows = q(args, """SELECT d.source || ' ' || d.kind AS who,
      CASE WHEN f.status = 'read' THEN 'contents read (Form 700 Schedule A-1)'
           WHEN f.status = 'link' THEN 'link only: ' || COALESCE(f.reason, 'not read')
           WHEN d.document_url IS NOT NULL THEN 'link only: document'
           WHEN d.request_url IS NOT NULL THEN 'link only: on request'
           ELSE 'listed, no link' END AS status, COUNT(*) AS n
      FROM disclosures d LEFT JOIN form700_reads f ON f.disclosure_id = d.id GROUP BY 1, 2""")
    piv, st = pivot(rows, "who")
    table(piv, ["who", "total"] + st, ["Source", "Listed"] + st)
    say("House and Senate annual reports aren't in `disclosures`; they're the net worth reports above.")
    say()

    say("### The President's reports")
    say()
    say("Stock trade reports (278-T):")
    say()
    rows = q(args, f"""SELECT r.id, r.filed_on, {TRADE_STATUS} AS status, r.trade_count, s.rows_total, s.tries,
        COALESCE(s.error, '') AS error, s.read_at, s.reviewed_by
      FROM trade_reports r LEFT JOIN trade_scans s ON s.report_id = r.id
      WHERE r.official_id IN ({PRESIDENT}) ORDER BY r.filed_on DESC""")
    table(rows, ["id", "filed_on", "status", "trade_count", "rows_total", "tries", "read_at", "reviewed_by", "error"],
          ["Report", "Filed", "Status", "Trades public", "Rows read", "Tries", "Read", "Checked by", "Last error"])
    say("Annual reports (278e):")
    say()
    rows = q(args, f"""SELECT n.id, n.year, n.kind, {NW_STATUS} AS status, COALESCE(n.reason, '') AS reason,
        s.lines_total, s.cost_cents, s.read_at, s.reviewed_by
      FROM networth_reports n LEFT JOIN networth_scans s ON s.report_id = n.id
      WHERE n.official_id IN ({PRESIDENT}) ORDER BY n.year DESC""")
    table(rows, ["id", "year", "kind", "status", "reason", "lines_total", "cost_cents", "read_at", "reviewed_by"],
          ["Report", "Year", "Kind", "Status", "Reason", "Lines", "Cost (¢)", "Read", "Checked by"])
    open_lines = q(args, f"SELECT report_id, COUNT(*) AS n FROM networth_scan_open WHERE report_id IN (SELECT id FROM networth_reports WHERE official_id IN ({PRESIDENT})) GROUP BY 1")
    if open_lines:
        say("Lines still read differently: " + ", ".join(f"{r['report_id']} {r['n']}" for r in open_lines) + ".")
        say()

    say("The scanned-trades step's last 15 runs:")
    say()
    rows = q(args, "SELECT started_at, status, substr(COALESCE(message, ''), 1, 300) AS message FROM sync_log WHERE step = 'scanned-trades' ORDER BY id DESC LIMIT 15")
    table(rows, ["started_at", "status", "message"], ["Started", "Status", "Message"])

    say("### How each scanned report's lines settled")
    say()
    say("(a) both readings agreed exactly; (b) the first two differed, a third reading agreed exactly with one, and every value and date is in the page's own text; held: waiting for a person (migration 0058). Reports read before the rule have no counts.")
    say()
    # Before migration 0058 reaches a table (the sync applies it), that table's counts are left out with a note.
    have = {r["t"] for r in q(args, """SELECT 'networth_scans' AS t FROM pragma_table_info('networth_scans') WHERE name = 'lines_agreed'
      UNION ALL SELECT 'trade_scans' FROM pragma_table_info('trade_scans') WHERE name = 'rows_agreed'""")}
    parts = []
    if "networth_scans" in have:
        parts.append(("""SELECT 'net worth' AS kind, report_id, status, lines_agreed AS a, lines_third AS b, lines_held AS held, spot_check, read_at
        FROM networth_scans WHERE lines_agreed IS NOT NULL""",
                      "SELECT 'net worth' AS kind, COUNT(*) AS reports, SUM(lines_agreed) AS a, SUM(lines_third) AS b, SUM(lines_held) AS held FROM networth_scans WHERE lines_agreed IS NOT NULL"))
    if "trade_scans" in have:
        parts.append(("""SELECT 'trades' AS kind, report_id, status, rows_agreed AS a, rows_third AS b, rows_held AS held, spot_check, read_at
        FROM trade_scans WHERE rows_agreed IS NOT NULL""",
                      "SELECT 'trades' AS kind, COUNT(*) AS reports, SUM(rows_agreed) AS a, SUM(rows_third) AS b, SUM(rows_held) AS held FROM trade_scans WHERE rows_agreed IS NOT NULL"))
    for t in ("networth_scans", "trade_scans"):
        if t not in have:
            say(f"{t}: not counted yet (migration 0058 isn't applied to it; the next sync after the change is deployed applies it).")
            say()
    if parts:
        rows = q(args, " UNION ALL ".join(p[0] for p in parts) + " ORDER BY read_at DESC LIMIT 60")
        table(rows, ["kind", "report_id", "status", "a", "b", "held", "spot_check", "read_at"], ["Kind", "Report", "Status", "(a) agreed", "(b) third reading", "Held", "Spot check", "Read"])
        rows = q(args, " UNION ALL ".join(p[1] for p in parts))
        table(rows, ["kind", "reports", "a", "b", "held"], ["Kind", "Reports", "(a) agreed", "(b) third reading", "Held"])
    rows = q(args, """SELECT substr(day, 1, 7) AS month, ROUND(SUM(cost_usd), 2) AS dollars, SUM(calls) AS calls FROM ai_usage
      WHERE step = 'networth-scan' GROUP BY 1 ORDER BY 1 DESC LIMIT 6""")
    if rows:
        say("Scanned net worth reports, spend by month (ai_usage, step networth-scan; capped by NETWORTH_SCAN_MONTHLY_DOLLARS): "
            + ", ".join(f"{r['month']} ${r['dollars'] or 0:,.2f} ({r['calls']} calls)" for r in rows) + ".")
        say()

    say("### Waiting for a person")
    say()
    rows = q(args, """SELECT 'trades' AS queue, COUNT(*) AS n, MIN(read_at) AS oldest FROM trade_scans WHERE status = 'agreed'
      UNION ALL SELECT 'trades: held', COUNT(*), MIN(read_at) FROM trade_scans WHERE status = 'disagree'
      UNION ALL SELECT 'net worth', COUNT(*), MIN(read_at) FROM networth_scans WHERE status = 'agreed'
      UNION ALL SELECT 'net worth: held', COUNT(*), MIN(read_at) FROM networth_scans WHERE status = 'disagree'""")
    table(rows, ["queue", "n", "oldest"], ["Queue", "Waiting", "Oldest"])

    say("### Constitutional analyses: flagged drafts and the resolution step")
    say()
    rows = q(args, """SELECT CASE WHEN x.id IS NOT NULL THEN 'executive order' WHEN a.bill_id LIKE 'measure:%' THEN 'ballot measure' ELSE 'bill' END AS kind,
        COUNT(*) AS n FROM bill_analyses a LEFT JOIN executive_actions x ON x.id = a.bill_id
      WHERE a.current = 1 AND a.status = 'ai_draft' AND a.ai_review = 'flag' GROUP BY 1""")
    say("Flagged drafts hidden now: " + (", ".join(f"{r['kind']} {r['n']}" for r in rows) or "none") + ".")
    # Drafts flagged under an older reviewer version are reviewed again under the current rules first
    # (reviewBacklog, REVIEW_BACKLOG_DAILY); only the ones still flagged go to the resolution step.
    m = re.search(r'REVIEW_PROMPT_VERSION = "([^"]+)"', (ROOT / "workers/sync/src/analysis/review.js").read_text())
    version = m.group(1) if m else ""
    rows = q(args, f"""SELECT
        SUM(CASE WHEN a.ai_review = 'flag' AND COALESCE(json_extract(a.ai_review_detail, '$.version'), '') < '{version}' THEN 1 ELSE 0 END) AS waiting,
        SUM(CASE WHEN json_extract(a.ai_review_detail, '$.previous') IS NOT NULL AND a.ai_review = 'pass' THEN 1 ELSE 0 END) AS now_pass,
        SUM(CASE WHEN json_extract(a.ai_review_detail, '$.previous') IS NOT NULL AND a.ai_review = 'flag' THEN 1 ELSE 0 END) AS still_flagged
      FROM bill_analyses a WHERE a.current = 1 AND a.status = 'ai_draft'""")
    if rows:
        r = rows[0]
        say(f"Re-reviewed under the reviewer's current rules ({version}): {r['now_pass'] or 0} now pass, {r['still_flagged'] or 0} still flagged; "
            f"{r['waiting'] or 0} flagged under older rules still waiting to be reviewed again.")
        say()
    rows = q(args, """SELECT json_extract(c.value, '$.id') AS check_id,
        SUM(CASE WHEN w.which = 'before' THEN 1 ELSE 0 END) AS before,
        SUM(CASE WHEN w.which = 'after' THEN 1 ELSE 0 END) AS after
      FROM (SELECT 'before' AS which, json_extract(ai_review_detail, '$.previous.checks') AS checks FROM bill_analyses
              WHERE current = 1 AND status = 'ai_draft' AND json_extract(ai_review_detail, '$.previous') IS NOT NULL
            UNION ALL SELECT 'after', json_extract(ai_review_detail, '$.checks') FROM bill_analyses
              WHERE current = 1 AND status = 'ai_draft' AND ai_review = 'flag' AND json_extract(ai_review_detail, '$.previous') IS NOT NULL) w,
        json_each(w.checks) c
      WHERE json_extract(c.value, '$.ok') = 0
      GROUP BY 1 ORDER BY before DESC""")
    if rows:
        say("Failed checks on the re-reviewed drafts, before (the earlier review) and after (the ones still flagged now):")
        say()
        table(rows, ["check_id", "before", "after"], ["Check", "Before", "After"])
    rows = q(args, "SELECT COUNT(DISTINCT analysis_id) AS n FROM analysis_flags WHERE status = 'open'")
    say(f"Published analyses with open reader reports: {rows[0]['n'] if rows else '—'}.")
    say()
    rows = q(args, """SELECT trigger, outcome, COUNT(*) AS n, ROUND(SUM(cost_cents) / 100.0, 2) AS dollars, MIN(created_at) AS first, MAX(created_at) AS last
      FROM analysis_resolutions GROUP BY 1, 2 ORDER BY 1, 2""")
    table(rows, ["trigger", "outcome", "n", "dollars", "first", "last"], ["Trigger", "Outcome", "Analyses", "Cost ($)", "First", "Last"])
    rows = q(args, "SELECT started_at, status, substr(message, 1, 300) AS message FROM sync_log WHERE step = 'analysis-resolve' AND message LIKE '%spent today%' ORDER BY id DESC LIMIT 5")
    table(rows, ["started_at", "status", "message"], ["Round", "Status", "Summary"])

    say("### AI cost per day, by step")
    say()
    say("Every AI call the sync makes, at list price (ai_usage, migration 0045), the last 14 days; scanned net worth reports read in GitHub Actions are counted separately (networth_scans).")
    say()
    rows = q(args, """SELECT day, step, SUM(calls) AS calls, ROUND(SUM(cost_usd), 2) AS dollars FROM ai_usage
      WHERE day >= date('now', '-14 days') GROUP BY day, step ORDER BY day DESC, dollars DESC""")
    table(rows, ["day", "step", "calls", "dollars"], ["Day", "Step", "Calls", "Cost ($)"])
    rows = q(args, """SELECT day, ROUND(SUM(cost_usd), 2) AS dollars, SUM(calls) AS calls FROM ai_usage
      WHERE day >= date('now', '-14 days') GROUP BY day ORDER BY day DESC""")
    if rows:
        say("Each day's total: " + ", ".join(f"{r['day']} ${r['dollars']:,.2f} ({r['calls']:,} calls)" for r in rows) + ".")
        say()
    rows = q(args, """SELECT step, ROUND(SUM(cost_usd), 2) AS dollars, ROUND(SUM(cost_usd) / COUNT(DISTINCT day), 2) AS per_day FROM ai_usage
      WHERE day >= date('now', '-14 days') GROUP BY step ORDER BY dollars DESC""")
    table(rows, ["step", "dollars", "per_day"], ["Step", "14-day total ($)", "Per day it ran ($)"])
    rows = q(args, """SELECT substr(read_at, 1, 10) AS day, COUNT(*) AS reports, ROUND(SUM(cost_cents) / 100.0, 2) AS dollars FROM networth_scans
      WHERE read_at >= date('now', '-14 days') GROUP BY 1 ORDER BY 1 DESC""")
    if rows:
        say("Scanned net worth reports (Actions): " + ", ".join(f"{r['day']} ${r['dollars'] or 0:,.2f} ({r['reports']} report(s))" for r in rows) + ".")
        say()

    say("### What people decided on reviewed scans (for an error rate)")
    say()
    rows = q(args, """SELECT 'trades' AS kind, status, COUNT(*) AS n, COALESCE(SUM(rows_total), 0) AS rows FROM trade_scans WHERE status IN ('approved', 'rejected') GROUP BY status
      UNION ALL SELECT 'net worth', status, COUNT(*), COALESCE(SUM(lines_total), 0) FROM networth_scans WHERE status IN ('approved', 'rejected') GROUP BY status""")
    table(rows, ["kind", "status", "n", "rows"], ["Kind", "Decision", "Reports", "Rows or lines"])
    rows = q(args, """SELECT 'trades' AS kind, report_id, reject_reason FROM trade_scans WHERE status = 'rejected'
      UNION ALL SELECT 'net worth', report_id, reject_reason FROM networth_scans WHERE status = 'rejected'""")
    if rows:
        say("Reasons given for taking a scan down:")
        say()
        table(rows, ["kind", "report_id", "reject_reason"], ["Kind", "Report", "Reason"])
    rows = q(args, "SELECT report_id, settled FROM networth_scans WHERE settled IS NOT NULL")
    for r in rows:
        try:
            say(f"{r['report_id']}: a person settled {len(json.loads(r['settled']))} line(s) the two readings disagreed on.")
        except ValueError:
            pass
    say()
    rows = q(args, """SELECT review, COUNT(*) AS n FROM promises GROUP BY review""")
    say("Promises by review state (the auto-publish model's track record): " + ", ".join(f"{r['review']} {r['n']:,}" for r in rows) + ".")
    rows = q(args, "SELECT status, COUNT(*) AS n FROM promise_flags GROUP BY status")
    say("Reader flags on promises: " + (", ".join(f"{r['status']} {r['n']:,}" for r in rows) or "none") + ".")
    say()


def sync_cost(args):
    say("## 7. Sync cost by step")
    say()
    say("Each step's D1 rows (usage_steps, migration 0046) and AI calls (ai_usage), summed over the last 30 days, and what its runs reported in sync_log.")
    say()
    rows = q(args, """WITH u AS (SELECT step, COUNT(DISTINCT day) AS days, SUM(rounds) AS rounds, SUM(rows_read) AS rr, SUM(rows_written) AS rw
        FROM usage_steps WHERE day >= date('now', '-30 days') GROUP BY step),
      a AS (SELECT step, SUM(calls) AS calls, ROUND(SUM(cost_usd), 2) AS usd FROM ai_usage WHERE day >= date('now', '-30 days') GROUP BY step),
      l AS (SELECT step, SUM(status = 'ok') AS ok, SUM(status = 'partial') AS part, SUM(status = 'skipped') AS skip, SUM(status = 'error') AS err
        FROM sync_log WHERE started_at >= date('now', '-30 days') GROUP BY step)
      SELECT u.step, u.days, u.rounds, u.rr, u.rw, COALESCE(a.calls, 0) AS calls, COALESCE(a.usd, 0) AS usd,
        COALESCE(l.ok, 0) AS ok, COALESCE(l.part, 0) AS part, COALESCE(l.skip, 0) AS skip, COALESCE(l.err, 0) AS err
      FROM u LEFT JOIN a ON a.step = u.step LEFT JOIN l ON l.step = u.step
      UNION ALL SELECT a.step, 0, 0, 0, 0, a.calls, a.usd, 0, 0, 0, 0 FROM a WHERE a.step NOT IN (SELECT step FROM u)
      ORDER BY 4 DESC""")
    table(rows, ["step", "days", "rounds", "rr", "rw", "calls", "usd", "ok", "part", "skip", "err"],
          ["Step", "Days", "Rounds", "Rows read", "Rows written", "AI calls", "AI ($)", "ok", "partial", "skipped", "error"])
    say("The 40 costliest query shapes (usage_queries; literals replaced by ?), the last 30 days:")
    say()
    rows = q(args, """SELECT source, substr(sql, 1, 200) AS sql, SUM(calls) AS calls, SUM(rows_read) AS rr, SUM(rows_written) AS rw FROM usage_queries
      WHERE day >= date('now', '-30 days') GROUP BY source, sql_key ORDER BY SUM(rows_written) * 1000 + SUM(rows_read) DESC LIMIT 40""")
    table(rows, ["source", "sql", "calls", "rr", "rw"], ["Step or route", "SQL", "Calls", "Rows read", "Rows written"])
    rows = q(args, """SELECT step, substr(message, 1, 160) AS message FROM sync_log WHERE id IN (SELECT MAX(id) FROM sync_log GROUP BY step) ORDER BY step""")
    table(rows, ["step", "message"], ["Step", "Last message"])


TAX_LAWS = [(115, "hr", 1), (117, "hr", 5376), (119, "hr", 1)]
TAX_LAW_ORDER = os.environ.get("TAX_LAWS_ONLY", "")  # e.g. "119-hr-1,117-hr-5376": only these


def congress_api(path):
    key = os.environ.get("CONGRESS_API_KEY") or "DEMO_KEY"
    sep = "&" if "?" in path else "?"
    req = urllib.request.Request(f"https://api.congress.gov/v3{path}{sep}format=json&api_key={key}", headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def tax_laws(args):
    say("## 8. Tax laws on Congress.gov")
    say()
    say("Each law as Congress.gov's API gives it, word for word, to check data/taxes/corporate-tax-laws.json against.")
    say()
    try:
        laws = json.loads((ROOT / "data/taxes/corporate-tax-laws.json").read_text())["laws"]
        listed = [(l["congress"], l["bill_type"], l["bill_number"]) for l in laws]
    except (OSError, ValueError, KeyError):
        listed = []
    todo = list(dict.fromkeys(listed + TAX_LAWS))
    if TAX_LAW_ORDER:
        want = TAX_LAW_ORDER.split(",")
        todo = [x for x in todo if f"{x[0]}-{x[1]}-{x[2]}" in want]
    for c, t, n in todo:
        say(f"### {t.upper()} {n}, {c}th Congress")
        say()
        try:
            b = congress_api(f"/bill/{c}/{t}/{n}")["bill"]
            say(f"- Title: {b.get('title')!r}")
            say(f"- Laws: {b.get('laws')!r}")
            say(f"- Became law (latest action): {b.get('latestAction')!r}")
            for x in congress_api(f"/bill/{c}/{t}/{n}/titles?limit=250").get("titles", []):
                say(f"- {x.get('titleType')}: {x.get('title')!r}")
            sums = congress_api(f"/bill/{c}/{t}/{n}/summaries?limit=250").get("summaries", [])
            for x in sums[-2:]:
                text = re.sub(r"<[^>]+>", " ", x.get("text", ""))
                text = re.sub(r"\s+", " ", htmlmod.unescape(text)).strip()
                say(f"- Summary {x.get('actionDesc')!r} ({x.get('actionDate')}), version {x.get('versionCode')}: {text[:700]!r}")
            acts = congress_api(f"/bill/{c}/{t}/{n}/actions?limit=250").get("actions", [])
            for a in acts:
                for v in a.get("recordedVotes", []) or []:
                    say(f"- Recorded vote: {v.get('chamber')} roll {v.get('rollNumber')} session {v.get('sessionNumber')} {v.get('date')} {v.get('url')} | {a.get('actionDate')}: {a.get('text', '')[:200]!r}")
        except Exception as e:  # noqa: BLE001 (reported, not hidden)
            say(f"> Not read: {type(e).__name__}: {str(e)[:300]}")
        say()


def company_xbrl(args):
    cik = int(os.environ.get("TAX_CIK") or 1318605)
    say(f"## 9. One company's taxes (CIK {cik})")
    say()
    for t in ("companies", "company_tax_years", "company_tax_jurisdictions", "company_orgs"):
        rows = q(args, f"SELECT * FROM {t} WHERE cik = {cik}")
        say(f"### D1 {t}")
        say()
        say("```json")
        say(json.dumps(rows, ensure_ascii=False))
        say("```")
        say()
    sys.path.insert(0, str(ROOT / "tools"))
    import build_company_taxes as B
    try:
        sub = json.loads(B.get(f"https://data.sec.gov/submissions/CIK{cik:010d}.json"))
        tks = B.ten_ks(sub)
        say(f"10-Ks since 2019: {tks[:6]}")
        accn = next((a for a, _, _ in tks if a in os.environ.get("TAX_ACCN", a)), tks[0][0])
        # An amendment (10-K/A) often carries no financial statements: the original's facts are wanted.
        forms = dict(zip((sub.get("filings") or {}).get("recent", {}).get("accessionNumber", []), (sub.get("filings") or {}).get("recent", {}).get("form", [])))
        accn = next((a for a, _, _ in tks if forms.get(a) == "10-K"), accn)
        url = B.instance_url(cik, accn)
        say(f"Latest original 10-K {accn}: {url}")
        xml = B.get(url).decode("utf-8", "replace")
    except Exception as e:  # noqa: BLE001 (reported, not hidden)
        say(f"> Not read: {type(e).__name__}: {str(e)[:300]}")
        return
    ctx = {}
    for cid, body in B.CONTEXT.findall(xml):
        d = dict(B.DATES.findall(body))
        ctx[cid] = (B.MEMBER.findall(body), d.get("startDate"), d.get("endDate"))
    typed = re.findall(r"<xbrldi:typedMember\b[^>]*dimension=\"([^\"]+)\"", xml)
    if typed:
        say(f"Typed dimensions in the file: {sorted(set(typed))}")
    say()
    say("| Element | Value | Period | Dimensions |")
    say("|---|---|---|---|")
    n = 0
    for m in re.finditer(r"<([A-Za-z0-9_-]+):([A-Za-z0-9_]*IncomeTax[A-Za-z0-9_]*Paid[A-Za-z0-9_]*)\b([^>]*)>\s*([-0-9.]+)\s*<", xml):
        ref = re.search(r'contextRef="([^"]+)"', m.group(3))
        c = ctx.get(ref.group(1)) if ref else None
        if not c:
            continue
        mem, start, end = c
        if not end or end < "2023-01-01":
            continue
        say(f"| {m.group(1)}:{m.group(2)} | {m.group(4)} | {start}..{end} | {'; '.join(f'{a}={b}' for a, b in mem) or '(none)'} |")
        n += 1
    say()
    say(f"{n} facts.")
    # Members' labels, from the filing's label linkbase, for company-defined members.
    try:
        base = url.rsplit("/", 1)[0] + "/"
        items = json.loads(B.get(base + "index.json"))["directory"]["item"]
        lab = next((i["name"] for i in items if i["name"].endswith("_lab.xml")), None)
        if lab:
            text = B.get(base + lab).decode("utf-8", "replace")
            for m in re.finditer(r'<link:label\b[^>]*xlink:label="([^"]*(?:Member|member)[^"]*)"[^>]*>([^<]{1,120})</link:label>', text):
                if re.search(r"state|countr|foreign|federal|other|china|domestic|jurisdiction", m.group(2), re.I):
                    say(f"- label {m.group(1)}: {m.group(2)!r}")
    except Exception as e:  # noqa: BLE001
        say(f"> Labels not read: {type(e).__name__}: {str(e)[:200]}")


VV_BILLS = [b for b in (os.environ.get("VV_BILLS") or "119-hr-9237,119-hr-2102,119-hr-8595").split(",") if b]


def voice_votes(args):
    """Read-only: what Congress.gov, the House Clerk and D1 hold for bills passed without a roll call
    (the shapes the voice-vote readers are built against)."""
    say("## 10. Bills passed without a recorded vote")
    say()
    for b in VV_BILLS:
        c, t, n = b.split("-")
        say(f"### {t.upper()} {n}, {c}th Congress")
        say()
        try:
            bill = congress_api(f"/bill/{c}/{t}/{n}")["bill"]
            say(f"- Title: {bill.get('title')!r}; latest action: {bill.get('latestAction')!r}")
            say(f"- Sponsors: {[(s.get('bioguideId'), s.get('fullName')) for s in bill.get('sponsors', [])]}")
            say(f"- Counts: cosponsors {bill.get('cosponsors')!r}, committeeReports {bill.get('committeeReports')!r}, relatedBills {bill.get('relatedBills')!r}")
            say()
            say("Actions (date | code | type | source | text | recorded votes):")
            for a in congress_api(f"/bill/{c}/{t}/{n}/actions?limit=250").get("actions", []):
                rv = [(v.get("chamber"), v.get("rollNumber"), v.get("sessionNumber"), v.get("url")) for v in a.get("recordedVotes", []) or []]
                say(f"- {a.get('actionDate')} {a.get('actionTime') or ''} | {a.get('actionCode')} | {a.get('type')} | {(a.get('sourceSystem') or {}).get('name')} | {a.get('text', '')!r} | {rv or ''}")
            say()
            rel = congress_api(f"/bill/{c}/{t}/{n}/relatedbills?limit=250").get("relatedBills", [])
            say(f"Related bills ({len(rel)}):")
            for r in rel:
                say(f"- {r.get('type')} {r.get('number')} ({r.get('congress')}): {r.get('title')!r} | {r.get('relationshipDetails')!r}")
            say()
            co = congress_api(f"/bill/{c}/{t}/{n}/cosponsors?limit=5")
            say(f"Cosponsors: pagination {co.get('pagination')!r}; first: {co.get('cosponsors', [])[:2]!r}")
            reps = congress_api(f"/bill/{c}/{t}/{n}/committees?limit=20").get("committees", [])
            for cm in reps:
                say(f"- Committee {cm.get('name')!r} {cm.get('systemCode')}: {cm.get('activities')!r}")
            for r in (bill.get("committeeReports") or [])[:3]:
                say(f"- Report: {r!r}")
                m = re.search(r"(\d+)/(hrpt|srpt)/(\d+)", r.get("url", ""))
                if m:
                    txt = congress_api(f"/committee-report/{m.group(1)}/{m.group(2)}/{m.group(3)}/text").get("text", [])
                    say(f"  text versions: {[(x.get('type'), x.get('url')) for x in txt][:4]!r}")
                    url = next((x.get("url") for x in txt if x.get("type") == "Formatted Text"), None) or next((x.get("url") for x in txt), None)
                    if url:
                        page = fetch(url)
                        plain = re.sub(r"\s+", " ", htmlmod.unescape(re.sub(r"<[^>]+>", " ", page)))
                        for mm in re.finditer(r".{0,300}(?:COMMITTEE VOTES|Committee Votes|ordered .{0,80}reported|roll ?call|voice vote).{0,500}", plain):
                            say(f"  > {mm.group(0)!r}")
                            break
                        i = plain.find("COMMITTEE VOTE")
                        if i >= 0:
                            say(f"  section: {plain[i:i + 2500]!r}")
        except Exception as e:  # noqa: BLE001 (reported, not hidden)
            say(f"> Not read: {type(e).__name__}: {str(e)[:300]}")
        say()
        bid = f"us-{c}-{t}-{n}"
        try:
            say("D1 votes on this bill:")
            for r in q(args, f"SELECT id, vote_date, question, vote_type, result, yea, nay FROM votes WHERE bill_id = '{bid}' ORDER BY vote_date"):
                say(f"- {r}")
            for r in q(args, f"SELECT v.id, COUNT(p.official_id) AS positions FROM votes v LEFT JOIN vote_positions p ON p.vote_id = v.id WHERE v.bill_id = '{bid}' GROUP BY v.id"):
                say(f"- positions {r}")
            row = q(args, f"SELECT id, title, chamber FROM bills WHERE id = '{bid}'")
            say(f"- bills row: {row}")
            out = q(args, f"SELECT * FROM bill_outcomes WHERE bill_id = '{bid}'")
            say(f"- outcome: {out}")
        except SystemExit as e:
            say(f"> D1 not read: {str(e)[:200]}")
        say()
    # Rules: H.Res. that provide for consideration of a bill, and their votes.
    try:
        say("### H.Res. rules in D1 naming these bills")
        for b in VV_BILLS:
            c, t, n = b.split("-")
            lab = {"hr": "H.R.", "s": "S."}.get(t, t.upper()) + " " + n
            for r in q(args, f"SELECT b.id, substr(b.title, 1, 200) AS title FROM bills b WHERE b.id >= 'us-{c}-hres-' AND b.id < 'us-{c}-hres-~' AND instr(b.title, '({lab})') > 0"):
                say(f"- {lab}: {r}")
                for v in q(args, f"SELECT id, vote_date, question, result FROM votes WHERE bill_id = '{r['id']}'"):
                    say(f"  - vote {v}")
        say(f"- votes table columns: {[r['name'] for r in q(args, 'PRAGMA table_info(votes)')]}")
        say(f"- bills table columns: {[r['name'] for r in q(args, 'PRAGMA table_info(bills)')]}")
        say(f"- bill_list columns: {[r['name'] for r in q(args, 'PRAGMA table_info(bill_list)')]}")
        n_fed = q(args, "SELECT COUNT(*) AS n FROM bills WHERE id >= 'us-' AND id < 'us-~'")
        say(f"- federal bills in D1: {n_fed}")
    except SystemExit as e:
        say(f"> D1 not read: {str(e)[:200]}")
    say()
    # The House Clerk's discharge petitions.
    # The latest House roll calls Congress.gov lists (do Nov 12's exist yet?).
    try:
        first = congress_api("/house-vote/119/2?limit=1")
        count = (first.get("pagination") or {}).get("count") or 0
        last = congress_api(f"/house-vote/119/2?limit=8&offset={max(0, count - 8)}")
        say(f"### Latest House roll calls on Congress.gov (119th, session 2; {count} listed)")
        for v in last.get("houseRollCallVotes", []):
            say(f"- roll {v.get('rollCallNumber')} {v.get('startDate')} {v.get('legislationType')} {v.get('legislationNumber')} {v.get('voteType')} {v.get('result')}")
        say()
    except Exception as e:  # noqa: BLE001
        say(f"> House votes not read: {type(e).__name__}: {str(e)[:200]}")
    say("### House Clerk discharge petitions")
    for url in ["https://clerk.house.gov/DischargePetition", os.environ.get("VV_PETITION") or ""]:
        if not url:
            continue
        try:
            page = fetch(url)
            say(f"- {url}: {len(page)} characters{'' if not page.startswith('__FETCH_FAILED__') else ': ' + page}")
            links = sorted(set(re.findall(r'href="([^"]*DischargePetition[^"]*)"', page)))
            scripts = sorted(set(re.findall(r"<script[^>]*src=.([^'\" >]+)", page)))[:20]
            say(f"  scripts: {scripts!r}")
            apis = sorted(set(re.findall(r"(/[A-Za-z]+/[A-Za-z/]*(?:[Pp]etition|api|Api|json)[^'\" ]*)", page)))[:40]
            say(f"  api-like urls: {apis!r}")
            for mm in list(re.finditer(r".{0,200}(?:[Pp]etition No|H\. ?Res\.|signatures|Signatures|data-).{0,300}", re.sub(r"\s+", " ", page)))[:8]:
                say(f"  > {mm.group(0)!r}")
            say(f"  links: {links[:40]!r}")
            body = re.sub(r"\s+", " ", page)
            i = body.find("<table")
            say(f"  first table: {body[i:i + 3000]!r}" if i >= 0 else f"  start of body: {body[body.find('<main'):][:3000]!r}")
        except Exception as e:  # noqa: BLE001
            say(f"> Not read: {type(e).__name__}: {str(e)[:300]}")
    say()


def clerk_petitions(args):
    """Read-only: the House Clerk's discharge petition data, as its own page loads it."""
    say("## 11. House Clerk discharge petitions")
    say()
    base = "https://clerk.house.gov"
    links = []
    for page_no in (1, 2, 3, 4):
        frag = re.sub(r"\s+", " ", fetch(f"{base}/DischargePetition/DischargePetitions?Page={page_no}&CongressNum=119"))
        if page_no == 1:
            i = frag.find('discharge-petition-result')
            say(f"- page 1, first entry: {frag[i - 60:i + 3500]!r}")
        for blk in frag.split('discharge-petition-result')[1:]:
            num = re.search(r"Discharge Petition No\. ?(\d+)", blk)
            href = re.search(r'href="(/DischargePetition/\d+)"', blk)
            desc = re.search(r"Description:</label>(.*?)</p>", blk)
            plain = re.sub(r"<[^>]+>", " ", blk)
            sig = re.search(r"(Signatures?[^0-9]{0,40}\d+|\d+\s+Signatures?)", plain)
            say(f"- No. {num.group(1) if num else '?'} {href.group(1) if href else ''} | {re.sub(r'<[^>]+>', ' ', desc.group(1)).strip()[:220] if desc else ''} | {sig.group(0) if sig else ''}")
            if href:
                links.append(href.group(1))
        if page_no == 3:
            i = frag.find("No. 22")
            say(f"- No. 22's entry: {frag[i - 200:i + 2600]!r}")
            links += re.findall(r"href=.?(/DischargePetition/\d+)", frag[i:i + 2600])
    for want in (links[:1] + [l for l in links if l][-1:]):
        d = re.sub(r"\s+", " ", fetch(base + want))
        say(f"- detail {want}: {len(d)} characters")
        body = d[d.find("<body"):]
        for key in ("to wit", "Signature", "signature", "<table", "Date Signed", "Withdraw"):
            i = body.find(key)
            if i >= 0:
                say(f"  [{key}] {body[i:i + 4000]!r}")
                break
    say()


def recent_runs(args):
    say("## 12. The last three days' sync runs")
    say()
    say("Each run (sync_log grouped by run), then the AI steps' and every failing step's messages, newest first, and the AI calls logged per day (ai_usage). Read-only.")
    say()
    rows = q(args, """SELECT run_id, trigger, MIN(started_at) AS first, MAX(started_at) AS last, COUNT(*) AS lines,
        SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
        SUM(CASE WHEN step LIKE 'analysis%' OR step IN ('topics', 'relevance', 'promises', 'plain-summaries') THEN 1 ELSE 0 END) AS ai_lines
      FROM sync_log WHERE started_at >= date('now', '-3 days') GROUP BY run_id, trigger ORDER BY first DESC LIMIT 40""")
    table(rows, ["run_id", "trigger", "first", "last", "lines", "errors", "ai_lines"], ["Run", "Trigger", "First line", "Last line", "Lines", "Errors", "AI step lines"])
    # The two latest runs line by line, in order, with when each step started and finished: where a round stops.
    for r in q(args, "SELECT run_id FROM sync_log WHERE step NOT LIKE 'analysis%' GROUP BY run_id ORDER BY MAX(id) DESC LIMIT 2"):
        say(f"Run {r['run_id']}, every line in order:")
        say()
        rows = q(args, f"""SELECT id, step, status, requests, started_at, finished_at, substr(COALESCE(message, ''), 1, 160) AS message
          FROM sync_log WHERE run_id = '{r['run_id']}' ORDER BY id""")
        table(rows, ["id", "step", "status", "requests", "started_at", "finished_at", "message"], ["Id", "Step", "Status", "Requests", "Started", "Finished", "Message"])
    rows = q(args, """SELECT started_at, step, status, substr(COALESCE(message, ''), 1, 220) AS message FROM sync_log
      WHERE started_at >= date('now', '-3 days')
        AND (step LIKE 'analysis%' OR step IN ('topics', 'relevance', 'promises', 'plain-summaries', 'page-summaries') OR status = 'error')
      ORDER BY id DESC LIMIT 80""")
    table(rows, ["started_at", "step", "status", "message"], ["Started", "Step", "Status", "Message"])
    rows = q(args, """SELECT day, step, SUM(calls) AS calls, ROUND(SUM(cost_usd), 2) AS dollars FROM ai_usage
      WHERE day >= date('now', '-3 days') GROUP BY day, step ORDER BY day DESC, step""")
    table(rows, ["day", "step", "calls", "dollars"], ["Day", "Step", "Calls", "Cost ($)"])


def agency_sources(args):
    say("## 13. Government agency sources (read-only probe)")
    say()
    say("What each official source returns, to build the agency loaders on (docs/agencies.md). Reads only.")
    say()

    def show(label, text, n=1500):
        say(f"### {label}")
        say()
        say("```")
        say(str(text)[:n])
        say("```")
        say()

    def get(url, accept="application/json", timeout=60, method="GET", body=None, n=3_000_000):
        try:
            h = {"User-Agent": UA, "Accept": accept}
            if body is not None:
                h["Content-Type"] = "application/json"
            req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None, headers=h, method=method)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                if method == "HEAD":
                    return {k: v for k, v in r.headers.items() if k.lower() in ("etag", "last-modified", "content-length", "content-type")}
                return r.read(n).decode("utf-8", "replace")
        except Exception as e:  # noqa: BLE001
            return f"__FETCH_FAILED__ {type(e).__name__}: {str(e)[:200]}"

    def links(page, pat, k=60):
        return "\n".join([l for l in sorted(set(re.findall(r'href="([^"]+)"', page))) if re.search(pat, l, re.I)][:k])

    def get2(url, accept="*/*", n=400_000):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept})
            with urllib.request.urlopen(req, timeout=90) as r:
                return f"[{r.status} {r.headers.get('Content-Type')} len={r.headers.get('Content-Length')} etag={r.headers.get('ETag')} lm={r.headers.get('Last-Modified')}]\n" + r.read(n).decode("utf-8", "replace")
        except Exception as e:  # noqa: BLE001
            return f"__FETCH_FAILED__ {type(e).__name__}: {str(e)[:200]}"

    api = get2("https://data.opm.gov/get-data/api-access", accept="text/html", n=2_000_000)
    txt = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", re.sub(r"<script.*?</script>|<style.*?</style>", " ", api, flags=re.S)))
    i = txt.find("Getting started")
    show("OPM API access page from 'Getting started'", txt[i:i + 5000], 5000)
    B = "https://escs.opm.gov/escs-net/api/pbpub"
    show("PLUM get-current-agencies", get2(f"{B}/get-current-agencies", accept="application/json"), 1500)
    show("PLUM download-data", get2(f"{B}/download-data", accept="*/*", n=3000), 3000)
    page = get2("https://www.opm.gov/about-us/open-government/plum-reporting/plum-data/", accept="text/html", n=2_000_000)
    for name in ("escsReportingUrl", "downloadDataUrl", "agenciesUrl"):
        for m in re.finditer(name, page):
            show(f"PLUM script near {name}", page[max(0, m.start() - 200): m.start() + 1200], 1400)


def agency_measure(args):
    """Section 14: tools/load_agencies.py in measure mode (reads the sources and D1, writes nothing):
    the rows and row writes a load would make, and the storage it adds. AGENCY_PARTS picks parts."""
    say("## 14. Agencies: measure (writes nothing)")
    say()
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "pyarrow==22.0.0"], check=False)
    parts = os.environ.get("AGENCY_PARTS") or "agencies,leaders,money,money-sub,workforce,oversight,rules,laws"
    p = subprocess.Popen([sys.executable, str(Path(__file__).resolve().parent / "load_agencies.py"), "--mode", "measure", "--parts", parts, "--database", args.database],
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    say("```")
    for line in p.stdout:  # echoed to the job log as it runs, too
        sys.stderr.write(line)
        say(line.rstrip())
    say(f"(exit {p.wait()})")
    say("```")
    say()


def fec_get(path):
    """One FEC API call (FEC_API_KEY, else the FEC's shared DEMO_KEY). Read-only."""
    key = os.environ.get("FEC_API_KEY") or "DEMO_KEY"
    sep = "&" if "?" in path else "?"
    req = urllib.request.Request(f"https://api.open.fec.gov/v1{path}{sep}api_key={key}", headers={"User-Agent": UA})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < 3:
                time.sleep(20)
                continue
            return {"error": f"HTTP {e.code}"}
        except Exception as e:  # noqa: BLE001
            return {"error": str(e)[:200]}
    return {"error": "gave up"}


def fec_committees(args):
    """Section 16: what D1 holds for one official's campaign money (every cycle), and every committee the
    FEC ties to them, with what each raised in the current two-year period. FEC_OFFICIAL picks the official
    (default: the President). Read-only: nothing is written anywhere."""
    say("## 16. FEC committees for one official")
    say()
    # Campaign money over time (the history-funding step): how much is left, for everyone.
    cyc = datetime.date.today().year + (datetime.date.today().year % 2)
    fed = "(o.chamber IN ('us-house', 'us-senate') OR (o.chamber = 'us-executive' AND o.rank IN (1, 2)))"
    rows = q(args, f"""SELECT
        (SELECT COUNT(*) FROM officials o WHERE o.level = 'federal' AND o.active = 1 AND {fed}) AS officials,
        (SELECT COUNT(DISTINCT c.official_id) FROM funding_cycles c JOIN officials o ON o.id = c.official_id WHERE o.active = 1 AND {fed}) AS with_totals,
        (SELECT COUNT(*) FROM (SELECT DISTINCT c.official_id, c.cycle FROM funding_cycles c JOIN officials o ON o.id = c.official_id WHERE o.active = 1 AND {fed} AND c.cycle < {cyc})) AS periods,
        (SELECT COUNT(*) FROM (SELECT DISTINCT c.official_id, c.cycle FROM funding_cycles c JOIN officials o ON o.id = c.official_id WHERE o.active = 1 AND {fed} AND c.cycle < {cyc}
           AND NOT EXISTS (SELECT 1 FROM history_checks h WHERE h.key = 'fec-committees:' || c.official_id || ':' || c.cycle))) AS left_periods""")
    if rows:
        r = rows[0]
        say(f"Campaign money over time (history-funding): {r['with_totals'] or 0} of {r['officials'] or 0} current members of Congress, the President and the Vice President "
            f"have past FEC totals loaded; {r['periods'] or 0} past official-periods known, {r['left_periods'] or 0} still to read for committees "
            "(officials with no totals loaded yet aren't counted in either).")
        say()
    rows = q(args, "SELECT started_at, status, substr(COALESCE(message, ''), 1, 300) AS message FROM sync_log WHERE step = 'history-funding' ORDER BY id DESC LIMIT 3")
    table(rows, ["started_at", "status", "message"], ["Started", "Status", "Message"])
    oid = (os.environ.get("FEC_OFFICIAL") or "").strip()
    if oid and not re.fullmatch(r"[A-Za-z0-9:_-]+", oid):
        say("FEC_OFFICIAL isn't an official id.")
        return
    off = q(args, f"SELECT id, name, office, chamber, rank, term_start FROM officials WHERE id = '{oid}'" if oid else
            "SELECT id, name, office, chamber, rank, term_start FROM officials WHERE chamber = 'us-executive' AND rank = 1 AND active = 1")
    if not off:
        say("No such official in D1.")
        return
    o = off[0]
    say(f"Official: {o['name']} ({o['office']}, `{o['id']}`, term start {o.get('term_start')})")
    say()
    for title, sql in (
        ("fec_candidates", f"SELECT * FROM fec_candidates WHERE official_id = '{o['id']}'"),
        ("funding_totals (every cycle)", f"SELECT cycle, candidate_id, receipts, disbursements, cash_on_hand, pac, coverage_end, last_report, updated_at FROM funding_totals WHERE official_id = '{o['id']}' ORDER BY cycle DESC"),
        ("funding_progress (every cycle)", f"SELECT * FROM funding_progress WHERE official_id = '{o['id']}' ORDER BY cycle DESC"),
        ("money_filings (latest 10)", f"SELECT committee_id, period_start, period_end, report, raised, spent, filed FROM money_filings WHERE official_id = '{o['id']}' ORDER BY filed DESC LIMIT 10"),
        ("official_committees (every cycle; migration 0054)", f"SELECT cycle, committee_id, name, role, designation, committee_type, receipts, coverage_end, updated_at FROM official_committees WHERE official_id = '{o['id']}' ORDER BY cycle DESC, receipts DESC"),
    ):
        rows = q(args, sql)
        say(f"**{title}:** " + (json.dumps(rows) if rows else "none"))
        say()
    state = q(args, "SELECT value FROM sync_state WHERE key = 'executive_fec'")
    exec_ids = json.loads(state[0]["value"]).get(o["id"]) if state and state[0].get("value") else None
    say(f"**sync_state executive_fec for this official:** {json.dumps(exec_ids)}")
    say()
    fc = q(args, f"SELECT candidate_id FROM fec_candidates WHERE official_id = '{o['id']}'")
    cand_ids = [c for c in dict.fromkeys(([fc[0]["candidate_id"]] if fc and fc[0].get("candidate_id") else []) + list(exec_ids or [])) if c]
    if not cand_ids:
        say("No FEC candidate ID on record, so nothing to look up at the FEC.")
        return
    year = time.gmtime().tm_year
    cycle = year + (year % 2)
    say(f"Current two-year period: {cycle - 1}–{cycle}. FEC key: {'FEC_API_KEY' if os.environ.get('FEC_API_KEY') else 'DEMO_KEY (shared, slow)'}.")
    say()
    committees = {}
    for cid in cand_ids:
        c = fec_get(f"/candidate/{cid}/")
        r = (c.get("results") or [{}])[0]
        say(f"**Candidate {cid}:** {r.get('name')} · office {r.get('office_full')} · election years {r.get('election_years')} · cycles {r.get('cycles')}" + (f" · {c['error']}" if c.get("error") else ""))
        t = fec_get(f"/candidate/{cid}/totals/?cycle={cycle}&election_full=false")
        say(f"- /candidate/{cid}/totals/ for {cycle}: " + (json.dumps([{k: x.get(k) for k in ('cycle', 'receipts', 'disbursements', 'coverage_end_date', 'last_report_type_full')} for x in t.get('results') or []]) if t.get('results') else "none") + (f" {t['error']}" if t.get("error") else ""))
        for label, path in (("authorized (all cycles)", f"/candidate/{cid}/committees/?per_page=100&sort=-last_file_date"),
                            ("linked to the candidate", f"/committees/?candidate_id={cid}&per_page=100&sort=-last_file_date"),
                            ("sponsored (leadership PACs)", f"/committees/?sponsor_candidate_id={cid}&per_page=100&sort=-last_file_date")):
            d = fec_get(path)
            rows = d.get("results") or []
            say(f"- {label}: {len(rows)}" + (f" ({d['error']})" if d.get("error") else ""))
            for x in rows:
                committees.setdefault(x["committee_id"], {**{k: x.get(k) for k in ("committee_id", "name", "designation_full", "committee_type_full", "last_file_date", "cycles")}, "found_as": []})["found_as"].append(label)
        say()
    say(f"**Each committee, with what it reported raising in {cycle - 1}–{cycle}** (committee totals, this period):")
    say()
    say("| Committee | Designation | Type | Found as | Receipts this period | Coverage through |")
    say("|---|---|---|---|---|---|")
    for cm in committees.values():
        t = fec_get(f"/committee/{cm['committee_id']}/totals/?cycle={cycle}&per_page=5")
        r = (t.get("results") or [{}])[0]
        receipts = r.get("receipts")
        say(f"| {cm['name']} ({cm['committee_id']}) | {cm.get('designation_full')} | {cm.get('committee_type_full')} | {'; '.join(dict.fromkeys(cm['found_as']))} | "
            f"{'$' + format(round(receipts), ',') if isinstance(receipts, (int, float)) else (t.get('error') or 'none')} | {r.get('coverage_end_date') or ''} |")
    say()


def agency_rows(args):
    """Section 15: one agency page's D1 rows as JSON (read-only), to render the page with real data
    for screenshots. AGENCY_IDS picks the agencies (comma-separated slugs)."""
    ids = [i for i in (os.environ.get("AGENCY_IDS") or "forest-service,agriculture-department").split(",") if re.fullmatch(r"[a-z0-9-]+", i)]
    inn = ", ".join(f"'{i}'" for i in ids)
    say("## 15. Agency page rows (JSON)")
    say()
    queries = {
        "agencies": f"SELECT * FROM agencies WHERE id IN ({inn}) OR parent_id IN ({inn}) OR id IN (SELECT parent_id FROM agencies WHERE id IN ({inn}))",
        "agency_leaders": f"SELECT * FROM agency_leaders WHERE agency_id IN ({inn})",
        "officials": f"SELECT id, slug, name FROM officials WHERE id IN (SELECT official_id FROM agency_leaders WHERE agency_id IN ({inn}))",
        "votes": f"SELECT id, source_url, vote_date FROM votes WHERE id IN (SELECT vote_id FROM agency_leaders WHERE agency_id IN ({inn}))",
        "agency_money": f"SELECT * FROM agency_money WHERE agency_id IN ({inn})",
        "agency_money_parts": f"SELECT * FROM agency_money_parts WHERE agency_id IN ({inn})",
        "agency_recipients": f"SELECT * FROM agency_recipients WHERE agency_id IN ({inn})",
        "agency_workforce": f"SELECT * FROM agency_workforce WHERE agency_id IN ({inn})",
        "agency_reports": f"SELECT * FROM agency_reports WHERE agency_id IN ({inn})",
        "agency_rule_counts": f"SELECT * FROM agency_rule_counts WHERE agency_id IN ({inn})",
        "agency_rules": f"SELECT * FROM agency_rules WHERE agency_id IN ({inn})",
        "agency_bills": f"SELECT * FROM agency_bills WHERE agency_id IN ({inn})",
        "bill_list": f"SELECT bill_id, bill_number, title, final_result, final_chamber, last_final, last_vote, yea, nay FROM bill_list WHERE bill_id IN (SELECT bill_id FROM agency_bills WHERE agency_id IN ({inn}))",
    }
    for table, sql in queries.items():
        say(f"AGENCYROWS {table} " + json.dumps(q(args, sql)))
    say()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--database", default="pillory")
    ap.add_argument("--only", default="1,2,3,4,5,6,7,8,9,10,11,12,13")
    args = ap.parse_args()
    only = set(args.only.split(","))
    say("# Accuracy audit")
    say()
    say(f"Run {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime())}. Reads D1 and the sources; changes nothing.")
    say()
    for k, fn in (("1", hand_entered), ("2", matching), ("3", summaries), ("4", ai_content), ("5", freshness), ("6", coverage), ("7", sync_cost), ("8", tax_laws), ("9", company_xbrl), ("10", voice_votes), ("11", clerk_petitions), ("12", recent_runs), ("13", agency_sources), ("14", agency_measure), ("15", agency_rows), ("16", fec_committees)):
        if k in only:
            try:
                fn(args)
            except Exception as e:  # noqa: BLE001  (one section failing shouldn't hide the rest)
                say(f"> Section {k} failed: {type(e).__name__}: {str(e)[:300]}")
                say()
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a") as fh:
            fh.write("\n".join(OUT) + "\n")


if __name__ == "__main__":
    main()
