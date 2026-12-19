import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshEnv, client } from './helpers.js';
import { readFlightStop, airportByCode, resetAirports } from '../src/flightsync.js';
import { changes, checksFor, runFlightChecks, nextFlightCheck } from '../src/flightwatch.js';

const AIRPORTS = readFileSync(new URL('../public/assets/airports.v1.json', import.meta.url), 'utf8');
const assets = { fetch: async (req) => (new URL(req.url || req).pathname === '/assets/airports.v1.json' ? new Response(AIRPORTS) : new Response('nope', { status: 404 })) };
const env = (extra = {}) => { resetAirports(); return freshEnv({ ASSETS: assets, ...extra }); };

test('a booking\'s title and places give the flight', () => {
  assert.deepEqual(readFlightStop({ title: 'QF401 MEL → SYD' }), { flightNo: 'QF401', from: 'MEL', to: 'SYD' });
  assert.deepEqual(readFlightStop({ title: 'Flight to Sydney', place: { name: 'Melbourne (MEL)' }, dest: { name: 'SYD' } }), { flightNo: '', from: 'MEL', to: 'SYD' });
  assert.deepEqual(readFlightStop({ title: 'va 1234 mel-ool' }), { flightNo: 'VA1234', from: 'MEL', to: 'OOL' });
});

test('airports are found by code without parsing the list', async () => {
  const e = env();
  const mel = await airportByCode(e, 'MEL');
  assert.equal(mel.icao, 'YMML'); assert.equal(mel.tz, 'Australia/Melbourne'); assert.ok(mel.lat < -37);
  assert.equal((await airportByCode(e, 'YSSY')).iata, 'SYD');
  assert.equal(await airportByCode(e, 'ZZZ'), null);
});

test('plan -> log: a flight booking adds, updates and removes its flight', async () => {
  const e = env();
  const api = client(e);
  const trip = (await api('POST', '/api/v1/trips', { household: 'home', name: 'Sydney', start: '2099-01-05', end: '2099-01-08' })).data.trip;
  const stop = (await api('POST', `/api/v1/trips/${trip.id}/stops`, { kind: 'flight', title: 'QF401 MEL → SYD', day: '2099-01-05', time: '08:00', endTime: '09:25', ref: 'ABC123' })).data.stop;
  let log = (await api('GET', '/api/v1/flights?household=home')).data.flights;
  assert.equal(log.length, 1);
  const f = log[0];
  assert.equal(f.flightNo, 'QF401'); assert.equal(f.pnr, 'ABC123'); assert.equal(f.stop, stop.id); assert.equal(f.trip, trip.id);
  assert.equal(f.from.iata, 'MEL'); assert.equal(f.to.iata, 'SYD');
  assert.equal(f.departs, '2099-01-04T21:00:00.000Z'); // 8:00 in Melbourne (summer time)
  // A seat added in the log survives a change to the booking.
  await api('PUT', `/api/v1/flights/${f.id}`, { passengers: [{ name: 'Adrian', seatNo: '12A' }] });
  await api('PUT', `/api/v1/trip-stops/${stop.id}`, { time: '10:00', endTime: '11:25' });
  log = (await api('GET', '/api/v1/flights?household=home')).data.flights;
  assert.equal(log.length, 1);
  assert.equal(log[0].departs, '2099-01-04T23:00:00.000Z');
  assert.equal(log[0].passengers[0].seatNo, '12A');
  // A future flight that only came from the plan goes with its booking.
  await api('DELETE', `/api/v1/trip-stops/${stop.id}`);
  assert.equal((await api('GET', '/api/v1/flights?household=home')).data.flights.length, 0);
});

