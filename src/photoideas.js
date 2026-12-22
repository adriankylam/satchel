// Photo ideas for a recipe with no photo (or whose own page blocks us): look for the same dish
// on other recipe sites and in openly licensed photos, and offer a few. Nothing is saved here:
// the person picks one, and the browser then saves it with POST /recipes/:id/image-url.

import { json, error } from './lib/http.js';
import { safeFetch } from './lib/net.js';
import { guardPaused, retryAfter } from './lib/guard.js';
import { UA, recipeFor, IMAGE_TYPES, MAX_IMAGE } from './library.js';
import { okUrl, LOGO } from './scrape.js';
import { needAny } from './util.js';
import { siteFor } from '../public/assets/sources.js';

// Recipe blogs whose WordPress search answers with the post's share picture (Yoast).
export const WP_SITES = ['www.recipetineats.com', 'cafedelites.com', 'www.gimmesomeoven.com', 'www.inspiredtaste.net', 'cookieandkate.com'];
const OPENVERSE = 'https://api.openverse.org/v1/images/';
const FILLER = /\b(recipe|recipes|easy|best|ever|quick|simple|homemade|the|my|perfect|ultimate|healthy|amazing|delicious|copycat|minute|min|ingredient|one[- ]pot|\d+)\b/gi;

// The words to search for: the dish, without "easy", "best ever", brackets and the like.
export function searchWords(name) {
  return String(name || '').replace(/\(.*?\)|\[.*?\]/g, ' ').replace(FILLER, ' ').replace(/[^\p{L}\p{N}' -]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

const words = (s) => new Set(String(s || '').toLowerCase().replace(/&#?\w+;/g, ' ').split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2));
// How much of the dish's name a found title shares (0..1).
export function overlap(want, title) {
  const a = words(want), b = words(title);
  if (!a.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w) || b.has(w.replace(/s$/, '')) || b.has(`${w}s`)) n++;
  return n / a.size;
}

async function getJson(url, ms = 6000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': UA }, signal: ac.signal, cf: { cacheTtl: 86400 } });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; } finally { clearTimeout(t); }
}

const unhtml = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&#8217;|&rsquo;/g, '’').replace(/&#038;|&amp;/g, '&').replace(/&#8211;/g, '–').replace(/&[#\w]+;/g, ' ').trim();

async function fromWordPress(host, q) {
  const d = await getJson(`https://${host}/wp-json/wp/v2/posts?search=${encodeURIComponent(q)}&per_page=3&_fields=title,link,yoast_head_json`);
  if (!Array.isArray(d)) return [];
  const out = [];
  for (const p of d) {
    const title = unhtml(p.title && p.title.rendered);
    const img = p.yoast_head_json && Array.isArray(p.yoast_head_json.og_image) && p.yoast_head_json.og_image[0] && p.yoast_head_json.og_image[0].url;
    if (!img || LOGO.test(img) || !okUrl(img)) continue;
    out.push({ url: img, title, link: p.link, site: (siteFor(p.link || `https://${host}/`) || {}).name || host, score: overlap(q, title) });
  }
  return out;
}

async function fromOpenverse(q) {
  const d = await getJson(`${OPENVERSE}?q=${encodeURIComponent(q)}&page_size=8&mature=false`);
  if (!d || !Array.isArray(d.results)) return [];
  return d.results.filter((r) => r.url && okUrl(r.url)).map((r) => ({
    url: r.url, thumb: r.thumbnail || null, title: unhtml(r.title), link: r.foreign_landing_url || null,
    site: 'Openverse', credit: [r.creator, r.license ? `${String(r.license).toUpperCase()}${r.license_version ? ` ${r.license_version}` : ''}` : ''].filter(Boolean).join(' · '),
    score: overlap(q, r.title) * 0.9,
  }));
}

// Up to 9 ideas, the closest matches first. Recipe sites before open photos at equal match.
export async function photoIdeas(env, name, { skipHost } = {}) {
  const q = searchWords(name);
  if (!q) return [];
  const sites = WP_SITES.filter((h) => !skipHost || !h.endsWith(skipHost.replace(/^www\./, '')));
  const lists = await Promise.all([...sites.map((h) => fromWordPress(h, q)), fromOpenverse(q)]);
  const seen = new Set();
  return lists.flat().filter((x) => x.score >= 0.5 && !seen.has(x.url) && seen.add(x.url))
    .sort((a, b) => b.score - a.score).slice(0, 9);
}

export const ideaRoutes = {
  'POST /api/v1/recipes/:id/photo-ideas': async (req, env, ctx, { id }) => {
    const { row, fail } = await recipeFor(env, ctx, id, 'editor');
    if (fail) return fail;
    const paused = await guardPaused(env, 'chow:scrape');
    if (paused) return error(503, 'paused', `Looking things up on the web is paused: ${paused.reason}`, { headers: { 'retry-after': String(retryAfter(paused)) } });
    let host = '';
    try { host = row.source_url ? new URL(row.source_url).hostname : ''; } catch { /* none */ }
    const ideas = await photoIdeas(env, row.name, { skipHost: host });
    return json({ query: searchWords(row.name), ideas });
  },
  // A picture from another site, passed through so the page can show it (the page may only load
  // its own pictures). Editors only, pictures only, nothing kept.
  'GET /api/v1/photo-preview': async (req, env, ctx, p, url) => {
    const no = await needAny(env, ctx, 'editor');
    if (no) return no;
    const u = okUrl(url.searchParams.get('u'));
    if (!u) return error(400, 'bad_url', 'Not a picture address');
    try {
      const pic = await safeFetch(u.toString(), { raw: true, accept: 'image/avif,image/webp,image/jpeg,image/png,*/*;q=0.5', userAgent: UA, limits: { maxBytes: MAX_IMAGE }, cf: { cacheTtl: 86400 } });
      const type = pic.contentType.split(';')[0].trim().toLowerCase();
      if (!IMAGE_TYPES[type]) return error(422, 'no_picture', 'No picture there');
      return new Response(pic.body, { headers: { 'content-type': type, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" } });
    } catch (err) { if (err.code === 'http' || err.code === 'too_large') return error(422, 'no_picture', 'No picture there'); return error(502, 'no_picture', 'Could not get that picture'); }
  },
};
