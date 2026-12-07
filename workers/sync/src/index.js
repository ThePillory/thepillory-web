// Sync Worker entry point.
//
//   scheduled                 the daily Cron Trigger (see wrangler.toml) starts a run.
//   GET/POST /run?token=…     starts a run and answers immediately with "started".
//   GET/POST /analyze?token=… starts only the constitutional-analysis step (see src/analysis/).
//   GET      /status?token=…  progress of the current or last run, row counts, and recent log rows.
//
// The token is the SYNC_TOKEN secret. Both routes refuse to run without it.
//
// Runs happen in the background, inside a Durable Object (SyncRunner), because a
// Worker can only keep working ~30 seconds after it responds. The Durable Object
// works in rounds (each up to ~12 minutes, via its alarm), keeps going on its own
// while a round stops at the request/time budget, and never runs two syncs at once.
// After the sync rounds, it drafts constitutional analyses for new bills, also
// in rounds, capped per day (ANALYSIS_DAILY_LIMIT).
import { noteInterrupted } from "./run-state.js";
import { stepDue, stepRecord, STEP_CADENCE } from "./cadence.js";
import { EmailRunner } from "./email/runner.js";
import { everyMinute } from "./email/send.js";
import { CRONS as EMAIL_CRONS, isSendTime, comingSunday, pacific } from "./email/schedule.js";
import { syncOtherStateVotes } from "./state-votes-api.js";
import { syncAllStateOfficials } from "./states-officials.js";
import { statusReport, recordStatusCounts, countsDue, BUSY } from "./status.js";
import { syncExecutiveOfficials, syncExecutiveOrders, syncBillOutcomes, syncNominations } from "./executive/sync.js";
import { DurableObject } from "cloudflare:workers";
import { ensureSchema, log } from "./db.js";
import { Budget, redact, getState, setState, isTemporary } from "./util.js";
import { syncCounty } from "./county.js";
import { syncStateOfficials, syncStateVotes } from "./openstates.js";
import { syncFederalOfficials, syncSenateClasses, syncHouseVotes } from "./congress.js";
import { syncSenateVotes } from "./senate.js";
import { runAnalysis, analysisSince } from "./analysis/index.js";
import { syncBillPassages } from "./passages/sync.js";
import { syncDischargePetitions } from "./passages/petitions.js";
import { syncCountyMeetings } from "./meetings/county.js";
import { syncStateHearings } from "./meetings/state.js";
import { withD1Retry, isTransient } from "./d1retry.js";
import { syncFederalFunding, syncFederalLobbying, syncCommitteeBills, syncLobbyContributions, committeesPending } from "./funding/sync.js";
import { syncExecutiveFunding } from "./funding/executive.js";
import { syncDarkMoney, syncSignerOrgs } from "./funding/darkmoney-sync.js";
import { setStep } from "./ai-usage.js";
import { syncSummaries, buildSummaries } from "./summaries.js";
import { syncCandidatePlatforms } from "./promises/candidates-sync.js";
import { syncPlainSummaries } from "./plain/sync.js";
import { syncScannedTrades } from "./trades/scan-sync.js";
import { syncIssuesPages } from "./promises/finder-sync.js";
import { syncOrderTexts, syncOrderCourts } from "./executive/orders-sync.js";
import { syncSourceHealth, syncArchiveSources, syncSourceCopies } from "./health/sync.js";
import { syncCoverageGaps } from "./coverage/gaps.js";
import { newTally, meteredEnv } from "./usage/meter.js";
import { recordStepUsage, syncUsageCheck } from "./usage/sync.js";
import { syncHistoryOfficials, syncHistoryOrders, syncHistoryFunding, syncHistoryNominations, syncHistoryVotes, syncLawVotes } from "./history/sync.js";

// Order matters: officials before votes; state officials first because the
// Open States lookup also detects the U.S. House district. State hearings come
// before state votes, which can use up the Open States daily cap. County
// meetings come next: the county portal asks for a minute between requests.
// Steps that run whatever their cadence while something they load has never been loaded (once; then
// the cadence again): federal-funding while any funded official's committees for the current period
// haven't been read (official_committees, migrations 0054 and 0055).
const CATCH_UP = { "federal-funding": committeesPending };

