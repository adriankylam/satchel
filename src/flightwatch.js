// Flight-day alerts (review 19 Dec 2026). For each flight in the log with a flight number and
// a departure time, Satchel asks AeroDataBox for its status 4 hours, 90 minutes and 30 minutes
// before it leaves (3 lookups a flight), and sends a Howl alert when it is cancelled, delayed
// by 15 minutes or more (or the delay changes by 15 minutes), or its gate is first known or
// changes. The new times, gate and terminal are written into the flight log too.
//
// No cron: the same Durable Object alarm as the webhooks (ChowClock) wakes at the next check.
// Needs the AERODATABOX_KEY secret and the HOWL binding; without either nothing is checked.
// Skipped when RapidAPI says fewer than 10 lookups are left this month.

import { parseJSON } from './db.js';
import { lookupFlight } from './flights.js';
import { reschedule } from './households.js';
import { localAt } from '../public/assets/flightcommon.js';
import { ORIGIN } from './origin.js';

export const CHECKS = [4 * 3600e3, 90 * 60e3, 30 * 60e3]; // before departure
const LATE = 30 * 60e3; // a check that woke up this late is skipped
const on = (env) => !!(env.AERODATABOX_KEY && env.HOWL);
const leaves = (f) => Date.parse(f.dep_sched || f.departs || '');

async function upcoming(env, now) {
  const lo = new Date(now - 3600e3).toISOString();
  const hi = new Date(now + 5 * 3600e3).toISOString();
  return (await env.DB.prepare(`SELECT * FROM flights WHERE flight_no != '' AND COALESCE(dep_sched, departs) BETWEEN ? AND ?
    ORDER BY COALESCE(dep_sched, departs) LIMIT 40`).bind(lo, hi).all()).results;
}

// The checks still to do for one flight, as times.
export function checksFor(f, now = Date.now()) {
  const t = leaves(f);
  if (!Number.isFinite(t)) return [];
  const done = new Set((parseJSON(f.watch, {}).checks || []).map(Number));
  return CHECKS.map((b) => t - b).filter((at) => !done.has(at) && at > now - LATE);
}

// The next time a check is due (for the alarm), or null.
export async function nextFlightCheck(env, now = Date.now()) {
  if (!on(env)) return null;
  // Flights further ahead: wake 4 hours before the first one.
  const next = await env.DB.prepare(`SELECT dep_sched, departs, watch FROM flights WHERE flight_no != '' AND COALESCE(dep_sched, departs) > ?
    ORDER BY COALESCE(dep_sched, departs) LIMIT 40`).bind(new Date(now - 3600e3).toISOString()).all();
  let best = null;
  for (const f of next.results) {
    const at = checksFor(f, now)[0];
    if (at != null && (best == null || at < best)) best = Math.max(at, now);
  }
  return best;
}

// What changed between the last check and this answer -> alert lines (empty = no alert).
export function changes(f, m, seen = {}) {
  const out = [];
  const cancelled = /cancel/i.test(m.status || '');
  if (cancelled && !seen.cancelled) out.push('Cancelled');
  const sched = Date.parse(m.depSched || f.dep_sched || '');
  const now = Date.parse(m.departs || '');
  const delay = Number.isFinite(sched) && Number.isFinite(now) ? Math.round((now - sched) / 60000) : 0;
  const was = seen.delay || 0;
  if (!cancelled && Math.abs(delay - was) >= 15 && (delay >= 15 || was >= 15)) {
    const from = parseJSON(f.from_airport, {});
    const at = localAt(m.departs, from.tz).time;
    out.push(delay >= 15 ? `Delayed ${delay} min, now leaves ${at}` : `Back on time, leaves ${at}`);
  }
  if (m.depGate && m.depGate !== seen.gate) out.push(seen.gate ? `Gate changed to ${m.depGate} (was ${seen.gate})` : `Gate ${m.depGate}${m.depTerminal ? `, terminal ${m.depTerminal}` : ''}`);
  else if (m.depTerminal && seen.terminal && m.depTerminal !== seen.terminal) out.push(`Terminal changed to ${m.depTerminal}`);
  return { lines: out, seen: { cancelled: cancelled || !!seen.cancelled, delay, gate: m.depGate || seen.gate || '', terminal: m.depTerminal || seen.terminal || '' } };
}

async function quotaLow(env) {
  const q = await env.DB.prepare("SELECT value FROM meta WHERE key = 'adb:quota'").first().catch(() => null);
  const v = q ? parseJSON(q.value, null) : null;
  return !!(v && v.remaining != null && v.remaining < 10);
}

export async function runFlightChecks(env, now = Date.now()) {
  if (!on(env)) return 0;
  let sent = 0;
  for (const f of await upcoming(env, now)) {
    const due = checksFor(f, now).filter((at) => at <= now + 30e3);
    if (!due.length) continue;
    const w = parseJSON(f.watch, {});
    const checks = [...new Set([...(w.checks || []), ...due])];
    let m = null;
    if (!(await quotaLow(env))) {
      try {
        const r = await lookupFlight(env, f.flight_no, f.day, { fresh: true });
        const list = (r && r.matches) || [];
        m = list.find((x) => x.from && (x.from.iata === f.from_code || x.from.icao === f.from_code)) || list[0] || null;
      } catch (e) { console.warn('flight check', f.flight_no, e && e.message); }
    }
    let seen = w.seen || {};
    if (m) {
      const c = changes(f, m, seen);
      seen = c.seen;
      await env.DB.prepare(`UPDATE flights SET departs = COALESCE(?, departs), arrives = COALESCE(?, arrives), dep_gate = CASE WHEN ? = '' THEN dep_gate ELSE ? END,
        dep_terminal = CASE WHEN ? = '' THEN dep_terminal ELSE ? END, arr_gate = CASE WHEN ? = '' THEN arr_gate ELSE ? END, arr_terminal = CASE WHEN ? = '' THEN arr_terminal ELSE ? END, updated_at = ? WHERE id = ?`)
        .bind(m.departs || null, m.arrives || null, m.depGate || '', m.depGate || '', m.depTerminal || '', m.depTerminal || '', m.arrGate || '', m.arrGate || '', m.arrTerminal || '', m.arrTerminal || '', now, f.id).run();
      if (c.lines.length) {
        try {
          await env.HOWL.send({
            app: 'Satchel', title: `${f.flight_no} ${f.from_code} → ${f.to_code}`, message: c.lines.join('\n').slice(0, 500),
            url: `${ORIGIN}/#/flights`, url_title: 'Open the flight', priority: c.lines.includes('Cancelled') ? 1 : 0,
          });
          sent++;
        } catch (e) { console.warn('howl', e && e.message); }
      }
    }
    await env.DB.prepare('UPDATE flights SET watch = ? WHERE id = ?').bind(JSON.stringify({ checks, seen }), f.id).run();
  }
  return sent;
}

// After flights are added or changed: wake the alarm at the right time.
export async function flightsChanged(env) {
  if (on(env)) await reschedule(env);
}
