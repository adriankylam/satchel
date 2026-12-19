// Satchel for Adrian's other Workers, over service bindings (RPC, nothing on the internet):
//   ChowHome   the adrianlam.com home dashboard "Meals" and "Trips" cards (meals(), trips()), Kennel's
//              health card (health()) and usage card (usage()):
//              services: [{ binding: "CHOW", service: "satchel", entrypoint: "ChowHome" }]
//   ChowSave   Paws' "Save recipe" button: saveFromUrl({ url, email })
//              services: [{ binding: "CHOW", service: "satchel", entrypoint: "ChowSave" }]
//   ChowShop   Dogear's Shopping tab: lists(), list(id), rev(id), add(id, text), tick(itemId, checked), remove(itemId)
//              services: [{ binding: "CHOW", service: "satchel", entrypoint: "ChowShop" }]
//   ChowClock  Durable Object that wakes once per due webhook (no cron needed).
// Every method returns { ok: true, ... } or { ok: false, code, error, status }.

import { WorkerEntrypoint, DurableObject } from 'cloudflare:workers';
import { ensureSchema, parseJSON } from './db.js';
import { households, localDay } from './util.js';
import { tz, nextDue, runDue } from './households.js';
import { plansBetween, shift } from './plans.js';
import { scrape } from './scrape.js';
import { saveRecipe, fetchImage, addTimeline } from './library.js';
import { parseIngredient } from '../public/assets/ingredients.js';
import { ownerEmail } from './roles.js';
import { shopLists, shopList, shopRev, shopAdd, shopTick, shopRemove } from './shop.js';

import { ORIGIN } from './origin.js';
import { tripsFeed } from './tripsfeed.js';
import { usage } from './travel.js';
import { nextFlightCheck, runFlightChecks } from './flightwatch.js';

async function run(env, fn) {
  try {
    await ensureSchema(env.DB);
    const r = await fn();
    if (r && r.err) return { ok: false, status: r.err[0], code: r.err[1], error: r.err[2] };
    return { ok: true, ...r };
  } catch (err) {
    console.error('chow rpc', err && err.stack || err);
    return { ok: false, status: 503, code: 'unavailable', error: 'Satchel could not read its database right now' };
  }
}

// Meals for a household from today for `days` days, with recipe names and links.
// Trips that are under way or start within `days` days (most 60), soonest first, with
// packing progress and the first booking. A few small reads, all on indexed columns.
export async function tripsAhead(env, { household, days = 14, now = Date.now() } = {}) {
  const all = await households(env);
  const hh = all.find((h) => h.id === household) || all[0];
  const today = localDay(tz(hh), now);
  const to = shift(today, Math.max(0, Math.min(60, Number(days) || 14)));
  const rows = (await env.DB.prepare(`SELECT id, name, place, start_day, end_day FROM trips
    WHERE household = ? AND start_day IS NOT NULL AND start_day <= ? AND COALESCE(end_day, start_day) >= ?
    ORDER BY start_day LIMIT 5`).bind(hh.id, to, today).all()).results || [];
  const dayMs = (d) => Date.parse(`${d}T00:00:00Z`);
  const trips = [];
  for (const t of rows) {
    const [items, stops, bookings] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(packed), 0) AS packed, COALESCE(SUM(buy), 0) AS buy FROM trip_items WHERE trip = ?').bind(t.id).first(),
      env.DB.prepare(`SELECT kind, title, day, time FROM trip_stops WHERE trip = ? AND kind IN ('flight', 'train', 'transit', 'car', 'stay')
        ORDER BY day IS NULL, day, time IS NULL, time, position LIMIT 1`).bind(t.id).first(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM trip_stops WHERE trip = ? AND kind IN ('flight', 'train', 'transit', 'car', 'stay')`).bind(t.id).first(),
    ]);
    const place = parseJSON(t.place, {});
    const end = t.end_day || t.start_day;
    trips.push({
      id: t.id, name: t.name, place: place.name || '', start: t.start_day, end,
      days: Math.round((dayMs(t.start_day) - dayMs(today)) / 86400e3), nights: Math.max(0, Math.round((dayMs(end) - dayMs(t.start_day)) / 86400e3)),
      items: Number(items && items.n) || 0, packed: Number(items && items.packed) || 0, buy: Number(items && items.buy) || 0,
      bookings: Number(bookings && bookings.n) || 0,
      firstStop: stops ? { kind: stops.kind, title: stops.title, day: stops.day, time: stops.time } : null,
      url: `${ORIGIN}/#/trips/${t.id}`,
    });
  }
  return { household: { id: hh.id, name: hh.name }, today, trips, url: `${ORIGIN}/#/trips` };
}

export async function everythingAhead(env, { household, tripDays = 14, mealDays = 0, now = Date.now() } = {}) {
  const [t, m] = await Promise.all([
    tripsAhead(env, { household, days: tripDays, now }),
    mealDays > 0 ? mealsAhead(env, { household, days: mealDays, now }) : null,
  ]);
  return { household: t.household, today: t.today, trips: t.trips, tripsUrl: t.url, ...(m ? { meals: m.meals, mealsUrl: m.url } : {}) };
}

