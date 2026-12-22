// The library: recipes, categories/tags/tools ("orgs"), foods, units, labels and cookbooks,
// plus the per-person bits on a recipe (favourite, rating, comments, timeline, share links).
// Everything here is shared by all households; editing needs the editor role in the recipe's
// household (recipes) or in any household (the rest).

import { bookName } from '../public/assets/sources.js';
import { json, error } from './lib/http.js';
import { safeFetch } from './lib/net.js';
import { nextRev, newId, slugify, parseJSON } from './db.js';
import { body, clean, text, num, int, token, householdIds, need, needAny, pickHousehold } from './util.js';
import { can, roleIn } from './roles.js';
import { guardPaused, retryAfter } from './lib/guard.js';
import { minutes } from '../public/assets/ingredients.js';

export const ORG_KINDS = ['category', 'tag', 'tool'];
export const MAX_IMAGE = 6 * 1024 * 1024;
const MAX_ASSET = 15 * 1024 * 1024;
export const IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' };
const NUTRITION = ['calories', 'carbohydrateContent', 'cholesterolContent', 'fatContent', 'fiberContent', 'proteinContent', 'saturatedFatContent', 'sodiumContent', 'sugarContent', 'transFatContent', 'unsaturatedFatContent'];

// ---------- Recipes: shape ----------

const ids = (v, n = 50) => (Array.isArray(v) ? [...new Set(v.map((x) => clean(x, 80)).filter(Boolean))].slice(0, n) : []);

// A recipe as stored (data column). Unknown fields are dropped.
export function cleanRecipe(r, base = {}) {
  const ingredients = (Array.isArray(r.ingredients) ? r.ingredients : []).slice(0, 300).map((i) => ({
    id: clean(i.id, 60) || newId(),
    title: clean(i.title, 120),
    quantity: num(i.quantity),
    quantityMax: num(i.quantityMax),
    unit: clean(i.unit, 80) || null,
    unitText: i.unit ? '' : clean(i.unitText, 40),
    food: clean(i.food, 80) || null,
    foodText: i.food ? '' : clean(i.foodText, 120),
    note: clean(i.note, 300),
    original: clean(i.original, 400),
    disableAmount: !!i.disableAmount,
    recipe: clean(i.recipe, 80) || null,
  }));
  const ingIds = new Set(ingredients.map((i) => i.id));
  const steps = (Array.isArray(r.steps) ? r.steps : []).slice(0, 200).map((s) => ({
    id: clean(s.id, 60) || newId(),
    title: clean(s.title, 120),
    text: text(s.text, 6000),
    ingredients: (Array.isArray(s.ingredients) ? s.ingredients : []).map((x) => clean(x, 60)).filter((x) => ingIds.has(x)),
    seconds: int(s.seconds),
  })).filter((s) => s.text || s.title);
  const nutrition = {};
  for (const k of NUTRITION) if (r.nutrition && r.nutrition[k] != null && String(r.nutrition[k]).trim()) nutrition[k] = clean(r.nutrition[k], 40);
  const settings = r.settings || {};
  const extras = {};
  if (r.extras && typeof r.extras === 'object') for (const [k, v] of Object.entries(r.extras).slice(0, 30)) if (clean(k, 60)) extras[clean(k, 60)] = clean(v, 500);
  return {
    name: clean(r.name, 200) || 'Untitled recipe',
    description: text(r.description, 4000),
    yieldText: clean(r.yieldText, 100),
    servings: num(r.servings) != null && num(r.servings) > 0 ? num(r.servings) : null,
    prepMin: minutes(r.prepMin), cookMin: minutes(r.cookMin), totalMin: minutes(r.totalMin), performMin: minutes(r.performMin),
    ingredients, steps,
    notes: (Array.isArray(r.notes) ? r.notes : []).slice(0, 30).map((n) => ({ title: clean(n.title, 120), text: text(n.text, 4000) })).filter((n) => n.title || n.text),
    nutrition,
    categories: ids(r.categories), tags: ids(r.tags), tools: ids(r.tools),
    sourceUrl: /^https?:\/\//i.test(String(r.sourceUrl || '')) ? clean(r.sourceUrl, 1000) : '',
    book: r.book && bookName(r.book.name) ? { name: bookName(r.book.name), page: clean(r.book.page, 20) } : null,
    settings: {
      public: !!settings.public, showNutrition: settings.showNutrition !== false, showAssets: !!settings.showAssets,
      disableComments: !!settings.disableComments, locked: !!settings.locked, landscape: !!settings.landscape,
    },
    extras,
    assets: base.assets || [],
    dateAdded: base.dateAdded || clean(r.dateAdded, 30) || new Date().toISOString().slice(0, 10),
  };
}

// What every browser keeps for the recipe list, search and filters.
export function summarize(id, slug, household, d, row = {}) {
  const words = [];
  for (const i of d.ingredients) words.push(i.foodText, i.note, i.original);
  return {
    id, slug, household, name: d.name,
    description: d.description.slice(0, 300),
    image: row.image || null,
    totalMin: d.totalMin != null ? d.totalMin : (d.prepMin || 0) + (d.cookMin || 0) + (d.performMin || 0) || null,
    servings: d.servings,
    categories: d.categories, tags: d.tags, tools: d.tools,
    foods: [...new Set(d.ingredients.map((i) => i.food).filter(Boolean))],
    text: words.filter(Boolean).join(' ').toLowerCase().slice(0, 1500),
    dateAdded: d.dateAdded,
    sourceUrl: d.sourceUrl || '',
    book: d.book ? d.book.name : '',
  };
}

function outSummary(r) {
  const s = parseJSON(r.summary, {});
  return { ...s, sourceUrl: s.sourceUrl != null ? s.sourceUrl : r.source_url || '', id: r.id, slug: r.slug, household: r.household, name: r.name, image: r.image, rating: r.rating, lastMade: r.last_made, createdAt: r.created_at, updatedAt: r.updated_at, rev: r.rev };
}