test('log -> plan: a flight in a trip\'s dates lands in its plan, and changes follow', async () => {
  const e = env();
  const api = client(e);
  const trip = (await api('POST', '/api/v1/trips', { household: 'home', name: 'Gold Coast', start: '2099-03-01', end: '2099-03-05' })).data.trip;
  const mel = await airportByCode(e, 'MEL'); const ool = await airportByCode(e, 'OOL');
  const f = (await api('POST', '/api/v1/flights', { household: 'home', day: '2099-03-01', from: mel, to: ool, flightNo: 'JQ440', departs: '2099-02-28T22:00:00.000Z', arrives: '2099-03-01T00:15:00.000Z' })).data.flight;
  let stops = (await api('GET', `/api/v1/trips/${trip.id}`)).data.stops;
  assert.equal(stops.length, 1);
  assert.equal(stops[0].kind, 'flight'); assert.equal(stops[0].title, 'JQ440 MEL → OOL');
  assert.equal(stops[0].day, '2099-03-01'); assert.equal(stops[0].time, '09:00');
  await api('PUT', `/api/v1/flights/${f.id}`, { departs: '2099-02-28T23:00:00.000Z', arrives: '2099-03-01T01:15:00.000Z' });
  stops = (await api('GET', `/api/v1/trips/${trip.id}`)).data.stops;
  assert.equal(stops.length, 1); assert.equal(stops[0].time, '10:00');
  // The booking doesn't make a second flight.
  assert.equal((await api('GET', '/api/v1/flights?household=home')).data.flights.length, 1);
  // Deleting the flight keeps the booking.
  await api('DELETE', `/api/v1/flights/${f.id}`);
  assert.equal((await api('GET', `/api/v1/trips/${trip.id}`)).data.stops.length, 1);
});

test('flight-day checks: what is worth an alert', () => {
  const f = { dep_sched: '2099-01-04T21:00:00.000Z', from_airport: JSON.stringify({ tz: 'Australia/Melbourne' }) };
  assert.deepEqual(changes(f, { depSched: f.dep_sched, departs: f.dep_sched }).lines, []);
  assert.deepEqual(changes(f, { depSched: f.dep_sched, departs: '2099-01-04T21:40:00.000Z', depGate: '12' }).lines, ['Delayed 40 min, now leaves 08:40', 'Gate 12']);
  assert.deepEqual(changes(f, { depSched: f.dep_sched, departs: '2099-01-04T21:45:00.000Z', depGate: '12' }, { delay: 40, gate: '12' }).lines, []);
  assert.deepEqual(changes(f, { depSched: f.dep_sched, departs: f.dep_sched, depGate: '14' }, { delay: 40, gate: '12' }).lines, ['Back on time, leaves 08:00', 'Gate changed to 14 (was 12)']);
  assert.deepEqual(changes(f, { status: 'Canceled' }).lines, ['Cancelled']);
  const t = Date.parse(f.dep_sched);
  assert.equal(checksFor(f, t - 5 * 3600e3).length, 3);
  assert.equal(checksFor({ ...f, watch: JSON.stringify({ checks: [t - 4 * 3600e3] }) }, t - 5 * 3600e3).length, 2);
});

test('flight-day checks run from the alarm and send one Howl alert', async () => {
  const sent = [];
  const e = env({ AERODATABOX_KEY: 'k', HOWL: { send: async (m) => { sent.push(m); return { ok: true }; } } });
  const api = client(e);
  const mel = await airportByCode(e, 'MEL'); const syd = await airportByCode(e, 'SYD');
  const now = Date.now();
  const dep = new Date(now + 85 * 60e3); // the 90-minute check is due
  const day = dep.toISOString().slice(0, 10);
  await api('POST', '/api/v1/flights', { household: 'home', day, from: mel, to: syd, flightNo: 'QF401', departs: dep.toISOString(), depSched: dep.toISOString() });
  assert.ok((await nextFlightCheck(e, now)) <= now);
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify([{ status: 'Delayed', departure: { airport: { iata: 'MEL' }, scheduledTime: { utc: dep.toISOString().replace('T', ' ').slice(0, 16) + 'Z' }, revisedTime: { utc: new Date(dep.getTime() + 30 * 60e3).toISOString().replace('T', ' ').slice(0, 16) + 'Z' }, gate: '5' }, arrival: { airport: { iata: 'SYD' } } }]), { headers: { 'content-type': 'application/json' } });
  try { assert.equal(await runFlightChecks(e, now), 1); } finally { globalThis.fetch = real; }
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /Delayed 30 min/);
  assert.match(sent[0].message, /Gate 5/);
  const f = (await api('GET', '/api/v1/flights?household=home')).data.flights[0];
  assert.equal(f.depGate, '5');
  // Checked once: the same check doesn't run again.
  assert.equal(await runFlightChecks(e, now), 0);
});
