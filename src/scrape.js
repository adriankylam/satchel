// Import from a web page: fetch it, read its schema.org Recipe (JSON-LD or microdata), and
// hand the browser a draft to check before saving. Nothing is saved here.

import { json, error } from './lib/http.js';
import { body } from './util.js';
import { recipeFromHtml, pageBasics } from '../public/assets/schemaorg.js';
import { guardPaused, retryAfter } from './lib/guard.js';
import { UA, recipeFor, fetchImage, setImage } from './library.js';
import { can } from './roles.js';
import { safeFetch, checkUrl } from './lib/net.js';

const MAX_HTML = 3 * 1024 * 1024;
// Pictures that are a site's logo or a stand-in, not the dish.
export const LOGO = /(logo|placeholder|default[-_.]?(image|img|share|og)|brand|favicon|sprite|social[-_]?share|og[-_]?default)/i;

// A web address people may point Satchel at (public http or https, no IP addresses), or null.
export function okUrl(u) {
  try {
    const url = new URL(checkUrl(u));
    url.hash = '';
    return url;
  } catch { return null; }
}

const getPage = (url) => safeFetch(url.href, {
  userAgent: UA, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', headers: { 'accept-language': 'en-AU,en;q=0.8' },
  limits: { maxBytes: MAX_HTML, timeoutMs: 15000, maxRedirects: 5 },
});

export async function scrape(env, rawUrl) {
  const url = okUrl(rawUrl);
  if (!url) return { fail: error(400, 'bad_url', 'That doesn\'t look like a web address') };
  const paused = await guardPaused(env, 'chow:scrape');
  if (paused) return { fail: error(503, 'paused', `Importing from the web is paused: ${paused.reason}`, { headers: { 'retry-after': String(retryAfter(paused)) } }) };
  let page;
  try { page = await getPage(url); } catch (err) {
    if (err.code === 'http') return { fail: error(502, 'fetch_failed', `That page answered ${err.status}. Some sites block importers: try "Paste page" instead.`) };
    if (err.code === 'too_large') return { fail: error(413, 'too_big', 'That page is too big to read') };
    return { fail: error(502, 'fetch_failed', 'Couldn\'t reach that page') };
  }
  const html = page.text;
  const final = page.url;
  const draft = recipeFromHtml(html, final);
  if (!draft || (!draft.ingredientLines.length && !draft.steps.length)) {
    const b = pageBasics(html);
    return { fail: error(422, 'no_recipe', 'No recipe found on that page. Try "Paste page" or type it in.', { extra: { basics: b } }) };
  }
  return { draft };
}

// A photo for a recipe that has none: the picture its source page names (the recipe data's image,
// else the page's share picture). One page and one picture per call; the browser goes through a
// list one recipe at a time, so each call stays well inside the Worker's limits.
async function photoFromSource(env, sourceUrl) {
  const url = okUrl(sourceUrl);
  if (!url) return { code: 'no_source', error: 'This recipe has no web page to look on' };
  const paused = await guardPaused(env, 'chow:scrape');
  if (paused) return { code: 'paused', error: `Looking on the web is paused: ${paused.reason}`, status: 503 };
  let page;
  try { page = await getPage(url); } catch (err) {
    if (err.code !== 'http') return { code: 'fetch_failed', error: 'Couldn\'t reach the recipe\'s page' };
    return { code: 'fetch_failed', error: err.status === 404 || err.status === 410 ? 'The recipe\'s page is gone' : `The recipe's page answered ${err.status}` };
  }
  const html = page.text;
  const final = page.url;
  const draft = recipeFromHtml(html, final);
  // The page's share picture only counts on a page that really has the recipe: a site that turns
  // importers away answers with a page whose share picture is its logo.
  const real = draft && (draft.ingredientLines.length || draft.steps.length);
  if (!real) return { code: 'blocked', error: 'The site didn\'t show Satchel the recipe (it may block importers)' };
  const found = [draft.imageUrl, pageBasics(html).image].filter(Boolean);
  const images = [...new Set(found.map((u) => { try { return new URL(u, final).href; } catch { return null; } }).filter(Boolean))].filter((u) => !LOGO.test(u));
  if (!images.length) return { code: 'no_photo', error: 'The recipe\'s page has no photo' };
  return { images };
}

export const scrapeRoutes = {
  // Recipes whose photo is the very same picture as another recipe's: almost always a site's logo
  // that came in place of the dish. One R2 listing (etags), then one query.
  'GET /api/v1/photos/shared': async (req, env, ctx) => {
    const byTag = new Map();
    let cursor;
    for (let page = 0; page < 20; page++) {
      const l = await env.FILES.list({ prefix: 'img/', cursor, limit: 1000 });
      for (const o of l.objects) if (o.etag) { if (!byTag.has(o.etag)) byTag.set(o.etag, []); byTag.get(o.etag).push(o.key); }
      if (!l.truncated) break;
      cursor = l.cursor;
    }
    const keys = [...byTag.values()].filter((k) => k.length > 1).flat();
    const groups = [];
    for (let i = 0; i < keys.length; i += 90) {
      const part = keys.slice(i, i + 90);
      const rows = (await env.DB.prepare(`SELECT id, slug, name, image, household FROM recipes WHERE image IN (${part.map(() => '?').join(',')})`).bind(...part).all()).results;
      for (const r of rows) {
        if (!can(ctx.user, r.household, 'viewer')) continue;
        const tag = [...byTag].find(([, k]) => k.includes(r.image))[0];
        let g = groups.find((x) => x.tag === tag);
        if (!g) groups.push(g = { tag, recipes: [] });
        g.recipes.push({ id: r.id, slug: r.slug, name: r.name });
      }
    }
    return json({ groups: groups.filter((g) => g.recipes.length > 1) });
  },
  'POST /api/v1/recipes/:id/find-photo': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    if (row.image && !(await body(req)).replace) return json({ image: row.image, kept: true });
    const full = await guardPaused(env, 'chow:uploads');
    if (full) return error(503, 'paused', `New pictures are paused: ${full.reason}`, { headers: { 'retry-after': String(retryAfter(full)) } });
    const r = await photoFromSource(env, row.source_url);
    if (!r.images) return error(r.status || 422, r.code, r.error);
    for (const u of r.images) {
      const key = await fetchImage(env, row.id, u);
      if (key) { await setImage(env, row, key); return json({ image: key, from: u }); }
    }
    return error(422, 'no_photo', 'The photo on the recipe\'s page couldn\'t be downloaded');
  },
  'POST /api/v1/scrape': async (req, env) => {
    const b = await body(req);
    const r = await scrape(env, b.url);
    if (r.fail) return r.fail;
    const dup = await env.DB.prepare('SELECT id, slug, name FROM recipes WHERE source_url = ? LIMIT 1').bind(r.draft.sourceUrl).first();
    return json({ draft: r.draft, existing: dup || null });
  },
  // The page's HTML pasted or uploaded by the browser (for sites that block fetching).
  'POST /api/v1/scrape/html': async (req, env) => {
    const b = await body(req);
    const draft = recipeFromHtml(String(b.html || '').slice(0, MAX_HTML), String(b.url || ''));
    if (!draft) return error(422, 'no_recipe', 'No recipe found in that page');
    return json({ draft });
  },
};
