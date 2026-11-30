// The scanned-trades step: transcribes scanned OGE Form 278-T reports
// (docs/trades.md). tools/load_trades.py queues each executive-branch report
// whose text layer it couldn't read, with that layer's numbered rows
// (trade_scans, trade_scan_lines). Here each queued report is read from its
// PDF by SCAN_MODEL_A (claude-sonnet-5-5), in chunks of SCAN_CHUNK_ROWS rows
// so a long report's answer isn't cut off; each chunk is kept
// (trade_scan_chunks), so a reading resumes in the next round. Each row it
// reads is then held against the report's own text layer (textBacks(): the
// same date, both dollar figures of the range, most of the description). A
// row publishes only when the text layer backs it AND a second reading, by
// SCAN_MODEL_B (claude-opus-5-5), agrees with it exactly, so the second model
// reads only the rows the text layer backs (a row it doesn't back can't
// publish, whatever a second reading says). The rows are then checked one by
// one in code (scan-check.js), and the rows that pass publish at once,
// labeled "Read by AI from the scanned report, auto-checked" with the report
// linked; every other row stays "see the report". No person needs to confirm
// them first: SPOT_CHECK_RATE of published reports are marked for a person
// on /admin/review/trades/, and nothing waits on that. A person can confirm
// one ("Checked by [name]") or take it down. The same rule for everyone; the
// President's reports go first, newest first, then the rest of the executive
// branch.
// The step downloads each report's PDF itself and sends the file, since
// OGE's server often times out when the Claude API fetches the link; a PDF
// that can't be downloaded (or is over MAX_PDF_BYTES) is sent as its link.
// A round that runs out of time stops "partial", keeping its chunks, and the
// next round resumes (rather than the step waiting for tomorrow).
// SCANNED_TRADES_DAILY reports are finished a day; a report that fails to
// read is tried again (SCAN_TRIES times), and failures don't count.
import { getState, setState, today, redact, BudgetExhausted } from "../util.js";
import { structuredCall, DraftRefused } from "../analysis/claude.js";
import { SCAN_INSTRUCTIONS, scanSchema, scanMessage } from "./scan-prompt.js";
import { checkReadings, blocking, rowsLine, isoDate, amountBounds, contained, textLayerType, typeLabel } from "./scan-check.js";
import { publishStatements } from "./publish.js";

const missing = (err) => /no such (table|column)/i.test(String(err && err.message));
const MAX_ROWS = 1500; // no 278-T is near this long; a reading past it is a runaway
const CALL_MS = 5 * 60 * 1000; // leave this much of the round for each chunk
const SCAN_TRIES = 3;
const MAX_PDF_BYTES = 24 * 1024 * 1024; // the Claude API takes requests up to 32 MB, and base64 adds a third

/** Bytes -> base64, in slices so a large PDF doesn't overflow the call stack. Pure. */
export function toBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * The report's document source, downloaded once per report and round: the
 * PDF's bytes (base64) when the round's budget can fetch it, else its link.
 */
