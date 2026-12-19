// Flights in a trip's plan and the Flight log, kept in step (review 19 Dec 2026).
//
//   plan -> log   A flight booking (trip_stops kind 'flight', typed in or emailed in) adds or
//                 updates a flight in the log (flights.stop = the booking). The booking's
//                 flight number, airports, day and times are copied over; what only the log
//                 has (passengers, seats, track, gate...) is left alone.
//   log -> plan   A flight typed into the log whose day falls in a trip adds a booking to that
//                 trip's plan; changing the flight's number, airports or times updates it.
//   deletes       Deleting a booking deletes its flight if the flight is still ahead and only
//                 came from the plan; a past flight just loses the link. Deleting a flight in
//                 the log only unlinks the booking (it may hold tickets and files).
//
// Airports are found by code in public/assets/airports.v1.json (read through the ASSETS
// binding and searched as text, so the 700 KB list is never parsed), or, failing that, from
// the flight number (adsbdb, or AeroDataBox when its key is set).

import { newId, parseJSON } from './db.js';
import { cleanFlight, airportOf, lookupFlight, FLIGHT_COLS, insertFlight } from './flights.js';
import { zonedIso, localAt } from '../public/assets/flightcommon.js';

let airportText = null;
export function resetAirports() { airportText = null; }

const esc = (s) => s.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
export async function airportByCode(env, code) {
  const c = String(code || '').toUpperCase();
  if (!/^[A-Z0-9]{3,4}$/.test(c) || !env.ASSETS) return null;
  if (!airportText) {
    airportText = env.ASSETS.fetch(new Request('https://satchel.internal/assets/airports.v1.json'))
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`airports ${r.status}`))))
      .catch((e) => { airportText = null; throw e; });
  }
  const t = await airportText.catch(() => null);
  if (!t) return null;
  const str = '"((?:[^"\\\\]|\\\\.)*)"';
  const head = c.length === 3 ? `"([A-Z0-9]{0,4})","(${c})"` : `"(${c})","([A-Z]{0,3})"`;
  const m = new RegExp(`\\[${head},${str},${str},"([A-Z]{0,2})",(-?[\\d.]+),(-?[\\d.]+),"([^"]*)"\\]`).exec(t);
  if (!m) return null;
  return airportOf({ icao: m[1], iata: m[2], name: esc(m[3]), city: esc(m[4]), country: m[5], lat: Number(m[6]), lng: Number(m[7]), tz: m[8] });
}

// "QF401 MEL → SYD" -> { flightNo: 'QF401', from: 'MEL', to: 'SYD' }. Codes also come from the
// booking's places ("Melbourne (MEL)", or just "MEL").
const NO_RE = /\b([A-Z]{2}|[A-Z]\d|\d[A-Z])\s?(\d{1,4}[A-Z]?)\b/;
const ROUTE_RE = /\b([A-Z]{3})\b\s*(?:→|->|–|—|-|to|>)\s*\b([A-Z]{3})\b/i;
const codeIn = (p) => {
  const n = String((p && p.name) || '').trim();
  if (/^[A-Z]{3}$/.test(n)) return n;
  const m = /\(([A-Z]{3})\)/.exec(n);
  return m ? m[1] : '';
};
export function readFlightStop(stop) {
  const title = String(stop.title || '');
  const no = NO_RE.exec(title.toUpperCase());
  const route = ROUTE_RE.exec(title);
  const place = typeof stop.place === 'string' ? parseJSON(stop.place, {}) : stop.place || {};
  const dest = typeof stop.dest === 'string' ? parseJSON(stop.dest, {}) : stop.dest || {};
  return {
    flightNo: no ? `${no[1]}${no[2]}` : '',
    from: (route && route[1].toUpperCase()) || codeIn(place),
    to: (route && route[2].toUpperCase()) || codeIn(dest),
  };
}

// trip_stops row (or cleanStop output with id and trip) -> the flight log body, or null.
export async function flightFromStop(env, stop) {
  const r = readFlightStop(stop);
  const day = stop.day;
  if (!day) return null;
  let from = r.from ? await airportByCode(env, r.from) : null;
  let to = r.to ? await airportByCode(env, r.to) : null;
  let found = null;
  if ((!from || !to) && r.flightNo) {
    try {
      const m = ((await lookupFlight(env, r.flightNo, day)).matches || [])[0];
      if (m) { found = m; from = from || airportOf(m.from); to = to || airportOf(m.to); }
    } catch { /* lookups are best effort */ }
  }
  if (!from || !to) return null;
  const departs = stop.time ? zonedIso(day, stop.time, from.tz) : null;
  const endTime = stop.end_time ?? stop.endTime;
  const endDay = stop.end_day ?? stop.endDay ?? day;
  const arrives = endTime ? zonedIso(endDay, endTime, to.tz) : null;
  return {
    day, from, to, flightNo: r.flightNo, pnr: stop.ref || '', trip: stop.trip,
    departs, arrives: arrives && departs && arrives <= departs ? null : arrives,
    depSched: departs, arrSched: arrives && departs && arrives <= departs ? null : arrives,
    ...(found ? { airline: found.airline || '', airlineCode: found.airlineCode || '' } : {}),
  };
}

