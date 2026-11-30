// node --test test/budget.test.mjs
// Home's nation figures and the spending cards (functions/_lib/budget.js; data/budget/ from
// tools/build_budget.py, OMB's Public Budget Database): one sourced figure per row, from the JSON
// only, with its year and source; nothing when the data is missing, never "$0" for missing data,
// no comparisons, rankings or "per person" figures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { budgetFigure, figureStatus, congressSpendsCard, courtSpendsCard, executiveSpendsLine, receiptsLine, ombAgencyFor, ombAgencyLine } from "../../../functions/_lib/budget.js";
import { nationSection } from "../../../functions/_lib/home.js";
import { compactMoney } from "../../../functions/_lib/networth.js";

const years = [2022, 2023, 2024];
const series = (a, b, c) => ({ 2022: a, 2023: b, 2024: c });
const FILE = {
  edition: 2026,
  latest: 2024,
  years,
  sources: {
    outlays: { url: "https://www.whitehouse.gov/wp-content/uploads/2025/05/outlays_fy2026.xlsx", label: "OMB Public Budget Database, outlays" },
    receipts: { url: "https://www.whitehouse.gov/wp-content/uploads/2025/05/receipts_fy2026.xlsx", label: "OMB Public Budget Database, receipts" },
  },
  outlays: series(6.27e12, 6.13e12, 6.75e12),
  receipts: series(4.9e12, 4.44e12, 4.92e12),
  executive: { how: "Total outlays less the Legislative Branch and the Judicial Branch, as OMB lists them", outlays: series(6.25e12, 6.11e12, 6.73e12) },
  legislative: {
    code: "001",
    name: "Legislative Branch",
    outlays: series(5.6e9, 6.1e9, 6.9e9),
    bureaus: [
      { code: "05", name: "Senate", outlays: series(1.1e9, 1.2e9, 1.3e9) },
      { code: "10", name: "House of Representatives", outlays: series(1.6e9, 1.7e9, 1.8e9) },
      { code: "18", name: "Government Accountability Office", outlays: series(7e8, 7.4e8, 7.9e8) },
    ],
  },
  judicial: {
    code: "002",
    name: "Judicial Branch",
    outlays: series(8.3e9, 8.6e9, 9.1e9),
    bureaus: [
      { code: "05", name: "Supreme Court of the United States", outlays: series(1.3e8, 1.4e8, 1.5e8) },
      { code: "15", name: "Courts of Appeals, District Courts, and other Judicial Services", outlays: series(6.3e9, 6.5e9, 6.9e9) },
    ],
  },
  supreme_court: { code: "05", name: "Supreme Court of the United States", outlays: series(1.3e8, 1.4e8, 1.5e8) },
};

const BANNED = /per person|per capita|rank|more than|less than|compared|\$0\b|waste|bloat|record high|record low/i;

test("Home: one sourced figure per row, in the row's status slot, year and source in the gray line", () => {
  const html = nationSection({ st: "CA", name: "California" }, FILE);
  const row = (title) => {
    const at = html.indexOf(`<div class="list-title">${title}</div>`);
    return html.slice(html.lastIndexOf("<a ", at), html.indexOf("</a>", at));
  };
  assert.match(row("President &amp; Cabinet"), /href="\/agencies\/"/);
  assert.match(row("President &amp; Cabinet"), /The executive branch · FY2024 · OMB<\/div>/);
  assert.match(row("President &amp; Cabinet"), /<span class="list-status row-amount">\$6\.7T spent<\/span>/);
  assert.match(row("Congress"), /href="\/reps\/\?state=CA#congress-spends"/);
  assert.match(row("Congress"), /<span class="list-status row-amount">\$6\.9B spent<\/span>/);
  assert.match(row("Supreme Court"), /href="\/bodies\/us-supreme-court\/"/);
  assert.match(row("Supreme Court"), /<span class="list-status row-amount">\$150M spent<\/span>/);
  assert.match(row("Taxes"), /<span class="list-status row-amount">\$4\.9T collected<\/span>/);
  assert.match(row("Taxes"), /· FY2024 · OMB<\/div>/);
  assert.match(row("Agencies"), /<span class="list-status row-amount">\$6\.7T spent<\/span>/);
  // No colors, arrows or new classes: the row's own status style.
  assert.doesNotMatch(html, /[↑↓▲▼]|row-up|row-down|class="[^"]*(red|green)/);
  assert.doesNotMatch(html.replace(/<[^>]+>/g, " "), BANNED);
});

