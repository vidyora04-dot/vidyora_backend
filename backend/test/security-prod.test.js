// §34 security posture in NODE_ENV=production (in-process): cookie flags, HSTS/CSP headers, no stack traces or
// internals in error bodies, body-size limit, docs hidden, trust-proxy behaviour.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer } from './helpers.js';

let s;
before(async () => {
  s = await startServer({
    env: {
      NODE_ENV: 'production', SEED_DEMO: '1', ALLOW_DEMO_ACCOUNTS: '1', DOCS_PUBLIC: '',
      APP_ENCRYPTION_KEY: 'e'.repeat(64), TRUST_PROXY: 'loopback',
    },
  });
});
after(() => s.close());

const raw = (path, headers = {}) => new Promise((resolve, reject) => {
  const u = new URL(s.origin);
  http.get({ host: u.hostname, port: u.port, path, headers }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
  }).on('error', reject);
});

test('production: session cookie is HttpOnly + Secure + SameSite=Lax; HSTS + CSP + no X-Powered-By', async () => {
  const r = await s.client().post('/auth/login', { email: 'student@vidyora.local', password: 'Vidyora@123' }, { raw: true });
  assert.equal(r.status, 200);
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('vid_token='));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(r.headers.get('strict-transport-security'), /max-age=\d+/);
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(r.headers.get('content-security-policy'), /upgrade-insecure-requests/);
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('production: errors never expose stacks, SQL or file paths', async () => {
  const bad = await s.client().post('/auth/login', '{"email": ', { headers: { 'content-type': 'application/json' } }).catch(() => null);
  for (const r of [
    await raw('/api/v1/users/%E0%A4%A'),
    await raw('/%E0%A4%A'),
    await raw('/api/v1/batches/abc'),
    await raw('/api/v1/nope'),
  ]) {
    assert.ok(r.status >= 400 && r.status < 600);
    assert.doesNotMatch(r.body, /at [\w.<>]+ \(|node_modules|\/Users\/|\/home\/|SELECT |sqlite/i, r.body.slice(0, 300));
  }
  if (bad) assert.doesNotMatch(bad.text || '', /at [\w.<>]+ \(|node_modules/);
});

test('production: JSON bodies over 1 MB are refused with 400 (no crash)', async () => {
  const big = { name: 'x'.repeat(1_100_000) };
  const r = await s.client().post('/public/enquiries', big);
  assert.equal(r.status, 400);
  assert.equal(r.error.code, 'VALIDATION_ERROR');
  assert.equal((await s.client().get('/health')).status, 200);
});

test('production: OpenAPI document is not served unless DOCS_PUBLIC=1', async () => {
  assert.equal((await s.client().get('/openapi.yaml')).status, 404);
});

test('trust proxy (loopback): X-Forwarded-Proto/For from the local proxy are honoured for the CSRF origin', async () => {
  // Behind nginx on loopback the request origin is https://<host>; a same-origin https Origin is accepted.
  const host = new URL(s.origin).host;
  const r = await s.client().post('/auth/logout', undefined, { headers: { origin: `https://${host}`, 'x-forwarded-proto': 'https' } });
  assert.equal(r.status, 200, r.text);
  const cross = await s.client().post('/auth/logout', undefined, { headers: { origin: 'https://evil.example', 'x-forwarded-proto': 'https' } });
  assert.equal(cross.status, 403);
});
