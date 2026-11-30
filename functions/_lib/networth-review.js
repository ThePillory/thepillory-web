// Scanned net worth reports on /admin/review/networth/ (routed from
// functions/admin/[[path]].js; docs/funding.md "Net worth"):
//   /admin/review/networth/              every report read by AI: spot checks, published by AI,
//                                        held (lines read differently), confirmed, taken down
//   /admin/review/networth/<id>/         one report: the totals, the lines the two readings
//                                        read differently (pick one for each), the lines page
//                                        by page beside the scan; confirm or take down
//   /admin/review/networth/<id>/?page=N  the lines read from one page of the scan
//   /admin/review/networth/<id>/line/<key>.jpg  a held line's picture from the scan (migration 0059)
// tools/networth_scan.py reads the reports. A report whose lines all settle by the rule publishes on its
// own ("Read by AI from the scanned report, auto-checked"); SPOT_CHECK_RATE of them are marked here for a
// person, and nothing waits on that. A held report stays a link until a person settles each held line
// here, one tap a line on a phone or tablet: the line's picture from the scan (made by the script, since
// a page can't render a PDF), its own words from the scan, the three readings side by side in plain words
// with the one two readings agree on marked "Suggested", "Matches the scan" under each and "Can't tell".
// When the last line is settled the report is queued (publish_requested) and the workflow's hourly check
// publishes it with the same checks as its publish mode, labeled "Checked by [name]"; this page then says
// "Published" or what still blocks it. The reviewer's name is kept in a cookie (REVIEWER_COOKIE), asked once.
import { esc, fmtDate, safeUrl } from "./render.js";

export const networthReviewHref = (id) => `/admin/review/networth/${encodeURIComponent(id)}/`;
const clean = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const json = (s, fallback) => {
  try {
    return JSON.parse(s || "") ?? fallback;
  } catch (_) {
    return fallback;
  }
};
const money = (n) => (n == null ? "" : `${n < 0 ? "−" : ""}$${Math.abs(Math.round(n)).toLocaleString("en-US")}`);

const SECTIONS = [
  ["spot", "Spot checks", "Picked at random from published reports (10%). Already public; nothing waits on this. Compare the lines with the scan when you have time, then confirm it or take it down."],
  ["agreed", "Published by AI", "Public as \"Read by AI from the scanned report, auto-checked\" (both readings agreed on every line and every value is in the page's OCR text) or \"…, settled by a third reading\" (where the first two differed, a third reading agreed exactly with one, and the value is in the page's OCR text). 10% of reports, and 20% of those with any line settled by a third reading, are picked for a spot check here."],
  ["disagree", "Held", "Nothing public: some lines were read differently, or a value isn't in the scan's text. Open one and tap the reading that matches the picture of each line; when the last is settled it publishes within the hour, with the same checks as the workflow's publish mode."],
  ["approved", "Confirmed by a person", "Public with \"Checked by [name]\"."],
  ["rejected", "Taken down", "A link to the report again."],
];

const BASE = `SELECT s.*, o.name AS official_name, r.low, r.high, r.low_open, r.high_open, r.assets, r.liabilities, r.year AS report_year
  FROM networth_scans s LEFT JOIN officials o ON o.id = s.official_id LEFT JOIN networth_reports r ON r.id = s.report_id`;

const who = (s) => s.official_name || s.official_id;

// ---------------------------------------------------------------------------
// Reports OGE releases only on request (docs/funding.md, "Net worth"): a person files OGE Form 201 for one
// (the link is OGE's own request page for it, listed on /admin/health/ under "Missing from the site"), then
// uploads the copy OGE sends here. It's kept in the R2 bucket SOURCES and read like any scanned report by the
// "Read a scanned net worth report" workflow's daily run, through the same readings and checks.

export const networthUploadHref = (id) => `/admin/review/networth/upload/${encodeURIComponent(id)}/`;
const MAX_UPLOAD = 30 * 1024 * 1024;

