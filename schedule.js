/* Day-by-day scheduling. Claude proposes which day and time each chosen item goes on;
   this module validates every answer so Claude can only place items the traveler chose,
   cannot move a restaurant the traveler already booked a slot for, and cannot put a
   restaurant on a day it is closed. */

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dow = (iso) => DOW[new Date(iso + "T12:00:00Z").getUTCDay()];

function dateList(start, end) {
  const out = [];
  let t = Date.parse(start + "T12:00:00Z");
  const e = Date.parse(end + "T12:00:00Z");
  for (let i = 0; i < 15 && t <= e; i++, t += 86400000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

function toMin(s) {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i.exec(String(s || "").trim());
  if (!m) return null;
  let h = (+m[1]) % 12;
  if (/pm/i.test(m[3])) h += 12;
  return h * 60 + (+m[2] || 0);
}
const cleanTime = (t) => String(t || "").replace(/^(Lunch|Dinner)\s+/i, "").trim();
const firstTime = (r) => (r.dinner && r.dinner[0]) || (r.lunch && r.lunch[0]) || "7:00 PM";
const isClosed = (r, date) => (r.closedDays || []).some((c) => String(c).slice(0, 3).toLowerCase() === dow(date).toLowerCase());

function buildSchedulePrompt({ context, dates, arrival, hotel, acts, rests }) {
  const actLines = acts.map((a) => [a.id, a.name, a.category, a.area, a.duration, a.cost, a.season ? `note: ${a.season}` : ""].filter(Boolean).join(" | "));
  const restLines = rests.map((r) => [
    r.id, r.name, r.cuisine, r.area, r.price,
    r.closedDays.length ? `closed: ${r.closedDays.join(",")}` : "open daily",
    r.lunch.length ? `lunch: ${r.lunch.join(", ")}` : "", r.dinner.length ? `dinner: ${r.dinner.join(", ")}` : "",
    r.fixed ? `USER-FIXED: ${r.fixed.date} ${cleanTime(r.fixed.time)}` : "",
  ].filter(Boolean).join(" | "));
  return [
    context,
    `Build a day-by-day itinerary from ONLY the items below. Trip dates: ${dates.map((d) => `${d} (${dow(d)})`).join(", ")}.`,
    hotel ? `They are staying at: ${hotel}.` : "",
    arrival ? `They land at ${arrival} on the first day, so nothing before about two hours after landing.` : "",
    `The last day is a travel day (departure time unknown): keep it light and finish by early afternoon.`,
    "RULES:",
    "1) Use only the ids given. Never invent places. Each id at most once. If something truly cannot fit, list it under unscheduled with a short reason.",
    "2) Restaurants marked USER-FIXED must go on exactly that date and time.",
    "3) Other restaurants must go on a day they are open, at one of their listed times.",
    "4) Group items in the same area on the same day to cut travel. At most 3 activities and 2 meals per day. Do not overlap items (use each activity's duration).",
    "5) For each activity pick a sensible start time (for example wine tastings in the daytime, sunset activities in the evening) and write a short note (max 15 words) on why it sits there.",
    "6) Give each day a short theme.",
    '7) Also return "travel": realistic one-way driving or transit minutes between every pair of DIFFERENT areas used below, one entry per pair. Estimate honestly for this destination; do not guess low.',
    "ACTIVITIES:", ...actLines, "RESTAURANTS:", ...restLines,
    'Return ONLY valid JSON: {"days":[{"date":"YYYY-MM-DD","theme":"","items":[{"id":"A1","time":"9:30 AM","note":""}]}],"unscheduled":[{"id":"A5","reason":""}],"travel":[{"from":"Downtown","to":"Waterfront","min":20}]}',
  ].filter(Boolean).join("\n");
}

function validateSchedule({ dates, acts, rests, raw }) {
  const A = new Map(acts.map((a) => [a.id, a])), R = new Map(rests.map((r) => [r.id, r]));
  const days = new Map(dates.map((d) => [d, { date: d, theme: "", items: [] }]));
  const used = new Set(), unscheduled = [];
  const place = (kind, id, date, time, note) => { days.get(date).items.push({ kind, id, time, note: String(note || "").slice(0, 120) }); used.add(id); };

  // 1. restaurants the traveler already gave a day and time are always honored
  for (const r of rests) if (r.fixed && days.has(r.fixed.date)) place("rest", r.id, r.fixed.date, cleanTime(r.fixed.time) || firstTime(r), "Your reservation pick");

  // 2. Claude's placements, validated
  for (const d of Array.isArray(raw?.days) ? raw.days : []) {
    if (!days.has(d?.date)) continue;
    if (d.theme) days.get(d.date).theme = String(d.theme).slice(0, 80);
    for (const it of Array.isArray(d.items) ? d.items : []) {
      const id = String(it?.id);
      if (used.has(id)) continue;
      if (A.has(id)) place("act", id, d.date, String(it.time || "").slice(0, 12), it.note);
      else if (R.has(id)) {
        const r = R.get(id);
        if (isClosed(r, d.date)) { unscheduled.push({ kind: "rest", id, reason: `Closed on ${dow(d.date)}s` }); used.add(id); continue; }
        const t = [...r.lunch, ...r.dinner].find((x) => x.toLowerCase() === String(it.time || "").toLowerCase()) || firstTime(r);
        place("rest", id, d.date, t, it.note);
      }
    }
  }

  // 3. anything left over
  const reasons = new Map((Array.isArray(raw?.unscheduled) ? raw.unscheduled : []).map((u) => [String(u?.id), String(u?.reason || "").slice(0, 120)]));
  for (const a of acts) if (!used.has(a.id)) unscheduled.push({ kind: "act", id: a.id, reason: reasons.get(a.id) || "Didn't fit in the schedule" });
  for (const r of rests) if (!used.has(r.id)) unscheduled.push({ kind: "rest", id: r.id, reason: reasons.get(r.id) || "Didn't fit in the schedule" });

  for (const d of days.values()) d.items.sort((a, b) => (toMin(a.time) ?? 9999) - (toMin(b.time) ?? 9999));
  return { days: [...days.values()], unscheduled, travel: cleanTravel(raw?.travel) };
}

// Area-to-area travel minutes estimated by Claude. Only sane numbers survive; the client
// uses rough defaults for any pair that is missing (and always for the fallback plan).
function cleanTravel(list) {
  const out = [];
  for (const t of Array.isArray(list) ? list.slice(0, 60) : []) {
    const min = Math.round(Number(t?.min));
    const from = String(t?.from || "").slice(0, 60), to = String(t?.to || "").slice(0, 60);
    if (from && to && Number.isFinite(min) && min >= 0 && min <= 240) out.push({ from, to, min });
  }
  return out;
}

// Deterministic fallback when Claude is unavailable or returns something unusable.
function simpleSchedule({ dates, acts, rests }) {
  const n = dates.length;
  const cap = dates.map((_, i) => (n === 1 ? 2 : i === 0 || i === n - 1 ? 1 : 2));
  const slots = (i) => (cap[i] === 2 ? ["9:30 AM", "2:00 PM"] : i === 0 && n > 1 ? ["3:00 PM"] : ["10:00 AM"]);
  const ordered = [...acts].sort((a, b) => String(a.area).localeCompare(String(b.area)));
  const raw = { days: dates.map((date) => ({ date, items: [] })) };
  let k = 0;
  for (let i = 0; i < n; i++) slots(i).forEach((time) => { if (k < ordered.length && raw.days[i].items.length < cap[i]) raw.days[i].items.push({ id: ordered[k++].id, time, note: "" }); });
  let turn = 0;
  for (const r of rests) {
    if (r.fixed) continue;
    for (let j = 0; j < n; j++) {
      const d = dates[(turn + j) % n];
      if (!isClosed(r, d)) { raw.days[(turn + j) % n].items.push({ id: r.id, time: firstTime(r), note: "" }); turn = (turn + j + 1) % n; break; }
    }
  }
  return { ...validateSchedule({ dates, acts, rests, raw }), fallback: true };
}

module.exports = { dateList, buildSchedulePrompt, validateSchedule, simpleSchedule, toMin, cleanTime, dow };