const STEPS = [
  ["county-officials", syncCounty],
  ["state-officials", syncStateOfficials],
  // Every other state's legislators and statewide officers, weekly, from
  // data/states/people/ (src/states-officials.js); no Open States API requests.
  ["all-state-officials", syncAllStateOfficials],
  ["federal-officials", syncFederalOfficials],
  // Which Senate seat each senator holds (class), weekly, from congress-legislators.
  ["senate-classes", syncSenateClasses],
  ["executive-officials", syncExecutiveOfficials],
  ["state-hearings", syncStateHearings],
  ["house-votes", syncHouseVotes],
  ["senate-votes", syncSenateVotes],
  ["state-votes", syncStateVotes],
  // Money first (December 2026): the executive branch's money and disclosures, then members of
  // Congress's campaign money, right after the officials and the Congress and California votes, so
  // they get time in a run's first round. When they ran near the end, every round's time was gone
  // before they started ("run time limit reached", 0 members read). Both stop at the round's time
  // budget and continue in the next round.
  ["executive-funding", syncExecutiveFunding],
  ["federal-funding", syncFederalFunding],
  // Daily updates for the states bulk-loaded from Open States' session files
  // (src/state-votes-api.js), after California's, within STATE_VOTES_API_DAILY.
  ["other-state-votes", syncOtherStateVotes],
  ["county-meetings", syncCountyMeetings],
  // After the votes: California outcomes are looked up for bills that passed both houses.
  ["bill-outcomes", syncBillOutcomes],
  // Passage by voice vote or unanimous consent, and what is on record about those bills (src/passages/).
  ["bill-passages", (env, db, budget) => syncBillPassages(env, db, budget, { since: analysisSince(env) })],
  ["discharge-petitions", syncDischargePetitions],
  ["executive-orders", syncExecutiveOrders],
  ["nominations", syncNominations],
  // Each executive order's text and the authority it claims (read once), and
  // court records on CourtListener that mention it (src/executive/orders-sync.js).
  ["order-texts", syncOrderTexts],
  ["order-courts", syncOrderCourts],
  // Dark money (src/funding/darkmoney-sync.js): outside spenders' donors that are
  // organizations, nonprofits' IRS records, and electioneering communications.
  ["dark-money", syncDarkMoney],
  // Ballot measure signers' organizations: their IRS record, once each (same file).
  ["measure-signer-orgs", syncSignerOrgs],
  // Officials' Issues and Priorities pages, found by following links from their
  // own websites (src/promises/finder-sync.js), a few dozen officials a day.
  ["issues-pages", syncIssuesPages],
  // Candidates' Platform tab: the same finder and excerpt rules on the campaign
  // website in each candidate's FEC filing (src/promises/candidates-sync.js).
  ["candidate-platforms", syncCandidatePlatforms],
  // Quick mode's plain "What it does" lines, rewritten from summaries the site
  // already shows and checked in code (src/plain/), PLAIN_DAILY a day.
  ["plain-summaries", syncPlainSummaries],
  // Scanned OGE Form 278-T reports, read twice by AI and checked in code; agreed
  // rows wait for a person on /admin/review/trades/ (src/trades/), SCANNED_TRADES_DAILY (5) a day, read in chunks of SCAN_CHUNK_ROWS and judged row by row.
  ["scanned-trades", syncScannedTrades],
  // Bills a committee acted on (Congress.gov), so federal-lobbying searches them
  // too, then LD-203 contributions to members (LDA_CONTRIB_DAILY), then the
  // bill searches.
  ["committee-bills", syncCommitteeBills],
  ["lobbying-contributions", syncLobbyContributions],
  ["federal-lobbying", syncFederalLobbying],
  // The Time Machine: past officeholders, executive orders, money, confirmations
  // and votes, a little each day (HISTORY_DAILY_REQUESTS), newest first.
  ["history-officials", syncHistoryOfficials],
  ["history-orders", syncHistoryOrders],
  ["history-funding", syncHistoryFunding],
  ["history-nominations", syncHistoryNominations],
  ["history-votes", syncHistoryVotes],
  // Every recorded vote on the laws listed in data/taxes/corporate-tax-laws.json (the company tax
  // pages' "The laws that set these taxes"), read once each, ahead of the history above.
  ["law-votes", syncLawVotes],
  // The completeness check, weekly, after the money and disclosure steps: every official's facts that
  // exist at the source but aren't on the site, for /admin/health/ and one email to ALERT_TO
  // (src/coverage/gaps.js, docs/data-sync.md "Source health"). Reads what the steps above stored.
  ["coverage-gaps", (env, db, budget) => syncCoverageGaps(env, db, budget, { steps: STEPS.map(([name]) => name) })],
  // What the pages show, precomputed from everything above (src/summaries.js).
  // Rebuilt only when the votes, bills, outcomes or relevance checks changed.
  ["page-summaries", syncSummaries],
  // Last: every source's health once a day (did it run, is it fresh, did its
  // shape change, do re-fetched records still match, do links still open), with
  // an email only when one isn't healthy; then source links saved to the
  // Internet Archive and key documents copied to R2, each capped per day
  // (src/health/, docs/data-sync.md "Source health").
  ["source-health", syncSourceHealth],
  ["archive-sources", syncArchiveSources],
  ["source-copies", syncSourceCopies],
  // Then what Cloudflare usage costs: the month so far and projected, one email when it passes
  // USAGE_ALERT_DOLLARS or a day jumps (src/usage/, docs/data-sync.md "What Cloudflare costs").
  ["usage-check", syncUsageCheck],
];