/** The request-only reports of current officials: each with an upload form. */
async function requestSection(db) {
  let rows = [];
  try {
    rows = (await db.prepare(`SELECT r.id, r.kind, r.year, r.filed_on, r.report_url, o.name AS official_name, u.uploaded_at, u.uploaded_by
      FROM networth_reports r JOIN officials o ON o.id = r.official_id AND o.active = 1 LEFT JOIN networth_uploads u ON u.report_id = r.id
      WHERE r.status = 'request' OR u.report_id IS NOT NULL ORDER BY o.rank, o.name, r.year DESC LIMIT 100`).all()).results;
  } catch (err) {
    if (!/no such table|no such column/i.test(String(err && err.message))) throw err;
    return "";
  }
  if (!rows.length) return "";
  const item = (r) => `<div class="list-row"><div class="stack-xs"><div class="list-title">${esc(r.official_name)}</div>
    <div class="list-meta">${esc(`${r.kind} report${r.year ? ` (${r.year})` : ""}${r.filed_on ? `, filed ${fmtDate(r.filed_on)}` : ""}`)}${safeUrl(r.report_url) ? ` · <a class="inline-link" href="${esc(r.report_url)}" target="_blank" rel="noopener">Request it from OGE (Form 201) ↗</a>` : ""}</div>
    ${r.uploaded_at
      ? `<p class="small secondary">Uploaded ${esc(fmtDate(String(r.uploaded_at).slice(0, 10)))} by ${esc(r.uploaded_by)}: waiting to be read.</p>`
      : `<form class="stack-xs" method="post" action="${networthUploadHref(r.id)}" enctype="multipart/form-data">
      <label class="field"><span class="label">The PDF OGE sent</span><input class="input" type="file" name="file" accept="application/pdf" required /></label>
      <label class="field"><span class="label">Your name</span><input class="input" name="reviewer" maxlength="80" required /></label>
      <button class="btn" type="submit">Upload</button></form>`}</div></div>`;
  return `<h2 class="label queue-head">Released only on request (${rows.length})</h2>
<p class="hint">OGE releases these reports only on request. File OGE Form 201 for one (the link opens OGE's request page for it), then upload the PDF OGE sends: it's read like any scanned report, by the same two readings, third reading and checks, in the next daily run.</p>
<div class="card">${rows.map(item).join("")}</div>`;
}

/** An upload of a report OGE released on request: the PDF into SOURCES, then queued to be read. */
export async function networthUpload(env, id, rawForm, email, origin) {
  const db = env.DB;
  const reviewer = clean(rawForm.get("reviewer"), 80);
  if (!reviewer) return { error: "Enter your name." };
  const r = await db.prepare("SELECT id, status, report_url FROM networth_reports WHERE id = ?").bind(id).first();
  if (!r) return { error: "No such report." };
  if (r.status !== "request") return { error: "Only a report OGE releases on request can be uploaded here." };
  if (!env.SOURCES) return { error: "The R2 bucket SOURCES isn't bound to the site, so the copy can't be kept." };
  const file = rawForm.get("file");
  if (!file || typeof file.arrayBuffer !== "function") return { error: "Choose the PDF." };
  const body = await file.arrayBuffer();
  if (!body.byteLength || body.byteLength > MAX_UPLOAD) return { error: `The file must be a PDF of at most ${MAX_UPLOAD / 1024 / 1024} MB.` };
  if (new TextDecoder().decode(new Uint8Array(body, 0, 4)) !== "%PDF") return { error: "That isn't a PDF." };
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", body))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const key = `sources/${hash}.pdf`;
  await env.SOURCES.put(key, body, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { source_url: r.report_url || "", downloaded_at: new Date().toISOString(), received_on_request: "1" } });
  await db.batch([
    db.prepare(`INSERT INTO networth_uploads (report_id, copy_key, copy_url, uploaded_by) VALUES (?, ?, ?, ?)
      ON CONFLICT(report_id) DO UPDATE SET copy_key = excluded.copy_key, copy_url = excluded.copy_url, uploaded_by = excluded.uploaded_by, uploaded_at = datetime('now')`).bind(id, key, `${origin}/saved/${hash}.pdf`, reviewer),
    db.prepare("UPDATE networth_reports SET status = 'scan', reason = 'Received from OGE on request; waiting to be read' WHERE id = ? AND status = 'request'").bind(id),
  ]);
  return { done: `Uploaded. It's read in the next daily run of "Read a scanned net worth report", by the same readings and checks as any scanned report.` };
}

