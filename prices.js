/* Average cost per person for activities and restaurants.
   The model is asked for a number, but model output is never trusted: this module checks it, rounds it,
   and falls back to the price level ($ to $$$$) when the number is missing or unusable. */

const TIER = {
  activities: { "$": 15, "$$": 45, "$$$": 100, "$$$$": 180 },
  dining: { "$": 15, "$$": 35, "$$$": 70, "$$$$": 130 },
};
const DEFAULT = { activities: 45, dining: 35 };
const MAX_PP = 3000;

// priceBasis says where the number came from: "found" (a published price), "estimate" (the model's best
// guess), or "tier" (a rough guess from the price level because no number was given).
function normalizePrices(step, options) {
  if (step !== "activities" && step !== "dining") return options;
  const tierKey = step === "activities" ? "cost" : "price";
  return (Array.isArray(options) ? options : []).map((o) => {
    if (!o || typeof o !== "object") return o;
    const raw = o.pricePP;
    const n = typeof raw === "string" ? parseFloat(raw.replace(/[^0-9.]/g, "")) : typeof raw === "number" ? raw : NaN;
    if (Number.isFinite(n) && n >= 0) {
      const amt = Math.min(MAX_PP, n >= 20 ? Math.round(n / 5) * 5 : Math.round(n));
      return { ...o, pricePP: amt, priceBasis: o.priceBasis === "found" ? "found" : "estimate" };
    }
    const tier = String(o[tierKey] || "").trim();
    return { ...o, pricePP: TIER[step][tier] ?? DEFAULT[step], priceBasis: "tier" };
  });
}

/* ---------- website price lookups ----------
   A lookup asks Claude to find the real price on a web page. The page text comes back encrypted, so the server
   cannot read it, but the URLs of the pages the search actually returned are readable. A price is accepted only
   if the page Claude names as its source was one of those results. That stops an invented link or an invented
   number with no page behind it. Anything else is dropped, and the earlier estimate stays. */

function collectUrls(content) { // every page the web search returned, across all tool results
  const urls = [];
  for (const b of Array.isArray(content) ? content : []) {
    if (b && b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const r of b.content) if (r && typeof r.url === "string") urls.push(r.url);
    }
  }
  return urls;
}

function normUrl(u) { // compare URLs without the fragment, a trailing slash, or letter case
  try {
    const x = new URL(String(u));
    if (x.protocol !== "https:" && x.protocol !== "http:") return "";
    return (x.origin + x.pathname.replace(/\/+$/, "") + x.search).toLowerCase();
  } catch { return ""; }
}

function cleanPriceLookup(raw, urls) {
  const none = { pricePP: null };
  if (!raw || typeof raw !== "object") return none;
  const n = typeof raw.pricePP === "number" ? raw.pricePP : typeof raw.pricePP === "string" ? parseFloat(raw.pricePP.replace(/[^0-9.]/g, "")) : NaN;
  if (!Number.isFinite(n) || n < 0) return none;
  const wanted = normUrl(raw.sourceUrl);
  if (!wanted) return none;
  const seen = new Map((Array.isArray(urls) ? urls : []).map((u) => [normUrl(u), u]));
  if (!seen.has(wanted)) return none; // the cited page was not in the search results
  return {
    pricePP: Math.min(MAX_PP, Math.round(n)), // a published price keeps its exact dollars
    note: String(raw.note || "").replace(/[\r\n]+/g, " ").trim().slice(0, 120),
    sourceUrl: seen.get(wanted), // the URL as the search returned it, not as the model typed it
  };
}

module.exports = { normalizePrices, collectUrls, cleanPriceLookup, normUrl, TIER, DEFAULT, MAX_PP };
