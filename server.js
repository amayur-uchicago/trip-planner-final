require("dotenv").config();
const express = require("express");
const path = require("path");
const serp = require("./serp");
const { buildRankPrompt, buildOptions, cleanOptionFields } = require("./rank");
const photos = require("./photos");
const { normalizePrices, collectUrls, cleanPriceLookup } = require("./prices");
const sched = require("./schedule");

const PORT = process.env.PORT || 3000;
const MODEL = process.env.MODEL || "claude-sonnet-5-5";
const KEY = process.env.ANTHROPIC_API_KEY;
const MOCK = process.argv.includes("--mock") || process.env.MOCK === "1";
const SEARCH = process.env.WEB_SEARCH !== "0"; // web search grounding, on by default
const PRICE_LOOKUP = SEARCH && process.env.PRICE_LOOKUP !== "0"; // per-activity website price checks (set PRICE_LOOKUP=0 to turn off)
const SERPAPI = Boolean(process.env.SERPAPI_KEY);
const PHOTO_MAPS = SERPAPI && process.env.PHOTO_SOURCE !== "wiki"; // Maps photos cost SerpApi searches; set PHOTO_SOURCE=wiki to avoid that
const LIVE = (SERPAPI || MOCK) && process.env.MOCK_LEGACY !== "1"; // live prices for flights and stays (MOCK_LEGACY=1 is a test switch)

const STEPS = ["flights", "stay", "activities", "dining"];

/* ---------- input validation (never trust the browser) ---------- */

const str = (v, max) => String(v ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);
const strList = (v, n, max) => (Array.isArray(v) ? v : []).slice(0, n).map((x) => str(x, max)).filter(Boolean);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

function cleanTrip(t) {
  if (!t || typeof t !== "object") throw new Error("Missing trip details.");
  const destination = str(t.destination, 100);
  if (!destination) throw new Error("Enter a destination.");
  if (!isDate(t.start) || !isDate(t.end)) throw new Error("Enter valid start and end dates.");
  const nights = dayDiff(t.start, t.end);
  if (nights < 0) throw new Error("The end date must be on or after the start date.");
  if (nights > 14) throw new Error("This prototype supports trips up to 15 days.");
  return {
    destination,
    origin: str(t.origin, 100),
    start: t.start,
    end: t.end,
    nights: Math.max(1, nights),
    travelers: Math.max(1, Math.min(8, parseInt(t.travelers, 10) || 1)),
    budget: str(t.budget, 12).replace(/[^\d.]/g, ""),
  };
}

// Group mode: each person's own ranking. Must match the labels in CRITERIA in public/app.js.
const KNOWN_CRITERIA = ["Price", "Luxury", "Convenience", "Location", "Local feel", "Food quality", "Adventure", "Avoiding crowds", "Flexibility"];

// At most 8 people; names up to 30 characters, never blank, never repeated; at most 9 known criteria each.
// A group needs at least two people, otherwise this returns [] and the app behaves as a single traveler.
function cleanGroup(raw) {
  const out = [], used = new Set();
  for (const p of (Array.isArray(raw) ? raw : []).slice(0, 8)) {
    let name = str(p?.name, 30) || `Traveler ${out.length + 1}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${str(p?.name, 24) || "Traveler"} ${n}`;
    used.add(name.toLowerCase());
    const ranked = [...new Set(strList(p?.ranked, 9, 40).filter((c) => KNOWN_CRITERIA.includes(c)))];
    out.push({ name, ranked });
  }
  return out.length >= 2 ? out : [];
}

/* ---------- prompts ---------- */

const SCHEMAS = {
  flights:
    '{"options":[{"airline":"real airline","route":"JFK → SFO","stops":0,"duration":"~6h","outbound":"e.g. morning departure","ret":"e.g. evening departure","priceLo":350,"priceHi":480,"why":"cite which ranked priorities this meets","tradeoff":"main downside","rec":false}]}',
  stay:
    '{"options":[{"name":"real property name, or for rentals a description like Condo rental near Main St","kind":"hotel|rental","area":"neighborhood","nightLo":180,"nightHi":260,"rating":"only if found, else empty","why":"cite which ranked priorities this meets","tradeoff":"main downside","rec":false}]}',
  activities:
    '{"options":[{"name":"","category":"","area":"","rating":"e.g. 4.8 on Google (1,200 reviews), only if found, else empty","duration":"2-3 hours","cost":"$|$$|$$$","pricePP":25,"priceBasis":"found|estimate","why":"max 20 words","season":"seasonal note or empty"}]}',
  dining:
    '{"options":[{"name":"","cuisine":"","area":"","price":"$|$$|$$$|$$$$","pricePP":45,"priceBasis":"found|estimate","rating":"only if found, else empty","closedDays":["Mon"],"lunch":["12:00 PM"],"dinner":["6:00 PM","7:30 PM"],"reservation":"required|recommended|walk-in","why":"max 20 words"}]}',
};

