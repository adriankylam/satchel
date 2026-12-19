// Trips: a packing list (per person, packed / packed to go home / still to buy), a day-by-day
// plan (bookings, stops, notes, files), packing templates, read-only share links and a
// calendar feed. trips.rev goes up on every change, so an open trip polls one row.

import { json, error } from './lib/http.js';
import { newId, parseJSON } from './db.js';
import { body, clean, text, num, int, need, pickHousehold, token, DAY_RE } from './util.js';
import { ORIGIN, siteOrigin } from './origin.js';
import { tripRole, roleIn, rank } from './roles.js';
import { tripTasks } from './triptasks.js';
import { addItems } from './lists.js';
import { syncStopToLog, stopDeleted } from './flightsync.js';
import { flightsChanged } from './flightwatch.js';

const KINDS = ['flight', 'train', 'transit', 'car', 'stay', 'activity', 'food', 'note'];
const TIME_RE = /^\d{2}:\d{2}$/;
const MAX_FILE = 10 * 1024 * 1024;
const FILE_TYPES = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/vnd.apple.pkpass': 'pkpass', 'text/plain': 'txt', 'text/calendar': 'ics' };

const placeOf = (v) => {
  if (!v || typeof v !== 'object') return {};
  const p = { name: clean(v.name, 160), address: clean(v.address, 240), id: clean(v.id, 200), country: clean(v.country, 2).toUpperCase(), tz: clean(v.tz, 60), region: clean(v.region, 160) };
  const lat = num(v.lat); const lng = num(v.lng);
  if (lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { p.lat = lat; p.lng = lng; }
  for (const k of Object.keys(p)) if (p[k] === '' || p[k] == null) delete p[k];
  return p;
};

export function outTrip(t) {
  return {
    id: t.id, household: t.household, name: t.name, place: parseJSON(t.place, {}), start: t.start_day, end: t.end_day,
    travellers: parseJSON(t.travellers, []), activities: parseJSON(t.activities, []), notes: t.notes, settings: parseJSON(t.settings, {}),
    rev: t.rev, updatedAt: t.updated_at,
  };
}
export function outItem(i) {
  return { id: i.id, trip: i.trip, person: i.person, category: i.category, name: i.name, qty: i.qty, packed: !!i.packed, back: !!i.back, buy: !!i.buy, position: i.position };
}
export function outStop(s) {
  return {
    id: s.id, trip: s.trip, day: s.day, time: s.time, endDay: s.end_day, endTime: s.end_time, kind: s.kind, title: s.title,
    place: parseJSON(s.place, {}), dest: parseJSON(s.dest, {}), ref: s.ref, notes: s.notes, files: parseJSON(s.files, []), position: s.position,
  };
}

function cleanTrip(b, cur = {}) {
  const pick = (k, f, col = k) => (b[k] !== undefined ? f(b[k]) : cur[col]);
  const list = (v, n, len) => JSON.stringify((Array.isArray(v) ? v : []).map((x) => clean(x, len)).filter(Boolean).slice(0, n));
  const out = {
    name: pick('name', (v) => clean(v, 120)),
    place: b.place !== undefined ? JSON.stringify(placeOf(b.place)) : cur.place || '{}',
    start_day: pick('start', (v) => (DAY_RE.test(v || '') ? v : null), 'start_day'),
    end_day: pick('end', (v) => (DAY_RE.test(v || '') ? v : null), 'end_day'),
    travellers: b.travellers !== undefined ? list(b.travellers, 12, 40) : cur.travellers || '[]',
    activities: b.activities !== undefined ? list(b.activities, 30, 40) : cur.activities || '[]',
    notes: pick('notes', (v) => text(v, 20000)) ?? '',
    settings: b.settings !== undefined && typeof b.settings === 'object' ? JSON.stringify({
      currency: clean(b.settings.currency, 3).toUpperCase() || undefined,
      home: clean(b.settings.home, 3).toUpperCase() || undefined,
      weather: b.settings.weather && typeof b.settings.weather === 'object' ? { high: num(b.settings.weather.high), low: num(b.settings.weather.low), tags: (b.settings.weather.tags || []).map((x) => clean(x, 20)).slice(0, 8), source: clean(b.settings.weather.source, 20) } : undefined,
    }) : cur.settings || '{}',
  };
  if (out.start_day && out.end_day && out.end_day < out.start_day) [out.start_day, out.end_day] = [out.end_day, out.start_day];
  return out;
}

function cleanItem(b, cur = {}) {
  const pick = (k, f) => (b[k] !== undefined ? f(b[k]) : cur[k]);
  return {
    person: pick('person', (v) => clean(v, 40)) ?? '',
    category: pick('category', (v) => clean(v, 40) || 'Other') ?? 'Other',
    name: pick('name', (v) => clean(v, 120)),
    qty: pick('qty', (v) => Math.max(1, Math.min(99, int(v) || 1))) ?? 1,
    packed: pick('packed', (v) => (v ? 1 : 0)) ?? 0,
    back: pick('back', (v) => (v ? 1 : 0)) ?? 0,
    buy: pick('buy', (v) => (v ? 1 : 0)) ?? 0,
    position: pick('position', (v) => num(v) ?? 0) ?? 0,
  };
}

export function cleanStop(b, cur = {}) {
  const pick = (k, f, col = k) => (b[k] !== undefined ? f(b[k]) : cur[col]);
  const files = cur.files || '[]';
  return {
    day: pick('day', (v) => (DAY_RE.test(v || '') ? v : null)),
    time: pick('time', (v) => (TIME_RE.test(v || '') ? v : null)),
    end_day: pick('endDay', (v) => (DAY_RE.test(v || '') ? v : null), 'end_day'),
    end_time: pick('endTime', (v) => (TIME_RE.test(v || '') ? v : null), 'end_time'),
    kind: pick('kind', (v) => (KINDS.includes(v) ? v : 'activity')) || 'activity',
    title: pick('title', (v) => clean(v, 160)),
    place: b.place !== undefined ? JSON.stringify(placeOf(b.place)) : cur.place || '{}',
    dest: b.dest !== undefined ? JSON.stringify(placeOf(b.dest)) : cur.dest || '{}',
    ref: pick('ref', (v) => clean(v, 120)) ?? '',
    notes: pick('notes', (v) => text(v, 8000)) ?? '',
    files,
    position: pick('position', (v) => num(v) ?? 0) ?? 0,
  };
}

export async function bump(env, trip) {
  await env.DB.prepare('UPDATE trips SET rev = rev + 1, updated_at = ? WHERE id = ?').bind(Date.now(), trip).run();
}

// Household members, and people the trip is shared with (Share > People), get in.
function needTrip(ctx, trip, min) {
  const r = tripRole(ctx.user, trip);
  if (!r) return error(404, 'not_found', 'No such trip');
  if (rank(r) < rank(min)) return error(403, 'not_allowed', min === 'viewer' ? 'Not allowed' : 'You can only look at this trip');
  return null;
}

export async function tripFor(env, ctx, id, min = 'viewer') {
  const t = await env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(id).first();
  if (!t) return { fail: error(404, 'not_found', 'No such trip') };
  const deny = needTrip(ctx, t, min);
  return deny ? { fail: deny } : { trip: t };
}

async function childFor(env, ctx, table, id, min) {
  const row = await env.DB.prepare(`SELECT c.*, t.household FROM ${table} c JOIN trips t ON t.id = c.trip WHERE c.id = ?`).bind(id).first();
  if (!row) return { fail: error(404, 'not_found', 'Not found') };
  const deny = needTrip(ctx, { id: row.trip, household: row.household }, min);
  return deny ? { fail: deny } : { row };
}

const itemsOf = async (env, trip) => (await env.DB.prepare('SELECT * FROM trip_items WHERE trip = ? ORDER BY position, name COLLATE NOCASE LIMIT 2000').bind(trip).all()).results.map(outItem);
const stopsOf = async (env, trip) => (await env.DB.prepare('SELECT * FROM trip_stops WHERE trip = ? ORDER BY day IS NULL, day, time IS NULL, time, position LIMIT 1000').bind(trip).all()).results.map(outStop);

async function insertItems(env, trip, list) {
  const t = Date.now();
  const last = await env.DB.prepare('SELECT MAX(position) AS p FROM trip_items WHERE trip = ?').bind(trip).first();
  let pos = (last && last.p) || 0;
  const stmts = [];
  for (const raw of list.slice(0, 500)) {
    const it = cleanItem(raw);
    if (!it.name) continue;
    stmts.push(env.DB.prepare('INSERT INTO trip_items (id, trip, person, category, name, qty, packed, back, buy, position, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .bind(clean(raw.id, 60) || newId(), trip, it.person, it.category, it.name, it.qty, it.packed, it.back, it.buy, raw.position != null ? it.position : ++pos, t));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

async function editItem(env, row, b) {
  const it = cleanItem(b, row);
  await env.DB.prepare('UPDATE trip_items SET person = ?, category = ?, name = ?, qty = ?, packed = ?, back = ?, buy = ?, position = ?, updated_at = ? WHERE id = ?')
    .bind(it.person, it.category, it.name || row.name, it.qty, it.packed, it.back, it.buy, it.position, Date.now(), row.id).run();
}

async function shareRow(env, tok) {
  if (!/^[A-Za-z0-9]{10,60}$/.test(tok || '')) return null;
  const s = await env.DB.prepare('SELECT * FROM trip_shares WHERE token = ?').bind(tok).first();
  if (!s || (s.expires_at && s.expires_at < Date.now())) return null;
  return env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(s.trip).first();
}

async function serveFile(env, key, name) {
  const obj = await env.FILES.get(key);
  if (!obj) return error(404, 'not_found', 'No such file');
  const type = (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream';
  const inline = /^(image\/(jpeg|png|webp)|application\/pdf)$/.test(type);
  const safe = String(name || 'file').replace(/[^\w.() -]+/g, '_').slice(0, 100);
  return new Response(obj.body, { headers: { 'content-type': type, 'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${safe}"`, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; plugin-types application/pdf", 'cross-origin-resource-policy': 'same-origin' } });
}

// ---------- Calendar feed ----------

const icsText = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
function fold(line) {
  const out = [];
  let rest = line;
  while (rest.length > 74) { out.push(rest.slice(0, 74)); rest = ` ${rest.slice(74)}`; }
  out.push(rest);
  return out.join('\r\n');
}
const nextDay = (d) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };

export function tripIcs(trip, stops, { origin = ORIGIN, stamp = new Date() } = {}) {
  const t = outTrip(trip);
  const tz = t.place.tz;
  const dt = (day, time) => (time ? `${tz ? `;TZID=${tz}` : ''}:${day.replace(/-/g, '')}T${time.replace(':', '')}00` : `;VALUE=DATE:${day.replace(/-/g, '')}`);
  const now = stamp.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Satchel//Trips//EN', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:${icsText(t.name)}`];
  if (t.start) {
    lines.push('BEGIN:VEVENT', `UID:trip-${t.id}@chow`, `DTSTAMP:${now}`, `DTSTART;VALUE=DATE:${t.start.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${nextDay(t.end || t.start).replace(/-/g, '')}`, `SUMMARY:${icsText(t.name)}`);
    if (t.place.name) lines.push(`LOCATION:${icsText(t.place.name)}`);
    lines.push('TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  for (const s of stops) {
    if (!s.day) continue;
    lines.push('BEGIN:VEVENT', `UID:stop-${s.id}@chow`, `DTSTAMP:${now}`, `DTSTART${dt(s.day, s.time)}`);
    if (s.time && (s.endTime || s.endDay)) lines.push(`DTEND${dt(s.endDay || s.day, s.endTime || s.time)}`);
    else if (!s.time) lines.push(`DTEND;VALUE=DATE:${nextDay(s.endDay || s.day).replace(/-/g, '')}`);
    lines.push(`SUMMARY:${icsText(s.title)}`);
    const where = [s.place.name, s.place.address].filter(Boolean).join(', ');
    if (where) lines.push(`LOCATION:${icsText(where)}`);
    if (s.place.lat != null) lines.push(`GEO:${s.place.lat};${s.place.lng}`);
    const desc = [s.ref ? `Booking: ${s.ref}` : '', s.dest.name ? `To: ${s.dest.name}` : '', s.notes].filter(Boolean).join('\n');
    if (desc) lines.push(`DESCRIPTION:${icsText(desc)}`);
    lines.push(`URL:${origin}/#/trips/${t.id}`, 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

// ---------- Routes ----------

// A flight booking goes in the Flight log too (src/flightsync.js). Never fails the booking.
async function toLog(env, household, user, stop) {
  if (!stop || stop.kind !== 'flight') return;
  try { if (await syncStopToLog(env, household, user, stop)) await flightsChanged(env); } catch (e) { console.warn('plan -> flight log', e && e.message); }
}

// Adds a cleaned stop to a trip (used by the plan and by email-in). -> the stop.
export async function insertStop(env, trip, b, user = null) {
  const s = cleanStop(b);
  const t = Date.now();
  const sid = newId();
  await env.DB.prepare('INSERT INTO trip_stops (id, trip, day, time, end_day, end_time, kind, title, place, dest, ref, notes, files, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(sid, trip, s.day, s.time, s.end_day, s.end_time, s.kind, s.title, s.place, s.dest, s.ref, s.notes, '[]', s.position, t, t).run();
  await bump(env, trip);
  await toLog(env, null, user, { id: sid, trip, ...s });
  return outStop({ id: sid, trip, ...s });
}

export const tripRoutes = {
  'GET /api/v1/trips': async (req, env, ctx, p, url) => {
    const household = await pickHousehold(env, ctx, url.searchParams.get('household'));
    if (!household) return error(404, 'no_household', 'No such household');
    const rows = (await env.DB.prepare(`SELECT t.*, (SELECT COUNT(*) FROM trip_items i WHERE i.trip = t.id) AS items, (SELECT COUNT(*) FROM trip_items i WHERE i.trip = t.id AND i.packed = 1) AS packed,
      (SELECT COUNT(*) FROM trip_stops s WHERE s.trip = t.id) AS stops FROM trips t WHERE t.household = ? ORDER BY t.start_day IS NULL, t.start_day DESC LIMIT 300`).bind(household).all()).results;
    return json({ household, trips: rows.map((r) => ({ ...outTrip(r), items: r.items, packed: r.packed, stops: r.stops })) });
  },
  'POST /api/v1/trips': async (req, env, ctx) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'cook');
    if (!household) return error(403, 'not_allowed', 'You need to be a cook in this household to plan trips');
    const c = cleanTrip(b);
    if (!c.name) c.name = (parseJSON(c.place, {}).name) || 'New trip';
    const t = Date.now();
    const id = newId();
    await env.DB.prepare('INSERT INTO trips (id, household, name, place, start_day, end_day, travellers, activities, notes, settings, rev, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)')
      .bind(id, household, c.name, c.place, c.start_day, c.end_day, c.travellers, c.activities, c.notes, c.settings, ctx.user.email, t, t).run();
    if (Array.isArray(b.items) && b.items.length) await insertItems(env, id, b.items);
    if (ctx.waitUntil) ctx.waitUntil(tripTasks(env, ctx.user, id).catch(() => 0));
    return json({ trip: outTrip({ id, household, ...c, rev: 1, updated_at: t }) }, { status: 201 });
  },
  'GET /api/v1/trips/:id': async (req, env, ctx, { id }) => {
    const { trip, fail } = await tripFor(env, ctx, id);
    if (fail) return fail;
    const shares = (await env.DB.prepare('SELECT token, created_at, expires_at FROM trip_shares WHERE trip = ?').bind(id).all()).results;
    const role = tripRole(ctx.user, trip);
    const inHousehold = !!roleIn(ctx.user, trip.household);
    return json({ trip: outTrip(trip), role, inHousehold, items: await itemsOf(env, id), stops: await stopsOf(env, id), shares: inHousehold ? shares : [] });
  },
  'GET /api/v1/trips/:id/rev': async (req, env, ctx, { id }) => {
    const t = await env.DB.prepare('SELECT id, household, rev FROM trips WHERE id = ?').bind(id).first();
    if (!t || needTrip(ctx, t, 'viewer')) return error(404, 'not_found', 'No such trip');
    return json({ rev: t.rev });
  },
  'PUT /api/v1/trips/:id': async (req, env, ctx, { id }) => {
    const { trip, fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const c = cleanTrip(await body(req), trip);
    await env.DB.prepare('UPDATE trips SET name = ?, place = ?, start_day = ?, end_day = ?, travellers = ?, activities = ?, notes = ?, settings = ?, rev = rev + 1, updated_at = ? WHERE id = ?')
      .bind(c.name || trip.name, c.place, c.start_day, c.end_day, c.travellers, c.activities, c.notes, c.settings, Date.now(), id).run();
    return json({ trip: outTrip(await env.DB.prepare('SELECT * FROM trips WHERE id = ?').bind(id).first()) });
  },
  'DELETE /api/v1/trips/:id': async (req, env, ctx, { id }) => {
    const { fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const keys = (await env.FILES.list({ prefix: `trip/${id}/` })).objects.map((o) => o.key);
    if (keys.length) await env.FILES.delete(keys);
    await env.DB.batch(['trip_items', 'trip_stops', 'trip_shares'].map((t) => env.DB.prepare(`DELETE FROM ${t} WHERE trip = ?`).bind(id)).concat(env.DB.prepare('DELETE FROM trips WHERE id = ?').bind(id)));
    return json({ ok: true });
  },

  // Packing list
  'POST /api/v1/trips/:id/items': async (req, env, ctx, { id }) => {
    const { fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const b = await body(req);
    if (b.replace) await env.DB.prepare('DELETE FROM trip_items WHERE trip = ?').bind(id).run();
    await insertItems(env, id, Array.isArray(b.items) ? b.items : [b]);
    await bump(env, id);
    return json({ items: await itemsOf(env, id) }, { status: 201 });
  },
  'PUT /api/v1/trip-items/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await childFor(env, ctx, 'trip_items', id, 'cook');
    if (fail) return fail;
    await editItem(env, row, await body(req));
    await bump(env, row.trip);
    return json({ item: outItem(await env.DB.prepare('SELECT * FROM trip_items WHERE id = ?').bind(id).first()) });
  },
  'DELETE /api/v1/trip-items/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await childFor(env, ctx, 'trip_items', id, 'cook');
    if (fail) return fail;
    await env.DB.prepare('DELETE FROM trip_items WHERE id = ?').bind(id).run();
    await bump(env, row.trip);
    return json({ ok: true });
  },
  // Several changes at once (offline ticks): [{ op: 'put'|'delete'|'add', id, item, at }]
  // Packing that learns: compares this list with the household's last 5 finished trips.
  // drop = on this list, but on 2+ past lists and never ticked as packed there.
  // add = ticked as packed on 2+ past trips, but not on this list.
  'GET /api/v1/trips/:id/learn': async (req, env, ctx, { id }) => {
    const { trip, fail } = await tripFor(env, ctx, id);
    if (fail) return fail;
    const before = trip.start_day || '9999-12-31';
    const past = (await env.DB.prepare(`SELECT id FROM trips WHERE household = ? AND id != ? AND end_day IS NOT NULL AND end_day < ?
      AND EXISTS (SELECT 1 FROM trip_items i WHERE i.trip = trips.id AND i.packed = 1) ORDER BY end_day DESC LIMIT 5`).bind(trip.household, id, before).all()).results;
    if (past.length < 2) return json({ trips: past.length, drop: [], add: [] });
    const here = (await env.DB.prepare('SELECT name FROM trip_items WHERE trip = ?').bind(id).all()).results;
    const mine = new Set(here.map((r) => r.name.trim().toLowerCase()));
    const seen = new Map(); // name -> { name, category, onList, packed }
    // One query for all the past trips (was one per trip).
    const rows = (await env.DB.prepare(`SELECT trip, name, category, MAX(packed) AS packed FROM trip_items WHERE trip IN (${past.map(() => '?').join(',')}) GROUP BY trip, lower(trim(name))`).bind(...past.map((t) => t.id)).all()).results;
    for (const r of rows) {
      const k = r.name.trim().toLowerCase();
      const e = seen.get(k) || { name: r.name.trim(), category: r.category, onList: 0, packed: 0 };
      e.onList += 1; if (r.packed) e.packed += 1;
      seen.set(k, e);
    }
    const drop = [], add = [];
    for (const [k, e] of seen) {
      if (mine.has(k) && e.onList >= 2 && e.packed === 0) drop.push({ name: e.name, trips: e.onList });
      if (!mine.has(k) && e.packed >= 2) add.push({ name: e.name, category: e.category, trips: e.packed });
    }
    const by = (a, b) => b.trips - a.trips || a.name.localeCompare(b.name);
    return json({ trips: past.length, drop: drop.sort(by).slice(0, 12), add: add.sort(by).slice(0, 12) });
  },
  'POST /api/v1/trips/:id/batch': async (req, env, ctx, { id }) => {
    const { fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const ops = (await body(req)).ops;
    if (!Array.isArray(ops)) return error(400, 'ops', 'Send ops');
    const adds = [];
    for (const op of ops.slice(0, 500)) {
      if (op.op === 'add') { adds.push({ ...(op.item || {}), id: op.id || (op.item && op.item.id) }); continue; }
      const row = await env.DB.prepare('SELECT * FROM trip_items WHERE id = ? AND trip = ?').bind(op.id, id).first();
      if (!row) continue;
      if (op.op === 'delete') await env.DB.prepare('DELETE FROM trip_items WHERE id = ?').bind(op.id).run();
      else if (op.op === 'put' && !(op.at && row.updated_at > op.at)) await editItem(env, row, op.item || {});
    }
    if (adds.length) await insertItems(env, id, adds);
    await bump(env, id);
    const t = await env.DB.prepare('SELECT rev FROM trips WHERE id = ?').bind(id).first();
    return json({ items: await itemsOf(env, id), rev: t.rev });
  },
  // Untick everything (packed or "going home"), e.g. to reuse a list.
  'POST /api/v1/trips/:id/reset': async (req, env, ctx, { id }) => {
    const { fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const which = (await body(req)).which === 'back' ? 'back' : 'packed';
    await env.DB.prepare(`UPDATE trip_items SET ${which} = 0, updated_at = ? WHERE trip = ?`).bind(Date.now(), id).run();
    await bump(env, id);
    return json({ items: await itemsOf(env, id) });
  },
  // "Still to buy" items -> a Satchel shopping list.
  'POST /api/v1/trips/:id/to-list': async (req, env, ctx, { id }) => {
    const { trip, fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const b = await body(req);
    const list = await env.DB.prepare('SELECT * FROM lists WHERE id = ?').bind(clean(b.list, 80)).first();
    if (!list || list.household !== trip.household) return error(404, 'no_list', 'No such shopping list');
    const buy = (await itemsOf(env, id)).filter((i) => i.buy);
    if (!buy.length) return json({ added: 0 });
    await addItems(env, list.id, buy.map((i) => ({ note: `${i.qty > 1 ? `${i.qty} × ` : ''}${i.name} (for ${trip.name})` })));
    return json({ added: buy.length, list: list.id });
  },

  // Plan
  'POST /api/v1/trips/:id/stops': async (req, env, ctx, { id }) => {
    const { fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const s = cleanStop(await body(req));
    if (!s.title) return error(400, 'title', 'Give it a name');
    const t = Date.now();
    const sid = newId();
    await env.DB.prepare('INSERT INTO trip_stops (id, trip, day, time, end_day, end_time, kind, title, place, dest, ref, notes, files, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(sid, id, s.day, s.time, s.end_day, s.end_time, s.kind, s.title, s.place, s.dest, s.ref, s.notes, '[]', s.position, t, t).run();
    await bump(env, id);
    if (s.kind === 'flight' && ctx.waitUntil) ctx.waitUntil(tripTasks(env, ctx.user, id).catch(() => 0));
    await toLog(env, null, ctx.user.email, { id: sid, trip: id, ...s });
    return json({ stop: outStop({ id: sid, trip: id, ...s }) }, { status: 201 });
  },
  'PUT /api/v1/trip-stops/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await childFor(env, ctx, 'trip_stops', id, 'cook');
    if (fail) return fail;
    const s = cleanStop(await body(req), row);
    await env.DB.prepare('UPDATE trip_stops SET day = ?, time = ?, end_day = ?, end_time = ?, kind = ?, title = ?, place = ?, dest = ?, ref = ?, notes = ?, position = ?, updated_at = ? WHERE id = ?')
      .bind(s.day, s.time, s.end_day, s.end_time, s.kind, s.title || row.title, s.place, s.dest, s.ref, s.notes, s.position, Date.now(), id).run();
    await bump(env, row.trip);
    const saved = await env.DB.prepare('SELECT * FROM trip_stops WHERE id = ?').bind(id).first();
    await toLog(env, row.household, ctx.user.email, saved);
    return json({ stop: outStop(saved) });
  },
  'DELETE /api/v1/trip-stops/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await childFor(env, ctx, 'trip_stops', id, 'cook');
    if (fail) return fail;
    const keys = parseJSON(row.files, []).map((f) => f.key);
    if (keys.length) await env.FILES.delete(keys);
    await env.DB.prepare('DELETE FROM trip_stops WHERE id = ?').bind(id).run();
    if (row.kind === 'flight') await stopDeleted(env, id).catch((e) => console.warn('flight log', e && e.message));
    await bump(env, row.trip);
    return json({ ok: true });
  },
  // Attach a file (ticket, booking PDF, photo). Body = the file; x-file-name = its name.
  'POST /api/v1/trip-stops/:id/assets': async (req, env, ctx, { id }) => {
    const { row, fail } = await childFor(env, ctx, 'trip_stops', id, 'cook');
    if (fail) return fail;
    const type = String(req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!FILE_TYPES[type]) return error(415, 'bad_type', 'Attach a PDF, a picture, a Wallet pass or a text file');
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength > MAX_FILE) return error(413, 'too_big', 'Files can be up to 10 MB');
    const files = parseJSON(row.files, []);
    if (files.length >= 20) return error(400, 'too_many', '20 files per item at most');
    const name = clean(decodeURIComponent(req.headers.get('x-file-name') || ''), 120) || `file.${FILE_TYPES[type]}`;
    const fid = newId().slice(0, 12);
    const key = `trip/${row.trip}/${fid}.${FILE_TYPES[type]}`;
    await env.FILES.put(key, bytes, { httpMetadata: { contentType: type } });
    files.push({ id: fid, key, name, type, size: bytes.byteLength });
    await env.DB.prepare('UPDATE trip_stops SET files = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(files), Date.now(), id).run();
    await bump(env, row.trip);
    return json({ files }, { status: 201 });
  },
  'DELETE /api/v1/trip-stops/:id/assets/:file': async (req, env, ctx, { id, file }) => {
    const { row, fail } = await childFor(env, ctx, 'trip_stops', id, 'cook');
    if (fail) return fail;
    const files = parseJSON(row.files, []);
    const f = files.find((x) => x.id === file);
    if (f) await env.FILES.delete(f.key);
    const rest = files.filter((x) => x.id !== file);
    await env.DB.prepare('UPDATE trip_stops SET files = ? WHERE id = ?').bind(JSON.stringify(rest), id).run();
    await bump(env, row.trip);
    return json({ files: rest });
  },
  'GET /api/v1/trip-files/:trip/:file': async (req, env, ctx, { trip, file }) => {
    const { fail } = await tripFor(env, ctx, trip);
    if (fail) return fail;
    const stops = await stopsOf(env, trip);
    const f = stops.flatMap((s) => s.files).find((x) => x.id === file);
    return f ? serveFile(env, f.key, f.name) : error(404, 'not_found', 'No such file');
  },

  // People: share one trip with someone outside the household (a travel buddy), through
  // Collar scope trip:<id>. 'cook' = can edit the plan and packing, 'viewer' = can look.
  // Only household cooks and up manage people; trip people can't add others.
  'GET /api/v1/trips/:id/people': async (req, env, ctx, { id }) => {
    const { trip, fail } = await tripFor(env, ctx, id);
    if (fail) return fail;
    if (!env.COLLAR) return json({ people: [] });
    const list = await env.COLLAR.listMembers(`trip:${id}`);
    const people = ((list && list.members) || []).map((m) => ({ userId: m.userId, email: m.email, name: m.name || '', role: m.role === 'cook' ? 'cook' : 'viewer' }));
    return json({ people, canManage: rank(roleIn(ctx.user, trip.household)) >= rank('cook') });
  },
  'POST /api/v1/trips/:id/people': async (req, env, ctx, { id }) => {
    const { trip, fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    if (rank(roleIn(ctx.user, trip.household)) < rank('cook')) return error(403, 'not_allowed', 'Only the household can share this trip');
    const b = await body(req);
    const email = String(b.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return error(400, 'email', 'Give an email address');
    const role = b.role === 'viewer' ? 'viewer' : 'cook';
    const r = await env.COLLAR.invite({ email, name: clean(b.name, 80), scope: `trip:${id}`, role });
    if (r && r.ok === false) return error(400, r.code || 'invite', r.error || 'Could not add them');
    return json({ ok: true }, { status: 201 });
  },
  'PUT /api/v1/trips/:id/people/:userId': async (req, env, ctx, { id, userId }) => {
    const { trip, fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    if (rank(roleIn(ctx.user, trip.household)) < rank('cook')) return error(403, 'not_allowed', 'Only the household can change this');
    const role = (await body(req)).role === 'viewer' ? 'viewer' : 'cook';
    await env.COLLAR.setRole({ userId, scope: `trip:${id}`, role });
    return json({ ok: true });
  },
  'DELETE /api/v1/trips/:id/people/:userId': async (req, env, ctx, { id, userId }) => {
    const { trip, fail } = await tripFor(env, ctx, id);
    if (fail) return fail;
    // Household cooks remove anyone; a trip person can remove themselves (leave the trip).
    if (rank(roleIn(ctx.user, trip.household)) < rank('cook') && userId !== ctx.user.userId) return error(403, 'not_allowed', 'Only the household can change this');
    await env.COLLAR.removeRole({ userId, scope: `trip:${id}` });
    return json({ ok: true });
  },
  // Trips shared with me (outside my households).
  'GET /api/v1/trips-shared': async (req, env, ctx) => {
    const ids = Object.keys(ctx.user.scopes || {}).filter((k) => k.startsWith('trip:')).map((k) => k.slice(5)).slice(0, 100);
    if (!ids.length) return json({ trips: [] });
    const rows = (await env.DB.prepare(`SELECT * FROM trips WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all()).results;
    return json({ trips: rows.filter((t) => tripRole(ctx.user, t)).map((t) => ({ ...outTrip(t), role: tripRole(ctx.user, t) })) });
  },

  // Share links (read-only plan + calendar feed)
  'POST /api/v1/trips/:id/shares': async (req, env, ctx, { id }) => {
    const { fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    const days = num((await body(req)).days);
    const tok = token('', 24);
    const t = Date.now();
    await env.DB.prepare('INSERT INTO trip_shares (token, trip, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(tok, id, ctx.user.email, t, days > 0 ? t + days * 86400e3 : null).run();
    return json({ token: tok, created_at: t, expires_at: days > 0 ? t + days * 86400e3 : null }, { status: 201 });
  },
  'DELETE /api/v1/trips/:id/shares/:token': async (req, env, ctx, { id, token: tok }) => {
    const { fail } = await tripFor(env, ctx, id, 'cook');
    if (fail) return fail;
    await env.DB.prepare('DELETE FROM trip_shares WHERE token = ? AND trip = ?').bind(tok, id).run();
    return json({ ok: true });
  },
  // The calendar file for people signed in (subscribe with the share link's feed instead).
  'GET /api/v1/trips/:id/calendar': async (req, env, ctx, { id }, url) => {
    const { trip, fail } = await tripFor(env, ctx, id);
    if (fail) return fail;
    return new Response(tripIcs(trip, await stopsOf(env, id), { origin: siteOrigin(url) }), { headers: { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'attachment; filename="trip.ics"', 'cache-control': 'no-store' } });
  },

  // Packing templates
  'GET /api/v1/pack-templates': async (req, env, ctx, p, url) => {
    const household = await pickHousehold(env, ctx, url.searchParams.get('household'));
    if (!household) return error(404, 'no_household', 'No such household');
    const rows = (await env.DB.prepare('SELECT * FROM pack_templates WHERE household = ? ORDER BY name COLLATE NOCASE').bind(household).all()).results;
    return json({ templates: rows.map((r) => ({ id: r.id, name: r.name, items: parseJSON(r.items, []), updatedAt: r.updated_at })) });
  },
  'POST /api/v1/pack-templates': async (req, env, ctx) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'cook');
    if (!household) return error(403, 'not_allowed', 'You need to be a cook in this household');
    const name = clean(b.name, 80);
    if (!name) return error(400, 'name', 'Give the template a name');
    const t = Date.now();
    const id = newId();
    await env.DB.prepare('INSERT INTO pack_templates (id, household, name, items, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, household, name, JSON.stringify(cleanTemplateItems(b.items)), t, t).run();
    return json({ template: { id, name, items: cleanTemplateItems(b.items) } }, { status: 201 });
  },
  'PUT /api/v1/pack-templates/:id': async (req, env, ctx, { id }) => {
    const r = await env.DB.prepare('SELECT * FROM pack_templates WHERE id = ?').bind(id).first();
    if (!r) return error(404, 'not_found', 'No such template');
    const deny = need(ctx, r.household, 'cook');
    if (deny) return deny;
    const b = await body(req);
    const name = b.name !== undefined ? clean(b.name, 80) || r.name : r.name;
    const items = b.items !== undefined ? JSON.stringify(cleanTemplateItems(b.items)) : r.items;
    await env.DB.prepare('UPDATE pack_templates SET name = ?, items = ?, updated_at = ? WHERE id = ?').bind(name, items, Date.now(), id).run();
    return json({ template: { id, name, items: parseJSON(items, []) } });
  },
  'DELETE /api/v1/pack-templates/:id': async (req, env, ctx, { id }) => {
    const r = await env.DB.prepare('SELECT household FROM pack_templates WHERE id = ?').bind(id).first();
    if (!r) return json({ ok: true });
    const deny = need(ctx, r.household, 'cook');
    if (deny) return deny;
    await env.DB.prepare('DELETE FROM pack_templates WHERE id = ?').bind(id).run();
    return json({ ok: true });
  },
};

export function cleanTemplateItems(v) {
  return (Array.isArray(v) ? v : []).slice(0, 400).map((i) => ({
    name: clean(i && i.name, 120), category: clean(i && i.category, 40) || 'Other', qty: Math.max(0.1, Math.min(99, num(i && i.qty) || 1)), who: i && i.who === 'shared' ? 'shared' : 'each',
    per: ['trip', 'night', 'day', 'person'].includes(i && i.per) ? i.per : 'trip', max: int(i && i.max) || null,
    when: (Array.isArray(i && i.when) ? i.when : []).map((w) => clean(w, 30)).filter(Boolean).slice(0, 6),
  })).filter((i) => i.name);
}

// ---------- Share links (no sign-in) ----------

export const tripPublicRoutes = {
  'GET /api/public/trip/:token': async (req, env, ctx, { token: tok }) => {
    const trip = await shareRow(env, tok);
    if (!trip) return error(404, 'not_found', 'This link has expired or was removed');
    const t = outTrip(trip);
    delete t.settings; delete t.household;
    const stops = (await stopsOf(env, trip.id)).map((s) => ({ ...s, files: s.files.map((f) => ({ id: f.id, name: f.name, type: f.type, size: f.size })) }));
    return json({ trip: t, stops }, { cache: 'private, max-age=60' });
  },
  'GET /api/public/trip/:token/file/:file': async (req, env, ctx, { token: tok, file }) => {
    const trip = await shareRow(env, tok);
    if (!trip) return error(404, 'not_found', 'This link has expired or was removed');
    const f = (await stopsOf(env, trip.id)).flatMap((s) => s.files).find((x) => x.id === file);
    return f ? serveFile(env, f.key, f.name) : error(404, 'not_found', 'No such file');
  },
  'GET /api/public/trip/:token/calendar.ics': async (req, env, ctx, { token: tok }, url) => {
    const trip = await shareRow(env, tok);
    if (!trip) return error(404, 'not_found', 'This link has expired or was removed');
    return new Response(tripIcs(trip, await stopsOf(env, trip.id), { origin: siteOrigin(url) }), { headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=300' } });
  },
};
