// Cards: loyalty, membership and library cards. They are kept only on the person's iPhone
// (Keychain, synced by iCloud Keychain; ios/Chow/CardStore.swift), never in this database.
// The server only helps: it signs a card sent to it as an Apple Wallet pass (without saving
// it) and finds a shop's logo.

import { json, error } from './lib/http.js';
import { safeFetch } from './lib/net.js';
import { body, clean, text, num, DAY_RE } from './util.js';
import { UA, IMAGE_TYPES, MAX_IMAGE } from './library.js';
import { okUrl } from './scrape.js';
import { buildPass } from './wallet.js';

export const BARCODES = ['code128', 'ean13', 'qr', 'pdf417', 'aztec', 'none'];
const HEX = /^#[0-9a-f]{6}$/i;

// A logo the phone sent as a PNG data URL (at most 512 KB) -> bytes, else null.
export function pngFrom(v) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(v || ''));
  if (!m || m[1].length > 700000) return null;
  try { return Uint8Array.from(atob(m[1]), (ch) => ch.charCodeAt(0)); } catch { return null; }
}

function cleanLocations(v) {
  if (!Array.isArray(v)) return null;
  return v.map((l) => ({ name: clean(l && l.name, 120), address: clean(l && l.address, 200), lat: num(l && l.lat), lng: num(l && l.lng) }))
    .filter((l) => l.lat != null && l.lng != null && Math.abs(l.lat) <= 90 && Math.abs(l.lng) <= 180).slice(0, 10);
}