// Group mode adds per-person fit ("fit" for flights and stays, "bestFor" for activities and dining).
function schemaFor(step, people) {
  if (!people.length) return SCHEMAS[step];
  const names = people.map((n) => JSON.stringify(n));
  const extra = step === "flights" || step === "stay"
    ? `"fit":{${names.map((n) => `${n}:"high|medium|low"`).join(",")}}`
    : `"bestFor":["names of the travelers whose own priorities this suits, only from: ${people.join(", ")}"]`;
  return SCHEMAS[step].replace(/\}\]\}$/, `,${extra}}]}`);
}

function groupNote(step, people) {
  if (!people.length) return "";
  return step === "flights" || step === "stay"
    ? 'Also set "fit" for every traveler on every option: exactly "high", "medium" or "low" for how well it serves THAT traveler\'s own priorities. If an option fails a traveler\'s top priority, their fit is "low".'
    : 'Also set "bestFor" to the traveler names whose own priorities this option suits (use only the names given; it may be everyone or just one person).';
}

function context(trip, prefs, extra) {
  const today = new Date().toISOString().slice(0, 10);
  const ranked = prefs.length ? prefs.map((p, i) => `${i + 1}. ${p}`).join(", ") : "no stated priorities";
  const g = trip.group || [];
  const rankLine = g.length
    ? [
      `This is a group trip of ${g.length} travelers, and each person ranked their own priorities, highest first: ${g.map((p) => `${p.name}: ${p.ranked.length ? p.ranked.map((c, i) => `${i + 1}. ${c}`).join(", ") : "no stated priorities"}`).join("; ")}.`,
      `The group consensus (Borda count) is: ${ranked}.`,
      "Weigh everyone's top priorities, not just the consensus, and avoid options that fail any one person's top priority.",
    ].join(" ")
    : `The traveler ranked what matters most, highest first: ${ranked}.`;
  return [
    `Today's date is ${today}.`,
    `Trip: ${trip.destination}, ${trip.start} to ${trip.end} (${trip.nights} night${trip.nights > 1 ? "s" : ""}), ${trip.travelers} traveler${trip.travelers > 1 ? "s" : ""}.`,
    trip.origin ? `Flying from: ${trip.origin}.` : "",
    trip.budget ? `Total trip budget: about $${trip.budget}.` : "",
    trip.budget && trip.committed > 0 ? `About $${Math.round(trip.committed)} is already committed to flights, so about $${Math.max(0, Math.round(Number(trip.budget) - trip.committed))} remains for lodging, activities and food.` : "",
    rankLine,
    extra ? `Other notes from the traveler: ${extra}.` : "",
  ].filter(Boolean).join(" ");
}

function feedbackText({ rejected, kept, feedback }) {
  return [
    kept.length ? `The traveler already likes these, so do not repeat them: ${kept.join("; ")}.` : "",
    rejected.length ? `The traveler did not choose these, so do not repeat them: ${rejected.join("; ")}.` : "",
    feedback ? `The traveler's feedback on the earlier options: "${feedback}". Change whatever they objected to and lean toward what they said they prefer.` : "",
  ].filter(Boolean).join(" ");
}

