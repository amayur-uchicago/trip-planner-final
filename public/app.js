/* Trip planner: guided, one decision at a time. No build step, no framework. */

const STORE = "tripPlanner.v3";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const enc = encodeURIComponent;

const CRITERIA = [
  { id: "price", label: "Price", hint: "Keep the total cost low", on: true },
  { id: "luxury", label: "Luxury", hint: "Upscale comfort, service, and quality", on: true },
  { id: "convenience", label: "Convenience", hint: "Short travel, few transfers, easy logistics", on: true },
  { id: "location", label: "Location", hint: "Walkable and close to the main attractions", on: true },
  { id: "local", label: "Local feel", hint: "Authentic places, not tourist traps", on: true },
  { id: "food", label: "Food quality", hint: "Great dining matters to me", on: false },
  { id: "adventure", label: "Adventure", hint: "Active and outdoorsy over relaxing", on: false },
  { id: "quiet", label: "Avoiding crowds", hint: "Quieter spots and off-peak times", on: false },
  { id: "flex", label: "Flexibility", hint: "Refundable or easy to change", on: false },
];

const STAGES = [
  { id: "trip", label: "Trip" }, { id: "prefs", label: "Priorities" }, { id: "flights", label: "Flights" },
  { id: "stay", label: "Stay" }, { id: "activities", label: "Activities" }, { id: "dining", label: "Dining" }, { id: "summary", label: "Summary" },
];
const STEP_IDS = ["flights", "stay", "activities", "dining"];
const MULTI = { activities: true, dining: true };

/* ---------------- state ---------------- */

const emptyStep = () => ({ status: "idle", options: [], choice: null, liked: {}, picks: {}, grounded: null, error: "", rounds: 0, showNo: false, feedback: "",
  live: false, fetchedAt: "", gap: "", insights: null, googleUrl: "", ret: null, filters: { nonstop: false, maxPrice: "", kind: "hotels" } });
const fresh = () => ({
  stage: "trip", reached: 0,
  trip: { origin: "", destination: "", start: "", end: "", travelers: 2, budget: "", noFlights: false, codes: { origin: "", dest: "" } },
  liveMode: false, photos: {}, schedule: null, schedBusy: false, booked: {},
  prefs: { items: CRITERIA.map((c) => ({ ...c })), extra: "", group: { on: false, people: [] } },
  steps: { flights: emptyStep(), stay: emptyStep(), activities: emptyStep(), dining: emptyStep() },
  log: [], formError: "",
});
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/* Merges any saved or imported state into fresh() defaults so a missing field can never crash
   a view, and resets transient flags (a request that was in flight when the state was saved). */
function normalizeState(saved) {
  const base = fresh(), s = isObj(saved) ? saved : {};
  const st = { ...base, ...s };
  const t = isObj(s.trip) ? s.trip : {};
  st.trip = { ...base.trip, ...t, codes: { ...base.trip.codes, ...(isObj(t.codes) ? t.codes : {}) } };
  for (const k of ["origin", "destination", "start", "end", "budget"]) st.trip[k] = typeof st.trip[k] === "string" ? st.trip[k] : String(st.trip[k] ?? "");
  const n = Math.round(Number(st.trip.travelers));
  st.trip.travelers = n >= 1 && n <= 8 ? n : 2;
  st.trip.noFlights = !!st.trip.noFlights;

  st.steps = {};
  for (const k of STEP_IDS) {
    const raw = isObj(s.steps) && isObj(s.steps[k]) ? s.steps[k] : {}, e = emptyStep();
    const x = { ...e, ...raw, filters: { ...e.filters, ...(isObj(raw.filters) ? raw.filters : {}) } };
    x.options = Array.isArray(raw.options) ? raw.options.filter(isObj) : [];
    x.liked = isObj(raw.liked) ? raw.liked : {};
    x.picks = isObj(raw.picks) ? raw.picks : {};
    x.options.forEach((o) => { if (o.priceState === "loading") delete o.priceState; }); // a reload interrupted the check
    if (x.status === "loading") x.status = x.options.length ? "review" : "idle";
    if (isObj(x.ret)) {
      x.ret = x.ret.status === "loading"
        ? { status: "error", options: [], error: "Return flights didn't finish loading. Pick your flight again to reload them." }
        : { ...x.ret, options: Array.isArray(x.ret.options) ? x.ret.options : [] };
    } else x.ret = null;
    st.steps[k] = x;
  }

  const okItems = (a) => Array.isArray(a) && a.length > 0 && a.every((i) => isObj(i) && typeof i.label === "string");
  const gp = isObj(s.prefs) && isObj(s.prefs.group) ? s.prefs.group : {};
  st.prefs = {
    items: isObj(s.prefs) && okItems(s.prefs.items) ? s.prefs.items : base.prefs.items,
    extra: isObj(s.prefs) && typeof s.prefs.extra === "string" ? s.prefs.extra : "",
    group: {
      on: gp.on === true,
      people: (Array.isArray(gp.people) ? gp.people : []).slice(0, 8).filter(isObj)
        .map((p) => ({ name: typeof p.name === "string" ? p.name.slice(0, 30) : "", items: okItems(p.items) ? p.items : CRITERIA.map((c) => ({ ...c })) })),
    },
  };
  st.log = Array.isArray(s.log) ? s.log.filter(isObj) : [];
  st.photos = isObj(s.photos) ? s.photos : {};
  st.booked = isObj(s.booked) ? s.booked : {};
  const sc = s.schedule;
  st.schedule = isObj(sc) && Array.isArray(sc.days) && Array.isArray(sc.unscheduled) && sc.days.every((d) => isObj(d) && Array.isArray(d.items)) ? sc : null;
  st.reached = Number.isInteger(s.reached) ? Math.min(Math.max(s.reached, 0), STAGES.length - 1) : 0;
  st.stage = STAGES.some((g) => g.id === s.stage) && !(st.trip.noFlights && s.stage === "flights") ? s.stage : "trip";
  st.schedBusy = false; st.formError = ""; st.liveMode = false;
  return st;
}

let state = fresh();
try {
  const saved = JSON.parse(localStorage.getItem(STORE) || "null");
  if (saved && saved.trip && saved.steps) state = normalizeState(saved);
} catch { /* ignore corrupt storage */ }
const save = () => { try { localStorage.setItem(STORE, JSON.stringify(state)); } catch { /* ignore */ } };

const stages = () => STAGES.filter((s) => !(s.id === "flights" && state.trip.noFlights));
const logEvent = (step, text) => state.log.push({ t: new Date().toLocaleString(), step, text });

/* ---------------- helpers ---------------- */

/* ---- group mode: everyone ranks their own priorities ---- */

