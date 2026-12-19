// Satchel Worker: /api/* and the pages' versioned files (src/build.js); everything else is
// static files from public/.
//   /api/public/*    share links (no sign-in; needs an Access Bypass)
//   /api/app/v1/*    the iPhone app: a Collar device token, then the same routes as /api/v1
//   /api/...         Mealie-compatible paths for Home Assistant: an API token (src/compat.js)
//   /api/v1/*        everything else: Access sign-in, then the person must be invited to Satchel
//                    in Collar, rate limit, write guard, then src/api.js
// No cron and no queues: webhooks use a Durable Object alarm (ChowClock).

import { error } from './lib/http.js';
import { ensureSchema } from './db.js';
import { makeApi, publicApi } from './api.js';
import { handleEmail } from './mailin.js';
import { signedIn, loadUser, cleanEmail, CollarUnavailable } from './roles.js';
import { isCompatPath, handleCompat } from './compat.js';
import { recordTime } from './lib/timespent.js';
import { seedUnits } from './library.js';
import { BASE_UNITS } from '../public/assets/ingredients.js';
import { moved } from './origin.js';
import { serveBuild } from './build.js';

export { ChowHome, ChowSave, ChowShop, ChowClock } from './entry.js';

const api = makeApi();
const SERVICE_READS = /^\/api\/v1\/(health|today)\/?$/;

function isLocal(url) { return url.hostname === 'localhost' || url.hostname === '127.0.0.1'; }

// Writes must come from this site's own page: same origin, a custom header, and JSON
// (uploads send the file's own type instead).
const UPLOAD = /\/(image|assets|photo)$/;
function writeGuard(request, url) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin && origin !== url.origin) return false;
  if (!origin && site && site !== 'same-origin') return false;
  if (request.headers.get('x-chow') !== '1') return false;
  if (UPLOAD.test(url.pathname)) return true;
  const type = request.headers.get('content-type');
  if (type && !/^application\/json\b/i.test(type)) return false;
  return true;
}

let seeded = false;
async function prepare(env) {
  try {
    await ensureSchema(env.DB);
    if (!seeded) {
      const m = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'units_seeded'`).first();
      if (!m) {
        await seedUnits(env, BASE_UNITS);
        await env.DB.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('units_seeded', '1')`).run();
      }
      seeded = true;
    }
    return null;
  } catch (err) {
    console.error('schema upgrade failed', err && err.stack || err);
    return error(500, 'db_upgrade_failed', `The database upgrade failed: ${String(err && err.message || err).slice(0, 300)}`);
  }
}
export function resetSeeded() { seeded = false; }

function collarDown(err) {
  if (!(err instanceof CollarUnavailable)) throw err;
  console.error('collar', err.message);
  return error(503, 'collar_down', 'Sign-in checks are not answering. Try again in a minute.', { headers: { 'retry-after': '30' } });
}

async function limited(env, key) {
  if (!env.API_LIMIT) return null;
  const { success } = await env.API_LIMIT.limit({ key });
  return success ? null : error(429, 'rate_limited', 'Too many requests. Slow down a little.', { headers: { 'retry-after': '60' } });
}

