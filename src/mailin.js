// Email in: forward a booking confirmation to Satchel's address and it lands on the right trip.
// Cloudflare Email Routing hands the mail to this Worker (email handler). Only mail from
// someone who can plan trips in Satchel is taken, and only when the sender's domain passed
// SPF or DKIM checks (so a forged From can't add bookings).
//
// Most airlines, hotels, booking sites and restaurants put schema.org booking data
// (JSON-LD) in their confirmation emails, the same data Gmail uses for its trip cards.
// Each booking becomes a stop on the trip whose dates cover it (a day either side counts).
// Anything without that data, or with no matching trip, goes to the bookings inbox
// (Trips page) to file by hand. The inbox keeps the last 30 emails per household.
import PostalMime from 'postal-mime';
import { loadUser, roleIn } from './roles.js';
import { householdIds, body, pickHousehold } from './util.js';
import { json, error } from './lib/http.js';
import { insertStop } from './trips.js';
import { tripTasks } from './triptasks.js';
import { newId, parseJSON } from './db.js';

const RANK = { viewer: 0, cook: 1, editor: 2, owner: 3 };
const KEEP = 30;

// --- schema.org reservations -> stops ---------------------------------------------------
const str = (v) => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'object' ? (v.name || v['@id'] || '') : String(v)).trim();
const addr = (v) => {
  if (!v) return '';
  if (typeof v === 'string') return v.trim();
  return [v.streetAddress, v.addressLocality, v.addressRegion, v.postalCode, str(v.addressCountry)].filter(Boolean).join(', ');
};
const place = (v) => {
  if (!v) return undefined;
  if (typeof v === 'string') return { name: v };
  const p = { name: str(v.name) || str(v.iataCode), address: addr(v.address) };
  const g = v.geo || {};
  if (g.latitude != null && g.longitude != null) { p.lat = Number(g.latitude); p.lng = Number(g.longitude); }
  return p.name || p.address ? p : undefined;
};
// "2027-01-05T18:30:00+11:00" -> { day: '2027-01-05', time: '18:30' } in the time written
// (the local time at that place), not converted.
export function when(v) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/.exec(String(v || ''));
  return m ? { day: m[1], time: m[2] || null } : { day: null, time: null };
}
const types = (x) => [].concat(x['@type'] || []).map(String);

// One JSON-LD object -> a stop body for insertStop, or null.
export function stopFrom(r) {
  const t = types(r);
  const ref = str(r.reservationNumber || r.confirmationNumber);
  const f = r.reservationFor || {};
  const tick = r.reservedTicket ? [str(r.reservedTicket.ticketedSeat && r.reservedTicket.ticketedSeat.seatNumber) && `Seat ${str(r.reservedTicket.ticketedSeat.seatNumber)}`].filter(Boolean) : [];
  if (t.includes('FlightReservation')) {
    const air = f.airline || {};
    const no = `${str(air.iataCode)}${str(f.flightNumber)}`.replace(/\s+/g, '') || str(f.flightNumber);
    const from = f.departureAirport || {}; const to = f.arrivalAirport || {};
    const a = when(f.departureTime); const b = when(f.arrivalTime);
    const route = [str(from.iataCode) || str(from.name), str(to.iataCode) || str(to.name)].filter(Boolean).join(' → ');
    return { kind: 'flight', title: [no, route].filter(Boolean).join(' ') || 'Flight', day: a.day, time: a.time, endDay: b.day, endTime: b.time, place: place(from), dest: place(to), ref, notes: [str(air.name), ...tick, r.underName && `For ${str(r.underName)}`].filter(Boolean).join('\n') };
  }
  if (t.includes('TrainReservation') || t.includes('BusReservation') || t.includes('BoatReservation')) {
    const from = f.departureStation || f.departureBusStop || f.departureBoatTerminal; const to = f.arrivalStation || f.arrivalBusStop || f.arrivalBoatTerminal;
    const a = when(f.departureTime); const b = when(f.arrivalTime);
    const line = str(f.trainName) || str(f.trainNumber) || str(f.busName) || str(f.busNumber) || str(f.name);
    const route = [str(from), str(to)].filter(Boolean).join(' → ');
    return { kind: t.includes('TrainReservation') ? 'train' : 'transit', title: [line, route].filter(Boolean).join(' ') || 'Train', day: a.day, time: a.time, endDay: b.day, endTime: b.time, place: place(from), dest: place(to), ref, notes: [str(f.provider), ...tick].filter(Boolean).join('\n') };
  }
  if (t.includes('LodgingReservation')) {
    const a = when(r.checkinTime || r.checkinDate); const b = when(r.checkoutTime || r.checkoutDate);
    return { kind: 'stay', title: str(f.name) || 'Stay', day: a.day, time: a.time, endDay: b.day, endTime: b.time, place: place(f), ref, notes: [str(f.telephone)].filter(Boolean).join('\n') };
  }
  if (t.includes('RentalCarReservation')) {
    const a = when(r.pickupTime); const b = when(r.dropoffTime);
    return { kind: 'car', title: `Car: ${str(r.provider) || str(f.brand) || str(f.name) || 'rental'}`, day: a.day, time: a.time, endDay: b.day, endTime: b.time, place: place(r.pickupLocation), dest: place(r.dropoffLocation), ref };
  }
  if (t.includes('FoodEstablishmentReservation')) {
    const a = when(r.startTime || r.startDate);
    return { kind: 'food', title: str(f.name) || 'Table booking', day: a.day, time: a.time, place: place(f), ref, notes: r.partySize ? `Table for ${str(r.partySize)}` : '' };
  }
  if (t.includes('EventReservation') || t.includes('Reservation')) {
    const a = when(f.startDate || r.startTime || r.startDate);
    const b = when(f.endDate);
    return { kind: 'activity', title: str(f.name) || 'Booking', day: a.day, time: a.time, endDay: b.day, endTime: b.time, place: place(f.location || f), ref, notes: tick.join('\n') };
  }
  return null;
}

