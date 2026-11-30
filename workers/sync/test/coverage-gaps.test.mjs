// node --import ./test/sql-stub.mjs --test test/coverage-gaps.test.mjs
// The completeness check (docs/data-sync.md, "Source health"; src/coverage/gaps.js, migration 0057):
// every official's facts that exist at the source but aren't on the site, the same rules for
// everyone; written only when changed, fixed gaps removed; admin only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { syncCoverageGaps, findGaps, gapsEmail, groupOf, staleStep, networthGaps, requestGaps, tradeGaps, STALE_DAYS } from "../src/coverage/gaps.js";
import { stepDue } from "../src/cadence.js";
import { missingSection } from "../../../functions/_lib/health-pages.js";

const MIG = new URL("../migrations/", import.meta.url);
const cycle = ((y) => (y % 2 ? y + 1 : y))(new Date().getUTCFullYear());
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

function d1(sqlite) {
  const reads = [];
  const wrap = (sql, binds = []) => {
    const st = sqlite.prepare(sql);
    return { bind: (...b) => wrap(sql, b), all: async () => (reads.push(sql), { results: st.all(...binds), meta: {} }), first: async () => (reads.push(sql), st.get(...binds) ?? null), run: async () => ({ meta: { changes: Number(st.run(...binds).changes) } }), _run: () => st.run(...binds), sql };
  };
  const db = { reads, writes: 0, prepare: (sql) => wrap(sql), batch: async (stmts) => stmts.map((s) => (db.writes += 1, s._run())) };
  return db;
}

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIG).filter((f) => f.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(f, MIG), "utf8"));
  const off = sqlite.prepare("INSERT INTO officials (id, slug, name, office, level, chamber, body, state, rank, source_url, last_verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'https://example.org', '2026-11-01')");
  off.run("p", "pres", "[President]", "President", "federal", "us-executive", "us-executive", null, 1);
  off.run("v", "vp", "[Vice President]", "Vice President", "federal", "us-executive", "us-executive", null, 2);
  off.run("c", "sec", "[Secretary]", "Secretary", "federal", "us-executive", "us-executive", null, 3);
  off.run("s", "sen", "[Senator]", "U.S. Senator", "federal", "us-senate", "us-senate", "CA", null);
  off.run("h", "rep", "[Representative]", "U.S. Representative", "federal", "us-house", "us-house", "CA", null);
  off.run("g", "gov", "[Governor]", "Governor", "state", "ca-executive", "ca-executive", "CA", 1);
  off.run("a", "asm", "[Assemblymember]", "Assemblymember", "state", "ca-assembly", "state-legislature", "CA", null);
  const fec = sqlite.prepare("INSERT INTO fec_candidates (official_id, candidate_id, committee_id, source_url) VALUES (?, ?, ?, 'https://www.fec.gov/')");
  fec.run("p", "P1", "C1");
  fec.run("v", "P2", "C2");
  fec.run("s", "S1", "C3");
  fec.run("h", "H1", "C4");
  const prog = sqlite.prepare("INSERT INTO funding_progress (official_id, cycle, done_at, committees_at) VALUES (?, ?, '2026-11-05', ?)");
  prog.run("p", cycle, "2026-11-20");
  prog.run("v", cycle, null); // never read for committees
  prog.run("s", cycle, "2026-11-20");
  prog.run("h", cycle, "2026-11-20");
  // The senator's leadership PAC has receipts, but every dollar came from their campaign: no money line.
  const com = sqlite.prepare("INSERT INTO official_committees (official_id, cycle, committee_id, name, role, receipts, transfers_own, coverage_end, source_url) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-09-30', 'https://www.fec.gov/data/committee/X/')");
  com.run("s", cycle, "C9", "[Leadership PAC]", "leadership", 1000, 1000);
  com.run("p", cycle, "C1", "[Campaign]", "campaign", 5000, 0); // a money line: no gap
  com.run("h", cycle, "C8", "[Joint committee]", "joint", 900, 0); // joint: never added in, so no gap
  // California: the Assemblymember's committee reported contributions, but there's no total.
  sqlite.prepare("INSERT INTO state_campaign_committees (official_id, filer_id, name, source_url) VALUES ('a', '111', '[Assembly committee]', 'https://cal-access.sos.ca.gov/')").run();
  sqlite.prepare("INSERT INTO state_campaign_committees (official_id, filer_id, name, source_url) VALUES ('g', '222', '[Governor committee]', 'https://cal-access.sos.ca.gov/')").run();
  const tot = sqlite.prepare("INSERT INTO state_campaign_totals (filer_id, period_start, period_end, contributions, source_url) VALUES (?, ?, ?, ?, 'https://cal-access.sos.ca.gov/PDFGen/1')");
  tot.run("111", `${cycle - 1}-01-01`, `${cycle - 1}-06-30`, 25000);
  tot.run("222", `${cycle - 1}-01-01`, `${cycle - 1}-06-30`, 90000);
  sqlite.prepare("INSERT INTO state_money_cycles (official_id, cycle, raised, statements, source_url) VALUES ('g', ?, 90000, 1, 'https://cal-access.sos.ca.gov/')").run(`${cycle - 1}-${cycle}`);
  // Net worth: the senator's 2025 report is listed but scanned; 2024 was read. The Secretary's newest was read.
  const nw = sqlite.prepare("INSERT INTO networth_reports (id, official_id, source, kind, year, filed_on, status, reason, report_url) VALUES (?, ?, ?, 'annual', ?, ?, ?, ?, 'https://efdsearch.senate.gov/x')");
  nw.run("senate:a", "s", "senate", 2024, "2025-05-15", "read", null);
  nw.run("senate:b", "s", "senate", 2025, "2026-05-15", "scan", null);
  nw.run("senate:old", "s", "senate", 2019, "2020-05-15", "paper", null); // older than the latest read: not missing
  nw.run("oge:c", "c", "oge", 2025, "2026-05-15", "read", null);
  // Trades: the President's scanned 278-Ts: one waiting, one held, one with rows held, one fully read.
  const tr = sqlite.prepare("INSERT INTO trade_reports (id, chamber, official_id, filer_name, filed_on, report_url, source_url, rows_total, unread_rows) VALUES (?, 'us-executive', 'p', '[President]', ?, 'https://extapps2.oge.gov/x.pdf', 'https://extapps2.oge.gov/', ?, ?)");
  const sc = sqlite.prepare("INSERT INTO trade_scans (report_id, status, text_rows, queued_at) VALUES (?, ?, ?, '2026-10-01')");
  tr.run("oge:1", "2026-09-01", null, null);
  sc.run("oge:1", "pending", 40);
  tr.run("oge:2", "2026-08-01", null, null);
  sc.run("oge:2", "disagree", 12);
  tr.run("oge:3", "2026-07-01", 30, "[4,5,6]");
  sc.run("oge:3", "agreed", 30);
  tr.run("oge:4", "2026-06-01", 20, "[]");
  sc.run("oge:4", "approved", 20);
  // Steps: house-votes ran ok yesterday; nominations failed for 10 days; history-votes is complete; federal-funding partial.
  const log = sqlite.prepare("INSERT INTO sync_log (run_id, trigger, step, status, message, started_at, finished_at) VALUES ('r', 'cron', ?, ?, ?, ?, ?)");
  log.run("house-votes", "ok", "12 votes", daysAgo(1), daysAgo(1));
  log.run("nominations", "ok", "3 nominations", daysAgo(12), daysAgo(12));
  log.run("nominations", "error", "Congress.gov 500", daysAgo(1), daysAgo(1));
  log.run("history-votes", "ok", "done", daysAgo(40), daysAgo(40));
  log.run("history-votes", "skipped", "complete: fully loaded on 2026-10-20; checked again next January", daysAgo(1), daysAgo(1));
  log.run("federal-funding", "partial", "No FEC_API_KEY set: FEC lookups share the Congress.gov key. 3 member-period(s) read; fec daily limit (3000) reached", daysAgo(1), daysAgo(1));
  log.run("source-health", "error", "not a data step", daysAgo(1), daysAgo(1));
  return sqlite;
}

