// Collar client for an app's Worker (kit copy in src/lib/collar.js). Wraps the COLLAR service
// binding (entrypoint CollarApp, props { app }) with a 60-second in-memory cache, so a busy
// page costs one Collar lookup a minute per person, not one per request.
//
//   import { verifyAccessUser } from './lib/access.js';
//   import { collarUser, collarRole } from './lib/collar.js';
//   const email = await verifyAccessUser(request, env);          // any valid Access email
//   const user = email && await collarUser(env, email);         // null = not invited
//   if (!user) return error(403, 'not_invited', 'Ask Adrian for an invite');
//   const role = collarRole(user, treeId, ROLES);                // 'editor', or null
//
// Role changes reach the app within CACHE_MS. Fails closed: if Collar can't answer, the
// person gets no entry (callers show "try again"), except that a cached answer is reused.

const CACHE_MS = 60 * 1000;
const MAX = 500;
const cache = new Map(); // email -> { at, user }

export class CollarUnavailable extends Error {}

export async function collarUser(env, email, { now = Date.now() } = {}) {
  if (!env.COLLAR) throw new CollarUnavailable('COLLAR binding missing');
  const key = String(email).toLowerCase();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.user;
  const r = await env.COLLAR.whoami(key);
  if (!r || !r.ok) {
    if (hit) return hit.user; // Collar hiccup: keep the last answer a little longer
    throw new CollarUnavailable(r && r.error || 'Collar did not answer');
  }
  const user = r.user && r.user.status !== 'paused' && r.user.status !== 'removed' ? r.user : null;
  if (cache.size >= MAX) cache.delete(cache.keys().next().value);
  cache.set(key, { at: now, user });
  return user;
}

// The role for one scope from the cached whoami answer (no extra call): the scope's own
// role or the '*' role, whichever ranks higher in `order` (the app's roles, lowest first).
// Admins and the owner get 'admin'.
export function collarRole(user, scope, order) {
  if (!user) return null;
  if (user.admin) return 'admin';
  const a = user.scopes[scope];
  const b = user.scopes['*'];
  if (!a) return b || null;
  if (!b) return a;
  return order.indexOf(a) >= order.indexOf(b) ? a : b;
}

export function clearCollarCache() { cache.clear(); }