export function outRecipe(r) {
  return { ...parseJSON(r.data, {}), id: r.id, slug: r.slug, household: r.household, image: r.image, rating: r.rating, ratings: r.ratings, lastMade: r.last_made, createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, rev: r.rev, mealieId: r.mealie_id || null };
}

async function uniqueSlug(env, name, id) {
  const base = slugify(name);
  for (let i = 0; i < 50; i++) {
    const slug = i ? `${base}-${i + 1}` : base;
    const hit = await env.DB.prepare('SELECT id FROM recipes WHERE slug = ?').bind(slug).first();
    if (!hit || hit.id === id) return slug;
  }
  return `${base}-${id.slice(0, 8)}`;
}

// Names typed or scraped (foodText, unitText, organiser names) -> library ids, making what is
// missing. Each name costs one indexed lookup.
export async function resolveNames(env, r, rev) {
  const made = [];
  const findOrMake = async (table, name, extra = {}) => {
    const n = clean(name, 120);
    if (!n) return null;
    const hit = await env.DB.prepare(`SELECT id FROM ${table} WHERE name = ? COLLATE NOCASE${table === 'foods' || table === 'units' ? ' OR plural = ? COLLATE NOCASE' : ''} LIMIT 1`).bind(...(table === 'foods' || table === 'units' ? [n, n] : [n])).first();
    if (hit) return hit.id;
    const id = newId();
    if (table === 'foods') await env.DB.prepare('INSERT INTO foods (id, name, rev) VALUES (?, ?, ?)').bind(id, n, rev).run();
    else await env.DB.prepare('INSERT INTO units (id, name, abbrev, rev) VALUES (?, ?, ?, ?)').bind(id, n, extra.abbrev || '', rev).run();
    made.push(table);
    return id;
  };
  const cache = new Map();
  for (const i of r.ingredients || []) {
    if (!i.food && i.foodText && !i.disableAmount && i.foodText.length <= 60) {
      const k = `f:${i.foodText.toLowerCase()}`;
      if (!cache.has(k)) cache.set(k, await findOrMake('foods', i.foodText));
      i.food = cache.get(k); i.foodText = '';
    }
    if (!i.unit && i.unitText) {
      const k = `u:${i.unitText.toLowerCase()}`;
      if (!cache.has(k)) cache.set(k, await findOrMake('units', i.unitText));
      i.unit = cache.get(k); i.unitText = '';
    }
  }
  for (const kind of ORG_KINDS) {
    const key = kind === 'category' ? 'categories' : `${kind}s`;
    const names = r[`${key}Names`];
    if (!Array.isArray(names)) continue;
    const out = [...(r[key] || [])];
    for (const name of names.slice(0, 30)) {
      const id = await orgByName(env, kind, name, rev);
      if (id && !out.includes(id)) out.push(id);
    }
    r[key] = out;
  }
  return made;
}

async function orgByName(env, kind, name, rev) {
  const n = clean(name, 60);
  if (!n) return null;
  const slug = slugify(n);
  const hit = await env.DB.prepare('SELECT id FROM orgs WHERE kind = ? AND slug = ?').bind(kind, slug).first();
  if (hit) return hit.id;
  const id = newId();
  await env.DB.prepare('INSERT OR IGNORE INTO orgs (id, kind, name, slug, rev) VALUES (?, ?, ?, ?, ?)').bind(id, kind, n, slug, rev).run();
  return id;
}

// Save a whole recipe (new or changed). opts: { id, household, email, mealieId, created_at, image }
export async function saveRecipe(env, input, opts = {}) {
  const id = opts.id || newId();
  const old = opts.id ? await env.DB.prepare('SELECT data, created_at, created_by, image FROM recipes WHERE id = ?').bind(id).first() : null;
  const base = old ? parseJSON(old.data, {}) : {};
  const rev = await nextRev(env.DB);
  const draft = { ...input };
  await resolveNames(env, draft, rev);
  const d = cleanRecipe(draft, base);
  const slug = await uniqueSlug(env, d.name, id);
  const image = opts.image !== undefined ? opts.image : old ? old.image : null;
  const sum = summarize(id, slug, opts.household, d, { image });
  const t = Date.now();
  await env.DB.prepare(`INSERT INTO recipes (id, slug, household, name, data, summary, image, created_at, created_by, updated_at, rev, mealie_id, source_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET slug = excluded.slug, household = excluded.household, name = excluded.name, data = excluded.data,
      summary = excluded.summary, image = excluded.image, updated_at = excluded.updated_at, rev = excluded.rev,
      mealie_id = COALESCE(excluded.mealie_id, recipes.mealie_id), source_url = excluded.source_url`)
    .bind(id, slug, opts.household, d.name, JSON.stringify(d), JSON.stringify(sum), image, old ? old.created_at : opts.createdAt || t, old ? old.created_by : opts.email || null, t, rev, opts.mealieId || null, d.sourceUrl || null).run();
  if (!old) await env.DB.prepare('DELETE FROM gone WHERE kind = ? AND id = ?').bind('recipe', id).run();
  return getRecipeRow(env, id);
}

export async function getRecipeRow(env, idOrSlug) {
  return env.DB.prepare('SELECT * FROM recipes WHERE id = ?1 OR slug = ?1').bind(idOrSlug).first();
}

async function touchRecipe(env, id) {
  const rev = await nextRev(env.DB);
  await env.DB.prepare('UPDATE recipes SET rev = ?, updated_at = ? WHERE id = ?').bind(rev, Date.now(), id).run();
}

