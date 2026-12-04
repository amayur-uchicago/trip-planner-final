/* Finds a small, real photo for a place or activity.
   Order: strong Wikipedia match -> Google Maps listing photo (needs SerpApi) -> loose Wikipedia match -> nothing.
   Returning nothing is deliberate: the UI shows a neutral tile instead of a wrong picture. */

const serp = require("./serp");

const STOP = new Set(["the", "a", "an", "of", "and", "at", "in", "on", "to", "de", "di", "la", "le", "el", "du", "des", "les", "for", "by", "tour", "tours", "visit", "experience", "ride", "trip", "walk", "day", "tasting", "sample"]);
const tokens = (s) =>
  String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/).filter((t) => t.length > 1 && !STOP.has(t));

function overlapStats(name, title, destination) {
  const A = new Set(tokens(name)), T = tokens(title), D = new Set(tokens(destination));
  const common = T.filter((t) => A.has(t)).length;
  const union = new Set([...A, ...T]).size || 1;
  return { A, T, D, common, jaccard: common / union, titleCovered: T.length ? common / T.length : 0, destinationOnly: T.length > 0 && T.every((t) => D.has(t)) };
}
// Article title is essentially the same as the place name.
const strongMatch = (name, title, dest) => { const s = overlapStats(name, title, dest); return s.A.size > 0 && !s.destinationOnly && s.common >= 1 && s.jaccard >= 0.7; };
// Looser: the article is mostly covered by the name (e.g. "Mount Sopris hike" -> "Mount Sopris").
const looseMatch = (name, title, dest) => { const s = overlapStats(name, title, dest); return s.A.size > 0 && !s.destinationOnly && s.common >= 1 && s.titleCovered >= 0.6; };
// Maps business names often add or drop words ("Domaine Carneros" vs "Domaine Carneros Winery").
const mapsMatch = (name, title) => { const s = overlapStats(name, title, ""); return s.common >= 1 && (s.titleCovered >= 0.5 || s.common / (s.A.size || 1) >= 0.5); };

const UA = "TripPlannerPrototype/0.1 (student project; contact via repo owner)";

async function wikiSearch(query) {
  const url = new URL("https://en.wikipedia.org/w/api.php");
  const p = { action: "query", format: "json", generator: "search", gsrsearch: query, gsrlimit: "4", gsrnamespace: "0", prop: "pageimages|info", piprop: "thumbnail", pithumbsize: "240", inprop: "url" };
  for (const [k, v] of Object.entries(p)) url.searchParams.set(k, v);
  const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) return [];
  const data = await r.json().catch(() => ({}));
  return Object.values(data?.query?.pages || {})
    .filter((pg) => pg?.thumbnail?.source)
    .sort((a, b) => (a.index || 99) - (b.index || 99))
    .map((pg) => ({ title: pg.title, url: pg.thumbnail.source, link: pg.fullurl || `https://en.wikipedia.org/wiki/${encodeURIComponent(pg.title)}` }));
}

const bigger = (u) => (/googleusercontent\.com/.test(u) ? u.replace(/=w\d+-h\d+/, "=w240-h240") : u);
const cache = new Map();
const TTL_HIT = 7 * 24 * 3600 * 1000, TTL_MISS = 24 * 3600 * 1000;

async function findPhoto({ name, destination, useMaps }) {
  const key = `${name}|${destination}|${useMaps}`.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() < hit.until) return hit.value;

  const place = String(destination || "").split(",")[0];
  let value = null;
  try {
    let wiki = await wikiSearch(`${name} ${place}`);
    if (!wiki.length) wiki = await wikiSearch(name);
    const strong = wiki.find((w) => strongMatch(name, w.title, destination));
    if (strong) value = { url: strong.url, credit: "Wikipedia", link: strong.link };

    if (!value && useMaps) {
      try {
        const maps = await serp.mapsPlaces(`${name} ${destination}`);
        const m = maps.find((x) => mapsMatch(name, x.title));
        if (m) value = { url: bigger(m.thumb), credit: "Google Maps", link: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${name} ${destination}`)}` };
      } catch { /* maps lookup failed; fall through */ }
    }
    if (!value) {
      const loose = wiki.find((w) => looseMatch(name, w.title, destination));
      if (loose) value = { url: loose.url, credit: "Wikipedia", link: loose.link };
    }
  } catch { value = null; }

  if (cache.size > 500) cache.clear();
  cache.set(key, { value, until: Date.now() + (value ? TTL_HIT : TTL_MISS) });
  return value;
}

async function findPhotos(items, destination, useMaps, concurrency = 4) {
  const out = new Array(items.length).fill(null);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await findPhoto({ name: items[i].name, destination, useMaps }); }
  }));
  return out;
}

module.exports = { findPhoto, findPhotos, strongMatch, looseMatch, mapsMatch, tokens };
