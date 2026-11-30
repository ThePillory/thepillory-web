// /reps/            find your reps (address or ZIP), your reps once known, the
//                   governing bodies, and members of Congress by state (?state=CA)
// /reps/<slug>/     one official: the photo, office, name and up to three stat
//                   tiles (votes, raised, net worth), then four tabs for everyone
//                   (a sticky tab bar): About · Votes · Money · Platform.
//                   Votes: the latest ten (every vote at /reps/<slug>/votes/).
//                   Money, in three groups of collapsed lines: Campaign money
//                   (#funding: the totals, the breakdown and the top five of each
//                   list, each list at /reps/<slug>/funding/<list>/; California
//                   lobbying), Their own finances (net worth, stock trades,
//                   disclosures) and Other reports (earmarks, travel and foreign
//                   agents' contacts, five each, all at /reps/<slug>/earmarks/,
//                   travel/, foreign-agents/). The President and Governor: Votes
//                   is bills signed and vetoed, then executive orders (and the
//                   President's nominations). The Cabinet: Votes and Campaign
//                   money say they don't apply, linking to Disclosures. State
//                   legislators: About ends with committees. Residents' issues
//                   are one line under Platform until accounts launch.
// POST /reps/<slug>/promises/<id>/flag   "Something wrong?" on a published promise
import { termRecords } from "../_lib/term-limits.js";
import { simpleCard, jobSentence, voteLinePlain, sourceNote, SIMPLE_METHOD } from "../_lib/simple.js";
import { moneyLine, moneyGlances, moneyStatuses, moneyListKey, amountStatus, shortRaised, STATUS } from "../_lib/money-line.js";
import { BODIES, LEVEL_NAME } from "../_lib/generated.js";
import { page, notFound, notLoaded, esc, safeUrl, kv, card, section, linkRow, sourceLink, fmtDate, loadSection, FAILED, anyFailed, sectionError, guard, edgeCached } from "../_lib/render.js";
import { officialBySlug, officialsWhere, withVoteCounts, voteCounts, votesFor, CHAMBER_NAME } from "../_lib/data.js";
import { districtsFromCookie, repsWhere, describe, STATE_NAME, CALAVERAS_FIPS } from "../_lib/districts.js";
import { lookupForm } from "../_lib/hub.js";
import { BROWSE, PER_PAGE, chamberPage, personRow, yourRow, yourList, statewideList, repsHref, stateChambers, statePicker, sortSwitch, pagedList } from "../_lib/reps-index.js";
import { searchPeople } from "../_lib/people-search.js";
import { loadBudget, congressSpendsCard } from "../_lib/budget.js";
import { networthFor, networthPoints, networthText, networthSection, rangeText } from "../_lib/networth.js";
import { tradeSummary, memberTrades, memberReports, memberCommittees, executivePost, tradesSection, quickTradesLine, tradeRow, committeesList, TRADES_PER_PAGE, TRADES_METHOD } from "../_lib/trades.js";
import { loadJustices } from "../_lib/scotus.js";
import { chamberIds } from "../../workers/sync/src/states.js";
import { visitorState } from "../_lib/visitor-state.js";
import { voteRow, voteFilter } from "../_lib/votes.js";
import { fundingFor, fundingTab, fundingList, fundingListRows, FUNDING_LISTS, LIST_PER_PAGE, money } from "../_lib/funding.js";
import { executiveMoney, executiveFundingParts, stateOfficialMoney, stateForm700, form700For } from "../_lib/exec-funding.js";
import { caLobbyingForOfficial, caLegislatorLobbying } from "../_lib/ca-lobbying.js";
import { memberGovMoney, earmarksSection, travelSection, faraSection, govMoneyMeta } from "../_lib/gov-money.js";
import { stateFundingTab } from "../_lib/state-funding.js";
import { loadLocalMoney, officialMoney } from "../_lib/local-money.js";
import { promisesFor, ownWordsFor, platformTab, FLAG_REASONS } from "../_lib/promises.js";
import { turnstileReady, verifyTurnstile, visitorHash, actionsToday, recordAction } from "../_lib/turnstile.js";
import { fold } from "../_lib/summary.js";
import { pickYear, yearBar, thisYear, FIRST_YEAR } from "../_lib/history.js";
import { officialPastYear } from "../_lib/history-pages.js";
import { currentCycle } from "../../workers/sync/src/funding/fec.js";
import {
  isExecutive, isPresident, isGovernor, executiveOfficials, ordersFor, billsActedOn, nominationsFor,
  ordersTab, billsTab, nominationsTab, executiveRows,
} from "../_lib/executive.js";
import { statePath } from "../_lib/state-paths.js";

const BODY = Object.fromEntries(BODIES.map((b) => [b.slug, b]));
const VOTES_SHOWN = 10; // the Votes tab: the latest ten final-passage votes, then "See all"
const MORE_TOP = 5; // earmarks, travel and foreign agents' contacts on the Money tab
const VOTES_PER_PAGE = 25;

