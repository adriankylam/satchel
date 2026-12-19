// Trips: a packing list made from a template, the trip's dates, activities and weather; a
// day-by-day plan with bookings, files and routes between stops (Google Maps, live PTV
// departures in Victoria); weather, money, holidays and share links. The open trip is kept
// on this device, and packing ticks made offline wait in an outbox.
import { h, icon, api, toast, fail, dialog, confirm, prompt, menu, pickFile, today, addDays, dayName, download } from './ui.js';
import { kvGet, kvSet } from './store.js';
import { page, go, state, canIn } from './app.js';
import { STARTER, ACTIVITIES, WEATHER, CATEGORIES, packingList, nightsBetween, asTemplate } from './packing.js';
import { CURRENCY, RATES_KNOWN, flag } from './countries.js';
import { offlineInfo, saveOffline, forgetOffline, openTripFile } from './tripoffline.js';

export const KINDS = [['flight', 'Flight', 'plane'], ['train', 'Train', 'train'], ['transit', 'Bus, tram or ferry', 'route'], ['car', 'Car or taxi', 'car'], ['stay', 'Stay', 'bed'], ['activity', 'Activity', 'pin'], ['food', 'Food', 'chef'], ['note', 'Note', 'note']];
const KIND = Object.fromEntries(KINDS.map(([k, l, i]) => [k, { label: l, icon: i }]));
const MOVES = new Set(['flight', 'train', 'transit', 'car']);
const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const ll = (p) => (p && Number.isFinite(p.lat) ? `${p.lat},${p.lng}` : null);
const mapsLink = (from, to, mode = 'transit') => `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(ll(from))}&destination=${encodeURIComponent(ll(to))}&travelmode=${mode === 'drive' ? 'driving' : mode === 'walk' ? 'walking' : mode}`;
const placeLink = (p) => (ll(p) ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p.name || ll(p))}${p.id ? `&query_place_id=${encodeURIComponent(p.id)}` : ''}` : null);

export function fmtRange(t) {
  if (!t.start) return 'No dates yet';
  const s = dayName(t.start, { day: 'numeric', month: 'short' });
  const e = t.end && t.end !== t.start ? dayName(t.end, { day: 'numeric', month: 'short', year: 'numeric' }) : dayName(t.start, { year: 'numeric' });
  return t.end && t.end !== t.start ? `${s} – ${e}` : `${s} ${e}`;
}
export function countdown(t) {
  if (!t.start) return '';
  const now = today();
  const n = nightsBetween(now, t.start);
  if (t.start > now) return n === 1 ? 'Tomorrow' : `In ${n} days`;
  if ((t.end || t.start) >= now) return 'Now';
  return '';
}

// Local day + time at the trip's place -> ISO instant (for "leave at" routes).
function zoned(day, time, tz) {
  const guess = new Date(`${day}T${time || '09:00'}:00Z`);
  if (!tz) return new Date(`${day}T${time || '09:00'}:00`).toISOString();
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(guess).map((p) => [p.type, p.value]));
    const shown = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`);
    return new Date(guess.getTime() - (shown - guess.getTime())).toISOString();
  } catch { return guess.toISOString(); }
}
const clock = (iso, tz) => (iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: tz || undefined }) : '');

// ---------- Place search ----------

async function findPlace(title, { kind = '', near } = {}) {
  const q = h('input', { class: 'ch-input', placeholder: kind === 'city' ? 'City or town' : 'Place, address or station' });
  const results = h('div', { class: 'ch-choices' });
  let chosen = null;
  const search = async () => {
    if (q.value.trim().length < 2) return;
    results.replaceChildren(h('p', { class: 'muted small' }, 'Searching…'));
    try {
      const r = await api('GET', `/api/v1/travel/places?q=${encodeURIComponent(q.value.trim())}${kind ? `&kind=${kind}` : ''}${near ? `&near=${near}` : ''}`);
      results.replaceChildren(...(r.places.length ? r.places.map((p) => h('label', { class: 'ch-choice' }, h('input', { type: 'radio', name: 'place', onchange: () => { chosen = p; } }),
        h('span', null, h('b', null, `${flag(p.country)} ${p.name}`), h('span', { class: 'muted small' }, ` ${p.address || p.region || ''}`)))) : [h('p', { class: 'muted small' }, 'Nothing found.')]));
      const first = results.querySelector('input');
      if (first) { first.checked = true; chosen = r.places[0]; }
    } catch (e) { results.replaceChildren(h('p', { class: 'muted small' }, e.message)); }
  };
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } });
  const typed = () => (q.value.trim() ? { name: q.value.trim() } : null);
  const ok = await dialog(title, h('div', null, h('div', { class: 'ch-row' }, q, h('button', { type: 'button', class: 'btn', onclick: search }, icon('search'), 'Search')), results,
    kind !== 'city' && !state.me.features.maps ? h('p', { class: 'muted small' }, 'Only cities and towns can be found until Google Maps is set up.') : null),
  [{ label: 'Cancel', value: null }, { label: 'Use typed name', value: 'typed' }, { label: 'Choose', primary: true, value: true }], { wide: true });
  if (ok === 'typed') return typed();
  return ok ? chosen || typed() : null;
}

// ---------- Trip list ----------

export async function renderTrips(main) {
  const box = h('div');
  const cook = canIn(state.household, 'cook');
  main.replaceChildren(...page('Trips', h('div', { class: 'ch-page' },
    h('div', { class: 'ch-head' }, h('h1', null, 'Trips'), h('span', { class: 'ch-grow' }), h('a', { class: 'btn', href: '#/flights' }, icon('globe'), 'Flights'),
      cook ? h('button', { type: 'button', class: 'btn', onclick: templates }, icon('list'), h('span', { class: 'hide-phone' }, 'Packing templates')) : null,
      cook ? h('button', { type: 'button', class: 'btn primary', onclick: async () => { const t = await newTrip(); if (t) go(`#/trips/${t.id}`); } }, icon('plus'), 'New trip') : null),
    box)));
  let trips;
  try { trips = (await api('GET', `/api/v1/trips?household=${state.household}`)).trips; kvSet(`trips:${state.household}`, trips); } catch (e) { trips = await kvGet(`trips:${state.household}`); if (!trips) { box.replaceChildren(h('p', { class: 'muted' }, e.message)); return; } }
  const now = today();
  const upcoming = trips.filter((t) => !t.start || (t.end || t.start) >= now).sort((a, b) => (a.start || '9').localeCompare(b.start || '9'));
  const past = trips.filter((t) => t.start && (t.end || t.start) < now);
  const meter = (t) => (t.items ? h('div', { class: 'ch-meter', title: `${t.packed} of ${t.items} packed` }, h('span', { style: { width: `${Math.round((100 * t.packed) / t.items)}%` } })) : null);
  const where = (t) => [fmtRange(t), t.place.name && t.place.name !== t.name ? t.place.name : null].filter(Boolean).join(' · ');
  const card = (t) => h('a', { class: 'ch-card ch-trip-card', href: `#/trips/${t.id}` },
    h('div', { class: 'ch-trip-flag' }, flag(t.place.country) || icon('plane')),
    h('div', { class: 'ch-grow' }, h('b', null, t.name), h('div', { class: 'muted small' }, where(t)), meter(t)),
    countdown(t) ? h('span', { class: 'ch-badge' }, countdown(t)) : null);
  // The next trip, large: countdown, packing and the weather it was planned for.
  const hero = (t) => {
    const wx = t.settings && t.settings.weather;
    const chips = [
      t.items ? h('span', { class: 'ch-chip' }, icon('bag'), `${t.packed}/${t.items} packed`) : null,
      wx && Number.isFinite(wx.high) ? h('span', { class: 'ch-chip' }, icon('sun'), `${Math.round(wx.low)}–${Math.round(wx.high)}°`) : null,
      t.start && t.end ? h('span', { class: 'ch-chip' }, icon('moon'), (() => { const n = nightsBetween(t.start, t.end); return n ? `${n} night${n === 1 ? '' : 's'}` : 'Day trip'; })()) : null,
    ].filter(Boolean);
    return h('a', { class: 'ch-card ch-trip-hero', href: `#/trips/${t.id}` },
      h('div', { class: 'ch-trip-hero-top' },
        h('div', { class: 'ch-trip-flag big' }, flag(t.place.country) || icon('plane')),
        h('div', { class: 'ch-grow' }, h('span', { class: 'ch-eyebrow' }, 'Next trip'), h('h2', null, t.name), h('div', { class: 'muted' }, where(t))),
        countdown(t) ? h('div', { class: 'ch-trip-count' }, countdown(t)) : null),
      meter(t),
      chips.length ? h('div', { class: 'ch-chips-row' }, chips) : null);
  };
  const planCard = cook ? h('button', { type: 'button', class: 'ch-card ch-trip-card ch-trip-new', onclick: async () => { const t = await newTrip(); if (t) go(`#/trips/${t.id}`); } }, h('div', { class: 'ch-trip-flag' }, icon('plus')), h('b', null, 'Plan a trip')) : null;
  const [next, ...later] = upcoming;
  const inboxBox = h('div');
  if (cook) drawInbox(inboxBox, upcoming.concat(past.slice(0, 5)));
  const sharedBox = h('div');
  if (state.me.sharedTrips) api('GET', '/api/v1/trips-shared').then((r) => sharedBox.replaceChildren(sharedSection(r.trips, card) || '')).catch(() => null);
  box.replaceChildren(
    inboxBox,
    next ? hero(next) : h('div', { class: 'ch-empty' }, h('p', null, 'No trips planned.'), h('p', { class: 'muted small' }, 'Make a trip to get a packing list from the weather and what you\'ll do, a day-by-day plan with bookings and routes, and a link to share it.')),
    later.length || (next && planCard) ? h('section', null, later.length ? h('h3', { class: 'ch-pass-head' }, 'Later') : null, h('div', { class: 'ch-trip-grid' }, later.map(card), next ? planCard : null)) : null,
    sharedBox,
    past.length ? h('details', { class: 'ch-past' }, h('summary', null, `Past trips (${past.length})`), h('div', { class: 'ch-trip-list past' }, past.map(card))) : null);
}