test("no figure when the data is missing, and never $0 for missing data", () => {
  // No file at all: the rows as before, no status, no year.
  const none = nationSection(null, null);
  assert.doesNotMatch(none, /list-status|FY\d{4}|spent|collected/);
  assert.match(none, /href="\/bodies\/us-executive\/"/, "without the figure, the row keeps its own page");
  // A year the file doesn't have, or a missing part: nothing for that row only.
  const gap = { ...FILE, supreme_court: { ...FILE.supreme_court, outlays: { 2022: 1.3e8, 2023: 1.4e8 } }, receipts: {} };
  const html = nationSection(null, gap);
  assert.equal(budgetFigure(gap, "supreme_court"), null);
  assert.equal(budgetFigure(gap, "receipts"), null);
  assert.equal(budgetFigure({ ...FILE, legislative: undefined }, "legislative"), null);
  assert.equal(budgetFigure({ ...FILE, latest: null }, "executive"), null);
  assert.equal(budgetFigure({ ...FILE, executive: { outlays: { 2024: null } } }, "executive"), null);
  assert.equal(budgetFigure({ ...FILE, executive: { outlays: { 2024: "6.7e12" } } }, "executive"), null, "a string isn't a figure");
  assert.doesNotMatch(html, /\$0\b/);
  assert.equal(figureStatus(null), "");
  // The cards and lines: nothing without data.
  assert.equal(congressSpendsCard(null), "");
  assert.equal(congressSpendsCard({ ...FILE, legislative: undefined }), "");
  assert.equal(courtSpendsCard({ ...FILE, supreme_court: undefined }), "");
  assert.equal(executiveSpendsLine(null), "");
  assert.equal(receiptsLine({ ...FILE, receipts: {} }), "");
});

test("What Congress spends and What the Court spends: each bureau, ten years, the source", () => {
  const c = congressSpendsCard(FILE);
  assert.match(c, /id="congress-spends"/);
  assert.match(c, /\$6\.9B<\/strong> in outlays in FY2024: the Legislative Branch/);
  for (const b of ["Senate", "House of Representatives", "Government Accountability Office"]) assert.match(c, new RegExp(`<div class="list-title">${b}</div>`));
  assert.match(c, /class="mini-bars"/);
  assert.match(c, /outlays_fy2026\.xlsx/);
  assert.match(c, /fiscal years 2022 to 2024/);
  // Bureaus keep the file's order: never sorted by money.
  assert.ok(c.indexOf("Senate") < c.indexOf("House of Representatives") && c.indexOf("House of Representatives") < c.indexOf("Government Accountability Office"));
  const j = courtSpendsCard(FILE);
  assert.match(j, /\$150M<\/strong> in outlays in FY2024: Supreme Court of the United States/);
  assert.match(j, /The rest of the Judicial Branch/);
  assert.match(j, /Courts of Appeals, District Courts/);
  assert.doesNotMatch(j.replace(/<[^>]+>/g, " "), BANNED);
});

test("agency pages: OMB's line only for one unambiguous OMB agency and the same actual year", () => {
  const file = {
    latest: 2024,
    source: { url: "https://www.whitehouse.gov/wp-content/uploads/2025/05/outlays_fy2026.xlsx" },
    agencies: [
      { code: "005", name: "Department of Agriculture", treasury_codes: ["012"], outlays: { 2024: 2.4e11 } },
      { code: "007", name: "Department of Defense--Military Programs", treasury_codes: ["017", "021", "057", "097"], outlays: { 2024: 8.2e11 } },
      { code: "999", name: "Other Independent Agencies", treasury_codes: ["029", "095", "337"], outlays: { 2024: 3e10 } },
    ],
  };
  const usda = ombAgencyFor(file, "012", new Set(["097", "029", "095"]));
  assert.equal(usda.code, "005");
  assert.equal(ombAgencyFor(file, "097", new Set(["012"])).code, "007", "DoD's own components aren't other agencies here");
  assert.equal(ombAgencyFor(file, "029", new Set(["095", "012"])), null, "a catch-all is never one agency's");
  assert.equal(ombAgencyFor(file, "999", new Set()), null);
  assert.match(ombAgencyLine(file, usda, 2024), /OMB lists \$240B in outlays for Department of Agriculture in FY2024/);
  assert.match(ombAgencyLine(file, usda, 2024), /aren't added together/);
  assert.equal(ombAgencyLine(file, usda, 2025), "", "a year OMB hasn't published as actual: nothing");
  assert.equal(ombAgencyLine(file, { ...usda, outlays: {} }, 2024), "");
  const src = readFileSync(new URL("../../../functions/_lib/agencies.js", import.meta.url), "utf8");
  assert.match(src, /omb && !open \? ombAgencyLine\(omb\.file, omb\.agency, latest\.fy\)/, "only for a complete year, under the first figure");
});

test("trillions read as T; pages read the JSON only, nothing summed on a visit", () => {
  assert.equal(compactMoney(6.75e12), "$6.8T");
  assert.equal(compactMoney(25.4e12), "$25T");
  assert.equal(compactMoney(2.9e9), "$2.9B");
  const src = readFileSync(new URL("../../../functions/_lib/budget.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\.reduce\(|\+=|prepare\(/, "no sums or queries on a visit");
  assert.match(readFileSync(new URL("../../../functions/_lib/home.js", import.meta.url), "utf8"), /loadSection\("hub budget", \(\) => loadBudget\(env, request\), null\)/);
});
