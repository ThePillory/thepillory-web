// The completeness check: every official's facts that exist at the source but aren't on the site
// (docs/data-sync.md, "Source health"; migration 0057). The sync's coverage-gaps step, weekly, after
// the money and disclosure steps. The same rules for everyone:
//
//   money     an FEC or Cal-Access committee tied to the official (official_committees,
//             state_campaign_committees) with receipts in the period, but no money line on their
//             page; or a federal official never read for committees (funding_progress.committees_at).
//   networth  an annual report listed for the official (House Clerk, Senate eFD, OGE 278e) newer
//             than the latest one read.
//   trades    scanned 278-T reports waiting to be read, held for a person, or with rows held,
//             with their row counts.
//   step      any data step with no "ok" in sync_log for 8+ days (and not simply up to date),
//             with its last message.
//
// Read-only on the sources: it reads what the other steps stored, with indexed queries on small
// tables, never counting the big ones (votes, vote_positions, state_positions, bills, bill_list).
// Writes coverage_gaps through syncScope(): only changed rows, fixed gaps removed. Admin only:
// /admin/health/ ("Missing from the site") and one email a week to ALERT_TO when anything is missing.
import { syncScope } from "../db.js";
import { raisedParts, COUNTED_ROLES } from "../funding/committees.js";
import { currentCycle } from "../funding/fec.js";
import { mimeMessage } from "../health/check.js";
import { redact } from "../util.js";
import { FACTS, FACT_LABELS, gapCounts } from "./labels.js";

export { FACTS, FACT_LABELS, gapCounts };

export const STALE_DAYS = 8;

// Steps that only check, copy or summarize what the data steps stored: not checked here.
const NOT_DATA = new Set(["page-summaries", "source-health", "archive-sources", "source-copies", "usage-check", "coverage-gaps"]);
// A skip that means "nothing to do": the step is current, not missing anything.
const UP_TO_DATE = /up to date|not due|^complete|already|nothing changed|nothing new|unchanged|in the last \d+ hours/i;