// HTML -> every reservation in its JSON-LD blocks (arrays and @graph included).
export function reservations(html) {
  const out = [];
  const re = /<script[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html || ''))) {
    let data;
    try { data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim()); } catch { continue; }
    const walk = (x) => {
      if (Array.isArray(x)) return x.forEach(walk);
      if (!x || typeof x !== 'object') return;
      if (x['@graph']) walk(x['@graph']);
      if (types(x).some((y) => /Reservation$/.test(y))) out.push(x);
    };
    walk(data);
  }
  return out;
}

// --- who sent it ---------------------------------------------------------------------------
// Email Routing adds Authentication-Results. Accept the sender when SPF passed for their
// domain, or DKIM passed with their domain (header.d / header.i).
export function senderVerified(results, from) {
  const domain = String(from || '').split('@')[1]?.toLowerCase();
  if (!domain || !results) return false;
  const r = String(results).toLowerCase();
  const dkim = [...r.matchAll(/dkim=pass[^;]*?header\.(?:d|i)=@?([a-z0-9.-]+)/g)].map((x) => x[1]);
  if (dkim.some((d) => d === domain || domain.endsWith(`.${d}`))) return true;
  const spf = /spf=pass[^;]*?smtp\.mailfrom=(?:[^@;\s]*@)?([a-z0-9.-]+)/.exec(r);
  if (spf && (spf[1] === domain || spf[1].endsWith(`.${domain}`))) return true;
  const dmarc = /dmarc=pass[^;]*?header\.from=([a-z0-9.-]+)/.exec(r);
  return !!dmarc && dmarc[1] === domain;
}

// The first Authentication-Results or ARC-Authentication-Results header in the raw message.
// Cloudflare Email Routing adds its own (either kind) at the TOP, so one lower down could have been written by the sender (and
// headers.get() would join them all). Same rule as Paws parcels mail.
export function topAuthResults(raw) {
  const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw.slice(0, 65536));
  const i = text.search(/\r?\n\r?\n/);
  const head = (i < 0 ? text : text.slice(0, i)).replace(/\r?\n[ \t]+/g, ' ');
  const line = head.split(/\r?\n/).find((l) => /^(arc-)?authentication-results:/i.test(l));
  return line ? line.replace(/^(arc-)?authentication-results:\s*/i, '') : '';
}

// --- inbox (meta table, one JSON list per household) -------------------------------------
export async function inboxOf(env, household) {
  const row = await env.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(`inbox:${household}`).first();
  return parseJSON(row && row.value, []);
}
export async function saveInbox(env, household, list) {
  await env.DB.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(`inbox:${household}`, JSON.stringify(list.slice(0, KEEP))).run();
}

// The trip (in households where the sender can plan) whose dates cover the day, ±1 day.
async function tripForDay(env, households, day) {
  if (!day || !households.length) return null;
  const q = households.map(() => '?').join(',');
  return env.DB.prepare(`SELECT id, household, name FROM trips WHERE household IN (${q}) AND start_day IS NOT NULL
    AND date(start_day, '-1 day') <= ? AND date(COALESCE(end_day, start_day), '+1 day') >= ? ORDER BY start_day DESC LIMIT 1`).bind(...households, day, day).first();
}