const ownRanked = (items) => items.filter((i) => i.on).map((i) => i.label);
const groupSize = () => Math.min(8, Math.max(2, Number(state.trip.travelers) || 2));
const groupOn = () => state.prefs.group.on === true && Number(state.trip.travelers) >= 2;
function activePeople() { // one entry per traveler (2 to 8); grows when you add travelers, never throws rankings away
  const g = state.prefs.group;
  while (g.people.length < groupSize()) g.people.push({ name: `Traveler ${g.people.length + 1}`, items: CRITERIA.map((c) => ({ ...c })) });
  return g.people.slice(0, groupSize());
}
// Unique, non-blank, at most 30 characters. cleanGroup() in server.js applies the same rules, so
// names here match the names the server validates fit values against.
function groupNames() {
  const used = new Set();
  return activePeople().map((p, i) => {
    const clean = (v, n) => String(v || "").replace(/[\r\n]+/g, " ").trim().slice(0, n);
    let name = clean(p.name, 30) || `Traveler ${i + 1}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${clean(p.name, 24) || "Traveler"} ${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}
// Borda count over each person's "Matters" list: with k ranked items the i-th earns k - i points,
// unranked items earn 0. Ties fall back to the default criteria order; zero-point items are dropped.
function consensus(people) {
  const pts = new Map(), order = CRITERIA.map((c) => c.label);
  for (const p of people) { const r = ownRanked(p.items); r.forEach((label, i) => pts.set(label, (pts.get(label) || 0) + r.length - i)); }
  return [...pts.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0])).map(([label]) => label);
}
const groupPayload = () => (groupOn() ? (() => { const names = groupNames(); return activePeople().map((p, i) => ({ name: names[i], ranked: ownRanked(p.items) })); })() : null);
const ranked = () => (groupOn() ? consensus(activePeople()) : ownRanked(state.prefs.items));
const fmtDate = (d) => { const [y, m, dd] = d.split("-").map(Number); return new Date(y, m - 1, dd).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }); };
const nights = () => Math.max(1, Math.round((Date.parse(state.trip.end) - Date.parse(state.trip.start)) / 86400000));
function tripDates() {
  const out = []; let [y, m, d] = state.trip.start.split("-").map(Number);
  for (let i = 0; i < 15; i++) {
    const dt = new Date(y, m - 1, d + i), iso = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
    out.push(iso); if (iso >= state.trip.end) break;
  }
  return out;
}
const fmtDur = (m) => (m === null || m === undefined ? "" : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`);
function fmtWhen(t) { // "2026-11-13 08:30" -> "Fri, Nov 13, 8:30 AM"
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/.exec(t || ""); if (!m) return t || "";
  const h = +m[2], ap = h >= 12 ? "PM" : "AM", h12 = h % 12 || 12;
  return `${fmtDate(m[1])}, ${h12}:${m[3]} ${ap}`;
}
const fmtClock = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };
const money = (n) => `$${Math.round(n).toLocaleString()}`;
const maps = (q) => `https://www.google.com/maps/search/?api=1&query=${enc(q)}`;
const optName = (step, o) => (step === "flights" ? (o.live ? `${o.airlines.join(" + ")} ${o.numbers.join(", ")}` : `${o.airline} ${o.route}`) : o.name);

const api = (body) => post("/api/step", body);
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Server error ${r.status}`);
  return data;
}

/* ---------------- stage navigation ---------------- */

function goto(stage) {
  const list = stages();
  const idx = list.findIndex((s) => s.id === stage);
  state.stage = stage; state.formError = ""; fileMsg = "";
  state.reached = Math.max(state.reached, STAGES.findIndex((s) => s.id === stage));
  if (STEP_IDS.includes(stage) && state.steps[stage].status === "idle") fetchStep(stage); // renders its own loading state
  else render();
  if (stage === "summary") prepareSummary();
  window.scrollTo({ top: 0 });
  return idx;
}
const nextStage = () => { const l = stages(), i = l.findIndex((s) => s.id === state.stage); return l[i + 1].id; };

/* ---------------- fetching options ---------------- */

const LOADING_TEXT = {
  flights: "Looking up flight options for your dates…",
  stay: "Finding places to stay that fit your priorities…",
  activities: "Searching for the best-rated things to do…",
  dining: "Finding restaurants and their typical seating times…",
};

async function fetchStep(step, feedback = "") {
  const s = state.steps[step], multi = MULTI[step];
  const keptOpts = multi ? s.options.filter((o) => s.liked[o.id] === true) : [];
  const dropped = s.options.filter((o) => !keptOpts.includes(o));
  const prevOptions = s.options, owner = state; // if "Start over" replaces the state mid-request, drop the late answer
  s.status = "loading"; s.error = ""; render();
  try {
    const out = await api({
      step, trip: state.trip, prefs: ranked(), extra: state.prefs.extra,
      kept: keptOpts.map((o) => optName(step, o)), rejected: dropped.map((o) => optName(step, o)), feedback,
      filters: s.filters, codes: state.trip.codes, rejectedKeys: !multi && feedback ? dropped.map((o) => o.key).filter(Boolean) : [],
      ...(step === "stay" ? { spent: flightEstimate() } : {}),
      ...(groupOn() ? { group: groupPayload() } : {}),
    });
    if (state !== owner) return;
    if (out.codes) state.trip.codes = { origin: out.codes.origin, dest: out.codes.destination };
    s.live = !!out.live; s.fetchedAt = out.fetchedAt || ""; s.gap = out.result.gap || ""; s.insights = out.result.insights || null; s.googleUrl = out.result.googleUrl || "";
    s.rounds++;
    let incoming = (out.result.options || []).map((o, i) => ({ ...o, id: `${step}-${s.rounds}-${i}` }));
    if (!multi) {
      const recs = incoming.filter((o) => o.rec === true);
      incoming.forEach((o) => (o.rec = false));
      (recs[0] || incoming[0] || {}).rec = true;
      incoming.sort((a, b) => (b.rec ? 1 : 0) - (a.rec ? 1 : 0));
      s.options = incoming; s.choice = null;
    } else {
      const have = new Set(keptOpts.map((o) => o.name.toLowerCase()));
      incoming = incoming.filter((o) => !have.has(String(o.name).toLowerCase()));
      s.options = [...keptOpts, ...incoming];
      const keepLiked = {}; keptOpts.forEach((o) => (keepLiked[o.id] = true)); s.liked = keepLiked;
    }
    s.grounded = out.grounded; s.showNo = false; s.feedback = "";
    if (!s.options.length) throw new Error("No options came back. Try again.");
    const shown = s.options.map((o) => optName(step, o));
    logEvent(step, `Round ${s.rounds}: showed ${shown.join(" | ")}${!multi ? `. Recommended: ${optName(step, s.options[0])}` : ""}${out.live ? ` (LIVE prices fetched ${s.fetchedAt})` : out.grounded ? " (web-search grounded)" : " (model knowledge only)"}`);
    if (s.gap) logEvent(step, `Claude noted a gap: ${s.gap}`);
    s.status = "review";
  } catch (e) {
    if (state !== owner) return;
    s.options = prevOptions; s.error = e.message; s.status = prevOptions.length ? "review" : "error";
    logEvent(step, `Error: ${e.message}`);
  }
  render();
  if (step === "activities" && s.status === "review") checkActivityPrices(); // look up real prices on the activities' websites
}

/* ---------------- views ---------------- */

function renderNav() {
  const list = stages();
  $("#nav").innerHTML = list.map((s) => {
    const full = STAGES.findIndex((x) => x.id === s.id);
    const cls = s.id === state.stage ? "current" : full < state.reached || (full <= state.reached && s.id !== state.stage) ? "done" : "";
    return `<button type="button" class="${cls}" data-go="${s.id}" ${cls === "current" ? 'aria-current="step"' : ""} ${full > state.reached ? "disabled" : ""}>${s.label}</button>`;
  }).join("");
}

function viewTrip() {
  const t = state.trip;
  return `<h2 class="step-title">Where and when are you going?</h2>
  <p class="lead">Start with the basics. Then you'll tell me what matters most, and we'll go through flights, places to stay, activities, and restaurants one at a time.</p>
  ${state.formError ? `<div class="err">${esc(state.formError)}</div>` : ""}
  <div class="panel">
    <label class="label" for="dest">Where do you want to go?</label>
    <input class="input" id="dest" data-bind="trip.destination" value="${esc(t.destination)}" placeholder="e.g. Napa Valley, CA or Aspen, Colorado">
    <div class="grid2">
      <div><label class="label" for="start">First day</label><input class="input" id="start" type="date" data-bind="trip.start" value="${esc(t.start)}"></div>
      <div><label class="label" for="end">Last day</label><input class="input" id="end" type="date" data-bind="trip.end" value="${esc(t.end)}"></div>
    </div>
    <div class="grid2">
      <div><label class="label" for="trav">Travelers</label><input class="input" id="trav" type="number" min="1" max="8" data-bind="trip.travelers" value="${esc(t.travelers)}"></div>
      <div><label class="label" for="bud">Total budget (optional, USD)</label><input class="input" id="bud" inputmode="numeric" data-bind="trip.budget" value="${esc(t.budget)}" placeholder="e.g. 4000"></div>
    </div>
    <div class="check-row"><input type="checkbox" id="nof" data-bind="trip.noFlights" data-rerender ${t.noFlights ? "checked" : ""}><label for="nof">I don't need flights (driving or already booked)</label></div>
    ${t.noFlights ? "" : `<label class="label" for="orig">Flying from</label><input class="input" id="orig" data-bind="trip.origin" value="${esc(t.origin)}" placeholder="City or airport, e.g. Chicago ORD">`}
  </div>
  <div class="btn-row"><button type="button" class="btn primary" data-act="trip-next">Next: set your priorities</button></div>
  ${fileBar()}`;
}

// One ranking list. `attrs` supplies the data attributes so the same rows serve the single list
// (data-move / data-toggle) and each traveler's list in group mode (data-gmove / data-gtoggle).
function prefRows(items, attrs, mine = "me") {
  let rank = 0;
  return items.map((it, i) => {
    if (it.on) rank++;
    return `<div class="prio ${it.on ? "" : "off"}">
      <div class="rank">${it.on ? rank : "–"}</div>
      <div><b>${esc(it.label)}</b><span class="d">${esc(it.hint)}</span></div>
      <div class="arrows"><button type="button" ${attrs.move(i, -1)} aria-label="Move ${esc(it.label)} up" ${i === 0 ? "disabled" : ""}>↑</button><button type="button" ${attrs.move(i, 1)} aria-label="Move ${esc(it.label)} down" ${i === items.length - 1 ? "disabled" : ""}>↓</button></div>
      <label><input type="checkbox" ${attrs.toggle(i)} ${it.on ? "checked" : ""} aria-label="${esc(it.label)} matters to ${esc(mine)}"> Matters</label>
    </div>`;
  }).join("");
}

function groupPrefsHtml() {
  const names = groupNames(), people = activePeople();
  const panels = people.map((p, pi) => `<div class="panel person">
    <label class="label" for="pn-${pi}">Traveler ${pi + 1}'s name</label>
    <input class="input" id="pn-${pi}" maxlength="30" data-bind="prefs.group.people.${pi}.name" value="${esc(p.name)}" placeholder="Traveler ${pi + 1}">
    ${prefRows(p.items, { move: (i, d) => `data-gmove="${pi}|${i}|${d}"`, toggle: (i) => `data-gtoggle="${pi}|${i}"` }, names[pi])}
  </div>`).join("");
  const cons = consensus(people);
  const chips = cons.length
    ? `<div class="chips" aria-label="Group consensus">${cons.map((r, i) => `<span class="chip"><b>${i + 1}</b>${esc(r)}</span>`).join("")}</div>`
    : '<p class="hint">Turn on at least one priority for each traveler to see the group consensus.</p>';
  return { panels, consensus: `<h3 class="sum-h">Group consensus</h3><p class="hint">Combined from everyone's list with a Borda count: each person's top pick earns the most points. Recommendations weigh everyone's top priorities and avoid options that fail any one person's.</p>${chips}` };
}

function viewPrefs() {
  const on = groupOn(), grp = on ? groupPrefsHtml() : null;
  const items = state.prefs.items;
  const ready = on ? activePeople().every((p) => p.items.some((i) => i.on)) : items.some((i) => i.on);
  const rows = prefRows(items, { move: (i, d) => `data-move="${i}|${d}"`, toggle: (i) => `data-toggle="${i}"` });
  const solo = Number(state.trip.travelers) < 2;
  const groupBox = `<div class="check-row"><input type="checkbox" id="grp" data-bind="prefs.group.on" data-rerender ${state.prefs.group.on && !solo ? "checked" : ""} ${solo ? "disabled" : ""}><label for="grp">Everyone ranks their own priorities</label></div>${solo ? '<p class="hint">Group mode needs two or more travelers. Change the traveler count on the Trip page.</p>' : ""}`;
  const extraHtml = `
    <label class="label" for="extra">Anything else I should know? (optional)</label>
    <textarea class="input" id="extra" rows="2" data-bind="prefs.extra" placeholder="e.g. traveling with a toddler, vegetarian, celebrating an anniversary, no early mornings">${esc(state.prefs.extra)}</textarea>
  `;
  return `<h2 class="step-title">What matters most to you?</h2>
  <p class="lead">Rank these from most important (top) to least. Turn off anything you don't care about. Every recommendation after this is chosen using this order.</p>
  ${state.formError ? `<div class="err">${esc(state.formError)}</div>` : ""}
  ${groupBox}
  ${on ? `${grp.panels}<div class="panel">${grp.consensus}${extraHtml}</div>${ready ? "" : '<p class="hint">Each traveler needs at least one priority turned on before you continue.</p>'}` : `<div class="panel">${rows}${extraHtml}</div>`}
  <div class="btn-row"><button type="button" class="btn" data-go="trip">Back</button><button type="button" class="btn primary" data-act="prefs-next" ${ready ? "" : "disabled"}>${state.trip.noFlights ? "Next: places to stay" : "Next: let's start with flights"}</button></div>`;
}

const STEP_COPY = {
  flights: (t) => ({ title: "Let's start with flights", lead: `Here are round-trip options from ${esc(t.origin)} to ${esc(t.destination)}, ${fmtDate(t.start)} to ${fmtDate(t.end)}. I've marked the one I'd recommend based on your priorities.` }),
  stay: (t) => ({ title: "Now, where you'll stay", lead: `Here are places in ${esc(t.destination)} that I think fit you best, with location and price. One is my pick for you.` }),
  activities: (t) => ({ title: `What to do in ${esc(t.destination)}`, lead: "These are ranked by how highly past visitors rate them and how well they fit your priorities. Each shows the average cost per person. The app looks up the real price on each activity's website, and the budget tracker above adds up everything you say yes to." }),
  dining: (t) => ({ title: "Finally, where to eat", lead: "Here are restaurants that fit your priorities, with the days they're typically open and usual seating times. Each shows the average cost per person for one meal. Say yes or no to each, then pick a day and time for the ones you want." }),
};

function badges(s) {
  if (s.live) return `<div class="badge-row"><span class="badge ground">Live prices from Google via SerpApi · fetched ${esc(fmtClock(s.fetchedAt))}</span><span class="badge est">Prices change fast: confirm before booking</span><span class="badge est">Claude ranks and explains; it does not set prices</span></div>`;
  return `<div class="badge-row">${s.grounded ? '<span class="badge ground">Checked against web search</span>' : '<span class="badge est">From model knowledge: verify before booking</span>'}${s.options && s.options.some((o) => o.priceState === "found") ? '<span class="badge ground">Confirmed prices link to their source</span><span class="badge est">The rest are estimates</span>' : '<span class="badge est">Prices are estimates</span>'}</div>`;
}

const layoverText = (o) => (o.layovers.length ? ` (${o.layovers.map((l) => `${esc(l.id)}${l.mins ? ` ${fmtDur(l.mins)}` : ""}`).join(", ")})` : "");
const PLANE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z"/></svg>';
const STAR = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 1.5l2.6 5.5 6 .8-4.4 4.2 1.1 6-5.3-2.9-5.3 2.9 1.1-6L1.4 7.8l6-.8z"/></svg>';
function splitWhen(t) { // "2026-12-18 05:50" -> { time: "5:50 AM", day: "Fri, Dec 18" }
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/.exec(t || ""); if (!m) return { time: t || "", day: "" };
  const h = +m[2];
  return { time: `${h % 12 || 12}:${m[3]} ${h >= 12 ? "PM" : "AM"}`, day: fmtDate(m[1]) };
}
function flightLive(o) {
  const a = splitWhen(o.departs), b = splitWhen(o.arrives);
  const how = o.stops === 0 ? "Nonstop" : `${o.stops} stop${o.stops > 1 ? "s" : ""}${layoverText(o)}`;
  return `<div class="card-top"><div class="ticket-main">
      <div class="tk-head"><h3>${esc(o.airlines.join(" + "))}</h3><span class="tk-flight">${esc(o.numbers.join(", "))}</span></div>
      <div class="route">
        <div class="stop"><span class="time">${esc(a.time)}</span><span class="code">${esc(o.from)}</span><span class="day">${esc(a.day)}</span></div>
        <div class="leg"><span class="dur">${esc(fmtDur(o.mins))}</span><span class="line">${PLANE}</span><span class="how">${how}</span></div>
        <div class="stop end"><span class="time">${esc(b.time)}</span><span class="code">${esc(o.to)}</span><span class="day">${esc(b.day)}</span></div>
      </div>
      <p class="meta tk-foot">${esc(o.cabin)}${o.overnight ? " · overnight" : ""}${o.delayed ? " · often delayed 30+ min" : ""} · Outbound shown; you pick your return when booking</p></div>
    <div class="price">${money(o.price)}<div class="meta">per person, round trip</div></div></div>`;
}
function stayLive(o) {
  const n = nights(), total = o.total || o.perNight * n;
  const pills = [`<span class="pill">${o.kind === "rental" ? "Vacation rental" : "Hotel"}</span>`, o.cls ? `<span class="pill">${o.cls}-star</span>` : "",
    o.rating ? `<span class="rating">${STAR}${o.rating}${o.reviews ? ` <small>(${o.reviews.toLocaleString()} reviews)</small>` : ""}</span>` : "", o.sponsored ? '<span class="pill warn">Sponsored</span>' : ""].filter(Boolean).join("");
  const near = o.nearby.length ? `<p class="meta">Near: ${o.nearby.map((x) => `${esc(x.name)}${x.how ? ` (${esc(x.how)})` : ""}`).join(", ")}</p>` : "";
  return `<div class="card-top"><div class="ticket-main">
      <div class="tk-head"><h3>${esc(o.name)}</h3></div>
      <div class="pills">${pills}</div>
      ${o.desc ? `<p class="tk-desc">${esc(o.desc)}</p>` : ""}
      ${o.amenities.length ? `<div class="amen">${o.amenities.map((x) => `<span>${esc(x)}</span>`).join("")}</div>` : ""}${near}</div>
    <div class="price">${money(o.perNight)}<div class="meta">per night</div><div class="meta total">${money(total)} for ${n} night${n > 1 ? "s" : ""}</div></div></div>`;
}

function optionBody(step, o) {
  const t = state.trip;
  if (o.live && step === "flights") return flightLive(o);
  if (o.live && step === "stay") return stayLive(o);
  if (step === "flights") {
    return `<div class="card-top"><div><h3>${esc(o.airline)}</h3><p class="meta">${esc(o.route)} · ${o.stops === 0 ? "Nonstop" : `${esc(o.stops)} stop${o.stops > 1 ? "s" : ""}`} · ${esc(o.duration)}</p><p class="meta">Out: ${esc(o.outbound)} · Back: ${esc(o.ret)}</p></div>
      <div class="price">${money(o.priceLo)}–${money(o.priceHi)}<div class="meta">per person, round trip</div></div></div>`;
  }
  if (step === "stay") {
    return `<div class="card-top"><div><h3>${esc(o.name)}</h3><p class="meta">${o.kind === "rental" ? "Vacation rental area" : "Hotel"} · ${esc(o.area)}${o.rating ? ` · ${esc(o.rating)}` : ""}</p></div>
      <div class="price">${money(o.nightLo)}–${money(o.nightHi)}<div class="meta">per night · about ${money(o.nightLo * nights())}–${money(o.nightHi * nights())} for ${nights()} night${nights() > 1 ? "s" : ""}</div></div></div>`;
  }
  if (step === "activities") {
    return `<div class="card-top"><div><h3>${esc(o.name)}</h3><p class="meta">${esc(o.category)} · ${esc(o.area)} · ${esc(o.duration)}</p>${o.rating ? `<p class="meta">Rating: ${esc(o.rating)}</p>` : ""}${activityPriceLine(o)}</div>${ppBlock(o, "activities")}</div>
      <p class="why">${esc(o.why)}</p>${o.season ? `<p class="trade">${esc(o.season)}</p>` : ""}`;
  }
  const lunch = (o.lunch || []).length ? `Lunch: ${o.lunch.map(esc).join(", ")}` : "", dinner = (o.dinner || []).length ? `Dinner: ${o.dinner.map(esc).join(", ")}` : "";
  const closed = (o.closedDays || []).length ? `Typically closed: ${o.closedDays.map(esc).join(", ")}` : "Typically open every day";
  return `<div class="card-top"><div><h3>${esc(o.name)}</h3><p class="meta">${esc(o.cuisine)} · ${esc(o.area)} · Reservation: ${esc(o.reservation)}${o.rating ? ` · ${esc(o.rating)}` : ""}</p></div>${ppBlock(o, "dining")}</div>
    <p class="why">${esc(o.why)}</p>
    <p class="times">${[lunch, dinner].filter(Boolean).join(" · ")} · ${closed}<br><span class="meta">Typical seatings, not live availability. Confirm when you reserve.</span></p>`;
}

/* Group mode: "Fit by person" (flights, stays) and "Best for" (activities, dining). Only known names and
   the three valid fit values are shown; anything else the model sent is ignored. */
const FIT_OK = ["high", "medium", "low"];
function groupBadge(step, o) {
  if (!groupOn()) return "";
  const names = groupNames();
  if (step === "flights" || step === "stay") {
    const fit = isObj(o.fit) ? o.fit : {};
    const chips = names.filter((n) => Object.prototype.hasOwnProperty.call(fit, n) && FIT_OK.includes(fit[n]))
      .map((n) => `<span class="fit ${fit[n]}"><b>${esc(n)}</b> ${fit[n]}</span>`);
    return chips.length ? `<p class="fits"><span class="meta">Fit by person:</span> ${chips.join(" ")}</p>` : "";
  }
  const best = Array.isArray(o.bestFor) ? names.filter((n) => o.bestFor.includes(n)) : [];
  return best.length ? `<p class="meta best-for"><b>Best for:</b> ${best.map(esc).join(", ")}</p>` : "";
}

function verifyLink(step, o) {
  const t = state.trip;
  if (o.live && step === "flights") return `<a class="linkbtn" target="_blank" rel="noreferrer" href="${esc(state.steps.flights.googleUrl || `https://www.google.com/travel/flights?q=${enc(`Flights from ${t.codes.origin} to ${t.codes.dest} on ${t.start} returning ${t.end}`)}`)}">Open on Google Flights to book</a>`;
  if (o.live && step === "stay") return `${o.link ? `<a class="linkbtn" target="_blank" rel="noreferrer" href="${esc(o.link)}">Property website</a><span class="sep" aria-hidden="true"> · </span>` : ""}<a class="linkbtn" target="_blank" rel="noreferrer" href="${maps(`${o.name} ${t.destination}`)}">View on Maps</a><span class="sep" aria-hidden="true"> · </span><a class="linkbtn" target="_blank" rel="noreferrer" href="${esc(state.steps.stay.googleUrl || `https://www.google.com/travel/hotels/${enc(t.destination)}`)}">Compare rates on Google</a>`;
  if (step === "flights") return `<a class="linkbtn" target="_blank" rel="noreferrer" href="https://www.google.com/travel/flights?q=${enc(`Flights from ${t.origin} to ${t.destination} on ${t.start} returning ${t.end}`)}">Check live fares</a>`;
  if (step === "stay") return o.kind === "rental"
    ? `<a class="linkbtn" target="_blank" rel="noreferrer" href="https://www.airbnb.com/s/${enc(`${o.area}, ${t.destination}`)}/homes?checkin=${t.start}&checkout=${t.end}&adults=${t.travelers}">See rentals</a>`
    : `<a class="linkbtn" target="_blank" rel="noreferrer" href="${maps(`${o.name} ${t.destination}`)}">View on Maps</a><span class="sep" aria-hidden="true"> · </span><a class="linkbtn" target="_blank" rel="noreferrer" href="https://www.google.com/search?q=${enc(`${o.name} ${t.destination} book`)}">Check rates</a>`;
  if (step === "dining") return `<a class="linkbtn" target="_blank" rel="noreferrer" href="${maps(`${o.name} ${t.destination}`)}">View on Maps</a><span class="sep" aria-hidden="true"> · </span><a class="linkbtn" target="_blank" rel="noreferrer" href="https://www.google.com/search?q=${enc(`${o.name} ${t.destination} reservations`)}">Check availability</a>`;
  return `<a class="linkbtn" target="_blank" rel="noreferrer" href="${maps(`${o.name} ${o.area} ${t.destination}`)}">View on Maps</a>`;
}

function slotPicker(o, s) {
  const closed = (o.closedDays || []).map((d) => String(d).slice(0, 3).toLowerCase());
  const days = tripDates().filter((d) => { const [y, m, dd] = d.split("-").map(Number); return !closed.includes(new Date(y, m - 1, dd).toLocaleDateString("en-US", { weekday: "short" }).toLowerCase()); });
  const times = [...(o.lunch || []).map((x) => `Lunch ${x}`), ...(o.dinner || []).map((x) => `Dinner ${x}`)];
  const p = s.picks[o.id] || {};
  return `<div class="slot">
    <label>Day<select data-pick="${esc(o.id)}|date"><option value="">Choose a day</option>${days.map((d) => `<option value="${d}" ${p.date === d ? "selected" : ""}>${esc(fmtDate(d))}</option>`).join("")}</select></label>
    <label>Seating time<select data-pick="${esc(o.id)}|time"><option value="">Choose a time</option>${times.map((x) => `<option ${p.time === x ? "selected" : ""}>${esc(x)}</option>`).join("")}</select></label></div>`;
}

function searchPanel(step, s) {
  if (!state.liveMode || !["flights", "stay"].includes(step)) return "";
  const f = s.filters;
  const body = step === "flights"
    ? `<p class="hint">Airports were chosen automatically. Change them if they're wrong, then search again.</p>
       <div class="grid2"><div><label class="label" for="c-o">From (airport code)</label><input class="input" id="c-o" maxlength="3" data-bind="trip.codes.origin" value="${esc(state.trip.codes.origin)}"></div>
       <div><label class="label" for="c-d">To (airport code)</label><input class="input" id="c-d" maxlength="3" data-bind="trip.codes.dest" value="${esc(state.trip.codes.dest)}"></div></div>
       <div class="grid2"><div class="check-row"><input type="checkbox" id="f-ns" data-bind="steps.flights.filters.nonstop" ${f.nonstop ? "checked" : ""}><label for="f-ns">Nonstop only</label></div>
       <div><label class="label" for="f-mp">Max price per person (USD)</label><input class="input" id="f-mp" inputmode="numeric" data-bind="steps.flights.filters.maxPrice" value="${esc(f.maxPrice)}"></div></div>`
    : `<div class="grid2"><div><label class="label" for="f-k">Type</label><select class="input" id="f-k" data-bind="steps.stay.filters.kind"><option value="hotels" ${f.kind === "hotels" ? "selected" : ""}>Hotels</option><option value="rentals" ${f.kind === "rentals" ? "selected" : ""}>Vacation rentals</option></select></div>
       <div><label class="label" for="f-mp">Max price per night (USD)</label><input class="input" id="f-mp" inputmode="numeric" data-bind="steps.stay.filters.maxPrice" value="${esc(f.maxPrice)}"></div></div>`;
  return `<details class="panel"${s.status === "error" ? " open" : ""}><summary>Search settings</summary>${body}<div class="btn-row"><button type="button" class="btn small" data-act="research" data-step="${step}">Search again</button></div></details>`;
}

/* ---------------- trip budget tracker ---------------- */

const midpoint = (a, b) => (Number(a) + Number(b)) / 2;

/* ---- average cost per person for activities and restaurants ---- */
// The server checks and rounds the model's number. The tier values below are only a fallback for trips saved
// before prices existed, or an option that arrived without one. Keep them equal to TIER in prices.js.
const TIER_PP = { activities: { "$": 15, "$$": 45, "$$$": 100, "$$$$": 180 }, dining: { "$": 15, "$$": 35, "$$$": 70, "$$$$": 130 } };
const PP_BASIS = { found: "published price", estimate: "estimate", tier: "rough guess" };
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : ""); // only web links; a loaded trip file can't inject anything else
function ppOf(o, step) { // { amt: dollars per person, basis: "found" | "estimate" | "tier" }
  const raw = o && o.pricePP;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? parseFloat(raw.replace(/[^0-9.]/g, "")) : NaN; // parseFloat("") is NaN, so junk text falls back to the price level
  if (Number.isFinite(n) && n >= 0) return { amt: Math.round(n), basis: o.priceBasis === "found" && safeUrl(o.priceSource) ? "found" : o.priceBasis === "tier" ? "tier" : "estimate" }; // "published price" only when a source page backs it
  const tier = String((o && (step === "activities" ? o.cost : o.price)) || "").trim();
  return { amt: TIER_PP[step][tier] ?? (step === "activities" ? 45 : 35), basis: "tier" };
}
const ppMeta = (o, step) => { const p = ppOf(o, step); return p.amt === 0 ? "Free" : `~${money(p.amt)} per person`; };
function ppBlock(o, step) {
  const p = ppOf(o, step), src = step === "activities" ? safeUrl(o.priceSource) : "";
  const label = o.priceState === "loading" ? '<span class="basis checking">checking website…</span>'
    : p.basis === "found" && src ? `<a class="basis" href="${esc(src)}" target="_blank" rel="noreferrer" title="Opens the page where this price was found">${PP_BASIS.found}</a>`
    : `<span class="basis">${PP_BASIS[p.basis]}</span>`;
  return `<div class="price pp"><span class="amt">${p.amt === 0 ? "Free" : money(p.amt)}</span>${p.amt === 0 ? "" : `<span class="per">${step === "dining" ? "per person, one meal" : "per person"}</span>`}${label}</div>`;
}
function activityPriceLine(o) {
  if (o.priceState === "found" && o.priceNote) {
    const d = o.priceChecked ? new Date(o.priceChecked) : null;
    return `<p class="meta">Price: ${esc(o.priceNote)}${d && !isNaN(d) ? ` · checked ${esc(d.toLocaleDateString(undefined, { month: "short", day: "numeric" }))}` : ""}</p>`;
  }
  if (o.priceState === "none" || o.priceState === "error") return `<p class="meta">Couldn't confirm a price on a website, so this is an estimate.</p>`;
  return "";
}