function buildPrompt(step, trip, prefs, extra, fb) {
  const again = fb.rejected.length || fb.kept.length || fb.feedback;
  const research = SEARCH
    ? "Use web search to ground this in current, real information (ratings, prices, hours, seasonal closures). After researching, reply with ONLY the JSON."
    : "Reply with ONLY the JSON.";
  const honesty =
    "Never invent ratings or review counts. If you could not find a rating, leave it as an empty string. Never invent exact fares or room rates: use price ranges for flights and lodging. For pricePP give a realistic typical average, not a made-up precise figure.";
  const ctx = context(trip, prefs, extra);
  const fbt = feedbackText(fb);
  let task;

  if (step === "flights") {
    task = [
      `Suggest 4 round-trip flight options from ${trip.origin} to ${trip.destination} (or the nearest sensible airport) for these dates.`,
      "Use real airlines that actually serve these airports. Do NOT invent flight numbers or exact fares; give a realistic price range per person in USD.",
      "Make the options meaningfully different (for example cheapest, fastest, most comfortable) so the ranked priorities decide between them.",
      'Set rec to true on exactly ONE option: the best match for the traveler\'s ranked priorities. In "why" name the ranked priorities it satisfies; in "tradeoff" state its main downside.',
    ].join(" ");
  } else if (step === "stay") {
    task = [
      `Suggest 4 places to stay in or near ${trip.destination} for these dates, chosen to fit the ranked priorities (a mix of price and style levels).`,
      "Name real hotels, inns, or resorts. For vacation rentals use kind \"rental\" and describe a recommended neighborhood and property type; do NOT invent a specific listing name.",
      "Give a nightly price range in USD for these dates, accounting for season.",
      'Set rec to true on exactly ONE option: the best match for the ranked priorities. In "why" name the ranked priorities it satisfies; in "tradeoff" state its main downside. Include location.',
    ].join(" ");
  } else if (step === "activities") {
    task = [
      `Find the ${again ? 6 : 8} best things to do in and around ${trip.destination} during these dates, ranked best-first by how highly past visitors rate them and by fit with the ranked priorities.`,
      "Pick categories that suit this specific destination. For example: wineries and tasting rooms for Napa Valley; for a ski town like Aspen, specific ski mountains and areas of town plus apres-ski. Do not include restaurants.",
      "Only include things actually available in this season and these dates; note seasonal caveats.",
      "For each, set pricePP to the typical average cost per person in US dollars for doing it (admission, tasting fee, lift ticket, rental or tour price), rounded to the nearest $5, or 0 if it is free. Set priceBasis to \"found\" when you based it on a published price you found, otherwise \"estimate\".",
    ].join(" ");
  } else {
    task = [
      `Suggest ${again ? 5 : 6} restaurants in ${trip.destination} that fit the ranked priorities, with variety in cuisine and price, including at least one great dinner spot and one casual lunch spot.`,
      "For each, give the weekdays it is typically closed (3-letter names like Mon), and its typical lunch and dinner seating times. These are typical seatings, not live availability.",
      "Set reservation to required, recommended, or walk-in.",
      "For each, set pricePP to the typical average spend per person for one meal there in US dollars (an entree, a shared starter or dessert, and one drink, before tax and tip), rounded to the nearest $5. Set priceBasis to \"found\" when you based it on published menu prices you found, otherwise \"estimate\".",
    ].join(" ");
  }
  const people = (trip.group || []).map((p) => p.name);
  return [ctx, task, groupNote(step, people), honesty, fbt, research, `JSON shape: ${schemaFor(step, people)}`].filter(Boolean).join("\n\n");
}

/* ---------- model call (with optional web search) ---------- */

function parseJson(text) {
  const clean = text.replace(/```json|```/g, "").trim();
  try { return JSON.parse(clean); } catch { /* fall through */ }
  const a = clean.indexOf("{"), b = clean.lastIndexOf("}");
  if (a >= 0 && b > a) return JSON.parse(clean.slice(a, b + 1));
  throw new Error("no json");
}

function extractJson(content) {
  const texts = content.filter((b) => b.type === "text").map((b) => b.text);
  for (let i = texts.length - 1; i >= 0; i--) {
    try { return parseJson(texts[i]); } catch { /* try earlier block */ }
  }
  try { return parseJson(texts.join("\n")); } catch { /* fall through */ }
  throw new Error("The model did not return usable options. Try again.");
}