/** "Test Representative Gamma" -> "TG": the first and last name's initials. */
function initials(name) {
  const parts = String(name || "").replace(/,?\s+(Jr|Sr|II|III|IV)\.?$/, "").split(/\s+/).filter((w) => /^[A-Za-z]/.test(w));
  return parts.length ? (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() : "";
}

function who(o) {
  // Party is plain text, identical styling for every party.
  return [o.office, o.district, o.party ? `Party: ${o.party}` : null].filter(Boolean).join(" · ");
}

// ---------------------------------------------------------------------------
// The Reps tab (functions/_lib/reps-index.js): Your representatives, Search,
// then Browse (Federal / State / Courts). The same layout for every state.

const SEARCH_GROUPS = [["officials", "Officials"], ["justices", "Supreme Court"], ["candidates", "Candidates"]];

function searchResults(found) {
  if (!found) return "";
  const groups = SEARCH_GROUPS.filter(([k]) => found[k].length);
  if (!groups.length) return `<p class="small secondary">No one named “${esc(found.query)}” found.</p>`;
  return groups
    .map(([k, label]) => {
      // Each person's money status on the right (people-search.js withMoney()), under the one label.
      const money = Object.fromEntries(found[k].filter((r) => r.money).map((r) => [r.href, { text: r.money, amount: r.amount }]));
      return `<p class="label">${esc(label)}</p><div class="card">${Object.keys(money).length ? `<p class="small secondary money-key">${esc(found.money_label || "")}</p>` : ""}${found[k].map((r) => linkRow(r.href, r.name, r.sub, amountStatus(money, r.href))).join("")}</div>`;
    })
    .join("");
}

function searchSection(q, found) {
  return `
<section class="stack-sm simple-keep" id="search" aria-labelledby="h-search">
  <form class="card stack-sm lookup-form" method="get" action="/reps/" role="search" data-rollcall="people-results">
    <h2 class="label" id="h-search">Search</h2>
    <label class="visually-hidden" for="people-q">Name of an official, justice or candidate</label>
    <div class="lookup-row">
      <input class="input" id="people-q" name="q" type="search" value="${esc(q || "")}" placeholder="Name of an official, justice or candidate" autocomplete="off" />
      <button class="btn btn--primary" type="submit">Search</button>
    </div>
  </form>
  <div class="stack-sm" id="people-results" aria-live="polite">${searchResults(found)}</div>
</section>`;
}

function yoursSection({ d, vs, people = [], failed = false, money = {} }) {
  const rows = failed ? sectionError("") : people.length ? `<div class="card">${moneyListKey(money, currentCycle())}${people.map((o) => yourRow(o, money)).join("")}</div>` : '<p class="secondary small">Not loaded yet.</p>';
  if (d) {
    return `
<section class="stack-sm simple-keep" id="yours" aria-labelledby="h-yours">
  <h2 class="label" id="h-yours">Your representatives</h2>
  ${rows}
  ${lookupForm(d, { heading: "Change your location", next: "/reps/" })}
</section>`;
  }
  if (vs) {
    return `
<section class="stack-sm simple-keep" id="yours" aria-labelledby="h-yours">
  <h2 class="label" id="h-yours">Your representatives</h2>
  <p class="list-title">${esc(vs.name)}</p>
  ${rows}
  <p class="small">Add your ZIP or address to see your House member and state legislators.</p>
  ${lookupForm(null, { next: "/reps/" })}
</section>`;
  }
  return `<div class="simple-keep">${lookupForm(null, { next: "/reps/" })}</div>`;
}

const BROWSE_EMPTY = "None loaded yet.";

/** Senators and House members show their state when the list covers every state. */
const congressRow = (o, money) => personRow({ ...o, district: o.district || STATE_NAME[o.state] || null }, { money });
const memberRow = (o, money) => personRow(o, { money });

/** Every row a Browse page shows, then their money statuses in one read (functions/_lib/money-line.js moneyStatuses()). */
const statusesFor = (db, env, request, people) =>
  loadSection("reps browse money", () => moneyStatuses(db, people, { cycle: currentCycle(), local: () => loadLocalMoney(env, request, CALAVERAS_FIPS) }), {}).then((m) => (m === FAILED ? {} : m));
const rowsOf = (x) => (x && x !== FAILED ? (Array.isArray(x) ? x : x.rows || []) : []);

async function browseSection(db, env, request, { browse, st, sort, federalExec }) {
  const nav = `<nav class="segmented browse-switch" aria-label="Browse">${Object.entries(BROWSE)
    .map(([k, label]) => `<a class="toggle" href="${esc(repsHref({ browse: k, state: k === "courts" ? null : st }))}#browse"${k === browse ? ' aria-current="true"' : ""}>${label}</a>`)
    .join("")}</nav>`;
  const cycle = currentCycle();
  const fetchPage = (chamber) => loadSection(`reps ${chamber}`, () => chamberPage(db, { chamber, state: browse === "federal" ? st : null, sort }));
  const list = (name, chamber, pg, href, row, money, extra = "") => {
    if (pg === FAILED) return sectionError(name);
    return `<h3 class="label">${esc(name)}</h3>${extra}${pagedList({ id: `list-${chamber}`, page: pg, href: repsHref({ ...href, chamber, offset: PER_PAGE }), empty: BROWSE_EMPTY, row, money, cycle })}`;
  };
  const card = (people, money, office = true) =>
    people.length ? `<div class="card">${moneyListKey(money, cycle)}${people.map((o) => personRow(o, { office, money })).join("")}</div>` : `<div class="card"><p class="secondary small">${BROWSE_EMPTY}</p></div>`;
  let body = "";
  if (browse === "federal") {
    const base = { browse, state: st, sort, anchor: "browse" };
    const [senate, house, budget] = await Promise.all([fetchPage("us-senate"), fetchPage("us-house"), loadSection("reps budget", () => loadBudget(env, request), null)]);
    const money = await statusesFor(db, env, request, [...rowsOf(federalExec), ...rowsOf(senate), ...rowsOf(house)]);
    body = `
  ${statePicker({ browse, state: st, all: true, label: "Filter by state" })}
  <div class="card">${linkRow("/trades/", "Stock trades", "Trades members of Congress report under the STOCK Act, newest first")}</div>
  <h3 class="label">The President and Cabinet</h3>
  ${federalExec === FAILED ? `<div class="card">${sectionError("")}</div>` : card(federalExec, money)}
  ${list("U.S. Senate", "us-senate", senate, base, congressRow, money)}
  ${list("U.S. House", "us-house", house, base, congressRow, money, sortSwitch(base, sort))}
  ${budget && budget !== FAILED ? congressSpendsCard(budget) : ""}`;
  } else if (browse === "state") {
    if (!st) {
      body = statePicker({ browse, state: null, label: "Choose a state" });
    } else {
      const base = { browse, state: st, sort, anchor: "browse" };
      const chambers = stateChambers(st);
      const [exec, ...pages] = await Promise.all([loadSection("reps state executive", () => executiveOfficials(db, chamberIds(st).executive), []), ...chambers.map((c) => fetchPage(c.id))]);
      const money = await statusesFor(db, env, request, [...rowsOf(exec), ...pages.flatMap(rowsOf)]);
      body = `
  ${statePicker({ browse, state: st })}
  <h3 class="label">Statewide offices</h3>
  ${exec === FAILED ? `<div class="card">${sectionError("")}</div>` : card(exec, money)}
  <h3 class="label">The legislature</h3>
  ${sortSwitch(base, sort)}
  ${chambers.map((c, i) => list(c.name, c.id, pages[i], base, memberRow, money)).join("")}
  <p class="small"><a class="inline-link" href="${statePath(st)}">${esc(STATE_NAME[st])}'s page</a>: its map, districts, counties and recent votes.</p>`;
    }
  } else {
    const justices = await loadSection("reps justices", () => loadJustices(env, request), null);
    const rows = justices && justices !== FAILED ? justices.justices || [] : [];
    // Justices are appointed: the same status for each, no read.
    const money = Object.fromEntries(rows.map((j) => [`justice:${j.slug}`, { text: STATUS.appointed }]));
    body = `
  <h3 class="label">The Supreme Court</h3>
  <div class="card">${justices === FAILED ? sectionError("") : rows.length ? `${moneyListKey(money, cycle)}${rows.map((j) => linkRow(`/justices/${j.slug}/`, j.name, j.title, amountStatus(money, `justice:${j.slug}`))).join("")}` : `<p class="secondary small">${BROWSE_EMPTY}</p>`}</div>
  <p class="small"><a class="inline-link" href="/bodies/us-supreme-court/">The Court</a> · <a class="inline-link" href="/court/term/">This term</a></p>`;
  }
  return `
<section class="stack-sm" id="browse" aria-labelledby="h-browse">
  <span id="state-list"></span>
  <h2 class="label" id="h-browse">Browse</h2>
  ${nav}
  ${body}
</section>`;
}

/** Old and current addresses: ?state=XX alone means members of Congress for that state. */
export function browseParams(url, vs, d) {
  const p = url.searchParams;
  const raw = String(p.get("state") || "").toUpperCase();
  const given = STATE_NAME[raw] ? raw : null;
  const browse = BROWSE[p.get("browse")] ? p.get("browse") : "federal";
  const st = given || (browse === "state" ? (vs && vs.st) || (d && d.st) || null : null);
  const sort = p.get("sort") === "district" ? "district" : "name";
  const chamber = /^[a-z]{2}-[a-z]+$/.test(p.get("chamber") || "") ? p.get("chamber") : null;
  const offset = Math.max(0, parseInt(p.get("offset") || "0", 10) || 0);
  return { browse, st, sort, chamber, offset };
}

async function list(env, url, request, vs) {
  const d = districtsFromCookie(request);
  if (!env.DB) return notLoaded("Reps", "reps", true);
  const db = env.DB;
  const { browse, st, sort, chamber, offset } = browseParams(url, vs, d);

  // "Load more": the next page of one list (app.js appends it in place).
  if (chamber && offset) {
    const pg = await loadSection(`reps ${chamber} more`, () => chamberPage(db, { chamber, state: browse === "federal" ? st : null, sort, offset }));
    const name = CHAMBER_NAME[chamber] || "Members";
    const money = await statusesFor(db, env, request, rowsOf(pg));
    const main = `
<header class="page-head"><h1>${esc(name)}</h1><p class="subtitle">From number ${offset + 1}${browse === "federal" && st ? `, ${esc(STATE_NAME[st])}` : ""}.</p></header>
${pg === FAILED ? sectionError("") : pagedList({ id: `list-${chamber}`, page: pg, href: repsHref({ browse, state: st, chamber, sort, offset: offset + PER_PAGE }), row: chamber.startsWith("us-") ? congressRow : memberRow, money, cycle: currentCycle() })}`;
    return page(`Reps: ${name}`, main, { tab: "reps", back: ["Reps", repsHref({ browse, state: st, sort })], partial: pg === FAILED });
  }

  const home = d ? d.st : vs ? vs.st : null;
  const [federalExec, reps, stateExec, senators, found] = await Promise.all([
    loadSection("reps executive", () => executiveOfficials(db, "us-executive"), []),
    d ? loadSection("reps mine", () => officialsWhere(db, repsWhere(d)), []) : [],
    home ? loadSection("reps state executive (yours)", () => executiveOfficials(db, chamberIds(home).executive), []) : [],
    !d && vs ? loadSection("reps senators", () => chamberPage(db, { chamber: "us-senate", state: vs.st }).then((r) => r.rows), []) : [],
    url.searchParams.get("q") ? searchPeople(env, request, url.searchParams.get("q")).catch(() => null) : null,
  ]);
  const ok = (x) => (x === FAILED ? [] : x);
  const people = d
    ? yourList({ federalExec: ok(federalExec), reps: ok(reps), stateExec: ok(stateExec) })
    : vs ? statewideList({ federalExec: ok(federalExec), senators: ok(senators), stateExec: ok(stateExec) }) : [];
  // The money in one line under each person, by the same rules as their page (functions/_lib/money-line.js).
  const money = people.length
    ? await loadSection("reps money lines", () => moneyStatuses(db, people, {
        cycle: currentCycle(),
        local: () => loadLocalMoney(env, request, CALAVERAS_FIPS),
      }), {})
    : {};
  const main = `<div class="simple-scope">
<header class="page-head">
  <h1>Reps</h1>
  <p class="subtitle">Everyone who represents you, from the President to your county, with the record they keep. The same layout for every state.</p>
</header>
${(d || vs) ? yoursSection({ d, vs, people, failed: reps === FAILED || senators === FAILED, money: money === FAILED ? {} : money }) : yoursSection({})}
${searchSection(url.searchParams.get("q"), found)}
<div class="simple-only simple-keep"><button class="btn" type="button" data-mode-set="detailed" data-mode-jump="browse">Browse all</button></div>
${await browseSection(db, env, request, { browse, st, sort, federalExec })}
<p class="hint">Every official here is loaded from an official source, linked on their page, with the date it was last checked.</p>
</div>`;
  return page("Reps", main, { tab: "reps", root: true, personal: !!d, partial: anyFailed(federalExec, reps, stateExec, senators) });
}

// The executive's "Record at a glance": what's loaded, counted, never scored.
function execGlance(o, orders, bills, nominations) {
  if (!orders && !bills) {
    return `<section class="card stack-sm">
  <h2 class="label">Record</h2>
  <p class="small">${esc(o.office)}${o.chamber === "ca-executive" ? ", elected statewide" : o.rank === 2 ? ", elected with the President" : ", a member of the President's Cabinet"}. ThePillory tracks the President's and the Governor's executive orders and bill actions; other executive offices have no separate record here yet.</p>
</section>`;
  }
  const b = (bills && bills.counts) || {};
  const stats = [
    [orders ? (orders.counts.executive_order || 0) : null, "Executive orders"],
    [bills ? (b.signed || 0) + (b.without_signature || 0) + (b.became_law || 0) : null, "Bills became law"],
    [bills ? b.vetoed || 0 : null, "Vetoes"],
    [nominations ? Object.values(nominations.counts).reduce((s, n) => s + n, 0) : null, "Civilian nominations"],
  ].filter(([n]) => n != null);
  return `<section class="card stack">
  <h2 class="label">Record at a glance</h2>
  <div class="grid-2">${stats.map(([n, label]) => `<div class="stat"><div class="stat-num">${n}</div><div class="stat-label">${label}</div></div>`).join("")}</div>
  <p class="hint">Counts of what's loaded from official records. ThePillory doesn't score or grade officials.</p>
</section>`;
}

// The California legislative committees an official sits on (Open States,
// refreshed weekly by the state-hearings step).
async function committeesFor(db, officialId) {
  const { results } = await db
    .prepare(
      `SELECT name, chamber, source_url FROM state_committees
       WHERE EXISTS (SELECT 1 FROM json_each(member_ids) WHERE value = ?) ORDER BY name`
    )
    .bind(officialId)
    .all();
  return results;
}

// Which kind of office: decides what the Votes and Money tabs hold.
function roleOf(o) {
  if (isPresident(o)) return "president";
  if (isGovernor(o)) return "governor";
  if (o.chamber === "us-executive") return o.rank === 2 ? "vice-president" : "appointed";
  if (isExecutive(o)) return "statewide";
  return "legislator";
}

async function profile(env, slug, url, request) {
  if (!env.DB) return notLoaded("Reps", "reps", false, ["Reps", "/reps/"]);
  const db = env.DB;
  const o = await loadSection("official", () => officialBySlug(db, slug), undefined);
  if (o === undefined) return notLoaded("Reps", "reps", false, ["Reps", "/reps/"]);
  if (o === FAILED) throw new Error(`official ${slug} couldn't load`);
  // The Time Machine: ?year= shows the official in that year. Past officeholders
  // (no longer in office) have pages only for the years they served.
  const year = pickYear(url);
  if (!o || year) {
    const any = await db.prepare("SELECT * FROM officials WHERE slug = ?").bind(slug).first();
    if (!any) return notFound("No official at this address.", "reps", ["Reps", "/reps/"]);
    if (year) return officialPastYear(env, request, url, any, year);
    const last = Math.max(FIRST_YEAR, Math.min(thisYear() - 1, (parseInt(String(any.term_end || "").slice(0, 4), 10) || thisYear()) - 1));
    return Response.redirect(`${url.origin}/reps/${any.slug}/?year=${last}`, 302);
  }
  // Every vote is on its own paged page now: /reps/<slug>/votes/.
  if (url.searchParams.has("votes") || url.searchParams.has("page")) {
    const q = new URLSearchParams();
    for (const k of ["votes", "page"]) if (url.searchParams.get(k)) q.set(k, url.searchParams.get(k));
    return Response.redirect(`${url.origin}/reps/${o.slug}/votes/${q.toString() ? `?${q}` : ""}`, 301);
  }
  const cycle = parseInt(url.searchParams.get("cycle") || "", 10) || currentCycle();
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
  const show = ["signed", "vetoed"].includes(url.searchParams.get("show")) ? url.searchParams.get("show") : "all";
  const status = url.searchParams.get("status") || "all";
  const exec = isExecutive(o);
  const stateLegislator = o.chamber === "ca-assembly" || o.chamber === "ca-senate";
  // County supervisors file Form 700s too (the county forwards them to the FPPC).
  const supervisor = o.chamber === "county-board";
  // Another state's official: campaign money comes from each state's own agency, not loaded yet.
  const otherState = o.level === "state" && o.state && o.state !== "CA";
  // Members of Congress file STOCK Act trade reports.
  const congress = o.chamber === "us-house" || o.chamber === "us-senate";
  // The President, Vice President and Cabinet file OGE Form 278-T.
  const tradesOn = congress || o.chamber === "us-executive";
  // Each tab loads on its own: one that can't load shows a short note there.
  const loaded = await Promise.all([
    exec ? {} : loadSection("rep vote counts", () => voteCounts(db, o.id), {}),
    exec ? { rows: [], more: false } : loadSection("rep votes", () => votesFor(db, o.id, { all: false, limit: VOTES_SHOWN, offset: 0 }), { rows: [], more: false }),
    otherState ? null
      : exec ? loadSection("rep funding", () => executiveMoney(db, o, cycle), null)
      : o.level === "federal" ? loadSection("rep funding", () => fundingFor(db, o, cycle), null)
      : stateLegislator ? loadSection("rep funding", () => stateOfficialMoney(db, o, cycle), null)
      : supervisor ? loadSection("rep form 700", async () => ({ kind: "county", form700: await form700For(db, o.id), local: await loadLocalMoney(env, request, CALAVERAS_FIPS).catch(() => []) }), null) : null,
    isPresident(o) || isGovernor(o) ? loadSection("rep orders", () => ordersFor(db, o.id, { offset }), null) : null,
    isPresident(o) || isGovernor(o) ? loadSection("rep bills", () => billsActedOn(db, o.id, { show, offset }), null) : null,
    isPresident(o) ? loadSection("rep nominations", () => nominationsFor(db, o.id, { status, offset }), null) : null,
    o.level === "state" && !exec ? loadSection("rep committees", () => committeesFor(db, o.id), []) : [],
    loadSection("rep promises", () => promisesFor(db, o.id), null),
    loadSection("rep own words", () => ownWordsFor(db, o.id), null),
    tradesOn ? loadSection("rep trades", async () => {
      const [summary, firstPage, reports, assignments, post] = await Promise.all([
        tradeSummary(db, o.id), memberTrades(db, o.id), memberReports(db, o.id),
        congress ? memberCommittees(db, o.id) : [], congress ? null : executivePost(db, o.id),
      ]);
      return { summary, page: firstPage, reports, committees: assignments, post };
    }, null) : null,
    stateLegislator ? loadSection("rep California lobbying", () => caLobbyingForOfficial(db, o.id), null) : null,
    congress ? loadSection("rep government money", () => memberGovMoney(db, o.id), null) : null,
    // Annual financial disclosure reports: the same people who file trade reports.
    tradesOn ? loadSection("rep net worth", async () => networthPoints(await networthFor(db, o.id)), null) : null,
  ]);
  const [countsLoaded, votes, funding, orders, bills, nominations, committees, promises, ownWords, trades, caLobbying, govMoney, networth] = loaded;
  const partial = anyFailed(countsLoaded, votes, funding, orders, bills, nominations, committees, promises, ownWords, trades, caLobbying, govMoney, networth);
  const counts = countsLoaded === FAILED ? null : countsLoaded || {};
  const ok = (v) => (v === FAILED ? null : v);

  const body = BODY[o.body];
  const photo = safeUrl(o.photo_url);
  // The money in one line, for every official with money data (functions/_lib/money-line.js).
  const glance = funding && funding !== FAILED ? moneyLine(o, funding) : null;
  // Summary first: up to three small tiles, each a tap to its section; a tile with nothing to show is left out.
  const nwLatest = networth && networth !== FAILED ? networth.latest || networth.first : null;
  const orderCount = exec && (isPresident(o) || isGovernor(o)) && ok(orders) ? ok(orders).counts.executive_order || 0 : 0;
  const voteTotal = !exec && counts ? counts.total || 0 : 0;
  const tile = (href, num, label, mode = "") => `<a class="stat head-stat" href="${href}"${mode}><span class="stat-num">${esc(num)}</span><span class="stat-label">${esc(label)}</span></a>`;
  // No amount: why, from the records only (moneyGlances(), the same rule as Your representatives), as the tile's text.
  const noAmount = !(glance && glance.amount > 0) && funding !== FAILED
    ? await loadSection("money reason", async () => (await moneyGlances(db, [o, o.rank === 2 && funding && funding.president ? funding.president : null], {
        cycle: currentCycle(),
        local: funding && funding.kind === "county" ? funding.local : null,
        history: termRecords(env, request),
      }))[o.id] || null, null)
    : null;
  const reason = noAmount && noAmount !== FAILED && !(noAmount.amount > 0) ? noAmount : null;
  const reasonTile = (r) => {
    const out = /^https?:/.test(r.href || "");
    return `<a class="stat head-stat head-stat--note" href="${esc(r.href || "#funding")}"${out ? ' target="_blank" rel="noopener"' : ""}><span class="stat-label">${esc(r.text)}${out ? " ↗" : ""}</span></a>`;
  };
  const tiles = [
    voteTotal ? tile("#votes", voteTotal.toLocaleString("en-US"), voteTotal === 1 ? "vote" : "votes") : orderCount ? tile("#votes", orderCount.toLocaleString("en-US"), orderCount === 1 ? "executive order" : "executive orders") : "",
    glance && glance.amount > 0 ? tile("#funding", shortRaised(glance.amount), glance.itemized ? "raised (itemized)" : "raised") : reason ? reasonTile(reason) : "",
    nwLatest ? tile("#more-networth", rangeText(nwLatest), "Net worth", ' data-mode-set="detailed"') : "",
  ].filter(Boolean);
  const head = `
<header class="page-head rep-head">
  ${photo
    ? `<img class="rep-photo" src="${esc(photo)}" alt="Official photo of ${esc(o.name)}" width="88" height="88" loading="lazy" onerror="this.remove()" />`
    : `<span class="rep-initials" aria-hidden="true">${esc(initials(o.name))}</span>`}
  <div class="stack-sm">
    <p class="label">${LEVEL_NAME[o.level]} · ${CHAMBER_NAME[o.chamber]}</p>
    <h1>${esc(o.name)}</h1>
    <p class="secondary">${esc(who(o))}</p>
    ${tiles.length ? `<nav class="head-stats" aria-label="At a glance">${tiles.join("")}</nav>` : ""}
  </div>
</header>`;

  const term =
    o.term_start && o.term_end ? `${esc(o.term_start)} to ${esc(o.term_end)}`
      : o.term_start ? `Since ${esc(o.term_start)}` : null;
  const overview = `
${exec && !(isPresident(o) || isGovernor(o)) ? execGlance(o, ok(orders), ok(bills), ok(nominations)) : ""}
${fold("office", "Office", kv([
    ["Office", esc(o.office)],
    ["District", exec ? null : o.district ? esc(o.district) : "Statewide"],
    ["Party", o.party ? esc(o.party) : null],
    ["Term", term],
    ["Body", body ? `<a class="inline-link" href="/bodies/${esc(body.slug)}/">${esc(body.name)}</a>` : null],
    ["Website", safeUrl(o.website) ? `<a class="inline-link" href="${esc(o.website)}" target="_blank" rel="noopener">Official site ↗</a>` : null],
  ]), { meta: o.party || "" })}
${congress && trades && trades !== FAILED && trades.committees.length ? fold("congress-committees", "Committee assignments", committeesList(trades.committees), { meta: `${trades.committees.filter((c) => !c.parent).length} committees` }) : ""}
${fold("source", "Source", `<p class="small">Last verified ${fmtDate(o.last_verified)}.</p>
  ${sourceLink(o.source_url, "Official source")}
  ${o.photo_credit ? `<p class="hint">Photo: ${esc(o.photo_credit)}</p>` : ""}`, { meta: fmtDate(o.last_verified) })}
${yearBar(url, null, { label: `See ${o.name} in an earlier year` })}`;

  const base = `/reps/${o.slug}/`;
  const totalVotes = counts ? counts.total || 0 : 0;
  const seeAllVotes = totalVotes
    ? `<a class="list-row link-row see-all card" href="${base}votes/?votes=all"><div><div class="list-title">See all ${totalVotes.toLocaleString("en-US")} votes</div><div class="list-meta">Every recorded vote, final passage and the rest, 25 at a time</div></div><span class="row-end"><span class="chev" aria-hidden="true">›</span></span></a>`
    : "";
  const voteList = votes === FAILED ? sectionError("") : votes.rows.length
    ? `<p class="small secondary">The ${votes.rows.length === 1 ? "latest final-passage vote" : `${votes.rows.length} latest final-passage votes`}.</p><ul class="plain-list vote-list card">${votes.rows.map(voteRow).join("")}</ul>${seeAllVotes}`
    : `<p class="secondary small">${o.level === "county" ? "County votes aren't loaded yet." : "No final-passage votes recorded yet."}</p>${seeAllVotes}`;

  // Four tabs for every official: About · Votes · Money · Platform.
  // What Votes and Money hold depends on the office (roleOf).
  const role = roleOf(o);
  const money = exec && !otherState && funding !== FAILED ? executiveFundingParts(o, funding, base) : null;
  // Money: one line per topic, each collapsed until tapped (a link to its id opens it).
  const sub = (id, label, html, meta = "") => fold(id, label, html, { meta });
  const appointedNote = (what) =>
    `<section class="card stack-sm"><p class="small">${what}</p><p class="small"><a class="inline-link" href="#more-disclosures">See financial disclosures and ethics agreements under Money</a></p></section>`;

  let votesHtml;
  if (role === "president" || role === "governor") {
    votesHtml = `<p class="small secondary">The ${role === "president" ? "President" : "Governor"} doesn't vote on bills. Instead, the bills that passed are signed or vetoed:</p>
  <div class="stack" id="bills">${bills === FAILED ? sectionError("") : billsTab(o, bills, base, show, offset)}</div>`;
  } else if (role === "appointed") {
    votesHtml = appointedNote(`${esc(o.office)} is an appointed office, so there are no votes to show: votes are recorded for members of Congress and the California Legislature.`);
  } else if (exec) {
    votesHtml = '<p class="secondary small">No votes are recorded for this office. ThePillory records votes in Congress and in state legislatures.</p>';
  } else {
    votesHtml = voteList;
  }

  let fundingHtml;
  if (funding === FAILED) fundingHtml = sectionError("");
  else if (role === "appointed") fundingHtml = appointedNote(`${esc(o.office)} is an appointed office, so there's no campaign money to show: appointed officials don't run campaigns.`);
  else if (otherState) fundingHtml = `<section class="card stack-sm"><p class="small">Campaign money for ${esc(STATE_NAME[o.state] || o.state)}'s officials isn't on ThePillory yet. It comes from each state's own campaign finance agency, and will be added state by state.</p><p class="hint">Members of Congress: Federal Election Commission. California: Cal-Access.</p></section>`;
  else if (exec) fundingHtml = money.funding || '<p class="secondary small">No campaign money to show for this office.</p>';
  else if (stateLegislator) fundingHtml = stateFundingTab(o, funding && funding.money, base);
  // County supervisors: their committees' local filings (NetFile), matched in the builder; otherwise the general note.
  else if (supervisor && funding && officialMoney(funding.local, o.name)) fundingHtml = `<section class="stack-sm"><h3 class="label">Campaign committees, from the county's filings</h3>${officialMoney(funding.local, o.name)}</section>`;
  else fundingHtml = fundingTab(o, supervisor ? null : funding, base);
  // The full money sentence (period, PAC share, largest industry) leads the Funding tab.
  if (glance && funding !== FAILED) fundingHtml = `<p class="money-glance money-full">${esc(glance.text)}</p>${fundingHtml}`;

  // Money, in three groups, each topic one collapsed line: campaign money (the Funding content, opened by
  // #funding), their own finances, and other reports. Never a sentence tying one group to another.
  const campaignParts = [fold("funding", "Campaign committees", fundingHtml, { meta: glance && glance.amount > 0 ? `${shortRaised(glance.amount)} raised${glance.itemized ? " (itemized)" : ""}` : reason ? reason.text : "" })];
  const ownParts = [];
  const otherParts = [];
  const recordParts = [];
  const aboutParts = [];
  const tradeCount = trades && trades !== FAILED ? (trades.summary || []).reduce((n, y) => n + (y.trades || 0), 0) : 0;
  if (trades) ownParts.push(sub("more-trades", "Stock trades", trades === FAILED ? sectionError("") : tradesSection(o, trades), trades === FAILED ? "" : tradeCount ? `${tradeCount.toLocaleString("en-US")} reported` : "None reported"));
  const nwEnd = networth && networth !== FAILED ? networth.latest || networth.first : null;
  if (networth) ownParts.unshift(sub("more-networth", "Net worth, as reported", networth === FAILED ? sectionError("") : `${networthText(networth) ? `<p class="networth-full">${esc(networthText(networth))}</p>` : ""}${networthSection(o.name, networth)}`, nwEnd ? `${rangeText(nwEnd)} (${nwEnd.year})` : "No report read yet"));
  if (congress) {
    const gm = govMoney === FAILED ? null : govMoney;
    const meta = govMoneyMeta(gm);
    otherParts.push(sub("more-earmarks", "Earmarks", govMoney === FAILED ? sectionError("") : earmarksSection(o, gm, { top: MORE_TOP, href: `${base}earmarks/` }), meta.earmarks));
    otherParts.push(sub("more-travel", "Privately paid travel", govMoney === FAILED ? sectionError("") : travelSection(o, gm, { top: MORE_TOP, href: `${base}travel/` }), meta.travel));
    otherParts.push(sub("more-foreign-agents", "Contacts reported by foreign agents", govMoney === FAILED ? sectionError("") : faraSection(o, gm, { top: MORE_TOP, href: `${base}foreign-agents/` }), meta.fara));
  }
  if (orders) recordParts.push(sub("orders", "Executive orders", orders === FAILED ? sectionError("") : ordersTab(o, orders, base, offset), orders === FAILED ? "" : `${(orders.counts.executive_order || 0).toLocaleString("en-US")} on record`));
  if (nominations) recordParts.push(sub("nominations", "Nominations", nominations === FAILED ? sectionError("") : nominationsTab(o, nominations, base, status, offset), nominations === FAILED ? "" : `${Object.values(nominations.counts).reduce((n, c) => n + c, 0).toLocaleString("en-US")} on record`));
  if (exec && !otherState) ownParts.push(sub("more-disclosures", "Disclosures", funding === FAILED ? sectionError("") : money.disclosures));
  if (stateLegislator) campaignParts.push(sub("more-lobbying", "Lobbying", caLobbying === FAILED ? sectionError("") : caLegislatorLobbying(o, caLobbying)));
  if (stateLegislator || supervisor) ownParts.push(sub("more-disclosures", "Disclosures", funding === FAILED ? sectionError("") : funding ? stateForm700(funding) : ""));
  if (o.level === "state" && !exec) {
    aboutParts.push(sub("committees", "Committees", committees === FAILED ? sectionError("") : committees.length
      ? `<div class="card"><ul class="plain-list">${committees.map((c) => `<li class="list-row"><span class="list-title">${esc(c.name)}</span><span class="row-end">${sourceLink(c.source_url)}</span></li>`).join("")}</ul></div><p class="hint">From Open States, refreshed weekly.</p>`
      : '<p class="secondary small">No committee assignments loaded for this legislator.</p>'));
  }

  // Quick mode: who they are, the job, the latest votes, their own words, the money in one line.
  const recent = votes !== FAILED && votes.rows ? votes.rows.slice(0, 3) : [];
  const excerpt = ownWords && ownWords !== FAILED && ownWords.pages && ownWords.pages[0];
  const simple = simpleCard({
    lines: [
      ["Their job", esc(jobSentence(o, STATE_NAME[o.state] || ""))],
      ["Latest votes", recent.length ? `<ul class="simple-list">${recent.map((v) => `<li>${voteLinePlain(v)}</li>`).join("")}</ul>` : ""],
      ["In their own words", excerpt ? `<div class="stack-xs"><p class="promise-quote">“${esc(excerpt.excerpt)}”</p><p class="small">${sourceNote(excerpt.url, excerpt.title || "Their issues page")}</p></div>` : ""],
      ["Stock trades", trades && trades !== FAILED ? quickTradesLine(trades.summary) : ""],
      ["Money", glance ? `<a class="money-glance" href="#funding" data-mode-set="detailed">${esc(glance.text)} ›</a>` : ""],
    ],
    source: `Votes from the official record of each vote${glance ? `; money from ${glance.source}` : ""}. <a class="inline-link" href="${SIMPLE_METHOD}">How Quick mode works</a>`,
    jump: "about",
  });
  const tab = (k, label) => `<a role="tab" id="tab-${k}" href="#${k}" aria-controls="${k}">${label}</a>`;
  const group = (id, title, parts) => (parts.length ? `<section class="stack-sm" aria-labelledby="h-${id}"><h2 class="label" id="h-${id}">${title}</h2>${parts.join("")}</section>` : "");
  const moneyHtml = [group("money-campaign", "Campaign money", campaignParts), group("money-own", "Their own finances", ownParts), group("money-other", "Other reports", otherParts)].join("");
  const main = `<div class="simple-scope">${head}
${simple}
<div class="rep-tabs stack" data-tabs>
  <nav class="tabs tabs--rep" role="tablist" aria-label="Sections">
    ${tab("about", "About")}${tab("votes", "Votes")}${tab("money", "Money")}${tab("platform", "Platform")}
  </nav>
  <div class="stack" role="tabpanel" id="about" aria-labelledby="tab-about">${overview}${aboutParts.join("")}</div>
  <div class="stack" role="tabpanel" id="votes" aria-labelledby="tab-votes">${votesHtml}${recordParts.join("")}</div>
  <div class="stack" role="tabpanel" id="money" aria-labelledby="tab-money">${moneyHtml}</div>
  <div class="stack" role="tabpanel" id="platform" aria-labelledby="tab-platform">${promises === FAILED || ownWords === FAILED ? sectionError("") : platformTab(o, promises, ownWords, { env, url })}</div>
</div>
</div>`;
  return page(o.name, main, { tab: "reps", back: ["Reps", "/reps/"], partial });
}

// A rep's page is the same for every visitor: kept at the edge for a few
// minutes. The Reps list is too, for visitors without saved districts.
const REPS_CACHE_SECONDS = 300;

export const onRequestGet = guard(async (context) => {
  const url = new URL(context.request.url);
  const parts = (context.params.path || []).filter(Boolean);
  if (parts.length === 0) {
    const d = districtsFromCookie(context.request);
    const vs = visitorState(context.request, d);
    if (d) return list(context.env, url, context.request, vs);
    // One copy per state "Your representatives" shows (and one without), never kept by browsers.
    return edgeCached(context, REPS_CACHE_SECONDS, () => list(context.env, url, context.request, vs), {
      variant: vs ? vs.st : "none",
      clientCache: "private, no-cache",
    });
  }
  if (parts.length === 1) {
    if (!url.pathname.endsWith("/")) return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
    return edgeCached(context, REPS_CACHE_SECONDS, () => profile(context.env, parts[0], url, context.request));
  }
  if (parts.length === 2 && parts[1] === "trades") {
    if (!url.pathname.endsWith("/")) return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
    return edgeCached(context, REPS_CACHE_SECONDS, () => tradesPage(context.env, parts[0], url));
  }
  // The full lists behind "See all": every vote, each funding list, earmarks, travel, foreign agents' contacts.
  const sub = parts.length === 2 && SUB_PAGES[parts[1]] ? parts[1] : parts.length === 3 && parts[1] === "funding" && FUNDING_LISTS[parts[2]] ? `funding/${parts[2]}` : null;
  if (sub) {
    if (!url.pathname.endsWith("/")) return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
    return edgeCached(context, REPS_CACHE_SECONDS, () => subPage(context.env, parts[0], sub, url));
  }
  return notFound("No page at this address.", "reps", ["Reps", "/reps/"]);
}, { tab: "reps" });

const SUB_PAGES = { votes: "Votes", earmarks: "Earmarks", travel: "Privately paid travel", "foreign-agents": "Contacts reported by foreign agents" };

/**
 * A "See all" page of an official's record:
 *   /reps/<slug>/votes/?votes=all&page=N         every vote, 25 a page (final passage only without votes=all)
 *   /reps/<slug>/funding/<pacs|industries|employers>/?cycle=&offset=   one funding list, 25 at a time
 *   /reps/<slug>/earmarks/, travel/, foreign-agents/   members of Congress
 */
async function subPage(env, slug, sub, url) {
  if (!env.DB) return notLoaded("Reps", "reps", false, ["Reps", "/reps/"]);
  const db = env.DB;
  const o = await officialBySlug(db, slug);
  if (!o) return notFound("No official at this address.", "reps", ["Reps", "/reps/"]);
  const base = `/reps/${o.slug}/`;
  const congress = o.chamber === "us-house" || o.chamber === "us-senate";
  const done = (title, hash, body, partial = false) =>
    page(`${o.name}: ${title}`, `
<header class="page-head"><h1>${esc(title)}</h1><p class="subtitle">${esc(o.name)} · ${esc(o.office || "")}</p></header>
${body}`, { tab: "reps", back: [o.name, `${base}#${hash}`], partial });

  if (sub === "votes") {
    if (isExecutive(o)) return notFound("No recorded votes for this office.", "reps", [o.name, base]);
    const all = url.searchParams.get("votes") === "all";
    const pageNum = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
    const [counts, votes] = await Promise.all([
      loadSection("rep vote counts", () => voteCounts(db, o.id), {}),
      loadSection("rep votes page", () => votesFor(db, o.id, { all, limit: VOTES_PER_PAGE, offset: (pageNum - 1) * VOTES_PER_PAGE }), { rows: [], more: false }),
    ]);
    const href = (n) => `${base}votes/?${all ? "votes=all&" : ""}page=${n}`;
    const nav = votes === FAILED ? "" : `<nav class="pager">${pageNum > 1 ? `<a class="btn" href="${href(pageNum - 1)}">Newer</a>` : ""}${votes.more ? `<a class="btn" href="${href(pageNum + 1)}">Older</a>` : ""}</nav>`;
    const body = `${voteFilter(`${base}votes/`, all, counts === FAILED ? null : counts)}
${votes === FAILED ? sectionError("") : votes.rows.length ? `<ul class="plain-list vote-list card">${votes.rows.map(voteRow).join("")}</ul>${nav}` : `<p class="secondary small">${all ? "No recorded votes yet." : "No final-passage votes recorded yet. Try “All votes”."}</p>`}`;
    return done(pageNum > 1 ? `Votes, page ${pageNum}` : "Votes", "votes", body, anyFailed(counts, votes));
  }

  if (sub.startsWith("funding/")) {
    const kind = sub.slice(8);
    if (o.level !== "federal" || isExecutive(o)) return notFound("No FEC lists for this office.", "reps", [o.name, base]);
    const cycle = parseInt(url.searchParams.get("cycle") || "", 10) || currentCycle();
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    const list = await loadSection("rep funding list", () => fundingList(db, o.id, kind, cycle, offset), { rows: [], more: false });
    const more = list !== FAILED && list.more
      ? `<a class="btn btn--block load-more" href="${base}funding/${kind}/?cycle=${cycle}&offset=${offset + LIST_PER_PAGE}" data-load-more="funding-list">Load more</a>`
      : "";
    const body = `<p class="small secondary">${cycle - 1}–${cycle}, as reported to the Federal Election Commission, largest first${offset ? `, from number ${offset + 1}` : ""}.${kind === "industries" ? " Approximate: industries are assigned by keywords in PAC and employer names." : ""}${kind === "employers" ? " An employer is listed only when 3 or more donors named it; individual donors are never listed." : ""}</p>
${list === FAILED ? sectionError("") : list.rows.length ? `<div class="card" id="funding-list">${fundingListRows(kind, list.rows)}</div>${more}` : '<p class="secondary small">None reported.</p>'}
<p class="hint"><a class="tap" href="/about/methodology/#funding">How funding is shown</a></p>`;
    return done(FUNDING_LISTS[kind], "funding", body, list === FAILED);
  }

  if (!congress) return notFound("This list is for members of Congress.", "reps", [o.name, base]);
  const gm = await loadSection("rep government money", () => memberGovMoney(db, o.id), null);
  const section = sub === "earmarks" ? earmarksSection : sub === "travel" ? travelSection : faraSection;
  return done(SUB_PAGES[sub], `more-${sub}`, gm === FAILED ? sectionError("") : section(o, gm), gm === FAILED);
}

// /reps/<slug>/trades/?offset=N: the next page of a member's trades ("Load more" appends it in place).
async function tradesPage(env, slug, url) {
  if (!env.DB) return notLoaded("Stock trades", "reps");
  const o = await officialBySlug(env.DB, slug);
  if (!o || !["us-house", "us-senate", "us-executive"].includes(o.chamber)) return notFound("No member of Congress or the executive branch at this address.", "reps", ["Reps", "/reps/"]);
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
  const pg = await loadSection("rep trades page", () => memberTrades(env.DB, o.id, offset), null);
  const more = pg && pg !== FAILED && pg.more ? `<a class="btn btn--block load-more" href="/reps/${esc(o.slug)}/trades/?offset=${offset + TRADES_PER_PAGE}" data-load-more="trade-list">Load more</a>` : "";
  const main = `
<header class="page-head"><h1>Stock trades</h1><p class="subtitle">${esc(o.name)}${offset ? `, from number ${offset + 1}` : ""}, newest first.</p></header>
${pg === FAILED || !pg ? sectionError("") : `<div class="card compact-list" id="trade-list">${pg.rows.map((t) => tradeRow(t)).join("") || '<p class="secondary small cr-empty">No more trades.</p>'}</div>`}
${more}
<p class="hint"><a class="inline-link" href="${TRADES_METHOD}">How trades are recorded</a></p>`;
  return page(`${o.name}: stock trades`, main, { tab: "reps", back: [o.name, `/reps/${o.slug}/#more-trades`], partial: pg === FAILED });
}

// ---------------------------------------------------------------------------
// "Something wrong?" on a promise: no account; Turnstile plus a daily limit per
// visitor (a daily-rotating hash, never the address). The flag goes to the
// review queue and the promise shows "Under review" until a person resolves it.

const FLAGS_PER_VISITOR = 5; // per day, shared with the analysis flags

async function promiseFlag(context, slug, id) {
  const { request, env } = context;
  const url = new URL(request.url);
  const back = (q) => Response.redirect(`${url.origin}/reps/${encodeURIComponent(slug)}/?${q}#promise-${id}`, 303);
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return new Response("Refused", { status: 403 });
  if (!env.DB || !turnstileReady(env)) return back("error=closed");
  const form = await request.formData();
  if (!(await verifyTurnstile(env, form.get("cf-turnstile-response"), request.headers.get("CF-Connecting-IP")))) return back("error=turnstile");
  const reason = String(form.get("reason") || "");
  if (!FLAG_REASONS.some(([v]) => v === reason)) return back("error=invalid");
  const db = env.DB;
  const p = await db
    .prepare("SELECT p.id FROM promises p JOIN officials o ON o.id = p.official_id WHERE p.id = ? AND o.slug = ? AND p.review IN ('auto', 'approved')")
    .bind(id, slug)
    .first();
  if (!p) return back("error=invalid");
  const visitor = await visitorHash(env, request);
  if ((await actionsToday(db, "flag", visitor)) >= FLAGS_PER_VISITOR) return back("error=limit");
  const note = String(form.get("note") || "").replace(/\s+/g, " ").trim().slice(0, 1000);
  await db.batch([db.prepare("INSERT INTO promise_flags (promise_id, reason, note) VALUES (?, ?, ?)").bind(id, reason, note), recordAction(db, "flag", visitor)]);
  return back("sent=promise-flag");
}

export async function onRequestPost(context) {
  const parts = (context.params.path || []).filter(Boolean);
  if (parts.length === 4 && parts[1] === "promises" && /^\d+$/.test(parts[2]) && parts[3] === "flag") {
    try {
      return await promiseFlag(context, decodeURIComponent(parts[0]), parseInt(parts[2], 10));
    } catch (err) {
      if (/no such table|no such column/i.test(String(err && err.message))) return new Response("Not available yet", { status: 503 });
      throw err;
    }
  }
  return new Response("Not found", { status: 404 });
}