// Stop starting new requests after this. Cloudflare stops one alarm after 15 minutes; the rest is
// headroom for the round's last writes, a request already under way and D1's overload retries
// (src/d1retry.js, about 2 minutes), so a round always gets to schedule the next one.
const ROUND_MS = 10 * 60 * 1000;
const MAX_ROUNDS = 20; // safety cap on automatic continuation per run
const MAX_ANALYSIS_ROUNDS = 10; // same, for the analysis step
const STALE_MS = 20 * 60 * 1000; // a round that hasn't finished after this is treated as dead
// A whole run (sync, analysis and summaries rounds) longer than this is finished, and the daily cron
// replaces it: an analysis round cut off at the 15-minute limit again and again restarted from its safety
// alarm with no cap, each time looking "already running", so no daily run started (Nov 30 to Dec 2, 2026).
const RUN_MAX_MS = 6 * 60 * 60 * 1000;
// Each round first sets an alarm this far ahead, past the 15-minute alarm limit: a round
// that finishes replaces it, and a round that's killed (over the limit) is picked up by it,
// so the rest of the run still happens (within MAX_ROUNDS / MAX_ANALYSIS_ROUNDS).
const SAFETY_ALARM_MS = 16 * 60 * 1000;
// No step starts with less than this left in the round (the same margin Budget keeps before a request).
const STEP_START_MIN_MS = 5000;
// The page summaries step starts only with this much of a round left (it takes minutes).
const SUMMARIES_ROUND_MIN_MS = 5 * 60 * 1000;
// What a round's line in /status says about how it ended.
const ENDED = {
  continued: "stopped at its time budget; the next round started",
  temporary: "stopped on a temporary error; the next round starts in a few minutes",
  done: "finished: nothing left for another round",
  max: `finished with work left after ${MAX_ROUNDS} rounds`,
  cut: "cut off at Cloudflare's 15-minute limit before it finished; the next round continued",
  error: "ended the run with an error",
};
// The run's own lines in sync_log (a round cut off, an error that ended a run), so it's never silent.
const RUN_STEP = "sync-run";
// How many times in one run a step that stopped on a temporary error is tried (then tomorrow's run).
const TEMP_TRIES = 2;

// A step that finished earlier in this run (ok, skipped or failed) isn't run again in the run's
// later rounds: those rounds exist only for the steps that stopped at a budget, and running every
// step's "anything new?" check again each round (up to 20 a day) was most of the sync's D1 reads.
// The page summaries are the exception: they're built from everything above, at most hourly.
const EVERY_ROUND = new Set(["page-summaries"]);

