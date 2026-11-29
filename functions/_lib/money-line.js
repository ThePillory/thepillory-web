// The money in one line, at the top of an official's page and in Quick mode's card
// (docs/funding.md, "The money line"). Pure: built from what the Funding tab already loads.
//
// The same rules for every official with money data: what the campaign raised in the period, then,
// only when known, the share from PACs (FEC) and the largest industry (approximate, as the Funding
// tab says). No line without data (never "$0"), no colors, no comparisons, no ranking.

import { INDUSTRIES } from "../../workers/sync/src/funding/industry.js";
import { compactMoney } from "./networth.js";
import { raisedParts } from "../../workers/sync/src/funding/committees.js";
import { STATE_NAME } from "./districts.js";
import { termLimit, limitedOffice as termLimitOffice } from "./term-limits.js";

const dollars = (n) => `$${Math.round(Number(n)).toLocaleString("en-US")}`;
const span = (cycle) => `${cycle - 1}–${cycle}`;
const MONTHS = ["Jan.", "Feb.", "March", "April", "May", "June", "July", "Aug.", "Sept.", "Oct.", "Nov.", "Dec."];
const month = (d) => `${MONTHS[parseInt(d.slice(5, 7), 10) - 1]} ${d.slice(0, 4)}`;

/** The largest industry that matched one (unclassified money is never named as an industry). */
function largestIndustry(rows, amount) {
  const top = (rows || []).filter((r) => r.industry && r.industry !== "other" && amount(r) > 0).sort((a, b) => amount(b) - amount(a))[0];
  return top ? INDUSTRIES[top.industry] || null : null;
}

const industryPart = (name) => (name ? `Largest industry (approximate): ${name}` : "");

/**
 * FEC money for the period shown (fundingFor's result): what the official's campaign committees and the
 * leadership PACs they sponsor raised (src/funding/committees.js; joint fundraising committees never added
 * in). `campaignOnly` (the Vice President's line from the President's ticket) counts the campaign
 * committees alone, named by `lead`. Never the inaugural committee: it isn't a campaign. The PAC share is
 * the campaign committees' and is shown only when the amount is theirs alone.
 */
export function federalMoneyLine(f, lead = "Raised", { campaignOnly = false } = {}) {
  if (!f) return null;
  const t = f.totals;
  const r = raisedParts(t ? t.receipts : null, f.committees);
  const amount = campaignOnly ? r.campaign : r.total;
  if (!(amount > 0)) return null;
  const parts = [`${lead} ${dollars(amount)} in ${span(f.cycle)}`];
  if (t && t.pac != null && t.receipts > 0 && amount === Number(t.receipts)) parts.push(`${Math.round((100 * t.pac) / t.receipts)}% from PACs`);
  const ind = industryPart(largestIndustry(f.industries, (r) => (r.pac || 0) + (r.emp || 0)));
  if (ind) parts.push(ind);
  return parts.join(" · ");
}

/** A California official (stateMoneyFor's result): Cal-Access statements summed for the period. */
export function stateMoneyLine(m) {
  const r = m && m.row;
  if (!r || !(r.raised > 0)) return null;
  const parts = [`Raised ${dollars(r.raised)} in ${span(m.cycle)}`];
  const ind = industryPart(largestIndustry(m.industries, (x) => x.total || 0));
  if (ind) parts.push(ind);
  return parts.join(" · ");
}

/**
 * A county official (local-money docs, matched by name in each doc's `officials`): NetFile's itemized
 * contributions, which are all its public data has (no Form 460 totals), so the line says "itemized".
 */
export function localMoneyLine(docs, name) {
  const cs = [];
  for (const doc of docs || []) for (const lid of (doc.officials || {})[name] || []) if (doc.committees && doc.committees[lid]) cs.push(doc.committees[lid]);
  const total = cs.reduce((s, c) => s + (Number(c.contributions) || 0), 0);
  if (!(total > 0)) return null;
  const first = cs.map((c) => c.first).filter(Boolean).sort()[0];
  const last = cs.map((c) => c.last).filter(Boolean).sort().pop();
  const when = first && last ? (month(first) === month(last) ? ` in ${month(first)}` : `, ${month(first)} to ${month(last)}`) : "";
  return `Raised ${dollars(total)} in itemized contributions${when}`;
}