const STEPS = ["house-votes", "nominations", "history-votes", "federal-funding", "never-ran", "source-health", "coverage-gaps"];

test("every fact checked by the same rules: money, net worth, trades and steps", async () => {
  const sqlite = fixture();
  const gaps = await findGaps(d1(sqlite), { steps: STEPS, cycle });
  const keys = gaps.map((g) => `${g.fact}:${g.official_id}:${g.item}`).sort();
  assert.deepEqual(keys, [
    `money:a:cal-access:111`,
    `money:s:fec:C9`,
    `money:v:fec-committees:${cycle}`,
    "networth:s:senate:b",
    "step::federal-funding",
    "step::nominations",
    "trades:p:oge:1",
    "trades:p:oge:2",
    "trades:p:oge:3",
  ].sort());
  const by = Object.fromEntries(gaps.map((g) => [`${g.fact}:${g.official_id}:${g.item}`, g]));
  // Why: the step's last message, or the record's status.
  assert.match(by[`money:v:fec-committees:${cycle}`].why, /^federal-funding, partial: No FEC_API_KEY set/);
  assert.match(by["money:a:cal-access:111"].missing, /reported \$25,000 in contributions/);
  assert.match(by["networth:s:senate:b"].missing, /^Annual report for 2025 not read; latest read: 2024/);
  assert.equal(by["trades:p:oge:1"].count, 40, "the report's rows");
  assert.equal(by["trades:p:oge:3"].count, 3, "the rows held");
  assert.match(by["trades:p:oge:2"].why, /Held for a person/);
  assert.match(by["step::nominations"].why, /^error: Congress\.gov 500/);
  assert.match(by["step::nominations"].missing, /No "ok" since/);
  for (const g of gaps) assert.ok(g.source_url === null || /^https?:\/\//.test(g.source_url), g.item);
});

test("written only when changed, fixed gaps removed, listing order executive → Congress → California", async () => {
  const sqlite = fixture();
  const db = d1(sqlite);
  const env = {};
  const r1 = await syncCoverageGaps(env, db, null, { steps: STEPS });
  assert.equal(r1.status, "ok");
  assert.match(r1.message, /^9 missing \(3 campaign money, 1 net worth, 3 stock trades, 2 sync steps\); 9 new, 0 changed, 0 fixed; Campaign money: \d+ of \d+ officials loaded; Net worth: \d+ of \d+ officials with a report read; Being read: \d+ scanned reports; not sent: the ALERT_EMAIL binding/);
  // The public counts, stored for /about/data-status/: counts only, never a name.
  const stored = JSON.parse(sqlite.prepare("SELECT value FROM sync_state WHERE key = 'coverage_counts'").get().value);
  assert.deepEqual(Object.keys(stored).sort(), ["as_of", "money", "networth", "reading"]);
  assert.doesNotMatch(JSON.stringify(stored), /\[President\]|\[Senator\]|bioguide/);
  const order = sqlite.prepare("SELECT name, grp FROM coverage_gaps ORDER BY grp, name, fact, item").all();
  assert.deepEqual([...new Set(order.map((r) => r.name))], ["[President]", "[Vice President]", "[Senator]", "[Assemblymember]", "federal-funding", "nominations"]);
  // A second run with nothing changed writes nothing.
  db.writes = 0;
  const r2 = await syncCoverageGaps(env, db, null, { steps: STEPS });
  assert.match(r2.message, /0 new, 0 changed, 0 fixed/);
  assert.equal(db.writes, 0, "no row written");
  // Fixed: the Vice President's committees are read; the held report is settled. Those rows go (prune).
  sqlite.prepare("UPDATE funding_progress SET committees_at = '2026-11-29' WHERE official_id = 'v'").run();
  sqlite.prepare("UPDATE trade_scans SET status = 'approved' WHERE report_id = 'oge:2'").run();
  const r3 = await syncCoverageGaps(env, db, null, { steps: STEPS });
  assert.match(r3.message, /^7 missing .*0 new, 0 changed, 2 fixed/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM coverage_gaps").get().n, 7);
  // Never a delete-and-reinsert of the whole table.
  const src = readFileSync(new URL("../src/coverage/gaps.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /DELETE FROM coverage_gaps/);
  assert.match(src, /syncScope\(db, \{ table: "coverage_gaps", scope: \{\}/);
});

test("read-only on the sources, and never counts the big tables", async () => {
  const sqlite = fixture();
  const db = d1(sqlite);
  await syncCoverageGaps({}, db, null, { steps: STEPS });
  const sql = db.reads.join("\n");
  assert.doesNotMatch(sql, /\b(votes|vote_positions|state_positions|bills|bill_list)\b/, "never the big tables");
  // Counts only over the small tables, for the public coverage lines.
  for (const q of db.reads.filter((x) => /COUNT\(/i.test(x))) assert.match(q, /FROM (officials|networth_reports|trade_scans|funding_progress)\b/, q);
  // sync_log is read by step, through its index (migration 0057).
  assert.match(readFileSync(new URL("../migrations/0057_coverage_gaps.sql", import.meta.url), "utf8"), /CREATE INDEX IF NOT EXISTS sync_log_step ON sync_log \(step, finished_at\)/);
  const plan = sqlite.prepare("EXPLAIN QUERY PLAN SELECT status, message, finished_at FROM sync_log WHERE step = ? ORDER BY finished_at DESC LIMIT 1").all("x");
  assert.match(JSON.stringify(plan), /sync_log_step/);
  // Only coverage_gaps is written.
  const src = readFileSync(new URL("../src/coverage/gaps.js", import.meta.url), "utf8");
  assert.deepEqual([...new Set([...src.matchAll(/(?:INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/g)].map((m) => m[1]))], []);
});

test("the email: counts first, then the start of the list, only when anything is missing", async () => {
  assert.equal(gapsEmail([]), null);
  const gaps = [
    { fact: "money", grp: 3, name: "[Senator]", missing: "x" },
    { fact: "step", grp: 9, name: "nominations", missing: "No \"ok\" since 2026-11-01" },
    { fact: "money", grp: 0, name: "[President]", missing: "y" },
  ];
  const m = gapsEmail(gaps, "https://thepillory.co", "2026-11-30");
  assert.equal(m.subject, "ThePillory: 3 items missing from the site (2026-11-30)");
  assert.match(m.body, /Campaign money: 2\nSync steps: 1\n\n- \[President\] \(Campaign money\): y\n- \[Senator\]/);
  assert.match(m.body, /https:\/\/thepillory\.co\/admin\/health\/#missing/);
  // Sent through the alert binding, once a week (the step's cadence).
  const sent = [];
  const env = { ALERT_EMAIL: { send: async (msg) => sent.push(msg) }, ALERT_TO: "alerts@example.org" };
  const sqlite = fixture();
  const r = await syncCoverageGaps(env, d1(sqlite), null, { steps: STEPS }).catch((err) => ({ message: String(err) }));
  // cloudflare:email isn't available under Node: the step reports it rather than failing.
  assert.match(r.message, /sent to alerts@example\.org|email failed/);
  assert.equal(stepDue("coverage-gaps", "2026-11-30", { done: "2026-11-27" }).run, false, "weekly");
  assert.equal(stepDue("coverage-gaps", "2026-12-04", { done: "2026-11-27" }).run, true);
});

test("the pure rules", () => {
  assert.equal(groupOf({ chamber: "us-executive", rank: 1 }, "p"), 0);
  assert.equal(groupOf({ chamber: "us-executive", rank: 2 }, "v"), 1);
  assert.equal(groupOf({ chamber: "us-executive", rank: 7 }, "c"), 2);
  assert.equal(groupOf({ chamber: "us-house" }, "h"), 3);
  assert.equal(groupOf({ chamber: "ca-assembly" }, "a"), 4);
  assert.equal(groupOf(null, "justice:x"), 5);
  assert.equal(groupOf(null, ""), 9);
  assert.equal(STALE_DAYS, 8);
  const now = "2026-11-30";
  assert.equal(staleStep("2026-11-22T00:00:00Z", { status: "error" }, now), true, "8 days");
  assert.equal(staleStep("2026-11-23T00:00:00Z", { status: "error" }, now), false, "7 days");
  assert.equal(staleStep(null, { status: "skipped", message: "FEC_API_KEY is not set" }, now), true, "a key not set is missing something");
  assert.equal(staleStep(null, { status: "skipped", message: "not due: runs weekly; last finished 2026-11-20" }, now), false);
  assert.equal(staleStep(null, { status: "skipped", message: "every member's funding is up to date" }, now), false);
  assert.equal(staleStep(null, null, now), false, "never ran: nothing to say yet");
  // Net worth: one row per official, the newest unread annual report newer than the latest read.
  const reports = [
    { id: "a", official_id: "x", kind: "annual", year: 2023, status: "paper" },
    { id: "b", official_id: "x", kind: "annual", year: 2024, status: "scan" },
    { id: "c", official_id: "y", kind: "annual", year: 2024, status: "read" },
    { id: "d", official_id: "x", kind: "nominee", year: 2025, status: "request", filed_on: "2025-01-10", report_url: "https://extapps2.oge.gov/201/request/d" },
  ];
  const nw = networthGaps(reports);
  assert.equal(nw.length, 1);
  assert.equal(nw[0].item, "b");
  assert.match(nw[0].missing, /2024 not read \(2 years newer than the latest read\); none read yet/);
  // Every report OGE releases only on request is its own line, with what to request and OGE's link.
  const req = requestGaps(reports);
  assert.deepEqual(req.map((g) => g.item), ["request:d"]);
  assert.match(req[0].missing, /^Nominee report, filed 2025-01-10: released by OGE only on request\. File OGE Form 201 for it at the link, then upload the copy on \/admin\/review\/networth\//);
  assert.equal(req[0].why, "Released only on request (OGE Form 201)");
  assert.equal(req[0].source_url, "https://extapps2.oge.gov/201/request/d");
  assert.deepEqual(tradeGaps([{ report_id: "r", official_id: "p", status: "agreed", unread_rows: "[]" }]), [], "fully read: nothing missing");
});

test("admin only: shown on /admin/health/ under \"Missing from the site\", never on a public page", () => {
  const html = missingSection([
    { fact: "money", official_id: "p", item: "x", name: "[President]", grp: 0, missing: "FEC committees not read for 2025–2026", why: "federal-funding, partial: …", since: "2026-11-20", count: null, source_url: "https://www.fec.gov/" },
    { fact: "step", official_id: "", item: "nominations", name: "nominations", grp: 9, missing: "No \"ok\" since 2026-11-01", why: "error: …", since: "2026-11-01", count: null, source_url: null },
  ]);
  assert.match(html, /<section class="card stack-sm" id="missing">\s*<h2 class="h3">Missing from the site<\/h2>\s*<p class="small">1 campaign money · 1 sync steps<\/p>/, "counts first");
  assert.ok(html.indexOf("[President]") < html.indexOf("nominations"), "then the list, in order");
  assert.match(missingSection([]), /Nothing missing/);
  assert.match(missingSection(null), /hasn't run yet/);
  const admin = readFileSync(new URL("../../../functions/admin/[[path]].js", import.meta.url), "utf8");
  assert.match(admin, /coverageGaps\(env\.DB\)/);
  // No public page reads the table.
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(new URL(`${e.name}/`, dir)) : [new URL(e.name, dir)]));
  const users = walk(new URL("../../../functions/", import.meta.url)).filter((f) => /\.js$/.test(f.pathname) && /coverage_gaps|coverageGaps|missingSection/.test(readFileSync(f, "utf8")));
  assert.deepEqual(users.map((f) => f.pathname.replace(/.*\/functions\//, "")).sort(), ["_lib/health-pages.js", "admin/[[path]].js"]);
});

test("the step is in the sync, after the money and disclosure steps", () => {
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const at = (name) => src.indexOf(`["${name}",`);
  assert.ok(at("coverage-gaps") > 0);
  for (const before of ["federal-funding", "executive-funding", "lobbying-contributions", "federal-lobbying", "scanned-trades"]) assert.ok(at(before) < at("coverage-gaps"), before);
  assert.ok(at("coverage-gaps") < at("page-summaries"));
  assert.match(readFileSync(new URL("../src/db.js", import.meta.url), "utf8"), /\["0057_coverage_gaps\.sql", init0057\]/);
});