export async function runSync(rawEnv, { trigger, deadlineMs, runId, doneSteps = [], ranSteps = [], tempTries = {}, steps = STEPS }) {
  if (!rawEnv.DB) throw new Error("D1 binding DB is missing (see wrangler.toml)");
  const env = withD1Retry(rawEnv); // temporary D1 errors are retried (src/d1retry.js)
  await ensureSchema(env.DB);
  // The big tables' counts for /status (src/status.js; /status never counts them itself): at the start
  // of a round, while the round has all its time, at most every few hours. Never at a round's end: a
  // round ends near Cloudflare's 15-minute limit for one alarm, and counting millions of rows there
  // (plus D1's overload retries) cut every run off after its first round, so no analysis, topics or
  // agenda summaries ran from about Nov 21 to Nov 28, 2026.
  try {
    if (await countsDue(env.DB)) await recordStatusCounts(env.DB);
  } catch (err) {
    console.warn(`status counts: ${redact(`${err.name}: ${err.message}`)}`);
  }
  // The page summaries are built at the end of each round; on a database where
  // they've never been built (just after migration 0010), build them first, so
  // the Laws page doesn't wait a whole round.
  if (!(await getState(env.DB, "summaries_fingerprint"))) {
    try {
      const r = await buildSummaries(env.DB);
      console.log(`page summaries (first build): ${r.message}`);
    } catch (err) {
      console.error(`page summaries (first build) failed: ${redact(`${err.name}: ${err.message}`)}`);
    }
  }
  const run = { id: runId || crypto.randomUUID(), trigger };
  const budget = new Budget(env, deadlineMs);
  const summary = [];
  const day = new Date().toISOString().slice(0, 10);
  const done = new Set(doneSteps);
  // Steps that have run at least once in this run, and how many times each stopped on a temporary error.
  const ran = new Set(ranSteps);
  const tries = { ...tempTries };
  // Steps this round never started because its time was used up: the next round runs them.
  const unstarted = [];
  let startedOne = false;
  // A later round runs the steps that haven't had a turn yet this run first, in their usual order, then the
  // ones continuing. Otherwise the same few long steps that stop at the budget each round (federal-funding,
  // a meetings site that keeps timing out) used every round's time and the steps after them never ran
  // (coverage-gaps, page-summaries, source health and the usage check, Nov 30, 2026).
  const order = ran.size ? [...steps.filter(([n]) => !ran.has(n)), ...steps.filter(([n]) => ran.has(n))] : steps;
  for (const [step, fn] of order) {
    if (done.has(step) && !EVERY_ROUND.has(step)) continue; // finished earlier in this run: nothing logged, nothing read
    // The round's time is used up: start nothing more (nothing logged, nothing read). Starting steps
    // past the deadline let the page summaries begin near the end of a round and run past Cloudflare's
    // 15-minute limit for one alarm, which cut every run off after its first round (Nov 28–30, 2026).
    // A round always starts at least one step, so every round makes progress.
    if (startedOne && budget.timeLeft() < STEP_START_MIN_MS) {
      if (!EVERY_ROUND.has(step)) unstarted.push(step);
      continue;
    }
    // The page summaries take minutes: started only with SUMMARIES_ROUND_MIN_MS left in the round. They're
    // also built in a round of their own at the end of every run (SyncRunner, the "summaries" phase).
    if (step === "page-summaries" && budget.timeLeft() < SUMMARIES_ROUND_MIN_MS) continue;
    startedOne = true;
    const started = new Date().toISOString();
    const before = budget.used;
    let result;
    let tally = null;
    // How often the step runs (src/cadence.js): weekly steps, filing windows, history loaded in full.
    const scheduled = step in STEP_CADENCE;
    const cadenceState = scheduled ? JSON.parse((await getState(env.DB, `cadence_${step}`)) || "null") || {} : null;
    let due = scheduled ? stepDue(step, day, cadenceState) : { run: true };
    // Something never loaded runs whatever the cadence, once (CATCH_UP): e.g. new federal committees (migration 0055).
    if (!due.run && CATCH_UP[step] && (await CATCH_UP[step](env.DB))) due = { run: true, catchUp: true };
    // A step that failed waits for the next day's run instead of failing again
    // every round. A manual run (/run) retries a step that failed in an
    // earlier run today, e.g. after a fix is deployed.
    const failed = JSON.parse((await getState(env.DB, `step_failed_${step}`)) || "null");
    if (failed && failed.day === day && (failed.run === run.id || trigger === "cron")) {
      result = { status: "skipped", message: `failed earlier today (${failed.message}); tried again in tomorrow's run or a manual run` };
    } else if (!due.run) {
      result = { status: "skipped", message: due.message };
    } else {
      try {
        setStep(step);
        // The step's D1 rows read and written, counted (src/usage/meter.js) and kept per day in usage_steps.
        tally = newTally();
        const stepEnv = meteredEnv(env, tally);
        result = await fn(stepEnv, stepEnv.DB, budget);
        if (due.catchUp && result) result = { ...result, message: `catch-up outside the cadence (never loaded): ${result.message || ""}` };
      } catch (err) {
        if (err && err.name === "BudgetExhausted") {
          // The round's time ran out inside the step: it stopped at its budget (not a failure for the
          // day) and continues in the next round.
          result = { status: "partial", message: redact(err.message) };
        } else if (isTemporary(err)) {
          // A rate limit or an unavailable server, still failing after the
          // retries: not a failure for the day. The step keeps its place and is
          // tried again in a later round (TEMPORARY_RETRY_MS).
          result = { status: "partial", message: redact(`temporary error, tried again later: ${err.name}: ${err.message}`) };
          console.warn(`[${run.id}] ${step}: ${result.message}`);
        } else {
          // Logged, never swallowed: one failing source doesn't stop the others.
          result = { status: "error", message: redact(`${err.name}: ${err.message}`) };
          console.error(`[${run.id}] ${step}: ${result.message}`);
          await setState(env.DB, `step_failed_${step}`, JSON.stringify({ day, run: run.id, message: result.message.slice(0, 300) }));
        }
      }
    }
    await log(env.DB, run, step, result.status, budget.used - before, result.message, started);
    if (tally) await recordStepUsage(env.DB, day, step, tally);
    tally = null;
    if (scheduled && due.run) {
      const next = stepRecord(step, day, result, cadenceState);
      if (JSON.stringify(next) !== JSON.stringify(cadenceState)) await setState(env.DB, `cadence_${step}`, JSON.stringify(next));
    }
    // Only a step stopped by this round's budget or a temporary error has more to do today; one
    // at a daily limit continues tomorrow.
    ran.add(step);
    // A temporary error gets one more try in this run; a second one waits for tomorrow's run (a source that's
    // down kept retrying for minutes every round).
    const temp = result.status === "partial" && /^temporary error/.test(result.message || "");
    if (temp) tries[step] = (tries[step] || 0) + 1;
    if (result.status !== "partial" || !/request budget used up|run time limit reached|temporary error/.test(result.message || "") || (temp && tries[step] >= TEMP_TRIES)) done.add(step);
    summary.push({ step, ...result, requests: budget.used - before });
  }
  const temporary = summary.filter((s) => s.status === "partial" && /^temporary error/.test(s.message || "") && !done.has(s.step));
  const partialVotes = summary.filter((s) => (s.step.endsWith("-votes") || ["county-meetings", "bill-outcomes", "bill-passages", "discharge-petitions", "executive-orders", "nominations", "order-texts", "order-courts", "executive-funding", "dark-money", "federal-funding", "committee-bills", "lobbying-contributions", "federal-lobbying", "scanned-trades"].includes(s.step)) && s.status === "partial");
  const stoppedAtBudget = summary.filter((s) => s.status === "partial" && /request budget used up|run time limit reached/.test(s.message || ""));
  return {
    run_id: run.id,
    trigger,
    requests_used: budget.used,
    steps: summary,
    unstarted,
    more_to_do: partialVotes.length > 0 || temporary.length > 0 || unstarted.length > 0,
    // Worth another round now if any step stopped at this round's request or time budget, or the
    // round's time ran out before a step started. A daily limit (Open States) resets tomorrow; the
    // daily cron picks it up.
    continue_now: stoppedAtBudget.length > 0 || unstarted.length > 0,
    // A step that stopped on a temporary error (after its retries) gets another
    // round after a pause, rather than waiting for tomorrow.
    retry_later: temporary.map((s) => s.step),
    retries: budget.retries || 0,
    done_steps: [...done],
    ran_steps: [...ran],
    temp_tries: tries,
  };
}

