// Flight log (the Flights pages): every flight, per household, with passengers, timetable,
// tracks, custom fields, public pages, a calendar feed and visited countries.
// The web app looks airports up in public/assets/airports.v1.json and sends a small copy of
// each airport with the flight, so the log keeps showing if the airport list changes. Imports
// (AirTrail and other apps, see public/assets/flightimport.js) are parsed in the browser and
// arrive here as plain flights; source_key stops the same flight coming in twice.
// Outside services, all free and keyless unless said: adsbdb (flight number and aircraft
// lookup), AeroDataBox (optional, AERODATABOX_KEY, better lookups by date), Planespotters
// (aircraft photos, never stored), aviationweather.gov (airport METAR weather).

import { json, error } from './lib/http.js';
import { newId, parseJSON } from './db.js';
import { body, clean, text, num, int, need, pickHousehold, DAY_RE, sha256, token } from './util.js';
import { siteOrigin } from './origin.js';
import { tally } from './travel.js';
import { syncLogToStop } from './flightsync.js';
import { flightsChanged } from './flightwatch.js';

export const SEAT_CLASSES = ['economy', 'economy+', 'business', 'first', 'private'];
export const SEATS = ['window', 'middle', 'aisle', 'pilot', 'copilot', 'jumpseat', 'other'];
export const REASONS = ['leisure', 'business', 'crew', 'other'];
export const FIELD_TYPES = ['text', 'long', 'number', 'bool', 'date', 'select', 'multi', 'airport', 'airline', 'aircraft'];
export const COUNTRY_STATUS = ['lived', 'visited', 'layover', 'wishlist'];
const PRECISIONS = ['day', 'month', 'year'];
const MAX_IMPORT = 2000;
const MAX_TRACK_POINTS = 100000;
const UA = { 'user-agent': 'Satchel flight log (personal use)' };

const iso = (v) => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && /^\d{4}-\d{2}-\d{2}T/.test(String(v)) ? new Date(t).toISOString() : null;
};

export function airportOf(v) {
  if (!v || typeof v !== 'object') return null;
  const a = {
    icao: clean(v.icao, 4).toUpperCase(), iata: clean(v.iata, 3).toUpperCase(), name: clean(v.name, 120), city: clean(v.city, 80),
    country: clean(v.country, 2).toUpperCase(), tz: clean(v.tz, 60),
  };
  if (!/^[A-Z0-9]{3,4}$/.test(a.icao)) a.icao = '';
  if (!/^[A-Z]{3}$/.test(a.iata)) a.iata = '';
  if (a.tz && !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(a.tz)) a.tz = '';
  const lat = num(v.lat); const lng = num(v.lng ?? v.lon);
  if (lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { a.lat = lat; a.lng = lng; }
  if (!a.icao && !a.iata) return null;
  if (!a.name) a.name = a.iata || a.icao;
  for (const k of Object.keys(a)) if (a[k] === '') delete a[k];
  return a;
}
export const code = (a) => (a && (a.iata || a.icao)) || '';

// Great-circle distance in km.
export function distanceKm(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return null;
  return Math.round(haversine(a.lat, a.lng, b.lat, b.lng));
}
function haversine(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180;
  const s = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lng2 - lng1) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(s)));
}

const pickOne = (v, list) => (list.includes(v) ? v : null);

// ---------- Custom fields ----------

export function cleanField(b, cur = {}) {
  const pick = (k, f, col = k) => (b[k] !== undefined ? f(b[k]) : cur[col]);
  const type = pick('type', (v) => pickOne(v, FIELD_TYPES) || 'text') || 'text';
  const options = b.options !== undefined ? JSON.stringify((Array.isArray(b.options) ? b.options : []).map((x) => clean(x, 60)).filter(Boolean).slice(0, 50)) : cur.options || '[]';
  const r = b.rules && typeof b.rules === 'object' ? b.rules : parseJSON(cur.rules, {});
  const rules = JSON.stringify({ min: num(r.min), max: num(r.max), pattern: clean(r.pattern, 200) || undefined });
  return {
    scope: pick('scope', (v) => (v === 'passenger' ? 'passenger' : 'flight')) || 'flight',
    key: pick('key', (v) => clean(v, 40).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '')),
    label: pick('label', (v) => clean(v, 60)),
    type, required: pick('required', (v) => (v ? 1 : 0)) ?? 0, options,
    def: b.def !== undefined ? (b.def == null || b.def === '' ? null : JSON.stringify(b.def)) : cur.def ?? null,
    rules, position: pick('position', (v) => num(v) ?? 0) ?? 0,
  };
}
export function outField(f) {
  return { id: f.id, scope: f.scope, key: f.key, label: f.label, type: f.type, required: !!f.required, options: parseJSON(f.options, []), def: parseJSON(f.def, null), rules: parseJSON(f.rules, {}), position: f.position };
}
async function fieldsOf(env, household) {
  return (await env.DB.prepare('SELECT * FROM flight_fields WHERE household = ? ORDER BY scope, position, label').bind(household).all()).results.map(outField);
}

