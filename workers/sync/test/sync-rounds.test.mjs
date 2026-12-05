// The sync runner's rounds (src/index.js, SyncRunner): a round that stops at its time budget always
// starts the next one, which runs what was left; a round cut off at Cloudflare's 15-minute limit, or an
// error that ends a run, is its own line in sync_log; /status's rounds say how each ended.
// node --import ./test/sql-stub.mjs --test test/sync-rounds.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SyncRunner } from "../src/index.js";

function d1(sqlite, { failOnce = null } = {}) {
  let failed = false;
  const stmt = (sql, binds = []) => {
    const check = () => {
      if (failOnce && !failed && sql.includes(failOnce)) {
        failed = true;
        throw new Error("something broke outside any step");
      }
    };
    return {
      bind: (...b) => stmt(sql, b),
      all: async () => (check(), { results: sqlite.prepare(sql).all(...binds) }),
      first: async () => (check(), sqlite.prepare(sql).get(...binds) ?? null),
      run: async () => (check(), sqlite.prepare(sql).run(...binds)),
    };
  };
  return {
    prepare: (sql) => stmt(sql),
    batch: async (s) => {
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const x of s) out.push(await x.run());
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

// The Durable Object's storage and alarm, in memory.
function fakeCtx() {
  const data = new Map();
  const ctx = {
    alarm: null,
    storage: {
      get: async (k) => structuredClone(data.get(k)),
      put: async (k, v) => void data.set(k, structuredClone(v)),
      setAlarm: async (t) => void (ctx.alarm = t),
      deleteAlarm: async () => void (ctx.alarm = null),
    },
  };
  return ctx;
}

// Start a run and fire its alarms until it finishes (as the runtime would), at most `max` alarms.
async function runToEnd(runner, ctx, max = 30) {
  await runner.fetch(new Request("https://sync-runner/start?trigger=manual"));
  for (let i = 0; i < max && ctx.alarm !== null; i++) await runner.alarm();
  return runner.getState();
}

const lines = (sqlite) => sqlite.prepare("SELECT step, status, message FROM sync_log ORDER BY id").all().map((r) => ({ ...r }));

function setup(env = {}, opts = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const ctx = fakeCtx();
  const runner = new SyncRunner(ctx, { DB: d1(sqlite, opts), ...env });
  return { sqlite, ctx, runner };
}

test("a round whose step stops on 'run time limit reached' starts round 2, which runs that step", async () => {
  const { sqlite, ctx, runner } = setup();
  const calls = [];
  runner.steps = [
    ["money", async () => {
      calls.push("money");
      return calls.filter((c) => c === "money").length === 1
        ? { status: "partial", message: "0 member-period(s) read; run time limit reached before member 1" }
        : { status: "ok", message: "540 member-period(s) read" };
    }],
    ["later", async () => (calls.push("later"), { status: "ok", message: "done" })],
  ];
  const state = await runToEnd(runner, ctx);
  assert.equal(state.running, false);
  assert.deepEqual(calls, ["money", "later", "money"], "round 2 runs only the step that stopped at the budget");
  const sync = state.rounds.filter((r) => typeof r.round === "number");
  assert.equal(sync.length, 2);
  assert.match(sync[0].ended, /time budget; the next round started/);
  assert.match(sync[1].ended, /^finished/);
  assert.ok(sync.every((r) => r.started_at && r.finished_at));
  const money = lines(sqlite).filter((l) => l.step === "money");
  assert.deepEqual(money.map((l) => l.status), ["partial", "ok"]);
  assert.equal(state.outcome, "up to date");
});

test("a step the round's time ran out before is left for the next round, not logged or failed", async () => {
  const { sqlite, ctx, runner } = setup({ SYNC_ROUND_MS: "60" });
  const calls = [];
  runner.steps = [
    ["slow", async () => {
      calls.push("slow");
      await new Promise((r) => setTimeout(r, 120));
      return { status: "ok", message: "read everything" };
    }],
    ["after", async () => (calls.push("after"), { status: "ok", message: "done" })],
  ];
  const state = await runToEnd(runner, ctx);
  assert.deepEqual(calls, ["slow", "after"], "round 1 ran slow, round 2 ran after; slow wasn't run again");
  const after = lines(sqlite).filter((l) => l.step === "after");
  assert.equal(after.length, 1, "nothing logged for a step that wasn't started");
  assert.match(state.rounds[0].ended, /next round started/);
});

test("'run time limit reached' thrown inside a step is partial, not an error that blocks it for the day", async () => {
  const { sqlite, ctx, runner } = setup();
  let n = 0;
  runner.steps = [
    ["laws", async () => {
      n += 1;
      if (n === 1) {
        const err = new Error("run time limit reached before /data/taxes/corporate-tax-laws.json");
        err.name = "BudgetExhausted";
        throw err;
      }
      return { status: "ok", message: "read" };
    }],
  ];
  await runToEnd(runner, ctx);
  assert.deepEqual(lines(sqlite).filter((l) => l.step === "laws").map((l) => l.status), ["partial", "ok"]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM sync_state WHERE key = 'step_failed_laws'").get().n, 0);
});

test("a round cut off at the 15-minute limit is logged and listed, and the run continues", async () => {
  const { sqlite, ctx, runner } = setup();
  const calls = [];
  runner.steps = [["one", async () => (calls.push("one"), { status: "ok", message: "done" })]];
  await runner.fetch(new Request("https://sync-runner/start?trigger=manual"));
  // As Cloudflare leaves it when it stops an alarm at its limit: round 1 open, never finished; the
  // safety alarm then fires.
  const state = await runner.getState();
  Object.assign(state, { round: 1, round_open: true, round_started_at: "2026-11-30T03:28:42.000Z" });
  await ctx.storage.put("state", state);
  for (let i = 0; i < 10 && ctx.alarm !== null; i++) await runner.alarm();
  const end = await runner.getState();
  assert.deepEqual(calls, ["one"], "round 2 ran");
  const cut = lines(sqlite).find((l) => l.step === "sync-run");
  assert.equal(cut.status, "error");
  assert.match(cut.message, /Round 1, started 2026-11-30T03:28:42.000Z, was cut off at Cloudflare's 15-minute limit/);
  assert.match(end.rounds[0].ended, /cut off/);
  assert.equal(end.rounds[1].round, 2);
});

test("an error that ends a run is its own line in sync_log", async () => {
  const { sqlite, ctx, runner } = setup({}, { failOnce: "SELECT name FROM d1_migrations" });
  runner.steps = [["one", async () => ({ status: "ok", message: "done" })]];
  const state = await runToEnd(runner, ctx);
  assert.equal(state.outcome, "error");
  const line = lines(sqlite).find((l) => l.step === "sync-run");
  assert.equal(line.status, "error");
  assert.match(line.message, /Round 1 ended the run with an error: Error: something broke outside any step/);
  assert.ok(state.rounds.some((r) => r.round === 1 && /ended the run with an error/.test(r.ended)));
});

test("the money steps come right after the Congress and California votes, before the slow steps", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const steps = [...src.slice(src.indexOf("const STEPS = ["), src.indexOf("];", src.indexOf("const STEPS = ["))).matchAll(/\["([a-z0-9-]+)"/g)].map((m) => m[1]);
  const at = (s) => steps.indexOf(s);
  assert.equal(at("executive-funding"), at("state-votes") + 1);
  assert.equal(at("federal-funding"), at("executive-funding") + 1);
  for (const slow of ["other-state-votes", "county-meetings", "order-courts", "issues-pages", "history-funding", "page-summaries"]) {
    assert.ok(at("federal-funding") < at(slow), `federal-funding before ${slow}`);
  }
});

test("a later round runs the steps that haven't had a turn first, so long steps don't starve the rest", async () => {
  const { sqlite, ctx, runner } = setup({ SYNC_ROUND_MS: "60" });
  const calls = [];
  let n = 0;
  runner.steps = [
    ["long", async () => {
      calls.push("long");
      n += 1;
      await new Promise((r) => setTimeout(r, 120));
      return n < 3 ? { status: "partial", message: "run time limit reached before the next member" } : { status: "ok", message: "done" };
    }],
    ["later", async () => (calls.push("later"), { status: "ok", message: "done" })],
  ];
  await runToEnd(runner, ctx);
  assert.deepEqual(calls.slice(0, 3), ["long", "later", "long"], "round 2 starts with the step that hadn't had a turn");
  assert.equal(lines(sqlite).filter((l) => l.step === "later").length, 1);
});

test("a step that hits a temporary error twice in a run waits for tomorrow's run", async () => {
  const { sqlite, ctx, runner } = setup({ TEMPORARY_RETRY_MS: "1" });
  let n = 0;
  runner.steps = [["meetings", async () => (n++, { status: "partial", message: "temporary error, tried again later: UpstreamError: 522 from https://example.org/" })]];
  const state = await runToEnd(runner, ctx);
  assert.equal(n, 2, "tried twice in the run, not every round");
  assert.equal(lines(sqlite).filter((l) => l.step === "meetings").length, 2);
  assert.ok(state.rounds.filter((r) => typeof r.round === "number").length <= 2);
});

test("analysis rounds cut off again and again stop at the cap, then the run ends", async () => {
  const { sqlite, ctx, runner } = setup();
  await runner.fetch(new Request("https://sync-runner/start?trigger=manual"));
  const state = await runner.getState();
  // As a run looked when every analysis round was cut off at the limit and restarted by its safety alarm.
  Object.assign(state, { phase: "analysis", analysis_round: 10, round_open: true, round_started_at: new Date().toISOString() });
  await ctx.storage.put("state", state);
  for (let i = 0; i < 5 && ctx.alarm !== null; i++) await runner.alarm();
  const end = await runner.getState();
  assert.equal(end.running, false, "the run ended instead of looping");
  const msgs = lines(sqlite).filter((l) => l.step === "sync-run").map((l) => l.message);
  assert.ok(msgs.some((m) => /cut off at Cloudflare's 15-minute limit/.test(m)));
  assert.ok(msgs.some((m) => /Analysis stopped after 10 rounds/.test(m)));
});

test("the daily run replaces a run older than 6 hours even while its rounds keep restarting, and says so", async () => {
  const { sqlite, ctx, runner } = setup();
  await runner.fetch(new Request("https://sync-runner/start?trigger=manual"));
  const old = await runner.getState();
  Object.assign(old, { phase: "analysis", analysis_round: 3, started_at: new Date(Date.now() - 7 * 3600e3).toISOString(), round_started_at: new Date().toISOString() });
  await ctx.storage.put("state", old);
  const res = await (await runner.fetch(new Request("https://sync-runner/start?trigger=cron"))).json();
  assert.equal(res.status, "started");
  assert.equal(res.replaced, old.run_id);
  const line = lines(sqlite).find((l) => l.step === "sync-run");
  assert.match(line.message, /was replaced by a cron run after running more than 6 hours; it was in the analysis phase, round 3/);
  // A run younger than that, mid-round, is still left alone.
  const again = await (await runner.fetch(new Request("https://sync-runner/start?trigger=cron"))).json();
  assert.equal(again.status, "already running");
});

test("a run older than 6 hours ends at its next alarm, logged", async () => {
  const { sqlite, ctx, runner } = setup();
  await runner.fetch(new Request("https://sync-runner/start?trigger=manual"));
  const s = await runner.getState();
  Object.assign(s, { phase: "summaries", started_at: new Date(Date.now() - 7 * 3600e3).toISOString() });
  await ctx.storage.put("state", s);
  await runner.alarm();
  assert.equal((await runner.getState()).running, false);
  assert.match(lines(sqlite).find((l) => l.step === "sync-run").message, /stopped after running more than 6 hours \(in the summaries phase\)/);
});