/** Which agency the line comes from, for Quick mode's source note. */
export const MONEY_SOURCE = { federal: "reports filed with the Federal Election Commission", state: "statements filed with the California Secretary of State (Cal-Access)", county: "filings on the county's NetFile site" };

/**
 * The line for an official's page: { text, source } or null. `funding` is what the page loaded for
 * the Funding tab (fundingFor, stateOfficialMoney, or the county's { kind: "county", local }).
 */
export function moneyLine(o, funding) {
  if (!funding) return null;
  if (funding.kind === "state") {
    const text = stateMoneyLine(funding.money);
    return text ? { text, source: MONEY_SOURCE.state, amount: funding.money.row.raised } : null;
  }
  if (funding.kind === "county") {
    const text = localMoneyLine(funding.local, o.name);
    return text ? { text, source: MONEY_SOURCE.county, amount: localTotal(funding.local, o.name), itemized: true } : null;
  }
  // The President and the Vice President: their own committees, the same rule as Congress. A Vice President
  // with none of their own who ran on the President's ticket: the ticket's campaign committees, named as such.
  // The Cabinet is appointed and has no line.
  const fed = (f, lead, opts) => {
    const text = federalMoneyLine(f, lead, opts);
    if (!text) return null;
    const r = raisedParts(f.totals ? f.totals.receipts : null, f.committees);
    return { text, source: MONEY_SOURCE.federal, amount: opts && opts.campaignOnly ? r.campaign : r.total };
  };
  if (funding.kind === "president") return fed(funding.campaign);
  if (funding.kind === "vice-president") {
    return fed(funding.own) || (funding.ticket ? fed(funding.campaign, "The President's ticket's campaign committees raised", { campaignOnly: true }) : null);
  }
  if (o.chamber === "us-house" || o.chamber === "us-senate") return fed(funding);
  return null;
}

/** A county official's NetFile committees: their itemized contributions, added up. */
function localTotal(docs, name) {
  let total = 0;
  for (const doc of docs || []) for (const lid of (doc.officials || {})[name] || []) if (doc.committees && doc.committees[lid]) total += Number(doc.committees[lid].contributions) || 0;
  return total;
}

/**
 * Bill pages, in the summary area: one line when Follow the money lists organizations that lobbied
 * on the bill and also gave (federal: LD-2 and LD-203, by registration ID; California: the
 * organization's own lobbying reports). A count of organizations, never amounts, names or a score.
 * → HTML or "".
 */
export function giversLine(n, { california = false } = {}) {
  if (!(n > 0)) return "";
  const who = california ? "California legislators" : "members of Congress";
  const text = `${n} ${n === 1 ? "organization that lobbied on this bill also gave" : "organizations that lobbied on this bill also gave"} to ${who} ›`;
  return `<p class="summary-line money-glance"><a href="#money">${text}</a></p>`;
}

// ---------------------------------------------------------------------------
// Your representatives: the amount raised, short, on the right of each row; read in a few indexed queries.

const ph = (n) => Array(n).fill("?").join(",");
const FEDERAL = new Set(["us-house", "us-senate"]);
const CA = new Set(["ca-assembly", "ca-senate", "ca-executive"]);

/** "$4.2M", "$850K": the short amount for a row or a tile (functions/_lib/networth.js compactMoney). */
export const shortRaised = (n) => compactMoney(n);

/** The list's one label: "Campaign money raised, 2025–2026". */
export const moneyListLabel = (cycle) => `Campaign money raised, ${span(cycle)}`;

/** A county official's NetFile committees: itemized contributions, only when every committee's records fall in the period. */
export function localRaised(docs, name, cycle) {
  const cs = [];
  for (const doc of docs || []) for (const lid of (doc.officials || {})[name] || []) if (doc.committees && doc.committees[lid]) cs.push(doc.committees[lid]);
  if (!cs.length || cs.some((c) => !c.first || c.first < `${cycle - 1}-01-01`)) return null;
  const total = cs.reduce((s, c) => s + (Number(c.contributions) || 0), 0);
  return total > 0 ? total : null;
}