async function callAnthropic(messages, useSearch, maxUses = 4) {
  const body = { model: MODEL, max_tokens: 4000, messages };
  if (useSearch) body.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: maxUses }];
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(data?.error?.message || `Anthropic API error ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return data;
}

async function askClaude(prompt, opts = {}) {
  let useSearch = SEARCH && opts.search !== false, grounded = false;
  const urls = new Set(); // pages the web search returned (used to check any source the model cites)
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let messages = [{ role: "user", content: prompt }];
      for (let turn = 0; turn < 4; turn++) {
        const data = await callAnthropic(messages, useSearch, opts.maxUses);
        if ((data.content || []).some((b) => b.type === "web_search_tool_result")) grounded = true;
        collectUrls(data.content).forEach((u) => urls.add(u));
        if (data.stop_reason === "pause_turn") {
          messages = [...messages, { role: "assistant", content: data.content }];
          continue;
        }
        return { result: extractJson(data.content || []), grounded, urls: [...urls] };
      }
      throw new Error("The model took too many steps. Try again.");
    } catch (e) {
      if (useSearch && e.status === 400) { useSearch = false; grounded = false; urls.clear(); continue; } // search tool unavailable: retry without
      throw e;
    }
  }
}

/* ---------- mock mode: clearly labeled sample data ---------- */

// Group mode in mock mode: each sample option leans toward one criterion; a person's fit follows where
// that criterion sits in THEIR ranking (1st = high, top 3 = medium, otherwise low).
const mockFit = (group, lean) => Object.fromEntries(group.map((p) => {
  const i = lean ? p.ranked.indexOf(lean) : -1;
  return [p.name, !lean ? "medium" : i === 0 ? "high" : i > 0 && i < 3 ? "medium" : "low"];
}));
const mockBestFor = (group, lean) => {
  const b = group.filter((p) => { const i = lean ? p.ranked.indexOf(lean) : -1; return i >= 0 && i < 3; }).map((p) => p.name);
  return b.length ? b : group.map((p) => p.name);
};
const MOCK_LEANS = {
  flights: ["Price", "Convenience", "Luxury"],
  stay: ["Location", "Luxury", "Price"],
  activities: ["Location", "Adventure", "Food quality", "Local feel", "Adventure", "Local feel", "Location", "Local feel"],
  dining: ["Luxury", "Price", "Food quality", "Local feel", "Luxury"],
};

function mockStep(step, trip) {
  const out = mockStepBase(step, trip), group = trip.group || [];
  if (!group.length) return out;
  out.options = out.options.map((o, i) => {
    const lean = MOCK_LEANS[step][i] || null;
    return step === "flights" || step === "stay" ? { ...o, fit: mockFit(group, lean) } : { ...o, bestFor: mockBestFor(group, lean) };
  });
  return out;
}

function mockStepBase(step, trip) {
  const D = trip.destination;
  if (step === "flights") {
    return { options: [
      { airline: "[Sample] Budget Air", route: `${trip.origin || "Home"} → ${D}`, stops: 1, duration: "~9h", outbound: "early morning", ret: "late night", priceLo: 220, priceHi: 320, why: "Lowest price, which you ranked first.", tradeoff: "One stop and a long travel day.", rec: true },
      { airline: "[Sample] Direct Airways", route: `${trip.origin || "Home"} → ${D}`, stops: 0, duration: "~5h", outbound: "mid-morning", ret: "afternoon", priceLo: 420, priceHi: 560, why: "Nonstop, best for convenience.", tradeoff: "Costs about $200 more.", rec: false },
      { airline: "[Sample] Premier", route: `${trip.origin || "Home"} → ${D}`, stops: 0, duration: "~5h", outbound: "afternoon", ret: "morning", priceLo: 800, priceHi: 1100, why: "Premium cabin for luxury.", tradeoff: "Most expensive by far.", rec: false },
    ] };
  }
  if (step === "stay") {
    return { options: [
      { name: "[Sample] Central Boutique Hotel", kind: "hotel", area: "Downtown", nightLo: 180, nightHi: 240, rating: "", why: "Walkable location at a moderate price.", tradeoff: "Smaller rooms.", rec: true },
      { name: "[Sample] Grand Resort & Spa", kind: "hotel", area: "Waterfront", nightLo: 380, nightHi: 520, rating: "", why: "Top luxury and service.", tradeoff: "Pricey and farther from the center.", rec: false },
      { name: "Apartment rental near the old quarter", kind: "rental", area: "Old Quarter", nightLo: 130, nightHi: 200, rating: "", why: "Best value for groups, local feel.", tradeoff: "No front desk; cleaning fee.", rec: false },
    ] };
  }
  if (step === "activities") {
    const cats = ["Landmark", "Outdoors", "Food & drink", "Culture", "Outdoors", "Neighborhood", "Landmark", "Culture"];
    return { options: cats.map((c, i) => ({ name: `[Sample] ${c} highlight #${i + 1}`, category: c, area: i % 2 ? "Old Town" : "Waterfront", rating: i < 3 ? "4.8 on Google (sample)" : "", duration: "2-3 hours", cost: ["$", "$$", "$$$"][i % 3], ...(i === 7 ? {} : { pricePP: [0, 45, 110, 25, 60, 15, 0][i] ?? 35, priceBasis: i < 3 ? "found" : "estimate" }), why: "Placeholder text to test the interface.", season: i === 4 ? "Seasonal: check it is open on your dates" : "" })) };
  }
  return { options: [
    { name: "[Sample] Harbor Grill", cuisine: "Seafood", area: "Waterfront", price: "$$$", rating: "4.7 on Google (sample)", closedDays: ["Mon"], lunch: [], dinner: ["6:00 PM", "7:30 PM", "9:00 PM"], reservation: "required", pricePP: 95, priceBasis: "found", why: "Splurge dinner with views." },
    { name: "[Sample] Corner Café", cuisine: "Café", area: "Downtown", price: "$", rating: "", closedDays: [], lunch: ["11:30 AM", "1:00 PM"], dinner: [], reservation: "walk-in", pricePP: 18, priceBasis: "estimate", why: "Quick, cheap lunch." },
    { name: "[Sample] Trattoria Roma", cuisine: "Italian", area: "Old Town", price: "$$", rating: "4.5 on Google (sample)", closedDays: ["Sun", "Mon"], lunch: ["12:00 PM"], dinner: ["6:30 PM", "8:00 PM"], reservation: "recommended", pricePP: 45, priceBasis: "found", why: "Reliable crowd-pleaser." },
    { name: "[Sample] Night Market Stalls", cuisine: "Street food", area: "Market District", price: "$", rating: "", closedDays: ["Tue"], lunch: [], dinner: ["6:00 PM", "8:00 PM"], reservation: "walk-in", pricePP: 15, priceBasis: "estimate", why: "Local feel on a budget." },
    { name: "[Sample] The Tasting Room", cuisine: "Modern", area: "Downtown", price: "$$$$", rating: "", closedDays: ["Sun", "Mon"], lunch: [], dinner: ["7:00 PM"], reservation: "required", why: "Luxury tasting menu." },
  ] };
}


