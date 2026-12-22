import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshEnv, client } from './helpers.js';
import { takeEmail, reservations, stopFrom } from '../src/mailin.js';
import { senderVerified, topAuthResults } from '../src/lib/mailauth.js';

const flight = { '@context': 'http://schema.org', '@type': 'FlightReservation', reservationNumber: 'ABC123', underName: { '@type': 'Person', name: 'Adrian' },
  reservationFor: { '@type': 'Flight', flightNumber: '423', airline: { '@type': 'Airline', name: 'Qantas', iataCode: 'QF' },
    departureAirport: { '@type': 'Airport', name: 'Melbourne', iataCode: 'MEL' }, departureTime: '2027-01-05T07:00:00+11:00',
    arrivalAirport: { '@type': 'Airport', name: 'Sydney', iataCode: 'SYD' }, arrivalTime: '2027-01-05T08:25:00+11:00' } };
const hotel = { '@context': 'http://schema.org', '@type': 'LodgingReservation', reservationNumber: 'H9', checkinTime: '2027-01-05T15:00:00+11:00', checkoutTime: '2027-01-07T10:00:00+11:00',
  reservationFor: { '@type': 'LodgingBusiness', name: 'Ovolo Woolloomooloo', address: { streetAddress: '6 Cowper Wharf Rd', addressLocality: 'Woolloomooloo' } } };
const AUTH = 'mx.cloudflare.net; dkim=pass header.d=example.com header.s=s1; spf=pass smtp.mailfrom=owner@example.com; dmarc=pass header.from=example.com';

function mime(subject, ...objs) {
  const html = `<html><head>${objs.map((o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`).join('')}</head><body><p>Your booking</p></body></html>`;
  return `From: owner@example.com\r\nTo: trips@example.net\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nYour booking\r\n--b\r\nContent-Type: text/html\r\n\r\n${html}\r\n--b--\r\n`;
}

test('booking data becomes stops', () => {
  const s = stopFrom(reservations(mime('x', flight).split('text/html\r\n\r\n')[1])[0]);
  assert.equal(s.kind, 'flight');
  assert.equal(s.title, 'QF423 MEL → SYD');
  assert.equal(s.day, '2027-01-05');
  assert.equal(s.time, '07:00');
  assert.equal(s.endTime, '08:25');
  assert.equal(s.ref, 'ABC123');
});

test('sender must pass SPF or DKIM for their domain', () => {
  assert.equal(senderVerified(AUTH, 'owner@example.com'), true);
  assert.equal(senderVerified('spf=fail smtp.mailfrom=owner@example.com; dkim=pass header.d=evil.com', 'owner@example.com'), false);
  assert.equal(senderVerified('', 'owner@example.com'), false);
  assert.equal(senderVerified('mx; dmarc=pass header.from=example.com.evil', 'owner@example.com'), false);
});

test('only the top Authentication-Results header (Cloudflare\'s) counts', () => {
  const forged = `Authentication-Results: mx.cloudflare.net; spf=fail smtp.mailfrom=owner@example.com\r\nAuthentication-Results: fake;\r\n dkim=pass header.d=example.com\r\nFrom: owner@example.com\r\n\r\nAuthentication-Results: x; dkim=pass header.d=example.com\r\n`;
  assert.equal(senderVerified(topAuthResults(forged), 'owner@example.com'), false);
  const good = new TextEncoder().encode(`Authentication-Results: mx.cloudflare.net;\r\n dkim=pass header.d=example.com\r\nFrom: owner@example.com\r\n\r\nhi`).buffer;
  assert.equal(senderVerified(topAuthResults(good), 'owner@example.com'), true);
  assert.equal(topAuthResults('From: a@b.c\r\n\r\nAuthentication-Results: x; dkim=pass'), '');
  // Cloudflare can record its checks in an ARC header instead (Howl's email bug, 19 Dec 2026).
  const arc = 'ARC-Authentication-Results: i=1; mx.cloudflare.net;\r\n dkim=pass header.d=example.com\r\nFrom: owner@example.com\r\n\r\nhi';
  assert.equal(senderVerified(topAuthResults(arc), 'owner@example.com'), true);
  const failed = 'ARC-Authentication-Results: i=1; mx.cloudflare.net; dkim=fail header.d=example.com\r\nAuthentication-Results: x; dkim=pass header.d=example.com\r\n\r\nhi';
  assert.equal(senderVerified(topAuthResults(failed), 'owner@example.com'), false);
});

test('email in: bookings land on the matching trip, the rest in the inbox', async () => {
  const env = freshEnv();
  const api = client(env);
  const trip = (await api('POST', '/api/v1/trips', { household: 'home', name: 'Sydney', start: '2027-01-05', end: '2027-01-07' })).data.trip;
  const r = await takeEmail(env, { from: 'owner@example.com', raw: mime('Your Qantas booking', flight, hotel), results: AUTH });
  assert.equal(r.ok, true);
  assert.equal(r.added.length, 2);
  const stops = (await api('GET', `/api/v1/trips/${trip.id}`)).data.stops;
  assert.deepEqual(stops.map((s) => s.kind).sort(), ['flight', 'stay']);
  // Forwarding it again doesn't add it twice.
  await takeEmail(env, { from: 'owner@example.com', raw: mime('Fwd', flight), results: AUTH });
  assert.equal((await api('GET', `/api/v1/trips/${trip.id}`)).data.stops.length, 2);
  // No booking data -> inbox; file it onto the trip as a note.
  await takeEmail(env, { from: 'owner@example.com', raw: mime('Museum tickets'), results: AUTH });
  const inbox = (await api('GET', '/api/v1/inbox?household=home')).data.items;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].subject, 'Museum tickets');
  assert.equal((await api('POST', `/api/v1/inbox/${inbox[0].id}/file`, { household: 'home', trip: trip.id })).data.filed, 1);
  assert.equal((await api('GET', '/api/v1/inbox?household=home')).data.items.length, 0);
  // Strangers and forged senders are turned away.
  assert.equal((await takeEmail(env, { from: 'nobody@example.com', raw: mime('x', flight), results: 'spf=pass smtp.mailfrom=nobody@example.com' })).reason, 'not_invited');
  assert.equal((await takeEmail(env, { from: 'owner@example.com', raw: mime('x', flight), results: 'spf=fail' })).reason, 'unverified');
});