async function deleteRecipe(env, row) {
  const rev = await nextRev(env.DB);
  const keys = [];
  if (row.image) keys.push(row.image);
  for (const a of parseJSON(row.data, {}).assets || []) keys.push(a.key);
  const tl = (await env.DB.prepare('SELECT image FROM timeline WHERE recipe = ? AND image IS NOT NULL').bind(row.id).all()).results;
  for (const x of tl) keys.push(x.image);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM recipes WHERE id = ?').bind(row.id),
    env.DB.prepare('DELETE FROM user_recipes WHERE recipe = ?').bind(row.id),
    env.DB.prepare('DELETE FROM comments WHERE recipe = ?').bind(row.id),
    env.DB.prepare('DELETE FROM timeline WHERE recipe = ?').bind(row.id),
    env.DB.prepare('DELETE FROM shares WHERE recipe = ?').bind(row.id),
    env.DB.prepare('UPDATE plans SET title = CASE WHEN title = \'\' THEN ? ELSE title END, recipe = NULL WHERE recipe = ?').bind(row.name, row.id),
    env.DB.prepare('INSERT INTO gone (kind, id, rev) VALUES (\'recipe\', ?, ?) ON CONFLICT(kind, id) DO UPDATE SET rev = excluded.rev').bind(row.id, rev),
  ]);
  if (keys.length && env.FILES) await env.FILES.delete(keys);
}

// Can this person change this recipe?
function canEdit(ctx, row) {
  if (can(ctx.user, row.household, 'editor')) return true;
  return false;
}

export async function recipeFor(env, ctx, key, min = 'viewer') {
  const row = await getRecipeRow(env, key);
  if (!row) return { fail: error(404, 'not_found', 'No such recipe') };
  if (min === 'editor') {
    if (!canEdit(ctx, row)) return { fail: error(403, 'not_allowed', 'You need to be an editor in this recipe\'s household') };
    if (parseJSON(row.data, {}).settings?.locked && !can(ctx.user, row.household, 'owner')) return { fail: error(423, 'locked', 'This recipe is locked. Its household owner can unlock it.') };
  }
  return { row };
}

// ---------- Images and files ----------

export async function putImage(env, recipeId, bytes, type) {
  const ext = IMAGE_TYPES[type];
  if (!ext) throw Object.assign(new Error('Send a JPEG, PNG, WebP, GIF or AVIF picture'), { code: 'bad_type', status: 415 });
  if (bytes.byteLength > MAX_IMAGE) throw Object.assign(new Error('Pictures can be up to 6 MB'), { code: 'too_big', status: 413 });
  const key = `img/${recipeId}/${newId().slice(0, 8)}.${ext}`;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: type, cacheControl: 'private, max-age=31536000, immutable' } });
  return key;
}

export async function setImage(env, row, key) {
  const old = row.image;
  const rev = await nextRev(env.DB);
  const sum = { ...parseJSON(row.summary, {}), image: key };
  await env.DB.prepare('UPDATE recipes SET image = ?, summary = ?, rev = ?, updated_at = ? WHERE id = ?').bind(key, JSON.stringify(sum), rev, Date.now(), row.id).run();
  if (old && old !== key) await env.FILES.delete(old);
}