/* ---------- live prices (SerpApi) ranked by Claude ---------- */

const addDays = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const IATA = /^[A-Z]{3}$/;

function cleanCodes(c) {
  const origin = str(c?.origin, 3).toUpperCase(), destination = str(c?.dest ?? c?.destination, 3).toUpperCase();
  return IATA.test(origin) && IATA.test(destination) ? { origin, destination } : null;
}

function cleanFilters(f) {
  const mp = parseInt(String(f?.maxPrice ?? "").replace(/[^\d]/g, ""), 10);
  return {
    nonstop: f?.nonstop === true,
    maxPrice: Number.isFinite(mp) && mp > 0 && mp < 100000 ? mp : "",
    kind: f?.kind === "rentals" ? "rentals" : "hotels",
  };
}

async function resolveAirports(trip) {
  const prompt = [
    `Give the IATA airport codes for a trip. Origin as written by the traveler: "${trip.origin}". Destination: "${trip.destination}".`,
    "For the origin use the main airport if they gave a city, or the code they gave. For the destination choose the commercial airport travelers would realistically fly into to reach that place (for example Napa Valley is usually reached via SFO, OAK, or STS; Aspen via ASE or DEN).",
    'Return ONLY JSON: {"origin":"ORD","destination":"SFO"}',
  ].join(" ");
  const { result } = await askClaude(prompt, { search: false });
  const codes = cleanCodes({ origin: result.origin, destination: result.destination });
  if (!codes) throw new Error("Could not work out airport codes. Enter them under Search settings.");
  return codes;
}

/* mock live data: same shapes as the SerpApi normalizers produce, clearly labeled */
function mockFlightSearch(trip, codes, f) {
  const d = trip.start, r = trip.end;
  const base = (airline, num, dep, arr, stops, via, mins, price, token) => ({
    key: `${num}|${d} ${dep}`, group: "best", airlines: [airline], numbers: [num], from: codes.origin, to: codes.destination,
    departs: `${d} ${dep}`, arrives: `${d} ${arr}`, stops, layovers: via ? [{ id: via, name: "", mins: 95, overnight: false }] : [],
    mins, price, cabin: "Economy", token, co2: null, delayed: false, overnight: false,
  });
  let pool = [
    base("[Sample] Budget Air", "BA 101", "06:10", "11:40", 1, "DEN", 330, 289, "mock-1"),
    base("[Sample] Direct Airways", "DA 220", "07:45", "10:05", 0, "", 260, 412, "mock-2"),
    base("[Sample] Direct Airways", "DA 224", "13:20", "15:40", 0, "", 260, 436, "mock-3"),
    base("[Sample] Midland", "MD 88", "09:00", "15:10", 1, "DFW", 370, 331, "mock-4"),
    base("[Sample] Premier", "PR 5", "17:30", "19:50", 0, "", 260, 1040, "mock-5"),
    base("[Sample] Budget Air", "BA 305", "05:50", "13:15", 2, "DEN", 445, 247, "mock-6"),
  ];
  if (f.nonstop) pool = pool.filter((o) => o.stops === 0);
  if (f.maxPrice) pool = pool.filter((o) => o.price <= f.maxPrice);
  if (!pool.length) { const e = new Error("No flights found for these airports and dates. Check the airport codes in Search settings, or loosen the filters."); throw e; }
  return { pool, fetchedAt: new Date().toISOString(), googleUrl: "https://www.google.com/travel/flights", insights: { lowest: 247, level: "typical", lo: 250, hi: 450 }, _r: r };
}

function mockReturnSearch(trip, codes) {
  const mk = (airline, num, dep, arr, stops, price) => ({
    key: `${num}|r`, group: "best", airlines: [airline], numbers: [num], from: codes.destination, to: codes.origin,
    departs: `${trip.end} ${dep}`, arrives: `${trip.end} ${arr}`, stops, layovers: stops ? [{ id: "DEN", name: "", mins: 80, overnight: false }] : [],
    mins: stops ? 340 : 255, price, cabin: "Economy", token: "", co2: null, delayed: false, overnight: false,
  });
  return { pool: [mk("[Sample] Direct Airways", "DA 221", "08:00", "14:15", 0, 412), mk("[Sample] Budget Air", "BA 102", "10:30", "17:50", 1, 289), mk("[Sample] Direct Airways", "DA 225", "16:10", "22:25", 0, 436)], fetchedAt: new Date().toISOString() };
}

