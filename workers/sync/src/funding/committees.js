// Which committees count (docs/funding.md, "Which committees count"). Pure: used by the funding step
// (workers/sync/src/funding/sync.js) and by the pages (functions/_lib/money-line.js, funding.js).
//
// The same rule for every official the FEC ties committees to (members of Congress, the President, the
// Vice President):
//   campaign    the candidate's authorized committees (designation P, principal, or A, authorized)
//   leadership  leadership PACs the candidate sponsors (designation D)
//   joint       joint fundraising committees the FEC links to the candidate (designation J)
// Never a super PAC or other independent-expenditure-only committee (types O and I): those stay in
// outside spending, for and against. "Raised" adds campaign and leadership; a joint fundraising committee
// passes its money on to the committees it raises for, so it is shown on its own and never added in.
// Money one counted committee moved to another of the same official's is counted once (transfersFromOwn).

export const ROLE_LABELS = { campaign: "Campaign committee", leadership: "Leadership PAC", joint: "Joint fundraising committee" };

// Super PACs (O) and independent-expenditure-only filers (I).
const IE_ONLY = new Set(["O", "I"]);

/** An FEC committee record → "campaign" | "leadership" | "joint" | null (not counted). */
export function committeeRole(c) {
  if (!c || !c.committee_id || IE_ONLY.has(c.committee_type)) return null;
  if (c.designation === "P" || c.designation === "A") return "campaign";
  if (c.designation === "D") return "leadership";
  if (c.designation === "J") return "joint";
  return null;
}

export const committeePage = (id, cycle) => `https://www.fec.gov/data/committee/${id}/?cycle=${cycle}`;

/** Whether a committee record can have reports in the period (its cycles, or a filing since the period began). */
export function activeIn(c, cycle) {
  if (Array.isArray(c.cycles) && c.cycles.length) return c.cycles.includes(cycle);
  return !c.last_file_date || String(c.last_file_date).slice(0, 10) >= `${cycle - 1}-01-01`;
}

/**
 * The committees to read for an official: from /candidate/{id}/committees/ (every cycle) and
 * /committees/?sponsor_candidate_id={id}, counted roles only, active in the period, each once.
 */
export function committeesToRead(lists, cycle) {
  const out = new Map();
  for (const c of lists.flat()) {
    const role = committeeRole(c);
    if (!role || out.has(c.committee_id) || !activeIn(c, cycle)) continue;
    out.set(c.committee_id, { committee_id: c.committee_id, name: c.name || c.committee_id, role, designation: c.designation || null, committee_type: c.committee_type || null });
  }
  return [...out.values()];
}

/**
 * /committee/{id}/totals/?cycle= results → { receipts, coverage_end, transfers_in } for the period, or null.
 * transfers_in: what the committee reported receiving from affiliated committees and, for a campaign
 * committee, from the candidate's other authorized committees (from anyone; transfersFromOwn() keeps
 * the part from the official's own counted committees).
 */
export function committeeTotals(results, cycle, role = null) {
  const r = (results || []).find((x) => Number(x.cycle) === cycle) || null;
  if (!r) return null;
  const receipts = Number(r.receipts);
  if (!Number.isFinite(receipts)) return null;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const transfers_in = n(r.transfers_from_affiliated_committee) + (role === "campaign" ? n(r.transfers_from_other_authorized_committee) : 0);
  return { receipts, coverage_end: r.coverage_end_date ? String(r.coverage_end_date).slice(0, 10) : null, transfers_in };
}

/** The roles "Raised" adds; money moved between these committees of one official is counted once. */
export const COUNTED_ROLES = new Set(["campaign", "leadership"]);

/**
 * Schedule A receipts of one committee → { own, own_campaign }: what it received from the official's other
 * counted committees (`senders`: { committee_id: role }, never itself), and the part of that from their
 * campaign committees. Memo entries are left out (they repeat another line). Never more than `cap`, the
 * transfers its totals report, so a partial list never takes off too much.
 */
export function transfersFromOwn(rows, senders, self, cap) {
  let own = 0;
  let fromCampaign = 0;
  for (const r of rows || []) {
    const role = r.contributor_id && r.contributor_id !== self ? (senders || {})[r.contributor_id] : null;
    if (!COUNTED_ROLES.has(role) || r.memo_code === "X") continue;
    const a = Number(r.contribution_receipt_amount);
    if (!(Number.isFinite(a) && a > 0)) continue;
    own += a;
    if (role === "campaign") fromCampaign += a;
  }
  const max = Number.isFinite(Number(cap)) ? Math.max(0, Number(cap)) : Infinity;
  const r2 = (x) => Math.round(Math.min(x, max) * 100) / 100;
  return { own: r2(own), own_campaign: r2(fromCampaign) };
}

/**
 * What "Raised" adds: { campaign, leadership, joint, transfers, total }. Campaign committees: the FEC's
 * candidate totals for the period when it has them (they combine the candidate's authorized committees and
 * already count transfers between those once), else the authorized committees' own reports added up.
 * Leadership PACs: their own reports. Each less what it received from another of the official's counted
 * committees (`transfers_own`; `transfers_own_campaign` is the part from campaign committees, already out of
 * the candidate totals), so money moved between them is counted once; `transfers` is what was taken off.
 * Joint: listed, never in total.
 */
export function raisedParts(candidateReceipts, committees) {
  const of = (role, k) => (committees || []).filter((c) => c.role === role).reduce((s, c) => s + (Number(c[k]) || 0), 0);
  const fromTotals = Number(candidateReceipts) > 0;
  const moved = {
    campaign: of("campaign", "transfers_own") - (fromTotals ? of("campaign", "transfers_own_campaign") : 0),
    leadership: of("leadership", "transfers_own"),
  };
  const campaign = Math.max(0, (fromTotals ? Number(candidateReceipts) : of("campaign", "receipts")) - moved.campaign);
  const leadership = Math.max(0, of("leadership", "receipts") - moved.leadership);
  const transfers = Math.round((moved.campaign + moved.leadership) * 100) / 100;
  return { campaign, leadership, joint: of("joint", "receipts"), transfers, total: campaign + leadership };
}
