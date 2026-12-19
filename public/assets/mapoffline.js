// Offline map areas for Maps (the web map). OpenFreeMap's style, tiles, fonts and icons are
// loaded through an "ofm://" protocol: it answers from this browser's cache when it has the
// file (saved areas, plus the fonts and icons seen before) and from the network otherwise.
// "Save this area" downloads the vector tiles inside the view, zoom 8 to 14 (OpenFreeMap's
// most detailed level; the map draws closer zooms from them).
const STYLE_CACHE = 'satchel-map-style';
const TILE_CACHE = 'satchel-map-tiles';
const HOST = 'https://tiles.openfreemap.org/';
const MAX_TILES = 4000;
let registered = false;

const real = (url) => url.replace(/^ofm:\/\//, 'https://');
// Saved tiles are kept without OpenFreeMap's weekly version in the path, so a newer version
// online doesn't hide the area saved before it.
const key = (url) => url.replace(/\/(planet|[a-z]+)\/\d{8}_[\w]+\//, '/$1/');
async function fromCache(name, url) { try { const c = await caches.open(name); return await c.match(url); } catch { return null; } }
async function put(name, url, res) { try { const c = await caches.open(name); await c.put(url, res); } catch { /* storage full or private mode */ } }

export function register(lib) {
  if (registered || !lib.addProtocol || !window.caches) return;
  registered = true;
  lib.addProtocol('ofm', async (params, abort) => {
    const url = real(params.url);
    const isTile = /\.pbf(\?|$)/.test(url) && !url.includes('/fonts/');
    let res = await fromCache(isTile ? TILE_CACHE : STYLE_CACHE, isTile ? key(url) : url);
    if (!res) {
      res = await fetch(url, { signal: abort && abort.signal });
      if (!res.ok) {
        if (isTile && res.status === 404) return { data: new ArrayBuffer(0) };
        throw new Error(`Map file ${res.status}`);
      }
      if (!isTile) await put(STYLE_CACHE, url, res.clone()); // fonts and icons: keep for offline
    }
    if (params.type === 'json') return { data: await res.json() };
    if (params.type === 'string') return { data: await res.text() };
    return { data: await res.arrayBuffer() };
  });
}

async function json(url) {
  try {
    const res = await fetch(url);
    if (res.ok) { await put(STYLE_CACHE, url, res.clone()); return await res.json(); }
  } catch { /* offline */ }
  const hit = await fromCache(STYLE_CACHE, url);
  if (hit) return hit.json();
  throw new Error('The map is offline and this style was never saved');
}

// An OpenFreeMap style with every file going through ofm://.
export async function offlineStyle(lib, url) {
  register(lib);
  if (!registered) return url;
  const style = await json(url);
  for (const s of Object.values(style.sources || {})) {
    if (s.url && s.url.startsWith(HOST)) {
      const tj = await json(s.url);
      Object.assign(s, { tiles: (tj.tiles || []).map((t) => t.replace(/^https:\/\//, 'ofm://')), minzoom: tj.minzoom ?? 0, maxzoom: tj.maxzoom ?? 14, attribution: tj.attribution || s.attribution });
      delete s.url;
    }
  }
  const swap = (u) => (typeof u === 'string' && u.startsWith(HOST) ? u.replace(/^https:\/\//, 'ofm://') : u);
  style.glyphs = swap(style.glyphs);
  style.sprite = Array.isArray(style.sprite) ? style.sprite.map((x) => ({ ...x, url: swap(x.url) })) : swap(style.sprite);
  return style;
}

const lon2x = (lng, z) => Math.floor(((lng + 180) / 360) * 2 ** z);
const lat2y = (lat, z) => { const r = (lat * Math.PI) / 180; return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z); };

// The tiles for a box, zoom 8 to 14.
export function tilesFor(b, { from = 8, to = 14 } = {}) {
  const out = [];
  for (let z = from; z <= to; z++) {
    const x0 = lon2x(b.w, z); const x1 = lon2x(b.e, z);
    const y0 = lat2y(b.n, z); const y1 = lat2y(b.s, z);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push([z, x, y]);
  }
  return out;
}
export const tooBig = (b) => tilesFor(b).length > MAX_TILES;

// Download an area. template: the source's tile URL ("https://.../{z}/{x}/{y}.pbf").
export async function saveArea(map, onProgress) {
  const src = Object.values(map.getStyle().sources || {}).find((s) => s.type === 'vector' && s.tiles && s.tiles[0].startsWith('ofm://'));
  if (!src) throw new Error('Switch to the Standard, Light or Dark map first');
  const bb = map.getBounds();
  const b = { s: bb.getSouth(), w: bb.getWest(), n: bb.getNorth(), e: bb.getEast() };
  const list = tilesFor(b);
  if (list.length > MAX_TILES) throw new Error('That area is too big: zoom in a little');
  const template = real(src.tiles[0]);
  const cache = await caches.open(TILE_CACHE);
  let done = 0; let failed = 0;
  const queue = [...list];
  const worker = async () => {
    while (queue.length) {
      const [z, x, y] = queue.shift();
      const url = template.replace('{z}', z).replace('{x}', x).replace('{y}', y);
      try {
        if (!(await cache.match(key(url)))) {
          const res = await fetch(url);
          if (res.ok) await cache.put(key(url), res); else if (res.status !== 404) failed++;
        }
      } catch { failed++; }
      done++;
      if (onProgress && done % 25 === 0) onProgress(done, list.length);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return { bounds: b, tiles: list.length, failed, template };
}

export async function forgetArea(area) {
  const cache = await caches.open(TILE_CACHE);
  await Promise.all(tilesFor(area.bounds, { to: area.to || 14 }).map(([z, x, y]) => cache.delete(key(area.template.replace('{z}', z).replace('{x}', x).replace('{y}', y)))));
}

// Download boxes without a map on screen (a trip's "Save for offline"): OpenFreeMap's vector
// tiles, zoom 8 up to `to` (lowered until the boxes fit), plus the light style's files.
// boxes: [{ s, w, n, e }]. -> { areas: [{ bounds, template }], tiles, failed }
export async function saveBoxes(boxes, onProgress) {
  if (!window.caches) throw new Error('This browser can\'t keep maps offline');
  await json('https://tiles.openfreemap.org/styles/positron').catch(() => null);
  const tj = await json(`${HOST}planet`);
  const template = (tj.tiles || [])[0];
  if (!template) throw new Error('The map didn\'t answer');
  let to = 14;
  const count = (z) => boxes.reduce((n, b) => n + tilesFor(b, { to: z }).length, 0);
  while (to > 10 && count(to) > MAX_TILES) to--;
  const list = boxes.flatMap((b) => tilesFor(b, { to }));
  const cache = await caches.open(TILE_CACHE);
  let done = 0; let failed = 0;
  const queue = [...new Map(list.map((t) => [t.join('/'), t])).values()];
  const total = queue.length;
  const worker = async () => {
    while (queue.length) {
      const [z, x, y] = queue.shift();
      const url = template.replace('{z}', z).replace('{x}', x).replace('{y}', y);
      try {
        if (!(await cache.match(key(url)))) {
          const res = await fetch(url);
          if (res.ok) await cache.put(key(url), res); else if (res.status !== 404) failed++;
        }
      } catch { failed++; }
      done++;
      if (onProgress && done % 25 === 0) onProgress(done, total);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return { areas: boxes.map((b) => ({ bounds: b, template, to })), tiles: total, failed };
}
