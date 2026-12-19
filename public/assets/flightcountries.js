// Flights › Countries: the countries you've lived in, visited, passed through or want to see,
// on a world map (Natural Earth, public domain, in /assets/countries.v2.json) and in a list.
// Each signed-in person keeps their own list. "Fill from flights" adds the countries of the
// airports you flew to without changing the ones already set.
import { h, icon, api, toast, fail, dialog, confirm } from './ui.js';
import { kvGet, kvSet } from './store.js';
import { flag } from './countries.js';
import { fl, frame, loadFlights } from './flights.js';
import { makeMap } from './flightcommon.js';

const STATUS = [['lived', 'Lived', '#7c3aed'], ['visited', 'Visited', '#16a34a'], ['layover', 'Layover', '#f59e0b'], ['wishlist', 'Wishlist', '#0ea5e9']];
const colourOf = (s) => (STATUS.find((x) => x[0] === s) || [])[2];
let shapes = null;
const loadShapes = () => { if (!shapes) shapes = fetch('/assets/countries.v2.json').then((r) => { if (!r.ok) throw new Error('The country map didn\'t load'); return r.json(); }).catch((e) => { shapes = null; throw e; }); return shapes; };

export async function renderCountries(main) {
  const body = h('div');
  frame(main, 'countries', body);
  let mine = new Map();
  let geo;
  try {
    const [r, g] = await Promise.all([api('GET', '/api/v1/visited-countries'), loadShapes(), loadFlights().catch(() => null)]);
    geo = g;
    mine = new Map(r.countries.map((c) => [c.code, c]));
  } catch (e) { body.replaceChildren(h('p', { class: 'muted' }, e.message)); return; }
  const names = new Map(geo.features.map((f) => [f.properties.code, f.properties]));
  const nameOf = (cc) => (names.get(cc) || {}).name || cc;
  let map = null;
  draw();
  if (!mine.size && !(await kvGet('flights:countries-welcome'))) welcome();

  function draw() {
    const counts = Object.fromEntries(STATUS.map(([k]) => [k, 0]));
    for (const c of mine.values()) counts[c.status]++;
    const been = [...mine.values()].filter((c) => c.status === 'lived' || c.status === 'visited' || c.status === 'layover');
    const byCont = new Map();
    for (const c of [...mine.values()].sort((a, b) => nameOf(a.code).localeCompare(nameOf(b.code)))) {
      const cont = (names.get(c.code) || {}).continent || 'Other';
      if (!byCont.has(cont)) byCont.set(cont, []);
      byCont.get(cont).push(c);
    }
    const contTotal = (cont) => geo.features.filter((f) => f.properties.continent === cont).length;
    const mapEl = h('div', { class: 'ch-fl-map ch-fl-cmap' });
    body.replaceChildren(
      h('div', { class: 'ch-fl-tiles' },
        h('div', { class: 'ch-fl-tile' }, h('b', null, String(been.length)), h('span', null, 'countries'), h('span', { class: 'muted small' }, `${Math.round((been.length / 195) * 100)}% of the world's 195`)),
        STATUS.map(([k, t, c]) => h('div', { class: 'ch-fl-tile' }, h('b', null, String(counts[k])), h('span', null, h('i', { class: 'ch-dot', style: { background: c } }), ` ${t}`)))),
      h('div', { class: 'ch-row' },
        h('button', { type: 'button', class: 'btn', onclick: fillFromFlights }, icon('plane'), 'Fill from flights'),
        h('button', { type: 'button', class: 'btn', onclick: () => pickCountry() }, icon('plus'), 'Add a country'),
        h('span', { class: 'muted small' }, 'Tap a country on the map to set it.')),
      h('div', { class: 'ch-card ch-fl-mapcard' }, mapEl),
      byCont.size ? h('div', { class: 'ch-fl-charts' }, [...byCont.entries()].map(([cont, list]) => h('div', { class: 'ch-card' },
        h('h3', null, cont, h('span', { class: 'muted small' }, ` · ${list.filter((c) => c.status !== 'wishlist').length} of ${contTotal(cont)}`)),
        h('div', { class: 'ch-fl-clist' }, list.map((c) => h('button', { type: 'button', class: 'ch-fl-crow', onclick: () => edit(c.code) },
          h('span', null, `${flag(c.code)} ${nameOf(c.code)}`), h('span', { class: 'ch-badge', style: { background: colourOf(c.status), color: '#fff' } }, (STATUS.find((x) => x[0] === c.status) || [])[1]),
          c.note ? h('span', { class: 'muted small ch-fl-cnote' }, c.note) : null)))))) : h('p', { class: 'muted' }, 'No countries yet.'));
    drawMap(mapEl).catch((e) => mapEl.replaceChildren(h('p', { class: 'muted ch-map-err' }, `The map couldn't load: ${e.message}`)));
  }

  async function drawMap(el) {
    if (map) { try { map.remove(); } catch { /* gone */ } map = null; }
    const { m, dark } = await makeMap(el, {});
    map = m;
    const data = { type: 'FeatureCollection', features: geo.features.map((f) => ({ ...f, properties: { ...f.properties, status: (mine.get(f.properties.code) || {}).status || '' } })) };
    const add = () => {
      if (m.getSource('ch-countries')) return;
      m.addSource('ch-countries', { type: 'geojson', data });
      m.addLayer({ id: 'ch-countries-fill', type: 'fill', source: 'ch-countries', paint: {
        'fill-color': ['match', ['get', 'status'], ...STATUS.flatMap(([k, , c]) => [k, c]), dark ? '#2a2d30' : '#d9dcd4'],
        'fill-opacity': ['case', ['==', ['get', 'status'], ''], 0.5, 0.75],
      } });
      m.addLayer({ id: 'ch-countries-line', type: 'line', source: 'ch-countries', paint: { 'line-color': dark ? '#55595e' : '#ffffff', 'line-width': 0.6 } });
      m.on('click', 'ch-countries-fill', (e) => { const f = e.features && e.features[0]; if (f) edit(f.properties.code); });
      m.on('mouseenter', 'ch-countries-fill', () => { m.getCanvas().style.cursor = 'pointer'; });
      m.on('mouseleave', 'ch-countries-fill', () => { m.getCanvas().style.cursor = ''; });
      m.jumpTo({ center: [20, 20], zoom: 0.6 });
    };
    if (m.isStyleLoaded()) add(); else m.once('load', add);
    m.on('styledata', () => { if (m.isStyleLoaded()) add(); });
  }

  async function edit(cc) {
    const cur = mine.get(cc);
    let status = cur ? cur.status : 'visited';
    const note = h('textarea', { rows: 3, maxlength: 1000, placeholder: 'Cities, years, memories' }, cur ? cur.note || '' : '');
    const seg = h('div', { class: 'ch-seg' }, STATUS.map(([k, t]) => h('button', { type: 'button', class: status === k ? 'on' : '', onclick: (e) => { status = k; for (const b of seg.children) b.classList.toggle('on', b === e.currentTarget); } }, t)));
    const buttons = [{ label: 'Cancel', value: null }];
    if (cur) buttons.push({ label: 'Remove', value: 'remove', danger: true });
    buttons.push({ label: 'Save', value: 'save', primary: true });
    const res = await dialog(`${flag(cc)} ${nameOf(cc)}`, h('div', null, seg, h('label', { class: 'field' }, 'Note', note)), buttons);
    try {
      if (res === 'remove') { await api('DELETE', `/api/v1/visited-countries/${cc}`); mine.delete(cc); draw(); }
      else if (res === 'save') {
        await api('PUT', '/api/v1/visited-countries', { countries: [{ code: cc, status, note: note.value }] });
        mine.set(cc, { code: cc, status, note: note.value });
        draw();
      }
    } catch (e) { fail(e); }
  }

  async function pickCountry() {
    const sel = h('select', null, geo.features.map((f) => f.properties).sort((a, b) => a.name.localeCompare(b.name)).map((p) => h('option', { value: p.code }, `${flag(p.code)} ${p.name}`)));
    const cc = await dialog('Add a country', h('label', { class: 'field' }, 'Country', sel), [{ label: 'Cancel', value: null }, { label: 'Next', primary: true, value: () => sel.value }]);
    if (cc) edit(cc);
  }

  async function fillFromFlights() {
    const now = new Date().toISOString().slice(0, 10);
    const add = new Map();
    for (const f of fl.flights.filter((x) => x.day <= now)) for (const a of [f.from, f.to]) if (a && a.country && !mine.has(a.country) && names.has(a.country)) add.set(a.country, { code: a.country, status: 'visited', note: '' });
    if (!add.size) { toast('Every country you flew to is already on your list.'); return; }
    if (!(await confirm(`Add ${add.size} countr${add.size === 1 ? 'y' : 'ies'}?`, `${[...add.keys()].map((c) => `${flag(c)} ${nameOf(c)}`).join(', ')} will be marked Visited. Countries you already set stay as they are; change any to Layover or Lived afterwards.`, { ok: 'Add' }))) return;
    try {
      await api('PUT', '/api/v1/visited-countries', { countries: [...add.values()], keep: true });
      for (const [k, v] of add) mine.set(k, v);
      draw();
    } catch (e) { fail(e); }
  }

  async function welcome() {
    kvSet('flights:countries-welcome', 1);
    const res = await dialog('Your countries', h('div', null,
      h('p', null, 'Keep a map of the countries you have lived in, visited, only passed through on a layover, or want to see.'),
      h('p', { class: 'muted small' }, 'Start from your flights: every country you flew to is added as Visited. You can change each one afterwards.')),
    [{ label: 'Start empty', value: null }, { label: 'Fill from flights', primary: true, value: true }]);
    if (res) fillFromFlights();
  }
}
