// Global /api/v1 limiter (§21 LOW 12 follow-up): keyed per signed-in user (validly signed session cookie),
// falling back to the client IP — so many users behind one NAT address are not throttled together.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const LIMIT = 25;
let srv;
before(async () => {
  process.env.API_RATE_LIMIT = String(LIMIT);
  srv = await startServer();
});
after(async () => { await srv.close(); });

test('signed-in users each get their own budget on the same IP; anonymous requests share the IP budget', async () => {
  const a = await srv.as('student@vidyora.local'); // login = 1 anonymous (IP) hit
  const b = await srv.as('teacher@vidyora.local'); // login = 1 anonymous (IP) hit
  let last;
  for (let i = 0; i < LIMIT; i++) last = await a.get('/auth/me');
  assert.equal(last.status, 200, 'the first LIMIT requests of user A pass');
  const over = await a.get('/auth/me');
  assert.equal(over.status, 429, 'user A is throttled');
  assert.equal(over.body.error.code, 'RATE_LIMITED');

  // Same IP, different user: unaffected.
  assert.equal((await b.get('/auth/me')).status, 200, 'user B (same IP) is not throttled by A');

  // Anonymous requests from this IP have their own budget (2 logins used so far), not A's.
  const anon = srv.client();
  assert.equal((await anon.get('/public/settings')).status, 200, 'anonymous IP budget is separate');

  // A forged cookie (bad signature) does not get a fresh per-user budget: it counts against the IP.
  const forged = srv.client();
  forged.cookie = 'vid_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI5OTkifQ.invalidsignature';
  let r;
  for (let i = 0; i < LIMIT; i++) r = await forged.get('/public/settings');
  assert.equal(r.status, 429, 'forged-cookie requests exhaust the IP budget');
  assert.equal((await anon.get('/public/settings')).status, 429, 'and that IP budget is shared with anonymous requests');
  assert.equal((await b.get('/auth/me')).status, 200, 'signed-in user B still has budget');
});