// The secrets the sync uses: whether each is set (never its value), plus any
// set name that looks like one but isn't spelled the same (a stray space, a
// different case, FEC_KEY…), so a mistyped secret shows up in /status.
const SECRETS = ["CONGRESS_API_KEY", "FEC_API_KEY", "OPENSTATES_API_KEY", "ANTHROPIC_API_KEY", "COURTLISTENER_API_TOKEN", "LDA_API_KEY", "SYNC_TOKEN"];
export function keyReport(env) {
  const names = [];
  for (const k in env || {}) names.push(k);
  const set = Object.fromEntries(SECRETS.map((k) => [k, typeof env[k] === "string" && env[k].trim().length > 0]));
  const norm = (k) => k.trim().toUpperCase().replace(/[^A-Z]/g, "");
  const setting = /_(BASE|URL|MS|LIMIT|DAYS|SHARE|DAILY|INTERVAL)$|_MIN_/; // the Worker's own settings, not keys
  const near = names.filter((n) => !SECRETS.includes(n) && !setting.test(n.trim()) && SECRETS.some((s) => norm(n) === norm(s) || (/FEC/i.test(n) && /FEC/.test(s))));
  return {
    set,
    look_alike_names: near,
    fec_key_in_use: set.FEC_API_KEY ? "FEC_API_KEY" : set.CONGRESS_API_KEY ? "CONGRESS_API_KEY (FEC_API_KEY isn't set for this Worker)" : "none",
  };
}

function roundSummary(result, round, startedAt, ended) {
  return {
    round,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    ended,
    requests: result.requests_used,
    retries: result.retries || 0,
    steps: result.steps.map((s) => ({ step: s.step, status: s.status, requests: s.requests, message: s.message })),
  };
}

