// "Save for offline" on a trip (review 19 Dec 2026). The trip's plan and packing list are
// already kept on this device once opened (trips.js); this adds what needs downloading:
//   - every attached file (tickets, booking PDFs, passes), kept in IndexedDB; a file chip
//     opens the saved copy when the network isn't there;
//   - the map around each booking and the destination (OpenFreeMap tiles, mapoffline.js),
//     so the trip's Map tab and Maps still draw streets offline.
// kv keys: tripoff:<trip> = { at, files, tiles, areas }, tripfile:<trip>:<file> = { blob, name }.

import { kvGet, kvSet, kvDel } from './store.js';
import { saveBoxes, forgetArea } from './mapoffline.js';

export const offlineInfo = (tripId) => kvGet(`tripoff:${tripId}`);

// Small boxes around each place (about 3 km), a bigger one around the destination.
export function boxesFor(trip, stops) {
  const box = (p, d) => ({ s: p.lat - d, n: p.lat + d, w: p.lng - d * 1.3, e: p.lng + d * 1.3 });
  const out = [];
  const seen = new Set();
  const add = (p, d) => {
    if (!p || p.lat == null || p.lng == null) return;
    const k = `${p.lat.toFixed(2)},${p.lng.toFixed(2)}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(box(p, d));
  };
  add(trip.place, 0.12);
  for (const s of stops) { add(s.place, 0.03); add(s.dest, 0.03); }
  return out;
}

export async function saveOffline(trip, stops, onProgress = () => {}) {
  const files = stops.flatMap((s) => s.files || []);
  let got = 0;
  for (const f of files) {
    onProgress(`File ${got + 1} of ${files.length}`);
    try {
      const res = await fetch(`/api/v1/trip-files/${trip.id}/${f.id}`, { credentials: 'same-origin' });
      if (res.ok && !res.redirected) { await kvSet(`tripfile:${trip.id}:${f.id}`, { blob: await res.blob(), name: f.name }); got++; }
    } catch { /* keep going */ }
  }
  let map = { areas: [], tiles: 0, failed: 0 };
  const boxes = boxesFor(trip, stops);
  if (boxes.length) {
    try { map = await saveBoxes(boxes, (n, of) => onProgress(`Map ${Math.round((100 * n) / of)}%`)); } catch { /* no map offline */ }
  }
  const info = { at: Date.now(), files: got, of: files.length, ids: files.map((f) => f.id), tiles: map.tiles - map.failed, areas: map.areas };
  await kvSet(`tripoff:${trip.id}`, info);
  return info;
}

export async function forgetOffline(tripId) {
  const info = await offlineInfo(tripId);
  if (!info) return;
  for (const id of info.ids || []) await kvDel(`tripfile:${tripId}:${id}`);
  for (const a of info.areas || []) await forgetArea(a).catch(() => null);
  await kvDel(`tripoff:${tripId}`);
}

// A file chip's click: the live file when online, else the saved copy (if there is one),
// opened in this tab (a pop-up opened after waiting for IndexedDB would be blocked).
export function openTripFile(e, tripId, f, onMissing) {
  if (navigator.onLine) return; // the link opens it as usual
  e.preventDefault();
  kvGet(`tripfile:${tripId}:${f.id}`).then((saved) => {
    if (!saved) { if (onMissing) onMissing(); return; }
    location.assign(URL.createObjectURL(saved.blob));
  });
}
