// Maps: a full map with place search (filters, this area, along a route), place cards, dropped
// pins (long-press or right-click), saved lists (plus Home, Work, Gym and School), directions by
// car (stops on the way, avoid tolls/highways/ferries), public transport (live PTV departures,
// preferences, drive to a station) and walking, layers (traffic, bike paths, hills, rain radar,
// 3D), live location links, and offline areas.
// The map library (MapLibre) is served from /vendor/; map tiles come from OpenFreeMap (free, no
// key); place search, place cards, routes and satellite tiles go through Satchel's Worker, so the
// Google key never reaches the page.
import { h, icon, api, toast, fail, dialog, menu, prompt, today } from './ui.js';
import { kvGet, kvSet } from './store.js';
import { page, go, state, canIn } from './app.js';
import { offlineStyle, saveArea, forgetArea, tooBig } from './mapoffline.js';

const LIB = '/vendor/maplibre-6.22.0/';
const STYLES = {
  auto: { label: 'Automatic (dark at night)', auto: true },
  standard: { label: 'Standard', url: 'https://tiles.openfreemap.org/styles/liberty' },
  light: { label: 'Light', url: 'https://tiles.openfreemap.org/styles/positron' },
  dark: { label: 'Dark', url: 'https://tiles.openfreemap.org/styles/dark' },
  satellite: { label: 'Satellite', satellite: true },
};
const HOME_AT = { lat: -37.7783, lng: 145.0167 }; // Fairfield, until Home is set.
const CHIPS = [['Coffee', 'coffee', 'glass'], ['Food', 'restaurants', 'chef'], ['Groceries', 'grocery store', 'cart'], ['Asian groceries', 'asian grocery store', 'bag'], ['Petrol', 'petrol station', 'fuel'], ['Parking', 'parking', 'parking'], ['Toilets', 'public toilet', 'toilet'], ['ATMs', 'atm', 'cash'], ['Stations', 'train station', 'train'], ['Pharmacy', 'pharmacy', 'plus']];
// Labelled places: one place each, with quick directions.
export const LABELS = [['_home', 'Home', 'pin'], ['_work', 'Work', 'briefcase'], ['_gym', 'Gym', 'dumbbell'], ['_school', 'School', 'school']];
const labelOf = (list) => (LABELS.find((l) => l[0] === list) || [])[1] || '';
const ALONG = [['Petrol', 'petrol station', 'fuel'], ['Coffee', 'coffee', 'glass'], ['Food', 'restaurants', 'chef'], ['Groceries', 'grocery store', 'cart'], ['Asian groceries', 'asian grocery store', 'bag'], ['Toilets', 'public toilet', 'toilet']];
const SHARE_TIMES = [[15, '15 minutes'], [60, '1 hour'], [180, '3 hours'], [480, '8 hours']];
const RADIUS = 6371000;
export function metres(a, b) {
  const r = (d) => (d * Math.PI) / 180;
  const x = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return 2 * RADIUS * Math.asin(Math.sqrt(x));
}
const darkNow = () => (window.MiniTheme && window.MiniTheme.resolved ? window.MiniTheme.resolved() === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches);
const MODES = [['drive', 'Car', 'car'], ['transit', 'Public transport', 'train'], ['walk', 'Walk', 'users'], ['bike', 'Cycle', 'route']];
const PTV_TYPE = { HEAVY_RAIL: 0, RAIL: 0, COMMUTER_TRAIN: 0, SUBWAY: 0, TRAM: 1, LIGHT_RAIL: 1, BUS: 2, INTERCITY_BUS: 2 };

let lib = null;
let map = null;

async function loadLib() {
  if (lib) return lib;
  if (!document.querySelector(`link[href="${LIB}maplibre-gl.css"]`)) document.head.append(h('link', { rel: 'stylesheet', href: `${LIB}maplibre-gl.css` }));
  lib = await import(`${LIB}maplibre-gl.js`);
  return lib;
}

// Google's encoded polyline -> [[lng, lat], ...]
export function decodePolyline(str) {
  const out = [];
  let i = 0; let lat = 0; let lng = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let shift = 0; let result = 0; let b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20 && i < str.length);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (which === 0) lat += d; else lng += d;
    }
    out.push([lng / 1e5, lat / 1e5]);
  }
  return out;
}