export async function networthScanList(db, { done = "" } = {}) {
  const { results } = await db.prepare(`${BASE} ORDER BY s.read_at DESC LIMIT 200`).all();
  const line = (s) => {
    const dis = json(s.disagreements, []).length;
    const meta = [`${s.year || ""} report`, `${s.lines_total || 0} lines`, dis ? `${dis} read differently` : "", s.reviewed_by ? `by ${s.reviewed_by}` : ""].filter(Boolean).join(" · ");
    return `<a class="compact-row" href="${networthReviewHref(s.report_id)}"><span class="cr-main"><span class="cr-title">${esc(who(s))}</span><span class="cr-meta">${esc(meta)}</span></span><span class="chev" aria-hidden="true">›</span></a>`;
  };
  return {
    title: "Scanned net worth reports",
    main: `<header class="page-head"><h1>Scanned net worth reports</h1><p class="subtitle">Annual financial disclosure reports posted as scans, read by two AI models, with a third reading of the pages they read differently. A report counts toward "Net worth, as reported" on its own only when every line is settled: both readings agree, or the third agrees exactly with one of them, and every value is in the page's own OCR text. Otherwise it waits for you to settle the lines left.</p></header>
${done ? `<p class="banner" role="status">${esc(done)}</p>` : ""}
${SECTIONS.map(([status, title, note]) => {
  const rows = results.filter((s) => (s.status === "agreed" && s.spot_check ? "spot" : s.status) === status);
  return `<h2 class="label queue-head">${esc(title)} (${rows.length})</h2><p class="hint">${esc(note)}</p>${rows.length ? `<div class="card compact-list">${rows.map(line).join("")}</div>` : '<p class="small secondary">None.</p>'}`;
}).join("")}
${await requestSection(db)}`,
  };
}

/**
 * A report's reading: the lines both readings agreed on (networth_scan_pages,
 * a page per row) and the lines still read differently (networth_scan_open),
 * or, for a report stored before migration 0039, the old JSON columns.
 */
async function storedReading(db, id, s) {
  try {
    const openRows = () =>
      db.prepare("SELECT key, page, idx, a, b, c, suggested, label, kind FROM networth_scan_open WHERE report_id = ? ORDER BY page, idx").bind(id).all()
        .catch((err) => {
          // Before migration 0059: no third reading, suggestion or label stored.
          if (!/no such column/i.test(String(err && err.message))) throw err;
          return db.prepare("SELECT key, page, idx, a, b FROM networth_scan_open WHERE report_id = ? ORDER BY page, idx").bind(id).all();
        });
    const crops = () =>
      db.prepare("SELECT key, MAX(whole) AS whole FROM networth_scan_crops WHERE report_id = ? GROUP BY key").bind(id).all().catch(() => ({ results: [] }));
    const [pages, open, pics] = await Promise.all([
      db.prepare("SELECT page, lines FROM networth_scan_pages WHERE report_id = ? ORDER BY page").bind(id).all(),
      openRows(),
      crops(),
    ]);
    const pic = new Map(pics.results.map((r) => [r.key, r.whole ? "page" : "line"]));
    if (pages.results.length || open.results.length) {
      return {
        lines: pages.results.flatMap((r) => json(r.lines, []).map((x) => ({ ...x, page: r.page }))),
        dis: open.results.map((r) => ({
          key: r.key, page: r.page, idx: r.idx, a: json(r.a, null), b: json(r.b, null),
          // c: undefined before a third reading; null when it reads the line as not there.
          c: r.c == null ? undefined : json(r.c, null),
          suggested: r.suggested || null, label: r.label || "", kind: r.kind || "differ", pic: pic.get(r.key) || null,
        })),
      };
    }
  } catch (err) {
    if (!/no such table/i.test(String(err && err.message))) throw err;
  }
  return { lines: json(s.reading, []), dis: json(s.disagreements, []).filter((d) => d && typeof d === "object") };
}

