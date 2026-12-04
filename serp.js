/* SerpApi client: live Google Flights and Google Hotels data.
   Every field is read defensively because the response shape can vary by route and property. */

const BASE = "https://serpapi.com/search.json";
const TTL = 30 * 60 * 1000;
const cache = new Map();

async function serp(params) {
  const key = JSON.stringify(params);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit;

  const url = new URL(BASE);
  const all = { ...params, api_key: process.env.SERPAPI_KEY };
  for (const [k, v] of Object.entries(all)) if (v !== undefined && v !== "" && v !== null) url.searchParams.set(k, String(v));

  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) {
    const msg = data.error || `SerpApi error ${r.status}`;
    const e = new Error(/invalid api key/i.test(msg) ? "SerpApi rejected the key. Check SERPAPI_KEY in .env." : msg);
    e.noResults = /hasn't returned any results|no results/i.test(msg);
    throw e;
  }
  if (cache.size > 200) cache.clear();
  const out = { data, at: Date.now() };
  cache.set(key, out);
  return out;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v) => (Array.isArray(v) ? v : []);

/* ---------------- flights ---------------- */

function normFlight(it, group) {
  const legs = arr(it?.flights);
  const price = num(it?.price);
  if (!legs.length || price === null) return null;
  const first = legs[0], last = legs[legs.length - 1];
  const numbers = legs.map((l) => l.flight_number).filter(Boolean);
  return {
    key: `${numbers.join("+")}|${first.departure_airport?.time || ""}`,
    group,
    airlines: [...new Set(legs.map((l) => l.airline).filter(Boolean))],
    numbers,
    from: first.departure_airport?.id || "",
    to: last.arrival_airport?.id || "",
    departs: first.departure_airport?.time || "",
    arrives: last.arrival_airport?.time || "",
    stops: legs.length - 1,
    layovers: arr(it.layovers).map((l) => ({ id: l.id || "", name: l.name || "", mins: num(l.duration), overnight: !!l.overnight })),
    mins: num(it.total_duration),
    price,
    cabin: first.travel_class || "Economy",
    token: it.departure_token || "",
    co2: num(it.carbon_emissions?.difference_percent),
    delayed: legs.some((l) => l.often_delayed_by_over_30_min),
    overnight: legs.some((l) => l.overnight || l.is_overnight),
  };
}

function flightPool(data) {
  const seen = new Set(), out = [];
  for (const [group, list] of [["best", data.best_flights], ["other", data.other_flights]]) {
    for (const it of arr(list)) {
      const f = normFlight(it, group);
      if (f && !seen.has(f.key)) { seen.add(f.key); out.push(f); }
    }
  }
  return out;
}

function insights(data) {
  const p = data.price_insights;
  if (!p || typeof p !== "object") return null;
  const range = arr(p.typical_price_range);
  return { lowest: num(p.lowest_price), level: p.price_level || "", lo: num(range[0]), hi: num(range[1]) };
}

function flightParams({ from, to, start, end, filters = {} }) {
  return {
    engine: "google_flights", type: 1, departure_id: from, arrival_id: to,
    outbound_date: start, return_date: end, currency: "USD", hl: "en", gl: "us",
    adults: 1, // one adult so the fare is per person; the app multiplies by travelers
    stops: filters.nonstop ? 1 : undefined, // SerpApi: 1 = nonstop only
    max_price: filters.maxPrice || undefined,
  };
}

async function searchFlights(opts) {
  const { data, at } = await serp(flightParams(opts));
  const pool = flightPool(data).slice(0, 12);
  if (!pool.length) {
    const e = new Error("No flights found for these airports and dates. Check the airport codes in Search settings, or loosen the filters.");
    e.noResults = true;
    throw e;
  }
  return { pool, fetchedAt: new Date(at).toISOString(), googleUrl: data.search_metadata?.google_flights_url || "", insights: insights(data) };
}

async function returnFlights({ token, ...opts }) {
  const { data, at } = await serp({ ...flightParams({ ...opts, filters: {} }), departure_token: token });
  const pool = flightPool(data).slice(0, 4);
  return { pool, fetchedAt: new Date(at).toISOString() };
}

/* ---------------- hotels ---------------- */

function normHotel(p) {
  const perNight = num(p?.rate_per_night?.extracted_lowest) ?? num(p?.price_per_night?.extracted_price);
  if (!p?.name || perNight === null) return null;
  const cls = num(p.extracted_hotel_class) ?? (parseInt(p.hotel_class, 10) || null);
  return {
    key: p.name, name: p.name,
    kind: /vacation|rental/i.test(p.type || "") ? "rental" : "hotel",
    desc: p.description || "", link: p.link || "",
    cls, rating: num(p.overall_rating), reviews: num(p.reviews), locRating: num(p.location_rating),
    perNight, total: num(p.total_rate?.extracted_lowest),
    amenities: arr(p.amenities).slice(0, 6),
    nearby: arr(p.nearby_places).slice(0, 3).map((n) => ({
      name: n.name || "",
      how: n.transportations?.[0] ? `${n.transportations[0].duration || ""} ${n.transportations[0].type || ""}`.trim() : "",
    })),
    lat: p.gps_coordinates?.latitude ?? null, lng: p.gps_coordinates?.longitude ?? null,
    sponsored: !!p.sponsored,
    thumb: p.thumbnail || p.images?.[0]?.thumbnail || "",
  };
}

async function searchHotels({ destination, start, checkout, adults, filters = {} }) {
  const rentals = filters.kind === "rentals";
  const { data, at } = await serp({
    engine: "google_hotels",
    q: rentals ? `${destination} vacation rentals` : `${destination} hotels`,
    check_in_date: start, check_out_date: checkout, adults, currency: "USD", gl: "us", hl: "en",
    vacation_rentals: rentals ? "true" : undefined,
    max_price: filters.maxPrice || undefined, // per night
  });
  const seen = new Set(), pool = [];
  for (const p of arr(data.properties)) {
    const h = normHotel(p);
    if (h && !seen.has(h.key)) { seen.add(h.key); pool.push(h); }
  }
  if (!pool.length) {
    const e = new Error("No places to stay with prices were found. Try a different type or a higher price limit in Search settings.");
    e.noResults = true;
    throw e;
  }
  return { pool: pool.slice(0, 14), fetchedAt: new Date(at).toISOString(), googleUrl: data.search_metadata?.google_hotels_url || "", insights: null };
}

module.exports = { searchFlights, returnFlights, searchHotels, normFlight, normHotel, flightPool };

/* ---------------- place photos (Google Maps) ---------------- */

async function mapsPlaces(query) {
  const { data } = await serp({ engine: "google_maps", q: query, type: "search", hl: "en" });
  const list = [...arr(data.local_results), ...(data.place_results ? [data.place_results] : [])];
  return list.slice(0, 5)
    .map((r) => ({ title: r.title || "", thumb: r.thumbnail || "" }))
    .filter((r) => r.title && r.thumb);
}
module.exports.mapsPlaces = mapsPlaces;