const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10000 ? 0 : 1)} km` : `${Math.round(m / 10) * 10} m`);
const fmtMin = (n) => (n >= 60 ? `${Math.floor(n / 60)} h ${n % 60 ? `${n % 60} min` : ''}`.trim() : `${n} min`);
const hhmm = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' }) : '');
const ll = (p) => (p && Number.isFinite(p.lat) && Number.isFinite(p.lng) ? `${p.lat},${p.lng}` : '');
const query = () => new URLSearchParams((location.hash.split('?')[1]) || '');

function satelliteStyle() {
  return {
    version: 8,
    sources: { sat: { type: 'raster', tiles: [`${location.origin}/api/v1/travel/tiles/satellite/{z}/{x}/{y}`], tileSize: 256, maxzoom: 20, attribution: 'Imagery © Google' } },
    layers: [{ id: 'sat', type: 'raster', source: 'sat' }],
  };
}

export async function renderMaps(main) {
  const q0 = query();
  const cook = canIn(state.household, 'cook');
  const features = (state.me && state.me.features) || {};
  const prefs = { style: 'auto', transit: true, ...((await kvGet('maps:prefs')) || {}) };
  let searches = (await kvGet('maps:searches')) || [];
  let saved = [];
  let markers = [];
  let recent = (await kvGet('maps:recent')) || [];

  const mapEl = h('div', { class: 'ch-map' });
  const panel = h('div', { class: 'ch-map-panel' });
  const layersBtn = h('button', { type: 'button', class: 'ch-map-btn', title: 'Layers', onclick: (e) => layersMenu(e.currentTarget) }, icon('grid'), h('span', null, 'Layers'));
  const tilt = h('button', { type: 'button', class: 'ch-map-btn round', title: '3D', onclick: () => toggle3d() }, '3D');
  const areaBtn = h('button', { type: 'button', class: 'ch-map-btn ch-map-area', hidden: true, onclick: () => { areaBtn.hidden = true; if (lastSearch) search(lastSearch.term, lastSearch.label, { area: true }); } }, icon('search'), 'Search this area');
  const sharing = h('div', { class: 'ch-map-sharing', hidden: true });
  main.replaceChildren(...page('Maps', h('div', { class: 'ch-map-page' }, mapEl, panel, h('div', { class: 'ch-map-tools' }, layersBtn), areaBtn, sharing, h('div', { class: 'ch-map-tools bottom' }, tilt))));

  let lastSearch = null;

  // ----- Map -----
  let maplibre;
  try { maplibre = await loadLib(); } catch (e) { mapEl.replaceChildren(h('p', { class: 'muted ch-map-err' }, `The map couldn't load: ${e.message}`)); }
  if (map) { try { map.remove(); } catch { /* gone */ } map = null; }
  const home = () => saved.find((p) => p.list === '_home');
  const work = () => saved.find((p) => p.list === '_work');
  let geo = null;
  if (maplibre) {
    let style;
    try { style = await styleFor(prefs.style); } catch (e) { style = satelliteStyle(); toast(e.message); }
    map = new maplibre.Map({ container: mapEl, style, center: [HOME_AT.lng, HOME_AT.lat], zoom: 13, attributionControl: { compact: true } });
    map.addControl(new maplibre.NavigationControl({ showCompass: true, visualizePitch: true }), 'bottom-right');
    // The blue dot, with the way you're facing (phones), following you when switched on.
    geo = new maplibre.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true, showUserHeading: true, showAccuracyCircle: true });
    map.addControl(geo, 'bottom-right');
    geo.on('geolocate', (pos) => { here = { lat: pos.coords.latitude, lng: pos.coords.longitude, name: 'Your location' }; });
    map.on('style.load', () => { transitLayer(prefs.transit); overlays(); drawRoute(currentRoute); });
    // Long-press (phones) or right-click (computers) drops a pin.
    map.on('contextmenu', (e) => dropPin(e.lngLat));
    let press = null;
    mapEl.addEventListener('touchstart', (e) => {
      clearTimeout(press && press.t);
      if (e.touches.length !== 1) { press = null; return; }
      const t0 = e.touches[0];
      const rect = mapEl.getBoundingClientRect();
      press = { x: t0.clientX, y: t0.clientY, t: setTimeout(() => { if (press) dropPin(map.unproject([press.x - rect.left, press.y - rect.top])); press = null; }, 550) };
    }, { passive: true });
    mapEl.addEventListener('touchmove', (e) => { if (press && Math.hypot(e.touches[0].clientX - press.x, e.touches[0].clientY - press.y) > 10) { clearTimeout(press.t); press = null; } }, { passive: true });
    mapEl.addEventListener('touchend', () => { if (press) { clearTimeout(press.t); press = null; } }, { passive: true });
    map.on('moveend', () => { if (lastSearch && !lastSearch.moving) areaBtn.hidden = false; if (lastSearch) lastSearch.moving = false; });
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (prefs.style === 'auto') setStyle('auto'); });
  }
  async function styleFor(name) {
    const s = STYLES[name] || STYLES.auto;
    if (s.satellite) return satelliteStyle();
    const url = s.auto ? (darkNow() ? STYLES.dark.url : STYLES.standard.url) : s.url;
    try { return await offlineStyle(maplibre, url); } catch { return url; }
  }
  const center = () => (map ? map.getCenter() : { lat: HOME_AT.lat, lng: HOME_AT.lng });

  function transitLayer(on) {
    if (!map || !map.getStyle()) return;
    for (const l of map.getStyle().layers || []) {
      if (l.type !== 'line' || !/rail|transit/i.test(l.id)) continue;
      try { map.setPaintProperty(l.id, 'line-color', on ? '#0e7490' : null); map.setPaintProperty(l.id, 'line-width', on ? 2.6 : null); } catch { /* not a styled line */ }
    }
  }

  function layersMenu(anchor) {
    const flip = (k, fn) => () => { prefs[k] = !prefs[k]; kvSet('maps:prefs', prefs); (fn || overlays)(); };
    menu(anchor, [
      ...Object.entries(STYLES).map(([k, s]) => ({ label: s.label, icon: prefs.style === k ? 'check' : null, onclick: () => setStyle(k) })),
      'sep',
      { label: 'Train and tram lines', icon: prefs.transit ? 'check' : 'train', onclick: flip('transit', () => transitLayer(prefs.transit)) },
      { label: features.maps ? 'Live traffic' : 'Live traffic (needs Google Maps)', icon: prefs.traffic ? 'check' : 'car', onclick: () => (features.maps ? flip('traffic')() : toast('Traffic needs Google Maps set up (Settings › Maps and trains).')) },
      { label: 'Bike paths', icon: prefs.bikes ? 'check' : 'route', onclick: flip('bikes') },
      { label: 'Hills', icon: prefs.hills ? 'check' : 'mountain', onclick: flip('hills') },
      { label: 'Rain radar', icon: prefs.radar ? 'check' : 'snow', onclick: flip('radar') },
      { label: '3D buildings and tilt', icon: prefs.tilt ? 'check' : 'city', onclick: () => toggle3d() },
      'sep',
      { label: 'Save this area for offline', icon: 'download', onclick: saveOffline },
      { label: 'Offline areas…', icon: 'list', onclick: offlineAreas },
    ]);
  }
  async function setStyle(k) {
    if (k === 'satellite' && !features.maps) { toast('Satellite needs Google Maps set up (Settings › Maps and trains).'); return; }
    prefs.style = k; kvSet('maps:prefs', prefs);
    if (map) map.setStyle(await styleFor(k));
  }
  function toggle3d() {
    prefs.tilt = !prefs.tilt; kvSet('maps:prefs', prefs);
    tilt.classList.toggle('on', !!prefs.tilt);
    if (map) map.easeTo({ pitch: prefs.tilt ? 55 : 0, duration: 600 });
    overlays();
  }
  // Extra layers on top of whichever map style is showing.
  let radarUrl = null;
  async function overlays() {
    if (!map || !map.isStyleLoaded()) return;
    const style = map.getStyle();
    const firstLabel = (style.layers || []).find((l) => l.type === 'symbol');
    const vector = Object.entries(style.sources || {}).find(([, src]) => src.type === 'vector');
    const drop = (id) => { if (map.getLayer(id)) map.removeLayer(id); if (map.getSource(id)) map.removeSource(id); };
    // Hills: shading from free elevation tiles (AWS open data, Terrarium format).
    drop('ch-hills');
    if (prefs.hills) {
      map.addSource('ch-hills', { type: 'raster-dem', tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, maxzoom: 14, attribution: 'Elevation: Mapzen, AWS' });
      map.addLayer({ id: 'ch-hills', type: 'hillshade', source: 'ch-hills', paint: { 'hillshade-exaggeration': 0.45, 'hillshade-shadow-color': '#3b3b3b' } }, firstLabel && firstLabel.id);
    }
    // Bike paths: cycleways from the map's own data, in green.
    if (map.getLayer('ch-bikes')) map.removeLayer('ch-bikes');
    if (prefs.bikes && vector) {
      map.addLayer({ id: 'ch-bikes', type: 'line', source: vector[0], 'source-layer': 'transportation', filter: ['any', ['==', ['get', 'subclass'], 'cycleway'], ['==', ['get', 'bicycle'], 'designated']], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#16a34a', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 1.2, 16, 4] } }, firstLabel && firstLabel.id);
    }
    // Rain radar: the latest picture from RainViewer (free; refreshed every 10 minutes).
    drop('ch-radar');
    if (prefs.radar) {
      try {
        if (!radarUrl || Date.now() - radarUrl.at > 600000) {
          const d = await (await fetch('https://api.rainviewer.com/public/weather-maps.json')).json();
          const last = d.radar && d.radar.past && d.radar.past[d.radar.past.length - 1];
          radarUrl = last ? { url: `${d.host}${last.path}/256/{z}/{x}/{y}/2/1_1.png`, at: Date.now() } : null;
        }
        if (radarUrl && !map.getSource('ch-radar')) {
          map.addSource('ch-radar', { type: 'raster', tiles: [radarUrl.url], tileSize: 256, maxzoom: 7, attribution: 'Radar: RainViewer' });
          map.addLayer({ id: 'ch-radar', type: 'raster', source: 'ch-radar', paint: { 'raster-opacity': 0.6 } });
        }
      } catch { toast('The rain radar didn\'t load.'); }
    }
    // Live traffic: Google's traffic lines, drawn over the map.
    drop('ch-traffic');
    if (prefs.traffic && features.maps) {
      map.addSource('ch-traffic', { type: 'raster', tiles: [`${location.origin}/api/v1/travel/tiles/traffic/{z}/{x}/{y}`], tileSize: 256, maxzoom: 20, attribution: 'Traffic © Google' });
      map.addLayer({ id: 'ch-traffic', type: 'raster', source: 'ch-traffic', paint: { 'raster-opacity': 0.9 } }, firstLabel && firstLabel.id);
    }
    // 3D: raise the buildings when the map is tilted.
    for (const l of style.layers || []) {
      if (l.type === 'fill-extrusion') { try { map.setLayoutProperty(l.id, 'visibility', prefs.tilt ? 'visible' : 'none'); } catch { /* fine */ } }
    }
    if (prefs.tilt && map.getPitch() < 30) map.easeTo({ pitch: 55, duration: 0 });
    tilt.classList.toggle('on', !!prefs.tilt);
  }

  // ----- Offline areas -----
  async function saveOffline() {
    if (!map) return;
    if (!window.caches) { toast('This browser can\'t keep maps offline.'); return; }
    if (STYLES[prefs.style] && STYLES[prefs.style].satellite) { toast('Switch to the Standard, Light or Dark map first.'); return; }
    const bb = map.getBounds();
    if (tooBig({ s: bb.getSouth(), w: bb.getWest(), n: bb.getNorth(), e: bb.getEast() })) { toast('That area is too big to save: zoom in a little.'); return; }
    const name = await prompt('Save this area for offline', { label: 'Name', value: '', placeholder: 'Tokyo, the Grampians…', ok: 'Download' });
    if (name == null) return;
    const t = toast('Downloading the map…', { ms: 600000 });
    try {
      const area = await saveArea(map, (done, all) => { if (t && t.set) t.set(`Downloading the map… ${Math.round((100 * done) / all)}%`); });
      const areas = (await kvGet('maps:offline')) || [];
      areas.unshift({ name: name.trim() || 'Saved area', ...area, savedAt: Date.now() });
      await kvSet('maps:offline', areas.slice(0, 20));
      if (t && t.close) t.close();
      toast(`Saved ${name.trim() || 'this area'} for offline${area.failed ? ` (${area.failed} pieces failed)` : ''}`);
    } catch (e) { if (t && t.close) t.close(); fail(e); }
  }
  async function offlineAreas() {
    const areas = (await kvGet('maps:offline')) || [];
    const list = h('div', null);
    const draw = () => list.replaceChildren(...(areas.length ? areas.map((a, i) => h('div', { class: 'ch-mrow' },
      h('span', { class: 'ch-mrow-ic' }, icon('download')),
      h('button', { type: 'button', class: 'ch-grow ch-linklike', onclick: () => { map && map.fitBounds([[a.bounds.w, a.bounds.s], [a.bounds.e, a.bounds.n]], { duration: 0 }); } }, h('b', null, a.name), h('span', { class: 'muted small' }, ` · ${new Date(a.savedAt).toLocaleDateString('en-AU')}`)),
      h('button', { type: 'button', class: 'icon-btn', title: 'Delete', onclick: async () => { await forgetArea(a); areas.splice(i, 1); await kvSet('maps:offline', areas); draw(); } }, icon('trash')))) : [h('p', { class: 'muted small' }, 'No saved areas. Use Layers › Save this area for offline.')]));
    draw();
    await dialog('Offline areas', h('div', null, h('p', { class: 'muted small' }, 'Saved maps work without a connection in this browser. Search, place cards and directions still need the internet.'), list), [{ label: 'Done', value: null }]);
  }

  function clearMarkers() { for (const m of markers) m.remove(); markers = []; }
  function pin(p, cls, onclick) {
    if (!maplibre || !map || !Number.isFinite(p.lat)) return null;
    const el = h('button', { type: 'button', class: `ch-pin ${cls || ''}`, title: p.name, onclick: (e) => { e.stopPropagation(); onclick && onclick(); } }, icon('pin'));
    const m = new maplibre.Marker({ element: el, anchor: 'bottom' }).setLngLat([p.lng, p.lat]).addTo(map);
    markers.push(m);
    return m;
  }
  function fit(points, pad = 80) {
    if (!map || !maplibre) return;
    const pts = points.filter((p) => Number.isFinite(p.lat));
    if (!pts.length) return;
    if (pts.length === 1) { map.flyTo({ center: [pts[0].lng, pts[0].lat], zoom: Math.max(map.getZoom(), 15) }); return; }
    const b = new maplibre.LngLatBounds();
    for (const p of pts) b.extend([p.lng, p.lat]);
    map.fitBounds(b, { padding: { top: pad, bottom: pad, right: pad, left: innerWidth > 760 ? 440 : pad }, maxZoom: 16 });
  }
  let currentRoute = null;
  function drawRoute(route) {
    currentRoute = route;
    if (!map || !map.isStyleLoaded()) return;
    if (map.getLayer('route')) map.removeLayer('route');
    if (map.getLayer('route-case')) map.removeLayer('route-case');
    if (map.getSource('route')) map.removeSource('route');
    if (!route || !route.polyline) return;
    const coords = decodePolyline(route.polyline);
    map.addSource('route', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'LineString', coordinates: coords } } });
    map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 9 } });
    map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0e7490', 'line-width': 5 } });
    fit(coords.filter((_, i) => i % Math.ceil(coords.length / 40) === 0 || i === coords.length - 1).map(([lng, lat]) => ({ lat, lng })));
  }

  // Where you are. With fly, the map shows the blue dot and follows you (tap again to stop).
  function whereAmI(fly) {
    if (fly && geo) { try { geo.trigger(); } catch { /* not ready */ } }
    if (!navigator.geolocation) { if (fly) toast('This browser can\'t share its location.'); return Promise.resolve(null); }
    return new Promise((resolve) => navigator.geolocation.getCurrentPosition((pos) => {
      here = { lat: pos.coords.latitude, lng: pos.coords.longitude, name: 'Your location' };
      resolve(here);
    }, () => { if (fly) toast('Location is off for this site.'); resolve(null); }, { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }));
  }
  let here = null;

  // A dropped pin: its address (from OpenStreetMap), how far it is, and the usual buttons.
  async function dropPin(lngLat) {
    const p = { name: 'Dropped pin', address: '', lat: +lngLat.lat.toFixed(6), lng: +lngLat.lng.toFixed(6), dropped: true };
    openPlace(p);
    try {
      const r = await api('GET', `/api/v1/travel/reverse?at=${p.lat},${p.lng}`);
      if (pinOpen === p) { Object.assign(p, { name: r.place.name, address: r.place.address }); openPlace(p, { again: true }); }
    } catch { /* keep "Dropped pin" */ }
  }
  let pinOpen = null;

  // ----- Saved places -----
  async function loadSaved() {
    const key = `places:${state.household}`;
    const cached = await kvGet(key);
    if (cached) saved = cached;
    try { saved = (await api('GET', `/api/v1/places?household=${state.household}`)).places; kvSet(key, saved); } catch { /* offline: cached copy */ }
  }
  const labelled = (list) => saved.find((p) => p.list === list);
  const lists = () => [...new Set(saved.filter((p) => !p.list.startsWith('_')).map((p) => p.list))].sort((a, b) => (a === 'Favourites' ? -1 : b === 'Favourites' ? 1 : a.localeCompare(b)));
  async function savePlace(p, list, name) {
    // A dropped pin gets a name of your own when it's saved.
    if (!name && p.dropped && !list.startsWith('_')) {
      name = await prompt('Name this place', { label: 'Name', value: p.name === 'Dropped pin' ? '' : p.name, placeholder: 'Car park, Picnic spot…', ok: 'Save' });
      if (name == null) return;
    }
    try {
      const r = await api('POST', '/api/v1/places', { household: state.household, list, placeId: p.id || p.placeId || '', name: (name && name.trim()) || p.name, address: p.address || '', lat: p.lat, lng: p.lng });
      saved = saved.filter((x) => !(list.startsWith('_') && x.list === list)).concat(r.place);
      kvSet(`places:${state.household}`, saved);
      toast(list.startsWith('_') ? `Set as ${labelOf(list)}` : `Saved to ${list}`);
    } catch (e) { fail(e); }
  }
  async function renamePlace(m) {
    const n = await prompt('Rename', { label: 'Name', value: m.name, ok: 'Save' });
    if (!n || !n.trim()) return;
    try { const r = await api('PUT', `/api/v1/places/${m.id}`, { name: n.trim() }); saved = saved.map((x) => (x.id === m.id ? r.place : x)); kvSet(`places:${state.household}`, saved); toast('Renamed'); } catch (e) { fail(e); }
  }
  function saveMenu(anchor, p) {
    menu(anchor, [
      ...(lists().length ? lists() : ['Favourites']).map((l) => ({ label: l, icon: l === 'Favourites' ? 'heart' : 'list', onclick: () => savePlace(p, l) })),
      { label: 'New list…', icon: 'plus', onclick: async () => { const n = await prompt('New list', { label: 'Name', placeholder: 'Coffee, Hikes…', ok: 'Save here' }); if (n && n.trim()) savePlace(p, n.trim()); } },
      'sep',
      ...LABELS.map(([list, label, ic]) => ({ label: `Set as ${label}`, icon: ic, onclick: () => savePlace(p, list) })),
    ]);
  }
  function rememberSearch(term, label) {
    searches = [{ term, label: label || '' }, ...searches.filter((x) => x.term !== term)].slice(0, 8);
    kvSet('maps:searches', searches);
  }
  function remember(p) {
    recent = [{ id: p.id || p.placeId || '', name: p.name, address: p.address || '', lat: p.lat, lng: p.lng }, ...recent.filter((r) => r.name !== p.name)].slice(0, 8);
    kvSet('maps:recent', recent);
  }

  // ----- Panels -----
  const searchBox = h('input', { class: 'ch-input', type: 'search', placeholder: 'Search places', 'aria-label': 'Search places', autocomplete: 'off' });
  // Suggestions while typing: your saved and recent places first, then Google's (one session
  // token per search, so only the place you open is billed).
  const suggestBox = h('div', { class: 'ch-map-suggest', role: 'listbox', hidden: true });
  let session = '';
  let typing = 0;
  let pick = -1;
  const newSession = () => { session = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)).replace(/[^\w-]/g, ''); };
  const hideSuggest = () => { suggestBox.hidden = true; suggestBox.replaceChildren(); pick = -1; };
  function showSuggest(items) {
    pick = -1;
    if (!items.length) { hideSuggest(); return; }
    suggestBox.replaceChildren(...items.map((p) => h('button', { type: 'button', class: 'ch-msug', role: 'option',
      onmousedown: (e) => e.preventDefault(),
      onclick: () => { hideSuggest(); searchBox.value = p.name; searchBox.blur(); openPlace(p, { session: p.local ? '' : session }); newSession(); } },
    icon(p.local ? (p.list ? 'heart' : 'clock') : 'pin'), h('span', null, h('b', null, p.name), p.address ? h('small', { class: 'muted' }, p.address) : null))));
    suggestBox.hidden = false;
  }
  searchBox.addEventListener('input', () => {
    const q = searchBox.value.trim();
    clearTimeout(typing);
    if (q.length < 2) { hideSuggest(); return; }
    const low = q.toLowerCase();
    const seen = new Set();
    const local = [...saved.map((p) => ({ ...p, local: true })), ...recent.map((p) => ({ ...p, local: true }))]
      .filter((p) => `${p.name} ${p.address || ''}`.toLowerCase().includes(low) && !seen.has(p.name) && seen.add(p.name)).slice(0, 3);
    showSuggest(local);
    if (q.length < 3 || !features.maps) return;
    if (!session) newSession();
    typing = setTimeout(async () => {
      try {
        const c = center();
        const r = await api('GET', `/api/v1/travel/suggest?q=${encodeURIComponent(q)}&near=${c.lat.toFixed(3)},${c.lng.toFixed(3)}&session=${session}`);
        if (searchBox.value.trim() !== q) return;
        const ids = new Set(local.map((p) => p.placeId || p.id).filter(Boolean));
        showSuggest([...local, ...r.places.filter((p) => !ids.has(p.id))]);
      } catch { /* keep what is shown */ }
    }, 250);
  });
  searchBox.addEventListener('blur', () => setTimeout(hideSuggest, 150));
  searchBox.addEventListener('keydown', (e) => {
    const opts = [...suggestBox.children];
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && opts.length && !suggestBox.hidden) {
      e.preventDefault();
      pick = (pick + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
      opts.forEach((o, i) => o.classList.toggle('on', i === pick));
      return;
    }
    if (e.key === 'Escape') { hideSuggest(); return; }
    if (e.key === 'Enter') { e.preventDefault(); if (pick >= 0 && opts[pick]) { opts[pick].click(); return; } hideSuggest(); search(searchBox.value); }
  });
  const searchRow = h('div', { class: 'ch-map-search' }, icon('search'), searchBox, suggestBox);

  function showHome() {
    drawRoute(null);
    clearMarkers();
    lastSearch = null; areaBtn.hidden = true;
    for (const p of saved) pin(p, p.list.startsWith('_') ? 'home' : 'saved', () => openPlace(p));
    const chips = h('div', { class: 'ch-map-chips' },
      LABELS.filter(([list], i) => i < 2 || labelled(list)).map(([list, label, ic]) => h('button', { type: 'button', class: 'ch-mchip', onclick: () => { const x = labelled(list); if (x) directions(null, { ...x, name: label }); else toast(`Open a place and choose Save › Set as ${label}`); } }, icon(ic), label)),
      CHIPS.map(([label, term, ic]) => h('button', { type: 'button', class: 'ch-mchip', onclick: () => search(term, label, { area: true }) }, icon(ic), label)));
    const listCards = lists().map((l) => h('button', { type: 'button', class: 'ch-mlist', onclick: () => showList(l) },
      icon(l === 'Favourites' ? 'heart' : 'list'), h('b', null, l), h('span', { class: 'muted small' }, `${saved.filter((p) => p.list === l).length} places`)));
    panel.replaceChildren(searchRow, chips,
      h('div', { class: 'ch-map-body' },
        h('div', { class: 'ch-mbtns' },
          h('button', { type: 'button', class: 'btn ch-map-dir', onclick: () => directions(null, null) }, icon('route'), 'Directions'),
          h('button', { type: 'button', class: 'btn', onclick: (e) => shareLocation(e.currentTarget) }, icon('live'), 'Share my location')),
        searches.length ? h('section', null, h('h3', { class: 'ch-map-h' }, 'Recent searches'), h('div', { class: 'ch-map-chips wrap' }, searches.map((x) => h('button', { type: 'button', class: 'ch-mchip', onclick: () => search(x.term, x.label || null) }, icon('history'), x.label || x.term)))) : null,
        h('p', { class: 'muted small' }, 'Tip: long-press the map (or right-click) to drop a pin.'),
        listCards.length ? h('section', null, h('h3', { class: 'ch-map-h' }, 'Saved'), h('div', { class: 'ch-mlists' }, listCards)) : h('p', { class: 'muted small' }, 'Save places to lists (Favourites, Coffee, Hikes…) from a place\'s card.'),
        tripLists(),
        h('button', { type: 'button', class: 'ch-mrow', onclick: showVisited }, h('span', { class: 'ch-mrow-ic' }, icon('history')), h('span', { class: 'ch-grow' }, h('b', null, 'Places you\'ve been'), h('span', { class: 'muted small' }, 'From your past trips'))),
        recent.length ? h('section', null, h('h3', { class: 'ch-map-h' }, 'Recently viewed'), recent.map((p) => row(p, 'history', () => openPlace(p)))) : null));
  }
  function row(p, ic, onclick, extra) {
    return h('button', { type: 'button', class: 'ch-mrow', onclick }, h('span', { class: 'ch-mrow-ic' }, icon(ic)), h('span', { class: 'ch-grow' }, h('b', null, p.name), p.address || p.type ? h('span', { class: 'muted small' }, [p.type, p.address].filter(Boolean).join(' · ')) : null), extra || null);
  }
  const back = (fn) => h('button', { type: 'button', class: 'icon-btn', title: 'Back', onclick: fn }, icon('left'));

  // Each upcoming trip is a list of its own: the places in its plan.
  function tripLists() {
    const box = h('section');
    (async () => {
      let trips = await kvGet(`trips:${state.household}`);
      if (!trips) { try { trips = (await api('GET', `/api/v1/trips?household=${state.household}`)).trips; } catch { trips = []; } }
      const now = today();
      const up = trips.filter((t) => t.start && (t.end || t.start) >= now).sort((a, b) => a.start.localeCompare(b.start)).slice(0, 4);
      if (!up.length) return;
      box.replaceChildren(h('h3', { class: 'ch-map-h' }, 'Trips'), h('div', { class: 'ch-mlists' }, up.map((t) => h('button', { type: 'button', class: 'ch-mlist trip', onclick: () => showTrip(t) }, icon('plane'), h('b', null, t.name), h('span', { class: 'muted small' }, `${t.stops || 0} in the plan`)))));
    })();
    return box;
  }
  async function showTrip(t) {
    let d = await kvGet(`trip:${t.id}`);
    try { d = await api('GET', `/api/v1/trips/${t.id}`); } catch { /* cached */ }
    const pts = ((d && d.stops) || []).filter((s) => s.place && Number.isFinite(s.place.lat)).map((s) => ({ ...s.place, name: s.title || s.place.name, day: s.day, time: s.time }));
    clearMarkers();
    pts.forEach((p) => pin(p, 'trip', () => openPlace(p)));
    fit(pts);
    panel.replaceChildren(h('div', { class: 'ch-map-head' }, back(showHome), h('h2', null, t.name), h('a', { class: 'small', href: `#/trips/${t.id}/map` }, 'Open trip')),
      h('div', { class: 'ch-map-body' }, pts.length ? pts.map((p) => row(p, 'pin', () => openPlace(p), p.day ? h('span', { class: 'muted small' }, p.day.slice(5)) : null)) : h('p', { class: 'muted small' }, 'No places in this trip\'s plan yet.')));
  }
  // Visited: the places in past trips' plans, as one personal map.
  async function showVisited() {
    panel.replaceChildren(h('div', { class: 'ch-map-head' }, back(showHome), h('h2', null, 'Places you\'ve been')), h('div', { class: 'ch-map-body' }, h('p', { class: 'muted small' }, 'Loading…')));
    let trips = await kvGet(`trips:${state.household}`);
    try { trips = (await api('GET', `/api/v1/trips?household=${state.household}`)).trips; } catch { /* cached */ }
    const now = today();
    const past = (trips || []).filter((t) => t.start && (t.end || t.start) < now).sort((a, b) => b.start.localeCompare(a.start)).slice(0, 12);
    const groups = [];
    for (const t of past) {
      let d = await kvGet(`trip:${t.id}`);
      if (!d) { try { d = await api('GET', `/api/v1/trips/${t.id}`); } catch { d = null; } }
      const pts = ((d && d.stops) || []).filter((x) => x.place && Number.isFinite(x.place.lat)).map((x) => ({ ...x.place, name: x.title || x.place.name }));
      if (!pts.length && t.place && Number.isFinite(t.place.lat)) pts.push({ ...t.place, name: t.place.name || t.name });
      if (pts.length) groups.push([t, pts]);
    }
    clearMarkers();
    const all = groups.flatMap(([, pts]) => pts);
    all.forEach((p) => pin(p, 'trip', () => openPlace(p)));
    fit(all);
    panel.lastChild.replaceChildren(...(groups.length ? groups.map(([t, pts]) => h('section', null, h('h3', { class: 'ch-map-h' }, `${t.name} · ${t.start.slice(0, 4)}`), pts.map((p) => row(p, 'pin', () => openPlace(p))))) : [h('p', { class: 'muted small' }, 'Past trips with places in their plan show here.')]));
  }

  function showList(l) {
    const pts = saved.filter((p) => p.list === l);
    clearMarkers();
    pts.forEach((p) => pin(p, 'saved', () => openPlace(p)));
    fit(pts);
    panel.replaceChildren(h('div', { class: 'ch-map-head' }, back(showHome), h('h2', null, l)),
      h('div', { class: 'ch-map-body' }, pts.map((p) => row(p, l === 'Favourites' ? 'heart' : 'pin', () => openPlace(p)))));
  }

  // Filters for search results (kept while you search): open now, rating, price, sort.
  const filt = { open: false, minRating: 0, price: [], sort: 'best' };
  async function search(term, label, { area = false } = {}) {
    term = String(term || '').trim();
    if (term.length < 2) return;
    searchBox.value = label ? `${label} ${area ? 'in this area' : 'nearby'}` : term;
    rememberSearch(term, label);
    panel.replaceChildren(searchRow, h('div', { class: 'ch-map-body' }, h('p', { class: 'muted small' }, 'Searching…')));
    try {
      const c = center();
      const qs = new URLSearchParams({ q: term, near: `${c.lat},${c.lng}` });
      if (area && map) { const b = map.getBounds(); qs.set('area', [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map((n) => n.toFixed(5)).join(',')); }
      if (filt.open) qs.set('open', '1');
      if (filt.minRating) qs.set('minRating', String(filt.minRating));
      if (filt.price.length) qs.set('price', filt.price.join(','));
      if (filt.sort === 'rating') qs.set('rich', '1');
      const r = await api('GET', `/api/v1/travel/places?${qs}`);
      const from = here || c;
      let places = r.places.map((p) => ({ ...p, meters: Number.isFinite(p.lat) ? metres(from, p) : null }));
      if (filt.sort === 'near') places.sort((a, b) => (a.meters ?? 1e9) - (b.meters ?? 1e9));
      if (filt.sort === 'rating') places.sort((a, b) => (b.rating || 0) - (a.rating || 0));
      clearMarkers();
      places.forEach((p) => pin(p, 'result', () => openPlace(p)));
      lastSearch = { term, label, moving: true };
      areaBtn.hidden = true;
      if (!area) fit(places);
      const fchip = (on, text, fn) => h('button', { type: 'button', class: `ch-mchip small${on ? ' on' : ''}`, onclick: () => { fn(); search(term, label, { area }); } }, text);
      const filters = h('div', { class: 'ch-map-chips wrap ch-mfilters' },
        fchip(filt.open, 'Open now', () => { filt.open = !filt.open; }),
        fchip(filt.minRating === 4, '4★ and up', () => { filt.minRating = filt.minRating === 4 ? 0 : 4; }),
        [1, 2, 3].map((n) => fchip(filt.price.includes(n), '$'.repeat(n), () => { filt.price = filt.price.includes(n) ? filt.price.filter((x) => x !== n) : [...filt.price, n]; })),
        h('select', { class: 'ch-select small', 'aria-label': 'Sort', onchange: (e) => { filt.sort = e.target.value; search(term, label, { area }); } },
          [['best', 'Best match'], ['near', 'Nearest'], ['rating', 'Highest rated']].map(([v, t]) => h('option', { value: v, selected: filt.sort === v }, t))));
      const extra = (p) => h('span', { class: 'muted small ch-mrow-end' }, [p.rating ? `★ ${p.rating.toFixed(1)}` : null, p.price || null, p.openNow != null ? (p.openNow ? 'Open' : 'Closed') : null, p.meters != null ? fmtDist(p.meters) : null].filter(Boolean).join(' · '));
      panel.replaceChildren(searchRow, h('div', { class: 'ch-map-head' }, back(showHome), h('h2', null, label || term)),
        r.source === 'google' ? filters : null,
        h('div', { class: 'ch-map-body' }, places.length ? places.map((p) => row(p, 'pin', () => openPlace(p), extra(p))) : h('p', { class: 'muted small' }, area ? 'Nothing found in this area. Zoom out and try Search this area.' : 'Nothing found.'),
          r.source !== 'google' ? h('p', { class: 'muted small' }, 'Only towns and cities can be found until Google Maps is set up.') : null));
    } catch (e) { panel.replaceChildren(searchRow, h('div', { class: 'ch-map-body' }, h('p', { class: 'muted' }, e.message))); }
  }

  async function openPlace(p, { session: sess = '', again = false } = {}) {
    pinOpen = p;
    if (!p.dropped) remember(p);
    lastSearch = null; areaBtn.hidden = true;
    clearMarkers();
    pin(p, 'open', null);
    if (map && Number.isFinite(p.lat) && !again) map.flyTo({ center: [p.lng, p.lat], zoom: Math.max(map.getZoom(), 15), offset: [innerWidth > 760 ? 200 : 0, innerWidth > 760 ? 0 : -120] });
    const pidOf = (x) => x.id || x.placeId;
    const mine = saved.filter((s) => (pidOf(p) && s.placeId === pidOf(p)) || (p.dropped && Math.abs(s.lat - p.lat) < 1e-5 && Math.abs(s.lng - p.lng) < 1e-5) || (s.id && s.id === p.id));
    const note = mine.find((s) => s.note);
    const card = h('div', { class: 'ch-map-body' }, h('p', { class: 'muted small' }, 'Loading…'));
    const extras = h('div', { class: 'ch-mextras' });
    const coords = Number.isFinite(p.lat) ? `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}` : '';
    const copy = async (t, what) => { try { await navigator.clipboard.writeText(t); toast(`${what} copied`); } catch { toast(t); } };
    const appleUrl = (d) => `https://maps.apple.com/?q=${encodeURIComponent(d.name)}&ll=${d.lat},${d.lng}`;
    const googleUrl = (d) => d.google || `https://www.google.com/maps/search/?api=1&query=${d.lat},${d.lng}`;
    const share = async (d) => {
      const url = `${location.origin}/#/maps?name=${encodeURIComponent(d.name)}&at=${ll(d)}${pidOf(d) ? `&place=${encodeURIComponent(pidOf(d))}` : ''}`;
      const text = [d.name, d.address].filter(Boolean).join(', ');
      if (navigator.share) { try { await navigator.share({ title: d.name, text, url: appleUrl(d) }); return; } catch { /* cancelled */ } }
      copy(`${text}\n${appleUrl(d)}\n${url}`, 'Place');
    };
    const base = (d) => {
      const photos = d.photos || [];
      const away = here && Number.isFinite(d.lat) ? metres(here, d) : null;
      return [
        photos.length ? h('div', { class: 'ch-mphotos' }, photos.map((ph) => h('figure', { class: 'ch-mphoto' }, h('img', { src: `/api/v1/travel/photo?name=${encodeURIComponent(ph.name)}&w=800`, alt: '', loading: 'lazy' }), ph.by ? h('figcaption', null, `Photo: ${ph.by}`) : null))) : null,
        h('div', { class: 'ch-mtitle' }, h('h2', null, d.name),
          h('div', { class: 'muted small' }, [d.rating ? `★ ${d.rating.toFixed(1)} (${d.ratings})` : null, d.type, d.price, away != null ? `${fmtDist(away)} away` : null].filter(Boolean).join(' · ')),
          d.openNow != null ? h('div', null, h('span', { class: `ch-open ${d.openNow ? 'yes' : 'no'}` }, d.openNow ? 'Open now' : 'Closed now')) : null,
          d.summary ? h('p', { class: 'small' }, d.summary) : null),
        h('div', { class: 'ch-mbtns' },
          h('button', { type: 'button', class: 'btn primary', onclick: () => directions(null, d) }, icon('route'), 'Directions'),
          cook ? h('button', { type: 'button', class: 'btn', onclick: (e) => saveMenu(e.currentTarget, d) }, icon('heart'), mine.length ? `Saved (${mine.map((m) => labelOf(m.list) || m.list).join(', ')})` : 'Save') : null,
          cook ? h('button', { type: 'button', class: 'btn', onclick: (e) => addToTrip(e.currentTarget, d) }, icon('plane'), 'Add to trip') : null,
          d.phone ? h('a', { class: 'btn', href: `tel:${d.phone.replace(/\s/g, '')}` }, icon('note'), 'Call') : null,
          d.website ? h('a', { class: 'btn', href: d.website, target: '_blank', rel: 'noopener' }, icon('link'), 'Website') : null,
          h('button', { type: 'button', class: 'btn', onclick: () => share(d) }, icon('share'), 'Share'),
          h('button', { type: 'button', class: 'btn', onclick: () => sendToPhone(d) }, icon('share'), 'Send to iPhone')),
        d.offers && d.offers.length ? h('div', { class: 'ch-map-chips wrap' }, d.offers.map((o) => h('span', { class: 'ch-mchip small static' }, o))) : null,
        h('div', { class: 'ch-mfacts' },
          d.address ? h('div', null, icon('pin'), h('span', null, d.address)) : null,
          d.hours && d.hours.length ? h('details', null, h('summary', null, icon('clock'), h('span', null, 'Opening hours')), h('ul', null, d.hours.map((x) => h('li', null, x)))) : null,
          d.phone ? h('div', null, icon('note'), h('a', { href: `tel:${d.phone.replace(/\s/g, '')}` }, d.phone)) : null,
          d.website ? h('div', null, icon('link'), h('a', { href: d.website, target: '_blank', rel: 'noopener' }, d.website.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''))) : null,
          coords ? h('div', null, icon('globe'), h('button', { type: 'button', class: 'ch-linklike', title: 'Copy', onclick: () => copy(coords, 'Coordinates') }, coords), h('button', { type: 'button', class: 'icon-btn small', title: 'Copy coordinates', onclick: () => copy(coords, 'Coordinates') }, icon('copy'))) : null,
          Number.isFinite(d.lat) ? h('div', null, icon('nav'), h('a', { href: appleUrl(d), target: '_blank', rel: 'noopener' }, 'Open in Apple Maps'), h('span', { class: 'muted' }, ' · '), h('a', { href: googleUrl(d), target: '_blank', rel: 'noopener' }, 'Google Maps')) : null),
        d.reviews && d.reviews.length ? h('details', { class: 'ch-mreviews' }, h('summary', null, icon('star'), h('span', null, `Reviews (${d.reviews.length} of ${d.ratings || d.reviews.length})`)),
          d.reviews.map((x) => h('blockquote', null, h('div', { class: 'muted small' }, [x.rating ? '★'.repeat(Math.round(x.rating)) : null, x.by, x.when].filter(Boolean).join(' · ')), h('p', { class: 'small' }, x.text)))) : null,
        mine.length ? h('section', { class: 'ch-mnote' }, h('h3', { class: 'ch-map-h' }, 'Your note'),
          h('textarea', { class: 'ch-input', rows: 2, placeholder: 'Add a note (kept in Satchel)', value: (note && note.note) || '', onchange: async (e) => { const m = note || mine[0]; try { const r = await api('PUT', `/api/v1/places/${m.id}`, { note: e.target.value }); saved = saved.map((x) => (x.id === m.id ? r.place : x)); kvSet(`places:${state.household}`, saved); toast('Note saved'); } catch (er) { fail(er); } } }),
          cook ? h('button', { type: 'button', class: 'btn small', onclick: () => renamePlace(mine[0]) }, icon('edit'), 'Rename') : null) : null,
        extras,
      ];
    };
    panel.replaceChildren(h('div', { class: 'ch-map-head' }, back(showHome)), card);
    card.replaceChildren(...base({ ...p, photos: [] }));
    loadExtras(p, extras);
    const pid = pidOf(p);
    if (pid && features.maps && !p.dropped) {
      try {
        const r = await api('GET', `/api/v1/travel/place?id=${encodeURIComponent(pid)}${sess ? `&session=${sess}` : ''}`);
        if (pinOpen !== p) return;
        card.replaceChildren(...base(r.place));
        if (!Number.isFinite(p.lat) && Number.isFinite(r.place.lat)) { // picked from suggestions: no position until now
          clearMarkers(); pin(r.place, 'open', null);
          if (map) map.flyTo({ center: [r.place.lng, r.place.lat], zoom: Math.max(map.getZoom(), 15), offset: [innerWidth > 760 ? 200 : 0, innerWidth > 760 ? 0 : -120] });
          remember(r.place);
          loadExtras(r.place, extras);
        }
      } catch { /* keep the basic card */ }
    }
  }

  // Under a place's card: nearby train, tram and bus stops with live departures (PTV), and the
  // air quality there now.
  async function loadExtras(p, box) {
    if (!Number.isFinite(p.lat)) return;
    const parts = [];
    const air = h('div', { class: 'ch-mfacts' });
    const stops = h('section');
    box.replaceChildren(stops, air);
    api('GET', `/api/v1/travel/air?at=${p.lat.toFixed(3)},${p.lng.toFixed(3)}`).then((a) => {
      if (a.aqi != null) air.replaceChildren(h('div', null, icon('sun'), h('span', null, `Air quality ${a.aqi} (${a.label})${a.uv != null ? ` · UV ${Math.round(a.uv)}` : ''}`)));
    }).catch(() => {});
    if (!features.ptv) return;
    try {
      const near = (await api('GET', `/api/v1/travel/ptv/near?at=${p.lat.toFixed(4)},${p.lng.toFixed(4)}`)).stops;
      if (!near.length) return;
      const seen = new Set();
      const pick = near.filter((x) => { const k = `${x.type}:${x.name}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 3);
      const rows = pick.map((st) => {
        const deps = h('div', { class: 'muted small' }, 'Loading…');
        api('GET', `/api/v1/travel/ptv/departures?type=${st.type}&stop=${st.id}`).then((d) => {
          const list = d.departures.slice(0, 3);
          deps.replaceChildren(...(list.length ? [h('span', { class: `ch-live${list[0].live ? '' : ' sched'}` }, list[0].live ? 'Live' : 'Timetable'), ' ', list.map((x) => `${x.minutes <= 0 ? 'now' : `${x.minutes} min`}${x.towards ? ` to ${x.towards}` : ''}${x.platform ? ` (plat ${x.platform})` : ''}`).join(', ')] : ['No departures soon']));
        }).catch(() => deps.replaceChildren('No live times'));
        return h('div', { class: 'ch-mstep' }, h('span', { class: 'ch-mrow-ic' }, icon(st.type === 1 ? 'route' : st.type === 2 ? 'car' : 'train')),
          h('div', { class: 'ch-grow' }, h('b', null, st.name), h('span', { class: 'muted small' }, ` · ${st.kind} · ${fmtDist(st.meters)}`), deps));
      });
      parts.push(h('h3', { class: 'ch-map-h' }, 'Public transport nearby'), ...rows);
      stops.replaceChildren(...parts);
    } catch { /* no PTV here */ }
  }

  async function addToTrip(anchor, p) {
    let trips = await kvGet(`trips:${state.household}`);
    if (!trips) { try { trips = (await api('GET', `/api/v1/trips?household=${state.household}`)).trips; } catch (e) { fail(e); return; } }
    const now = today();
    const up = trips.filter((t) => !t.start || (t.end || t.start) >= now).slice(0, 8);
    if (!up.length) { toast('No upcoming trips. Plan one in Trips first.'); return; }
    menu(anchor, up.map((t) => ({ label: t.name, icon: 'plane', onclick: async () => {
      try { await api('POST', `/api/v1/trips/${t.id}/stops`, { kind: 'activity', title: p.name, day: t.start || null, place: { name: p.name, address: p.address || '', lat: p.lat, lng: p.lng, id: p.id || p.placeId || '' } }); toast(`Added to ${t.name}`); } catch (e) { fail(e); }
    } })));
  }

  async function sendToPhone(p) {
    const link = `${location.origin}/#/maps?place=${encodeURIComponent(p.id || p.placeId || '')}&name=${encodeURIComponent(p.name)}&at=${ll(p)}`;
    if (features.howl) {
      try { await api('POST', '/api/v1/maps/send', { name: p.name, address: p.address || '', link }); toast('Sent to your iPhone'); return; } catch (e) { fail(e); return; }
    }
    try { await navigator.clipboard.writeText(link); toast('Link copied'); } catch { toast(link); }
  }

  // ----- Directions -----
  async function directions(from, to) {
    let mode = prefs.mode || 'drive';
    let when = 'now';
    let vias = [];
    const opt = { avoid: prefs.avoid || ['tolls'], prefer: prefs.prefer || '', only: prefs.only || [] };
    from = from || here || home() || null;
    const fromBtn = h('button', { type: 'button', class: 'ch-mfield' });
    const toBtn = h('button', { type: 'button', class: 'ch-mfield' });
    const viaBox = h('div', { class: 'ch-mvias' });
    const setF = () => fromBtn.replaceChildren(icon('nav'), h('span', null, from ? from.name : 'Choose start'));
    const setT = () => toBtn.replaceChildren(icon('pin'), h('span', null, to ? to.name : 'Choose destination'));
    const drawVias = () => viaBox.replaceChildren(...vias.map((v, i) => h('div', { class: 'ch-mvia' },
      h('span', { class: 'ch-mvia-n' }, String(i + 1)), h('span', { class: 'ch-grow' }, v.name),
      i ? h('button', { type: 'button', class: 'icon-btn small', title: 'Move up', onclick: () => { [vias[i - 1], vias[i]] = [vias[i], vias[i - 1]]; drawVias(); run(); } }, '↑') : null,
      i < vias.length - 1 ? h('button', { type: 'button', class: 'icon-btn small', title: 'Move down', onclick: () => { [vias[i + 1], vias[i]] = [vias[i], vias[i + 1]]; drawVias(); run(); } }, '↓') : null,
      h('button', { type: 'button', class: 'icon-btn small', title: 'Remove stop', onclick: () => { vias.splice(i, 1); drawVias(); run(); } }, icon('x')))));
    setF(); setT();
    const pickPlace = async (title) => {
      const input = h('input', { class: 'ch-input', type: 'search', placeholder: 'Search, or pick a saved place' });
      const list = h('div', { class: 'ch-mpick' });
      let chosen = null;
      const show = (places) => list.replaceChildren(...places.map((p) => h('button', { type: 'button', class: 'ch-mrow', onclick: () => { chosen = p; closeDlg(); } }, h('span', { class: 'ch-mrow-ic' }, icon('pin')), h('span', { class: 'ch-grow' }, h('b', null, p.name), h('span', { class: 'muted small' }, p.address || '')))));
      const quick = [here || { name: 'Your location', locate: true }, ...saved.filter((x) => x.list.startsWith('_')).map((x) => ({ ...x, name: `${labelOf(x.list)} · ${x.name}` })), ...saved.filter((x) => !x.list.startsWith('_')).slice(0, 8), ...recent.slice(0, 4)];
      show(quick);
      input.addEventListener('keydown', async (e) => { if (e.key !== 'Enter') return; e.preventDefault(); const c = center(); try { show((await api('GET', `/api/v1/travel/places?q=${encodeURIComponent(input.value)}&near=${c.lat},${c.lng}`)).places); } catch (er) { fail(er); } });
      let closeDlg = () => {};
      await dialog(title, h('div', null, input, list), [{ label: 'Cancel', value: null }], { onOpen: (d) => { closeDlg = () => d.close(); } });
      if (chosen && chosen.locate) chosen = await whereAmI(false);
      return chosen;
    };
    fromBtn.onclick = async () => { const p = await pickPlace('From'); if (p) { from = p; setF(); run(); } };
    toBtn.onclick = async () => { const p = await pickPlace('To'); if (p) { to = p; setT(); run(); } };
    const swap = h('button', { type: 'button', class: 'icon-btn', title: 'Swap', onclick: () => { [from, to] = [to, from]; vias.reverse(); drawVias(); setF(); setT(); run(); } }, '⇅');
    const addStop = h('button', { type: 'button', class: 'btn small', onclick: async () => { if (mode === 'transit') { toast('Stops on the way work for car, walking and cycling.'); return; } const p = await pickPlace('Add a stop'); if (p && vias.length < 8) { vias.push(p); drawVias(); run(); } } }, icon('plus'), 'Add stop');
    const modes = h('div', { class: 'ch-map-chips' });
    const drawModes = () => modes.replaceChildren(...MODES.map(([k, l, ic]) => h('button', { type: 'button', class: `ch-mchip${k === mode ? ' on' : ''}`, onclick: () => { mode = k; prefs.mode = k; kvSet('maps:prefs', prefs); drawModes(); drawOpts(); run(); } }, icon(ic), l)));
    const opts = h('div', { class: 'ch-map-chips wrap ch-mopts' });
    const keep = () => { prefs.avoid = opt.avoid; prefs.prefer = opt.prefer; prefs.only = opt.only; kvSet('maps:prefs', prefs); };
    const flipIn = (arr, v) => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
    const ochip = (on, text, fn) => h('button', { type: 'button', class: `ch-mchip small${on ? ' on' : ''}`, onclick: () => { fn(); keep(); drawOpts(); run(); } }, text);
    function drawOpts() {
      if (mode === 'drive') {
        opts.replaceChildren(h('span', { class: 'muted small' }, 'Avoid'), ...[['tolls', 'Tolls'], ['highways', 'Highways'], ['ferries', 'Ferries']].map(([k, t]) => ochip(opt.avoid.includes(k), t, () => { opt.avoid = flipIn(opt.avoid, k); })));
      } else if (mode === 'transit') {
        opts.replaceChildren(
          ...[['', 'Best'], ['less_walking', 'Less walking'], ['fewer_transfers', 'Fewer changes']].map(([k, t]) => ochip(opt.prefer === k, t, () => { opt.prefer = k; })),
          h('span', { class: 'muted small' }, 'Only'),
          ...[['train', 'Train'], ['tram', 'Tram'], ['bus', 'Bus']].map(([k, t]) => ochip(opt.only.includes(k), t, () => { opt.only = flipIn(opt.only, k); })),
          h('button', { type: 'button', class: 'ch-mchip small', onclick: () => parkRide() }, icon('car'), 'Drive to a station'));
      } else opts.replaceChildren();
    }
    drawModes(); drawOpts();
    const whenSel = h('select', { class: 'ch-select small', onchange: () => { when = whenSel.value; at.hidden = when === 'now'; run(); } }, [['now', 'Leave now'], ['leave', 'Leave at'], ['arrive', 'Arrive by']].map(([v, l]) => h('option', { value: v }, l)));
    const at = h('input', { class: 'ch-input small', type: 'datetime-local', hidden: true, onchange: () => run() });
    const out = h('div', { class: 'ch-map-body' });
    panel.replaceChildren(h('div', { class: 'ch-map-head' }, back(showHome), h('h2', null, 'Directions')),
      h('div', { class: 'ch-mdir' }, h('div', { class: 'ch-mdir-fields' }, fromBtn, viaBox, toBtn), swap), h('div', { class: 'ch-mwhen' }, addStop), modes, opts, h('div', { class: 'ch-mwhen' }, whenSel, at), out);

    const along = (r) => h('div', { class: 'ch-malong' }, h('h3', { class: 'ch-map-h' }, 'Along the way'),
      h('div', { class: 'ch-map-chips wrap' }, ALONG.map(([label, term, ic]) => h('button', { type: 'button', class: 'ch-mchip small', onclick: async () => {
        try {
          const res = await api('POST', '/api/v1/travel/places/along', { q: term, polyline: r.polyline });
          markers.filter((m) => m._along).forEach((m) => m.remove());
          markers = markers.filter((m) => !m._along);
          res.places.forEach((p) => { const m = pin(p, 'result', () => addVia(p)); if (m) m._along = true; });
          alongList.replaceChildren(...(res.places.length ? res.places.map((p) => row(p, ic, () => addVia(p), h('span', { class: 'ch-mchip small' }, icon('plus'), 'Add stop'))) : [h('p', { class: 'muted small' }, `No ${label.toLowerCase()} found along this route.`)]));
        } catch (e) { fail(e); }
      } }, icon(ic), label))), (alongList = h('div')));
    let alongList = null;
    // A place along the way becomes a stop (before the destination), and the route is worked out again.
    const addVia = (p) => {
      if (mode === 'transit') { toast('Stops on the way work for car, walking and cycling.'); return; }
      if (vias.length >= 8) { toast('Up to 8 stops on the way.'); return; }
      vias.push({ name: p.name, address: p.address || '', lat: p.lat, lng: p.lng });
      drawVias(); run();
      toast(`${p.name} added as a stop`);
    };

    async function run() {
      if (!from && !here) from = await whereAmI(false);
      setF();
      if (!from || !to) { out.replaceChildren(h('p', { class: 'muted small' }, 'Choose where from and where to.')); return; }
      if (!features.maps) { out.replaceChildren(h('p', { class: 'muted small' }, 'Directions need Google Maps set up (Settings › Maps and trains).')); return; }
      clearMarkers(); pin(from, 'home', null); vias.forEach((v) => pin(v, 'trip', null)); pin(to, 'open', null);
      out.replaceChildren(h('p', { class: 'muted small' }, 'Finding routes…'));
      const qs = new URLSearchParams({ from: ll(from), to: ll(to), mode });
      if (vias.length && mode !== 'transit') qs.set('via', vias.map(ll).join(';'));
      if (mode === 'drive' && opt.avoid.length) qs.set('avoid', opt.avoid.join(','));
      if (mode === 'transit' && opt.prefer) qs.set('prefer', opt.prefer);
      if (mode === 'transit' && opt.only.length) qs.set('only', opt.only.join(','));
      if (when !== 'now' && at.value) { qs.set('at', new Date(at.value).toISOString()); if (when === 'arrive') qs.set('arrive', '1'); }
      let routes;
      try { routes = (await api('GET', `/api/v1/travel/route?${qs}`)).routes; } catch (e) { out.replaceChildren(h('p', { class: 'muted' }, e.message)); return; }
      if (!routes.length) { out.replaceChildren(h('p', { class: 'muted small' }, 'No route found.')); drawRoute(null); return; }
      let pick = 0;
      const draw = () => {
        const r = routes[pick];
        drawRoute(r);
        out.replaceChildren(
          ...routes.map((x, i) => h('button', { type: 'button', class: `ch-mroute${i === pick ? ' on' : ''}`, onclick: () => { pick = i; draw(); } },
            h('div', { class: 'ch-mroute-top' }, h('b', null, fmtMin(x.minutes)), h('span', { class: 'muted small' }, x.leaves ? `${hhmm(x.leaves)} – ${hhmm(x.arrives)}` : fmtDist(x.meters)),
              x.labels && x.labels.includes('FUEL_EFFICIENT') ? h('span', { class: 'ch-mchip small static' }, 'Fuel-efficient') : null, i === 0 && routes.length > 1 ? h('span', { class: 'ch-mchip small static' }, 'Fastest') : null),
            h('div', { class: 'ch-mlegs' }, x.steps.map((s, j) => [j ? h('span', { class: 'muted' }, '›') : null, s.mode === 'transit'
              ? h('span', { class: 'ch-line', style: { background: s.color || '#475569', color: s.textColor || '#fff' } }, s.line || s.vehicleName)
              : h('span', { class: 'muted small' }, `${s.mode === 'walk' ? '🚶' : s.mode === 'bicycle' ? '🚲' : '🚗'} ${s.minutes} min`)])))),
          mode !== 'transit' && r.polyline ? along(r) : null,
          h('h3', { class: 'ch-map-h' }, 'Steps'),
          ...stepsOf(r),
          h('div', { class: 'ch-mbtns' },
            cook ? h('button', { type: 'button', class: 'btn', onclick: (e) => addToTrip(e.currentTarget, to) }, icon('plane'), 'Add to trip') : null,
            h('button', { type: 'button', class: 'btn', onclick: () => sendToPhone(to) }, icon('share'), 'Send to iPhone')));
      };
      draw();
    }
    // Drive to a train station, park, then public transport the rest of the way.
    async function parkRide() {
      if (!from || !to) { toast('Choose where from and where to first.'); return; }
      if (!features.ptv) { toast('This needs PTV set up (Settings › Maps and trains).'); return; }
      out.replaceChildren(h('p', { class: 'muted small' }, 'Looking for stations near the start…'));
      let res;
      try { res = (await api('GET', `/api/v1/travel/parkride?from=${ll(from)}&to=${ll(to)}`)).options; } catch (e) { out.replaceChildren(h('p', { class: 'muted' }, e.message)); return; }
      if (!res.length) { out.replaceChildren(h('p', { class: 'muted small' }, 'No train station within 12 km of the start gives a route.')); return; }
      const show = (o) => {
        drawRoute({ polyline: o.ride.polyline });
        clearMarkers(); pin(from, 'home', null); pin(o.station, 'trip', null); pin(to, 'open', null);
        out.replaceChildren(...res.map((x) => h('button', { type: 'button', class: `ch-mroute${x === o ? ' on' : ''}`, onclick: () => show(x) },
          h('div', { class: 'ch-mroute-top' }, h('b', null, fmtMin(x.minutes)), h('span', { class: 'muted small' }, `via ${x.station.name}`)),
          h('div', { class: 'ch-mlegs' }, h('span', { class: 'muted small' }, `🚗 ${x.drive.minutes} min`), h('span', { class: 'muted' }, '›'), h('span', { class: 'muted small' }, '🅿️ 5 min'),
            x.ride.steps.map((s) => [h('span', { class: 'muted' }, '›'), s.mode === 'transit' ? h('span', { class: 'ch-line', style: { background: s.color || '#475569', color: s.textColor || '#fff' } }, s.line || s.vehicleName) : h('span', { class: 'muted small' }, `🚶 ${s.minutes} min`)])))),
        h('h3', { class: 'ch-map-h' }, 'Steps'),
        h('div', { class: 'ch-mstep' }, h('span', { class: 'ch-mrow-ic' }, icon('car')), h('div', { class: 'ch-grow' }, h('b', null, `Drive to ${o.station.name}`), h('div', { class: 'muted small' }, `${fmtMin(o.drive.minutes)} · ${fmtDist(o.drive.meters)} · then park`))),
        ...stepsOf(o.ride));
      };
      show(res[0]);
    }
    function stepsOf(r) {
      if (r.steps.every((s) => s.mode !== 'transit') && r.turns && r.turns.length) {
        return r.turns.map((t) => h('div', { class: 'ch-mstep' }, h('span', { class: 'ch-mrow-ic' }, icon('route')), h('div', { class: 'ch-grow' }, t.text, t.meters ? h('div', { class: 'muted small' }, fmtDist(t.meters)) : null)));
      }
      return r.steps.map((s) => {
        if (s.mode !== 'transit') return h('div', { class: 'ch-mstep' }, h('span', { class: 'ch-mrow-ic' }, icon(s.mode === 'drive' ? 'car' : 'users')), h('div', { class: 'ch-grow' }, `${s.mode === 'walk' ? 'Walk' : s.mode === 'bicycle' ? 'Cycle' : 'Drive'} ${s.meters ? fmtDist(s.meters) : ''}`, h('div', { class: 'muted small' }, fmtMin(s.minutes))));
        const live = h('div', { class: 'muted small' });
        if (features.ptv && PTV_TYPE[s.vehicle] != null && /victoria|metro|ptv|v\/line|yarra/i.test(`${s.agency} ${s.lineName}`)) livePtv(s, live);
        return h('div', { class: 'ch-mstep' }, h('span', { class: 'ch-line', style: { background: s.color || '#475569', color: s.textColor || '#fff' } }, s.line || s.vehicleName),
          h('div', { class: 'ch-grow' }, h('b', null, `${s.from} → ${s.to}`), h('div', { class: 'muted small' }, [s.fromText || hhmm(s.fromAt), s.headsign ? `towards ${s.headsign}` : null, `${s.stops} stops`, fmtMin(s.minutes)].filter(Boolean).join(' · ')), live));
      });
    }
    async function livePtv(s, el) {
      try {
        const type = PTV_TYPE[s.vehicle];
        const stops = (await api('GET', `/api/v1/travel/ptv/stops?q=${encodeURIComponent(s.from.replace(/ (Railway )?Station.*$/i, ''))}`)).stops.filter((x) => x.type === type);
        if (!stops.length) return;
        const all = (await api('GET', `/api/v1/travel/ptv/departures?type=${type}&stop=${stops[0].id}`)).departures;
        const head = String(s.headsign || '').toLowerCase();
        const same = all.filter((d) => d.towards && head && (head.includes(d.towards.toLowerCase()) || d.towards.toLowerCase().includes(head.split(' ')[0])));
        const deps = (same.length ? same : all).slice(0, 3);
        if (deps.length) el.replaceChildren(h('span', { class: `ch-live${deps[0].live ? '' : ' sched'}` }, deps[0].live ? 'PTV live' : 'PTV'), ` next ${deps.map((d) => `${hhmm(d.at)}${d.platform ? ` (plat ${d.platform})` : ''}`).join(', ')}`);
      } catch { /* no live times */ }
    }
    run();
  }

  // ----- Share my location -----
  // A link anyone can open (no sign-in) showing where you are, for a set time, while this page
  // stays open. The iPhone app keeps sharing in the background.
  let shareState = null;
  function drawSharing() {
    if (!shareState) { sharing.hidden = true; return; }
    sharing.hidden = false;
    sharing.replaceChildren(icon('live'), h('span', { class: 'ch-grow' }, `Sharing your location until ${hhmm(new Date(shareState.until).toISOString())}`),
      h('button', { type: 'button', class: 'btn small', onclick: () => copyLink(shareState.url) }, 'Copy link'),
      h('button', { type: 'button', class: 'btn small', onclick: stopSharing }, 'Stop'));
  }
  async function copyLink(url) {
    if (navigator.share) { try { await navigator.share({ title: 'My location', url }); return; } catch { /* cancelled */ } }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch { toast(url); }
  }
  function shareLocation(anchor) {
    if (shareState) { copyLink(shareState.url); return; }
    if (!navigator.geolocation) { toast('This browser can\'t share its location.'); return; }
    menu(anchor, SHARE_TIMES.map(([m, label]) => ({ label: `For ${label}`, icon: 'clock', onclick: async () => {
      try {
        const pos = await whereAmI(false);
        const r = await api('POST', '/api/v1/live', { kind: 'here', minutes: m, lat: pos && pos.lat, lng: pos && pos.lng });
        shareState = { token: r.share.token, url: r.url, until: r.share.expiresAt, last: 0 };
        shareState.watch = navigator.geolocation.watchPosition((p) => {
          if (!shareState || Date.now() - shareState.last < 30000) return;
          shareState.last = Date.now();
          api('PUT', `/api/v1/live/${shareState.token}`, { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, heading: p.coords.heading }).catch(() => {});
        }, () => {}, { enableHighAccuracy: true, maximumAge: 15000 });
        shareState.timer = setTimeout(stopSharing, m * 60000);
        drawSharing();
        copyLink(r.url);
      } catch (e) { fail(e); }
    } })));
  }
  async function stopSharing() {
    if (!shareState) return;
    const s0 = shareState; shareState = null;
    navigator.geolocation.clearWatch(s0.watch); clearTimeout(s0.timer);
    drawSharing();
    try { await api('DELETE', `/api/v1/live/${s0.token}`); toast('Stopped sharing'); } catch (e) { fail(e); }
  }

  // ----- Start -----
  await loadSaved();
  const hm = home();
  if (map && hm) map.jumpTo({ center: [hm.lng, hm.lat] });
  const placeId = q0.get('place');
  const at0 = (q0.get('at') || '').split(',').map(Number);
  const near = (q0.get('near') || '').split(',').map(Number);
  if (map && near.length === 2 && near.every(Number.isFinite)) map.jumpTo({ center: [near[1], near[0]], zoom: 15 });
  if (q0.get('q')) search(q0.get('q'), q0.get('label') || null);
  else if (placeId || at0.length === 2) openPlace({ id: placeId || '', name: q0.get('name') || 'Place', lat: at0[0], lng: at0[1] });
  else if (q0.get('to')) { const [lat, lng] = q0.get('to').split(',').map(Number); directions(null, { name: q0.get('name') || 'Destination', lat, lng }); }
  else showHome();
}