/**
 * { [official id]: entry } for the people in Your representatives and an official's header, by the same rules
 * as each page's money line: members of Congress, the President and the Vice President (FEC: their campaign
 * committees plus the leadership PACs they sponsor; a Vice President with none of their own, on the President's
 * ticket, the ticket's campaign committees), California's officials (Cal-Access: every committee they control),
 * county supervisors (NetFile's itemized contributions). An entry is { amount, text: "$4.2M raised" }, or, with
 * no amount, why, from the records only (docs/funding.md, "When there's no amount"): { reason, text, href? },
 * the first that applies of
 *   appointed office                           "Appointed: no campaign"
 *   money not loaded for their state or office "Campaign money for [State] isn't on ThePillory yet"
 *   filings for the period report $0 raised    "Reported raising $0 in [period]" (href: the latest report)
 *   no committee filed for the period          "No active campaign committee in [period]"
 *   the records show a term limit reached      "Can't run again for this office (term limit)" (href: the source)
 * and nothing when none does (never "$0", never a guess). Order, colors and totals are never changed by it.
 * `history` (optional, async): loads { federalExecutive, california } for the term-limit check, only when needed.
 */
export async function moneyGlances(db, people, { cycle, local = null, history = null } = {}) {
  const list = (people || []).filter(Boolean);
  const out = {};
  if (!db || !list.length) return out;
  const span_ = span(cycle);
  const president = list.find((o) => o.chamber === "us-executive" && o.rank === 1) || null;
  const vp = list.find((o) => o.chamber === "us-executive" && o.rank === 2) || null;
  const ticket = !!(president && vp && president.term_start && president.term_start === vp.term_start);
  const fed = list.filter((o) => FEDERAL.has(o.chamber) || o === president || o === vp);
  const ca = list.filter((o) => CA.has(o.chamber));
  const recs = fed.length || ca.length ? await readMoney(db, [...fed, ...ca].map((o) => o.id), cycle) : {};
  const fedRows = Object.fromEntries(fed.map((o) => [o.id, federalOf(recs[o.id])]).filter(([, v]) => v));
  const caRows = Object.fromEntries(ca.map((o) => [o.id, californiaOf(recs[o.id])]).filter(([, v]) => v));
  const put = (id, amount, suffix = "") => {
    if (amount > 0) out[id] = { amount, text: `${shortRaised(amount)} raised${suffix}` };
  };
  const why = (id, reason, href = null) => {
    if (!out[id]) out[id] = { reason, text: reason, ...(href ? { href } : {}) };
  };
  for (const o of fed) put(o.id, fedRows[o.id] && fedRows[o.id].total);
  if (ticket && !out[vp.id]) put(vp.id, fedRows[president.id] && fedRows[president.id].campaign);
  for (const o of ca) put(o.id, caRows[o.id] && caRows[o.id].raised);
  for (const o of list.filter((x) => x.chamber === "county-board")) put(o.id, localRaised(local, o.name, cycle), " (itemized)");

  const limits = [];
  for (const o of list) {
    if (out[o.id]) continue;
    // 1. Appointed (the Cabinet).
    if (o.chamber === "us-executive" && o.rank > 2) {
      why(o.id, "Appointed: no campaign");
      continue;
    }
    // 2. Not loaded for their state or office: state officials outside California.
    if (o.level === "state" && !CA.has(o.chamber)) {
      why(o.id, `Campaign money for ${STATE_NAME[o.state] || o.state || "this state"} isn't on ThePillory yet`);
      continue;
    }
    const f = fedRows[o.id];
    const c = caRows[o.id];
    // 3. Filings for the period that report $0 raised (a filed $0, not a missing value).
    if (f && f.filed && f.receipts === 0) {
      why(o.id, `Reported raising $0 in ${span_}`, f.report);
      continue;
    }
    if (c && c.statements > 0 && c.raised === 0) {
      why(o.id, `Reported raising $0 in ${span_}`, c.report);
      continue;
    }
    // 4. No committee filed for the period: the FEC lists none for the candidate this period (read this period), or
    //    Cal-Access has no statement from a committee they control for it (read this period).
    if ((f && f.noCommittee) || (c && c.checked && !c.statements)) {
      why(o.id, `No active campaign committee in ${span_}`);
      continue;
    }
    limits.push(o);
  }
  // 5. A term limit the records show (the records are loaded only when someone is left to check).
  if (history && limits.some((o) => termLimitOffice(o))) {
    const records = await history();
    for (const o of limits) {
      const t = termLimit(o, records);
      if (t) why(o.id, t.text, t.href);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// One read for every person in a list (docs/funding.md, "Money in lists"): a single SQL statement over the
// rows shown, through each table's primary key (funding_totals, fec_candidates, funding_progress,
// official_committees, state_money_cycles, disclosure_checks, money_filings). Never a whole table.

const sumRole = (role, col) => `SUM(CASE WHEN role = '${role}' THEN ${col} END)`;

function readSql(n, transfers, president = false) {
  const tr = (col) => (transfers ? col : "0");
  return `SELECT o.id, o.name, o.chamber, o.level, o.state, o.rank, o.term_start,
    t.receipts AS t_receipts, t.source_url AS t_url,
    f.official_id AS f_id, f.candidate_id, f.committee_id,
    p.done_at, p.committees_at,
    c.n AS c_n, c.camp_r, c.camp_t, c.camp_tc, c.lead_r, c.lead_t, c.joint_r,
    (SELECT mf.source_url FROM money_filings mf WHERE mf.official_id = o.id AND mf.agency = 'FEC' AND mf.period_end >= ? ORDER BY mf.filed DESC LIMIT 1) AS fec_report,
    m.raised AS ca_raised, m.statements AS ca_statements, m.source_url AS ca_url,
    (SELECT 1 FROM disclosure_checks dc WHERE dc.official_id = o.id AND dc.source = 'cal-access') AS ca_checked,
    (SELECT mf.source_url FROM money_filings mf WHERE mf.official_id = o.id AND mf.agency = 'Cal-Access' AND mf.period_end >= ? ORDER BY mf.filed DESC LIMIT 1) AS ca_report
  FROM officials o
  LEFT JOIN funding_totals t ON t.official_id = o.id AND t.cycle = ?
  LEFT JOIN fec_candidates f ON f.official_id = o.id
  LEFT JOIN funding_progress p ON p.official_id = o.id AND p.cycle = ?
  LEFT JOIN (SELECT official_id, COUNT(*) AS n, ${sumRole("campaign", "receipts")} AS camp_r, ${sumRole("campaign", tr("transfers_own"))} AS camp_t,
               ${sumRole("campaign", tr("transfers_own_campaign"))} AS camp_tc, ${sumRole("leadership", "receipts")} AS lead_r,
               ${sumRole("leadership", tr("transfers_own"))} AS lead_t, ${sumRole("joint", "receipts")} AS joint_r
             FROM official_committees WHERE cycle = ? AND official_id IN (${ph(n)}) GROUP BY official_id) c ON c.official_id = o.id
  LEFT JOIN state_money_cycles m ON m.official_id = o.id AND m.cycle = ?
  WHERE o.id IN (${ph(n)})${president ? " OR o.id = (SELECT x.id FROM officials x WHERE x.chamber = 'us-executive' AND x.rank = 1 AND x.active = 1 LIMIT 1)" : ""}`;
}

/**
 * { [id]: record } for the officials with these ids (plus the President when a Vice President is asked for,
 * for the ticket's money): who they are and every money fact the lists and the header need. One statement.
 */
export async function readMoney(db, ids, cycle, { president = false } = {}) {
  const list = [...new Set((ids || []).filter(Boolean))];
  if (!db || !list.length) return {};
  const since = `${cycle - 1}-01-01`;
  const run = (transfers) =>
    db.prepare(readSql(list.length, transfers, president)).bind(since, since, cycle, cycle, cycle, ...list, `${cycle - 1}-${cycle}`, ...list).all();
  let res;
  try {
    res = await run(true);
  } catch (err) {
    // Before migration 0056 (transfers_own), or a table not created yet: read without the transfers.
    if (!/no such column/i.test(String(err && err.message))) throw err;
    res = await run(false);
  }
  return Object.fromEntries((res.results || []).map((r) => [r.id, r]));
}

/** An FEC record's parts: raisedParts() from the per-role sums, and what tells "reported $0" from "no committee". */
function federalOf(r) {
  if (!r) return null;
  const committees = r.c_n
    ? [
        { role: "campaign", receipts: r.camp_r || 0, transfers_own: r.camp_t || 0, transfers_own_campaign: r.camp_tc || 0 },
        { role: "leadership", receipts: r.lead_r || 0, transfers_own: r.lead_t || 0 },
        { role: "joint", receipts: r.joint_r || 0 },
      ]
    : [];
  const filed = r.t_receipts != null;
  const read = !!r.done_at;
  return {
    ...raisedParts(r.t_receipts, committees),
    receipts: filed ? Number(r.t_receipts) : null,
    filed,
    report: r.fec_report || r.t_url || null,
    // Matched to the FEC, and its current period and committees read.
    loaded: !!(r.f_id && (!r.candidate_id || (read && r.committees_at))),
    // Read this period, an FEC candidate ID on record, no principal committee this period and no committee with receipts.
    noCommittee: !!(read && r.candidate_id && !r.committee_id && !filed && !r.c_n && r.committees_at),
  };
}

/** A California record: { raised, statements, checked, report }. */
function californiaOf(r) {
  if (!r) return null;
  return { raised: r.ca_raised != null ? Number(r.ca_raised) : null, statements: r.ca_statements || 0, checked: !!r.ca_checked, report: r.ca_report || r.ca_url || null };
}

// ---------------------------------------------------------------------------
// Money in lists (docs/funding.md, "Money in lists"): every list of people shows one short status on the right
// of each row, exactly one of these, from the records only. The same rules as Your representatives.

export const STATUS = { zero: "$0 reported", none: "No filings", appointed: "Appointed", notLoaded: "Not loaded yet" };
const raisedStatus = (amount) => ({ amount, text: `${shortRaised(amount)} raised` });
const say = (text) => ({ text });

/**
 * One person's status from their record (readMoney()):
 *   "$X raised"       receipts in the period, by the committee rules (FEC: campaign committees + leadership
 *                     PACs, own transfers counted once; Cal-Access: every committee they control)
 *   "$0 reported"     a filed report for the period states $0 raised (never for missing data)
 *   "No filings"      their money source is loaded and no committee filed for the period
 *   "Appointed"       the Cabinet, the justices and other appointed offices
 *   "Not loaded yet"  their state's or office's money isn't on ThePillory yet, or they haven't been read yet
 * Pure. `o` is the person (an officials row, or { id: "justice:<slug>" }); `rec` their record; `ctx` has the
 * President's record (for a Vice President on the ticket) and the county's NetFile documents.
 */
export function statusOf(o, rec, { cycle, president = null, local = null } = {}) {
  const p = { ...(rec || {}), ...(o || {}) };
  const id = String(p.id || "");
  if (/^justice:/.test(id) || p.kind === "justice" || p.appointed) return say(STATUS.appointed);
  if (p.chamber === "us-executive" && Number(p.rank) > 2) return say(STATUS.appointed);
  if (FEDERAL.has(p.chamber) || p.chamber === "us-executive") {
    const f = federalOf(rec);
    if (f && f.total > 0) return raisedStatus(f.total);
    // A Vice President with no committees of their own, elected on the President's ticket.
    if (Number(p.rank) === 2 && president && president.term_start && president.term_start === p.term_start) {
      const pf = federalOf(president);
      if (pf && pf.campaign > 0) return raisedStatus(pf.campaign);
    }
    if (f && f.filed && f.receipts === 0 && !(f.total > 0)) return say(STATUS.zero);
    if (!f || !f.loaded) return say(STATUS.notLoaded);
    return say(STATUS.none);
  }
  if (CA.has(p.chamber) || /^ca-cand:/.test(id)) {
    const c = californiaOf(rec);
    if (c && c.raised > 0) return raisedStatus(c.raised);
    if (c && c.statements > 0 && c.raised === 0) return say(STATUS.zero);
    // A candidate's Cal-Access key with no statement on record, or an official read with none filed: no filings.
    if ((c && (c.checked || c.statements > 0)) || /^ca-cand:/.test(id)) return say(STATUS.none);
    return say(STATUS.notLoaded);
  }
  if (p.chamber === "county-board") {
    const docs = Array.isArray(local) ? local : null;
    if (!docs || !docs.length) return say(STATUS.notLoaded);
    const amount = localRaised(docs, p.name, cycle);
    if (amount > 0) return raisedStatus(amount);
    return say(STATUS.none);
  }
  // Other states' legislators and statewide officers, and anything else: not on ThePillory yet.
  return say(STATUS.notLoaded);
}

/**
 * { [id]: { text, amount? } } for every person in a list, in one indexed read (readMoney()). `local`: the county's
 * NetFile documents, or an async function that loads them (called only when a county official is listed).
 * Never sorts, filters, totals or colors anything: the list keeps its own order.
 */
export async function moneyStatuses(db, people, { cycle, local = null } = {}) {
  const list = (people || []).filter((o) => o && o.id);
  if (!list.length) return {};
  const ids = list.map((o) => o.id).filter((id) => !/^justice:/.test(id));
  const officialIds = ids.filter((id) => !/^ca-cand:/.test(id));
  const candIds = ids.filter((id) => /^ca-cand:/.test(id));
  const vp = list.some((o) => o.chamber === "us-executive" && Number(o.rank) === 2) || list.some((o) => !o.chamber);
  const [recs, cand, docs] = await Promise.all([
    officialIds.length && db ? readMoney(db, officialIds, cycle, { president: vp }) : {},
    candIds.length && db ? candidateMoney(db, candIds, cycle) : {},
    list.some((o) => o.chamber === "county-board") && local ? (typeof local === "function" ? Promise.resolve(local()).catch(() => null) : local) : null,
  ]);
  const president = Object.values(recs).find((r) => r.chamber === "us-executive" && Number(r.rank) === 1) || null;
  const out = {};
  for (const o of list) {
    const rec = recs[o.id] || cand[o.id] || null;
    // An id with no officials row (search results carry only ids): nothing to say.
    if (!rec && !o.chamber && !/^(justice|ca-cand):/.test(o.id) && !o.appointed) continue;
    out[o.id] = statusOf(o, rec, { cycle, president, local: docs });
  }
  return out;
}

/** California candidates (keys "ca-cand:<contest>:<name>"): their Cal-Access totals, one indexed read. */
async function candidateMoney(db, keys, cycle) {
  try {
    const { results } = await db
      .prepare(`SELECT official_id AS id, raised AS ca_raised, statements AS ca_statements, source_url AS ca_url FROM state_money_cycles WHERE cycle = ? AND official_id IN (${ph(keys.length)})`)
      .bind(`${cycle - 1}-${cycle}`, ...keys)
      .all();
    return Object.fromEntries(results.map((r) => [r.id, r]));
  } catch (err) {
    if (/no such table|no such column/i.test(String(err && err.message))) return {};
    throw err;
  }
}

/** An FEC candidate's status from their FEC totals (data/candidates/<year>/): "$X raised", "$0 reported" or "No filings". Pure. */
export function candidateStatus(totals) {
  const r = totals && totals.receipts != null ? Number(totals.receipts) : null;
  if (r > 0) return raisedStatus(r);
  if (r === 0) return say(STATUS.zero);
  return say(STATUS.none);
}

const clean = (t) => String(t).replace(/[&<>"]/g, "");

/** A row's status on the right: "$4.2M raised" in the text color, or one of STATUS in secondary text, or nothing. */
export const amountStatus = (money, id) => {
  const e = money && money[id];
  if (!e) return "";
  return e.amount > 0 ? `<span class="list-status row-amount">${clean(e.text)}</span>` : `<span class="list-status row-reason">${clean(e.text)}</span>`;
};

/** The one small label at the top of a list with money statuses; "" when no row has one. */
export const moneyListKey = (money, cycle) => (money && Object.keys(money).length ? `<p class="small secondary money-key">${moneyListLabel(cycle)}</p>` : "");