export async function handle(request, env, ctx, { apiImpl = api } = {}) {
  const url = new URL(request.url);
  const away = moved(request, url);
  if (away) return away;
  if (!url.pathname.startsWith('/api/')) return (await serveBuild(request, env, url)) || env.ASSETS.fetch(request);

  if (url.pathname.startsWith('/api/public/')) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return error(405, 'method_not_allowed', 'Read only');
    const slow = await limited(env, `public:${request.headers.get('cf-connecting-ip') || 'x'}`);
    if (slow) return slow;
    const fail = await prepare(env);
    if (fail) return fail;
    return (await publicApi(request, env, ctx)) || error(404, 'not_found', 'Not found');
  }
  if (url.pathname.startsWith('/api/app/v1/')) return handleApp(request, env, ctx, url, apiImpl);
  if (isCompatPath(url.pathname)) {
    const slow = await limited(env, `compat:${(request.headers.get('authorization') || '').slice(-12)}`);
    if (slow) return slow;
    const fail = await prepare(env);
    if (fail) return fail;
    if (!env.COLLAR && !url.pathname.startsWith('/api/app/about')) return error(503, 'not_set_up', 'The satchel Worker has no COLLAR binding');
    try { return await handleCompat(request, env, ctx); } catch (err) { return collarDown(err); }
  }

  let who = await signedIn(request, env);
  // wrangler dev and tests only (no Access in front): DEV_EMAIL, or x-dev-email to act as
  // someone else.
  if (who.fail && env.DEV_EMAIL && !env.ACCESS_AUD && isLocal(url)) who = { email: cleanEmail(request.headers.get('x-dev-email') || env.DEV_EMAIL) };
  if (who.fail) return error(401, who.fail, who.message);

  const write = !['GET', 'HEAD'].includes(request.method);
  if (who.service) {
    if (write || !SERVICE_READS.test(url.pathname)) return error(403, 'read_only', 'This token can only read health and today');
    const fail = await prepare(env);
    if (fail) return fail;
    return (await apiImpl(request, env, { ...ctx, user: { email: 'service', admin: true, scopes: {}, prefs: {} } })) || error(404, 'not_found', 'Not found');
  }
  if (write && !writeGuard(request, url)) return error(403, 'cross_site', 'Changes must come from the Satchel page');
  const slow = await limited(env, `api:${who.email}`);
  if (slow) return slow;
  const fail = await prepare(env);
  if (fail) return fail;
  if (!env.COLLAR) return error(503, 'not_set_up', 'The satchel Worker has no COLLAR binding');
  let user;
  try { user = await loadUser(env, who.email, ctx); } catch (err) { return collarDown(err); }
  if (!user) return error(403, 'not_invited', `${who.email} hasn't been invited to Satchel (or is paused). Ask Adrian to add you.`);
  if (url.pathname === '/api/v1/time') return recordTime(request, env, 'chow', who.email);
  const res = await apiImpl(request, env, { ...ctx, user });
  return res || error(404, 'not_found', 'Not found');
}

const APP_PATH = /^\/api\/app(\/v1\/.*)$/;

async function handleApp(request, env, ctx, url, apiImpl) {
  const m = APP_PATH.exec(url.pathname);
  if (!m || m[1].startsWith('/v1/devices') || m[1].startsWith('/v1/tokens') || m[1].includes('/members') || m[1].startsWith('/v1/import')) return error(404, 'not_found', 'Not found');
  const fail = await prepare(env);
  if (fail) return fail;
  if (!env.COLLAR) return error(503, 'not_set_up', 'The satchel Worker has no COLLAR binding');
  let device;
  let user;
  try {
    const b = /^Bearer\s+(cl1_[A-Za-z0-9_-]{20,100})$/i.exec(request.headers.get('authorization') || '');
    const r = b ? await env.COLLAR.verifyDeviceToken(b[1]) : null;
    device = r && r.ok && r.user ? { id: r.user.deviceId, email: r.user.email } : null;
    if (!device) return error(401, 'device_signin', 'This phone is not linked (or was removed). Link it again from Settings on the web.');
    const slow = await limited(env, `app:${device.id}`);
    if (slow) return slow;
    user = await loadUser(env, device.email, ctx);
  } catch (err) { return collarDown(err); }
  if (!user) return error(403, 'not_invited', 'Your access was removed or paused.');
  const write = !['GET', 'HEAD'].includes(request.method);
  const type = request.headers.get('content-type');
  if (write && !UPLOAD.test(m[1]) && type && !/^application\/json\b/i.test(type)) return error(415, 'bad_type', 'Send JSON');
  const inner = new URL(url);
  inner.pathname = `/api${m[1]}`;
  if (inner.pathname === '/api/v1/time') return recordTime(request, env, 'chow', device.email);
  const res = await apiImpl(new Request(inner, request), env, { ...ctx, user, device });
  return res || error(404, 'not_found', 'Not found');
}

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
  // Email in: forwarded booking confirmations (see mailin.js). Needs an Email Routing rule.
  email: async (message, env) => { if (!(await prepare(env))) await handleEmail(message, env); else message.setReject('Satchel is not ready'); },
};
