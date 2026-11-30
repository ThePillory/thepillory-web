// The completeness check's names and counts (src/coverage/gaps.js). Pure, so the admin page
// (functions/_lib/health-pages.js) can import it without the Worker's database code.
export const FACTS = ["money", "networth", "trades", "step"];
export const FACT_LABELS = { money: "Campaign money", networth: "Net worth", trades: "Stock trades", step: "Sync steps" };

/** Counts by fact: { money, networth, trades, step, total }. */
export function gapCounts(gaps) {
  const c = Object.fromEntries(FACTS.map((f) => [f, 0]));
  for (const g of gaps || []) c[g.fact] = (c[g.fact] || 0) + 1;
  c.total = (gaps || []).length;
  return c;
}

/** Where the weekly step keeps the public coverage counts (sync_state). */
export const COUNTS_KEY = "coverage_counts";

/** The three public lines, counts only: ["Campaign money: 512 of 660 officials loaded", …]. Pure. */
export function countLines(c) {
  if (!c) return [];
  const n = (x) => Number(x || 0).toLocaleString("en-US");
  return [
    `Campaign money: ${n(c.money.loaded)} of ${n(c.money.of)} officials loaded`,
    `Net worth: ${n(c.networth.read)} of ${n(c.networth.of)} officials with a report read`,
    `Being read: ${n(c.reading)} scanned reports`,
  ];
}