// -> { ok, added: [{trip, stop}], inbox: n } or { ok: false, reason }
export async function takeEmail(env, { from, raw, results }) {
  const email = String(from || '').toLowerCase().trim();
  if (!senderVerified(results, email)) return { ok: false, reason: 'unverified' };
  let user;
  try { user = await loadUser(env, email); } catch { return { ok: false, reason: 'collar' }; }
  if (!user) return { ok: false, reason: 'not_invited' };
  const households = (await householdIds(env)).filter((h) => (RANK[roleIn(user, h)] ?? -1) >= RANK.cook);
  if (!households.length) return { ok: false, reason: 'not_allowed' };
  const mail = await PostalMime.parse(raw);
  const found = reservations(mail.html || '').map(stopFrom).filter((s) => s && s.title);
  // The same booking can appear twice (summary + per-passenger); keep one per kind/ref/day.
  const seen = new Set();
  const stops = found.filter((s) => { const k = `${s.kind}|${s.ref}|${s.day}|${s.title}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const added = [];
  const left = [];
  for (const s of stops) {
    const trip = await tripForDay(env, households, s.day);
    if (!trip) { left.push(s); continue; }
    if (s.ref) {
      const dup = await env.DB.prepare('SELECT id FROM trip_stops WHERE trip = ? AND ref = ? AND kind = ? AND COALESCE(day, \'\') = ?').bind(trip.id, s.ref, s.kind, s.day || '').first();
      if (dup) { added.push({ trip: trip.id, stop: dup.id, existing: true }); continue; }
    }
    const stop = await insertStop(env, trip.id, s, email);
    added.push({ trip: trip.id, name: trip.name, stop: stop.id });
  }
  for (const t of new Set(added.filter((a) => !a.existing).map((a) => a.trip))) await tripTasks(env, user, t).catch(() => 0);
  let inbox = 0;
  if (left.length || !stops.length) {
    const household = households.includes(user.prefs && user.prefs.household) ? user.prefs.household : households[0];
    const list = await inboxOf(env, household);
    const text = String(mail.text || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
    list.unshift({ id: newId(), at: Date.now(), from: email, subject: String(mail.subject || '(no subject)').slice(0, 200), text, stops: left });
    await saveInbox(env, household, list);
    inbox = 1;
  }
  return { ok: true, added, inbox };
}

export async function handleEmail(message, env) {
  const raw = await new Response(message.raw).arrayBuffer();
  if (raw.byteLength > 5 * 1024 * 1024) { message.setReject('That email is too big for Satchel (5 MB)'); return; }
  const r = await takeEmail(env, { from: message.from, raw, results: topAuthResults(raw) });
  if (!r.ok) message.setReject(r.reason === 'unverified' ? 'Satchel could not check who sent this' : 'Satchel only takes bookings from people who plan trips in it');
}

// Routes for the bookings inbox (Trips page).
export const inboxRoutes = {
  'GET /api/v1/inbox': async (req, env, ctx, p, url) => {
    const household = await pickHousehold(env, ctx, url.searchParams.get('household'), 'cook');
    if (!household) return json({ household: null, items: [] });
    return json({ household, items: await inboxOf(env, household), address: env.INBOX_ADDRESS || '' });
  },
  // { household, trip, stops: [index...] } files the email's bookings (or a note) on a trip.
  'POST /api/v1/inbox/:id/file': async (req, env, ctx, { id }) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'cook');
    if (!household) return error(403, 'not_allowed', 'You need to be a cook in this household');
    const trip = await env.DB.prepare('SELECT id FROM trips WHERE id = ? AND household = ?').bind(String(b.trip || ''), household).first();
    if (!trip) return error(404, 'no_trip', 'No such trip');
    const list = await inboxOf(env, household);
    const item = list.find((x) => x.id === id);
    if (!item) return error(404, 'gone', 'Already filed');
    const stops = item.stops && item.stops.length ? item.stops : [{ kind: 'note', title: item.subject, notes: item.text }];
    for (const s of stops) await insertStop(env, trip.id, s, ctx.user.email);
    await saveInbox(env, household, list.filter((x) => x.id !== id));
    return json({ filed: stops.length });
  },
  'DELETE /api/v1/inbox/:id': async (req, env, ctx, { id }, url) => {
    const household = await pickHousehold(env, ctx, url.searchParams.get('household'), 'cook');
    if (!household) return error(403, 'not_allowed', 'Not allowed');
    await saveInbox(env, household, (await inboxOf(env, household)).filter((x) => x.id !== id));
    return json({ ok: true });
  },
};