function mockHotelSearch(trip, f) {
  const mk = (name, kind, cls, rating, reviews, perNight, area) => ({
    key: name, name, kind, desc: `Placeholder description for ${area}.`, link: "", cls, rating, reviews, locRating: rating,
    perNight, total: perNight * trip.nights, amenities: ["Free Wi-Fi", "Breakfast", "Pool"].slice(0, 2 + (cls || 0) % 2),
    nearby: [{ name: area, how: "5 min walk" }], lat: null, lng: null, sponsored: false, thumb: "",
  });
  let pool = f.kind === "rentals"
    ? [mk("[Sample] Cottage near the old quarter", "rental", null, 4.8, 120, 165, "Old Quarter"), mk("[Sample] Downtown loft", "rental", null, 4.6, 88, 210, "Downtown"), mk("[Sample] Family house with yard", "rental", null, 4.9, 41, 320, "Hillside")]
    : [mk("[Sample] Central Boutique Hotel", "hotel", 4, 4.5, 1203, 215, "Downtown"), mk("[Sample] Grand Resort & Spa", "hotel", 5, 4.7, 3340, 468, "Waterfront"), mk("[Sample] Budget Inn", "hotel", 2, 3.9, 902, 98, "Highway exit"), mk("[Sample] Garden Lodge", "hotel", 3, 4.3, 515, 152, "Old Town")];
  if (f.maxPrice) pool = pool.filter((o) => o.perNight <= f.maxPrice);
  if (!pool.length) throw new Error("No places to stay with prices were found. Try a different type or a higher price limit in Search settings.");
  return { pool, fetchedAt: new Date().toISOString(), googleUrl: "https://www.google.com/travel/hotels", insights: null };
}

function mockRank(step, pool, prefs, group = []) {
  const first = (prefs[0] || "Price");
  const key = (o) => (step === "flights" ? (first === "Convenience" ? o.stops * 10000 + o.price : o.price) : (first === "Luxury" ? -(o.cls || 0) * 1000 + o.perNight : o.perNight));
  const ids = pool.map((_, i) => (step === "flights" ? "F" : "H") + (i + 1)).sort((a, b) => key(pool[+a.slice(1) - 1]) - key(pool[+b.slice(1) - 1]));
  const notes = {};
  const cheapest = Math.min(...pool.map((o) => (step === "flights" ? o.price : o.perNight)));
  ids.slice(0, 4).forEach((id, n) => {
    notes[id] = { why: `Sample reasoning: ranked #${n + 1} against your top priority (${first}).`, tradeoff: "Sample tradeoff text." };
    if (group.length) {
      const o = pool[+id.slice(1) - 1];
      const lean = step === "flights" ? (o.price === cheapest ? "Price" : o.stops === 0 ? "Convenience" : null) : (o.perNight === cheapest ? "Price" : (o.cls || 0) >= 4 ? "Luxury" : "Location");
      notes[id].fit = mockFit(group, lean);
    }
  });
  return { rec: ids[0], order: ids.slice(0, 4), notes, gap: "" };
}

async function liveStep(step, trip, prefs, extra, fb, filters, codesIn) {
  let search, codes = null;
  if (step === "flights") {
    codes = cleanCodes(codesIn) || (MOCK ? { origin: "ORD", destination: "SFO" } : await resolveAirports(trip));
    search = MOCK
      ? mockFlightSearch(trip, codes, filters)
      : await serp.searchFlights({ from: codes.origin, to: codes.destination, start: trip.start, end: trip.end, filters });
  } else {
    const checkout = addDays(trip.start, trip.nights);
    search = MOCK
      ? mockHotelSearch(trip, filters)
      : await serp.searchHotels({ destination: trip.destination, start: trip.start, checkout, adults: trip.travelers, filters });
  }
  const people = (trip.group || []).map((p) => p.name);
  let pool = search.pool.filter((o) => !fb.rejectedKeys.includes(o.key));
  if (pool.length < 2) pool = search.pool; // never rank an empty or one-item list
  const ranking = MOCK
    ? mockRank(step, pool, prefs, trip.group || [])
    : (await askClaude(buildRankPrompt({ step, context: context(trip, prefs, extra), pool, fetchedAt: search.fetchedAt, feedback: fb.feedback, people, filters: step === "flights" ? { nonstop: filters.nonstop, maxPrice: filters.maxPrice } : { type: filters.kind, maxNightlyPrice: filters.maxPrice } }), { search: false })).result;
  const { options, gap } = buildOptions(step, pool, ranking, people);
  return { result: { options, gap, insights: search.insights, googleUrl: search.googleUrl }, live: true, fetchedAt: search.fetchedAt, codes, grounded: true };
}

/* ---------- tiny in-memory rate limit ---------- */

const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > 60;
}

/* ---------- app ---------- */