const flags = (x) => [x.inc ? "income" : "", x.elsewhere ? "reported elsewhere" : "", x.nra ? "not readily ascertainable" : "", x.unsure ? "hard to read" : ""].filter(Boolean).join(", ");

// The reviewer's name, kept on their device so it's asked once (set by functions/admin/[[path]].js).
export const REVIEWER_COOKIE = "nw_reviewer";
export function reviewerFromCookie(header) {
  const m = /(?:^|;\s*)nw_reviewer=([^;]*)/.exec(header || "");
  try {
    return m ? clean(decodeURIComponent(m[1]), 80) : "";
  } catch (_) {
    return "";
  }
}
export function reviewerCookie(name) {
  const v = clean(name, 80);
  return `${REVIEWER_COOKIE}=${encodeURIComponent(v)}; Path=/admin/; Max-Age=${v ? 31536000 : 0}; Secure; HttpOnly; SameSite=Lax`;
}

export const networthCropHref = (id, key) => `${networthReviewHref(id)}line/${encodeURIComponent(key)}.jpg`;

/** A held line's picture from the scan: the JPEG bytes, or null. */
export async function networthCrop(db, id, key) {
  const { results } = await db.prepare("SELECT data FROM networth_scan_crops WHERE report_id = ? AND key = ? ORDER BY part").bind(id, key).all();
  if (!results.length) return null;
  const bin = atob(results.map((r) => r.data).join(""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Plain words for each reading of a line (no codes): what the reviewer compares with the picture.
const yes = (v) => (v ? "yes" : "no");
const FIELDS = [
  ["Value", (x) => (x.v ? String(x.v).replace(/\s*-\s*/g, "–") : "None given")],
  ["Produced income", (x) => yes(x.inc)],
  ["Listed elsewhere in the report", (x) => yes(x.elsewhere)],
  ["No value given", (x) => yes(x.nra)],
];
const fieldsFor = (x) => [...FIELDS, ...(x && x.cred ? [["Owed to", (y) => y.cred || ""]] : [])];

/** The readings of one held line: [{side, label, line (object | null), suggested}]; the third only once read. Pure. */
export function readingsOf(d) {
  const out = [
    { side: "a", label: "Reading A", line: d.a },
    { side: "b", label: "Reading B", line: d.b },
  ];
  if (d.kind !== "ocr" && d.c !== undefined) out.push({ side: "c", label: "Third reading", line: d.c });
  return out.map((r) => ({ ...r, suggested: d.suggested === r.side }));
}

/** Which fields differ across the readings (a reading without the line differs in every field). Pure. */
export function differingFields(readings) {
  const names = [...new Set(readings.flatMap((r) => fieldsFor(r.line).map(([n]) => n)))];
  const value = (r, name) => {
    if (!r.line) return "\u0000none";
    const f = fieldsFor(r.line).find(([n]) => n === name);
    return f ? f[1](r.line) : "";
  };
  return new Set(names.filter((n) => new Set(readings.map((r) => value(r, n))).size > 1));
}

const settledWord = (v) => (v === "a" ? "Reading A matches the scan" : v === "b" ? "Reading B matches the scan" : v === "c" ? "The third reading matches the scan" : v === "x" ? "Can't tell" : "");

/** One held line: its picture, its own words, the readings side by side, one tap to settle. */
function lineCard(id, d, n, total, choice, { reviewerName, scanAt }) {
  const readings = readingsOf(d);
  const diff = differingFields(readings);
  const first = d.a || d.b || d.c || {};
  // Where the line sits: its row on the page, counted from the top (never "line N": the form numbers its lines
  // within each heading, and the readings count rows), the heading the form lists it under, and its name as printed.
  const row = `Row ${d.idx + 1} from the top of page ${d.page}`;
  const heading = readings.map((r) => r.line && r.line.grp).find(Boolean) || "";
  const names = [...new Set(readings.flatMap((r) => fieldsFor(r.line).map(([x]) => x)))];
  const cell = (r, name) => {
    if (!r.line) return `<div class="rd-cell${diff.has(name) ? " rd-diff" : ""}">${name === "Value" ? "Not on the page" : "—"}</div>`;
    const f = fieldsFor(r.line).find(([x]) => x === name);
    return `<div class="rd-cell${diff.has(name) ? " rd-diff" : ""}">${esc(f ? f[1](r.line) : "")}</div>`;
  };
  const pick = (side, label, cls = "btn") =>
    `<form method="post" action="${networthReviewHref(id)}"><input type="hidden" name="action" value="pick"><input type="hidden" name="key" value="${esc(d.key)}"><input type="hidden" name="choice" value="${side}"><input type="hidden" name="reviewer" value="${esc(reviewerName)}"><button class="${cls} btn--block rd-pick" type="submit"${choice === side ? ' aria-pressed="true"' : ""}>${label}</button></form>`;
  const picture = d.pic
    ? `<a class="scan-crop-wrap${d.pic === "page" ? " scan-crop-wrap--page" : ""}" href="${networthCropHref(id, d.key)}" target="_blank" rel="noopener"><img class="scan-crop" src="${networthCropHref(id, d.key)}" alt="${esc(`${row} of the scan`)}" loading="lazy" decoding="async"></a>
  <p class="hint">${d.pic === "page" ? "The line couldn't be found in the scan's text, so this is the whole page. Tap it to open it full size." : "The picture starts at the line's value; swipe for the start of the line, or tap it to open it full size."}</p>`
    : `<p class="hint">No picture of this line yet: it's made by the next run of the "Read a scanned net worth report" workflow. Meanwhile, open ${scanAt(d.page)}.</p>`;
  return `<section class="card stack-sm settle-card" id="line-${esc(d.key)}">
  <p class="label">${n} of ${total}</p>
  <p class="rd-asset">${esc(row)}</p>
  <dl class="rd-where">
    <dt>Listed under</dt><dd>${heading ? esc(heading) : "No heading above it on the form"}</dd>
    <dt>Name as printed</dt><dd>${d.label ? esc(d.label) : "Not found in the scan's text: see the picture"}</dd>
    ${first.sec || first.n ? `<dt>On the form</dt><dd>${[first.sec ? `Part ${esc(first.sec)}` : "", first.n ? `numbered ${esc(first.n)}` : ""].filter(Boolean).join(", ")}</dd>` : ""}
  </dl>
  ${picture}
  <p class="small">${d.kind === "ocr" ? "Both readings agree, but the scan's text doesn't show this value. Check it against the picture." : "The readings differ. The highlighted field is where."}</p>
  <div class="rd-grid rd-cols-${readings.length}">
    ${readings.map((r) => `<div class="rd-head"><span class="rd-name">${r.label}</span>${r.suggested ? '<span class="chip chip--light chip--sm">Suggested</span>' : ""}</div>`).join("")}
    ${names.map((name) => `<div class="rd-field">${esc(name)}</div>${readings.map((r) => cell(r, name)).join("")}`).join("")}
    ${readings.map((r) => `<div class="rd-btn">${pick(r.side, "Matches the scan", r.suggested ? "btn btn--primary" : "btn")}</div>`).join("")}
  </div>
  ${pick("x", "Can't tell (the report stays a link)")}
  ${choice ? `<p class="small" role="status">Saved: ${settledWord(choice)}.</p>` : ""}
</section>`;
}

/** The held lines, one card each, with the counter and the reviewer's name. */
function settleSection(id, s, dis, settled, { reviewerName, scanAt }) {
  const done = dis.filter((d) => ["a", "b", "c"].includes(settled[d.key])).length;
  const cant = dis.filter((d) => settled[d.key] === "x").length;
  const counter = `<p class="rd-count" role="status"><strong>${done} of ${dis.length} settled</strong>${cant ? ` · ${cant} can't tell` : ""}</p>`;
  const nameForm = reviewerName
    ? `<form method="post" action="${networthReviewHref(id)}" class="rd-who"><input type="hidden" name="action" value="forget-name"><span class="small">Settling as ${esc(reviewerName)}, shown as "Checked by".</span> <button class="inline-link rd-link" type="submit">Not you?</button></form>`
    : `<form method="post" action="${networthReviewHref(id)}" class="stack-sm"><input type="hidden" name="action" value="name">
  <label class="field"><span class="field-label">Your name, shown with this report as "Checked by". Asked once on this device.</span><input class="input" name="reviewer" required autocomplete="name"></label>
  <button class="btn btn--primary" type="submit">Start</button></form>`;
  return `<section class="card stack-sm"><h2 class="label">Held lines</h2>
  <p class="small">For each line, compare the readings with the picture from the scan and tap "Matches the scan" under the one that does. If none does, tap "Can't tell": the report stays a link until every line is settled.</p>
  ${counter}${nameForm}</section>
${reviewerName ? dis.map((d, i) => lineCard(id, d, i + 1, dis.length, settled[d.key], { reviewerName, scanAt })).join("") : ""}`;
}

/** After the last line is settled: queued, published, or what still blocks it. */
function publishNote(s, dis, settled) {
  if (!s.publish_requested) return "";
  if (s.status === "approved" || s.status === "agreed") return `<p class="banner" role="status">Published${s.reviewed_by ? `, with "Checked by ${esc(s.reviewed_by)}"` : ""}.</p>`;
  if (s.status !== "disagree") return "";
  if (!s.publish_tried || s.publish_tried < s.publish_requested) {
    return `<p class="banner" role="status">Every line is settled. Publishing is queued: the same checks as the workflow's publish mode run within the hour. This page then says Published, or what still blocks it.</p>`;
  }
  const blocks = json(s.problems, []).filter((p) => p.kind === "block");
  const left = dis.filter((d) => !["a", "b", "c"].includes(settled[d.key])).length;
  return `<div class="banner banner--error" role="alert"><p>Still held after the publish check${left ? `: ${left} lines are held again (the scan was read again since)` : ""}.</p>${blocks.length ? `<ul class="plain-list">${blocks.map((p) => `<li class="small">${esc(p.text)}</li>`).join("")}</ul>` : ""}</div>`;
}

function linesTable(lines) {
  return `<div class="table-scroll"><table class="tally-table"><thead><tr><th scope="col">Section</th><th scope="col">Heading</th><th scope="col">Line</th><th scope="col">Value</th><th scope="col">Notes</th></tr></thead><tbody>${lines
    .map((x) => `<tr><td>${esc(x.sec)}</td><td>${esc(x.grp || "")}</td><td>${esc(x.n || "")}</td><td>${esc(x.v || "")}</td><td>${esc([flags(x), x.cred].filter(Boolean).join(" · "))}</td></tr>`)
    .join("")}</tbody></table></div>`;
}

export async function networthScanItem(db, env, id, { error = "", done = "", form = null, page = null, reviewerName = "" } = {}) {
  const s = await db.prepare(`${BASE} WHERE s.report_id = ?`).bind(id).first();
  if (!s) return null;
  const url = safeUrl(s.report_url);
  const scanAt = (p) => (url ? `<a class="inline-link" href="${esc(url)}#page=${p}" target="_blank" rel="noopener">page ${p} of the scan ↗</a>` : `page ${p}`);
  const { lines, dis } = await storedReading(db, id, s);
  const problems = json(s.problems, []);
  const settled = json(s.settled, {});
  const f = form || {};
  const reviewer = esc(f.reviewer || reviewerName || s.reviewed_by || env.REVIEWER_NAME || "");
  const post = (inner) => `<form method="post" action="${networthReviewHref(id)}" class="stack-sm">${inner}</form>`;
  const head = `<header class="page-head"><h1>${esc(who(s))}</h1><p class="subtitle">Annual report for ${esc(String(s.year || ""))} · ${esc(SECTIONS.find((x) => x[0] === s.status)?.[1] || s.status)}</p></header>
${error ? `<p class="banner banner--error" role="alert">${esc(error)}</p>` : ""}${done ? `<p class="banner" role="status">${esc(done)}</p>` : ""}`;

  if (page != null) {
    const here = lines.filter((x) => x.page === page);
    return {
      title: `Page ${page}: ${who(s)}`,
      main: `${head}<p><a class="inline-link" href="${networthReviewHref(id)}">← All pages</a></p>
<section class="card stack-sm"><p class="small">${here.length} lines read from ${scanAt(page)}. Compare each one with the scan.</p></section>
${here.length ? linesTable(here) : '<p class="small secondary">No lines from this page.</p>'}`,
    };
  }

  const pages = [...new Set(lines.map((x) => x.page))].sort((a, b) => a - b);
  const counts = Object.fromEntries(pages.map((p) => [p, lines.filter((x) => x.page === p).length]));
  const settleForm = s.status === "disagree" && dis.length ? settleSection(id, s, dis, settled, { reviewerName, scanAt }) : "";
  const queued = publishNote(s, dis, settled);
  let actions = "";
  if (s.status === "agreed") {
    actions = `<section class="card stack-sm"><h2 class="label">Confirm</h2>
${post(`<input type="hidden" name="action" value="approve">
  <label class="check-row"><input type="checkbox" name="compared" value="1" required> <span class="small">I compared the lines with the scan, page by page.</span></label>
  <label class="field"><span class="field-label">Your name, as shown with this report</span><input class="input" name="reviewer" required autocomplete="name" value="${reviewer}"></label>
  <button class="btn btn--primary" type="submit">Confirm: show "Checked by"</button>`)}</section>`;
  }
  if (["agreed", "approved"].includes(s.status)) {
    actions += `<section class="card stack-sm"><h2 class="label">Take down</h2><p class="small">Removes this report from "Net worth, as reported"; it shows as a link again.</p>
${post(`<input type="hidden" name="action" value="reject">
  <label class="field"><span class="field-label">What's wrong (kept with the report)</span><input class="input" name="reason" required value="${esc(f.reason || "")}"></label>
  <label class="field"><span class="field-label">Your name</span><input class="input" name="reviewer" required autocomplete="name" value="${reviewer}"></label>
  <button class="btn" type="submit">Take down</button>`)}</section>`;
  }
  return {
    title: `Scanned net worth report: ${who(s)}`,
    main: `${head}
<section class="card stack-sm">
  <p>${url ? `<a class="inline-link" href="${esc(url)}" target="_blank" rel="noopener">Open the scanned report</a> ↗` : "No document link."}</p>
  <p class="small secondary">Read by ${esc(s.models || "—")}${s.read_at ? ` on ${esc(fmtDate(s.read_at.slice(0, 10)))}` : ""} · ${s.lines_total || 0} lines · cost $${((s.cost_cents || 0) / 100).toFixed(2)}.</p>
  ${s.low != null && ["agreed", "approved"].includes(s.status) ? `<p class="small">Published: ${s.assets} assets, ${s.liabilities} liabilities: ${money(s.low)}${s.low_open ? " or less" : ""} to ${money(s.high)}${s.high_open ? " or more" : ""}.</p>` : ""}
  ${s.reviewed_by ? `<p class="small">${s.status === "rejected" ? "Taken down" : s.status === "approved" ? "Confirmed" : "Lines settled"} by ${esc(s.reviewed_by)}${s.reviewed_at ? `, ${esc(fmtDate(s.reviewed_at.slice(0, 10)))}` : ""}${s.reject_reason ? `: ${esc(s.reject_reason)}` : ""}</p>` : ""}
</section>
${queued}
${problems.length ? `<section class="card stack-sm"><h2 class="label">What the checks noted</h2><ul class="plain-list">${problems.map((p) => `<li class="small">${p.kind === "block" ? "Held: " : ""}${esc(p.text)}</li>`).join("")}</ul></section>` : ""}
${settleForm}
${actions}
<section class="stack-sm"><h2 class="label">Lines both readings agreed on, by page (${lines.length})</h2>
${pages.length ? `<div class="card compact-list">${pages.map((p) => `<a class="compact-row" href="${networthReviewHref(id)}?page=${p}"><span class="cr-main"><span class="cr-title">Page ${p}</span><span class="cr-meta">${counts[p]} lines</span></span><span class="chev" aria-hidden="true">›</span></a>`).join("")}</div>` : '<p class="small secondary">None.</p>'}</section>`,
  };
}

/** A POST on /admin/review/networth/<id>/. Returns {done} or {error, form}. */
export async function networthScanChange(db, id, rawForm, email) {
  const action = String(rawForm.get("action") || "");
  const form = { reviewer: clean(rawForm.get("reviewer"), 80), reason: clean(rawForm.get("reason"), 300) };
  const s = await db.prepare("SELECT * FROM networth_scans WHERE report_id = ?").bind(id).first();
  if (!s) return { error: "No such report.", form };
  if (action === "name") {
    if (!form.reviewer) return { error: "Enter your name.", form };
    return { done: `Thanks, ${form.reviewer}. Your name is remembered on this device.`, cookie: form.reviewer };
  }
  if (action === "forget-name") return { done: "Name cleared. Enter yours to continue.", cookie: "" };
  if (!form.reviewer) return { error: "Enter your name.", form };
  if (action === "pick") {
    if (s.status !== "disagree") return { error: "This report has no held lines left to settle.", form };
    const key = String(rawForm.get("key") || "");
    const choice = String(rawForm.get("choice") || "");
    const { dis } = await storedReading(db, id, s);
    const d = dis.find((x) => x.key === key);
    if (!d) return { error: "That line isn't held any more.", form };
    if (!["a", "b", "c", "x"].includes(choice) || (choice === "c" && d.c === undefined)) return { error: "Pick one of the readings, or Can't tell.", form };
    const settled = { ...json(s.settled, {}), [key]: choice };
    const keys = dis.map((x) => x.key);
    const done = keys.filter((k) => ["a", "b", "c"].includes(settled[k])).length;
    const all = done === keys.length;
    await db.prepare(`UPDATE networth_scans SET settled = ?, reviewed_by = ?, reviewer_email = ?, reviewed_at = datetime('now'),
        publish_requested = CASE WHEN ? THEN datetime('now') ELSE NULL END WHERE report_id = ?`).bind(JSON.stringify(settled), form.reviewer, email || null, all ? 1 : 0, id).run();
    const next = keys.find((k, i) => i > keys.indexOf(key) && !["a", "b", "c", "x"].includes(settled[k])) || keys.find((k) => !["a", "b", "c", "x"].includes(settled[k]));
    return {
      done: all
        ? `Every line is settled (${done} of ${keys.length}). Publishing is queued: the same checks as the workflow's publish mode run within the hour.`
        : `Saved. ${done} of ${keys.length} settled.`,
      anchor: next ? `line-${next}` : "",
      cookie: form.reviewer,
    };
  }
  if (action === "reject") {
    if (!["agreed", "approved"].includes(s.status)) return { error: "Only a published report can be taken down.", form };
    if (!form.reason) return { error: "Say what's wrong: it's kept with the report.", form };
    await db.batch([
      db.prepare("UPDATE networth_scans SET status = 'rejected', reviewed_by = ?, reviewer_email = ?, reviewed_at = datetime('now'), reject_reason = ? WHERE report_id = ?").bind(form.reviewer, email || null, form.reason, id),
      db.prepare(`UPDATE networth_reports SET status = 'scan', method = NULL, reason = 'Read by AI, taken down after review', assets = NULL, liabilities = NULL, asset_min = NULL, asset_max = NULL,
        liab_min = NULL, liab_max = NULL, low = NULL, high = NULL, low_open = 0, high_open = 0, residence_mortgages = 0, parser = NULL WHERE id = ?`).bind(id),
    ]);
    return { done: "Taken down. The report is a link again on public pages." };
  }
  if (action !== "approve") return { error: "Unknown action.", form };
  if (s.status !== "agreed") return { error: "Only a report published by AI can be confirmed.", form };
  if (rawForm.get("compared") !== "1") return { error: "Tick the box once you've compared the lines with the scan.", form };
  await db.prepare("UPDATE networth_scans SET status = 'approved', reviewed_by = ?, reviewer_email = ?, reviewed_at = datetime('now') WHERE report_id = ?").bind(form.reviewer, email || null, id).run();
  return { done: `Confirmed. The report now shows "Checked by ${form.reviewer}".` };
}