/** One instance ("main") owns all runs, so two syncs never overlap. */
export class SyncRunner extends DurableObject {
  async getState() {
    return (await this.ctx.storage.get("state")) || { running: false };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/start") {
      const trigger = url.searchParams.get("trigger") || "manual";
      // "analysis" skips the sync and only drafts analyses.
      const phase = url.searchParams.get("only") === "analysis" ? "analysis" : "sync";
      const state = await this.getState();
      const since = Date.parse(state.round_started_at || state.started_at || 0);
      // restart=1 replaces a run in progress (e.g. after a deploy, so new code takes over).
      const restart = url.searchParams.get("restart") === "1";
      const tooOld = state.running && Date.now() - Date.parse(state.started_at || 0) >= RUN_MAX_MS;
      if (state.running && Date.now() - since < STALE_MS && !restart && !tooOld) {
        return Response.json({ status: "already running", run_id: state.run_id, started_at: state.started_at, round: state.round });
      }
      const replaced = state.running ? state.run_id : null;
      // Never silent: the run being replaced gets its own line, saying where it was.
      if (replaced) {
        await this.runLine(state, "error", `Run ${state.run_id}, started ${state.started_at}, was replaced by a ${trigger} run${restart ? " (restart)" : tooOld ? " after running more than 6 hours" : " (its last round had stopped)"}; it was in the ${state.phase || "sync"} phase, round ${state.phase === "analysis" ? state.analysis_round || 0 : state.phase === "summaries" ? state.summaries_round || 0 : state.round || 0}.`);
      }
      const next = {
        running: true,
        run_id: crypto.randomUUID(),
        trigger,
        phase,
        started_at: new Date().toISOString(),
        round: 0,
        rounds: [],
        analysis_round: 0,
        analysis: null,
        outcome: null,
        error: null,
      };
      await this.ctx.storage.put("state", next);
      await this.ctx.storage.setAlarm(Date.now() + 50);
      return Response.json({ status: "started", run_id: next.run_id, started_at: next.started_at, ...(replaced ? { replaced } : {}) });
    }
    if (url.pathname === "/stop") {
      const state = await this.getState();
      if (!state.running) return Response.json({ status: "not running", run_id: state.run_id || null });
      state.running = false;
      state.outcome = "stopped by hand";
      state.finished_at = new Date().toISOString();
      await this.ctx.storage.put("state", state);
      await this.ctx.storage.deleteAlarm();
      return Response.json({ status: "stopped", run_id: state.run_id });
    }
    if (url.pathname === "/state") return Response.json(await this.getState());
    return new Response("not found", { status: 404 });
  }

  // A round that finishes after its run was stopped or replaced (/stop, /run?restart=1)
  // keeps what it saved to D1 but doesn't touch the newer state or schedule more rounds.
  async superseded(state) {
    const now = await this.getState();
    return !now.running || now.run_id !== state.run_id;
  }

  // How long a round may run before it stops starting steps: ROUND_MS, or SYNC_ROUND_MS (tests only).
  roundMs() {
    return parseInt(this.env.SYNC_ROUND_MS || "", 10) || ROUND_MS;
  }

  // One line in sync_log for the run itself (a round cut off, an error that ended the run), so a run
  // never stops silently. Best effort: the database may be the thing that failed.
  async runLine(state, status, message) {
    try {
      const db = withD1Retry(this.env).DB;
      await ensureSchema(db);
      await log(db, { id: state.run_id, trigger: state.trigger }, RUN_STEP, status, 0, redact(message), new Date().toISOString());
    } catch (err) {
      console.error(`[${state.run_id}] couldn't log the run's own line: ${redact(`${err.name}: ${err.message}`)}`);
    }
  }

  // A round that started and never finished was cut off at Cloudflare's 15-minute limit for one alarm
  // (the safety alarm started this one): kept in /status's rounds and logged to sync_log.
  async noteCutOff(state, label) {
    if (!state.round_open) return;
    const round = label === "sync" ? state.round : `${label} ${label === "analysis" ? state.analysis_round : state.summaries_round || ""}`.trim();
    state.rounds = [...(state.rounds || []), { round, started_at: state.round_started_at, finished_at: null, ended: ENDED.cut }].slice(-10);
    await this.runLine(state, "error", `Round ${round}, started ${state.round_started_at}, was cut off at Cloudflare's 15-minute limit before it finished; the run continues.`);
  }

  async alarm() {
    const state = await this.getState();
    if (!state.running) return;
    // A run that has gone on too long ends here, logged, whatever phase it's in.
    if (Date.now() - Date.parse(state.started_at || 0) >= RUN_MAX_MS) {
      state.outcome = `stopped after running more than 6 hours (in the ${state.phase || "sync"} phase)`;
      await this.runLine(state, "error", `Run ${state.run_id}, started ${state.started_at}, ${state.outcome}; the next daily run starts fresh.`);
      return this.finish(state);
    }
    if (state.phase === "analysis") return this.analysisRound(state);
    if (state.phase === "summaries") return this.summariesRound(state);
    await this.noteCutOff(state, "sync");
    state.round += 1;
    noteInterrupted(state);
    state.round_started_at = new Date().toISOString();
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + SAFETY_ALARM_MS);
    try {
      const result = await runSync(this.env, { trigger: state.trigger, deadlineMs: this.roundMs(), runId: state.run_id, doneSteps: state.done_steps || [], ranSteps: state.ran_steps || [], tempTries: state.temp_tries || {}, steps: this.steps });
      if (await this.superseded(state)) return;
      state.round_open = false;
      state.done_steps = result.done_steps;
      state.ran_steps = result.ran_steps;
      state.temp_tries = result.temp_tries;
      const more = (result.continue_now || result.retry_later.length) && state.round < MAX_ROUNDS;
      const ended = more ? (result.continue_now ? ENDED.continued : ENDED.temporary) : result.more_to_do && state.round >= MAX_ROUNDS ? ENDED.max : ENDED.done;
      state.rounds = [...(state.rounds || []), roundSummary(result, state.round, state.round_started_at, ended)].slice(-10);
      if (more) {
        // More to fetch and this round only stopped at its budget: keep going.
        // A temporary error alone (a rate limit, a server timing out) waits
        // TEMPORARY_RETRY_MS (5 minutes) first, so the source can recover.
        await this.ctx.storage.put("state", state);
        const pause = result.continue_now ? 1000 : parseInt(this.env.TEMPORARY_RETRY_MS || "300000", 10);
        await this.ctx.storage.setAlarm(Date.now() + pause);
        return;
      }
      state.outcome = result.more_to_do
        ? state.round >= MAX_ROUNDS
          ? `stopped after ${MAX_ROUNDS} rounds with work left; start another run to continue`
          : "caught up except for sources at a daily limit; the daily sync continues them"
        : "up to date";
    } catch (err) {
      if (await this.superseded(state)) return;
      state.round_open = false;
      // D1 overloaded (or another temporary D1 error) outside a step, still failing after
      // src/d1retry.js's retries: the run pauses and tries the round again, instead of ending.
      if (isTransient(err) && state.round < MAX_ROUNDS) {
        const message = redact(`temporary, round tried again: ${err.name}: ${err.message}`);
        state.rounds = [...(state.rounds || []), { round: state.round, started_at: state.round_started_at, finished_at: new Date().toISOString(), ended: ENDED.temporary, error: message }].slice(-10);
        await this.ctx.storage.put("state", state);
        await this.runLine(state, "partial", `Round ${state.round} stopped on a temporary error and is tried again in a few minutes: ${message}`);
        await this.ctx.storage.setAlarm(Date.now() + parseInt(this.env.TEMPORARY_RETRY_MS || "300000", 10));
        return;
      }
      // Caught so the alarm isn't retried in a loop; the error is in /status and in sync_log.
      state.error = redact(`${err.name}: ${err.message}`);
      state.outcome = "error";
      state.rounds = [...(state.rounds || []), { round: state.round, started_at: state.round_started_at, finished_at: new Date().toISOString(), ended: ENDED.error, error: state.error }].slice(-10);
      console.error(`[${state.run_id}] run failed: ${state.error}`);
      await this.runLine(state, "error", `Round ${state.round} ended the run with an error: ${state.error}`);
    }
    // Sync done (or failed): draft analyses for whatever bills are in D1.
    state.phase = "analysis";
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async analysisRound(state) {
    await this.noteCutOff(state, "analysis");
    // The cap counts rounds cut off at the limit too (each restarted from its safety alarm), not only finished ones.
    if ((state.analysis_round || 0) >= MAX_ANALYSIS_ROUNDS) {
      state.round_open = false;
      state.analysis = { ...(state.analysis || {}), status: state.analysis && state.analysis.status ? state.analysis.status : "stopped", note: `stopped after ${MAX_ANALYSIS_ROUNDS} analysis rounds` };
      await this.runLine(state, "partial", `Analysis stopped after ${MAX_ANALYSIS_ROUNDS} rounds; the next run continues it.`);
      state.phase = "summaries";
      await this.ctx.storage.put("state", state);
      await this.ctx.storage.setAlarm(Date.now() + 1000);
      return;
    }
    state.analysis_round = (state.analysis_round || 0) + 1;
    noteInterrupted(state);
    state.round_started_at = new Date().toISOString();
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + SAFETY_ALARM_MS);
    try {
      const r = await runAnalysis(this.env, { deadlineMs: this.roundMs(), runId: state.run_id, trigger: state.trigger });
      if (await this.superseded(state)) return;
      state.round_open = false;
      const prev = state.analysis || { drafted: 0 };
      state.analysis = {
        status: r.status,
        rounds: state.analysis_round,
        drafted: prev.drafted + r.analyzed,
        today: r.used === undefined ? null : `${r.used} of ${r.limit}`,
        agendas: r.agendas ? { drafted: ((prev.agendas && prev.agendas.drafted) || 0) + r.agendas.drafted, today: r.agendas.limit ? `${r.agendas.used} of ${r.agendas.limit}` : null } : null,
      };
      if (r.more_now && state.analysis_round < MAX_ANALYSIS_ROUNDS) {
        await this.ctx.storage.put("state", state);
        await this.ctx.storage.setAlarm(Date.now() + 1000);
        return;
      }
    } catch (err) {
      if (await this.superseded(state)) return;
      state.round_open = false;
      state.analysis = { ...(state.analysis || {}), status: "error", error: redact(`${err.name}: ${err.message}`) };
      console.error(`[${state.run_id}] analysis failed: ${state.analysis.error}`);
      await this.runLine(state, "error", `Analysis round ${state.analysis_round} failed: ${state.analysis.error}`);
    }
    // Then the page summaries, in a round of their own: built at the end of an analysis round, they ran
    // past Cloudflare's 15-minute limit for one alarm.
    state.phase = "summaries";
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  // The page summaries (the relevance checks just run decide which bills Happening now leaves out),
  // alone in a round, then the run ends. Tried twice at most if a round is cut off.
  async summariesRound(state) {
    await this.noteCutOff(state, "summaries");
    state.summaries_round = (state.summaries_round || 0) + 1;
    if (state.summaries_round > 2) {
      state.summaries = "not built: cut off twice; the next run builds them";
      return this.finish(state);
    }
    noteInterrupted(state);
    state.round_started_at = new Date().toISOString();
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + SAFETY_ALARM_MS);
    try {
      state.summaries = (await buildSummaries(withD1Retry(this.env).DB)).message;
    } catch (err) {
      if (await this.superseded(state)) return;
      state.summaries = redact(`error: ${err.name}: ${err.message}`);
      console.error(`[${state.run_id}] page summaries failed: ${state.summaries}`);
      await this.runLine(state, "error", `Page summaries at the end of the run failed: ${state.summaries}`);
    }
    if (await this.superseded(state)) return;
    state.round_open = false;
    return this.finish(state);
  }

  async finish(state) {
    state.running = false;
    state.finished_at = new Date().toISOString();
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.deleteAlarm();
  }
}