// One field's value -> the stored value, or undefined to leave it out. Throws a message.
export function fieldValue(f, v) {
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return undefined;
  const rules = f.rules || {};
  switch (f.type) {
    case 'text': case 'long': {
      const s = f.type === 'long' ? text(v, 4000) : clean(v, 400);
      if (rules.min != null && s.length < rules.min) throw new Error(`${f.label}: at least ${rules.min} characters`);
      if (rules.max != null && s.length > rules.max) throw new Error(`${f.label}: at most ${rules.max} characters`);
      if (rules.pattern) { let re = null; try { re = new RegExp(rules.pattern); } catch { /* bad pattern: skip */ } if (re && !re.test(s)) throw new Error(`${f.label} isn't in the right format`); }
      return s;
    }
    case 'number': {
      const n = num(v);
      if (n == null) throw new Error(`${f.label} must be a number`);
      if (rules.min != null && n < rules.min) throw new Error(`${f.label}: ${rules.min} or more`);
      if (rules.max != null && n > rules.max) throw new Error(`${f.label}: ${rules.max} or less`);
      return n;
    }
    case 'bool': return !!v;
    case 'date': if (!DAY_RE.test(v)) throw new Error(`${f.label} must be a date`); return v;
    case 'select': if (!f.options.includes(v)) throw new Error(`${f.label}: pick one of the options`); return v;
    case 'multi': return (Array.isArray(v) ? v : [v]).filter((x) => f.options.includes(x));
    default: return clean(v, 120); // airport / airline / aircraft: a code or name
  }
}
function customOf(raw, fields, scope, old = {}) {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const f of fields.filter((x) => x.scope === scope)) {
    const v = src[f.key] !== undefined ? src[f.key] : old[f.key] !== undefined ? old[f.key] : f.def;
    const val = fieldValue(f, v);
    if (val === undefined) { if (f.required) throw new Error(`Fill in ${f.label}`); continue; }
    out[f.key] = val;
  }
  return out;
}

// ---------- Flights ----------

function cleanPassengers(list, fields, oldList = []) {
  const arr = Array.isArray(list) ? list : [];
  return arr.slice(0, 20).map((p, i) => {
    const x = typeof p === 'string' ? { name: p } : p || {};
    const old = oldList.find((o) => o.name && o.name === clean(x.name, 50)) || {};
    return {
      name: clean(x.name, 50),
      seat: pickOne(x.seat, SEATS), seatNo: clean(x.seatNo, 6).toUpperCase(), seatClass: pickOne(x.seatClass, SEAT_CLASSES), reason: pickOne(x.reason, REASONS),
      custom: fields ? customOf(x.custom, fields, 'passenger', old.custom || {}) : (x.custom && typeof x.custom === 'object' ? x.custom : {}),
      i,
    };
  }).filter((p) => p.name || p.seat || p.seatNo || p.seatClass || p.reason).map(({ i, ...p }) => p);
}

// Body -> columns. cur: the stored row when editing. fields: the household's custom fields
// (null: keep custom values as given, for imports). Throws { message } on a bad custom value.
export function cleanFlight(b, cur = {}, fields = []) {
  const pick = (k, f, col = k) => (b[k] !== undefined ? f(b[k]) : cur[col]);
  const from = b.from !== undefined ? airportOf(b.from) : parseJSON(cur.from_airport, null);
  const to = b.to !== undefined ? airportOf(b.to) : parseJSON(cur.to_airport, null);
  const short = (k, col, n = 10) => pick(k, (v) => clean(v, n).toUpperCase(), col) ?? '';
  const out = {
    day: pick('day', (v) => (DAY_RE.test(v || '') ? v : null)),
    precision: pick('precision', (v) => pickOne(v, PRECISIONS) || 'day') || 'day',
    from_airport: from ? JSON.stringify(from) : null,
    to_airport: to ? JSON.stringify(to) : null,
    from_code: code(from), to_code: code(to),
    departs: pick('departs', iso), arrives: pick('arrives', iso),
    dep_sched: pick('depSched', iso, 'dep_sched'), arr_sched: pick('arrSched', iso, 'arr_sched'),
    takeoff_sched: pick('takeoffSched', iso, 'takeoff_sched'), takeoff_actual: pick('takeoffActual', iso, 'takeoff_actual'),
    landing_sched: pick('landingSched', iso, 'landing_sched'), landing_actual: pick('landingActual', iso, 'landing_actual'),
    dep_terminal: short('depTerminal', 'dep_terminal'), dep_gate: short('depGate', 'dep_gate'),
    arr_terminal: short('arrTerminal', 'arr_terminal'), arr_gate: short('arrGate', 'arr_gate'),
    manual_km: pick('manualKm', (v) => { const n = int(v); return n && n > 0 && n < 25000 ? n : null; }, 'manual_km') ?? null,
    airline: pick('airline', (v) => clean(v, 80)) ?? '',
    airline_code: pick('airlineCode', (v) => clean(v, 3).toUpperCase().replace(/[^A-Z0-9]/g, ''), 'airline_code') ?? '',
    flight_no: pick('flightNo', (v) => clean(v, 10).toUpperCase().replace(/\s+/g, ''), 'flight_no') ?? '',
    aircraft: pick('aircraft', (v) => clean(v, 80)) ?? '',
    aircraft_code: pick('aircraftCode', (v) => clean(v, 4).toUpperCase().replace(/[^A-Z0-9]/g, ''), 'aircraft_code') ?? '',
    reg: short('reg', 'reg'),
    pnr: short('pnr', 'pnr', 12),
    passengers: b.passengers !== undefined || b.people !== undefined
      ? JSON.stringify(cleanPassengers(b.passengers !== undefined ? b.passengers : b.people, fields, parseJSON(cur.passengers, [])))
      : cur.passengers || '[]',
    trip: pick('trip', (v) => clean(v, 60) || null) ?? null,
    note: pick('note', (v) => text(v, 2000)) ?? '',
    custom: JSON.stringify(fields ? customOf(b.custom, fields, 'flight', parseJSON(cur.custom, {})) : (b.custom && typeof b.custom === 'object' ? b.custom : {})),
  };
  if (out.precision !== 'day') { out.departs = null; out.arrives = null; }
  let mins = pick('minutes', (v) => { const n = int(v); return n && n > 0 && n < 48 * 60 ? n : null; });
  const span = (a, z) => { const m = a && z ? Math.round((Date.parse(z) - Date.parse(a)) / 60000) : 0; return m > 0 && m < 48 * 60 ? m : null; };
  const timed = span(out.departs, out.arrives);
  if (timed && (b.departs !== undefined || b.arrives !== undefined || mins == null)) mins = timed;
  out.minutes = mins ?? null;
  out.distance_km = distanceKm(from, to);
  if (!out.day && (out.departs || out.dep_sched)) out.day = (out.departs || out.dep_sched).slice(0, 10);
  return out;
}

