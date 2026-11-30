// /agencies/ and /agencies/<slug>/ (docs/agencies.md; functions/_lib/agencies.js). The same for
// every visitor, so kept at the edge for five minutes. Reads only by key or the agency's index.
import { page, notFound, notLoaded, guard, edgeCached, loadSection, FAILED, sectionError } from "../_lib/render.js";
import { loadIndex, loadAgency, indexMain, agencyMain, PER_PAGE } from "../_lib/agencies.js";
import { loadBudget, loadBudgetAgencies, ombAgencyFor, executiveSpendsLine } from "../_lib/budget.js";

const CACHE_SECONDS = 300;
const SLUG = /^[a-z0-9][a-z0-9-]{0,120}$/;

export const onRequestGet = guard(async (context) => {
  const url = new URL(context.request.url);
  if (!url.pathname.endsWith("/")) return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301);
  const parts = (context.params.path || []).filter(Boolean);
  if (!parts.length) return edgeCached(context, CACHE_SECONDS, () => index(context.env, url, context.request));
  if (parts.length === 1 && SLUG.test(parts[0])) return edgeCached(context, CACHE_SECONDS, () => agency(context.env, parts[0], context.request));
  return notFound("No page at this address.", "laws", ["Agencies", "/agencies/"]);
}, { tab: "laws" });

async function index(env, url, request) {
  if (!env.DB) return notLoaded("Agencies", "laws", false, ["Laws", "/laws/"]);
  const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
  const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
  const [data, budget] = await Promise.all([
    loadSection("agencies", () => loadIndex(env.DB, { q, offset: offset - (offset % PER_PAGE) }), null),
    // The executive branch's outlays, as Home shows them (functions/_lib/budget.js), on the first page only.
    offset || q ? null : loadSection("agencies budget", () => loadBudget(env, request), null),
  ]);
  const main = data === FAILED ? sectionError("Agencies") : indexMain(data, { lead: budget && budget !== FAILED ? executiveSpendsLine(budget) : "" });
  return page("Agencies", main, { tab: "laws", back: offset || q ? ["Agencies", "/agencies/"] : ["Laws", "/laws/"], partial: data === FAILED });
}

async function agency(env, id, request) {
  if (!env.DB) return notLoaded("Agencies", "laws", false, ["Agencies", "/agencies/"]);
  const data = await loadSection("agency", () => loadAgency(env.DB, id), null);
  // OMB's outlays for the same agency (functions/_lib/budget.js ombAgencyFor()): one JSON file and the
  // other agencies' USAspending codes, so a catch-all OMB agency is never shown as this one's.
  if (data && data !== FAILED && data.agency.usas_code && data.agency.kind !== "sub-agency") {
    const omb = await loadSection("agency omb", async () => {
      const file = await loadBudgetAgencies(env, request);
      if (!file) return null;
      const { results } = await env.DB.prepare("SELECT usas_code FROM agencies WHERE usas_code IS NOT NULL AND id != ?").bind(id).all();
      const agency = ombAgencyFor(file, data.agency.usas_code, new Set(results.map((r) => String(r.usas_code).padStart(3, "0"))));
      return agency ? { file, agency } : null;
    }, null);
    if (omb && omb !== FAILED) data.omb = omb;
  }
  if (data === FAILED) return page("Agency", sectionError("Agency"), { tab: "laws", back: ["Agencies", "/agencies/"], partial: true });
  if (!data) return notFound("No agency with this address is loaded. Agencies load weekly from the Federal Register.", "laws", ["Agencies", "/agencies/"]);
  return page(data.agency.name, agencyMain(data), { tab: "laws", back: [data.agency.parent_name || "Agencies", data.agency.parent_id ? `/agencies/${data.agency.parent_id}/` : "/agencies/"] });
}