function runner(env) {
  if (!env.SYNC_RUNNER) throw new Error("Durable Object binding SYNC_RUNNER is missing (see wrangler.toml)");
  return env.SYNC_RUNNER.get(env.SYNC_RUNNER.idFromName("main"));
}

async function authorized(request, env) {
  const url = new URL(request.url);
  const header = request.headers.get("Authorization") || "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : url.searchParams.get("token") || "";
  const expected = env.SYNC_TOKEN || "";
  if (!expected || !given) return false;
  const enc = new TextEncoder();
  const a = enc.encode(given);
  const b = enc.encode(expected);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// The weekly email (docs/email.md) runs in its own Durable Object.
export { EmailRunner };
const MINUTE_CRON = "* * * * *";
function emailRunner(env) {
  if (!env.EMAIL_RUNNER) throw new Error("Durable Object binding EMAIL_RUNNER is missing (see wrangler.toml)");
  return env.EMAIL_RUNNER.get(env.EMAIL_RUNNER.idFromName("weekly"));
}

export default {
  async scheduled(event, rawEnv) {
    // Once a minute: the weekly email's confirmation emails and the website's requests.
    if (event.cron === MINUTE_CRON) {
      const env = withD1Retry(rawEnv);
      try {
        const r = await everyMinute(env, env.DB);
        if (r.confirmations || r.tests || r.invited || r.errors.length) console.log(`email minute: ${JSON.stringify(r)}`);
      } catch (err) {
        // Before migration 0048 (the daily sync applies it) there's nothing to send.
        if (!/no such table/i.test(String(err && err.message))) console.error(`email minute: ${redact(`${err.name}: ${err.message}`)}`);
      }
      return;
    }
    // Monday 00:00 and 01:00 UTC: the one that's Sunday 5 p.m. Pacific starts the weekly email.
    if (EMAIL_CRONS.includes(event.cron)) {
      const at = new Date(event.scheduledTime || Date.now());
      if (!isSendTime(at)) return;
      const res = await emailRunner(rawEnv).fetch(`https://email-runner/start?trigger=cron&week=${pacific(at).date}`);
      console.log(`weekly email: ${JSON.stringify(await res.json())}`);
      return;
    }
    const res = await runner(rawEnv).fetch("https://sync-runner/start?trigger=cron");
    console.log(`cron: ${JSON.stringify(await res.json())}`);
  },

  async fetch(request, rawEnv) {
    const env = withD1Retry(rawEnv);
    const url = new URL(request.url);
    if (!["/run", "/stop", "/analyze", "/status", "/summaries", "/email/status", "/email/run"].includes(url.pathname)) {
      return json({ ok: true, routes: ["/run?token=…", "/run?restart=1&token=…", "/stop?token=…", "/analyze?token=…", "/summaries?token=…", "/status?token=…", "/email/status?token=…", "/email/run?week=YYYY-MM-DD&token=…"] });
    }
    if (!(await authorized(request, env))) return json({ error: "unauthorized: pass ?token= or Authorization: Bearer" }, 401);

    // The weekly email: its run's state, or a run started by hand (for a week whose Sunday
    // send failed; who receives it still follows EMAIL_SENDING).
    if (url.pathname === "/email/status") return json(await (await emailRunner(env).fetch("https://email-runner/state")).json());
    if (url.pathname === "/email/run") {
      const week = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("week") || "") ? url.searchParams.get("week") : comingSunday();
      return json(await (await emailRunner(env).fetch(`https://email-runner/start?trigger=manual&week=${week}`)).json());
    }

    try {
      if (url.pathname === "/run") {
        const restart = url.searchParams.get("restart") === "1" ? "&restart=1" : "";
        const res = await runner(env).fetch(`https://sync-runner/start?trigger=manual${restart}`);
        const started = await res.json();
        return json({
          ...started,
          next:
            started.status === "already running"
              ? "A run is already going. To replace it with a fresh one (e.g. after a deploy), open /run?restart=1 (with the same token)."
              : `Working in the background. Open /status (with the same token) to follow progress.${
                  started.replaced ? " The replaced run's round in progress finishes its current requests first, then this run starts." : ""
                }`,
        });
      }

      if (url.pathname === "/stop") {
        const res = await runner(env).fetch("https://sync-runner/stop");
        return json({
          ...(await res.json()),
          next: "No more rounds will start. A round already in progress finishes its current requests (up to about 12 minutes); what it saved is kept.",
        });
      }

      // Rebuilds the page summaries (the Laws list, vote counts) now, from what's
      // already in D1. No outside requests; takes a few seconds.
      if (url.pathname === "/summaries") {
        await ensureSchema(env.DB);
  // The big tables' counts for /status (src/status.js; /status never counts them itself): at the start
  // of a round, while the round has all its time, at most every few hours. Never at a round's end: a
  // round ends near Cloudflare's 15-minute limit for one alarm, and counting millions of rows there
  // (plus D1's overload retries) cut every run off after its first round, so no analysis, topics or
  // agenda summaries ran from about Nov 21 to Nov 28, 2026.
  try {
    if (await countsDue(env.DB)) await recordStatusCounts(env.DB);
  } catch (err) {
    console.warn(`status counts: ${redact(`${err.name}: ${err.message}`)}`);
  }
        const r = await buildSummaries(env.DB, { force: true });
        await log(env.DB, { id: `summaries-${Date.now()}`, trigger: "manual" }, "page-summaries", r.status, 0, r.message, new Date().toISOString());
        return json({ ...r, next: "The Laws page shows the new list within 5 minutes (Cloudflare keeps each copy that long)." });
      }

      if (url.pathname === "/analyze") {
        const res = await runner(env).fetch("https://sync-runner/start?trigger=manual&only=analysis");
        return json({
          ...(await res.json()),
          next: "Drafting analyses in the background. Open /status (with the same token) to follow progress.",
        });
      }

      // /status: light reads only (src/status.js). The big tables' counts come from status_counts,
      // recorded once per sync round. Read without retries, so a busy database answers at once.
      const run = await (await runner(env).fetch("https://sync-runner/state")).json();
      let report = { counts: null, counts_as_of: null, recent_log: [], ai_review_flags: null };
      if (rawEnv.DB) {
        try {
          await ensureSchema(rawEnv.DB);
          report = await statusReport(rawEnv.DB);
        } catch (err) {
          if (!isTransient(err)) throw err;
          report.note = BUSY;
        }
      }
      return json({
        run: {
          status: run.running ? "running" : run.run_id ? "finished" : "never run",
          run_id: run.run_id || null,
          trigger: run.trigger || null,
          started_at: run.started_at || null,
          finished_at: run.finished_at || null,
          phase: run.phase || null,
          round: run.round || 0,
          outcome: run.outcome || null,
          analysis: run.analysis || null,
          error: run.error || null,
          // Each round: when it started and finished and how it ended (ENDED), newest last.
          rounds: run.rounds || [],
          interrupted_rounds: run.interrupted_rounds || [],
        },
        ...(report.note ? { note: report.note } : {}),
        counts: report.counts,
        counts_as_of: report.counts_as_of,
        ...(report.counts_note ? { counts_note: report.counts_note } : {}),
        keys: keyReport(env),
        ai_review_flags: report.ai_review_flags,
        recent_log: report.recent_log,
      });
    } catch (err) {
      return json({ error: redact(`${err.name}: ${err.message}`) }, 500);
    }
  },
};