const app = express();
app.use(express.json({ limit: "50kb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/health", (_req, res) => res.json({ mock: MOCK, hasKey: Boolean(KEY), model: MODEL, search: SEARCH && !MOCK, live: LIVE, serpapi: SERPAPI, priceLookup: PRICE_LOOKUP || MOCK }));

app.post("/api/step", async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: "Too many requests. Wait a few minutes and try again." });
  if (!MOCK && !KEY) return res.status(500).json({ error: "Server has no ANTHROPIC_API_KEY. Add it to .env or run in mock mode." });
  try {
    const step = req.body.step;
    if (!STEPS.includes(step)) throw new Error("Unknown step.");
    const trip = cleanTrip(req.body.trip);
    if (step === "flights" && !trip.origin) throw new Error("Enter where you are flying from.");
    const spent = Number(req.body.spent); // flight estimate already committed (Stay step only)
    if (step === "stay" && Number.isFinite(spent) && spent >= 0) trip.committed = Math.min(spent, 1e7);
    trip.group = cleanGroup(req.body.group); // [] unless group mode is on
    const people = trip.group.map((p) => p.name);
    const prefs = strList(req.body.prefs, 12, 40);
    const extra = str(req.body.extra, 300);
    const fb = {
      rejected: strList(req.body.rejected, 40, 100),
      kept: strList(req.body.kept, 40, 100),
      feedback: str(req.body.feedback, 600),
    };
    if (LIVE && (step === "flights" || step === "stay")) {
      const fb2 = { ...fb, rejectedKeys: strList(req.body.rejectedKeys, 40, 200) };
      if (MOCK) await new Promise((r) => setTimeout(r, 400));
      return res.json(await liveStep(step, trip, prefs, extra, fb2, cleanFilters(req.body.filters), req.body.codes));
    }
    if (MOCK) {
      await new Promise((r) => setTimeout(r, 500));
      const result = mockStep(step, trip);
      result.options = normalizePrices(step, result.options);
      if (people.length) result.options = cleanOptionFields(step, result.options, people);
      return res.json({ result, grounded: false });
    }
    const out = await askClaude(buildPrompt(step, trip, prefs, extra, fb));
    if (out.result) out.result.options = normalizePrices(step, out.result.options); // the model's numbers are checked, rounded, and given a fallback
    if (people.length && out.result) out.result.options = cleanOptionFields(step, out.result.options, people); // the model's JSON is not trusted
    res.json({ result: out.result, grounded: out.grounded });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});


const list = (v, n) => (Array.isArray(v) ? v : []).slice(0, n);

