import test from 'node:test';
import assert from 'node:assert/strict';
import { versionHtml, serveBuild, buildId } from '../src/build.js';

const files = {
  '/': ['<link rel="stylesheet" href="/assets/app.css"><script src="/assets/app.js" type="module"></script><a href="/assets-not">x</a>', 'text/html; charset=utf-8'],
  '/sw.js': ["importScripts('/shared/mini-sw.1.0.0.js');", 'application/javascript'],
  '/assets/app.js': ['export {}', 'application/javascript'],
};
const seen = [];
const env = (id) => ({
  VERSION: id ? { id } : undefined,
  ASSETS: { fetch: async (req) => {
    seen.push(req);
    const f = files[new URL(req.url).pathname];
    return f ? new Response(f[0], { headers: { 'content-type': f[1], 'cache-control': 'no-cache', etag: '"x"' } }) : new Response('nope', { status: 404 });
  } },
});
const get = (path, headers = {}) => { const r = new Request(`https://satchel.example${path}`, { headers }); return [r, new URL(r.url)]; };

test('pages point at this build\'s folder', () => {
  assert.equal(versionHtml('<script src="/assets/app.js"></script><link href=\'/assets/a.css\'>', 'abc123'), '<script src="/v/abc123/app.js"></script><link href=\'/v/abc123/a.css\'>');
  assert.equal(buildId({ VERSION: { id: 'A1B2C3D4-e5f6-7890-abcd-ef0123456789' } }), 'a1b2c3d4e5f6');
  assert.equal(buildId({}), null);
});

test('the page is rewritten and asked for without conditionals', async () => {
  const res = await serveBuild(...((([r, u]) => [r, env('abcdef12-3456'), u])(get('/', { 'if-none-match': '"x"' }))));
  const html = await res.text();
  assert.match(html, /src="\/v\/abcdef123456\/app\.js"/);
  assert.match(html, /href="\/v\/abcdef123456\/app\.css"/);
  assert.match(html, /href="\/assets-not"/);
  assert.equal(res.headers.get('etag'), null);
  assert.equal(seen.at(-1).headers.get('if-none-match'), null);
});

test('versioned files come from public/assets and are kept for a year', async () => {
  const [r, u] = get('/v/abcdef123456/app.js');
  const res = await serveBuild(r, env('abcdef12-3456'), u);
  assert.equal(await res.text(), 'export {}');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const [r2, u2] = get('/v/abcdef123456/missing.js');
  assert.equal((await serveBuild(r2, env('abcdef12-3456'), u2)).status, 404);
});

test('sw.js carries the build so it reinstalls after a deploy', async () => {
  const [r, u] = get('/sw.js');
  assert.match(await (await serveBuild(r, env('abcdef12-3456'), u)).text(), /\/\/ build abcdef123456\n$/);
});

test('without a build id pages are left alone', async () => {
  const [r, u] = get('/');
  assert.equal(await serveBuild(r, env(null), u), null);
});
