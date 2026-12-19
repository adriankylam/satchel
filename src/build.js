// Versioned app files (review 19 Dec 2026). The files stay in public/assets/ (the iPhone app
// bundles them as they are, and the tests import them from there), but the website's pages
// load them from /v/<build>/..., where <build> is this deploy's id. A deploy changes the
// folder, so the browser and the offline service worker can keep each file for good
// (cache-first) instead of asking the server about every file on every visit.
//
//   pages (/, /index.html, /share/...)  "/assets/x" in src and href becomes "/v/<build>/x"
//   /v/<build>/x                         public/assets/x, cached for a year (any build id is
//                                        answered with today's file: a page open across a
//                                        deploy still loads, and the next visit moves on)
//   /sw.js                               gets "// build <build>" so the service worker
//                                        reinstalls after a deploy and drops the old folder
//
// Without the VERSION binding (wrangler dev, tests) pages are served unchanged.

export function buildId(env) {
  const id = env && env.VERSION && env.VERSION.id;
  return id ? String(id).replace(/[^0-9a-f]/gi, '').slice(0, 12).toLowerCase() || null : null;
}

const VERSIONED = /^\/v\/([0-9a-f]{6,16})\/((?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+)$/;
const NO_CONDITIONALS = ['if-none-match', 'if-modified-since', 'if-match', 'if-range'];

// The page's own references only: src="/assets/..." and href="/assets/...".
export function versionHtml(html, id) {
  return String(html).replace(/(\s(?:src|href)=["'])\/assets\//g, `$1/v/${id}/`);
}

// Ask the static files for `path` without the browser's "have it already" headers: the
// rewritten page differs from the stored one, so a stored-page 304 would keep an old build.
function plainRequest(request, path) {
  const url = new URL(request.url);
  url.pathname = path;
  const headers = new Headers(request.headers);
  for (const h of NO_CONDITIONALS) headers.delete(h);
  return new Request(url.toString(), { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers });
}

function rebuilt(res, body, extra = {}) {
  const headers = new Headers(res.headers);
  for (const h of ['content-length', 'etag', 'last-modified', 'content-encoding']) headers.delete(h);
  for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  return new Response(body, { status: res.status, headers });
}

// Returns a Response for the paths this module owns, or null for the caller to serve.
export async function serveBuild(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const id = buildId(env);
  const v = VERSIONED.exec(url.pathname);
  if (v) {
    if (v[2].split('/').some((p) => p === '..' || p === '.')) return new Response('Not found', { status: 404 });
    const res = await env.ASSETS.fetch(plainRequest(request, `/assets/${v[2]}`));
    if (!res.ok) return res;
    const headers = new Headers(res.headers);
    headers.set('cache-control', 'public, max-age=31536000, immutable');
    return new Response(res.body, { status: res.status, headers });
  }
  if (!id) return null;
  if (url.pathname === '/sw.js') {
    const res = await env.ASSETS.fetch(plainRequest(request, '/sw.js'));
    if (!res.ok) return res;
    return rebuilt(res, `${await res.text()}\n// build ${id}\n`);
  }
  const res = await env.ASSETS.fetch(plainRequest(request, url.pathname));
  if (!res.ok || !/text\/html/i.test(res.headers.get('content-type') || '')) return res;
  return rebuilt(res, versionHtml(await res.text(), id));
}