export function outFlight(f) {
  const passengers = parseJSON(f.passengers, []);
  return {
    id: f.id, household: f.household, day: f.day, precision: f.precision,
    from: parseJSON(f.from_airport, null), to: parseJSON(f.to_airport, null),
    departs: f.departs, arrives: f.arrives, depSched: f.dep_sched, arrSched: f.arr_sched,
    takeoffSched: f.takeoff_sched, takeoffActual: f.takeoff_actual, landingSched: f.landing_sched, landingActual: f.landing_actual,
    depTerminal: f.dep_terminal, depGate: f.dep_gate, arrTerminal: f.arr_terminal, arrGate: f.arr_gate,
    minutes: f.minutes, distanceKm: f.distance_km, manualKm: f.manual_km, trackKm: f.track_km, hasTrack: !!f.track,
    km: f.manual_km ?? f.track_km ?? f.distance_km,
    airline: f.airline, airlineCode: f.airline_code, flightNo: f.flight_no, aircraft: f.aircraft, aircraftCode: f.aircraft_code, reg: f.reg, pnr: f.pnr,
    passengers, people: passengers.map((p) => p.name).filter(Boolean),
    trip: f.trip, stop: f.stop || null, note: f.note, custom: parseJSON(f.custom, {}), source: f.source, createdAt: f.created_at, updatedAt: f.updated_at,
  };
}

// The same flight from two imports: day, route, flight number and the people on it.
export async function flightKey(f) {
  const people = parseJSON(f.passengers, []).map((p) => p.name).join(',');
  return (await sha256([f.day, f.from_code, f.to_code, f.flight_no, f.departs || '', people].join('|'))).slice(0, 32);
}

export const FLIGHT_COLS = ['day', 'precision', 'from_airport', 'to_airport', 'from_code', 'to_code', 'departs', 'arrives', 'dep_sched', 'arr_sched', 'takeoff_sched', 'takeoff_actual', 'landing_sched', 'landing_actual',
  'dep_terminal', 'dep_gate', 'arr_terminal', 'arr_gate', 'minutes', 'distance_km', 'manual_km', 'airline', 'airline_code', 'flight_no', 'aircraft', 'aircraft_code', 'reg', 'pnr', 'passengers', 'trip', 'note', 'custom'];

function invalid(f) {
  if (!f.day) return ['day', 'Pick the day of the flight'];
  if (!f.from_code || !f.to_code) return ['airport', 'Pick both airports'];
  if (f.departs && f.arrives && f.arrives <= f.departs) return ['times', 'The arrival must be after the departure'];
  return null;
}

async function flightFor(env, ctx, id, min) {
  const row = await env.DB.prepare('SELECT * FROM flights WHERE id = ?').bind(id).first();
  if (!row) return { fail: error(404, 'not_found', 'No such flight') };
  const deny = need(ctx, row.household, min);
  return deny ? { fail: deny } : { row };
}

export async function insertFlight(env, household, user, f, source, key) {
  const id = newId();
  const t = Date.now();
  const r = await env.DB.prepare(`INSERT INTO flights (id, household, ${FLIGHT_COLS.join(', ')}, source, source_key, created_by, created_at, updated_at)
    VALUES (?, ?, ${FLIGHT_COLS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?) ON CONFLICT(household, source_key) DO NOTHING`)
    .bind(id, household, ...FLIGHT_COLS.map((c) => f[c] ?? null), source, key, user, t, t).run();
  return r.meta && r.meta.changes === 0 ? null : id;
}
const one = async (env, id) => outFlight(await env.DB.prepare('SELECT * FROM flights WHERE id = ?').bind(id).first());

// ---------- Tracks ----------

