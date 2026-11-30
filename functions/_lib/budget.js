// Federal spending and receipts from OMB's Public Budget Database (data/budget/, built weekly by
// tools/build_budget.py; docs/agencies.md "OMB outlays", docs/sitemap.md). Pages read the JSON only:
// nothing is summed on a visit, every figure is one the builder wrote for an actual fiscal year, with
// its year and source. Missing data shows nothing (never "$0", never an estimate).
//
//   Home's nation section    one figure per row ("$X spent", "$X collected"), in the row's status slot
//   Browse → Federal         "What Congress spends": the Legislative Branch, bureau by bureau, ten years
//   /bodies/us-supreme-court/  the Supreme Court's outlays, then the rest of the Judicial Branch
//   /agencies/<slug>/        one gray line: OMB's outlays for the same agency and year, when OMB lists it
import { esc, safeUrl } from "./render.js";
import { asset } from "./geo.js";
import { compactMoney } from "./networth.js";
import { miniBars } from "./charts.js";

export const loadBudget = (env, request) => asset(env, request, "/data/budget/federal.json");
export const loadBudgetAgencies = (env, request) => asset(env, request, "/data/budget/agencies.json");

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const at = (series, year) => (series && isNum(series[String(year)]) ? series[String(year)] : null);

/** "FY2024 · OMB": the gray meta for a figure. */
export const figureMeta = (b) => `FY${b.latest} · OMB`;

/**
 * One Home figure: { text: "$6.8T spent", meta: "FY2024 · OMB" } or null. `kind`: executive, legislative,
 * supreme_court or receipts. Only a number the file has for its latest actual year.
 */
export function budgetFigure(b, kind) {
  if (!b || !isNum(b.latest)) return null;
  const series = kind === "receipts" ? b.receipts : b[kind] && b[kind].outlays;
  const v = at(series, b.latest);
  if (v == null) return null;
  return { amount: v, text: `${compactMoney(v)} ${kind === "receipts" ? "collected" : "spent"}`, meta: figureMeta(b) };
}

/** The figure in a row's status slot (the text color, like every amount); "" when there's none. */
export const figureStatus = (f) => (f ? `<span class="list-status row-amount">${esc(f.text)}</span>` : "");

const fy = (y) => `FY${y}`;
const sourceLine = (b, what) => {
  const s = b.sources && b.sources.outlays;
  const link = s && safeUrl(s.url) ? `<a class="inline-link" href="${esc(s.url)}" target="_blank" rel="noopener">OMB's Public Budget Database ↗</a>` : "OMB's Public Budget Database";
  return `<p class="hint">${esc(what)}, fiscal years ${b.years[0]} to ${b.latest} (October to September), actual outlays as OMB lists them, from ${link}${b.edition ? `, published with the Budget for Fiscal Year ${esc(String(b.edition))}` : ""}. Each year is checked against OMB's Historical Table 1.1.</p>`;
};

/**
 * Rows of bureaus with their latest year's outlays, in the file's order. A bureau without a figure that
 * year, or with none spent (a bureau that has closed), is left out, so no row reads "$0". A negative
 * figure (offsetting collections, as OMB records them) is shown as listed.
 */
function bureauRows(b, bureaus, branchName = "") {
  return (bureaus || [])
    .filter((x) => at(x.outlays, b.latest) != null && at(x.outlays, b.latest) !== 0)
    .map((x) => `<div class="list-row"><div><div class="list-title">${esc(x.name)}</div>${x.name === branchName ? '<div class="list-meta">Recorded for the branch as a whole</div>' : ""}</div><span class="list-status row-amount">${esc(compactMoney(at(x.outlays, b.latest)))}</span></div>`)
    .join("");
}

function tenYears(b, series, label) {
  const points = (b.years || []).map((y) => ({ label: fy(y), tick: y === b.years[0] || y === b.latest ? String(y) : "", value: at(series, y) })).filter((p) => p.value != null);
  return miniBars(points, { format: compactMoney, caption: `${esc(label)}, by fiscal year`, ariaLabel: `${label}, fiscal years ${b.years[0]} to ${b.latest}`, head: ["Fiscal year", "Outlays"] });
}