async function allTemplates() {
  let saved = [];
  try { saved = (await api('GET', `/api/v1/pack-templates?household=${state.household}`)).templates; } catch { /* offline */ }
  return [{ id: 'starter', name: 'Satchel\'s starter list', items: STARTER }, ...saved];
}

async function weatherFor(place, start, end) {
  if (!place || !Number.isFinite(place.lat) || !start) return null;
  try { return await api('GET', `/api/v1/travel/weather?at=${place.lat},${place.lng}&start=${start}&end=${end || start}`); } catch { return null; }
}

function activityBoxes(selected) {
  const set = new Set(selected);
  // Tap to pick: picked ones fill in (no tick boxes), in a tidy wrap of equal-height pills.
  const el = h('div', { class: 'ch-toggles', role: 'group' }, ACTIVITIES.map(([k, l, ic]) => h('label', { class: 'ch-toggle' }, h('input', { type: 'checkbox', checked: set.has(k), onchange: (e) => { if (e.target.checked) set.add(k); else set.delete(k); } }), icon(ic || 'check'), h('span', null, l))));
  el.value = () => [...set];
  return el;
}

// Trips shared with me by another household (travel buddy).
function sharedSection(trips, card) {
  return trips.length ? h('section', null, h('h3', { class: 'ch-pass-head' }, 'Shared with you'), h('div', { class: 'ch-trip-grid' }, trips.map(card))) : null;
}
export async function renderShared(main) {
  const box = h('div', null, h('p', { class: 'muted' }, 'Loading…'));
  main.replaceChildren(...page('Shared trips', h('div', { class: 'ch-page' }, h('div', { class: 'ch-head' }, h('h1', null, 'Trips shared with you')), box)));
  try {
    const { trips } = await api('GET', '/api/v1/trips-shared');
    const card = (t) => h('a', { class: 'ch-card ch-trip-card', href: `#/trips/${t.id}` },
      h('div', { class: 'ch-trip-flag' }, flag(t.place.country) || icon('plane')),
      h('div', { class: 'ch-grow' }, h('b', null, t.name), h('div', { class: 'muted small' }, fmtRange(t))),
      h('span', { class: 'ch-badge' }, t.role === 'cook' ? 'Can edit' : 'Can look'));
    box.replaceChildren(trips.length ? h('div', { class: 'ch-trip-grid' }, trips.map(card)) : h('p', { class: 'muted' }, 'Nothing shared with you right now.'));
  } catch (e) { box.replaceChildren(h('p', { class: 'muted' }, e.message)); }
}

// Bookings inbox: forwarded emails Satchel couldn't place on a trip by itself.
async function drawInbox(box, trips) {
  let data;
  try { data = await api('GET', `/api/v1/inbox?household=${state.household}`); } catch { return; }
  if (!data.items.length) { box.replaceChildren(); return; }
  const what = (it) => (it.stops && it.stops.length ? it.stops.map((s) => [s.title, s.day ? dayName(s.day, { day: 'numeric', month: 'short' }) : null].filter(Boolean).join(', ')).join(' · ') : 'No booking details found; files as a note');
  const file = (it) => async (e) => {
    if (!trips.length) { toast('Make a trip first, then file it there'); return; }
    menu(e.currentTarget, trips.map((t) => ({ label: t.name, icon: 'plane', onclick: async () => {
      try { const r = await api('POST', `/api/v1/inbox/${it.id}/file`, { household: state.household, trip: t.id }); toast(`Added ${r.filed} to ${t.name}`); drawInbox(box, trips); } catch (er) { fail(er); }
    } })));
  };
  box.replaceChildren(h('section', { class: 'ch-card ch-inbox' },
    h('div', { class: 'ch-inbox-head' }, icon('note'), h('b', null, `Bookings to file (${data.items.length})`)),
    data.items.map((it) => h('div', { class: 'ch-inbox-row' },
      h('div', { class: 'ch-grow' }, h('div', null, it.subject), h('div', { class: 'muted small' }, what(it))),
      h('button', { type: 'button', class: 'btn small', onclick: file(it) }, 'Add to trip'),
      h('button', { type: 'button', class: 'icon-btn small', title: 'Throw away', onclick: async () => { try { await api('DELETE', `/api/v1/inbox/${it.id}?household=${state.household}`); drawInbox(box, trips); } catch (er) { fail(er); } } }, icon('x'))))));
}

export async function newTrip() {
  let place = null;
  // Destination: a big card you tap, showing the flag and place once chosen.
  const whereName = h('span', { class: 'ch-nt-where-name' }, 'Where are you going?');
  const whereSub = h('span', { class: 'ch-nt-where-sub' }, 'Pick a city or town');
  const whereFlag = h('span', { class: 'ch-nt-where-icon' }, icon('pin'));
  const where = h('button', { type: 'button', class: 'ch-nt-where', onclick: async () => {
    const p = await findPlace('Where to?', { kind: 'city' });
    if (!p) return;
    place = p;
    whereFlag.replaceChildren(flag(p.country) || icon('pin'));
    whereName.textContent = p.name;
    whereSub.textContent = [p.region, p.countryName || p.country].filter(Boolean).join(', ') || 'Change';
    where.classList.add('set');
    if (!name.value) name.value = p.name;
    overseas.checked = !!p.country && p.country !== 'AU';
  } }, whereFlag, h('span', { class: 'ch-nt-where-text' }, whereName, whereSub), icon('right', 'ch-nt-chev'));
  const name = h('input', { class: 'ch-input', placeholder: 'Trip name, like Tokyo in April', 'aria-label': 'Trip name' });
  const start = h('input', { class: 'ch-input', type: 'date', value: addDays(today(), 14) });
  const end = h('input', { class: 'ch-input', type: 'date', value: addDays(today(), 21) });
  const nights = h('span', { class: 'ch-nt-nights' });
  const drawNights = () => {
    const n = start.value && end.value ? nightsBetween(start.value, end.value) : null;
    nights.replaceChildren(icon('moon'), n == null ? 'Dates' : n <= 0 ? 'Day trip' : `${n} night${n === 1 ? '' : 's'}`);
    nights.classList.toggle('bad', n != null && n < 0);
  };
  start.addEventListener('change', () => { if (end.value && end.value < start.value) end.value = start.value; drawNights(); });
  end.addEventListener('change', drawNights);
  drawNights();
  const people = h('input', { class: 'ch-input', value: state.me.user.name || '', placeholder: 'Names, with commas' });
  const acts = activityBoxes(['city', 'flight']);
  const overseas = h('input', { type: 'checkbox', role: 'switch' });
  const tpls = await allTemplates();
  const tpl = h('select', { class: 'ch-select' }, h('option', { value: '' }, 'An empty list'), tpls.map((t) => h('option', { value: t.id, selected: t.id === 'starter' }, t.name)));
  const section = (ic, title, ...kids) => h('section', { class: 'ch-nt-sec' }, h('h3', null, icon(ic), title), ...kids);
  const ok = await dialog('Plan a trip', h('div', { class: 'ch-nt' },
    where,
    section('calendar', 'When', h('div', { class: 'ch-nt-dates' }, h('label', { class: 'field' }, 'Leave', start), h('label', { class: 'field' }, 'Come home', end)), nights),
    section('plane', 'Trip',
      name,
      h('label', { class: 'ch-nt-switch' }, h('span', null, 'Going overseas'), overseas)),
    section('sun', 'What you\'ll do', acts),
    section('bag', 'Packing list', h('label', { class: 'field' }, 'Start from', tpl), h('p', { class: 'muted small' }, 'Satchel adds things for the weather forecast (or last year\'s weather for later trips), the nights and what you\'ll do.'))),
  [{ label: 'Cancel', value: null }, { label: 'Make the trip', primary: true, value: true }], { wide: true, cls: 'ch-nt-dialog' });
  if (!ok) return null;
  const travellers = people.value.split(',').map((s) => s.trim()).filter(Boolean);
  const weather = await weatherFor(place, start.value, end.value);
  const settings = { weather: weather ? { high: weather.high, low: weather.low, tags: weather.tags, source: weather.source } : undefined, currency: place && CURRENCY[place.country] };
  const chosen = tpls.find((t) => t.id === tpl.value);
  const items = chosen ? packingList(chosen.items, { nights: nightsBetween(start.value, end.value), travellers, activities: acts.value(), weather: weather ? weather.tags : [], international: overseas.checked }) : [];
  try {
    return (await api('POST', '/api/v1/trips', { household: state.household, name: name.value.trim() || (place && place.name) || 'New trip', place: place || {}, start: start.value || null, end: end.value || null, travellers, activities: [...acts.value(), ...(overseas.checked ? ['overseas'] : [])], settings, items })).trip;
  } catch (e) { fail(e); return null; }
}