// points: [[lat, lng, altFt|null, unixSeconds|null, groundSpeedKt|null, onGround 0/1|null, estimated 0/1|null], ...]
export function cleanTrack(points) {
  const out = [];
  for (const p of Array.isArray(points) ? points.slice(0, MAX_TRACK_POINTS) : []) {
    if (!Array.isArray(p)) continue;
    const lat = num(p[0]); const lng = num(p[1]);
    if (lat == null || lng == null || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    out.push([Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5, num(p[2]), num(p[3]), num(p[4]), p[5] == null ? null : p[5] ? 1 : 0, p[6] ? 1 : 0]);
  }
  return out;
}
// Length along the track, leaving out jumps faster than 1,500 km/h (GPS jamming / spoofing).
export function trackKm(pts) {
  let km = 0; let prev = null;
  for (const p of pts) {
    if (prev) {
      const d = haversine(prev[0], prev[1], p[0], p[1]);
      const dt = prev[3] != null && p[3] != null ? (p[3] - prev[3]) / 3600 : null;
      if (dt != null && dt > 0 && d / dt > 1500) continue;
      km += d;
    }
    prev = p;
  }
  return Math.round(km);
}

// ---------- Shares and calendar ----------

const SHARE_BOOLS = ['map', 'tracks', 'stats', 'list', 'flightNo', 'airline', 'aircraft', 'times', 'dates', 'seat'];
const SHARE_DEFAULTS = { map: true, tracks: false, stats: false, list: false, flightNo: true, airline: true, aircraft: false, times: false, dates: true, seat: false };
export function cleanShare(b, kind) {
  if (kind === 'ics') {
    const rem = int(b.reminder);
    return { reminder: [0, 30, 60, 120, 180, 1440].includes(rem) ? rem : 120, emoji: !!b.emoji, person: clean(b.person, 50) || undefined };
  }
  const s = { flights: ['all', 'past', 'upcoming', 'range'].includes(b.flights) ? b.flights : 'all' };
  if (s.flights === 'range') { s.from = DAY_RE.test(b.from || '') ? b.from : undefined; s.to = DAY_RE.test(b.to || '') ? b.to : undefined; }
  for (const k of SHARE_BOOLS) s[k] = b[k] !== undefined ? !!b[k] : SHARE_DEFAULTS[k];
  if (!s.map) s.tracks = false;
  if (!s.dates) s.times = false;
  s.person = clean(b.person, 50) || undefined;
  return s;
}
const outShare = (s) => ({ token: s.token, kind: s.kind, name: s.name, settings: parseJSON(s.settings, {}), createdAt: s.created_at, expiresAt: s.expires_at });

async function shareRow(env, tok, kind) {
  if (!/^[A-Za-z0-9_-]{6,60}$/.test(tok || '')) return null;
  const s = await env.DB.prepare('SELECT * FROM flight_shares WHERE token = ? AND kind = ?').bind(tok, kind).first();
  if (!s || (s.expires_at && s.expires_at < Date.now())) return null;
  return s;
}

// What a public page shows: only the switched-on details. Notes, terminals and gates,
// custom fields, booking references and other passengers are never shared.
export function redact(f, s, today = new Date().toISOString().slice(0, 10)) {
  const me = s.person ? f.passengers.find((p) => p.name === s.person) : f.passengers[0];
  const out = { id: f.id.slice(0, 8), from: f.from, to: f.to, minutes: f.minutes, km: f.km, hasTrack: s.tracks && f.hasTrack, upcoming: f.day > today };
  if (s.dates) { out.day = f.day; out.precision = f.precision; }
  if (s.times) { for (const k of ['departs', 'arrives', 'depSched', 'arrSched', 'takeoffSched', 'takeoffActual', 'landingSched', 'landingActual']) out[k] = f[k]; }
  if (s.flightNo) out.flightNo = f.flightNo;
  if (s.airline) { out.airline = f.airline; out.airlineCode = f.airlineCode; }
  if (s.aircraft) { out.aircraft = f.aircraft; out.reg = f.reg; }
  if (s.seat && me) { out.seat = me.seat; out.seatNo = me.seatNo; out.seatClass = me.seatClass; }
  if (s.stats && me) out.reason = me.reason;
  return out;
}
export function sharedFlights(list, s, today = new Date().toISOString().slice(0, 10)) {
  return list.filter((f) => {
    if (s.person && !f.people.includes(s.person)) return false;
    if (s.flights === 'past') return f.day <= today;
    if (s.flights === 'upcoming') return f.day > today;
    if (s.flights === 'range') return (!s.from || f.day >= s.from) && (!s.to || f.day <= s.to);
    return true;
  });
}

const icsText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function fold(line) { const out = []; let rest = line; while (rest.length > 74) { out.push(rest.slice(0, 74)); rest = ` ${rest.slice(74)}`; } out.push(rest); return out.join('\r\n'); }
const stamp = (isoStr) => isoStr.replace(/[-:]/g, '').replace(/\.\d+/, '');
const localText = (isoStr, tz) => { try { return new Date(isoStr).toLocaleString('en-AU', { timeZone: tz || 'UTC', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); } catch { return isoStr; } };

export function flightsIcs(list, s, { origin = '', now = new Date() } = {}) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Satchel//Flights//EN', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:Flights', 'REFRESH-INTERVAL;VALUE=DURATION:PT6H'];
  for (const f of list) {
    if (s.person && !f.people.includes(s.person)) continue;
    if (f.precision !== 'day') continue;
    const dep = f.departs || f.depSched; const arr = f.arrives || f.arrSched;
    const title = `${s.emoji ? '✈️ ' : ''}${f.flightNo ? `${f.flightNo} ` : ''}${code(f.from)} → ${code(f.to)}`;
    lines.push('BEGIN:VEVENT', `UID:flight-${f.id}@satchel`, `DTSTAMP:${stamp(now.toISOString())}`);
    if (dep) {
      lines.push(`DTSTART:${stamp(dep)}`, `DTEND:${stamp(arr && arr > dep ? arr : new Date(Date.parse(dep) + (f.minutes || 120) * 60000).toISOString())}`);
    } else {
      const next = new Date(`${f.day}T12:00:00Z`); next.setUTCDate(next.getUTCDate() + 1);
      lines.push(`DTSTART;VALUE=DATE:${f.day.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${next.toISOString().slice(0, 10).replace(/-/g, '')}`);
    }
    lines.push(`SUMMARY:${icsText(title)}`, `LOCATION:${icsText(`${f.from.name}${f.depTerminal ? `, Terminal ${f.depTerminal}` : ''}${f.depGate ? `, Gate ${f.depGate}` : ''}`)}`);
    const me = s.person ? f.passengers.find((p) => p.name === s.person) : f.passengers[0];
    const desc = [
      `${f.from.name} (${code(f.from)}) to ${f.to.name} (${code(f.to)})`,
      dep ? `Departs ${localText(dep, f.from.tz)} local` : '', arr ? `Arrives ${localText(arr, f.to.tz)} local` : '',
      [f.airline, f.aircraft].filter(Boolean).join(' · '),
      me && (me.seatNo || me.seatClass) ? `Seat ${[me.seatNo, me.seatClass].filter(Boolean).join(', ')}` : '',
      f.pnr ? `Booking ${f.pnr}` : '', f.note,
    ].filter(Boolean).join('\n');
    lines.push(`DESCRIPTION:${icsText(desc)}`);
    if (origin) lines.push(`URL:${origin}/#/flights?f=${f.id}`);
    if (dep && s.reminder) lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsText(title)}`, `TRIGGER:-PT${s.reminder}M`, 'END:VALARM');
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

async function householdFlights(env, household) {
  return (await env.DB.prepare('SELECT * FROM flights WHERE household = ? ORDER BY day DESC, departs DESC, created_at DESC LIMIT 5000').bind(household).all()).results.map(outFlight);
}

// ---------- Outside lookups ----------

// A paid-plan lookup (AeroDataBox through RapidAPI) that reached RapidAPI: one more in this
// month's count, and the plan's limit / what's left as RapidAPI reports them, for Kennel.
export async function countLookup(env, url, headers) {
  if (!String(url).includes('aerodatabox.p.rapidapi.com')) return;
  await tally(env, url);
  const limit = Number(headers.get('x-ratelimit-requests-limit'));
  const remaining = Number(headers.get('x-ratelimit-requests-remaining'));
  if (!env.DB || !Number.isFinite(limit) || !limit || !headers.get('x-ratelimit-requests-remaining')) return;
  const v = JSON.stringify({ limit, remaining: Number.isFinite(remaining) ? remaining : null, at: Date.now() });
  await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('adb:quota', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(v).run().catch(() => null);
}

async function getJSON(url, headers = {}, env = null, fresh = false) {
  // Lookups are kept at the edge for an hour, except the flight-day checks (src/flightwatch.js).
  const res = await fetch(url, { headers: { accept: 'application/json', ...UA, ...headers }, cf: fresh ? { cacheTtl: 0 } : { cacheTtl: 3600, cacheEverything: true } });
  if (env && res.headers.get('cf-cache-status') !== 'HIT') await countLookup(env, url, res.headers);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res.json();
}
const adsbAirport = (a) => (a ? { icao: a.icao_code, iata: a.iata_code, name: a.name, city: a.municipality, country: a.country_iso_name, lat: a.latitude, lng: a.longitude } : null);

export async function lookupFlight(env, no, day, { fresh = false } = {}) {
  const flightNo = clean(no, 10).toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9]{2,3}\d{1,5}[A-Z]?$/.test(flightNo)) return { error: 'Type a flight number like QF35' };
  if (env.AERODATABOX_KEY && DAY_RE.test(day || '')) {
    const list = await getJSON(`https://aerodatabox.p.rapidapi.com/flights/number/${flightNo}/${day}?withAircraftImage=false&withLocation=false`, { 'x-rapidapi-key': env.AERODATABOX_KEY, 'x-rapidapi-host': 'aerodatabox.p.rapidapi.com' }, env, fresh);
    const ap = (x) => (x && x.airport ? { icao: x.airport.icao, iata: x.airport.iata, name: x.airport.name, city: x.airport.municipalityName, country: x.airport.countryCode, lat: x.airport.location && x.airport.location.lat, lng: x.airport.location && x.airport.location.lon, tz: x.airport.timeZone } : null);
    const t = (x) => (x ? (x.utc || '').replace(' ', 'T').replace(/Z?$/, 'Z') : null);
    return {
      source: 'AeroDataBox',
      matches: (list || []).map((f) => ({
        flightNo, status: f.status || '', airline: f.airline && f.airline.name, airlineCode: f.airline && (f.airline.iata || f.airline.icao),
        from: ap(f.departure), to: ap(f.arrival), aircraft: f.aircraft && f.aircraft.model, reg: f.aircraft && f.aircraft.reg,
        depSched: f.departure && t(f.departure.scheduledTime), arrSched: f.arrival && t(f.arrival.scheduledTime),
        departs: f.departure && t(f.departure.revisedTime || f.departure.runwayTime), arrives: f.arrival && t(f.arrival.revisedTime || f.arrival.runwayTime),
        depTerminal: f.departure && f.departure.terminal, depGate: f.departure && f.departure.gate, arrTerminal: f.arrival && f.arrival.terminal, arrGate: f.arrival && f.arrival.gate,
      })),
    };
  }
  const r = await getJSON(`https://api.adsbdb.com/v0/callsign/${flightNo}`);
  const fr = r && r.response && r.response.flightroute;
  if (!fr) return { source: 'adsbdb', matches: [] };
  return { source: 'adsbdb', matches: [{ flightNo, airline: fr.airline && fr.airline.name, airlineCode: fr.airline && (fr.airline.iata || fr.airline.icao), from: adsbAirport(fr.origin), to: adsbAirport(fr.destination) }] };
}