app.post("/api/photos", async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: "Too many requests. Wait a few minutes and try again." });
  try {
    const destination = str(req.body.destination, 100);
    const items = list(req.body.items, 24).map((i) => ({ name: str(i?.name, 100) })).filter((i) => i.name);
    if (MOCK) return res.json({ photos: items.map(() => null) }); // sample names have no real photos
    res.json({ photos: await photos.findPhotos(items, destination, PHOTO_MAPS) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post("/api/schedule", async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: "Too many requests. Wait a few minutes and try again." });
  try {
    const trip = cleanTrip(req.body.trip);
    trip.group = cleanGroup(req.body.group); // context() lists each person's ranking when set
    const prefs = strList(req.body.prefs, 12, 40);
    const extra = str(req.body.extra, 300);
    const dates = sched.dateList(trip.start, trip.end);
    const acts = list(req.body.acts, 20).map((a) => ({
      id: str(a?.id, 8), name: str(a?.name, 100), category: str(a?.category, 40), area: str(a?.area, 60),
      duration: str(a?.duration, 30), cost: str(a?.cost, 6), season: str(a?.season, 120),
    })).filter((a) => /^A\d+$/.test(a.id) && a.name);
    const rests = list(req.body.rests, 12).map((r) => ({
      id: str(r?.id, 8), name: str(r?.name, 100), cuisine: str(r?.cuisine, 40), area: str(r?.area, 60), price: str(r?.price, 6),
      closedDays: strList(r?.closedDays, 7, 10), lunch: strList(r?.lunch, 6, 12), dinner: strList(r?.dinner, 6, 12),
      fixed: r?.fixed && isDate(r.fixed.date) ? { date: r.fixed.date, time: str(r.fixed.time, 30) } : null,
    })).filter((r) => /^R\d+$/.test(r.id) && r.name);

    let out;
    if (MOCK || !KEY) {
      out = sched.simpleSchedule({ dates, acts, rests });
    } else {
      try {
        const prompt = sched.buildSchedulePrompt({ context: context(trip, prefs, extra), dates, arrival: str(req.body.arrival, 40), hotel: str(req.body.hotel, 120), acts, rests });
        const { result } = await askClaude(prompt, { search: false });
        out = { ...sched.validateSchedule({ dates, acts, rests, raw: result }), fallback: false };
      } catch {
        out = sched.simpleSchedule({ dates, acts, rests }); // Claude failed: still give a usable plan
      }
    }
    res.json({ result: out });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

/* ---------- real prices for activities, found on their websites ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// One trip checks up to about ten activities at once, so this endpoint has its own, larger allowance.
const priceHits = new Map();
function priceLimited(ip) {
  const now = Date.now();
  const recent = (priceHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  recent.push(now);
  priceHits.set(ip, recent);
  return recent.length > 120;
}
const priceCache = new Map(); // "name|destination" -> { value, until }

function buildPricePrompt({ name, area, category, destination, start, end }) {
  return [
    `Find the current published price to do this activity, for one person, using its official website or official ticketing page if you can (otherwise a major ticketing or tourism site).`,
    `Activity: ${name}${category ? ` (${category})` : ""}${area ? ` in ${area}` : ""}, ${destination}.${start && end ? ` The visit is ${start} to ${end}.` : ""}`,
    "Rules:",
    "1) Report the standard adult price per person in US dollars for the basic option: the cheapest standard admission, ticket, or tasting. If prices depend on the date, use the visit dates when the page shows them.",
    "2) If it is free, pricePP is 0.",
    "3) If pricing is per group, vehicle, or room and cannot be split per person, set pricePP to null and say why in note.",
    "4) Never guess and never answer from memory. If you cannot find a current price on a page, set pricePP to null.",
    "5) sourceUrl must be the exact URL of the page where you saw the price. note is at most 14 words saying what the price covers, for example \"general admission, adult\".",
    'Return ONLY valid JSON: {"pricePP":45,"note":"","sourceUrl":"https://..."}',
  ].join("\n");
}

// Mock mode: two of the samples are "found" (with an obviously fake source), the rest are not.
function mockPrice(name) {
  const n = Number((/#(\d+)/.exec(name) || [])[1]);
  const at = new Date().toISOString();
  if (n === 1) return { pricePP: 38, note: "general admission, adult (sample)", sourceUrl: "https://example.com/tickets", checkedAt: at };
  if (n === 3) return { pricePP: 120, note: "guided experience, per person (sample)", sourceUrl: "https://example.com/tours", checkedAt: at };
  return { pricePP: null };
}

app.post("/api/activity-price", async (req, res) => {
  if (priceLimited(req.ip)) return res.status(429).json({ error: "Too many price checks. Wait a few minutes and try again." });
  try {
    const destination = str(req.body.destination, 100);
    const it = req.body.item && typeof req.body.item === "object" ? req.body.item : {};
    const name = str(it.name, 100), area = str(it.area, 60), category = str(it.category, 40);
    if (!destination || !name) throw new Error("Missing activity or destination.");
    const start = isDate(req.body.start) ? req.body.start : "", end = isDate(req.body.end) ? req.body.end : "";
    if (MOCK) { await sleep(350); return res.json({ result: mockPrice(name) }); }
    if (!KEY) return res.status(500).json({ error: "Server has no ANTHROPIC_API_KEY." });
    if (!PRICE_LOOKUP) return res.json({ result: { pricePP: null, unavailable: true } });

    const key = `${name}|${destination}`.toLowerCase(), hit = priceCache.get(key);
    if (hit && Date.now() < hit.until) return res.json({ result: hit.value, cached: true });

    let value;
    try {
      const out = await askClaude(buildPricePrompt({ name, area, category, destination, start, end }), { maxUses: 3 });
      value = cleanPriceLookup(out.result, out.urls); // only a price whose source page really came from the search
    } catch {
      return res.json({ result: { pricePP: null, failed: true } }); // a failed lookup is not cached, so a retry can work
    }
    if (value.pricePP !== null) value.checkedAt = new Date().toISOString();
    if (priceCache.size > 500) priceCache.clear();
    priceCache.set(key, { value, until: Date.now() + 24 * 3600 * 1000 });
    res.json({ result: value });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post("/api/flight-return", async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ error: "Too many requests. Wait a few minutes and try again." });
  try {
    const trip = cleanTrip(req.body.trip);
    const codes = cleanCodes(req.body.codes);
    const token = String(req.body.token || "").slice(0, 6000);
    if (!codes || !token) throw new Error("Missing airports or flight selection.");
    const out = MOCK
      ? mockReturnSearch(trip, codes)
      : await serp.returnFlights({ from: codes.origin, to: codes.destination, start: trip.start, end: trip.end, token });
    res.json({ result: { options: out.pool.map((o) => ({ ...o, live: true })) }, fetchedAt: out.fetchedAt });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`Trip planner running at http://localhost:${PORT}`);
  console.log(MOCK ? "MOCK MODE: returning sample data, no API calls." : KEY ? `Using model ${MODEL}${SEARCH ? " with web search" : ""}` : "WARNING: no ANTHROPIC_API_KEY set.");
  if (!MOCK) console.log(SERPAPI ? "Live flight and hotel prices: ON (SerpApi)" : "Live prices: OFF. No SERPAPI_KEY, so flights and stays are AI estimates.");
});
