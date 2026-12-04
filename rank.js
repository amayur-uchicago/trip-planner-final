/* Pure helpers: turn real search results into a prompt for Claude, then validate what Claude sends back.
   Claude only ranks and explains. Every fact shown to the user comes from the search data, never from Claude. */

const fmtMins = (m) => (m === null || m === undefined ? "n/a" : `${Math.floor(m / 60)}h ${m % 60}m`);
const prefixFor = (step) => (step === "flights" ? "F" : "H");
const priceOf = (step, o) => (step === "flights" ? o.price : o.perNight);

function lineFor(step, o, id) {
  if (step === "flights") {
    const route = o.stops === 0 ? "nonstop" : `${o.stops} stop${o.stops > 1 ? "s" : ""} via ${o.layovers.map((l) => l.id + (l.mins ? ` ${l.mins}min` : "")).join(", ")}`;
    return [
      id, `${o.airlines.join(" + ")} ${o.numbers.join(", ")}`,
      `${o.from} ${o.departs} -> ${o.to} ${o.arrives}`, route, fmtMins(o.mins),
      `$${o.price} per person round trip`, o.cabin,
      o.overnight ? "overnight" : "", o.delayed ? "often delayed 30+ min" : "",
      o.co2 !== null ? `emissions ${o.co2 > 0 ? "+" : ""}${o.co2}% vs typical` : "",
    ].filter(Boolean).join(" | ");
  }
  return [
    id, o.name, o.kind === "rental" ? "vacation rental" : "hotel", o.cls ? `${o.cls}-star` : "",
    o.rating ? `rating ${o.rating}${o.reviews ? ` from ${o.reviews} reviews` : ""}` : "no rating",
    `$${o.perNight}/night${o.total ? `, $${o.total} total` : ""}`,
    `amenities: ${o.amenities.join(", ") || "n/a"}`,
    `nearby: ${o.nearby.map((n) => `${n.name} ${n.how}`.trim()).join("; ") || "n/a"}`,
  ].filter(Boolean).join(" | ");
}

/* ---------- group mode: per-person fit validation ---------- */

const FIT_VALUES = ["high", "medium", "low"];
const nameMap = (names) => new Map((names || []).map((n) => [String(n).trim().toLowerCase(), n]));

// Keeps only entries for known people with a value of high, medium or low (any case). Everything else is dropped.
function cleanFit(raw, names) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const known = nameMap(names);
  for (const [k, v] of Object.entries(raw)) {
    const name = known.get(String(k).trim().toLowerCase());
    const val = typeof v === "string" ? v.trim().toLowerCase() : "";
    if (name && FIT_VALUES.includes(val)) out[name] = val;
  }
  return out;
}

// Known people only, no repeats, in the order given.
function cleanBestFor(raw, names) {
  const known = nameMap(names), out = [];
  for (const v of Array.isArray(raw) ? raw : []) {
    const name = typeof v === "string" ? known.get(v.trim().toLowerCase()) : undefined;
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

// For options that did not go through buildOptions (activities, dining, non-live flights and stays).
function cleanOptionFields(step, options, names) {
  if (!names || !names.length) return options;
  return (Array.isArray(options) ? options : []).map((o) => {
    if (!o || typeof o !== "object") return o;
    const { fit, bestFor, ...rest } = o;
    if (step === "flights" || step === "stay") { const f = cleanFit(fit, names); return Object.keys(f).length ? { ...rest, fit: f } : rest; }
    const b = cleanBestFor(bestFor, names);
    return b.length ? { ...rest, bestFor: b } : rest;
  });
}

function buildRankPrompt({ step, context, pool, fetchedAt, feedback, filters, people = [] }) {
  const noun = step === "flights" ? "flight itineraries (outbound shown; price is the round-trip fare per person)" : "places to stay (price is per night)";
  const prefix = prefixFor(step);
  return [
    context,
    `Below are REAL ${noun}, returned by a live search at ${fetchedAt}. Each has an id. Your only job is to rank them for this traveler and explain the ranking.`,
    "RULES: Choose only from the ids given. Never invent, change, or guess any fact (price, time, airline, rating, location, amenities). Use only what is in the data. Simple comparisons computed from the data (for example 'about $120 cheaper than F3') are fine.",
    "Rank using the traveler's ranked priorities (1 = most important). Return the best 4 in order, best first, and set rec to the single best id.",
    'For each chosen id give "why" (max 25 words, name which of their ranked priorities it serves, citing facts from the data) and "tradeoff" (its main downside, max 15 words, from the data).',
    people.length ? `This is a group trip. For each chosen id also give "fit": one entry per traveler (${people.map((n) => `"${n}"`).join(", ")}) with a value of exactly "high", "medium" or "low": how well that option serves THAT traveler's own ranked priorities. Be honest: if an option fails a traveler's top priority, that traveler's fit is "low".` : "",
    feedback ? `The traveler rejected the previous options. Their feedback: "${feedback}". Pick differently and lean toward what they said they prefer.` : "",
    `If none of the options satisfy something the traveler asked for, explain in "gap" (max 25 words) and name the search setting that would help (for example nonstop only, a higher or lower max price, or different dates). Otherwise gap is an empty string.`,
    Object.keys(filters || {}).length ? `Search settings currently applied: ${JSON.stringify(filters)}.` : "",
    "DATA:",
    ...pool.map((o, i) => lineFor(step, o, prefix + (i + 1))),
    people.length
      ? `Return ONLY valid JSON: {"rec":"id","order":["id","id","id","id"],"notes":{"id":{"why":"","tradeoff":"","fit":{${people.map((n) => JSON.stringify(n) + ':"high|medium|low"').join(",")}}}},"gap":""}`
      : 'Return ONLY valid JSON: {"rec":"id","order":["id","id","id","id"],"notes":{"id":{"why":"","tradeoff":""}},"gap":""}',
  ].filter(Boolean).join("\n");
}

function buildOptions(step, pool, ranking, people = []) {
  const prefix = prefixFor(step);
  const byId = new Map(pool.map((o, i) => [prefix + (i + 1), o]));
  const notes = ranking && typeof ranking.notes === "object" && ranking.notes ? ranking.notes : {};
  let order = (Array.isArray(ranking?.order) ? ranking.order : []).map(String).filter((id, i, a) => byId.has(id) && a.indexOf(id) === i);
  if (!order.length) order = [...byId.keys()].sort((a, b) => priceOf(step, byId.get(a)) - priceOf(step, byId.get(b)));
  const rec = byId.has(String(ranking?.rec)) ? String(ranking.rec) : order[0];
  order = [rec, ...order.filter((id) => id !== rec)].slice(0, 4);
  const options = order.map((id) => {
    const fit = people.length ? cleanFit(notes[id]?.fit, people) : {};
    return {
      ...byId.get(id), live: true, rec: id === rec,
      why: String(notes[id]?.why || "").slice(0, 300),
      tradeoff: String(notes[id]?.tradeoff || "").slice(0, 200),
      ...(Object.keys(fit).length ? { fit } : {}),
    };
  });
  return { options, gap: String(ranking?.gap || "").slice(0, 300) };
}

module.exports = { buildRankPrompt, buildOptions, lineFor, fmtMins, cleanFit, cleanBestFor, cleanOptionFields };