// The fields a person may set.
export function cleanCard(b, cur = {}) {
  const pick = (k, f) => (b[k] !== undefined ? f(b[k]) : cur[k]);
  const out = {
    name: pick('name', (v) => clean(v, 80)),
    number: pick('number', (v) => clean(v, 120)),
    barcode: pick('barcode', (v) => (BARCODES.includes(v) ? v : 'code128')),
    code: pick('code', (v) => clean(v, 500)),
    color: pick('color', (v) => (HEX.test(v) ? v.toLowerCase() : '#f0a040')),
    fg: pick('fg', (v) => (HEX.test(v) ? v.toLowerCase() : '#ffffff')),
    website: pick('website', (v) => { const s = clean(v, 200); return s && !/^https?:\/\//i.test(s) ? `https://${s}` : s; }),
    member: pick('member', (v) => clean(v, 120)),
    pin: pick('pin', (v) => clean(v, 40)),
    notes: pick('notes', (v) => text(v, 4000)),
    expires: pick('expires', (v) => (DAY_RE.test(v || '') ? v : null)),
    locations: b.locations !== undefined ? JSON.stringify(cleanLocations(b.locations) || []) : cur.locations,
  };
  for (const k of ['number', 'code', 'website', 'member', 'pin', 'notes']) if (out[k] == null) out[k] = '';
  if (out.barcode == null) out.barcode = 'code128';
  if (out.color == null) out.color = '#f0a040';
  if (out.fg == null) out.fg = '#ffffff';
  if (out.locations == null) out.locations = '[]';
  // EAN-13 only takes 12 or 13 digits; anything else is shown as Code 128.
  if (out.barcode === 'ean13' && !/^\d{12,13}$/.test(out.code || out.number)) out.barcode = 'code128';
  return out;
}

const LINK_ICON = /<link\b[^>]*>/gi;
// A site's own icons, biggest first (apple-touch-icon, then icon links, then /favicon.ico).
export function iconLinks(html, base) {
  const out = [];
  for (const tag of String(html).match(LINK_ICON) || []) {
    const rel = (/\brel\s*=\s*["']?([^"'>]+)/i.exec(tag) || [])[1] || '';
    if (!/icon/i.test(rel)) continue;
    const href = (/\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(tag) || [])[1];
    if (!href) continue;
    const sizes = (/\bsizes\s*=\s*["']?(\d+)/i.exec(tag) || [])[1];
    let u;
    try { u = new URL(href.replace(/&amp;/g, '&'), base).toString(); } catch { continue; }
    const score = (/apple-touch/i.test(rel) ? 1000 : 0) + Number(sizes || (/\.svg/i.test(u) ? 64 : 16));
    out.push({ url: u, score });
  }
  try { out.push({ url: new URL('/favicon.ico', base).toString(), score: 1 }); } catch { /* bad base */ }
  return [...new Map(out.sort((a, b) => b.score - a.score).map((x) => [x.url, x])).values()].map((x) => x.url).slice(0, 6);
}

export const cardRoutes = {
  // The Apple Wallet pass (.pkpass) for a card the iPhone sends; nothing is saved. Adding it
  // again replaces the copy in Wallet (the serial is the card's id on the phone).
  'POST /api/v1/cards/pass': async (req, env) => {
    const b = await body(req);
    const src = b.card && typeof b.card === 'object' ? b.card : {};
    const c = cleanCard(src);
    if (!c.name) return error(400, 'name', 'Give the card a name');
    const id = clean(src.id, 64).replace(/[^\w-]/g, '');
    if (!id) return error(400, 'id', 'The card has no id');
    const logo = pngFrom(src.logo);
    const r = await buildPass(env, { ...c, id, serial: id }, { logo });
    if (r.fail) return r.fail;
    const file = `${c.name.replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') || 'card'}.pkpass`;
    return new Response(r.bytes, { headers: { 'content-type': 'application/vnd.apple.pkpass', 'content-disposition': `attachment; filename="${file}"`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  },
  // A store that isn't in Satchel's list: its website and logo from Wikidata (free, no key).
  'GET /api/v1/cards-site': async (req, env, ctx, p, url) => {
    const name = clean(url.searchParams.get('name'), 80);
    if (name.length < 2) return json({ website: '', logo: '' });
    try { return json(await siteFor(name), { cache: 'private, max-age=86400' }); } catch { return json({ website: '', logo: '' }); }
  },
  // Logo ideas from a shop's website: its icons, biggest first.
  'GET /api/v1/cards-logos': async (req, env, ctx, p, url) => {
    const site = okUrl(/^https?:\/\//i.test(url.searchParams.get('site') || '') ? url.searchParams.get('site') : `https://${url.searchParams.get('site') || ''}`);
    if (!site) return error(400, 'bad_url', 'Give a website, like ikea.com.au');
    let html = '';
    let base = site.toString();
    try {
      const page = await safeFetch(base, { accept: 'text/html', userAgent: UA, cf: { cacheTtl: 86400 } });
      base = page.url;
      html = page.text.slice(0, 300000);
    } catch { /* the site may block Workers: still try /favicon.ico */ }
    return json({ icons: iconLinks(html, base) }, { cache: 'private, max-age=3600' });
  },
  // A picture from the web, passed through (the page's CSP only loads pictures from Satchel).
  'GET /api/v1/cards-logo': async (req, env, ctx, p, url) => {
    const u = okUrl(url.searchParams.get('u'));
    if (!u) return error(400, 'bad_url', 'Not a picture address');
    try {
      const pic = await safeFetch(u.toString(), { raw: true, accept: 'image/png,image/svg+xml,image/*;q=0.8', userAgent: UA, limits: { maxBytes: MAX_IMAGE }, cf: { cacheTtl: 86400 } });
      let type = pic.contentType.split(';')[0].trim().toLowerCase();
      if (type === 'image/vnd.microsoft.icon' || type === 'image/x-icon') type = 'image/x-icon';
      if (!(IMAGE_TYPES[type] || type === 'image/x-icon' || type === 'image/svg+xml')) return error(422, 'no_picture', 'No picture there');
      return new Response(pic.body, { headers: { 'content-type': type, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } });
    } catch (err) { if (err.code === 'http' || err.code === 'too_large') return error(422, 'no_picture', 'No picture there'); return error(502, 'no_picture', 'Could not get that picture'); }
  },
};


// Company name -> { website, logo } from Wikidata: the first match that has an official website
// (P856), Australian sites first; logo (P154) as a 256 px picture from Wikimedia Commons.
const WD = 'https://www.wikidata.org/w/api.php';
async function wd(params) {
  const res = await fetch(`${WD}?${new URLSearchParams({ format: 'json', ...params })}`, { headers: { accept: 'application/json', 'user-agent': UA }, cf: { cacheTtl: 86400 } });
  if (!res.ok) throw new Error(`Wikidata ${res.status}`);
  return res.json();
}
const claimValues = (e, prop) => ((e.claims || {})[prop] || []).filter((c) => c.rank !== 'deprecated').map((c) => c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value).filter((v) => typeof v === 'string');
export async function siteFor(name) {
  const found = await wd({ action: 'wbsearchentities', search: name, language: 'en', uselang: 'en', type: 'item', limit: '6' });
  const ids = (found.search || []).map((x) => x.id).filter((id) => /^Q\d+$/.test(id));
  if (!ids.length) return { website: '', logo: '' };
  const got = await wd({ action: 'wbgetentities', ids: ids.join('|'), props: 'claims' });
  for (const id of ids) {
    const e = (got.entities || {})[id];
    if (!e) continue;
    const sites = claimValues(e, 'P856').filter((u) => /^https?:\/\//i.test(u));
    if (!sites.length) continue;
    const website = sites.find((u) => /\.au(\/|$)/i.test(u)) || sites[0];
    const file = claimValues(e, 'P154')[0];
    const logo = file ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file.replace(/ /g, '_'))}?width=256` : '';
    return { website, logo };
  }
  return { website: '', logo: '' };
}
