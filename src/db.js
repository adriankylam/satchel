// D1 schema and migrations. The Worker applies them itself on first use (one cheap read per
// isolate after that), so a deploy never needs a separate migration step.
// Rules: only add numbered migrations at the end, never edit an old one, and keep each one
// backward compatible (add columns/tables; don't drop what running code reads).
//
// Read budget (the D1 free read limit is shared by every app on the account):
//   - Recipes, organisers, foods, units, labels and cookbooks are "the library". Every row
//     carries rev (one counter for the whole library, in meta 'rev'), and browsers keep a copy
//     and ask "changed since rev N", so a normal load reads only changed rows. Search and
//     filters run in the browser on that copy.
//   - Meal plans are read by household and date range (index), shopping lists by list id, and
//     an open list polls only its own row's rev.
//   - No COUNT(*) per request: counts the Home Assistant API needs come from small tables.

export const MIGRATIONS = [
  // 1: first version
  [
    `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`,
    `INSERT OR IGNORE INTO meta (key, value) VALUES ('rev', '0')`,
    // Households share recipes but each has its own meal plan, shopping lists and settings.
    // Roles in a household are kept in Collar (scope = household id).
    `CREATE TABLE IF NOT EXISTS households (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    // Each person's own settings (display name, default household, units...), made on first
    // sign-in. Who may sign in is in Collar.
    `CREATE TABLE IF NOT EXISTS users (
      email TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', prefs TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL, last_seen INTEGER)`,
    // Recipes. data = the whole recipe as JSON (see src/recipes.js clean()); the other columns
    // are copies used for lists, sync and lookups.
    `CREATE TABLE IF NOT EXISTS recipes (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, household TEXT NOT NULL, name TEXT NOT NULL,
      data TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '{}', image TEXT, rating REAL, ratings INTEGER NOT NULL DEFAULT 0,
      last_made TEXT, created_at INTEGER NOT NULL, created_by TEXT, updated_at INTEGER NOT NULL,
      rev INTEGER NOT NULL, mealie_id TEXT, source_url TEXT)`,
    `CREATE INDEX IF NOT EXISTS recipes_rev ON recipes(rev)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS recipes_mealie ON recipes(mealie_id) WHERE mealie_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS recipes_source ON recipes(source_url) WHERE source_url IS NOT NULL`,
    // Categories, tags and tools (kind = category | tag | tool).
    `CREATE TABLE IF NOT EXISTS orgs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, slug TEXT NOT NULL,
      on_hand INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL, mealie_id TEXT,
      UNIQUE (kind, slug))`,
    `CREATE INDEX IF NOT EXISTS orgs_mealie ON orgs(mealie_id) WHERE mealie_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS orgs_rev ON orgs(rev)`,
    // Ingredient foods and units. aliases: JSON array of other names the parser accepts.
    `CREATE TABLE IF NOT EXISTS foods (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, plural TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
      label TEXT, aliases TEXT NOT NULL DEFAULT '[]', on_hand INTEGER NOT NULL DEFAULT 0,
      rev INTEGER NOT NULL, mealie_id TEXT)`,
    `CREATE INDEX IF NOT EXISTS foods_rev ON foods(rev)`,
    `CREATE INDEX IF NOT EXISTS foods_name ON foods(name COLLATE NOCASE)`,
    `CREATE TABLE IF NOT EXISTS units (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, plural TEXT NOT NULL DEFAULT '', abbrev TEXT NOT NULL DEFAULT '',
      plural_abbrev TEXT NOT NULL DEFAULT '', use_abbrev INTEGER NOT NULL DEFAULT 0, fraction INTEGER NOT NULL DEFAULT 1,
      description TEXT NOT NULL DEFAULT '', aliases TEXT NOT NULL DEFAULT '[]', rev INTEGER NOT NULL, mealie_id TEXT)`,
    `CREATE INDEX IF NOT EXISTS units_rev ON units(rev)`,
    `CREATE INDEX IF NOT EXISTS units_name ON units(name COLLATE NOCASE)`,
    // Shopping labels (aisles), shared by every household.
    `CREATE TABLE IF NOT EXISTS labels (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#8a94a6',
      rev INTEGER NOT NULL, mealie_id TEXT)`,
    `CREATE INDEX IF NOT EXISTS labels_rev ON labels(rev)`,
    // Cookbooks: a saved filter (query JSON: categories, tags, tools, foods, require all...).
    `CREATE TABLE IF NOT EXISTS cookbooks (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, name TEXT NOT NULL, slug TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0, public INTEGER NOT NULL DEFAULT 0,
      query TEXT NOT NULL DEFAULT '{}', rev INTEGER NOT NULL, mealie_id TEXT)`,
    `CREATE INDEX IF NOT EXISTS cookbooks_rev ON cookbooks(rev)`,
    // Rows taken out of the library, so other browsers drop them on their next sync.
    `CREATE TABLE IF NOT EXISTS gone (kind TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, PRIMARY KEY (kind, id))`,
    `CREATE INDEX IF NOT EXISTS gone_rev ON gone(rev)`,
    // Per person: favourites and their own star rating.
    `CREATE TABLE IF NOT EXISTS user_recipes (
      email TEXT NOT NULL, recipe TEXT NOT NULL, favourite INTEGER NOT NULL DEFAULT 0, rating REAL,
      PRIMARY KEY (email, recipe))`,
    `CREATE INDEX IF NOT EXISTS user_recipes_recipe ON user_recipes(recipe)`,
    `CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY, recipe TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL, at INTEGER NOT NULL, edited_at INTEGER)`,
    `CREATE INDEX IF NOT EXISTS comments_recipe ON comments(recipe, at)`,
    // The recipe's timeline: made it, notes, system events (imported, edited).
    `CREATE TABLE IF NOT EXISTS timeline (
      id TEXT PRIMARY KEY, recipe TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '', image TEXT, at INTEGER NOT NULL, email TEXT, household TEXT)`,
    `CREATE INDEX IF NOT EXISTS timeline_recipe ON timeline(recipe, at)`,
    `CREATE INDEX IF NOT EXISTS timeline_household ON timeline(household, at)`,
    // Meal plan entries. type: breakfast, lunch, dinner, side, snack, drink, dessert.
    // num is a small whole-number id for the Mealie-compatible API.
    `CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY, num INTEGER, household TEXT NOT NULL, day TEXT NOT NULL, type TEXT NOT NULL,
      recipe TEXT, title TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
      created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS plans_day ON plans(household, day)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS plans_num ON plans(num)`,
    // Meal plan rules: which recipes "random" may pick for a day and meal type.
    `CREATE TABLE IF NOT EXISTS plan_rules (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, day TEXT NOT NULL DEFAULT 'any', type TEXT NOT NULL DEFAULT 'any',
      query TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS plan_rules_household ON plan_rules(household)`,
    // Shopping lists and items. rev on the list goes up on every change to it or its items, so
    // an open list polls one row.
    `CREATE TABLE IF NOT EXISTS lists (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, name TEXT NOT NULL, label_order TEXT NOT NULL DEFAULT '[]',
      recipes TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, mealie_id TEXT)`,
    `CREATE INDEX IF NOT EXISTS lists_household ON lists(household)`,
    `CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY, list TEXT NOT NULL, position REAL NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
      quantity REAL, unit TEXT, food TEXT, note TEXT NOT NULL DEFAULT '', label TEXT,
      refs TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL, checked_at INTEGER)`,
    `CREATE INDEX IF NOT EXISTS items_list ON items(list, position)`,
    // Links that open one recipe without signing in (/share/#token).
    `CREATE TABLE IF NOT EXISTS shares (
      token TEXT PRIMARY KEY, recipe TEXT NOT NULL, created_by TEXT, created_at INTEGER NOT NULL, expires_at INTEGER)`,
    `CREATE INDEX IF NOT EXISTS shares_recipe ON shares(recipe)`,
    // API tokens (Home Assistant and scripts): only a hash is kept.
    `CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, email TEXT NOT NULL, household TEXT NOT NULL,
      name TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER)`,
    `CREATE INDEX IF NOT EXISTS tokens_email ON tokens(email)`,
    // Webhooks: today's meal plan is sent to url once a day at hh:mm (household's time zone).
    `CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
      time TEXT NOT NULL DEFAULT '08:00', enabled INTEGER NOT NULL DEFAULT 1, last_sent TEXT, created_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS webhooks_household ON webhooks(household)`,
  ],
  // 2: the planner: trips (packing lists, itinerary, share links). Loyalty cards are kept on
  // the iPhone only (never here); the Wallet signing key lives in meta (wallet_*).
  [
    // A trip. place: { name, lat, lng, country } of the main destination. travellers: names.
    // rev goes up on every change to the trip, its packing list or its plan (one-row polling).
    `CREATE TABLE IF NOT EXISTS trips (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, name TEXT NOT NULL, place TEXT NOT NULL DEFAULT '{}',
      start_day TEXT, end_day TEXT, travellers TEXT NOT NULL DEFAULT '[]', activities TEXT NOT NULL DEFAULT '[]',
      notes TEXT NOT NULL DEFAULT '', settings TEXT NOT NULL DEFAULT '{}', rev INTEGER NOT NULL DEFAULT 1,
      created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS trips_household ON trips(household, start_day)`,
    // Packing list. person: '' = shared. packed = in the bag; back = packed again to go home;
    // buy = still to buy before the trip.
    `CREATE TABLE IF NOT EXISTS trip_items (
      id TEXT PRIMARY KEY, trip TEXT NOT NULL, person TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT 'Other',
      name TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 1, packed INTEGER NOT NULL DEFAULT 0, back INTEGER NOT NULL DEFAULT 0,
      buy INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS trip_items_trip ON trip_items(trip, position)`,
    // The plan: one row per booking, stop or note. kind: flight, train, transit, car, stay,
    // activity, food, note. place / to: { name, address, lat, lng, id }. files: R2 keys.
    `CREATE TABLE IF NOT EXISTS trip_stops (
      id TEXT PRIMARY KEY, trip TEXT NOT NULL, day TEXT, time TEXT, end_day TEXT, end_time TEXT, kind TEXT NOT NULL DEFAULT 'activity',
      title TEXT NOT NULL, place TEXT NOT NULL DEFAULT '{}', dest TEXT NOT NULL DEFAULT '{}', ref TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '[]', position REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS trip_stops_trip ON trip_stops(trip, day, time)`,
    // Read-only links to a trip's plan (/share/trip/#token) and its calendar feed.
    `CREATE TABLE IF NOT EXISTS trip_shares (
      token TEXT PRIMARY KEY, trip TEXT NOT NULL, created_by TEXT, created_at INTEGER NOT NULL, expires_at INTEGER)`,
    `CREATE INDEX IF NOT EXISTS trip_shares_trip ON trip_shares(trip)`,
    // Packing templates: items [{ name, category, qty, per, when }] (see public/assets/packing.js).
    `CREATE TABLE IF NOT EXISTS pack_templates (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, name TEXT NOT NULL, items TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS pack_templates_household ON pack_templates(household)`,
  ],
  // 3: Maps: saved places in lists. list: a list name ('Favourites', 'Coffee'...), or '_home' /
  // '_work'. place_id is Google's id (the only Google data kept long term); name, address and
  // the point are what the person saved, so the list still shows without asking Google.
  [
    `CREATE TABLE IF NOT EXISTS saved_places (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, list TEXT NOT NULL DEFAULT 'Favourites', place_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL, address TEXT NOT NULL DEFAULT '', lat REAL, lng REAL, note TEXT NOT NULL DEFAULT '',
      created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS saved_places_household ON saved_places(household, list)`,
  ],
  // 4: Flight log (Flights pages). from_airport / to_airport: a copy of the airport
  // { icao, iata, name, city, country, lat, lng, tz }; from_code / to_code: its IATA code (else
  // ICAO). All times are UTC ISO: departs / arrives (gate, actual or as booked), *_sched and
  // takeoff / landing for the detailed timetable. passengers: [{ name, seat, seatNo, seatClass,
  // reason, custom }]. track: R2 key of the flown path; track_km its length; manual_km typed in.
  // custom: values of the household's custom fields. source: 'satchel' or the import it came
  // from; source_key stops the same flight coming in twice.
  [
    `CREATE TABLE IF NOT EXISTS flights (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, day TEXT NOT NULL, precision TEXT NOT NULL DEFAULT 'day',
      from_airport TEXT, to_airport TEXT, from_code TEXT NOT NULL DEFAULT '', to_code TEXT NOT NULL DEFAULT '',
      departs TEXT, arrives TEXT, dep_sched TEXT, arr_sched TEXT, takeoff_sched TEXT, takeoff_actual TEXT, landing_sched TEXT, landing_actual TEXT,
      dep_terminal TEXT NOT NULL DEFAULT '', dep_gate TEXT NOT NULL DEFAULT '', arr_terminal TEXT NOT NULL DEFAULT '', arr_gate TEXT NOT NULL DEFAULT '',
      minutes INTEGER, distance_km INTEGER, manual_km INTEGER, track TEXT, track_km INTEGER,
      airline TEXT NOT NULL DEFAULT '', airline_code TEXT NOT NULL DEFAULT '', flight_no TEXT NOT NULL DEFAULT '',
      aircraft TEXT NOT NULL DEFAULT '', aircraft_code TEXT NOT NULL DEFAULT '', reg TEXT NOT NULL DEFAULT '', pnr TEXT NOT NULL DEFAULT '',
      passengers TEXT NOT NULL DEFAULT '[]', trip TEXT, note TEXT NOT NULL DEFAULT '', custom TEXT NOT NULL DEFAULT '{}',
      source TEXT NOT NULL DEFAULT 'satchel', source_key TEXT NOT NULL,
      created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS flights_household ON flights(household, day)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS flights_source ON flights(household, source_key)`,
    // Custom fields on flights (scope 'flight') or on each passenger ('passenger').
    // type: text, long, number, bool, date, select, multi, airport, airline, aircraft.
    `CREATE TABLE IF NOT EXISTS flight_fields (
      id TEXT PRIMARY KEY, household TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'flight', key TEXT NOT NULL, label TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text', required INTEGER NOT NULL DEFAULT 0, options TEXT NOT NULL DEFAULT '[]', def TEXT,
      rules TEXT NOT NULL DEFAULT '{}', position REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS flight_fields_key ON flight_fields(household, scope, key)`,
    // Public flight pages and calendar feeds. kind: 'page' or 'ics'. settings: what is shown.
    `CREATE TABLE IF NOT EXISTS flight_shares (
      token TEXT PRIMARY KEY, household TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'page', name TEXT NOT NULL DEFAULT '',
      settings TEXT NOT NULL DEFAULT '{}', created_by TEXT, created_at INTEGER NOT NULL, expires_at INTEGER)`,
    `CREATE INDEX IF NOT EXISTS flight_shares_household ON flight_shares(household)`,
    // Visited countries, per person. status: lived, visited, layover, wishlist.
    `CREATE TABLE IF NOT EXISTS visited_countries (
      person TEXT NOT NULL, code TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL,
      PRIMARY KEY (person, code))`,
  ],
  // 5: Maps live location links (/share/live/#token): one row per link, holding only the
  // latest position. kind: 'eta' (on the way to dest) or 'here' (where I am, for a while).
  [
    `CREATE TABLE IF NOT EXISTS live_shares (
      token TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'here', name TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT '',
      dest TEXT, lat REAL, lng REAL, accuracy REAL, heading REAL, eta TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS live_shares_owner ON live_shares(owner, expires_at)`,
  ],
  // 6: Flights and trip bookings kept in step (src/flightsync.js): stop = the trip_stops row this
  // flight goes with. watch: what the flight-day checks last saw (src/flightwatch.js):
  // { checks: [ms...], status, departs, gate, terminal }.
  [
    `ALTER TABLE flights ADD COLUMN stop TEXT`,
    `ALTER TABLE flights ADD COLUMN watch TEXT NOT NULL DEFAULT '{}'`,
    `CREATE INDEX IF NOT EXISTS flights_stop ON flights(stop)`,
    `CREATE INDEX IF NOT EXISTS flights_departs ON flights(departs)`,
  ],
];

let ready = null;
export function resetSchemaCache() { ready = null; }

export async function ensureSchema(db) {
  if (!db) throw new Error('The DB binding is missing');
  if (!ready) {
    ready = (async () => {
      let version = 0;
      try {
        const row = await db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).first();
        version = row ? Number(row.value) : 0;
      } catch { version = 0; }
      for (let i = version; i < MIGRATIONS.length; i++) {
        const stmts = MIGRATIONS[i].map((sql) => db.prepare(sql));
        stmts.push(db.prepare(`INSERT INTO meta (key, value) VALUES ('schema', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(String(i + 1)));
        await db.batch(stmts);
      }
    })().catch((err) => { ready = null; throw err; });
  }
  return ready;
}

// Library changes: one counter for recipes, organisers, foods, units, labels and cookbooks.
export async function nextRev(db, n = 1) {
  const row = await db.prepare(`UPDATE meta SET value = CAST(value AS INTEGER) + ? WHERE key = 'rev' RETURNING value`).bind(n).first();
  return Number(row.value);
}

export const newId = () => crypto.randomUUID();
export const now = () => Date.now();

export function slugify(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'recipe';
}

export function parseJSON(s, fallback) {
  if (s == null || s === '') return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}
