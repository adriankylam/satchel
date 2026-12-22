import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/worker.js';

// Token routes: too many tries from one address stop before any database or Collar lookup.
test('token routes are limited by address before the token is looked up', async () => {
  const keys = [];
  const env = { API_LIMIT: { limit: async ({ key }) => { keys.push(key); return { success: false }; } }, get DB() { throw new Error('looked in the database'); } };
  for (const path of ['/api/app/v1/recipes', '/api/recipes']) {
    const res = await handle(new Request(`https://x.example${path}`, { headers: { 'cf-connecting-ip': '203.0.113.7', authorization: 'Bearer made-up' } }), env, {});
    assert.equal(res.status, 429, path);
    assert.equal(res.headers.get('retry-after'), '60');
  }
  assert.deepEqual([...new Set(keys)], ['ip:203.0.113.7']);
});

// Other people sign in through Access with their own email: any email with a good token counts,
// a token for another app or with a changed email doesn't.
test('Access sign-in: any verified email, never an unverified one', async () => {
  const { signedIn } = await import('../src/roles.js');
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' };
  const b64 = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
  const claims = { aud: ['aud1'], iss: 'https://team.cloudflareaccess.com', exp: Math.floor(Date.now() / 1000) + 600 };
  const token = async (c) => {
    const head = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ ...claims, ...c })}`;
    return `${head}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(head))).toString('base64url')}`;
  };
  const env = { ACCESS_TEAM: 'team', ACCESS_AUD: 'aud1', ALLOWED_EMAIL: 'owner@example.com', SERVICE_TOKEN_ID: 'svc.access' };
  const opts = { fetchFn: async () => new Response(JSON.stringify({ keys: [jwk] })) };
  const as = async (t) => signedIn(new Request('https://x.example/api/v1/me', { headers: t ? { 'Cf-Access-Jwt-Assertion': t } : {} }), env, opts);
  assert.deepEqual(await as(await token({ email: 'Kai@Example.com' })), { email: 'kai@example.com' });
  assert.deepEqual(await as(await token({ common_name: 'svc.access' })), { service: true });
  assert.equal((await as(await token({ common_name: 'other.access' }))).fail, 'token_rejected');
  assert.equal((await as(await token({ email: 'kai@example.com', aud: ['other'] }))).fail, 'token_rejected');
  const [h, , s] = (await token({ email: 'kai@example.com' })).split('.');
  assert.equal((await as(`${h}.${b64({ ...claims, email: 'owner@example.com' })}.${s}`)).fail, 'token_rejected');
  assert.equal((await as(null)).fail, 'signin');
});