export async function lookupAircraft(reg) {
  const r = await getJSON(`https://api.adsbdb.com/v0/aircraft/${encodeURIComponent(reg)}`);
  const a = r && r.response && r.response.aircraft;
  return a ? { reg: a.registration, aircraft: [a.manufacturer, a.type].filter(Boolean).join(' '), aircraftCode: a.icao_type, owner: a.registered_owner } : null;
}

// Planespotters: the latest photo of the airframe. Kept in memory only (their terms).
const photoCache = new Map();
export async function aircraftPhoto(reg) {
  const hit = photoCache.get(reg);
  if (hit && hit.at > Date.now() - 86400e3) return hit.photo;
  const r = await getJSON(`https://api.planespotters.net/pub/photos/reg/${encodeURIComponent(reg)}`);
  const p = r && r.photos && r.photos[0];
  const photo = p ? { src: (p.thumbnail_large || p.thumbnail || {}).src, link: p.link, photographer: p.photographer } : null;
  photoCache.set(reg, { at: Date.now(), photo });
  if (photoCache.size > 500) photoCache.delete(photoCache.keys().next().value);
  return photo;
}

export async function metar(icao) {
  const list = await getJSON(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`);
  const m = Array.isArray(list) && list[0];
  if (!m) return null;
  return { raw: m.rawOb, time: m.reportTime || (m.obsTime ? new Date(m.obsTime * 1000).toISOString() : null), temp: num(m.temp), dew: num(m.dewp), windDir: m.wdir, windKt: num(m.wspd), gustKt: num(m.wgst), visibility: m.visib, pressure: num(m.altim), cover: m.cover || (Array.isArray(m.clouds) && m.clouds[0] && m.clouds[0].cover) || null, category: m.fltCat || null, wx: m.wxString || null };
}

// ---------- Routes ----------

export const flightRoutes = {
  'GET /api/v1/flights': async (req, env, ctx, p, url) => {
    const household = await pickHousehold(env, ctx, url.searchParams.get('household'));
    if (!household) return error(404, 'no_household', 'No such household');
    return json({ household, flights: await householdFlights(env, household), fields: await fieldsOf(env, household), lookup: { aerodatabox: !!env.AERODATABOX_KEY } }, { cache: 'private, no-store' });
  },
  'POST /api/v1/flights': async (req, env, ctx) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'cook');
    if (!household) return error(403, 'not_allowed', 'You need to be a cook in this household to log flights');
    let f;
    try { f = cleanFlight(b, {}, await fieldsOf(env, household)); } catch (e) { return error(400, 'custom', e.message); }
    const bad = invalid(f);
    if (bad) return error(400, ...bad);
    const id = await insertFlight(env, household, ctx.user.email, f, 'satchel', `m:${newId()}`);
    // A flight in a trip's dates goes in that trip's plan too (src/flightsync.js).
    await syncLogToStop(env, id).catch((e) => console.warn('flight -> plan', e && e.message));
    await flightsChanged(env);
    return json({ flight: await one(env, id) }, { status: 201 });
  },
  // Many flights at once (an import). -> { added, skipped, invalid }. skipped: already in the log.
  'POST /api/v1/flights/import': async (req, env, ctx) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'cook');
    if (!household) return error(403, 'not_allowed', 'You need to be a cook in this household to import flights');
    const list = Array.isArray(b.flights) ? b.flights : [];
    if (!list.length) return error(400, 'empty', 'No flights to import');
    if (list.length > MAX_IMPORT) return error(400, 'too_many', `Import at most ${MAX_IMPORT} flights at a time`);
    const source = clean(b.source, 20).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'import';
    let added = 0; let skipped = 0; let bad = 0;
    const ids = [];
    for (const raw of list) {
      let f;
      try { f = cleanFlight(raw || {}, {}, null); } catch { bad++; continue; }
      if (invalid(f)) { bad++; continue; }
      const id = await insertFlight(env, household, ctx.user.email, f, source, `i:${await flightKey(f)}`);
      if (id) { added++; ids.push(id); } else skipped++;
      // Tracks from AirTrail exports come with the flight.
      if (id && raw.track && Array.isArray(raw.track.points)) {
        const pts = cleanTrack(raw.track.points);
        if (pts.length >= 2) {
          const key = `flights/${id}/track.json`;
          await env.FILES.put(key, JSON.stringify({ points: pts, format: clean(raw.track.format, 20), name: clean(raw.track.name, 120) }), { httpMetadata: { contentType: 'application/json' } });
          await env.DB.prepare('UPDATE flights SET track = ?, track_km = ? WHERE id = ?').bind(key, trackKm(pts), id).run();
        }
      }
    }
    if (added) await flightsChanged(env);
    return json({ added, skipped, invalid: bad, ids });
  },
  'PUT /api/v1/flights/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await flightFor(env, ctx, id, 'cook');
    if (fail) return fail;
    let f;
    try { f = cleanFlight(await body(req), row, await fieldsOf(env, row.household)); } catch (e) { return error(400, 'custom', e.message); }
    const bad = invalid(f);
    if (bad) return error(400, ...bad);
    await env.DB.prepare(`UPDATE flights SET ${FLIGHT_COLS.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).bind(...FLIGHT_COLS.map((c) => f[c] ?? null), Date.now(), id).run();
    if (row.stop) await syncLogToStop(env, id).catch((e) => console.warn('flight -> plan', e && e.message));
    await flightsChanged(env);
    return json({ flight: await one(env, id) });
  },
  'DELETE /api/v1/flights/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await flightFor(env, ctx, id, 'cook');
    if (fail) return fail;
    if (row.track) await env.FILES.delete(row.track);
    await env.DB.prepare('DELETE FROM flights WHERE id = ?').bind(id).run();
    return json({ ok: true });
  },

  // Tracks
  'PUT /api/v1/flights/:id/track': async (req, env, ctx, { id }) => {
    const { fail } = await flightFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const b = await body(req);
    const pts = cleanTrack(b.points);
    if (pts.length < 2) return error(400, 'track', 'A track needs at least 2 points');
    const key = `flights/${id}/track.json`;
    await env.FILES.put(key, JSON.stringify({ points: pts, format: clean(b.format, 20), name: clean(b.name, 120) }), { httpMetadata: { contentType: 'application/json' } });
    const km = trackKm(pts);
    await env.DB.prepare('UPDATE flights SET track = ?, track_km = ?, updated_at = ? WHERE id = ?').bind(key, km, Date.now(), id).run();
    return json({ flight: await one(env, id) });
  },
  'GET /api/v1/flights/:id/track': async (req, env, ctx, { id }) => {
    const { row, fail } = await flightFor(env, ctx, id, 'viewer');
    if (fail) return fail;
    const obj = row.track && await env.FILES.get(row.track);
    if (!obj) return error(404, 'not_found', 'No track');
    return new Response(obj.body, { headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=300' } });
  },
  'DELETE /api/v1/flights/:id/track': async (req, env, ctx, { id }) => {
    const { row, fail } = await flightFor(env, ctx, id, 'cook');
    if (fail) return fail;
    if (row.track) await env.FILES.delete(row.track);
    await env.DB.prepare('UPDATE flights SET track = NULL, track_km = NULL, updated_at = ? WHERE id = ?').bind(Date.now(), id).run();
    return json({ flight: await one(env, id) });
  },

  // Custom fields
  'POST /api/v1/flight-fields': async (req, env, ctx) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'editor');
    if (!household) return error(403, 'not_allowed', 'You need to be an editor in this household to add fields');
    const f = cleanField(b);
    if (!f.key || !f.label) return error(400, 'field', 'Give the field a key and a label');
    if ((f.type === 'select' || f.type === 'multi') && !JSON.parse(f.options).length) return error(400, 'options', 'Add the options to pick from');
    const id = newId(); const t = Date.now();
    try {
      await env.DB.prepare('INSERT INTO flight_fields (id, household, scope, key, label, type, required, options, def, rules, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, household, f.scope, f.key, f.label, f.type, f.required, f.options, f.def, f.rules, f.position, t, t).run();
    } catch { return error(409, 'key_taken', 'Another field already uses that key'); }
    return json({ field: outField(await env.DB.prepare('SELECT * FROM flight_fields WHERE id = ?').bind(id).first()) }, { status: 201 });
  },
  'PUT /api/v1/flight-fields/:id': async (req, env, ctx, { id }) => {
    const cur = await env.DB.prepare('SELECT * FROM flight_fields WHERE id = ?').bind(id).first();
    if (!cur) return error(404, 'not_found', 'No such field');
    const deny = need(ctx, cur.household, 'editor');
    if (deny) return deny;
    const f = cleanField(await body(req), cur);
    if (!f.key || !f.label) return error(400, 'field', 'Give the field a key and a label');
    try {
      await env.DB.prepare('UPDATE flight_fields SET scope = ?, key = ?, label = ?, type = ?, required = ?, options = ?, def = ?, rules = ?, position = ?, updated_at = ? WHERE id = ?')
        .bind(f.scope, f.key, f.label, f.type, f.required, f.options, f.def, f.rules, f.position, Date.now(), id).run();
    } catch { return error(409, 'key_taken', 'Another field already uses that key'); }
    return json({ field: outField(await env.DB.prepare('SELECT * FROM flight_fields WHERE id = ?').bind(id).first()) });
  },
  'DELETE /api/v1/flight-fields/:id': async (req, env, ctx, { id }) => {
    const cur = await env.DB.prepare('SELECT * FROM flight_fields WHERE id = ?').bind(id).first();
    if (!cur) return error(404, 'not_found', 'No such field');
    const deny = need(ctx, cur.household, 'editor');
    if (deny) return deny;
    await env.DB.prepare('DELETE FROM flight_fields WHERE id = ?').bind(id).run();
    return json({ ok: true });
  },

  // Public pages and calendar feeds
  'GET /api/v1/flight-shares': async (req, env, ctx, p, url) => {
    const household = await pickHousehold(env, ctx, url.searchParams.get('household'));
    if (!household) return error(404, 'no_household', 'No such household');
    await env.DB.prepare('DELETE FROM flight_shares WHERE household = ? AND expires_at IS NOT NULL AND expires_at < ?').bind(household, Date.now()).run();
    const rows = (await env.DB.prepare('SELECT * FROM flight_shares WHERE household = ? ORDER BY created_at DESC').bind(household).all()).results;
    return json({ shares: rows.map(outShare) }, { cache: 'private, no-store' });
  },
  'POST /api/v1/flight-shares': async (req, env, ctx) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'cook');
    if (!household) return error(403, 'not_allowed', 'You need to be a cook in this household to share flights');
    const kind = b.kind === 'ics' ? 'ics' : 'page';
    let tok = clean(b.slug, 50);
    if (tok && !/^[A-Za-z0-9_-]{6,50}$/.test(tok)) return error(400, 'slug', 'The link name can have 6 to 50 letters, numbers, - and _');
    if (!tok) tok = token('', kind === 'ics' ? 32 : 12);
    const days = num(b.days);
    const until = DAY_RE.test(b.until || '') ? Date.parse(`${b.until}T23:59:59Z`) : days > 0 ? Date.now() + days * 86400e3 : null;
    const t = Date.now();
    try {
      await env.DB.prepare('INSERT INTO flight_shares (token, household, kind, name, settings, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(tok, household, kind, clean(b.name, 80), JSON.stringify(cleanShare(b.settings || {}, kind)), ctx.user.email, t, until).run();
    } catch { return error(409, 'slug_taken', 'That link name is taken'); }
    return json({ share: outShare(await env.DB.prepare('SELECT * FROM flight_shares WHERE token = ?').bind(tok).first()) }, { status: 201 });
  },
  'PUT /api/v1/flight-shares/:token': async (req, env, ctx, { token: tok }) => {
    const s = await env.DB.prepare('SELECT * FROM flight_shares WHERE token = ?').bind(tok).first();
    if (!s) return error(404, 'not_found', 'No such link');
    const deny = need(ctx, s.household, 'cook');
    if (deny) return deny;
    const b = await body(req);
    const days = num(b.days);
    const until = b.until === null ? null : DAY_RE.test(b.until || '') ? Date.parse(`${b.until}T23:59:59Z`) : days > 0 ? Date.now() + days * 86400e3 : s.expires_at;
    await env.DB.prepare('UPDATE flight_shares SET name = ?, settings = ?, expires_at = ? WHERE token = ?')
      .bind(b.name !== undefined ? clean(b.name, 80) : s.name, b.settings ? JSON.stringify(cleanShare(b.settings, s.kind)) : s.settings, until, tok).run();
    return json({ share: outShare(await env.DB.prepare('SELECT * FROM flight_shares WHERE token = ?').bind(tok).first()) });
  },
  'DELETE /api/v1/flight-shares/:token': async (req, env, ctx, { token: tok }) => {
    const s = await env.DB.prepare('SELECT * FROM flight_shares WHERE token = ?').bind(tok).first();
    if (!s) return error(404, 'not_found', 'No such link');
    const deny = need(ctx, s.household, 'cook');
    if (deny) return deny;
    await env.DB.prepare('DELETE FROM flight_shares WHERE token = ?').bind(tok).run();
    return json({ ok: true });
  },

  // Visited countries (each person's own)
  'GET /api/v1/visited-countries': async (req, env, ctx) => {
    const rows = (await env.DB.prepare('SELECT code, status, note, updated_at FROM visited_countries WHERE person = ? ORDER BY code').bind(ctx.user.email).all()).results;
    return json({ countries: rows.map((r) => ({ code: r.code, status: r.status, note: r.note, updatedAt: r.updated_at })) }, { cache: 'private, no-store' });
  },
  'PUT /api/v1/visited-countries': async (req, env, ctx) => {
    const b = await body(req);
    const list = Array.isArray(b.countries) ? b.countries : [b];
    const stmts = [];
    for (const c of list.slice(0, 300)) {
      const cc = clean(c.code, 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(cc)) return error(400, 'code', 'Use a two-letter country code');
      if (!COUNTRY_STATUS.includes(c.status)) return error(400, 'status', 'Status is lived, visited, layover or wishlist');
      const sql = b.keep ? 'INSERT INTO visited_countries (person, code, status, note, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(person, code) DO NOTHING'
        : 'INSERT INTO visited_countries (person, code, status, note, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(person, code) DO UPDATE SET status = excluded.status, note = excluded.note, updated_at = excluded.updated_at';
      stmts.push(env.DB.prepare(sql).bind(ctx.user.email, cc, c.status, text(c.note, 1000), Date.now()));
    }
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, saved: stmts.length });
  },
  'DELETE /api/v1/visited-countries/:code': async (req, env, ctx, { code: cc }) => {
    await env.DB.prepare('DELETE FROM visited_countries WHERE person = ? AND code = ?').bind(ctx.user.email, String(cc).toUpperCase()).run();
    return json({ ok: true });
  },

  // Lookups (through the Worker, so the page's CSP stays closed and keys stay here)
  'GET /api/v1/flights/lookup': async (req, env, ctx, p, url) => {
    try {
      const r = await lookupFlight(env, url.searchParams.get('no'), url.searchParams.get('day'));
      return r.error ? error(400, 'flight_no', r.error) : json(r, { cache: 'private, max-age=600' });
    } catch (e) { return error(502, 'lookup', `The flight lookup didn't answer (${e.message})`); }
  },
  'GET /api/v1/flights/aircraft/:reg': async (req, env, ctx, { reg }) => {
    const r = clean(reg, 10).toUpperCase();
    if (!/^[A-Z0-9-]{3,10}$/.test(r)) return error(400, 'reg', 'Not a registration');
    try {
      const [info, photo] = await Promise.all([lookupAircraft(r).catch(() => null), aircraftPhoto(r).catch(() => null)]);
      return json({ aircraft: info, photo: photo && photo.src ? { ...photo, src: `/api/v1/flights/aircraft/${r}/photo` } : null }, { cache: 'private, max-age=3600' });
    } catch (e) { return error(502, 'lookup', e.message); }
  },
  'GET /api/v1/flights/aircraft/:reg/photo': async (req, env, ctx, { reg }) => {
    const r = clean(reg, 10).toUpperCase();
    const photo = await aircraftPhoto(r).catch(() => null);
    if (!photo || !photo.src || !/^https:\/\/[a-z0-9.-]*planespotters\.net\//.test(photo.src)) return error(404, 'not_found', 'No photo');
    const img = await fetch(photo.src, { headers: UA });
    if (!img.ok) return error(502, 'photo', 'The photo didn\'t load');
    return new Response(img.body, { headers: { 'content-type': img.headers.get('content-type') || 'image/jpeg', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' } });
  },
  'GET /api/v1/flights/weather/:icao': async (req, env, ctx, { icao }) => {
    const c = clean(icao, 4).toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(c)) return error(400, 'icao', 'Weather needs the airport\'s ICAO code');
    try { return json({ metar: await metar(c) }, { cache: 'private, max-age=600' }); } catch (e) { return error(502, 'weather', `Airport weather didn't answer (${e.message})`); }
  },
  // The calendar for people signed in (subscribe with a feed link instead).
  'GET /api/v1/flights/calendar': async (req, env, ctx, p, url) => {
    const household = await pickHousehold(env, ctx, url.searchParams.get('household'));
    if (!household) return error(404, 'no_household', 'No such household');
    return new Response(flightsIcs(await householdFlights(env, household), cleanShare({}, 'ics'), { origin: siteOrigin(url) }), { headers: { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'attachment; filename="flights.ics"', 'cache-control': 'no-store' } });
  },
};

// ---------- Public (no sign-in) ----------

export const flightPublicRoutes = {
  'GET /api/public/flights/:token': async (req, env, ctx, { token: tok }) => {
    const s = await shareRow(env, tok, 'page');
    if (!s) return error(404, 'not_found', 'This link has expired or was removed');
    const set = parseJSON(s.settings, {});
    const list = sharedFlights(await householdFlights(env, s.household), set).map((f) => redact(f, set));
    return json({ name: s.name, settings: set, flights: list }, { cache: 'private, max-age=60' });
  },
  'GET /api/public/flights/:token/track/:id': async (req, env, ctx, { token: tok, id }) => {
    const s = await shareRow(env, tok, 'page');
    if (!s) return error(404, 'not_found', 'This link has expired or was removed');
    const set = parseJSON(s.settings, {});
    if (!set.tracks) return error(404, 'not_found', 'No track');
    const f = sharedFlights(await householdFlights(env, s.household), set).find((x) => x.id.slice(0, 8) === id && x.hasTrack);
    const row = f && await env.DB.prepare('SELECT track FROM flights WHERE id = ?').bind(f.id).first();
    const obj = row && row.track && await env.FILES.get(row.track);
    if (!obj) return error(404, 'not_found', 'No track');
    const data = JSON.parse(new TextDecoder().decode(await obj.arrayBuffer()));
    const points = data.points.map((p) => (set.times ? p : [p[0], p[1], p[2], null, p[4], p[5], p[6]]));
    return json({ points }, { cache: 'private, max-age=300' });
  },
  'GET /api/public/flights/:token/calendar.ics': async (req, env, ctx, { token: tok }, url) => {
    const s = await shareRow(env, tok, 'ics');
    if (!s) return error(404, 'not_found', 'This link has expired or was removed');
    return new Response(flightsIcs(await householdFlights(env, s.household), parseJSON(s.settings, {}), { origin: siteOrigin(url) }), { headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=300' } });
  },
};