export async function mealsAhead(env, { household, days = 7, now = Date.now() } = {}) {
  const all = await households(env);
  const hh = all.find((h) => h.id === household) || all[0];
  const today = localDay(tz(hh), now);
  const to = shift(today, Math.max(0, Math.min(30, days) - 1));
  const plans = await plansBetween(env, hh.id, today, to);
  const ids = [...new Set(plans.map((p) => p.recipe).filter(Boolean))];
  const recipes = new Map();
  for (const id of ids) {
    const r = await env.DB.prepare('SELECT id, slug, name, image, summary FROM recipes WHERE id = ?').bind(id).first();
    if (r) recipes.set(id, r);
  }
  const ORDER = ['breakfast', 'lunch', 'dinner', 'side', 'snack', 'drink', 'dessert'];
  return {
    household: { id: hh.id, name: hh.name }, today, updated: new Date(now).toISOString(),
    meals: plans.sort((a, b) => (a.day + ORDER.indexOf(a.type)).localeCompare(b.day + ORDER.indexOf(b.type))).map((p) => {
      const r = p.recipe && recipes.get(p.recipe);
      const s = r ? parseJSON(r.summary, {}) : {};
      return { day: p.day, type: p.type, title: p.title || (r ? r.name : ''), note: p.text || '', recipe: r ? { name: r.name, url: `${ORIGIN}/#/r/${r.slug}`, totalMin: s.totalMin || null } : null };
    }),
    url: `${ORIGIN}/#/plan`,
  };
}

export class ChowHome extends WorkerEntrypoint {
  // { household, days } -> { household, today, meals: [{ day, type, title, note, recipe: { name, url, totalMin } }], url }
  meals(opts = {}) { return run(this.env, () => mealsAhead(this.env, opts)); }
  // { household } -> { trips: [next ones], soon: [today/tomorrow stops with leaveBy], away: [{ name, start, end }], url }
  trips(opts = {}) { return run(this.env, () => tripsFeed(this.env, opts)); }
  // Google Maps and PTV calls this month vs Google's free monthly caps (Kennel's usage card).
  usage() { return run(this.env, () => usage(this.env)); }
  // One call for everything Satchel adds to Kennel's weekly digest:
  // { household, tripDays, mealDays } -> { today, trips: [{ id, name, place, start, end, days, nights, items, packed, buy, bookings, firstStop, url }], tripsUrl, meals?, mealsUrl? }
  // (trips under way or starting within tripDays; meals only when mealDays > 0).
  ahead(opts = {}) { return run(this.env, () => everythingAhead(this.env, opts)); }
  // For Kennel's health card.
  health() {
    return run(this.env, async () => {
      const rev = await this.env.DB.prepare(`SELECT value FROM meta WHERE key = 'rev'`).first();
      const last = await this.env.DB.prepare('SELECT updated_at FROM recipes ORDER BY rev DESC LIMIT 1').first();
      return { rev: Number(rev && rev.value) || 0, lastChange: last ? new Date(last.updated_at).toISOString() : null };
    });
  }
}

// Dogear's Shopping tab. Dogear lets only its owner reach this binding, so it acts as Satchel's owner.
export class ChowShop extends WorkerEntrypoint {
  lists() { return run(this.env, () => shopLists(this.env)); }
  list(id) { return run(this.env, () => shopList(this.env, id)); }
  rev(id) { return run(this.env, () => shopRev(this.env, id)); }
  add(id, text) { return run(this.env, () => shopAdd(this.env, id, text)); }
  tick(itemId, checked) { return run(this.env, () => shopTick(this.env, itemId, checked)); }
  remove(itemId) { return run(this.env, () => shopRemove(this.env, itemId)); }
}

export class ChowSave extends WorkerEntrypoint {
  // Days away on trips (Paws flags parcels arriving then): { away: [{ name, start, end }] }
  away() { return run(this.env, async () => { const f = await tripsFeed(this.env, { leave: false }); return { away: f.away, url: f.url }; }); }
  // { url, email? } -> { slug, name, url, existed }
  saveFromUrl(input = {}) {
    return run(this.env, async () => {
      const env = this.env;
      const url = String(input.url || '');
      const dup = await env.DB.prepare('SELECT slug, name FROM recipes WHERE source_url = ? LIMIT 1').bind(url).first();
      if (dup) return { slug: dup.slug, name: dup.name, url: `${ORIGIN}/#/r/${dup.slug}`, existed: true };
      const r = await scrape(env, url);
      if (r.fail) {
        const b = await r.fail.json();
        return { err: [r.fail.status, b.code, b.error] };
      }
      const d = r.draft;
      const units = (await env.DB.prepare('SELECT id, name, plural, abbrev, plural_abbrev, aliases FROM units').all()).results;
      const foods = (await env.DB.prepare('SELECT id, name, plural, aliases FROM foods').all()).results;
      const ingredients = d.ingredientLines.map((line) => parseIngredient(line, { units, foods }));
      const hh = (await households(env))[0];
      const email = String(input.email || ownerEmail(env) || '').toLowerCase() || null;
      const row = await saveRecipe(env, { ...d, ingredients, categoriesNames: d.categories, tagsNames: d.tags, toolsNames: d.tools }, { household: hh.id, email });
      await addTimeline(env, row.id, hh.id, email, 'system', 'Saved from Paws', d.sourceUrl);
      if (d.imageUrl) {
        const key = await fetchImage(env, row.id, d.imageUrl);
        if (key) await env.DB.prepare('UPDATE recipes SET image = ? WHERE id = ?').bind(key, row.id).run();
      }
      return { slug: row.slug, name: row.name, url: `${ORIGIN}/#/r/${row.slug}`, existed: false };
    });
  }
}

// One instance ("clock"): its alarm is set to the next webhook or flight-day check due time.
export class ChowClock extends DurableObject {
  async schedule() {
    await ensureSchema(this.env.DB);
    const hooks = await nextDue(this.env);
    const flight = await nextFlightCheck(this.env).catch(() => null);
    const t = hooks == null ? flight : flight == null ? hooks : Math.min(hooks, flight);
    if (t == null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(t);
    return t;
  }
  async alarm() {
    await ensureSchema(this.env.DB);
    await runDue(this.env);
    await runFlightChecks(this.env).catch((e) => console.warn('flight checks', e && e.message));
    await this.schedule();
  }
}