export async function pdfSource(report, budget) {
  if (report.doc) return report.doc;
  report.doc = report.report_url;
  if (budget && typeof budget.fetch === "function") {
    try {
      const res = await budget.fetch(report.report_url, {}, `scanned report ${report.report_id}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const pdf = bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-";
      if (pdf && bytes.length <= MAX_PDF_BYTES) report.doc = { type: "base64", media_type: "application/pdf", data: toBase64(bytes) };
    } catch (err) {
      if (err instanceof BudgetExhausted) throw err;
      console.warn(`scanned report ${report.report_id}: download failed, sending the link (${redact(String(err.message || err)).slice(0, 200)})`);
    }
  }
  return report.doc;
}

export const scanModels = (env) => [env.SCAN_MODEL_A || "claude-sonnet-5-5", env.SCAN_MODEL_B || "claude-opus-5-5"];
/** The third reading, of only the rows the first two read differently; its chunks are stored as "<model>#3". */
export const thirdModel = (env) => env.SCAN_MODEL_C || "claude-opus-5-5";
export const THIRD_SUFFIX = "#3";
const chunkRows = (env) => Math.max(10, parseInt(env.SCAN_CHUNK_ROWS || "80", 10) || 80);

/** An error that stops the whole step for today (the account, not the report): no credit, a bad key. */
export const accountError = (err) =>
  /credit balance|billing|\b401\b|authentication|invalid x-api-key|permission_error/i.test(String((err && err.message) || err));

/** Chunks of one model's reading, merged: {rows, done} (done: the table ended). Pure. */
export function mergeChunks(chunks) {
  const rows = new Map();
  let done = false;
  let next = 1;
  for (const c of [...chunks].sort((a, b) => a.first_n - b.first_n)) {
    if (c.first_n !== next) break; // chunks are read in order; anything after a gap is ignored
    const got = (c.reading && Array.isArray(c.reading.rows) ? c.reading.rows : []).filter((r) => Number(r.n) >= c.first_n && Number(r.n) <= c.last_n);
    for (const r of got) if (!rows.has(Number(r.n))) rows.set(Number(r.n), { ...r, n: Number(r.n) });
    next = c.last_n + 1;
    // A chunk that didn't reach its last row means the table ended there.
    if (!got.some((r) => Number(r.n) === c.last_n)) {
      done = true;
      break;
    }
  }
  if (next > MAX_ROWS) done = true;
  return { rows: [...rows.values()].sort((a, b) => a.n - b.n), done, next };
}

/**
 * One model's reading of one report, chunk by chunk, resuming from what's
 * stored. Returns {rows} once the table has ended. Throws BudgetExhausted when
 * the round has no time left for another chunk (the next round resumes).
 */
export async function readReport(env, db, report, model, { call = structuredCall, budget = null } = {}) {
  const size = chunkRows(env);
  for (;;) {
    const { results } = await db.prepare("SELECT first_n, last_n, reading FROM trade_scan_chunks WHERE report_id = ? AND model = ?").bind(report.report_id, model).all();
    const merged = mergeChunks(results.map((c) => ({ ...c, reading: JSON.parse(c.reading) })));
    if (merged.done) return { rows: merged.rows };
    if (budget && budget.timeLeft() < CALL_MS) throw new BudgetExhausted(`run time limit reached before reading rows ${merged.next}+ of ${report.report_id}`);
    const first = merged.next;
    const last = first + size - 1;
    const doc = await pdfSource(report, budget);
    const { data } = await call(env, {
      model,
      system: [SCAN_INSTRUCTIONS],
      message: scanMessage(doc, first, last),
      jsonSchema: scanSchema,
      maxTokens: 64000,
    });
    await db
      .prepare("INSERT OR REPLACE INTO trade_scan_chunks (report_id, model, first_n, last_n, reading) VALUES (?, ?, ?, ?, ?)")
      .bind(report.report_id, model, first, last, JSON.stringify({ rows: Array.isArray(data && data.rows) ? data.rows : [] }))
      .run();
  }
}

/**
 * Does the report's own text layer back up this row of the first reading?
 * Strict, since it then stands in for a second reading: the line shows the
 * same date, both dollar figures of the range, most of the description's
 * letters, and no other transaction type; and the reading didn't mark the row
 * hard to read. Pure.
 */
export function textBacks(row, line) {
  if (!row || !line || row.uncertain) return false;
  const iso = isoDate(row.date);
  if (!iso) return false;
  const [y, m, d] = iso.split("-").map(Number);
  if (!new RegExp(`(^|[^0-9])0?${m}/0?${d}/(?:${y}|${String(y).slice(2)})(?![0-9])`).test(line)) return false;
  const [lo, hi] = amountBounds(row.amount);
  if (lo == null) return false;
  const digits = String(line).replace(/[^0-9$]/g, "");
  const shown = (/^(?:Spouse\/DC )?Over /.test(String(row.amount).trim()) ? [lo - 1] : [lo, hi]).filter((x) => x != null);
  if (!shown.every((x) => digits.includes(`$${x}`))) return false;
  if (contained(row.description, line) < 0.8) return false;
  const t = textLayerType(line);
  const want = typeLabel(row.type);
  return !t || t === (want === "Partial sale" ? "Sale" : want);
}

/** Row numbers -> ranges to read, consecutive ones together (gaps of up to 2 rows bridged), none longer than size. Pure. */
export function rowRanges(ns, size = 80) {
  const out = [];
  for (const n of [...new Set(ns)].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && n - last[1] <= 3 && n - last[0] < size) last[1] = n;
    else out.push([n, n]);
  }
  return out;
}

/**
 * One model's reading of only these ranges, resuming from what's stored (a stored chunk that covers a
 * range is used as is). `store`: the name its chunks are kept under (the third reading's "<model>#3").
 */
export async function readRows(env, db, report, model, ranges, { call = structuredCall, budget = null, store = model } = {}) {
  const { results } = await db.prepare("SELECT first_n, last_n, reading FROM trade_scan_chunks WHERE report_id = ? AND model = ?").bind(report.report_id, store).all();
  const have = results.map((c) => ({ ...c, reading: JSON.parse(c.reading) }));
  const rows = [];
  for (const [first, last] of ranges) {
    let chunk = have.find((c) => c.first_n <= first && c.last_n >= last);
    if (!chunk) {
      if (budget && budget.timeLeft() < CALL_MS) throw new BudgetExhausted(`run time limit reached before the second reading of rows ${first}-${last} of ${report.report_id}`);
      const doc = await pdfSource(report, budget);
      const { data } = await call(env, { model, system: [SCAN_INSTRUCTIONS], message: scanMessage(doc, first, last), jsonSchema: scanSchema, maxTokens: 64000 });
      chunk = { first_n: first, last_n: last, reading: { rows: Array.isArray(data && data.rows) ? data.rows : [] } };
      await db
        .prepare("INSERT OR REPLACE INTO trade_scan_chunks (report_id, model, first_n, last_n, reading) VALUES (?, ?, ?, ?, ?)")
        .bind(report.report_id, store, first, last, JSON.stringify(chunk.reading))
        .run();
      have.push(chunk);
    }
    for (const r of chunk.reading.rows || []) if (Number(r.n) >= first && Number(r.n) <= last) rows.push({ ...r, n: Number(r.n) });
  }
  return rows;
}

/**
 * Read one report and check it row by row: the first model reads everything;
 * the text layer backs up what it can; the second model reads only the rest.
 * Returns {status, rows, unread, total, problems, models}.
 */
export async function transcribe(env, db, report, lines, { call = structuredCall, budget = null } = {}) {
  const [first, second] = scanModels(env);
  let models = [first];
  const refused = (model) => ({ status: "disagree", rows: [], unread: [], total: 0, problems: [{ n: null, kind: "block", text: `${model} declined to read it.` }], models: [first, second] });
  let a;
  try {
    a = await readReport(env, db, report, first, { call, budget });
  } catch (err) {
    if (err instanceof DraftRefused) return refused(first);
    throw err;
  }
  const backed = a.rows.filter((r) => textBacks(r, lines[r.n]));
  const backedNs = new Set(backed.map((r) => r.n));
  const unbacked = a.rows.length - backed.length;
  if (!backed.length) {
    const text = a.rows.length
      ? `The report's own text doesn't confirm any of the ${a.rows.length} rows read by ${first}, so none can be published.`
      : `${first} found no transactions.`;
    return { status: "disagree", rows: [], agreedRows: [], unread: a.rows.map((r) => ({ n: r.n, reason: "The report's own text doesn't confirm it." })), total: a.rows.length, problems: [{ n: null, kind: "block", text }], models };
  }
  // A row publishes only when the text layer backs it and a second reading agrees, so the second model reads only the backed rows.
  models = [first, second];
  let again;
  try {
    again = await readRows(env, db, report, second, rowRanges([...backedNs], chunkRows(env)), { call, budget });
  } catch (err) {
    if (err instanceof DraftRefused) return refused(second);
    throw err;
  }
  const b = { rows: again.filter((r) => backedNs.has(r.n)) };
  let checked = checkReadings(a, b, lines);
  // Rows the first two read differently: a third reading of only those (docs/trades.md). A row settles
  // when two of the three agree exactly and its date and amount are in the report's own text.
  if (checked.differ.length) {
    const third = thirdModel(env);
    try {
      const rows3 = await readRows(env, db, report, third, rowRanges(checked.differ, chunkRows(env)), { call, budget, store: `${third}${THIRD_SUFFIX}` });
      models = [first, second, `${third} (third reading)`];
      checked = checkReadings(a, b, lines, { third: { rows: rows3.filter((r) => checked.differ.includes(r.n)) }, backs: textBacks });
    } catch (err) {
      if (!(err instanceof DraftRefused)) throw err;
    }
  }
  const { rows, total, problems } = checked;
  const unread = checked.unread.map((u) => (backedNs.has(u.n) || !a.rows.some((r) => r.n === u.n) ? u : { n: u.n, reason: "The report's own text doesn't confirm it." }));
  problems.push({
    n: null,
    kind: "look",
    text: `${backed.length} of ${a.rows.length} rows read by ${first} matched the report's text layer (date, amount, description) and were read again by ${second}${unbacked ? `; the other ${unbacked} can't be published and link to the report` : ""}.`,
  });
  const settledByThird = rows.filter((r) => r.settled === "third").length;
  if (settledByThird) problems.push({ n: null, kind: "look", text: `${settledByThird} rows the first two readings differed on were settled by a third reading: two of the three agree exactly, and the report's own text shows the date and amount.` });
  const status = blocking(problems) || !rows.length ? "disagree" : "agreed";
  if (!rows.length && !blocking(problems)) problems.push({ n: null, kind: "block", text: "No row was read the same way by both readings and confirmed by the report's text." });
  const counts = { agreed: rows.length - settledByThird, third: settledByThird, held: unread.length };
  return { status, rows: status === "agreed" ? rows : [], agreedRows: rows, unread, total, problems, models, counts };
}

/**
 * Reports read and agreed under the earlier rule (a person confirmed each one
 * first) that nobody confirmed are checked again under this one: back to
 * 'pending', keeping their chunks, so only the readings the new rule needs
 * are made. Returns how many.
 */
export async function recheckUnpublished(db) {
  try {
    const r = await db
      .prepare(
        `UPDATE trade_scans SET status = 'pending', reading = NULL, problems = NULL, unread = NULL, rows_total = NULL, spot_check = 0, error = NULL, tries = 0
         WHERE status = 'agreed' AND report_id IN (SELECT id FROM trade_reports WHERE transcribed_at IS NULL)`
      )
      .run();
    return (r && r.meta && r.meta.changes) ?? (r && r.changes) ?? 0;
  } catch (err) {
    if (missing(err)) return 0;
    throw err;
  }
}

/**
 * Once, when the two-of-three rule arrived: reports held because the two readings differed, and published
 * reports with rows the readings differed on, go back to 'pending' keeping their chunks, so only the third
 * reading is new. Never one a person confirmed or took down ('approved', 'rejected'). Returns how many.
 */
export const THIRD_RULE_KEY = "scan_third_rule_rechecked";
export async function recheckForThirdRule(db) {
  try {
    if (await getState(db, THIRD_RULE_KEY)) return 0;
    const r = await db
      .prepare(
        `UPDATE trade_scans SET status = 'pending', error = NULL, tries = 0
         WHERE (status = 'disagree' AND error IS NULL AND EXISTS (SELECT 1 FROM trade_scan_chunks c WHERE c.report_id = trade_scans.report_id))
            OR (status = 'agreed' AND unread LIKE '%readings differ%')`
      )
      .run();
    await setState(db, THIRD_RULE_KEY, today());
    return (r && r.meta && r.meta.changes) ?? (r && r.changes) ?? 0;
  } catch (err) {
    if (missing(err)) return 0;
    throw err;
  }
}

const spotRate = (env, third = false) =>
  Math.min(1, Math.max(0, parseFloat(third ? env.SPOT_CHECK_RATE_TIEBREAK || "0.2" : env.SPOT_CHECK_RATE || "0.1") || 0));

export async function syncScannedTrades(env, db, budget, { call, random = Math.random } = {}) {
  const rechecked = await recheckUnpublished(db);
  const third = await recheckForThirdRule(db);
  const recheckNote = [rechecked ? `${rechecked} report(s) read under the earlier rule queued to be checked again` : "", third ? `${third} report(s) with rows read differently queued for a third reading` : ""].filter(Boolean).map((x) => `${x}; `).join("");
  if (!env.ANTHROPIC_API_KEY && !call) return { status: "skipped", message: `${recheckNote}no ANTHROPIC_API_KEY` };
  const limit = parseInt(env.SCANNED_TRADES_DAILY || "5", 10);
  const dayKey = `scanned_trades_${today()}`;
  let done = parseInt((await getState(db, dayKey)) || "0", 10);
  if (done >= limit) return { status: "skipped", message: `${done} scanned reports read today (SCANNED_TRADES_DAILY ${limit})` };
  let queue;
  try {
    // A reading already under way first, then the President's reports, newest first, then the rest.
    queue = (
      await db
        .prepare(
          `SELECT s.report_id, s.tries, r.report_url, r.official_id, r.chamber, r.state, r.filed_on FROM trade_scans s
           JOIN trade_reports r ON r.id = s.report_id LEFT JOIN officials o ON o.id = r.official_id
           WHERE s.status = 'pending' AND r.report_url IS NOT NULL AND r.official_id IS NOT NULL
           ORDER BY EXISTS (SELECT 1 FROM trade_scan_chunks c WHERE c.report_id = s.report_id) DESC,
                    COALESCE(o.office, '') LIKE 'President of the United States%' DESC, r.filed_on DESC
           LIMIT ?`
        )
        .bind(limit - done + SCAN_TRIES)
        .all()
    ).results;
  } catch (err) {
    if (missing(err)) return { status: "skipped", message: "tables not created yet" };
    throw err;
  }
  if (!queue.length) return { status: "ok", message: "no scanned reports waiting" };
  const tally = { agreed: 0, disagree: 0, rows: 0, total: 0 };
  const failed = [];
  const note = () =>
    [
      recheckNote.replace(/; $/, ""),
      `${tally.agreed} scanned report(s) published (${rowsLine(tally.rows, tally.total).replace(/\.$/, "") || "no rows"})`,
      `${tally.disagree} didn't agree (kept as links)`,
      failed.length ? `${failed.length} failed: ${failed.join("; ")}` : "",
    ].filter(Boolean).join(", ");
  for (const report of queue) {
    if (done >= limit) break;
    const { results } = await db.prepare("SELECT n, line FROM trade_scan_lines WHERE report_id = ?").bind(report.report_id).all();
    const lines = Object.fromEntries(results.map((r) => [r.n, r.line]));
    let out;
    try {
      out = await transcribe(env, db, report, lines, { call, budget });
    } catch (err) {
      // Out of time (or requests): the chunks read so far are kept, and the next round resumes.
      if (err instanceof BudgetExhausted) return { status: "partial", message: `${note()}; ${err.message}` };
      const msg = redact(String(err.message || err)).slice(0, 300);
      // The account can't read anything today (no credit, a bad key): stop, count nothing.
      if (accountError(err)) return { status: "error", message: `${note()}; stopped: ${msg}` };
      const tries = (report.tries || 0) + 1;
      failed.push(`${report.report_id}: ${msg}`);
      if (tries >= SCAN_TRIES) {
        await db
          .prepare("UPDATE trade_scans SET status = 'disagree', tries = ?, error = ?, problems = ?, read_at = datetime('now') WHERE report_id = ? AND status = 'pending'")
          .bind(tries, msg, JSON.stringify([{ n: null, kind: "block", text: `Couldn't be read after ${tries} tries: ${msg}` }]), report.report_id)
          .run();
      } else {
        await db.prepare("UPDATE trade_scans SET tries = ?, error = ? WHERE report_id = ?").bind(tries, msg, report.report_id).run();
      }
      continue;
    }
    // The rows that passed publish at once; a share is marked for a person's spot check (nothing waits on it).
    const pastEnd = out.problems.some((p) => p.kind === "look" && /past the last row/.test(p.text));
    // Reports with any row settled by a third reading: SPOT_CHECK_RATE_TIEBREAK (20%) of them.
    const counts = out.counts || { agreed: (out.rows || []).length, third: 0, held: (out.unread || []).length };
    const spot = out.status === "agreed" && (pastEnd || random() < spotRate(env, counts.third > 0)) ? 1 : 0;
    const record = db
      .prepare(
        `UPDATE trade_scans SET status = ?, reading = ?, problems = ?, unread = ?, rows_total = ?, models = ?, spot_check = ?, rows_agreed = ?, rows_third = ?, rows_held = ?, error = NULL, read_at = datetime('now')
         WHERE report_id = ? AND status = 'pending'`
      )
      .bind(out.status, JSON.stringify(out.agreedRows || out.rows), JSON.stringify(out.problems), JSON.stringify(out.unread), out.total || null, out.models.join(", "), spot, counts.agreed, counts.third, counts.held, report.report_id);
    const publish =
      out.status === "agreed"
        ? [
            ...publishStatements({ ...report, id: report.report_id }, out.rows).map((q) => db.prepare(q.sql).bind(...q.binds)),
            db.prepare("UPDATE trade_reports SET rows_total = ?, unread_rows = ? WHERE id = ?").bind(out.total, JSON.stringify(out.unread.map((u) => u.n)), report.report_id),
          ]
        : [];
    await db.batch([record, ...publish]);
    tally[out.status] += 1;
    if (out.status === "agreed") {
      tally.rows += out.rows.length;
      tally.total += out.total;
    }
    done += 1;
    await setState(db, dayKey, String(done));
  }
  return { status: failed.length && !tally.agreed && !tally.disagree ? "error" : failed.length ? "partial" : "ok", message: note() };
}