async function editTripDetails(t) {
  let place = t.place;
  const where = h('button', { type: 'button', class: 'btn', onclick: async () => { const p = await findPlace('Where to?', { kind: 'city' }); if (p) { place = p; where.textContent = `${flag(p.country)} ${p.name}`; } } }, icon('pin'), place.name ? `${flag(place.country)} ${place.name}` : 'Choose a destination');
  const name = h('input', { class: 'ch-input', value: t.name });
  const start = h('input', { class: 'ch-input', type: 'date', value: t.start || '' });
  const end = h('input', { class: 'ch-input', type: 'date', value: t.end || '' });
  const people = h('input', { class: 'ch-input', value: t.travellers.join(', ') });
  const acts = activityBoxes(t.activities);
  const overseas = h('input', { type: 'checkbox', checked: t.activities.includes('overseas') });
  const ok = await dialog('Trip details', h('div', null, h('div', { class: 'field' }, 'Destination', where), h('label', { class: 'field' }, 'Trip name', name),
    h('div', { class: 'ch-grid2' }, h('label', { class: 'field' }, 'From', start), h('label', { class: 'field' }, 'To', end)),
    h('label', { class: 'ch-inline' }, overseas, 'Going overseas'), h('div', { class: 'field' }, 'What you\'ll do', acts)),
  [{ label: 'Cancel', value: null }, { label: 'Save', primary: true, value: true }], { wide: true });
  if (!ok) return null;
  const weather = await weatherFor(place, start.value, end.value);
  const settings = { ...t.settings, weather: weather ? { high: weather.high, low: weather.low, tags: weather.tags, source: weather.source } : t.settings.weather, currency: t.settings.currency || CURRENCY[place.country] };
  return (await api('PUT', `/api/v1/trips/${t.id}`, { name: name.value, place, start: start.value || null, end: end.value || null, travellers: people.value.split(',').map((s) => s.trim()).filter(Boolean), activities: [...acts.value(), ...(overseas.checked ? ['overseas'] : [])], settings })).trip;
}

// ---------- Packing templates ----------

async function templates() {
  const list = h('div');
  const draw = async () => {
    const ts = (await allTemplates()).filter((t) => t.id !== 'starter');
    list.replaceChildren(...(ts.length ? ts.map((t) => h('div', { class: 'ch-row ch-tpl' }, h('b', { class: 'ch-grow' }, t.name), h('span', { class: 'muted small' }, `${t.items.length} items`),
      h('button', { type: 'button', class: 'btn ghost small', onclick: async () => { const n = await prompt('Rename template', { value: t.name }); if (n) { await api('PUT', `/api/v1/pack-templates/${t.id}`, { name: n }).catch(fail); draw(); } } }, 'Rename'),
      h('button', { type: 'button', class: 'btn ghost small', onclick: async () => {
        const text = t.items.map((i) => `${i.category}: ${i.name}${i.qty !== 1 ? ` x${i.qty}` : ''}${i.who === 'shared' ? ' (shared)' : ''}`).join('\n');
        const v = await prompt(`Items in ${t.name}`, { value: text, multiline: true, label: 'One per line: Category: Item x2 (shared)' });
        if (v == null) return;
        const items = v.split('\n').map((line) => { const m = /^(?:([^:]+):\s*)?(.+?)(?:\s+x(\d+))?(\s*\(shared\))?$/.exec(line.trim()); return m && m[2] ? { category: (m[1] || 'Other').trim(), name: m[2].trim(), qty: Number(m[3] || 1), who: m[4] ? 'shared' : 'each' } : null; }).filter(Boolean);
        await api('PUT', `/api/v1/pack-templates/${t.id}`, { items }).catch(fail); draw();
      } }, 'Edit'),
      h('button', { type: 'button', class: 'icon-btn tiny', title: 'Delete', onclick: async () => { if (await confirm('Delete this template?', t.name, { ok: 'Delete', danger: true })) { await api('DELETE', `/api/v1/pack-templates/${t.id}`).catch(fail); draw(); } } }, icon('trash')))) : [h('p', { class: 'muted small' }, 'No templates of your own yet. On a trip\'s packing list, use More > Save as a template.')]));
  };
  await draw();
  await dialog('Packing templates', list, [{ label: 'Done', primary: true, value: true }], { wide: true });
}

// ---------- One trip ----------