// Fetch a picture from the web (URL import). Returns the R2 key or null.
export async function fetchImage(env, recipeId, url) {
  try {
    const pic = await safeFetch(url, { raw: true, userAgent: UA, accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.5', limits: { maxBytes: MAX_IMAGE, timeoutMs: 15000 }, cf: { cacheTtl: 3600 } });
    const type = pic.contentType.split(';')[0].trim().toLowerCase();
    if (!IMAGE_TYPES[type]) return null;
    return await putImage(env, recipeId, pic.body, type);
  } catch { return null; }
}

export const UA = 'Mozilla/5.0 (compatible; ChowRecipeImporter/1.0; +https://satchel.adrianlam.com)';

async function serveFile(env, key) {
  const obj = await env.FILES.get(key);
  if (!obj) return error(404, 'not_found', 'No such file');
  const h = new Headers({ 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' });
  h.set('content-type', (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream');
  if (!key.startsWith('img/') && !key.startsWith('tl/')) h.set('content-disposition', 'attachment');
  return new Response(obj.body, { headers: h });
}

async function uploadBytes(req) {
  const type = String(req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const bytes = await req.arrayBuffer();
  return { type, bytes };
}

async function uploadsPaused(env) {
  const p = await guardPaused(env, 'chow:uploads');
  return p ? error(503, 'paused', `Uploads are paused: ${p.reason}`, { headers: { 'retry-after': String(retryAfter(p)) } }) : null;
}

// ---------- Sync ----------

async function sync(env, ctx, since) {
  const rev = Number((await env.DB.prepare(`SELECT value FROM meta WHERE key = 'rev'`).first()).value);
  const s = Number.isFinite(since) && since > 0 && since <= rev ? since : 0;
  const q = (sql) => env.DB.prepare(sql).bind(s).all().then((r) => r.results);
  const [recipes, orgs, foods, units, labels, cookbooks, gone, mine] = await Promise.all([
    q('SELECT id, slug, household, name, summary, image, rating, last_made, created_at, updated_at, rev, source_url FROM recipes WHERE rev > ?'),
    q('SELECT id, kind, name, slug, on_hand, rev FROM orgs WHERE rev > ?'),
    q('SELECT id, name, plural, description, label, aliases, on_hand, rev FROM foods WHERE rev > ?'),
    q('SELECT id, name, plural, abbrev, plural_abbrev, use_abbrev, fraction, description, aliases, rev FROM units WHERE rev > ?'),
    q('SELECT id, name, color, rev FROM labels WHERE rev > ?'),
    q('SELECT id, household, name, slug, description, position, public, query, rev FROM cookbooks WHERE rev > ?'),
    s ? q('SELECT kind, id FROM gone WHERE rev > ?') : Promise.resolve([]),
    env.DB.prepare('SELECT recipe, favourite, rating FROM user_recipes WHERE email = ?').bind(ctx.user.email).all().then((r) => r.results),
  ]);
  const al = (x) => ({ ...x, aliases: parseJSON(x.aliases, []) });
  return {
    rev, full: !s,
    recipes: recipes.map(outSummary),
    orgs, foods: foods.map(al), units: units.map(al), labels,
    cookbooks: cookbooks.map((c) => ({ ...c, query: parseJSON(c.query, {}) })),
    gone,
    mine: mine.map((m) => ({ recipe: m.recipe, favourite: !!m.favourite, rating: m.rating })),
  };
}

// ---------- Generic library tables (orgs, foods, units, labels) ----------

const TABLES = {
  orgs: { cols: ['kind', 'name', 'on_hand'], kind: 'org' },
  foods: { cols: ['name', 'plural', 'description', 'label', 'aliases', 'on_hand'], kind: 'food' },
  units: { cols: ['name', 'plural', 'abbrev', 'plural_abbrev', 'use_abbrev', 'fraction', 'description', 'aliases'], kind: 'unit' },
  labels: { cols: ['name', 'color'], kind: 'label' },
};

function cleanRow(table, b) {
  const out = {};
  for (const c of TABLES[table].cols) {
    if (b[c] === undefined) continue;
    if (c === 'aliases') out[c] = JSON.stringify((Array.isArray(b[c]) ? b[c] : String(b[c]).split(',')).map((x) => clean(x, 60)).filter(Boolean).slice(0, 30));
    else if (['on_hand', 'use_abbrev', 'fraction'].includes(c)) out[c] = b[c] ? 1 : 0;
    else if (c === 'kind') out[c] = ORG_KINDS.includes(b[c]) ? b[c] : 'tag';
    else if (c === 'color') out[c] = /^#[0-9a-f]{3,8}$/i.test(b[c]) ? b[c] : '#8a94a6';
    else if (c === 'label') out[c] = clean(b[c], 80) || null;
    else out[c] = clean(b[c], c === 'description' ? 500 : 120);
  }
  return out;
}

async function addRow(env, table, b, id = newId()) {
  const row = cleanRow(table, b);
  if (!row.name) return { fail: error(400, 'name', 'Give it a name') };
  if (table === 'orgs') {
    if (!row.kind) row.kind = 'tag';
    row.slug = slugify(row.name);
    const hit = await env.DB.prepare('SELECT id FROM orgs WHERE kind = ? AND slug = ?').bind(row.kind, row.slug).first();
    if (hit) return { id: hit.id, existed: true };
  }
  row.rev = await nextRev(env.DB);
  const cols = Object.keys(row);
  await env.DB.prepare(`INSERT INTO ${table} (id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`).bind(id, ...cols.map((c) => row[c])).run();
  await env.DB.prepare('DELETE FROM gone WHERE kind = ? AND id = ?').bind(TABLES[table].kind, id).run();
  return { id };
}

async function editRow(env, table, id, b) {
  const row = cleanRow(table, b);
  delete row.kind;
  if (table === 'orgs' && row.name) row.slug = slugify(row.name);
  if ('name' in row && !row.name) return error(400, 'name', 'Give it a name');
  row.rev = await nextRev(env.DB);
  const cols = Object.keys(row);
  const r = await env.DB.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).bind(...cols.map((c) => row[c]), id).run();
  if (!r.meta.changes) return error(404, 'not_found', 'Not found');
  return null;
}

// Recipes that use a food/unit/org, by scanning summaries only where needed (merge, delete).
async function recipesUsing(env, field, id) {
  const like = `%${id}%`;
  return (await env.DB.prepare('SELECT * FROM recipes WHERE data LIKE ?').bind(like).all()).results.filter((r) => {
    const d = parseJSON(r.data, {});
    if (field === 'food') return d.ingredients.some((i) => i.food === id);
    if (field === 'unit') return d.ingredients.some((i) => i.unit === id);
    return ['categories', 'tags', 'tools'].some((k) => (d[k] || []).includes(id));
  });
}

// Replace one id with another (or remove it) inside every recipe that uses it.
// note (foods only): words that move into each ingredient's note ("sliced carrots" -> carrot, "sliced").
async function rewriteRecipes(env, field, from, to, note = '') {
  const rows = await recipesUsing(env, field, from);
  for (const row of rows) {
    const d = parseJSON(row.data, {});
    if (field === 'food' || field === 'unit') {
      for (const i of d.ingredients) {
        if (i[field] !== from) continue;
        i[field] = to;
        if (note && !String(i.note || '').toLowerCase().includes(note.toLowerCase())) i.note = [note, i.note].filter(Boolean).join(', ');
      }
    } else {
      for (const k of ['categories', 'tags', 'tools']) {
        d[k] = [...new Set((d[k] || []).map((x) => (x === from ? to : x)).filter(Boolean))];
      }
    }
    const rev = await nextRev(env.DB);
    const sum = summarize(row.id, row.slug, row.household, d, row);
    await env.DB.prepare('UPDATE recipes SET data = ?, summary = ?, rev = ? WHERE id = ?').bind(JSON.stringify(d), JSON.stringify(sum), rev, row.id).run();
  }
  if (field === 'food' || field === 'unit') await env.DB.prepare(`UPDATE items SET ${field} = ? WHERE ${field} = ?`).bind(to, from).run();
  return rows.length;
}

async function putData(env, row, d) {
  const rev = await nextRev(env.DB);
  const sum = summarize(row.id, row.slug, row.household, d, row);
  await env.DB.prepare('UPDATE recipes SET data = ?, summary = ?, rev = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(d), JSON.stringify(sum), rev, Date.now(), row.id).run();
}

async function dropRow(env, table, id, field) {
  const rev = await nextRev(env.DB);
  const r = await env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id).run();
  if (!r.meta.changes) return false;
  await env.DB.prepare('INSERT INTO gone (kind, id, rev) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET rev = excluded.rev').bind(TABLES[table].kind, id, rev).run();
  if (field) await rewriteRecipes(env, field, id, null);
  if (table === 'labels') {
    const rev2 = await nextRev(env.DB);
    await env.DB.prepare('UPDATE foods SET label = NULL, rev = ? WHERE label = ?').bind(rev2, id).run();
    await env.DB.prepare('UPDATE items SET label = NULL WHERE label = ?').bind(id).run();
  }
  return true;
}

function tableRoutes(table, field) {
  const base = `/api/v1/${table}`;
  return {
    [`POST ${base}`]: async (req, env, ctx) => {
      const deny = await needAny(env, ctx, 'editor');
      if (deny) return deny;
      const r = await addRow(env, table, await body(req));
      return r.fail || json(r, { status: r.existed ? 200 : 201 });
    },
    [`PUT ${base}/:id`]: async (req, env, ctx, { id }) => {
      const deny = await needAny(env, ctx, 'editor');
      if (deny) return deny;
      return (await editRow(env, table, id, await body(req))) || json({ ok: true });
    },
    [`DELETE ${base}/:id`]: async (req, env, ctx, { id }) => {
      const deny = await needAny(env, ctx, 'editor');
      if (deny) return deny;
      return (await dropRow(env, table, id, field)) ? json({ ok: true }) : error(404, 'not_found', 'Not found');
    },
    // Merge: every use of :id becomes `into`, then :id goes.
    [`POST ${base}/:id/merge`]: async (req, env, ctx, { id }) => {
      const deny = await needAny(env, ctx, 'editor');
      if (deny) return deny;
      const { into, note } = await body(req);
      if (!into || into === id) return error(400, 'into', 'Pick what to merge into');
      const target = await env.DB.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(into).first();
      if (!target) return error(404, 'not_found', 'No such target');
      let changed = 0;
      if (field) changed = await rewriteRecipes(env, field, id, into, field === 'food' ? clean(note, 80) : '');
      if (table === 'labels') await env.DB.prepare('UPDATE foods SET label = ? WHERE label = ?').bind(into, id).run();
      await dropRow(env, table, id, null);
      return json({ ok: true, recipes: changed });
    },
  };
}

// ---------- Routes ----------

export const libraryRoutes = {
  'GET /api/v1/sync': async (req, env, ctx, p, url) => json(await sync(env, ctx, Number(url.searchParams.get('since') || 0))),

  'GET /api/v1/recipes/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id);
    if (fail) return fail;
    const [comments, mine, shares] = await Promise.all([
      env.DB.prepare('SELECT id, email, name, text, at, edited_at FROM comments WHERE recipe = ? ORDER BY at LIMIT 300').bind(row.id).all(),
      env.DB.prepare('SELECT favourite, rating FROM user_recipes WHERE email = ? AND recipe = ?').bind(ctx.user.email, row.id).first(),
      env.DB.prepare('SELECT token, created_at, expires_at FROM shares WHERE recipe = ? LIMIT 20').bind(row.id).all(),
    ]);
    const r = outRecipe(row);
    return json({
      recipe: r,
      comments: comments.results.map((c) => ({ ...c, mine: c.email === ctx.user.email })),
      favourite: !!(mine && mine.favourite), myRating: mine ? mine.rating : null,
      shares: shares.results,
      canEdit: canEdit(ctx, row), role: roleIn(ctx.user, row.household),
    });
  },

  'POST /api/v1/recipes': async (req, env, ctx) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'editor');
    if (!household) return error(403, 'not_allowed', 'You need to be an editor in a household to add recipes');
    const row = await saveRecipe(env, b, { household, email: ctx.user.email });
    await addTimeline(env, row.id, household, ctx.user.email, 'system', 'Recipe added', b.sourceUrl ? `From ${b.sourceUrl}` : '');
    if (b.imageUrl) {
      const key = await fetchImage(env, row.id, b.imageUrl);
      if (key) await setImage(env, row, key);
    }
    return json({ recipe: outRecipe(await getRecipeRow(env, row.id)) }, { status: 201 });
  },

  'PUT /api/v1/recipes/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    const b = await body(req);
    if (b.rev != null && Number(b.rev) !== row.rev && !b.force) return error(409, 'changed', 'Someone else changed this recipe. Reload it to see their changes.', { extra: { rev: row.rev } });
    let household = row.household;
    if (b.household && b.household !== row.household) {
      if (!can(ctx.user, b.household, 'editor')) return error(403, 'not_allowed', 'You need to be an editor in that household');
      household = b.household;
    }
    const saved = await saveRecipe(env, b, { id: row.id, household });
    return json({ recipe: outRecipe(saved) });
  },

  'DELETE /api/v1/recipes/:id': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    await deleteRecipe(env, row);
    return json({ ok: true });
  },

  'POST /api/v1/recipes/:id/duplicate': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id);
    if (fail) return fail;
    const household = await pickHousehold(env, ctx, null, 'editor');
    if (!household) return error(403, 'not_allowed', 'You need to be an editor to add recipes');
    const d = parseJSON(row.data, {});
    const copy = await saveRecipe(env, { ...d, name: `${d.name} (copy)`, dateAdded: null }, { household, email: ctx.user.email });
    if (row.image) {
      const obj = await env.FILES.get(row.image);
      if (obj) {
        const key = await putImage(env, copy.id, await obj.arrayBuffer(), obj.httpMetadata.contentType).catch(() => null);
        if (key) await setImage(env, copy, key);
      }
    }
    return json({ recipe: outRecipe(await getRecipeRow(env, copy.id)) }, { status: 201 });
  },

  'PUT /api/v1/recipes/:id/image': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    const paused = await uploadsPaused(env);
    if (paused) return paused;
    const { type, bytes } = await uploadBytes(req);
    try {
      const key = await putImage(env, row.id, bytes, type);
      await setImage(env, row, key);
      return json({ image: key });
    } catch (e) { return error(e.status || 400, e.code || 'bad_image', e.message); }
  },
  'POST /api/v1/recipes/:id/image-url': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    const key = await fetchImage(env, row.id, (await body(req)).url);
    if (!key) return error(400, 'image_fetch', 'Could not get a picture from that address');
    await setImage(env, row, key);
    return json({ image: key });
  },
  'DELETE /api/v1/recipes/:id/image': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    if (row.image) {
      const rev = await nextRev(env.DB);
      const sum = { ...parseJSON(row.summary, {}), image: null };
      await env.DB.prepare('UPDATE recipes SET image = NULL, summary = ?, rev = ? WHERE id = ?').bind(JSON.stringify(sum), rev, row.id).run();
      await env.FILES.delete(row.image);
    }
    return json({ ok: true });
  },

  // Attachments ("assets"): ?name=file.pdf, body = the file.
  'POST /api/v1/recipes/:id/assets': async (req, env, ctx, { id }, url) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    const paused = await uploadsPaused(env);
    if (paused) return paused;
    const { type, bytes } = await uploadBytes(req);
    if (bytes.byteLength > MAX_ASSET) return error(413, 'too_big', 'Files can be up to 15 MB');
    const name = clean(url.searchParams.get('name') || 'file', 120).replace(/[\\/]/g, '_');
    const key = `asset/${row.id}/${newId().slice(0, 8)}`;
    await env.FILES.put(key, bytes, { httpMetadata: { contentType: type || 'application/octet-stream' } });
    const d = parseJSON(row.data, {});
    d.assets = [...(d.assets || []), { key, name, type: type || 'application/octet-stream', size: bytes.byteLength }].slice(0, 30);
    const rev = await nextRev(env.DB);
    await env.DB.prepare('UPDATE recipes SET data = ?, rev = ? WHERE id = ?').bind(JSON.stringify(d), rev, row.id).run();
    return json({ assets: d.assets }, { status: 201 });
  },
  'DELETE /api/v1/recipes/:id/assets/:n': async (req, env, ctx, { id, n }) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    const d = parseJSON(row.data, {});
    const a = (d.assets || []).find((x) => x.key.endsWith(`/${n}`));
    if (!a) return error(404, 'not_found', 'No such file');
    d.assets = d.assets.filter((x) => x !== a);
    const rev = await nextRev(env.DB);
    await env.DB.prepare('UPDATE recipes SET data = ?, rev = ? WHERE id = ?').bind(JSON.stringify(d), rev, row.id).run();
    await env.FILES.delete(a.key);
    return json({ assets: d.assets });
  },
  'GET /api/v1/files/:a/:b/:c': async (req, env, ctx, { a, b, c }) => {
    if (!['img', 'asset', 'tl'].includes(a)) return error(404, 'not_found', 'No such file');
    return serveFile(env, `${a}/${b}/${c}`);
  },

  // Favourite and rating (per person; the recipe keeps the average).
  'PUT /api/v1/recipes/:id/mine': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id);
    if (fail) return fail;
    const b = await body(req);
    const cur = await env.DB.prepare('SELECT favourite, rating FROM user_recipes WHERE email = ? AND recipe = ?').bind(ctx.user.email, row.id).first() || { favourite: 0, rating: null };
    const fav = b.favourite !== undefined ? (b.favourite ? 1 : 0) : cur.favourite;
    let rating = cur.rating;
    if (b.rating !== undefined) {
      const r = num(b.rating);
      rating = r == null || r <= 0 ? null : Math.min(5, Math.max(0.5, Math.round(r * 2) / 2));
    }
    await env.DB.prepare('INSERT INTO user_recipes (email, recipe, favourite, rating) VALUES (?, ?, ?, ?) ON CONFLICT(email, recipe) DO UPDATE SET favourite = excluded.favourite, rating = excluded.rating').bind(ctx.user.email, row.id, fav, rating).run();
    if (b.rating !== undefined) {
      const avg = await env.DB.prepare('SELECT AVG(rating) AS a, COUNT(rating) AS n FROM user_recipes WHERE recipe = ? AND rating IS NOT NULL').bind(row.id).first();
      const rev = await nextRev(env.DB);
      await env.DB.prepare('UPDATE recipes SET rating = ?, ratings = ?, rev = ? WHERE id = ?').bind(avg.a != null ? Math.round(avg.a * 10) / 10 : null, avg.n || 0, rev, row.id).run();
    }
    return json({ favourite: !!fav, rating });
  },

  // Comments
  'POST /api/v1/recipes/:id/comments': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id);
    if (fail) return fail;
    if (!(await anyCook(env, ctx))) return error(403, 'not_allowed', 'Viewers can\'t comment');
    if (parseJSON(row.data, {}).settings?.disableComments) return error(403, 'comments_off', 'Comments are off for this recipe');
    const t = text((await body(req)).text, 4000);
    if (!t) return error(400, 'text', 'Write something first');
    const c = { id: newId(), recipe: row.id, email: ctx.user.email, name: ctx.user.name || '', text: t, at: Date.now() };
    await env.DB.prepare('INSERT INTO comments (id, recipe, email, name, text, at) VALUES (?, ?, ?, ?, ?, ?)').bind(c.id, c.recipe, c.email, c.name, c.text, c.at).run();
    return json({ comment: { ...c, mine: true } }, { status: 201 });
  },
  'PUT /api/v1/comments/:id': async (req, env, ctx, { id }) => {
    const t = text((await body(req)).text, 4000);
    if (!t) return error(400, 'text', 'Write something first');
    const r = await env.DB.prepare('UPDATE comments SET text = ?, edited_at = ? WHERE id = ? AND email = ?').bind(t, Date.now(), id, ctx.user.email).run();
    return r.meta.changes ? json({ ok: true }) : error(404, 'not_found', 'No such comment of yours');
  },
  'DELETE /api/v1/comments/:id': async (req, env, ctx, { id }) => {
    const c = await env.DB.prepare('SELECT c.email, r.household FROM comments c LEFT JOIN recipes r ON r.id = c.recipe WHERE c.id = ?').bind(id).first();
    if (!c) return error(404, 'not_found', 'No such comment');
    if (c.email !== ctx.user.email && !can(ctx.user, c.household, 'owner')) return error(403, 'not_allowed', 'Only the writer or the household owner can delete a comment');
    await env.DB.prepare('DELETE FROM comments WHERE id = ?').bind(id).run();
    return json({ ok: true });
  },

  // Timeline: "made it" (with an optional photo), notes.
  'GET /api/v1/recipes/:id/timeline': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id);
    if (fail) return fail;
    const r = await env.DB.prepare('SELECT * FROM timeline WHERE recipe = ? ORDER BY at DESC LIMIT 200').bind(row.id).all();
    return json({ events: r.results });
  },
  'POST /api/v1/recipes/:id/timeline': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id);
    if (fail) return fail;
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'cook');
    if (!household) return error(403, 'not_allowed', 'You need to be a cook to add to the timeline');
    const kind = b.kind === 'made' ? 'made' : 'info';
    const at = Number.isFinite(Date.parse(b.at)) ? Date.parse(b.at) : Date.now();
    const ev = await addTimeline(env, row.id, household, ctx.user.email, kind, clean(b.subject, 200) || (kind === 'made' ? `Made by ${ctx.user.name || ctx.user.email.split('@')[0]}` : 'Note'), text(b.body, 2000), at);
    if (kind === 'made') {
      const day = new Date(at).toISOString();
      if (!row.last_made || row.last_made < day) {
        const rev = await nextRev(env.DB);
        await env.DB.prepare('UPDATE recipes SET last_made = ?, rev = ? WHERE id = ?').bind(day, rev, row.id).run();
      }
    }
    return json({ event: ev }, { status: 201 });
  },
  'PUT /api/v1/timeline/:id/image': async (req, env, ctx, { id }) => {
    const ev = await env.DB.prepare('SELECT * FROM timeline WHERE id = ?').bind(id).first();
    if (!ev || (ev.email !== ctx.user.email && !ctx.user.admin)) return error(404, 'not_found', 'No such event of yours');
    const paused = await uploadsPaused(env);
    if (paused) return paused;
    const { type, bytes } = await uploadBytes(req);
    const ext = IMAGE_TYPES[type];
    if (!ext || bytes.byteLength > MAX_IMAGE) return error(415, 'bad_type', 'Send a picture up to 6 MB');
    const key = `tl/${ev.recipe}/${newId().slice(0, 8)}.${ext}`;
    await env.FILES.put(key, bytes, { httpMetadata: { contentType: type } });
    await env.DB.prepare('UPDATE timeline SET image = ? WHERE id = ?').bind(key, id).run();
    if (ev.image) await env.FILES.delete(ev.image);
    return json({ image: key });
  },
  'DELETE /api/v1/timeline/:id': async (req, env, ctx, { id }) => {
    const ev = await env.DB.prepare('SELECT * FROM timeline WHERE id = ?').bind(id).first();
    if (!ev) return error(404, 'not_found', 'No such event');
    if (ev.email !== ctx.user.email && !can(ctx.user, ev.household, 'owner')) return error(403, 'not_allowed', 'Only who added it or the household owner can remove it');
    await env.DB.prepare('DELETE FROM timeline WHERE id = ?').bind(id).run();
    if (ev.image) await env.FILES.delete(ev.image);
    return json({ ok: true });
  },
  // The household's recent activity across all recipes.
  'GET /api/v1/timeline': async (req, env, ctx, p, url) => {
    const household = await pickHousehold(env, ctx, url.searchParams.get('household'));
    if (!household) return error(404, 'no_household', 'No such household');
    const r = await env.DB.prepare(`SELECT t.*, r.name AS recipe_name, r.slug FROM timeline t JOIN recipes r ON r.id = t.recipe WHERE t.household = ? ORDER BY t.at DESC LIMIT 100`).bind(household).all();
    return json({ events: r.results });
  },

  // Share links (anyone with the link can open this one recipe, no sign-in).
  'POST /api/v1/recipes/:id/share': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id);
    if (fail) return fail;
    if (!(await anyCook(env, ctx))) return error(403, 'not_allowed', 'Viewers can\'t share recipes');
    const b = await body(req);
    const days = int(b.days);
    const tok = token('', 24);
    const exp = days && days > 0 ? Date.now() + Math.min(days, 3650) * 86400e3 : null;
    await env.DB.prepare('INSERT INTO shares (token, recipe, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(tok, row.id, ctx.user.email, Date.now(), exp).run();
    return json({ token: tok, url: `${new URL(req.url).origin}/share/#${tok}`, expires_at: exp }, { status: 201 });
  },
  'DELETE /api/v1/shares/:token': async (req, env, ctx, { token: tok }) => {
    const s = await env.DB.prepare('SELECT s.created_by, r.household FROM shares s LEFT JOIN recipes r ON r.id = s.recipe WHERE s.token = ?').bind(tok).first();
    if (!s) return error(404, 'not_found', 'No such link');
    if (s.created_by !== ctx.user.email && !can(ctx.user, s.household, 'editor')) return error(403, 'not_allowed', 'Not your link');
    await env.DB.prepare('DELETE FROM shares WHERE token = ?').bind(tok).run();
    return json({ ok: true });
  },

  // Cookbooks
  // Recipe books: put recipes in a book, or rename a book everywhere.
  'POST /api/v1/books/assign': async (req, env, ctx) => {
    const b = await body(req);
    const name = bookName(b.name);
    const ids = (Array.isArray(b.recipes) ? b.recipes : []).slice(0, 500).map(String);
    let changed = 0;
    for (const id of ids) {
      const row = await getRecipeRow(env, id);
      if (!row || !can(ctx.user, row.household, 'editor')) continue;
      const d = parseJSON(row.data, {});
      d.book = name ? { name, page: clean(b.page, 20) || (d.book && bookName(d.book.name).toLowerCase() === name.toLowerCase() ? d.book.page : '') } : null;
      await putData(env, row, d);
      changed++;
    }
    return json({ changed });
  },
  'POST /api/v1/books/rename': async (req, env, ctx) => {
    const b = await body(req);
    const from = bookName(b.from).toLowerCase(), to = bookName(b.to);
    if (!from) return error(400, 'name', 'Which book?');
    const rows = (await env.DB.prepare("SELECT * FROM recipes WHERE json_extract(data, '$.book.name') IS NOT NULL").all()).results;
    let changed = 0;
    for (const row of rows) {
      const d = parseJSON(row.data, {});
      if (!d.book || bookName(d.book.name).toLowerCase() !== from || !can(ctx.user, row.household, 'editor')) continue;
      d.book = to ? { ...d.book, name: to } : null;
      await putData(env, row, d);
      changed++;
    }
    return json({ changed });
  },

  'POST /api/v1/cookbooks': async (req, env, ctx) => {
    const b = await body(req);
    const household = await pickHousehold(env, ctx, b.household, 'editor');
    if (!household) return error(403, 'not_allowed', 'You need to be an editor');
    const id = newId();
    const name = clean(b.name, 120);
    if (!name) return error(400, 'name', 'Give it a name');
    const rev = await nextRev(env.DB);
    await env.DB.prepare('INSERT INTO cookbooks (id, household, name, slug, description, position, public, query, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, household, name, slugify(name), text(b.description, 1000), int(b.position) || 0, b.public ? 1 : 0, JSON.stringify(cleanQuery(b.query)), rev).run();
    return json({ id }, { status: 201 });
  },
  'PUT /api/v1/cookbooks/:id': async (req, env, ctx, { id }) => {
    const cb = await env.DB.prepare('SELECT * FROM cookbooks WHERE id = ?').bind(id).first();
    if (!cb) return error(404, 'not_found', 'No such cookbook');
    const deny = need(ctx, cb.household, 'editor');
    if (deny) return deny;
    const b = await body(req);
    const name = b.name !== undefined ? clean(b.name, 120) : cb.name;
    if (!name) return error(400, 'name', 'Give it a name');
    const rev = await nextRev(env.DB);
    await env.DB.prepare('UPDATE cookbooks SET name = ?, slug = ?, description = ?, position = ?, public = ?, query = ?, rev = ? WHERE id = ?')
      .bind(name, slugify(name), b.description !== undefined ? text(b.description, 1000) : cb.description, b.position !== undefined ? int(b.position) || 0 : cb.position,
        b.public !== undefined ? (b.public ? 1 : 0) : cb.public, b.query !== undefined ? JSON.stringify(cleanQuery(b.query)) : cb.query, rev, id).run();
    return json({ ok: true });
  },
  'DELETE /api/v1/cookbooks/:id': async (req, env, ctx, { id }) => {
    const cb = await env.DB.prepare('SELECT household FROM cookbooks WHERE id = ?').bind(id).first();
    if (!cb) return error(404, 'not_found', 'No such cookbook');
    const deny = need(ctx, cb.household, 'editor');
    if (deny) return deny;
    const rev = await nextRev(env.DB);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM cookbooks WHERE id = ?').bind(id),
      env.DB.prepare('INSERT INTO gone (kind, id, rev) VALUES (\'cookbook\', ?, ?) ON CONFLICT(kind, id) DO UPDATE SET rev = excluded.rev').bind(id, rev),
    ]);
    return json({ ok: true });
  },

  // Data tidy-up: organisers, foods and units no recipe uses.
  'GET /api/v1/unused': async (req, env, ctx) => {
    const deny = await needAny(env, ctx, 'editor');
    if (deny) return deny;
    const used = new Set();
    const rows = (await env.DB.prepare('SELECT summary FROM recipes').all()).results;
    for (const r of rows) { const s = parseJSON(r.summary, {}); for (const k of ['categories', 'tags', 'tools', 'foods']) for (const x of s[k] || []) used.add(x); }
    const units = new Set();
    for (const r of (await env.DB.prepare('SELECT data FROM recipes').all()).results) for (const i of parseJSON(r.data, {}).ingredients || []) if (i.unit) units.add(i.unit);
    const orgs = (await env.DB.prepare('SELECT id, kind, name FROM orgs').all()).results.filter((o) => !used.has(o.id));
    const foods = (await env.DB.prepare('SELECT id, name FROM foods').all()).results.filter((f) => !used.has(f.id));
    const unitRows = (await env.DB.prepare('SELECT id, name FROM units').all()).results.filter((u) => !units.has(u.id));
    return json({ orgs, foods, units: unitRows });
  },

  ...tableRoutes('orgs', 'org'),
  ...tableRoutes('foods', 'food'),
  ...tableRoutes('units', 'unit'),
  ...tableRoutes('labels', null),
};