/* Look up the real price of each activity on the web. Cards update one by one as answers arrive. A price is
   only replaced when the server confirms a source page for it; otherwise the earlier estimate stays. */
async function checkActivityPrices(again = false) {
  const todo = state.steps.activities.options.filter((o) => (again ? o.priceState !== "found" && o.priceState !== "loading" : !o.priceState));
  if (!todo.length) return;
  todo.forEach((o) => { o.priceState = "loading"; });
  if (state.stage === "activities") render();
  const queue = [...todo];
  const worker = async () => {
    while (queue.length) {
      const o = queue.shift();
      let res = null;
      try { res = await post("/api/activity-price", { destination: state.trip.destination, start: state.trip.start, end: state.trip.end, item: { name: o.name, area: o.area, category: o.category } }); } catch { res = null; }
      const cur = state.steps.activities.options.find((x) => x.id === o.id && x.name === o.name); // the list may have changed meanwhile
      if (!cur) continue;
      const r = res && res.result;
      if (r && Number.isFinite(r.pricePP) && safeUrl(r.sourceUrl)) Object.assign(cur, { pricePP: Math.round(r.pricePP), priceBasis: "found", priceSource: r.sourceUrl, priceNote: String(r.note || ""), priceChecked: r.checkedAt || new Date().toISOString(), priceState: "found" });
      else cur.priceState = r && r.unavailable ? "off" : res ? "none" : "error";
      save(); if (state.stage === "activities") render();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const found = state.steps.activities.options.filter((x) => x.priceState === "found").length;
  logEvent("activities", `Checked activity prices on their websites: ${found} of ${state.steps.activities.options.length} confirmed with a source`);
  save();
}
function priceCheckBar(s) {
  const total = s.options.length;
  if (!total) return "";
  const loading = s.options.filter((o) => o.priceState === "loading").length, found = s.options.filter((o) => o.priceState === "found").length;
  if (loading) return `<p class="hint pricecheck" role="status">Checking prices on the activities' websites… ${total - loading} of ${total} done</p>`;
  if (s.options.every((o) => o.priceState === "off")) return `<p class="hint pricecheck">Website price checks are turned off on this server, so these prices are estimates.</p>`;
  const missing = s.options.some((o) => o.priceState !== "found");
  return `<p class="hint pricecheck">${found} of ${total} prices confirmed on a website.${missing ? ' <button type="button" class="linkbtn" data-act="recheck-prices">Check again</button>' : ""}</p>`;
}
const listJoin = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
function flightEstimate() { // per-person fare times travelers; midpoint for non-live estimates
  const f = chosen("flights"); if (!f) return 0;
  return Math.round((Number(f.live ? f.price : midpoint(f.priceLo, f.priceHi)) || 0) * state.trip.travelers);
}
function stayEstimate() {
  const s = chosen("stay"); if (!s) return 0;
  return Math.round(Number(s.live ? (s.total || s.perNight * nights()) : midpoint(s.nightLo, s.nightHi) * nights()) || 0);
}
const SPEND_PARTS = [["flights", "Flights"], ["stay", "Lodging"], ["activities", "Activities"], ["meals", "Meals"]];
function activitiesEstimate() { return likedActs().reduce((n, o) => n + ppOf(o, "activities").amt, 0) * state.trip.travelers; }
function mealsEstimate() { return likedRests().reduce((n, o) => n + ppOf(o, "dining").amt, 0) * state.trip.travelers; }
function spendParts() { return { flights: flightEstimate(), stay: stayEstimate(), activities: activitiesEstimate(), meals: mealsEstimate() }; }
function budgetBar() {
  const parts = spendParts(), spent = Object.values(parts).reduce((x, y) => x + y, 0), tr = state.trip.travelers;
  const budget = Number(String(state.trip.budget || "").replace(/[^\d.]/g, "")) || 0;
  const legend = `<ul class="spend">${SPEND_PARTS.map(([k, label]) => `<li class="seg-${k}${parts[k] ? "" : " zero"}"><span>${label}</span> <b>${parts[k] ? money(parts[k]) : "–"}</b></li>`).join("")}</ul>`;
  const note = `<p class="meta">Activities and meals use the average price per person times ${tr} traveler${tr > 1 ? "s" : ""}, only for items you said yes to. Prices marked "published price" were found on a website; the rest are estimates. Tips, transport, and meals you haven't picked aren't counted.</p>`;
  if (!budget) return `<div class="budget"><div class="budget-top"><b>Estimated so far</b><span>${money(spent)}</span></div>${legend}${note}</div>`;
  const pct = spent / budget, lvl = pct > 1 ? "bad" : pct >= 0.8 ? "warn" : "ok";
  const line = pct > 1 ? `${money(spent - budget)} over budget` : `${money(budget - spent)} remaining`;
  const total = Math.max(spent, budget) || 1;
  const segs = SPEND_PARTS.map(([k]) => (parts[k] ? `<i class="seg-${k}" style="width:${((parts[k] / total) * 100).toFixed(2)}%"></i>` : "")).join("");
  return `<div class="budget ${lvl}" role="group" aria-label="Trip budget"><div class="budget-top"><b>Trip budget</b><span>${money(spent)} of ${money(budget)} · ${line}</span></div>
    <div class="bar" role="progressbar" aria-label="Budget used" aria-valuemin="0" aria-valuemax="${budget}" aria-valuenow="${spent}">${segs}</div>${legend}${note}</div>`;
}

function viewStep(step) {
  const s = state.steps[step], t = state.trip, copy = STEP_COPY[step](t), multi = MULTI[step];
  let h = `<h2 class="step-title">${copy.title}</h2><p class="lead">${copy.lead}</p>
    <div class="chips" aria-label="Your ranked priorities">${ranked().map((r, i) => `<span class="chip"><b>${i + 1}</b>${esc(r)}</span>`).join("")}</div>${step === "flights" ? "" : budgetBar()}`;
  if (s.status === "loading" || s.status === "idle") return h + `<div class="loading" role="status"><span class="spinner"></span><span>${LOADING_TEXT[step]} This can take up to a minute.</span></div>`;
  if (s.status === "error") return h + `<div class="err">${esc(s.error)}</div>${searchPanel(step, s)}<div class="btn-row"><button type="button" class="btn primary" data-act="retry" data-step="${step}">Try again</button><button type="button" class="btn" data-go="prefs">Back to priorities</button></div>`;
  if (s.error) h += `<div class="err">${esc(s.error)}</div>`;
  h += badges(s);
  if (step === "activities") h += priceCheckBar(s);
  h += searchPanel(step, s);
  if (s.live && s.insights && s.insights.level) h += `<p class="hint">Google rates fares on this route as <b>${esc(s.insights.level)}</b>${s.insights.lo && s.insights.hi ? ` (typical ${money(s.insights.lo)}–${money(s.insights.hi)})` : ""}.</p>`;
  if (s.live && s.gap) h += `<div class="err" style="background:var(--warn);border-color:#E8D49A;color:var(--warnInk)">${esc(s.gap)}</div>`;

  h += s.options.map((o) => {
    const liked = s.liked[o.id];
    const cls = ["card", step === "flights" || step === "stay" ? "ticket" : "", !multi && o.rec ? "rec" : "", !multi && s.choice === o.id ? "picked" : "", multi && liked === true ? "liked" : "", multi && liked === false ? "no" : ""].filter(Boolean).join(" ");
    let actions;
    if (multi) {
      actions = `<div class="yn" role="group" aria-label="Do you want ${esc(o.name)}?"><button type="button" class="yes ${liked === true ? "on" : ""}" data-yn="${o.id}|1">Yes</button> <button type="button" class="no ${liked === false ? "on" : ""}" data-yn="${o.id}|0">No</button></div>`;
    } else if (o.rec) {
      actions = `<button type="button" class="btn primary small" data-choose="${o.id}">Yes, use this one</button>`;
    } else {
      actions = `<button type="button" class="btn small" data-choose="${o.id}">Choose this instead</button>`;
    }
    return `<article class="${cls}">
      ${!multi && o.rec ? '<span class="tag">Recommended for you</span>' : ""}
      ${optionBody(step, o)}${groupBadge(step, o)}
      ${!multi ? `<p class="why">${esc(o.why)}</p>${o.tradeoff ? `<p class="trade">Tradeoff: ${esc(o.tradeoff)}</p>` : ""}` : ""}
      <div class="card-actions">${actions}${verifyLink(step, o)}</div>
      ${step === "dining" && liked === true ? slotPicker(o, s) : ""}
    </article>`;
  }).join("");

  /* the question */
  const noBox = (prompt, button) => `<textarea class="input" rows="3" data-bind="steps.${step}.feedback" placeholder="${esc(prompt)}">${esc(s.feedback)}</textarea>
    <div class="btn-row"><button type="button" class="btn primary" data-act="regen" data-step="${step}">${button}</button><button type="button" class="btn" data-act="cancel-no" data-step="${step}">Cancel</button></div>`;
  if (!multi) {
    const rec = s.options[0];
    h += `<div class="ask"><p><b>Do you like my recommendation, ${esc(optName(step, rec))}?</b></p>
      <p class="meta">I picked it using your ranking: ${esc(ranked().slice(0, 3).join(", "))}. Click yes on it, choose a different card above, or tell me what's wrong.</p>
      ${s.showNo
        ? noBox(step === "flights" ? "Which of these do you prefer, or what would work better? Why don't these work? (e.g. too early, want nonstop, cheaper)" : "Why don't these work, and what would you prefer? (e.g. closer to downtown, under $200 a night, quieter)", "Find new options")
        : `<div class="btn-row"><button type="button" class="btn primary" data-choose="${rec.id}">Yes, use my recommendation</button><button type="button" class="btn" data-act="show-no" data-step="${step}">No, none of these work</button></div>`}</div>`;
  } else {
    const yes = s.options.filter((o) => s.liked[o.id] === true).length, undecided = s.options.filter((o) => s.liked[o.id] === undefined).length;
    const noun = step === "activities" ? "activities" : "restaurants";
    h += `<div class="ask"><p><b>Do these ${noun} look right to you?</b></p>
      <p class="meta">You said yes to ${yes} of ${s.options.length}${undecided ? ` (${undecided} undecided)` : ""}. If you like them, continue. If not, tell me what to change and I'll replace the ones you said no to or skipped, keeping your yeses.</p>
      ${s.showNo
        ? noBox(`What should be different? (e.g. fewer touristy spots, more outdoors, cheaper, kid-friendly)`, `Replace the ones I didn't pick`)
        : `<div class="btn-row"><button type="button" class="btn primary" data-act="multi-next" data-step="${step}" ${yes === 0 && step === "activities" ? "disabled" : ""}>${step === "activities" ? "Yes, on to restaurants" : "Yes, see my trip summary"}</button><button type="button" class="btn" data-act="show-no" data-step="${step}">No, show me different ones</button></div>`}
      ${yes === 0 && step === "activities" ? '<p class="meta" style="margin-top:8px">Say yes to at least one activity to continue.</p>' : ""}</div>`;
  }
  h += `<div class="btn-row"><button type="button" class="btn small" data-act="restart-step" data-step="${step}">Start this step over</button></div>`;
  return h;
}

/* ---------------- day-by-day plan, photos ---------------- */

const photoKey = (o) => `${o.name}|${state.trip.destination}`.toLowerCase();
const dowOf = (iso) => new Date(iso + "T12:00:00").toLocaleDateString("en-US", { weekday: "short" });
const timeMin = (t) => { const m = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(String(t || "").trim()); if (!m) return 9999; return ((+m[1] % 12) + (/pm/i.test(m[3]) ? 12 : 0)) * 60 + (+m[2] || 0); };
const likedActs = () => state.steps.activities.options.filter((o) => state.steps.activities.liked[o.id] === true);
const likedRests = () => state.steps.dining.options.filter((o) => state.steps.dining.liked[o.id] === true);
const chosen = (step) => state.steps[step].options.find((o) => o.id === state.steps[step].choice);
const initial = (name) => (String(name).replace(/^\[.*?\]\s*/, "")[0] || "?").toUpperCase();

function thumbHtml(o) {
  const p = state.photos[photoKey(o)];
  if (p && p.url) return `<div class="thumb-wrap"><img class="thumb" src="${esc(p.url)}" alt="${esc(o.name)}" loading="lazy" referrerpolicy="no-referrer"><a class="credit" target="_blank" rel="noreferrer" href="${esc(p.link)}">Photo: ${esc(p.credit)}</a></div>`;
  return `<div class="thumb-wrap"><div class="thumb ph" aria-hidden="true">${esc(initial(o.name))}</div></div>`;
}

function planItem(it, date, reason) {
  const S = state.steps, o = (it.kind === "act" ? S.activities : S.dining).options.find((x) => x.id === it.optId);
  if (!o) return "";
  const meta = (it.kind === "act" ? [o.category, o.area, o.duration, ppMeta(o, "activities")] : [o.cuisine, o.area, ppMeta(o, "dining"), o.reservation ? `${o.reservation} reservation` : ""]).filter(Boolean).map(esc).join(" · ");
  const closed = date && it.kind === "rest" && (o.closedDays || []).some((c) => String(c).slice(0, 3).toLowerCase() === dowOf(date).toLowerCase());
  const days = state.schedule.days;
  const select = `<label class="move no-print"><span>Move to</span><select data-move-item="${esc(it.kind)}|${esc(it.optId)}" aria-label="Move ${esc(o.name)} to another day">${days.map((d, i) => `<option value="${d.date}" ${d.date === date ? "selected" : ""}>Day ${i + 1}</option>`).join("")}<option value="unscheduled" ${date ? "" : "selected"}>Unscheduled</option></select></label>`;
  return `<div class="plan-item">${thumbHtml(o)}
    <div class="plan-body">${date ? `<div class="plan-time">${esc(it.time || "Time flexible")}${it.kind === "rest" ? " · meal" : ""}</div>` : ""}
      <b>${esc(o.name)}</b><p class="meta">${meta}</p>
      ${it.note ? `<p class="why">${esc(it.note)}</p>` : ""}${reason ? `<p class="trade">${esc(reason)}</p>` : ""}
      ${closed ? '<p class="trade">Usually closed this day: check before you go.</p>' : ""}${it.kind === "act" && o.season ? `<p class="trade">${esc(o.season)}</p>` : ""}
      <p class="meta">${verifyLink(it.kind === "act" ? "activities" : "dining", o)}</p></div>${select}</div>`;
}

/* Travel-time check: warns when the gap between two items is shorter than the trip
   between their areas. Minutes come from Claude's area-to-area estimates; any pair it did
   not give uses a rough default (10 min within an area, 30 between areas). */
function travelMinutes(a, b) {
  const norm = (s) => String(s || "").trim().toLowerCase();
  if (!norm(a) || !norm(b)) return { min: 30, rough: true };
  if (norm(a) === norm(b)) return { min: 10, rough: true };
  const hit = ((state.schedule && state.schedule.travel) || []).find((x) => (norm(x.from) === norm(a) && norm(x.to) === norm(b)) || (norm(x.from) === norm(b) && norm(x.to) === norm(a)));
  return hit ? { min: hit.min, rough: false } : { min: 30, rough: true };
}
function travelWarning(prev, next) {
  const po = optFor(prev), no = optFor(next);
  const ps = timeMin(prev.time), ns = timeMin(next.time);
  if (!po || !no || ps === 9999 || ns === 9999) return "";
  const gap = ns - (ps + (prev.kind === "act" ? durationMin(po.duration) : 90));
  const { min, rough } = travelMinutes(po.area, no.area);
  if (gap >= min) return "";
  const where = po.area && no.area && po.area !== no.area ? ` from ${po.area} to ${no.area}` : "";
  return `Tight timing: about ${min} min travel${where}${rough ? " (rough guess)" : ""}, but only ${Math.max(gap, 0)} min between ${po.name} and ${no.name}. Consider moving one.`;
}

function planHtml(acts, dine) {
  const sc = state.schedule, flight = chosen("flights"), stay = chosen("stay");
  let h = `<h3 class="sum-h">Your day-by-day plan</h3>`;
  if (!acts.length && !dine.length) return h + '<p class="meta">You didn\'t choose any activities or restaurants.</p>';
  if (state.schedBusy || !sc) return h + `<div class="loading" role="status"><span class="spinner"></span><span>Building your day-by-day plan…</span></div>`;
  if (sc.status === "error") return h + `<div class="err">${esc(sc.error)}</div><div class="btn-row no-print"><button type="button" class="btn" data-act="rebuild-plan">Try again</button></div>`;
  h += `<p class="hint no-print">${sc.fallback ? "Claude was unavailable, so items were spread across days by area." : "Claude arranged your picks by area and opening days."} Times are suggestions. Use "Move to" on any item to change its day.</p>`;
  if (stay) h += `<p class="meta">Base: ${esc(stay.name)}</p>`;
  sc.days.forEach((d, i) => {
    const last = i === sc.days.length - 1 && sc.days.length > 1;
    h += `<section class="plan-day"><div class="plan-head"><h4>Day ${i + 1}</h4><span>${esc(fmtDate(d.date))}</span>${d.theme ? `<span class="theme">${esc(d.theme)}</span>` : ""}</div>`;
    if (i === 0 && flight && flight.live) h += `<p class="plan-note">Arrive ${esc(flight.to)} · ${esc(fmtWhen(flight.arrives))}</p>`;
    h += d.items.map((it, k) => { const w = k > 0 ? travelWarning(d.items[k - 1], it) : ""; return (w ? `<p class="trade">${esc(w)}</p>` : "") + planItem(it, d.date); }).join("") || '<p class="meta">Nothing planned. A free day.</p>';
    if (last) h += '<p class="plan-note">Travel day: check out and head home. Pick your return flight from the options above.</p>';
    h += "</section>";
  });
  if (sc.unscheduled.length) h += `<section class="plan-day"><div class="plan-head"><h4>Not scheduled</h4><span class="theme">Use "Move to" to place these</span></div>${sc.unscheduled.map((it) => planItem(it, null, it.reason)).join("")}</section>`;
  return h + '<div class="btn-row no-print"><button type="button" class="btn small" data-act="rebuild-plan">Rebuild the plan</button></div><p class="hint no-print">Rebuilding replaces any days you moved things to.</p>';
}

function planSig() {
  const S = state.steps, f = chosen("flights");
  return JSON.stringify({ a: likedActs().map((o) => o.id), r: likedRests().map((o) => [o.id, S.dining.picks[o.id] || null]), s: state.trip.start, e: state.trip.end, f: f && f.arrives ? f.arrives : "" });
}

async function buildSchedule() {
  const S = state.steps, sig = planSig(), acts = likedActs(), rests = likedRests();
  if (!acts.length && !rests.length) { state.schedule = { sig, status: "done", fallback: false, days: [], unscheduled: [] }; return; }
  const actMap = {}, restMap = {};
  const pa = acts.map((o, i) => { actMap["A" + (i + 1)] = o.id; return { id: "A" + (i + 1), name: o.name, category: o.category, area: o.area, duration: o.duration, cost: o.cost, season: o.season || "" }; });
  const pr = rests.map((o, i) => { restMap["R" + (i + 1)] = o.id; const p = S.dining.picks[o.id] || {}; return { id: "R" + (i + 1), name: o.name, cuisine: o.cuisine, area: o.area, price: o.price, closedDays: o.closedDays || [], lunch: o.lunch || [], dinner: o.dinner || [], fixed: p.date ? { date: p.date, time: p.time || "" } : null }; });
  const f = chosen("flights"), stay = chosen("stay");
  const owner = state;
  state.schedBusy = true; render();
  try {
    const data = await post("/api/schedule", { trip: state.trip, prefs: ranked(), extra: state.prefs.extra, acts: pa, rests: pr, arrival: f && f.live ? f.arrives : "", hotel: stay ? stay.name : "", ...(groupOn() ? { group: groupPayload() } : {}) });
    if (state !== owner) return;
    const r = data.result, map = (it) => ({ ...it, optId: (it.kind === "act" ? actMap : restMap)[it.id] });
    state.schedule = { sig, status: "done", fallback: !!r.fallback, travel: r.travel || [], days: r.days.map((d) => ({ date: d.date, theme: d.theme, items: d.items.map(map).filter((x) => x.optId) })), unscheduled: r.unscheduled.map(map).filter((x) => x.optId) };
    logEvent("plan", `Built day-by-day plan${r.fallback ? " (simple fallback, Claude unavailable)" : " with Claude"}: ${state.schedule.days.map((d, i) => `Day ${i + 1}: ${d.items.length} items`).join("; ")}${state.schedule.unscheduled.length ? `; ${state.schedule.unscheduled.length} unscheduled` : ""}`);
  } catch (e) { if (state !== owner) return; state.schedule = { sig, status: "error", error: `Couldn't build the plan: ${e.message}` }; }
  state.schedBusy = false;
  if (state.stage === "summary") render(); else save();
}

let photoBusy = false;
async function fetchPhotos() {
  if (photoBusy) return;
  const need = [...likedActs(), ...likedRests()].filter((o) => !(photoKey(o) in state.photos));
  if (!need.length) return;
  photoBusy = true;
  try {
    const data = await post("/api/photos", { destination: state.trip.destination, items: need.map((o) => ({ name: o.name })) });
    need.forEach((o, i) => { state.photos[photoKey(o)] = (data.photos || [])[i] || { none: true }; });
    save(); if (state.stage === "summary") render();
  } catch { /* photos are optional; placeholders stay */ }
  photoBusy = false;
}

function prepareSummary() {
  fetchPhotos();
  if (!state.schedule || state.schedule.sig !== planSig()) buildSchedule();
}

function moveItem(kind, optId, target) {
  const sc = state.schedule; let item = null;
  for (const d of sc.days) { const i = d.items.findIndex((x) => x.kind === kind && x.optId === optId); if (i >= 0) { item = d.items.splice(i, 1)[0]; break; } }
  if (!item) { const i = sc.unscheduled.findIndex((x) => x.kind === kind && x.optId === optId); if (i >= 0) item = sc.unscheduled.splice(i, 1)[0]; }
  if (!item) return;
  const o = (kind === "act" ? state.steps.activities : state.steps.dining).options.find((x) => x.id === optId);
  if (target === "unscheduled") sc.unscheduled.push({ ...item, reason: "Moved by you" });
  else {
    const d = sc.days.find((x) => x.date === target); if (!d) return;
    d.items.push({ kind, id: item.id, optId, time: item.time || (kind === "rest" ? "7:00 PM" : "10:00 AM"), note: item.note || "" });
    d.items.sort((a, b) => timeMin(a.time) - timeMin(b.time));
  }
  logEvent("plan", `You moved ${o ? o.name : optId} to ${target === "unscheduled" ? "unscheduled" : `Day ${sc.days.findIndex((x) => x.date === target) + 1}`}`);
  render();
}

/* ---------------- "Book it yourself" checklist ---------------- */

function requestMessage(o, date, time) {
  const t = state.trip;
  return `Hello, I'd like to request a table at ${o.name} for ${t.travelers} ${t.travelers > 1 ? "people" : "person"} on ${date ? fmtDate(date) : "[date]"}${time ? ` at ${time}` : " at [time]"}.\n\nName: [your name]\nPhone: [your phone]\nDietary needs or occasion: [any notes]\n\nCould you confirm whether that works, or tell me which times are open that day? Thank you!`;
}

function bookingHtml() {
  const t = state.trip, flight = chosen("flights"), stay = chosen("stay"), sc = state.schedule;
  const rows = [];
  const row = (key, title, detail, links, extra = "") => rows.push({ key, html: `<div class="book-row"><label class="book-check"><input type="checkbox" data-booked="${esc(key)}" ${state.booked[key] ? "checked" : ""} aria-label="Mark ${esc(title)} as booked"></label>
    <div class="book-body"><b>${esc(title)}</b><p class="meta">${detail}</p>${extra}</div><div class="book-links no-print">${links}</div></div>` });

  if (flight) {
    const label = flight.live ? `${flight.airlines.join(" + ")} ${flight.numbers.join(", ")}` : `${flight.airline} ${flight.route}`;
    row("flight", `Flight: ${label}`, `${esc(fmtDate(t.start))} to ${esc(fmtDate(t.end))} · ${t.travelers} traveler${t.travelers > 1 ? "s" : ""}${flight.live ? ` · about ${money(flight.price)} per person (live price, may change)` : " · price is an estimate"}. Choose your return flight on the booking site.`, verifyLink("flights", flight));
  }
  if (stay) {
    const co = new Date(Date.parse(t.start + "T12:00:00Z") + nights() * 864e5).toISOString().slice(0, 10);
    row("stay", `Stay: ${stay.name}`, `Check in ${esc(fmtDate(t.start))}, check out ${esc(fmtDate(co))} (${nights()} night${nights() > 1 ? "s" : ""}) · ${t.travelers} guest${t.travelers > 1 ? "s" : ""}${stay.live ? ` · about ${money(stay.perNight)} per night (live price, may change)` : ""}. Check the cancellation policy before you pay.`, verifyLink("stay", stay));
  }
  const when = {};
  if (sc && sc.status === "done") sc.days.forEach((d) => d.items.forEach((it) => { if (it.kind === "rest") when[it.optId] = { date: d.date, time: it.time }; }));
  likedRests().slice().sort((a, b) => ((when[a.id] || {}).date || "9").localeCompare((when[b.id] || {}).date || "9")).forEach((o) => {
    const w = when[o.id] || {};
    row(`rest:${o.id}`, `Table: ${o.name}`, `${w.date ? `${esc(fmtDate(w.date))}${w.time ? ` at ${esc(w.time)}` : ""} · ` : ""}${t.travelers} guest${t.travelers > 1 ? "s" : ""} · ${esc(ppMeta(o, "dining"))} for one meal · ${esc(o.reservation || "check")} reservation. Seatings shown are typical, not live availability.`,
      `${verifyLink("dining", o)}<button type="button" class="btn small" data-copy-req="${esc(o.id)}">Copy request message</button>`);
  });
  likedActs().forEach((o) => {
    const w = sc && sc.status === "done" ? sc.days.find((d) => d.items.some((it) => it.kind === "act" && it.optId === o.id)) : null;
    row(`act:${o.id}`, `Activity: ${o.name}`, `${w ? `${esc(fmtDate(w.date))} · ` : ""}${[o.duration, ppMeta(o, "activities")].filter(Boolean).map(esc).join(" · ")}. Check hours and tickets before you go.`,
      `${verifyLink("activities", o)}<span class="sep" aria-hidden="true"> · </span><a class="linkbtn" target="_blank" rel="noreferrer" href="https://www.google.com/search?q=${enc(`${o.name} ${t.destination} tickets hours`)}">Tickets &amp; hours</a>`);
  });
  if (!rows.length) return "";
  const done = rows.filter((r) => state.booked[r.key]).length;
  return `<h3 class="sum-h">Book it yourself</h3>
    <p class="hint">This app doesn't book anything for you. Each link opens the real booking page, where you confirm the final price and pay. Tick each item when you've booked it.</p>
    <p class="meta"><b id="book-progress">${done} of ${rows.length} done</b></p>${rows.map((r) => r.html).join("")}`;
}

/* ---------------- calendar (.ics) and group-chat summary ---------------- */

function costEstimate() {
  const t = state.trip, flight = chosen("flights"), stay = chosen("stay");
  let lo = 0, hi = 0; const parts = [];
  if (flight) { lo += (flight.live ? flight.price : flight.priceLo) * t.travelers; hi += (flight.live ? flight.price : flight.priceHi) * t.travelers; parts.push("flights"); }
  if (stay) { if (stay.live) { const tot = stay.total || stay.perNight * nights(); lo += tot; hi += tot; } else { lo += stay.nightLo * nights(); hi += stay.nightHi * nights(); } parts.push("lodging"); }
  const act = activitiesEstimate(), meals = mealsEstimate();
  if (act) { lo += act; hi += act; parts.push("activities"); }
  if (meals) { lo += meals; hi += meals; parts.push("meals"); }
  return { lo, hi, parts, est: lo === hi ? money(lo) : `${money(lo)}–${money(hi)}` };
}

const checkoutDate = () => new Date(Date.parse(state.trip.start + "T12:00:00Z") + nights() * 864e5).toISOString().slice(0, 10);
const nextDate = (iso) => new Date(Date.parse(iso + "T12:00:00Z") + 864e5).toISOString().slice(0, 10);
const optFor = (it) => (it.kind === "act" ? state.steps.activities : state.steps.dining).options.find((x) => x.id === it.optId);
// Items the traveler can see on a day (never the "Not scheduled" list).
const planDays = () => (state.schedule && state.schedule.status === "done" ? state.schedule.days : []);
const planReady = () => {
  if (state.schedBusy) return false;
  return !!state.schedule || (!likedActs().length && !likedRests().length);
};

function icsEscape(s) { return String(s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n"); }
function icsFold(line) { // RFC 5545: lines at most 75 octets; continuation lines start with one space
  const te = new TextEncoder(); let out = "", cur = "", bytes = 0;
  for (const ch of line) {
    const b = te.encode(ch).length;
    if (bytes + b > 75) { out += cur + "\r\n"; cur = " "; bytes = 1; }
    cur += ch; bytes += b;
  }
  return out + cur;
}
const icsLocal = (date, min) => { // floating local time, no zone
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + min * 60000).toISOString().replace(/[-:]/g, "").slice(0, 15);
};
const icsDay = (iso) => iso.replace(/-/g, "");
const cleanMeal = (t) => String(t || "").replace(/^(Lunch|Dinner)\s+/i, "").trim();
function durationMin(text) { // first number of hours ("2-3 hours" -> 120); default 90
  const m = /(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*\d+(?:\.\d+)?)?\s*(?:h|hr|hrs|hours?)\b/i.exec(String(text || ""));
  const h = m ? parseFloat(m[1]) : 0;
  return h > 0 && h <= 12 ? Math.round(h * 60) : 90;
}
const flightTime = (s) => { const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})/.exec(s || ""); return m ? { date: m[1], min: +m[2] * 60 + +m[3] } : null; };

function buildIcs() {
  const t = state.trip, flight = chosen("flights"), stay = chosen("stay");
  const evs = [];
  const mapLine = (name) => `Map: ${maps(`${name} ${t.destination}`)}`;

  if (stay) evs.push({ summary: `Stay: ${stay.name}`, desc: [`Check in ${fmtDate(t.start)}, check out ${fmtDate(checkoutDate())}.`, "Check the cancellation policy before you pay.", mapLine(stay.name)].join("\n"), date: t.start, endDate: checkoutDate() });

  if (flight && flight.live) {
    const note = "Return flight: choose when you book";
    const label = `${flight.airlines.join(" + ")} ${flight.numbers.join(", ")}`;
    const dep = flightTime(flight.departs), arr = flightTime(flight.arrives);
    const mk = (kind, ft, from, to) => ft && evs.push({ summary: `${kind}: ${label} ${from} → ${to}`, desc: [note, `Times are local to each airport. Confirm on the booking site.`].join("\n"), date: ft.date, min: ft.min, dur: 30 });
    mk("Flight departs", dep, flight.from, flight.to);
    mk("Flight arrives", arr, flight.from, flight.to);
  }

  for (const d of planDays()) for (const it of d.items) {
    const o = optFor(it); if (!o) continue;
    const min = timeMin(cleanMeal(it.time));
    const isAct = it.kind === "act";
    const desc = [it.note || "", isAct ? (o.season || "") : "Typical seating, not live availability: confirm your reservation.", mapLine(o.name)].filter(Boolean).join("\n");
    const ev = { summary: isAct ? o.name : `Dining: ${o.name}`, desc, date: d.date };
    if (min !== 9999) { ev.min = min; ev.dur = isAct ? durationMin(o.duration) : 90; }
    evs.push(ev);
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const run = Date.now().toString(36), rnd = () => Math.random().toString(36).slice(2, 10);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Trip Planner//Prototype//EN", "CALSCALE:GREGORIAN"];
  evs.forEach((e, i) => {
    lines.push("BEGIN:VEVENT", `UID:${run}-${i}-${rnd()}@trip-planner.local`, `DTSTAMP:${stamp}`);
    if (e.min === undefined) lines.push(`DTSTART;VALUE=DATE:${icsDay(e.date)}`, `DTEND;VALUE=DATE:${icsDay(e.endDate || nextDate(e.date))}`);
    else lines.push(`DTSTART:${icsLocal(e.date, e.min)}`, `DTEND:${icsLocal(e.date, e.min + e.dur)}`);
    lines.push(`SUMMARY:${icsEscape(e.summary)}`, `DESCRIPTION:${icsEscape(e.desc)}`, "END:VEVENT");
  });
  lines.push("END:VCALENDAR");
  return { text: lines.map(icsFold).join("\r\n") + "\r\n", count: evs.length };
}

function downloadIcs() {
  if (!planReady()) { alert("Your day-by-day plan is still building. Try again in a moment."); return; }
  const { text, count } = buildIcs();
  downloadFile(`trip-${tripSlug()}.ics`, text, "text/calendar;charset=utf-8");
  logEvent("plan", `Downloaded calendar file with ${count} events`);
}

const tripSlug = () => String(state.trip.destination || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "trip";
function downloadFile(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a"); a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------------- save and load a trip file ---------------- */

const FILE_VERSION = 1;
let fileMsg = ""; // shown above the save/load buttons; cleared when you move to another page

// Everything in the file is what the browser already keeps in localStorage: your trip, ranked
// priorities, the options the server returned, your choices and the decision log. API keys
// live only on the server and are never sent to the page, so they cannot end up here.
function exportTrip() {
  const copy = normalizeState(JSON.parse(JSON.stringify(state))); // also resets any "loading" status
  delete copy.schedBusy; delete copy.formError; delete copy.liveMode;
  return JSON.stringify({ fileVersion: FILE_VERSION, ...copy }, null, 2);
}

function parseTripFile(text) {
  const BAD = "That doesn't look like a saved trip. Choose a .json file made with “Save trip file”.";
  let data;
  try { data = JSON.parse(text); } catch { return { error: BAD }; }
  if (!isObj(data) || !isObj(data.trip) || !isObj(data.steps)) return { error: BAD };
  if (typeof data.fileVersion === "number" && data.fileVersion > FILE_VERSION) return { error: "This trip file was made by a newer version of the planner, so it can't be loaded here." };
  return { state: normalizeState(data) };
}

function fileFail(msg) { fileMsg = msg; render(); }

async function loadTripFile(file) {
  if (!file) return;
  if (file.size > 5e6) return fileFail("That file is too large to be a saved trip.");
  let text;
  try { text = await file.text(); } catch { return fileFail("Couldn't read that file. Try again."); }
  const r = parseTripFile(text);
  if (r.error) return fileFail(r.error);
  if (state.trip.destination.trim() && !confirm("Loading this file replaces your current trip. Continue?")) return;
  const prev = state;
  r.state.liveMode = prev.liveMode; state = r.state; fileMsg = "";
  try { render(); } catch { state = prev; fileFail("That file loaded, but part of it couldn't be displayed, so your current trip was kept."); return; }
  window.scrollTo({ top: 0 });
  resumeStage();
}

const fileBar = () => `${fileMsg ? `<div class="err" role="alert">${esc(fileMsg)}</div>` : ""}
  <div class="btn-row no-print"><button type="button" class="btn small" data-act="save-trip">Save trip file</button><button type="button" class="btn small" data-act="load-trip">Load trip file</button><input type="file" id="trip-file" accept=".json,application/json" hidden aria-label="Choose a saved trip file"></div>`;

function groupSummaryText() {
  const t = state.trip, flight = chosen("flights"), stay = chosen("stay"), c = costEstimate();
  const L = [`Trip to ${t.destination}`, `${fmtDate(t.start)} to ${fmtDate(t.end)} · ${t.travelers} traveler${t.travelers > 1 ? "s" : ""}`, ""];
  const stops = (n) => (n === 0 ? "nonstop" : `${n} stop${n > 1 ? "s" : ""}`);
  if (flight && flight.live) L.push(`Flight: ${flight.airlines.join(" + ")} ${flight.numbers.join(", ")}, ${flight.from} to ${flight.to}, ${stops(flight.stops)}, departs ${fmtWhen(flight.departs)}, about ${money(flight.price)} per person round trip`);
  else if (flight) L.push(`Flight: ${flight.airline}, ${flight.route}, ${stops(flight.stops)}, about ${money(flight.priceLo)}–${money(flight.priceHi)} per person (estimate)`);
  if (stay) L.push(`Stay: ${stay.name}, ${fmtDate(t.start)} to ${fmtDate(checkoutDate())} (${nights()} night${nights() > 1 ? "s" : ""})`);
  planDays().forEach((d, i) => {
    L.push("", `Day ${i + 1}, ${fmtDate(d.date)}${d.theme ? `: ${d.theme}` : ""}`);
    if (!d.items.length) L.push("  Free day");
    d.items.forEach((it) => {
      const o = optFor(it); if (!o) return;
      const time = cleanMeal(it.time), min = timeMin(time);
      const meal = it.kind === "rest" ? (min !== 9999 && min < 16 * 60 ? "Lunch at " : "Dinner at ") : "";
      L.push(min === 9999 ? `  Anytime: ${meal}${o.name}` : `  ${time} ${meal}${o.name}`);
    });
  });
  L.push("", `Estimated cost: ${c.est}${c.parts.length ? ` (${listJoin(c.parts)} for ${t.travelers})` : ""}. ${c.parts.includes("activities") || c.parts.includes("meals") ? "Activities and meals use average prices per person for the items chosen; tips, transport, and other meals not counted." : "Activities and meals not included."} Prices are not quotes.`);
  return L.join("\n");
}

/* "Whose priorities this plan serves": per person, the share of chosen activities and restaurants whose
   "best for" includes them, plus the fit of the chosen flight and stay (high 1, medium 0.5, low 0).
   Only picks that carry valid group data are counted, so a missing rating never counts against anyone. */
function groupServes() {
  const names = groupNames(), SCORE = { high: 1, medium: 0.5, low: 0 };
  const picks = [...likedActs(), ...likedRests()].filter((o) => Array.isArray(o.bestFor) && o.bestFor.some((n) => names.includes(n)));
  const fitOf = (o, n) => (o && isObj(o.fit) && Object.prototype.hasOwnProperty.call(o.fit, n) && FIT_OK.includes(o.fit[n]) ? o.fit[n] : null);
  return names.map((name) => {
    const hits = picks.filter((o) => o.bestFor.includes(name)).length;
    const f = fitOf(chosen("flights"), name), s = fitOf(chosen("stay"), name);
    const den = picks.length + (f ? 1 : 0) + (s ? 1 : 0);
    const num = hits + (f ? SCORE[f] : 0) + (s ? SCORE[s] : 0);
    return { name, picks: picks.length, hits, flight: f, stay: s, pct: den ? Math.round((num / den) * 100) : null };
  });
}
function groupServesHtml() {
  if (!groupOn()) return "";
  const rows = groupServes();
  if (rows.every((r) => r.pct === null)) return "";
  return `<h3 class="sum-h">Whose priorities this plan serves</h3>
    <p class="hint">For each person: the share of your chosen activities and restaurants that suit them, plus how well the flight and stay fit them. It is based on the fit ratings above, not a guarantee.</p>
    ${rows.map((r) => `<div class="serve"><div class="serve-top"><b>${esc(r.name)}</b><span>${r.pct === null ? "No data" : `${r.pct}%`}</span></div>
      <div class="bar" role="progressbar" aria-label="${esc(r.name)}: share of the plan that serves them" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${r.pct ?? 0}"><span style="width:${r.pct ?? 0}%"></span></div>
      <p class="meta">${[r.picks ? `${r.hits} of ${r.picks} picks suit them` : "", r.flight ? `flight fit ${r.flight}` : "", r.stay ? `stay fit ${r.stay}` : ""].filter(Boolean).join(" · ") || "No fit data for this person"}</p></div>`).join("")}`;
}

function viewSummary() {
  const t = state.trip, S = state.steps;
  const flight = S.flights.options.find((o) => o.id === S.flights.choice);
  const stay = S.stay.options.find((o) => o.id === S.stay.choice);
  const acts = S.activities.options.filter((o) => S.activities.liked[o.id] === true);
  const dine = S.dining.options.filter((o) => S.dining.liked[o.id] === true);
  const { parts, est } = costEstimate();
  const liveNote = (flight && flight.live) || (stay && stay.live) ? ` Live prices were fetched ${esc(fmtClock((flight && flight.live ? S.flights.fetchedAt : S.stay.fetchedAt) || ""))}; they change quickly.` : "";

  let h = `<section class="trip-ticket"><div class="tt-main"><h2 class="step-title">Your trip to ${esc(t.destination)}</h2>
    <p class="lead">${esc(fmtDate(t.start))} to ${esc(fmtDate(t.end))} · ${t.travelers} traveler${t.travelers > 1 ? "s" : ""} · priorities: ${esc(ranked().join(", "))}</p></div>
    <div class="tt-stub"><span class="tt-label">Estimated total</span><div class="big">${est}</div><p class="meta">Estimate for ${listJoin(parts) || "nothing selected yet"}, for ${t.travelers} traveler${t.travelers > 1 ? "s" : ""}. ${parts.includes("activities") || parts.includes("meals") ? "Activities and meals use average prices per person for the items you chose; tips, transport, and other meals aren't counted." : "Activities and meals are not included yet."}${liveNote} These are not quotes: confirm every price before booking.</p></div></section>${budgetBar()}`;

  if (flight && flight.live) {
    const r = S.flights.ret;
    h += `<h3 class="sum-h">Flights</h3><div class="sum-item"><b>${esc(flight.airlines.join(" + "))}</b> · ${esc(flight.numbers.join(", "))} · ${esc(flight.from)} → ${esc(flight.to)} · ${flight.stops === 0 ? "Nonstop" : `${flight.stops} stop(s)`}<br>Departs ${esc(fmtWhen(flight.departs))} · ${money(flight.price)} per person round trip (${money(flight.price * t.travelers)} for ${t.travelers})<br><span class="meta">${verifyLink("flights", flight)}</span></div>
      <div class="sum-item"><b>Return options</b> <span class="meta">(pick one when you book; this fare is for the outbound you chose)</span>${!r || r.status === "loading" ? '<div class="meta">Loading return flights…</div>' : r.status === "error" ? `<div class="meta">Couldn't load return flights: ${esc(r.error)}</div>` : r.options.map((x) => `<div>${esc(x.airlines.join(" + "))} ${esc(x.numbers.join(", "))} · departs ${esc(fmtWhen(x.departs))} · ${x.stops === 0 ? "nonstop" : `${x.stops} stop(s)`} · ${esc(fmtDur(x.mins))} · round trip ${money(x.price)}</div>`).join("") || '<div class="meta">None found.</div>'}</div>`;
  } else if (flight) h += `<h3 class="sum-h">Flights</h3><div class="sum-item"><b>${esc(flight.airline)}</b> · ${esc(flight.route)} · ${flight.stops === 0 ? "Nonstop" : `${esc(flight.stops)} stop(s)`} · ${money(flight.priceLo)}–${money(flight.priceHi)} per person<br><span class="meta">${verifyLink("flights", flight)}</span></div>`;
  if (stay) h += `<h3 class="sum-h">Where you're staying</h3><div class="sum-item"><b>${esc(stay.name)}</b> · ${stay.live ? `${money(stay.perNight)} per night · ${money(stay.total || stay.perNight * nights())} total` : `${esc(stay.area)} · ${money(stay.nightLo)}–${money(stay.nightHi)} per night`}<br><span class="meta">${verifyLink("stay", stay)}</span></div>`;
  h += planHtml(acts, dine);
  h += groupServesHtml();

  h += bookingHtml();

  const logText = state.log.map((e) => `[${e.t}] ${e.step.toUpperCase()}: ${e.text}`).join("\n");
  h += `<div class="btn-row no-print"><button type="button" class="btn primary" data-act="print">Print or save as PDF</button><button type="button" class="btn" data-act="download-ics">Download calendar (.ics)</button><button type="button" class="btn" data-act="copy-summary">Copy summary for group chat</button><button type="button" class="btn danger" data-act="reset">Plan a new trip</button></div>${fileBar()}
    <details><summary>Decision log (${state.log.length} entries)</summary><p class="hint">Every option shown, what you chose, and why you rejected things. Select and copy it for your records.</p><textarea class="logbox" readonly data-select>${esc(logText)}</textarea></details>`;
  return h;
}

const VIEWS = { trip: viewTrip, prefs: viewPrefs, summary: viewSummary };
function render() {
  renderNav();
  $("#view").innerHTML = (VIEWS[state.stage] || (() => viewStep(state.stage)))();
  save();
}

/* ---------------- events ---------------- */

function setPath(path, value) {
  const keys = path.split("."); let o = state;
  keys.slice(0, -1).forEach((k) => (o = o[k]));
  o[keys[keys.length - 1]] = value;
}

function initEvents() {
  const view = $("#view");
  view.addEventListener("input", (e) => {
    const b = e.target.closest("[data-bind]"); if (!b || b.type === "checkbox") return;
    setPath(b.dataset.bind, b.type === "number" ? (parseInt(b.value, 10) || 1) : b.value);
    if (b.dataset.bind === "trip.origin" || b.dataset.bind === "trip.destination") state.trip.codes = { origin: "", dest: "" }; // re-resolve airports
    save();
  });
  view.addEventListener("change", (e) => {
    const b = e.target.closest("[data-bind]");
    const bk = e.target.closest("[data-booked]");
    if (bk) {
      state.booked[bk.dataset.booked] = bk.checked; save();
      const all = [...document.querySelectorAll("[data-booked]")], pr = $("#book-progress");
      if (pr) pr.textContent = `${all.filter((x) => x.checked).length} of ${all.length} done`;
      logEvent("booking", `${bk.checked ? "Marked booked" : "Unmarked"}: ${bk.dataset.booked}`);
      return;
    }
    const mv = e.target.closest("[data-move-item]");
    if (mv) { const [kind, id] = mv.dataset.moveItem.split("|"); moveItem(kind, id, mv.value); return; }
    if (b && b.tagName === "SELECT") { setPath(b.dataset.bind, b.value); save(); return; }
    if (b && b.type === "checkbox") { setPath(b.dataset.bind, b.checked); if ("rerender" in b.dataset) render(); else save(); return; }
    const gt = e.target.closest("[data-gtoggle]");
    if (gt) {
      const [pi, i] = gt.dataset.gtoggle.split("|").map(Number), it = activePeople()[pi] && activePeople()[pi].items[i];
      if (it) { it.on = gt.checked; render(); }
      return;
    }
    const t = e.target.closest("[data-toggle]");
    if (t) { state.prefs.items[+t.dataset.toggle].on = t.checked; render(); return; }
    const p = e.target.closest("[data-pick]");
    if (p) {
      const [id, key] = p.dataset.pick.split("|"), s = state.steps.dining;
      s.picks[id] = { ...(s.picks[id] || {}), [key]: p.value };
      const o = s.options.find((x) => x.id === id); logEvent("dining", `${o.name}: ${key} set to ${p.value || "(none)"}`); save();
    }
  });
  view.addEventListener("focusin", (e) => { if (e.target.matches("[data-select]")) e.target.select(); });
  document.addEventListener("change", (e) => {
    const inp = e.target;
    if (!inp || inp.id !== "trip-file") return;
    const file = inp.files && inp.files[0];
    inp.value = ""; // lets you pick the same file again later
    loadTripFile(file);
  });

  document.addEventListener("click", (e) => {
    const g = e.target.closest("[data-go]");
    if (g && !g.disabled) { goto(g.dataset.go); return; }
    const gm = e.target.closest("[data-gmove]");
    if (gm) {
      const [pi, i, d] = gm.dataset.gmove.split("|").map(Number), person = activePeople()[pi], a = person && person.items;
      if (a && a[i + d]) { [a[i], a[i + d]] = [a[i + d], a[i]]; render(); }
      return;
    }
    const mv = e.target.closest("[data-move]");
    if (mv) {
      const [i, d] = mv.dataset.move.split("|").map(Number), a = state.prefs.items;
      if (a[i + d]) { [a[i], a[i + d]] = [a[i + d], a[i]]; render(); } return;
    }
    const cp = e.target.closest("[data-copy-req]");
    if (cp) {
      const o = state.steps.dining.options.find((x) => x.id === cp.dataset.copyReq); if (!o) return;
      const sc = state.schedule, hit = sc && sc.days.map((d) => ({ d, it: d.items.find((i) => i.kind === "rest" && i.optId === o.id) })).find((x) => x.it);
      const text = requestMessage(o, hit ? hit.d.date : "", hit ? hit.it.time : "");
      const ok = () => { cp.textContent = "Copied"; setTimeout(() => (cp.textContent = "Copy request message"), 1800); };
      (navigator.clipboard ? navigator.clipboard.writeText(text).then(ok) : Promise.reject()).catch(() => window.prompt("Copy this message:", text));
      return;
    }
    const ch = e.target.closest("[data-choose]");
    if (ch) { choose(ch.dataset.choose); return; }
    const yn = e.target.closest("[data-yn]");
    if (yn) {
      const [id, v] = yn.dataset.yn.split("|"), step = state.stage, s = state.steps[step], o = s.options.find((x) => x.id === id);
      const val = v === "1"; s.liked[id] = s.liked[id] === val ? undefined : val;
      if (s.liked[id] === undefined) delete s.liked[id]; else logEvent(step, `${val ? "Liked" : "Rejected"}: ${o.name}`);
      render(); return;
    }
    const a = e.target.closest("[data-act]"); if (!a) return;
    const act = a.dataset.act, step = a.dataset.step || state.stage;
    if (act === "trip-next") return tripNext();
    if (act === "prefs-next") {
      const list = (rs) => rs.map((r, i) => `${i + 1}. ${r}`).join(", ") || "none", gp = groupPayload();
      logEvent("prefs", gp
        ? `Each traveler ranked their own priorities: ${gp.map((p) => `${p.name}: ${list(p.ranked)}`).join("; ")}. Group consensus (Borda count): ${list(ranked())}${state.prefs.extra ? `. Notes: ${state.prefs.extra}` : ""}`
        : `Priorities ranked: ${ranked().map((r, i) => `${i + 1}. ${r}`).join(", ")}${state.prefs.extra ? `. Notes: ${state.prefs.extra}` : ""}`);
      return goto(nextStage());
    }
    if (act === "show-no") { state.steps[step].showNo = true; render(); return; }
    if (act === "cancel-no") { state.steps[step].showNo = false; render(); return; }
    if (act === "retry") return fetchStep(step);
    if (act === "recheck-prices") return checkActivityPrices(true);
    if (act === "rebuild-plan") { logEvent("plan", "Rebuilt the day-by-day plan"); return buildSchedule(); }
    if (act === "research") { const s = state.steps[step]; s.choice = null; logEvent(step, `Searched again with settings ${JSON.stringify(s.filters)}${step === "flights" ? ` and airports ${state.trip.codes.origin}→${state.trip.codes.dest}` : ""}`); return fetchStep(step); }
    if (act === "regen") {
      const s = state.steps[step], fb = s.feedback.trim();
      if (!fb) { s.error = "Tell me what's wrong first, so the new options are actually different."; render(); return; }
      logEvent(step, `Rejected options. Feedback: "${fb}"`); return fetchStep(step, fb);
    }
    if (act === "multi-next") { const s = state.steps[step]; logEvent(step, `Approved ${s.options.filter((o) => s.liked[o.id] === true).length} of ${s.options.length}`); return goto(nextStage()); }
    if (act === "restart-step") { if (confirm("Throw away this step's options and start over?")) { state.steps[step] = emptyStep(); logEvent(step, "Started step over"); fetchStep(step); } return; }
    if (act === "print") return window.print();
    if (act === "save-trip") { downloadFile(`trip-${tripSlug()}.json`, exportTrip(), "application/json"); return; }
    if (act === "load-trip") { const inp = $("#trip-file"); if (inp) inp.click(); return; }
    if (act === "download-ics") return downloadIcs();
    if (act === "copy-summary") {
      if (!planReady()) { alert("Your day-by-day plan is still building. Try again in a moment."); return; }
      const text = groupSummaryText(), label = a.textContent;
      const ok = () => { a.textContent = "Copied"; setTimeout(() => (a.textContent = label), 1800); };
      (navigator.clipboard ? navigator.clipboard.writeText(text).then(ok) : Promise.reject()).catch(() => window.prompt("Copy this summary:", text));
      return;
    }
    if (act === "reset") {
      if (!confirm("Start over? This erases your current trip, all of your choices, and the decision log. This can't be undone.")) return;
      const live = state.liveMode; // comes from /api/health, not from the trip, so it survives a reset (fresh() would set it to false)
      state = fresh(); state.liveMode = live; fileMsg = "";
      render(); window.scrollTo({ top: 0 });
    }
  });
}

function choose(id) {
  const step = state.stage, s = state.steps[step], o = s.options.find((x) => x.id === id);
  s.choice = id;
  if (step === "flights" && o.live && o.token) fetchReturn(o);
  logEvent(step, o.rec ? `Approved the recommendation: ${optName(step, o)}` : `Chose ${optName(step, o)} instead of the recommended ${optName(step, s.options[0])}`);
  goto(nextStage());
}

async function fetchReturn(o) {
  const s = state.steps.flights, owner = state; s.ret = { status: "loading", options: [] };
  try {
    const data = await post("/api/flight-return", { trip: state.trip, codes: state.trip.codes, token: o.token });
    if (state !== owner) return;
    s.ret = { status: "done", options: data.result.options || [], fetchedAt: data.fetchedAt };
    logEvent("flights", `Fetched ${s.ret.options.length} return options for ${optName("flights", o)}`);
  } catch (e) { if (state !== owner) return; s.ret = { status: "error", options: [], error: e.message }; }
  save(); if (state.stage === "summary") render();
}

function tripNext() {
  const t = state.trip; let msg = "";
  if (!t.destination.trim()) msg = "Enter where you want to go.";
  else if (!t.start || !t.end) msg = "Pick your first and last day.";
  else if (t.end < t.start) msg = "The last day can't be before the first day.";
  else if (Date.parse(t.end) - Date.parse(t.start) > 14 * 86400000) msg = "This prototype supports trips up to 15 days.";
  else if (!t.noFlights && !t.origin.trim()) msg = 'Enter where you\'re flying from, or check "I don\'t need flights".';
  if (msg) { state.formError = msg; render(); return; }
  logEvent("trip", `${t.destination}, ${t.start} to ${t.end}, ${t.travelers} traveler(s)${t.budget ? `, budget $${t.budget}` : ""}`);
  goto("prefs");
}

document.addEventListener("error", (e) => {
  const img = e.target;
  if (!img || img.tagName !== "IMG" || !img.classList.contains("thumb")) return;
  const ph = document.createElement("div");
  ph.className = "thumb ph"; ph.setAttribute("aria-hidden", "true"); ph.textContent = initial(img.alt);
  if (img.nextElementSibling && img.nextElementSibling.classList.contains("credit")) img.nextElementSibling.remove();
  img.replaceWith(ph);
}, true);

function resumeStage() { // pick up where a restored or loaded trip left off
  if (state.stage === "summary") prepareSummary();
  if (STEP_IDS.includes(state.stage) && state.steps[state.stage].status === "idle") fetchStep(state.stage);
  if (state.stage === "activities" && state.steps.activities.status === "review") checkActivityPrices();
}

async function boot() {
  initEvents(); render();
  resumeStage();
  try {
    const h = await (await fetch("/api/health")).json(), b = $("#banner");
    state.liveMode = !!h.live;
    if (h.mock) { b.hidden = false; b.textContent = "Mock mode: options are sample placeholders, not real recommendations. Start the server without --mock to use Claude."; }
    else if (!h.hasKey) { b.hidden = false; b.textContent = "No API key found on the server. Add ANTHROPIC_API_KEY to your .env file and restart."; }
    else if (!h.live) { b.hidden = false; b.textContent = "No SERPAPI_KEY set: flight and hotel prices are AI estimates, not live. Add a SerpApi key to .env for live prices."; }
    render();
  } catch { /* server unreachable; errors will show when a step loads */ }
}
boot();