export async function renderTrip(main, { id, tab }) {
  // Household cooks edit; people the trip is shared with get the role they were given.
  let cook = canIn(state.household, 'cook');
  let guest = false;
  let trip = null; let items = []; let stops = []; let shares = []; let rev = 0;
  const body = h('div');
  const head = h('div');
  const tabs = h('nav', { class: 'ch-tabs' });
  const save = () => kvSet(`trip:${id}`, { trip, items, stops, shares, rev });
  // Save for offline: files and the map around the bookings (tripoffline.js).
  const offlineBtn = h('button', { type: 'button', class: 'btn ghost small', title: 'Keep this trip\'s files and maps on this device' }, icon('download'), 'Save for offline');
  const showOffline = (info) => {
    offlineBtn.replaceChildren(icon('download'), info ? `Saved ${new Date(info.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}` : 'Save for offline');
    offlineBtn.title = info ? `On this device: ${info.files} of ${info.of} files, ${info.tiles} map tiles. Click to update or remove.` : 'Keep this trip\'s files and maps on this device';
  };
  offlineInfo(id).then(showOffline);
  offlineBtn.addEventListener('click', async () => {
    const info = await offlineInfo(id);
    if (info) {
      const pick = await dialog('Saved for offline', h('p', null, `Saved ${new Date(info.at).toLocaleString()}: ${info.files} of ${info.of} files and ${info.tiles} map tiles around the bookings. The plan and packing list are always kept once opened.`),
        [{ label: 'Remove from this device', value: 'remove', danger: true }, { label: 'Update', value: 'update', primary: true }]);
      if (pick === 'remove') { await forgetOffline(id); showOffline(null); toast('Removed from this device'); return; }
      if (pick !== 'update') return;
    }
    if (!navigator.onLine) { toast('Connect to the internet first'); return; }
    offlineBtn.disabled = true;
    try {
      const done = await saveOffline(trip, stops, (msg) => offlineBtn.replaceChildren(icon('download'), msg));
      save();
      showOffline(done);
      toast(`Saved for offline: ${done.files} of ${done.of} files${done.tiles ? ' and the maps' : ''}`);
    } catch (er) { fail(er); showOffline(info); } finally { offlineBtn.disabled = false; }
  });
  let current = tab;
  const side = h('aside', { class: 'ch-trip-side' });
  let sideDone = false;

  const drawHead = () => {
    const cd = countdown(trip);
    head.replaceChildren(
      h('div', { class: 'ch-head' }, h('a', { class: 'icon-btn', href: '#/trips', 'aria-label': 'All trips' }, icon('left')), h('h1', null, trip.name), cd ? h('span', { class: 'ch-badge' }, cd) : null, h('span', { class: 'ch-grow' }),
        offlineBtn,
        cook ? h('button', { type: 'button', class: 'icon-btn', title: 'More', onclick: (e) => menu(e.currentTarget, [
          { label: 'Edit trip details', icon: 'edit', onclick: async () => { try { const t = await editTripDetails(trip); if (t) { trip = t; sideDone = false; save(); draw(); } } catch (er) { fail(er); } } },
          { label: 'Download calendar file', icon: 'calendar', onclick: () => { location.href = `/api/v1/trips/${id}/calendar`; } },
          'sep',
          { label: 'Delete trip', icon: 'trash', danger: true, onclick: async () => { if (await confirm('Delete this trip?', 'Its packing list, plan, files and share links go too.', { ok: 'Delete', danger: true })) { try { await api('DELETE', `/api/v1/trips/${id}`); go('#/trips'); } catch (er) { fail(er); } } } },
        ]) }, icon('more')) : null),
      h('p', { class: 'muted' }, [trip.place.name ? `${flag(trip.place.country)} ${trip.place.name}` : null, fmtRange(trip), trip.travellers.length ? trip.travellers.join(', ') : null].filter(Boolean).join(' · ')));
    const packed = items.filter((i) => i.packed).length;
    tabs.replaceChildren(...[['plan', 'Plan', 'calendar'], ['packing', 'Packing', 'bag'], ['bookings', 'Bookings', 'note'], ['map', 'Map', 'route'], ['share', 'Share', 'share']].map(([k, l, ic]) => h('a', { href: `#/trips/${id}/${k}`, class: k === current ? 'on' : '' }, icon(ic), h('span', null, l),
      k === 'packing' && items.length ? h('span', { class: 'ch-tab-count' }, `${packed}/${items.length}`) : null)));
  };
  const draw = () => {
    if (!trip) return;
    if (!current) current = stops.length ? 'plan' : 'packing';
    drawHead();
    if (current === 'info') current = 'share';
    if (current === 'packing') drawPacking();
    else if (current === 'bookings') drawBookings();
    else if (current === 'map') drawMap();
    else if (current === 'share') drawShare();
    else drawPlan();
    if (!sideDone) drawSide();
  };

  // ----- Packing -----
  let mode = 'packed';
  let groupBy = 'person';
  let hideDone = false;
  const apply = async (op) => {
    if (op.op === 'put') Object.assign(items.find((i) => i.id === op.id) || {}, op.item);
    if (op.op === 'delete') items = items.filter((i) => i.id !== op.id);
    if (op.op === 'add') items.push({ packed: false, back: false, buy: false, qty: 1, person: '', category: 'Other', ...op.item, id: op.id });
    save(); draw();
    const q = (await kvGet(`tripq:${id}`)) || [];
    q.push({ ...op, at: Date.now() });
    await kvSet(`tripq:${id}`, q);
    await flush();
  };
  const flush = async () => {
    const q = (await kvGet(`tripq:${id}`)) || [];
    if (!q.length || !navigator.onLine) return;
    try {
      const r = await api('POST', `/api/v1/trips/${id}/batch`, { ops: q });
      await kvSet(`tripq:${id}`, []);
      items = r.items; rev = r.rev; save(); draw();
    } catch (e) { if (e.status && e.status < 500) { await kvSet(`tripq:${id}`, []); fail(e); } }
  };

  // Packing that learns from past trips (suggestions you can take or wave away).
  const learnBox = h('div');
  let learned = null;
  const learn = async () => {
    if (learned === null) {
      try { learned = await api('GET', `/api/v1/trips/${id}/learn`); } catch { learned = { drop: [], add: [] }; }
    }
    const gone = new Set((await kvGet(`learn:${id}`)) || []);
    const names = new Set(items.map((i) => i.name.trim().toLowerCase()));
    const add = learned.add.filter((x) => !gone.has(`+${x.name}`) && !names.has(x.name.toLowerCase()));
    const drop = learned.drop.filter((x) => !gone.has(`-${x.name}`) && names.has(x.name.toLowerCase()));
    if (!add.length && !drop.length) { learnBox.replaceChildren(); return; }
    const wave = async (k) => { gone.add(k); await kvSet(`learn:${id}`, [...gone]); learn(); };
    const chip = (x, sign) => h('span', { class: 'ch-learn-chip' },
      h('button', { type: 'button', class: 'ch-learn-do', title: sign === '+' ? `Packed on ${x.trips} past trips` : `Not packed on your last ${x.trips} trips`, onclick: () => {
        if (sign === '+') apply({ op: 'add', id: newId(), item: { name: x.name, qty: 1, person: '', category: x.category || 'Other' } });
        else for (const i of items.filter((i) => i.name.trim().toLowerCase() === x.name.toLowerCase())) apply({ op: 'delete', id: i.id });
        wave(`${sign}${x.name}`);
      } }, icon(sign === '+' ? 'plus' : 'x'), h('span', null, x.name)),
      h('button', { type: 'button', class: 'ch-learn-no', 'aria-label': 'Not this one', title: 'Not this one', onclick: () => wave(`${sign}${x.name}`) }, '×'));
    learnBox.replaceChildren(h('div', { class: 'ch-learn' },
      h('div', { class: 'ch-learn-head' }, icon('star'), h('b', null, `From your last ${learned.trips} trips`)),
      add.length ? h('div', { class: 'ch-learn-row' }, h('span', { class: 'muted small' }, 'You usually pack'), add.map((x) => chip(x, '+'))) : null,
      drop.length ? h('div', { class: 'ch-learn-row' }, h('span', { class: 'muted small' }, 'You never packed'), drop.map((x) => chip(x, '-'))) : null));
  };
  const drawPacking = () => {
    if (cook) learn();
    const key = mode;
    const done = items.filter((i) => i[key]).length;
    const visible = items.filter((i) => !(hideDone && i[key]));
    const groups = new Map();
    const people = ['', ...trip.travellers];
    for (const i of visible) {
      const g = groupBy === 'person' ? i.person : i.category;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(i);
    }
    const order = groupBy === 'person' ? [...new Set([...people, ...groups.keys()])] : [...new Set([...CATEGORIES, ...groups.keys()])];
    const row = (i) => h('div', { class: `ch-item${i[key] ? ' checked' : ''}` },
      h('label', { class: 'ch-tick' }, h('input', { type: 'checkbox', checked: i[key], disabled: !cook, onchange: (e) => apply({ op: 'put', id: i.id, item: { [key]: e.target.checked } }) }),
        h('span', { class: 'ch-item-text' }, h('span', null, i.name), i.qty > 1 ? h('span', { class: 'muted small' }, ` ×${i.qty}`) : null,
          i.buy ? h('span', { class: 'ch-badge warn' }, 'to buy') : null,
          groupBy === 'category' && i.person ? h('span', { class: 'muted small' }, ` · ${i.person}`) : groupBy === 'person' ? h('span', { class: 'muted small' }, ` · ${i.category}`) : null)),
      cook ? h('button', { type: 'button', class: 'icon-btn tiny', title: 'More', onclick: (e) => menu(e.currentTarget, [
        { label: 'Edit', icon: 'edit', onclick: () => editItem(i) },
        { label: i.buy ? 'Bought it' : 'Still to buy', icon: 'cart', onclick: () => apply({ op: 'put', id: i.id, item: { buy: !i.buy } }) },
        { label: 'Remove', icon: 'trash', danger: true, onclick: () => apply({ op: 'delete', id: i.id }) },
      ]) }, icon('more')) : null);
    const groupTitle = (g) => (groupBy === 'person' ? g || 'Everyone' : g);
    const addForm = h('form', { class: 'ch-add', onsubmit: (e) => {
      e.preventDefault();
      const t = e.target.elements;
      for (const line of t.t.value.split(/\n|;/).map((x) => x.trim()).filter(Boolean)) {
        const m = /^(.*?)(?:\s+x(\d+))?$/.exec(line);
        apply({ op: 'add', id: newId(), item: { name: m[1], qty: Number(m[2] || 1), person: t.p.value, category: t.c.value } });
      }
      t.t.value = '';
    } }, h('input', { name: 't', class: 'ch-input', placeholder: 'Add something, like "Snorkel" or "Socks x3"', autocomplete: 'off', enterkeyhint: 'done' }),
    h('select', { name: 'p', class: 'ch-select small', 'aria-label': 'Whose' }, people.map((p) => h('option', { value: p }, p || 'Everyone'))),
    h('select', { name: 'c', class: 'ch-select small hide-phone', 'aria-label': 'Category' }, CATEGORIES.map((c) => h('option', { value: c, selected: c === 'Other' }, c))),
    h('button', { class: 'btn primary', type: 'submit' }, icon('plus'), h('span', { class: 'hide-phone' }, 'Add')));
    const buyCount = items.filter((i) => i.buy).length;
    body.replaceChildren(
      h('div', { class: 'ch-row' },
        h('select', { class: 'ch-select small', 'aria-label': 'Ticking', onchange: (e) => { mode = e.target.value; draw(); } }, [['packed', 'Packing to go'], ['back', 'Packing to come home']].map(([v, l]) => h('option', { value: v, selected: v === mode }, l))),
        h('select', { class: 'ch-select small', 'aria-label': 'Group by', onchange: (e) => { groupBy = e.target.value; draw(); } }, [['person', 'By person'], ['category', 'By category']].map(([v, l]) => h('option', { value: v, selected: v === groupBy }, l))),
        h('label', { class: 'ch-inline' }, h('input', { type: 'checkbox', checked: hideDone, onchange: (e) => { hideDone = e.target.checked; draw(); } }), 'Hide ticked'),
        h('span', { class: 'ch-grow' }),
        cook ? h('button', { type: 'button', class: 'icon-btn', title: 'More', onclick: (e) => menu(e.currentTarget, [
          { label: 'Add from a template', icon: 'list', onclick: addFromTemplate },
          { label: 'Save as a template', icon: 'copy', onclick: async () => { const n = await prompt('Template name', { value: `${trip.name} list` }); if (n) { try { await api('POST', '/api/v1/pack-templates', { household: state.household, name: n, items: asTemplate(items) }); toast('Saved'); } catch (er) { fail(er); } } } },
          buyCount ? { label: `Put ${buyCount} "to buy" on a shopping list`, icon: 'cart', onclick: toShopping } : null,
          { label: 'Copy as text', icon: 'copy', onclick: () => navigator.clipboard.writeText(items.map((i) => `${i[key] ? '[x]' : '[ ]'} ${i.name}${i.qty > 1 ? ` x${i.qty}` : ''}${i.person ? ` (${i.person})` : ''}`).join('\n')).then(() => toast('Copied')) },
          'sep',
          { label: mode === 'back' ? 'Untick "come home"' : 'Untick everything', icon: 'x', onclick: async () => { try { items = (await api('POST', `/api/v1/trips/${id}/reset`, { which: mode })).items; save(); draw(); } catch (er) { fail(er); } } },
        ]) }, icon('more')) : null),
      items.length ? h('div', { class: 'ch-meter big', title: `${done} of ${items.length}` }, h('span', { style: { width: `${Math.round((100 * done) / items.length)}%` } })) : null,
      h('p', { class: 'muted small' }, items.length ? `${done} of ${items.length} ${mode === 'back' ? 'packed to come home' : 'packed'}` : 'Nothing on the list yet.',
        trip.settings.weather && trip.settings.weather.high != null ? ` · Weather ${trip.settings.weather.source === 'forecast' ? 'forecast' : 'last year'}: ${Math.round(trip.settings.weather.low)}° to ${Math.round(trip.settings.weather.high)}°${trip.settings.weather.tags.includes('rain') ? ', some rain' : ''}` : ''),
      cook ? addForm : null,
      cook ? learnBox : null,
      h('div', { class: 'ch-list' }, order.filter((g) => groups.has(g)).map((g) => h('section', { class: 'ch-aisle' }, h('h3', null, groupTitle(g), h('span', { class: 'muted small' }, ` ${groups.get(g).filter((i) => i[key]).length}/${groups.get(g).length}`)), groups.get(g).map(row)))));
  };
  const editItem = async (i) => {
    const name = h('input', { class: 'ch-input', value: i.name });
    const qty = h('input', { class: 'ch-input', type: 'number', min: 1, max: 99, value: i.qty });
    const person = h('select', { class: 'ch-select' }, ['', ...trip.travellers].map((p) => h('option', { value: p, selected: p === i.person }, p || 'Everyone')));
    const cat = h('select', { class: 'ch-select' }, [...new Set([...CATEGORIES, i.category])].map((c) => h('option', { value: c, selected: c === i.category }, c)));
    const ok = await dialog('Edit item', h('div', null, h('label', { class: 'field' }, 'Item', name), h('div', { class: 'ch-grid3' }, h('label', { class: 'field' }, 'How many', qty), h('label', { class: 'field' }, 'Whose', person), h('label', { class: 'field' }, 'Category', cat))), [{ label: 'Cancel', value: null }, { label: 'Save', primary: true, value: true }]);
    if (ok) apply({ op: 'put', id: i.id, item: { name: name.value.trim() || i.name, qty: Number(qty.value) || 1, person: person.value, category: cat.value } });
  };
  const addFromTemplate = async () => {
    const tpls = await allTemplates();
    const sel = h('select', { class: 'ch-select' }, tpls.map((t) => h('option', { value: t.id }, t.name)));
    const ok = await dialog('Add from a template', h('div', null, h('label', { class: 'field' }, 'Template', sel), h('p', { class: 'muted small' }, 'Only things not already on the list are added. The trip\'s dates, people, activities and weather decide what comes in.')), [{ label: 'Cancel', value: null }, { label: 'Add', primary: true, value: true }]);
    if (!ok) return;
    const t = tpls.find((x) => x.id === sel.value);
    const have = new Set(items.map((i) => `${i.name.toLowerCase()}|${i.person}`));
    const fresh = packingList(t.items, { nights: nightsBetween(trip.start, trip.end), travellers: trip.travellers, activities: trip.activities, weather: (trip.settings.weather && trip.settings.weather.tags) || [], international: trip.activities.includes('overseas') }).filter((i) => !have.has(`${i.name.toLowerCase()}|${i.person}`));
    if (!fresh.length) { toast('Nothing new to add'); return; }
    try { items = (await api('POST', `/api/v1/trips/${id}/items`, { items: fresh })).items; save(); draw(); toast(`Added ${fresh.length}`); } catch (e) { fail(e); }
  };
  const toShopping = async () => {
    let lists = [];
    try { lists = (await api('GET', `/api/v1/lists?household=${state.household}`)).lists; } catch (e) { fail(e); return; }
    if (!lists.length) { toast('Make a shopping list first'); return; }
    const sel = h('select', { class: 'ch-select' }, lists.map((l) => h('option', { value: l.id }, l.name)));
    const ok = await dialog('Put "to buy" items on a list', h('label', { class: 'field' }, 'Shopping list', sel), [{ label: 'Cancel', value: null }, { label: 'Add', primary: true, value: true }]);
    if (!ok) return;
    try { const r = await api('POST', `/api/v1/trips/${id}/to-list`, { list: sel.value }); toast(`Added ${r.added} to the list`); } catch (e) { fail(e); }
  };

  // ----- Plan -----
  const days = () => {
    if (!trip.start) return [];
    const out = [];
    for (let d = trip.start; d <= (trip.end || trip.start) && out.length < 60; d = addDays(d, 1)) out.push(d);
    for (const s of stops) if (s.day && !out.includes(s.day)) out.push(s.day);
    return out.sort();
  };
  let holidays = null;
  let weatherDays = null;
  const tripMap = (w = 640, hgt = 300) => {
    const pts = stops.flatMap((s) => [s.place, s.dest]).filter((p) => p && Number.isFinite(p.lat));
    return state.me.features.maps && pts.length ? h('a', { class: 'ch-trip-map', href: pts.length === 1 ? placeLink(pts[0]) : mapsLink(pts[0], pts[pts.length - 1], 'driving').replace('&travelmode=driving', `&waypoints=${encodeURIComponent(pts.slice(1, -1).slice(0, 9).map(ll).join('|'))}`), target: '_blank', rel: 'noopener noreferrer', title: 'Open in Google Maps' },
      h('img', { src: `/api/v1/travel/map?pts=${encodeURIComponent(pts.slice(0, 30).map(ll).join(';'))}&w=${w}&h=${hgt}`, alt: 'Map of the trip', loading: 'lazy' })) : null;
  };
  const stopRow = (s) => {
    const withPlace = stops.filter((x) => ll(x.dest) || ll(x.place));
    const nextFrom = (x) => { const n = withPlace.indexOf(x); return n >= 0 && n < withPlace.length - 1 ? withPlace[n + 1] : null; };
      const k = KIND[s.kind] || KIND.activity;
      const next = nextFrom(s);
      const from = ll(s.dest) ? s.dest : s.place;
      const to = MOVES.has(s.kind) && ll(s.place) && ll(s.dest) ? null : next && (ll(next.place) ? next.place : next.dest);
      return h('div', { class: `ch-stop kind-${s.kind}` },
        h('div', { class: 'ch-stop-time' }, s.time || '', s.endTime ? h('span', { class: 'muted small' }, `–${s.endTime}${s.endDay && s.endDay !== s.day ? ` (${dayName(s.endDay, { day: 'numeric', month: 'short' })})` : ''}`) : s.endDay && s.endDay !== s.day ? h('span', { class: 'muted small' }, `to ${dayName(s.endDay, { day: 'numeric', month: 'short' })}`) : null),
        h('div', { class: 'ch-stop-icon' }, icon(k.icon)),
        h('div', { class: 'ch-grow' },
          h('b', null, s.title),
          s.place.name || s.dest.name ? h('div', { class: 'muted small' }, s.place.name ? (placeLink(s.place) ? h('a', { href: placeLink(s.place), target: '_blank', rel: 'noopener noreferrer' }, s.place.name) : s.place.name) : null, s.dest.name ? ` → ${s.dest.name}` : null) : null,
          s.ref ? h('span', { class: 'ch-chip ch-ref', title: 'Booking reference' }, s.ref) : null,
          s.notes ? h('p', { class: 'ch-pre small' }, s.notes) : null,
          s.files.length ? h('div', { class: 'ch-chips' }, s.files.map((f) => h('a', { class: 'ch-chip', href: `/api/v1/trip-files/${id}/${f.id}`, target: '_blank', rel: 'noopener', onclick: (e) => openTripFile(e, id, f, () => toast('This file wasn\'t saved for offline. Use Save for offline on the trip next time.')) }, icon('note'), f.name))) : null,
          h('div', { class: 'ch-row' },
            MOVES.has(s.kind) && ll(s.place) && ll(s.dest) ? h('button', { type: 'button', class: 'btn ghost small', onclick: () => routeDialog(s.place, s.dest, s) }, icon('route'), 'Route and times') : null,
            to && from && ll(to) && ll(from) && !MOVES.has(s.kind) ? h('button', { type: 'button', class: 'btn ghost small', onclick: () => routeDialog(from, to, { day: next.day || s.day, time: s.endTime || s.time, title: `${s.title} → ${next.title}` }) }, icon('route'), `Get to ${next.title}`) : null)),
        cook ? h('button', { type: 'button', class: 'icon-btn tiny', title: 'More', onclick: (e) => menu(e.currentTarget, [
          { label: 'Edit', icon: 'edit', onclick: () => editStop(s) },
          { label: 'Attach a file', icon: 'upload', onclick: () => attach(s) },
          ...s.files.map((f) => ({ label: `Remove ${f.name}`, icon: 'x', onclick: async () => { try { await api('DELETE', `/api/v1/trip-stops/${s.id}/assets/${f.id}`); await pull(); } catch (er) { fail(er); } } })),
          'sep',
          { label: 'Delete', icon: 'trash', danger: true, onclick: async () => { if (await confirm('Delete this?', s.title, { ok: 'Delete', danger: true })) { try { await api('DELETE', `/api/v1/trip-stops/${s.id}`); stops = stops.filter((x) => x.id !== s.id); save(); draw(); } catch (er) { fail(er); } } } },
        ]) }, icon('more')) : null);
  };
  const drawPlan = () => {
    const byDay = new Map();
    for (const s of stops) { const k = s.day || ''; if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(s); }
    const list = days();
    if (byDay.has('')) list.push('');
    const hol = (d) => (holidays || []).filter((x) => x.day === d);
    const wx = (d) => (weatherDays || []).find((x) => x.day === d);
    body.replaceChildren(
      cook ? h('div', { class: 'ch-row' }, h('button', { type: 'button', class: 'btn primary', onclick: () => editStop(null, trip.start) }, icon('plus'), 'Add to the plan'), h('span', { class: 'muted small' }, 'Flights, trains, stays, things to do, notes.')) : null,
      list.length ? list.map((d) => h('section', { class: 'ch-tday' },
        h('h3', null, d ? dayName(d) : 'No date yet',
          d && wx(d) ? h('span', { class: 'muted small ch-tday-wx' }, ` ${Math.round(wx(d).min)}–${Math.round(wx(d).max)}°${wx(d).rain >= 2 ? ' · rain' : ''}`) : null,
          d && hol(d).length ? h('span', { class: 'ch-badge' }, hol(d).map((x) => x.name).join(', ')) : null,
          cook && d ? h('button', { type: 'button', class: 'icon-btn tiny', title: 'Add to this day', onclick: () => editStop(null, d) }, icon('plus')) : null,
          cook && d && (byDay.get(d) || []).filter((x) => !x.time && ll(x.place)).length >= 3 ? h('button', { type: 'button', class: 'btn ghost small', title: 'Put this day\'s untimed places in the shortest walking order', onclick: () => bestOrder(d) }, icon('route'), 'Best order') : null),
        (byDay.get(d) || []).map(stopRow),
        !(byDay.get(d) || []).length ? h('p', { class: 'muted small ch-tday-empty' }, 'Nothing planned.') : null)) : h('p', { class: 'ch-empty' }, 'Add the trip\'s dates to plan it day by day.'));
  };

  const placeButton = (label, value, onPick, opts) => {
    const b = h('button', { type: 'button', class: 'btn small', onclick: async () => { const p = await findPlace(label, opts); if (p) { onPick(p); b.textContent = p.name; } } }, icon('pin'), value && value.name ? value.name : 'Choose');
    return b;
  };
  const editStop = async (s, day, kindDef) => {
    const f = s ? { ...s, place: { ...s.place }, dest: { ...s.dest } } : { kind: kindDef || 'activity', title: '', day: day || trip.start, time: '', endDay: '', endTime: '', place: {}, dest: {}, ref: '', notes: '' };
    const near = ll(trip.place);
    const destRow = h('div', { class: 'field' }, 'To', placeButton('Going to', f.dest, (p) => { f.dest = p; }, { near }));
    const kind = h('select', { class: 'ch-select', onchange: (e) => { f.kind = e.target.value; destRow.hidden = !MOVES.has(f.kind); } }, KINDS.map(([k, l]) => h('option', { value: k, selected: k === f.kind }, l)));
    destRow.hidden = !MOVES.has(f.kind);
    const inp = (k, attrs = {}) => h('input', { class: 'ch-input', value: f[k] || '', oninput: (e) => { f[k] = e.target.value; }, ...attrs });
    const ok = await dialog(s ? 'Edit' : 'Add to the plan', h('div', null,
      h('div', { class: 'ch-grid2' }, h('label', { class: 'field' }, 'Kind', kind), h('label', { class: 'field' }, 'Name', inp('title', { placeholder: 'QF79 to Tokyo, Hotel Gracery, Ghibli Museum' }))),
      h('div', { class: 'ch-grid4' }, h('label', { class: 'field' }, 'Day', inp('day', { type: 'date' })), h('label', { class: 'field' }, 'Time', inp('time', { type: 'time' })), h('label', { class: 'field' }, 'Until (day)', inp('endDay', { type: 'date' })), h('label', { class: 'field' }, 'Until (time)', inp('endTime', { type: 'time' }))),
      h('div', { class: 'field' }, 'Where (from)', placeButton('Where', f.place, (p) => { f.place = p; if (!f.title) f.title = p.name; }, { near })),
      destRow,
      h('label', { class: 'field' }, 'Booking reference', inp('ref', { autocomplete: 'off' })),
      h('label', { class: 'field' }, 'Notes', h('textarea', { rows: 3, oninput: (e) => { f.notes = e.target.value; } }, f.notes || ''))),
    [{ label: 'Cancel', value: null }, { label: s ? 'Save' : 'Add', primary: true, value: true, check: () => { if (!String(f.title || '').trim()) { toast('Give it a name'); return false; } return true; } }], { wide: true });
    if (!ok) return;
    const payload = { kind: f.kind, title: f.title, day: f.day || null, time: f.time || null, endDay: f.endDay || null, endTime: f.endTime || null, place: f.place, dest: MOVES.has(f.kind) ? f.dest : {}, ref: f.ref, notes: f.notes };
    try {
      if (s) { const r = await api('PUT', `/api/v1/trip-stops/${s.id}`, payload); stops = stops.map((x) => (x.id === s.id ? r.stop : x)); } else { const r = await api('POST', `/api/v1/trips/${id}/stops`, payload); stops.push(r.stop); }
      await pull();
    } catch (e) { fail(e); }
  };
  const attach = async (s) => {
    const files = await pickFile('application/pdf,image/*,.pkpass,text/plain,.ics', true);
    for (const file of files || []) {
      try { await api('POST', `/api/v1/trip-stops/${s.id}/assets`, file, { type: file.type || (file.name.endsWith('.pkpass') ? 'application/vnd.apple.pkpass' : 'application/octet-stream') }); } catch (e) { fail(e); }
    }
    await pull();
  };

  // Routes between two places (Google), with live departures for Victorian stations (PTV).
  const routeDialog = async (from, to, s) => {
    const modeSel = h('select', { class: 'ch-select small' }, [['transit', 'Public transport'], ['drive', 'Drive'], ['walk', 'Walk']].map(([v, l]) => h('option', { value: v }, l)));
    const when = h('select', { class: 'ch-select small' }, [['leave', 'Leave at'], ['arrive', 'Arrive by']].map(([v, l]) => h('option', { value: v }, l)));
    const day = h('input', { class: 'ch-input small', type: 'date', value: s.day || today() });
    const time = h('input', { class: 'ch-input small', type: 'time', value: s.time || '09:00' });
    const out = h('div', { class: 'ch-routes' });
    // Times are in the start's zone: Melbourne for legs at home, else the trip's.
    const homeLeg = from.lat < -33.9 && from.lat > -39.3 && from.lng > 140.9 && from.lng < 150.1;
    let tz = homeLeg ? 'Australia/Melbourne' : trip.place.tz;
    const go2 = async () => {
      if (!state.me.features.maps) { out.replaceChildren(h('p', { class: 'muted small' }, 'Routes need Google Maps (the GOOGLE_MAPS_KEY secret). Google Maps itself still opens below.')); return; }
      out.replaceChildren(h('p', { class: 'muted small' }, 'Finding routes…'));
      try {
        const at = zoned(day.value, time.value, tz);
        const r = await api('GET', `/api/v1/travel/route?from=${ll(from)}&to=${ll(to)}&mode=${modeSel.value}&at=${encodeURIComponent(at)}${when.value === 'arrive' ? '&arrive=1' : ''}`);
        if (!r.routes.length) { out.replaceChildren(h('p', { class: 'muted small' }, 'No route found for that time.')); return; }
        if (r.routes[0].tz) tz = r.routes[0].tz;
        out.replaceChildren(...r.routes.map((rt) => h('div', { class: 'ch-card ch-route' },
          h('div', { class: 'ch-row' }, h('b', null, `${rt.minutes} min`), rt.leaves ? h('span', { class: 'muted small' }, `${clock(rt.leaves, tz)} → ${clock(rt.arrives, tz)}`) : null, rt.meters ? h('span', { class: 'muted small' }, `${(rt.meters / 1000).toFixed(1)} km`) : null),
          h('ol', { class: 'ch-route-steps' }, rt.steps.map((st) => (st.mode === 'transit'
            ? h('li', null, h('span', { class: 'ch-line', style: { background: st.color || 'var(--mini-accent)', color: st.textColor || '#fff' } }, st.line || st.vehicleName), ` ${st.vehicleName || ''} from `, h('b', null, st.from), ` at ${st.fromText || clock(st.fromAt, st.tz || tz)} to `, h('b', null, st.to), ` (${st.stops} stop${st.stops === 1 ? '' : 's'}, ${st.minutes} min${st.headsign ? `, towards ${st.headsign}` : ''})`,
              state.me.features.ptv && inVictoria(st, from) ? h('button', { type: 'button', class: 'btn ghost small', onclick: (e) => liveDepartures(e.currentTarget, st) }, 'Live departures') : null)
            : h('li', { class: 'muted' }, `${st.mode === 'walk' ? 'Walk' : st.mode === 'drive' ? 'Drive' : 'Go'} ${st.minutes} min${st.meters ? ` (${st.meters >= 1000 ? `${(st.meters / 1000).toFixed(1)} km` : `${st.meters} m`})` : ''}`)))))));
      } catch (e) { out.replaceChildren(h('p', { class: 'muted small' }, e.message)); }
    };
    await dialog(s.title || 'Route', h('div', null,
      h('p', { class: 'muted small' }, `${from.name || 'Start'} → ${to.name || 'End'}`),
      h('div', { class: 'ch-row' }, modeSel, when, day, time, h('button', { type: 'button', class: 'btn small', onclick: go2 }, 'Find')),
      out,
      h('a', { class: 'btn ghost small', href: mapsLink(from, to, modeSel.value), target: '_blank', rel: 'noopener noreferrer' }, icon('globe'), 'Open in Google Maps')),
    [{ label: 'Close', primary: true, value: true }], { wide: true, onOpen: () => go2() });
  };
  // PTV only covers Victoria: the stop's own spot when Google gives it, else where the leg starts.
  const inVictoria = (st, from) => {
    const p = st.fromLoc ? { lat: st.fromLoc.latitude, lng: st.fromLoc.longitude } : from;
    return !!p && p.lat < -33.9 && p.lat > -39.3 && p.lng > 140.9 && p.lng < 150.1;
  };
  const PTV_FOR = { HEAVY_RAIL: [0, 3], COMMUTER_TRAIN: [0, 3], RAIL: [0, 3], TRAM: [1], LIGHT_RAIL: [1], BUS: [2], INTERCITY_BUS: [3, 2] };
  const liveDepartures = async (btn, st) => {
    const box = h('div', { class: 'ch-live' }, h('span', { class: 'muted small' }, 'Asking PTV…'));
    btn.replaceWith(box);
    try {
      const name = st.from.replace(/\s+(Railway )?Station.*$/i, '').replace(/\/.*$/, '').trim();
      const r = await api('GET', `/api/v1/travel/ptv/stops?q=${encodeURIComponent(name)}`);
      const types = PTV_FOR[st.vehicle] || [0, 1, 2, 3];
      const stop = r.stops.find((x) => types.includes(x.type)) || r.stops[0];
      if (!stop) { box.replaceChildren(h('span', { class: 'muted small' }, 'PTV doesn\'t know that stop.')); return; }
      const d = await api('GET', `/api/v1/travel/ptv/departures?type=${stop.type}&stop=${stop.id}`);
      box.replaceChildren(h('div', { class: 'small' }, h('b', null, `${stop.kind}: ${stop.name}`), h('ul', null, d.departures.slice(0, 6).map((x) => h('li', null, `${x.minutes <= 0 ? 'Now' : `${x.minutes} min`} · ${x.towards || x.line}${x.platform ? ` · platform ${x.platform}` : ''}${x.live ? '' : ' (timetable)'}`)))));
    } catch (e) { box.replaceChildren(h('span', { class: 'muted small' }, e.message)); }
  };

  // ----- Bookings: flights, trains, stays, cars, and anything with a reference or a file -----
  const drawBookings = () => {
    const booked = stops.filter((x) => ['flight', 'train', 'transit', 'car', 'stay'].includes(x.kind) || x.ref || x.files.length)
      .sort((a, b) => `${a.day || '9'} ${a.time || ''}`.localeCompare(`${b.day || '9'} ${b.time || ''}`));
    body.replaceChildren(
      cook ? h('div', { class: 'ch-row' }, h('button', { type: 'button', class: 'btn primary', onclick: () => editStop(null, trip.start, 'flight') }, icon('plus'), 'Add a booking'), h('span', { class: 'muted small' }, 'Flights, trains, stays and car hire, with their references and files.')) : null,
      booked.length ? booked.map((x) => h('section', { class: 'ch-tday' }, h('h3', null, x.day ? dayName(x.day) : 'No date yet'), stopRow(x)))
        : h('div', { class: 'ch-empty' }, h('p', null, 'No bookings yet.'), h('p', { class: 'muted small' }, 'Add flights, stays and the like on the Plan, or here. Attach the confirmation PDF to keep it with the trip.')));
  };

  // ----- Map: every place on the plan -----
  // Day route: the day's untimed places in nearest-next order, starting from the stay.
  const bestOrder = async (d) => {
    const loose = stops.filter((x) => x.day === d && !x.time && ll(x.place));
    const stay = stops.find((x) => x.kind === 'stay' && ll(x.place) && (!x.day || x.day <= d));
    let at = stay ? stay.place : loose[0].place;
    const left = [...loose];
    const order = [];
    const dist = (a, b) => { const k = Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180); return Math.hypot(a.lat - b.lat, (a.lng - b.lng) * k); };
    while (left.length) {
      left.sort((a, b) => dist(at, a.place) - dist(at, b.place));
      const next = left.shift();
      order.push(next); at = next.place;
    }
    try {
      for (const [i, x] of order.entries()) {
        const r2 = await api('PUT', `/api/v1/trip-stops/${x.id}`, { position: i + 1 });
        stops = stops.map((y) => (y.id === x.id ? r2.stop : y));
      }
      await pull(); toast('Put in the shortest order');
    } catch (e) { fail(e); }
  };

  const drawMap = () => {
    const placed = stops.filter((x) => ll(x.place) || ll(x.dest)).sort((a, b) => `${a.day || '9'} ${a.time || ''}`.localeCompare(`${b.day || '9'} ${b.time || ''}`));
    const map = tripMap(1000, 520);
    // Around the stay (or the destination): what's near, in Maps.
    const stay = stops.find((x) => x.kind === 'stay' && ll(x.place));
    const base = stay ? stay.place : (ll(trip.place) ? trip.place : null);
    const around = base ? h('div', { class: 'ch-around' }, h('span', { class: 'muted small' }, `Around ${stay ? stay.title : (trip.place.name || 'the destination')}:`),
      [['Food', 'restaurants', 'chef'], ['Coffee', 'coffee', 'glass'], ['Stations', 'train station', 'train'], ['Supermarkets', 'supermarket', 'cart'], ['Pharmacies', 'pharmacy', 'plus']].map(([label, q, ic]) =>
        h('a', { class: 'ch-mchip', href: `#/maps?q=${encodeURIComponent(q)}&label=${encodeURIComponent(label)}&near=${ll(base)}` }, icon(ic), label))) : null;
    body.replaceChildren(
      around,
      map ? h('div', { class: 'ch-trip-map-big' }, map) : h('div', { class: 'ch-empty' }, h('p', null, placed.length ? 'The map needs Google Maps (the GOOGLE_MAPS_KEY secret).' : 'Places you add to the plan show here.')),
      placed.length ? h('ol', { class: 'ch-map-list' }, placed.map((x) => {
        const pl = ll(x.place) ? x.place : x.dest;
        return h('li', null, h('span', { class: 'ch-stop-icon' }, icon((KIND[x.kind] || KIND.activity).icon)),
          h('span', { class: 'ch-grow' }, h('b', null, x.title), h('span', { class: 'muted small' }, ` ${[x.day ? dayName(x.day, { weekday: 'short', day: 'numeric', month: 'short' }) : '', pl.name || ''].filter(Boolean).join(' · ')}`)),
          placeLink(pl) ? h('a', { class: 'btn ghost small', href: placeLink(pl), target: '_blank', rel: 'noopener noreferrer' }, icon('globe'), 'Open') : null);
      })) : null);
  };

  // ----- Side panel: weather, money, holidays, notes -----
  const drawSide = () => {
    sideDone = true;
    const cc = trip.place.country;
    const cur = trip.settings.currency || CURRENCY[cc] || '';
    const wxBox = h('div', null, h('p', { class: 'muted small' }, trip.place.lat != null && trip.start ? 'Loading weather…' : 'Pick a destination and dates to see the weather.'));
    const moneyBox = h('div');
    const holBox = h('div', null, h('p', { class: 'muted small' }, cc && trip.start ? 'Loading holidays…' : 'Pick a destination country and dates to see public holidays.'));
    const notes = h('textarea', { rows: 6, disabled: !cook, placeholder: 'Visas, insurance numbers, who\'s feeding the dog…', onchange: async (e) => { try { trip = (await api('PUT', `/api/v1/trips/${id}`, { notes: e.target.value })).trip; save(); toast('Saved'); } catch (er) { fail(er); } } }, trip.notes || '');
    const sec = (ic, title, el) => h('section', { class: 'ch-side-sec' }, h('h3', null, icon(ic), title), el);
    side.replaceChildren(h('div', { class: 'ch-card ch-trip-side-card' },
      sec('sun', 'Weather', wxBox), sec('globe', 'Money', moneyBox), sec('calendar', 'Holidays', holBox), sec('note', 'Notes', notes)));
    if (trip.place.lat != null && trip.start) {
      weatherFor(trip.place, trip.start, trip.end).then((w) => {
        if (!w || !w.days.length) { wxBox.replaceChildren(h('p', { class: 'muted small' }, 'No weather for those days.')); return; }
        weatherDays = w.days;
        wxBox.replaceChildren(h('p', { class: 'muted small' }, w.source === 'forecast' ? 'Forecast from Open-Meteo.' : 'Too far ahead for a forecast, so this is the same days last year.'),
          h('div', { class: 'ch-wx' }, w.days.map((d) => h('div', { class: 'ch-wx-day' }, h('span', { class: 'muted small' }, dayName(d.day, { weekday: 'short', day: 'numeric' })), h('b', null, `${Math.round(d.max)}°`), h('span', { class: 'muted small' }, `${Math.round(d.min)}°`), d.rain >= 1 ? h('span', { class: 'small' }, `${Math.round(d.rain)} mm`) : null))));
        const tags = w.tags;
        const before = (trip.settings.weather && trip.settings.weather.tags) || [];
        if (cook && tags.join() !== before.join()) api('PUT', `/api/v1/trips/${id}`, { settings: { ...trip.settings, weather: { high: w.high, low: w.low, tags, source: w.source } } }).then((r) => { trip = r.trip; save(); }).catch(() => null);
      });
    }
    // Money
    const drawMoney = (rate) => {
      const amt = h('input', { class: 'ch-input small', type: 'number', value: 100, min: 0, step: 'any' });
      const outEl = h('b');
      const calc = () => { outEl.textContent = rate ? `${(Number(amt.value) * rate.rate).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${cur}` : ''; };
      amt.addEventListener('input', calc);
      calc();
      const pick = h('select', { class: 'ch-select small', disabled: !cook, onchange: async (e) => { try { trip = (await api('PUT', `/api/v1/trips/${id}`, { settings: { ...trip.settings, currency: e.target.value } })).trip; save(); draw(); } catch (er) { fail(er); } } },
        h('option', { value: '' }, 'Currency'), [...RATES_KNOWN].sort().map((c) => h('option', { value: c, selected: c === cur }, c)));
      moneyBox.replaceChildren(h('div', { class: 'ch-row' }, pick, rate ? h('span', null, `1 AUD = ${rate.rate} ${cur}`, h('span', { class: 'muted small' }, ` (${rate.day})`)) : cur && cur !== 'AUD' ? h('span', { class: 'muted small' }, RATES_KNOWN.has(cur) ? 'Rate unavailable right now.' : 'No free rate for this currency.') : null),
        rate && cur !== 'AUD' ? h('div', { class: 'ch-row' }, amt, h('span', null, 'AUD ='), outEl) : null);
    };
    if (cur && cur !== 'AUD' && RATES_KNOWN.has(cur)) api('GET', `/api/v1/travel/rate?from=AUD&to=${cur}`).then(drawMoney).catch(() => drawMoney(null)); else drawMoney(null);
    // Holidays
    if (cc && trip.start) {
      const years = [...new Set([trip.start.slice(0, 4), (trip.end || trip.start).slice(0, 4)])];
      Promise.all(years.map((y) => api('GET', `/api/v1/travel/holidays?country=${cc}&year=${y}`).then((r) => r.holidays).catch(() => []))).then((all) => {
        holidays = all.flat().filter((x) => x.day >= trip.start && x.day <= (trip.end || trip.start));
        holBox.replaceChildren(holidays.length ? h('ul', null, holidays.map((x) => h('li', null, `${dayName(x.day)}: ${x.name}${x.global ? '' : ` (${x.regions.join(', ') || 'some regions'})`}`))) : h('p', { class: 'muted small' }, 'None during the trip.'));
      });
    }
  };

  // ----- Share: links that show the plan without signing in, and the calendar -----
  const drawPeople = async (box) => {
    let r;
    try { r = await api('GET', `/api/v1/trips/${id}/people`); } catch { box.replaceChildren(); return; }
    const me = state.me.user.email;
    const row = (p) => h('div', { class: 'ch-inbox-row' },
      h('div', { class: 'ch-grow' }, h('div', null, p.name || p.email), p.name ? h('div', { class: 'muted small' }, p.email) : null),
      r.canManage ? h('select', { class: 'ch-select small', 'aria-label': 'Can', onchange: async (e) => { try { await api('PUT', `/api/v1/trips/${id}/people/${p.userId}`, { role: e.target.value }); toast('Changed'); } catch (er) { fail(er); } } },
        [['cook', 'Can edit'], ['viewer', 'Can look']].map(([v, l]) => h('option', { value: v, selected: v === p.role }, l))) : h('span', { class: 'muted small' }, p.role === 'cook' ? 'Can edit' : 'Can look'),
      r.canManage || p.email === me ? h('button', { type: 'button', class: 'icon-btn small', title: p.email === me ? 'Leave this trip' : 'Remove', onclick: async () => {
        if (!(await confirm(p.email === me ? 'Leave this trip?' : `Remove ${p.name || p.email}?`, p.email === me ? 'You won\'t see it any more.' : 'They won\'t see this trip any more.', { ok: p.email === me ? 'Leave' : 'Remove', danger: true }))) return;
        try { await api('DELETE', `/api/v1/trips/${id}/people/${p.userId}`); if (p.email === me) go('#/trips'); else drawPeople(box); } catch (er) { fail(er); }
      } }, icon('x')) : null);
    const add = async () => {
      const email = h('input', { class: 'ch-input', type: 'email', placeholder: 'name@example.com', autocomplete: 'off' });
      const role = h('select', { class: 'ch-select' }, [['cook', 'Can edit the plan and packing'], ['viewer', 'Can look']].map(([v, l]) => h('option', { value: v }, l)));
      const v = await dialog('Share with someone', h('div', null, h('label', { class: 'field' }, 'Their email', email), h('label', { class: 'field' }, 'They', role),
        h('p', { class: 'muted small' }, 'They sign in with that email and see only this trip, not your meals or other trips.')), [{ label: 'Cancel', value: null }, { label: 'Share', primary: true, value: () => ({ email: email.value, role: role.value }) }]);
      if (!v || !v.email) return;
      try { await api('POST', `/api/v1/trips/${id}/people`, v); toast('Shared'); drawPeople(box); } catch (er) { fail(er); }
    };
    box.replaceChildren(h('section', { class: 'ch-card ch-set' }, h('h2', null, 'People'),
      h('p', { class: 'muted small' }, r.people.length ? 'Travel buddies who can open this trip in Satchel.' : 'Share this trip with a travel buddy so they can plan with you.'),
      ...r.people.map(row),
      r.canManage ? h('div', { class: 'ch-row' }, h('button', { type: 'button', class: 'btn', onclick: add }, icon('plus'), 'Add a person')) : null));
  };
  const drawShare = () => {
    const peopleBox = h('div');
    drawPeople(peopleBox);
    if (guest) { body.replaceChildren(peopleBox); return; }
    const shareBox = h('div');
    body.replaceChildren(peopleBox, h('section', { class: 'ch-card ch-set' }, h('h2', null, 'Share the plan'), h('p', { class: 'muted small' }, 'Anyone with the link sees the plan and its files (not the packing list) without signing in, and can add it to their calendar. Remove the link to stop it working.'), shareBox));
    const drawShares = () => shareBox.replaceChildren(
      ...shares.map((sh) => {
        const link = `${location.origin}/share/trip/#${sh.token}`;
        const cal = `webcal://${location.host}/api/public/trip/${sh.token}/calendar.ics`;
        return h('div', { class: 'ch-card ch-share' },
          h('div', { class: 'ch-row' }, h('input', { class: 'ch-input', readOnly: true, value: link, onclick: (e) => e.target.select() }),
            h('button', { type: 'button', class: 'btn small', onclick: () => navigator.clipboard.writeText(link).then(() => toast('Link copied')) }, icon('copy'), 'Copy'),
            cook ? h('button', { type: 'button', class: 'icon-btn tiny', title: 'Remove link', onclick: async () => { try { await api('DELETE', `/api/v1/trips/${id}/shares/${sh.token}`); shares = shares.filter((x) => x.token !== sh.token); save(); drawShares(); } catch (er) { fail(er); } } }, icon('trash')) : null),
          h('div', { class: 'ch-row small' }, h('a', { href: cal }, icon('calendar'), 'Subscribe in Calendar'), h('span', { class: 'muted' }, sh.expires_at ? `Works until ${new Date(sh.expires_at).toLocaleDateString()}` : 'No end date')));
      }),
      cook ? h('div', { class: 'ch-row' }, h('button', { type: 'button', class: 'btn', onclick: async () => {
        const sel = h('select', { class: 'ch-select' }, [['0', 'Until I remove it'], ['30', '30 days'], ['90', '90 days'], ['365', 'A year']].map(([v, l]) => h('option', { value: v }, l)));
        const days = await dialog('New share link', h('label', { class: 'field' }, 'The link works', sel), [{ label: 'Cancel', value: null }, { label: 'Make the link', primary: true, value: () => Number(sel.value) }]);
        if (days == null) return;
        try { const r = await api('POST', `/api/v1/trips/${id}/shares`, { days }); shares.push(r); save(); drawShares(); } catch (er) { fail(er); }
      } }, icon('share'), 'Make a share link'),
      h('button', { type: 'button', class: 'btn ghost', onclick: () => api('GET', `/api/v1/trips/${id}/calendar`, undefined, { raw: true }).then((r) => r.blob()).then((b) => download(`${trip.name}.ics`, b)).catch(fail) }, icon('download'), 'Calendar file')) : null);
    drawShares();
  };

  const pull = async () => {
    try {
      const r = await api('GET', `/api/v1/trips/${id}`);
      ({ trip, items, stops, shares } = r); rev = trip.rev;
      if (r.role) { cook = ['cook', 'editor', 'owner'].includes(r.role); guest = !r.inHousehold; }
      save(); draw();
    } catch (e) { if (!trip) body.replaceChildren(h('p', { class: 'muted' }, e.message)); }
  };

  main.replaceChildren(...page('Trip', h('div', { class: 'ch-page ch-trip-page' }, head, tabs, h('div', { class: 'ch-trip-layout' }, body, side))));
  const cached = await kvGet(`trip:${id}`);
  if (cached) { ({ trip, items, stops, shares, rev } = cached); draw(); }
  await flush().catch(() => null);
  await pull();
  // Holidays for the plan's day headings (once).
  if (trip && trip.place.country && trip.start && !holidays) {
    api('GET', `/api/v1/travel/holidays?country=${trip.place.country}&year=${trip.start.slice(0, 4)}`).then((r) => { holidays = r.holidays; if (current === 'plan') draw(); }).catch(() => null);
  }
  if (trip && trip.place.lat != null && trip.start && !weatherDays) weatherFor(trip.place, trip.start, trip.end).then((w) => { if (w) { weatherDays = w.days; if (current === 'plan') draw(); } });
  // Live updates while open.
  const timer = setInterval(async () => {
    if (!main.contains(body)) { clearInterval(timer); return; }
    if (document.visibilityState !== 'visible' || !navigator.onLine || document.querySelector('dialog[open]')) return;
    try { const r = await api('GET', `/api/v1/trips/${id}/rev`); if (r.rev !== rev) pull(); } catch { /* offline */ }
  }, 8000);
  window.addEventListener('online', () => flush().catch(() => null), { once: true });
}