// plan -> log. Called after a flight booking is added or changed.
export async function syncStopToLog(env, household, user, stop) {
  if (!stop || stop.kind !== 'flight') return null;
  if (!household) household = ((await env.DB.prepare('SELECT household FROM trips WHERE id = ?').bind(stop.trip).first()) || {}).household;
  if (!household) return null;
  const b = await flightFromStop(env, stop);
  const cur = await env.DB.prepare('SELECT * FROM flights WHERE stop = ?').bind(stop.id).first();
  if (!b) return null;
  if (cur) {
    // Only what the booking knows; a booking without times leaves the log's times alone.
    const patch = { day: b.day, from: b.from, to: b.to, trip: b.trip };
    if (b.flightNo) patch.flightNo = b.flightNo;
    if (b.pnr) patch.pnr = b.pnr;
    if (b.departs) { patch.departs = b.departs; patch.depSched = b.depSched; }
    if (b.arrives) { patch.arrives = b.arrives; patch.arrSched = b.arrSched; }
    const f = cleanFlight(patch, cur, null);
    await env.DB.prepare(`UPDATE flights SET ${FLIGHT_COLS.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .bind(...FLIGHT_COLS.map((c) => f[c] ?? null), Date.now(), cur.id).run();
    return cur.id;
  }
  const f = cleanFlight(b, {}, null);
  const id = await insertFlight(env, household, user, f, 'trip', `stop:${stop.id}`);
  if (id) await env.DB.prepare('UPDATE flights SET stop = ? WHERE id = ?').bind(stop.id, id).run();
  return id;
}

// A booking is being deleted.
export async function stopDeleted(env, stopId, today = new Date().toISOString().slice(0, 10)) {
  const f = await env.DB.prepare('SELECT id, day, source, track FROM flights WHERE stop = ?').bind(stopId).first();
  if (!f) return;
  if (f.source === 'trip' && f.day >= today && !f.track) await env.DB.prepare('DELETE FROM flights WHERE id = ?').bind(f.id).run();
  else await env.DB.prepare('UPDATE flights SET stop = NULL WHERE id = ?').bind(f.id).run();
}

// log -> plan. Called after a flight is added or changed in the log.
const STOP_COLS = 'id, trip, day, time, end_day, end_time, kind, title, place, dest, ref, notes, files, position, created_at, updated_at';
export async function syncLogToStop(env, flightId) {
  const f = await env.DB.prepare('SELECT * FROM flights WHERE id = ?').bind(flightId).first();
  if (!f || f.precision !== 'day') return null;
  let tripId = f.trip;
  if (f.stop) {
    const s = await env.DB.prepare('SELECT trip FROM trip_stops WHERE id = ?').bind(f.stop).first();
    if (!s) { await env.DB.prepare('UPDATE flights SET stop = NULL WHERE id = ?').bind(f.id).run(); return null; }
    tripId = s.trip;
  } else if (!tripId) {
    const t = await env.DB.prepare(`SELECT id FROM trips WHERE household = ? AND start_day IS NOT NULL
      AND date(start_day, '-1 day') <= ? AND date(COALESCE(end_day, start_day), '+1 day') >= ? ORDER BY start_day DESC LIMIT 1`).bind(f.household, f.day, f.day).first();
    if (!t) return null;
    tripId = t.id;
  }
  const from = parseJSON(f.from_airport, {}); const to = parseJSON(f.to_airport, {});
  const dep = f.departs ? localAt(f.departs, from.tz) : { day: f.day, time: '' };
  const arr = f.arrives ? localAt(f.arrives, to.tz) : { day: '', time: '' };
  const place = (a) => JSON.stringify({ name: `${a.city || a.name || ''} (${a.iata || a.icao})`.trim(), ...(a.lat != null ? { lat: a.lat, lng: a.lng } : {}), ...(a.tz ? { tz: a.tz } : {}) });
  const title = [f.flight_no, `${f.from_code} → ${f.to_code}`].filter(Boolean).join(' ').slice(0, 160);
  const t = Date.now();
  if (f.stop) {
    await env.DB.prepare('UPDATE trip_stops SET day = ?, time = ?, end_day = ?, end_time = ?, title = ?, place = ?, dest = ?, ref = CASE WHEN ? = \'\' THEN ref ELSE ? END, updated_at = ? WHERE id = ?')
      .bind(dep.day || f.day, dep.time || null, arr.day || null, arr.time || null, title, place(from), place(to), f.pnr || '', f.pnr || '', t, f.stop).run();
  } else {
    const sid = newId();
    await env.DB.prepare(`INSERT INTO trip_stops (${STOP_COLS}) VALUES (?, ?, ?, ?, ?, ?, 'flight', ?, ?, ?, ?, '', '[]', 0, ?, ?)`)
      .bind(sid, tripId, dep.day || f.day, dep.time || null, arr.day || null, arr.time || null, title, place(from), place(to), f.pnr || '', t, t).run();
    await env.DB.prepare('UPDATE flights SET stop = ?, trip = ? WHERE id = ?').bind(sid, tripId, f.id).run();
  }
  await env.DB.prepare('UPDATE trips SET rev = rev + 1, updated_at = ? WHERE id = ?').bind(t, tripId).run();
  return tripId;
}