/** "What Congress spends": the Legislative Branch's outlays, its bureaus, ten years; "" without data. */
export function congressSpendsCard(b) {
  const leg = b && b.legislative;
  const total = leg && at(leg.outlays, b.latest);
  if (total == null) return "";
  return `
<section class="card stack-sm" id="congress-spends" aria-labelledby="h-congress-spends">
  <h3 class="list-title" id="h-congress-spends">What Congress spends</h3>
  <p class="small"><strong>${esc(compactMoney(total))}</strong> in outlays in ${esc(fy(b.latest))}: the Legislative Branch, every part of it.</p>
  <div>${bureauRows(b, leg.bureaus, leg.name)}</div>
  ${tenYears(b, leg.outlays, "Legislative Branch outlays")}
  ${sourceLine(b, "The Legislative Branch's outlays by bureau")}
</section>`;
}

/** The Supreme Court's outlays, then the rest of the Judicial Branch; "" without data. */
export function courtSpendsCard(b) {
  const court = b && b.supreme_court;
  const v = court && at(court.outlays, b.latest);
  if (v == null) return "";
  const rest = ((b.judicial && b.judicial.bureaus) || []).filter((x) => x.code !== court.code);
  return `
<section class="card stack-sm" id="court-spends" aria-labelledby="h-court-spends">
  <h3 class="list-title" id="h-court-spends">What the Court spends</h3>
  <p class="small"><strong>${esc(compactMoney(v))}</strong> in outlays in ${esc(fy(b.latest))}: ${esc(court.name)}.</p>
  ${tenYears(b, court.outlays, `${court.name} outlays`)}
  ${rest.length && bureauRows(b, rest, b.judicial.name) ? `<p class="small secondary">The rest of the Judicial Branch, ${esc(fy(b.latest))}:</p><div>${bureauRows(b, rest, b.judicial.name)}</div>` : ""}
  ${sourceLine(b, "The Judicial Branch's outlays by bureau")}
</section>`;
}

/** /taxes/: the receipts figure Home's Taxes row shows, what it counts, and where to see it by year; "" without data. */
export function receiptsLine(b) {
  const f = budgetFigure(b, "receipts");
  if (!f) return "";
  const s = b.sources && b.sources.receipts;
  return `<p class="small secondary">Federal receipts in ${esc(fy(b.latest))}: ${esc(compactMoney(f.amount))}, every source (income, payroll, corporate and other taxes, customs duties and fees), from ${s && safeUrl(s.url) ? `<a class="inline-link" href="${esc(s.url)}" target="_blank" rel="noopener">OMB's Public Budget Database ↗</a>` : "OMB's Public Budget Database"}. <a class="inline-link" href="/finances/">Year by year ›</a></p>`;
}

/** /agencies/: the executive branch figure Home shows, with how it's counted; "" without data. */
export function executiveSpendsLine(b) {
  const f = budgetFigure(b, "executive");
  if (!f) return "";
  const s = b.sources && b.sources.outlays;
  return `<p class="small secondary">Executive branch outlays in ${esc(fy(b.latest))}: ${esc(compactMoney(f.amount))}. ${esc(b.executive.how || "")}, from ${s && safeUrl(s.url) ? `<a class="inline-link" href="${esc(s.url)}" target="_blank" rel="noopener">OMB's Public Budget Database ↗</a>` : "OMB's Public Budget Database"}.</p>`;
}

/**
 * The OMB agency for an agency page: the one OMB agency whose accounts carry the page's USAspending
 * top-tier (Treasury) code, and only when no other agency on ThePillory has a code in that OMB agency
 * (so a catch-all like "Other Independent Agencies" is never shown as one agency's). Pure.
 */
export function ombAgencyFor(file, usasCode, otherCodes = new Set()) {
  if (!file || !usasCode) return null;
  const code = String(usasCode).padStart(3, "0");
  const found = (file.agencies || []).filter((a) => (a.treasury_codes || []).includes(code));
  if (found.length !== 1) return null;
  if (found[0].treasury_codes.some((c) => c !== code && otherCodes.has(c))) return null;
  return found[0];
}

/**
 * The gray line under an agency page's first Money figure: OMB's outlays for the same agency and year,
 * when OMB lists that year as actual; "" otherwise. The two sources are never combined.
 */
export function ombAgencyLine(file, agency, year) {
  if (!file || !agency || !isNum(year) || year > file.latest) return "";
  const v = at(agency.outlays, year);
  if (v == null) return "";
  const s = file.source;
  return `<p class="small secondary">OMB lists ${esc(compactMoney(v))} in outlays for ${esc(agency.name)} in ${esc(fy(year))}, from ${s && safeUrl(s.url) ? `<a class="inline-link" href="${esc(s.url)}" target="_blank" rel="noopener">OMB's Public Budget Database ↗</a>` : "OMB's Public Budget Database"}. A different source from USAspending.gov; the two can differ slightly, and they aren't added together.</p>`;
}
