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