async function anyCook(env, ctx) {
  for (const h of await householdIds(env)) if (can(ctx.user, h, 'cook')) return true;
  return false;
}

export function cleanQuery(q = {}) {
  const out = {};
  for (const k of ['categories', 'tags', 'tools', 'foods', 'households']) if (Array.isArray(q[k])) out[k] = q[k].map((x) => clean(x, 80)).filter(Boolean).slice(0, 50);
  out.all = !!q.all;
  if (q.minRating != null) out.minRating = Math.max(0, Math.min(5, num(q.minRating) || 0));
  if (q.search) out.search = clean(q.search, 100);
  return out;
}

export async function addTimeline(env, recipe, household, email, kind, subject, bodyText = '', at = Date.now()) {
  const ev = { id: newId(), recipe, kind, subject, body: bodyText, at, email, household, image: null };
  await env.DB.prepare('INSERT INTO timeline (id, recipe, kind, subject, body, at, email, household) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(ev.id, recipe, kind, subject, bodyText, at, email, household).run();
  return ev;
}

// Starter units for a new library (only when there are none at all).
export async function seedUnits(env, BASE_UNITS) {
  const any = await env.DB.prepare('SELECT id FROM units LIMIT 1').first();
  if (any) return false;
  const rev = await nextRev(env.DB);
  await env.DB.batch(BASE_UNITS.map((u) => env.DB.prepare('INSERT INTO units (id, name, plural, abbrev, use_abbrev, fraction, aliases, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(newId(), u.name, u.plural, u.abbrev, u.metric || ['tsp', 'tbsp'].includes(u.key) ? 1 : 0, u.metric ? 0 : 1, JSON.stringify(u.aliases), rev)));
  return true;
}