const missingTable = (err) => /no such table|no such column/i.test(String(err && err.message));
const today = () => new Date().toISOString().slice(0, 10);
const dollars = (n) => `$${Math.round(Number(n) || 0).toLocaleString("en-US")}`;
const span = (cycle) => `${cycle - 1}–${cycle}`;
const http = (u) => (/^https?:\/\//.test(u || "") ? u : null);
const day = (s) => (s ? String(s).slice(0, 10) : null);

async function all(db, sql, ...args) {
  try {
    return (await db.prepare(sql).bind(...args).all()).results;
  } catch (err) {
    if (missingTable(err)) return [];
    throw err;
  }
}

/**
 * The listing order: the President, Vice President and Cabinet first, then Congress, then California
 * (o: officials row, or null).
 */
export function groupOf(o, officialId = "") {
  if (!officialId) return 9;
  if (/^justice:/.test(officialId)) return 5;
  if (!o) return 6;
  if (o.chamber === "us-executive") return o.rank === 1 ? 0 : o.rank === 2 ? 1 : 2;
  if (o.chamber === "us-house" || o.chamber === "us-senate") return 3;
  if (/^ca-/.test(o.chamber || "")) return 4;
  return 6;
}

/** Whether a step's latest run means it's missing something: no "ok" in STALE_DAYS days, and not just current. */
export function staleStep(lastOk, last, now = today()) {
  if (!last) return false; // never ran in this database: nothing to say yet
  if (last.status === "skipped" && UP_TO_DATE.test(String(last.message || ""))) return false;
  if (!lastOk) return true;
  return (Date.parse(`${now}T00:00:00Z`) - Date.parse(`${day(lastOk)}T00:00:00Z`)) / 86400000 >= STALE_DAYS;
}

const NETWORTH_WHY = {
  scan: "Scanned report: not read yet, or read by AI and waiting for a person's check",
  paper: "Filed on paper: a link only",
  unreadable: "Couldn't be read in full: a link only",
  request: "Released only on request",
};

/** One gap row per official from their annual reports: the newest listed one newer than the latest read. */
export function networthGaps(reports) {
  const by = new Map();
  for (const r of reports || []) (by.get(r.official_id) || by.set(r.official_id, []).get(r.official_id)).push(r);
  const out = [];
  for (const [id, list] of by) {
    const annual = list.filter((r) => r.kind === "annual");
    const read = Math.max(0, ...annual.filter((r) => r.status === "read").map((r) => Number(r.year) || 0));
    const newer = annual.filter((r) => r.status !== "read" && Number(r.year) > read).sort((a, b) => b.year - a.year || String(b.filed_on || "").localeCompare(String(a.filed_on || "")));
    if (!newer.length) continue;
    const r = newer[0];
    const years = [...new Set(newer.map((x) => x.year))];
    out.push({
      fact: "networth",
      official_id: id,
      item: r.id,
      missing: `Annual report for ${r.year} not read${years.length > 1 ? ` (${years.length} years newer than the latest read)` : ""}${read ? `; latest read: ${read}` : "; none read yet"}`,
      why: r.reason || NETWORTH_WHY[r.status] || r.status,
      since: day(r.filed_on) || null,
      count: null,
      source_url: http(r.report_url),
    });
  }
  return out;
}

/** Scanned 278-T reports waiting to be read, held for a person, or published with rows held. */
export function tradeGaps(scans) {
  const out = [];
  for (const s of scans || []) {
    let held = 0;
    try {
      held = (JSON.parse(s.unread_rows || "[]") || []).length;
    } catch (_) {}
    const rows = s.rows_total != null ? Number(s.rows_total) : Number(s.text_rows) || null;
    let missing;
    let why;
    if (s.status === "pending") {
      missing = `278-T report filed ${day(s.filed_on) || "on an unknown date"}: not read yet`;
      why = "Waiting to be read (scanned-trades)";
    } else if (s.status === "disagree") {
      missing = `278-T report filed ${day(s.filed_on) || "on an unknown date"}: nothing published`;
      why = "Held for a person (/admin/review/trades/)";
    } else if (held > 0) {
      missing = `278-T report filed ${day(s.filed_on) || "on an unknown date"}: ${held}${rows ? ` of ${rows}` : ""} rows not published`;
      why = "Rows that couldn't be read with confidence: see the report";
    } else continue;
    out.push({ fact: "trades", official_id: s.official_id, item: s.report_id, missing, why, since: day(s.queued_at) || day(s.filed_on), count: s.status === "pending" || s.status === "disagree" ? rows : held, source_url: http(s.report_url) || http(s.source_url) });
  }
  return out;
}

/** Federal money: committees with receipts but no money line (raisedParts' total), and officials never read for committees. */
export function federalMoneyGaps(officials, cycle, why) {
  const out = [];
  for (const o of officials) {
    if (!o.candidate_id) continue;
    if (!o.committees_at) {
      out.push({ fact: "money", official_id: o.id, item: `fec-committees:${cycle}`, missing: `FEC committees not read for ${span(cycle)}`, why, since: day(o.done_at) || null, count: null, source_url: http(`https://www.fec.gov/data/candidate/${o.candidate_id}/?cycle=${cycle}`) });
      continue;
    }
    const counted = (o.committees || []).filter((c) => COUNTED_ROLES.has(c.role) && Number(c.receipts) > 0);
    if (!counted.length) continue;
    if (raisedParts(o.receipts, o.committees).total > 0) continue;
    const c = counted.sort((a, b) => b.receipts - a.receipts)[0];
    out.push({ fact: "money", official_id: o.id, item: `fec:${c.committee_id}`, missing: `${c.name || c.committee_id} reported ${dollars(c.receipts)} in ${span(cycle)}; no money line on the page`, why, since: day(c.coverage_end) || null, count: null, source_url: http(c.source_url) });
  }
  return out;
}

/** California money: a controlled committee with contributions in the period, but no raised total for the official. */
export function californiaMoneyGaps(rows, cycle) {
  const by = new Map();
  for (const r of rows || []) {
    if (!(Number(r.contributions) > 0)) continue;
    const cur = by.get(r.official_id);
    if (!cur || Number(r.contributions) > Number(cur.contributions)) by.set(r.official_id, r);
  }
  const out = [];
  for (const [id, r] of by) {
    if (Number(r.raised) > 0) continue;
    out.push({ fact: "money", official_id: id, item: `cal-access:${r.filer_id}`, missing: `${r.name || `Cal-Access filer ${r.filer_id}`} reported ${dollars(r.contributions)} in contributions in ${span(cycle)}; no money line on the page`, why: r.raised == null ? "No 2025–2026 total in data/ca-campaign.json (the \"Refresh California campaign data\" workflow)" : "The official's total for the period is $0", since: day(r.period_end), count: null, source_url: http(r.source_url) });
  }
  return out;
}

async function stepGaps(db, steps) {
  const out = [];
  for (const step of steps.filter((s) => !NOT_DATA.has(s))) {
    const [last] = await all(db, "SELECT status, message, finished_at FROM sync_log WHERE step = ? ORDER BY finished_at DESC LIMIT 1", step);
    const [ok] = await all(db, "SELECT finished_at FROM sync_log WHERE step = ? AND status = 'ok' ORDER BY finished_at DESC LIMIT 1", step);
    if (!staleStep(ok && ok.finished_at, last)) continue;
    out.push({ fact: "step", official_id: "", item: step, name: step, missing: ok ? `No "ok" since ${day(ok.finished_at)}` : `No "ok" on record`, why: `${last.status}: ${String(last.message || "").slice(0, 400)}`, since: day(ok && ok.finished_at) || null, count: null, source_url: null });
  }
  return out;
}

async function lastMessage(db, step) {
  const [r] = await all(db, "SELECT status, message FROM sync_log WHERE step = ? ORDER BY finished_at DESC LIMIT 1", step);
  return r ? `${step}, ${r.status}: ${String(r.message || "").slice(0, 300)}` : `${step} hasn't run yet`;
}

/** Every gap, before names, order and since are filled in. */
export async function findGaps(db, { steps = [], cycle = currentCycle() } = {}) {
  const gaps = [];
  // Federal: members of Congress, the President and the Vice President (the funding step's own list).
  const fed = await all(
    db,
    `SELECT o.id, f.candidate_id, p.done_at, p.committees_at, t.receipts
     FROM officials o
     LEFT JOIN fec_candidates f ON f.official_id = o.id
     LEFT JOIN funding_progress p ON p.official_id = o.id AND p.cycle = ?
     LEFT JOIN funding_totals t ON t.official_id = o.id AND t.cycle = ?
     WHERE o.level = 'federal' AND o.active = 1
       AND (o.chamber IN ('us-house', 'us-senate') OR (o.chamber = 'us-executive' AND o.rank IN (1, 2)))`,
    cycle,
    cycle
  );
  const committees = await all(db, "SELECT official_id, committee_id, name, role, receipts, transfers_own, transfers_own_campaign, coverage_end, source_url FROM official_committees WHERE cycle = ?", cycle);
  const byOfficial = committees.reduce((m, c) => ((m[c.official_id] ||= []).push(c), m), {});
  const fedWhy = await lastMessage(db, "federal-funding");
  gaps.push(...federalMoneyGaps(fed.map((o) => ({ ...o, committees: byOfficial[o.id] || [] })), cycle, fedWhy));
  // California: every controlled committee's statements in the period, beside the official's total.
  gaps.push(
    ...californiaMoneyGaps(
      await all(
        db,
        `SELECT c.official_id, c.filer_id, c.name, t.contributions, t.period_end, t.source_url, m.raised
         FROM state_campaign_committees c
         JOIN officials o ON o.id = c.official_id AND o.active = 1
         JOIN state_campaign_totals t ON t.filer_id = c.filer_id AND t.period_end >= ?
         LEFT JOIN state_money_cycles m ON m.official_id = c.official_id AND m.cycle = ?`,
        `${cycle - 1}-01-01`,
        `${cycle - 1}-${cycle}`
      ),
      cycle
    )
  );
  // Net worth: annual reports (networth_reports is one row per report, a few thousand).
  gaps.push(
    ...networthGaps(
      await all(
        db,
        `SELECT r.id, r.official_id, r.kind, r.year, r.status, r.reason, r.filed_on, r.report_url FROM networth_reports r
         LEFT JOIN officials o ON o.id = r.official_id
         WHERE r.kind = 'annual' AND (o.active = 1 OR r.official_id LIKE 'justice:%')`
      )
    )
  );
  // Trades: the scanned 278-T queue (trade_scans_status index).
  gaps.push(
    ...tradeGaps(
      await all(
        db,
        `SELECT s.report_id, s.status, s.text_rows, s.queued_at, r.official_id, r.filed_on, r.report_url, r.source_url, r.rows_total, r.unread_rows
         FROM trade_scans s JOIN trade_reports r ON r.id = s.report_id
         WHERE r.official_id IS NOT NULL AND (s.status IN ('pending', 'disagree') OR (s.status IN ('agreed', 'approved') AND r.unread_rows IS NOT NULL AND r.unread_rows <> '[]'))`
      )
    )
  );
  gaps.push(...(await stepGaps(db, steps)));
  return gaps;
}

/** Names, listing order and since (kept from the first week a gap was seen when the record doesn't say). */
export async function finishGaps(db, gaps, now = today()) {
  const ids = [...new Set(gaps.map((g) => g.official_id).filter((id) => id && !/^justice:/.test(id)))];
  const officials = new Map();
  for (let i = 0; i < ids.length; i += 80) {
    const part = ids.slice(i, i + 80);
    for (const o of await all(db, `SELECT id, name, chamber, rank FROM officials WHERE id IN (${part.map(() => "?").join(",")})`, ...part)) officials.set(o.id, o);
  }
  const seen = new Map((await all(db, "SELECT fact, official_id, item, since FROM coverage_gaps")).map((r) => [`${r.fact}|${r.official_id}|${r.item}`, r.since]));
  const justice = (id) => id.replace(/^justice:/, "").split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return gaps.map((g) => {
    const o = officials.get(g.official_id) || null;
    return {
      ...g,
      name: g.name || (o && o.name) || (/^justice:/.test(g.official_id) ? `Justice ${justice(g.official_id)}` : g.official_id),
      grp: groupOf(o, g.official_id),
      since: g.since || seen.get(`${g.fact}|${g.official_id}|${g.item}`) || now,
    };
  });
}

/** The weekly email's text when anything is missing (counts first, then the list's start), or null. */
export function gapsEmail(gaps, siteUrl = "https://thepillory.co", date = today()) {
  if (!gaps.length) return null;
  const c = gapCounts(gaps);
  const lines = FACTS.filter((f) => c[f]).map((f) => `${FACT_LABELS[f]}: ${c[f]}`);
  const sorted = [...gaps].sort((a, b) => a.grp - b.grp || String(a.name).localeCompare(String(b.name)));
  const first = sorted.slice(0, 15).map((g) => `- ${g.name} (${FACT_LABELS[g.fact]}): ${g.missing}`);
  return {
    subject: `ThePillory: ${c.total} item${c.total === 1 ? "" : "s"} missing from the site (${date})`,
    body: [
      `The weekly completeness check found facts that exist at the source but aren't on the site.`,
      "",
      ...lines,
      "",
      ...first,
      sorted.length > first.length ? `…and ${sorted.length - first.length} more.` : "",
      "",
      `The full list: ${siteUrl.replace(/\/$/, "")}/admin/health/#missing`,
    ].filter((l, i, a) => l !== "" || a[i - 1] !== "").join("\n"),
  };
}

async function inBatches(db, stmts, size = 50) {
  for (let i = 0; i < stmts.length; i += size) await db.batch(stmts.slice(i, i + size));
}

const COLS = ["name", "grp", "missing", "why", "since", "count", "source_url"];

export async function syncCoverageGaps(env, db, budget, { steps = [] } = {}) {
  if (!(await all(db, "SELECT 1 AS x FROM sqlite_master WHERE name = 'coverage_gaps'")).length) return { status: "skipped", message: "migration 0057 not applied yet" };
  const gaps = await finishGaps(db, await findGaps(db, { steps }));
  const w = await syncScope(db, { table: "coverage_gaps", scope: {}, key: ["fact", "official_id", "item"], cols: COLS, stamp: "checked_at", rows: gaps });
  await inBatches(db, w.stmts);
  const c = gapCounts(gaps);
  let mail = "no email: nothing missing";
  const msg = gapsEmail(gaps, env.SITE_URL || "https://thepillory.co");
  if (msg) {
    try {
      mail = await sendGapsEmail(env, msg);
    } catch (err) {
      mail = `email failed: ${redact(String(err && err.message))}`;
    }
  }
  return {
    status: "ok",
    message: `${c.total} missing (${FACTS.map((f) => `${c[f]} ${FACT_LABELS[f].toLowerCase()}`).join(", ")}); ${w.inserted} new, ${w.updated} changed, ${w.deleted} fixed; ${mail}`,
  };
}

async function sendGapsEmail(env, msg) {
  if (!env.ALERT_EMAIL) return "not sent: the ALERT_EMAIL binding isn't set up (docs/data-sync.md)";
  const to = env.ALERT_TO;
  if (!to) return "not sent: ALERT_TO isn't set";
  const from = env.ALERT_FROM || "data-health@thepillory.co";
  const { EmailMessage } = await import("cloudflare:email");
  await env.ALERT_EMAIL.send(new EmailMessage(from, to, mimeMessage({ from, to, subject: msg.subject, body: msg.body })));
  return `sent to ${to}`;
}
