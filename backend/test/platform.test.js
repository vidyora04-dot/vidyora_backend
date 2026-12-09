// §34 platform: request ids + structured logs, health/ready, v6 indexes + pragmas, OpenAPI sync, load shedding,
// public cache, password worker pool, circuit breaker, shared rate-limit store.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { startServer, PASSWORD } from './helpers.js';

let s;
let admin;
let mods;
before(async () => {
  s = await startServer({ env: { PUBLIC_CACHE_TTL_MS: '30000', SHED_DISABLED: '0', SHED_ENABLED: '1', SHED_LAG_MS: '1000000', SHED_MAX_INFLIGHT: '100000' } });
  admin = await s.as('admin@vidyora.local');
  mods = {
    logger: await import('../src/utils/logger.js'),
    overload: await import('../src/middleware/overload.js'),
    v6: await import('../src/db/migrate-v6.js'),
    inv: await import('../src/utils/routeInventory.js'),
    api: (await import('../src/routes.js')).default,
  };
});
after(() => s.close());

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

// ---------- request ids + logging ----------
test('X-Request-Id: valid incoming id echoed, unsafe one replaced; error bodies carry error.request_id', async () => {
  const ok = await fetch(`${s.base}/health`, { headers: { 'x-request-id': 'lb-1234.abc:9' } });
  assert.equal(ok.headers.get('x-request-id'), 'lb-1234.abc:9');
  const bad = await fetch(`${s.base}/health`, { headers: { 'x-request-id': 'x'.repeat(65) } });
  assert.match(bad.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  const inj = await fetch(`${s.base}/health`, { headers: { 'x-request-id': 'a b<script>' } });
  assert.match(inj.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);

  const nf = await s.client().get('/no-such-route', { headers: { 'x-request-id': 'trace-42' } });
  assert.equal(nf.status, 404);
  assert.equal(nf.error.request_id, 'trace-42');
  const un = await s.client().get('/auth/me');
  assert.equal(un.status, 401);
  assert.equal(un.error.request_id, un.headers.get('x-request-id'));
  const val = await admin.post('/batches', {});
  assert.equal(val.status, 400);
  assert.ok(val.error.request_id && val.error.details, 'additive: code/message/details unchanged');
});

test('logger: JSON records, levels, scrubbing of passwords/tokens/cookies/reset links/keys', () => {
  const { logger, scrub } = mods.logger;
  const recs = [];
  const prev = logger.level;
  logger.setSink((r) => recs.push(r));
  logger.setLevel('info');
  try {
    logger.debug('hidden');
    logger.info('login attempt', {
      password: 'Hunter2!', token: 'abc', nested: { authorization: 'Bearer xyz', note: 'cookie: vid_token=eyJabc.def' },
      url: '/reset-password?token=deadbeef', key: 'sk-ant-api03-secret',
    });
    logger.error('boom', { error: new Error('failed with password=Hunter2!') });
  } finally {
    logger.setSink(null);
    logger.setLevel(prev);
  }
  assert.equal(recs.length, 2, 'debug filtered at info');
  const text = JSON.stringify(recs);
  for (const secret of ['Hunter2!', 'deadbeef', 'sk-ant-api03-secret', 'xyz', 'eyJabc']) assert.ok(!text.includes(secret), `leaked ${secret}: ${text}`);
  assert.equal(recs[0].level, 'info');
  assert.ok(recs[0].time && recs[0].msg === 'login attempt');
  assert.equal(scrub('GET /x?code=1&state=2'), 'GET /x?code=[redacted]&state=[redacted]');
});

test('access log: one record per request with request_id, path without query string, status, duration', async () => {
  const { logger } = mods.logger;
  const recs = [];
  const prev = logger.level;
  logger.setSink((r) => recs.push(r));
  logger.setLevel('info');
  try {
    await s.client().get('/public/categories?token=supersecret', { headers: { 'x-request-id': 'acc-1' } });
    await s.client().post('/auth/login', { email: 'admin@vidyora.local', password: 'wrong-password-1' }, { headers: { 'x-request-id': 'acc-2' } });
    await sleep(20);
  } finally {
    logger.setSink(null);
    logger.setLevel(prev);
  }
  const a = recs.find((r) => r.request_id === 'acc-1' && r.msg === 'request');
  assert.ok(a, JSON.stringify(recs));
  assert.equal(a.path, '/api/v1/public/categories');
  assert.equal(a.status, 200);
  assert.equal(typeof a.duration_ms, 'number');
  const b = recs.find((r) => r.request_id === 'acc-2' && r.msg === 'request');
  assert.equal(b.status, 401);
  assert.ok(!JSON.stringify(recs).includes('supersecret') && !JSON.stringify(recs).includes('wrong-password-1'));
});

// ---------- health ----------
test('GET /health keeps its shape; GET /health/ready checks db, migrations, uploads', async () => {
  const h = await s.client().get('/health');
  assert.equal(h.status, 200);
  assert.equal(h.body.status, 'ok');
  for (const k of ['status', 'db', 'version', 'time']) assert.ok(k in h.body && k in h.data, k);

  const r = await s.client().get('/health/ready');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.status, 'ready');
  assert.deepEqual(r.body.checks, { db: 'ok', migrations: 'ok', uploads: 'ok' });
  assert.equal(r.headers.get('cache-control'), 'no-store');
});

test('ready → 503 when the schema is behind or uploads are not writable; recovers', async () => {
  s.db.exec(`PRAGMA user_version = ${mods.v6.SCHEMA_VERSION - 1}`);
  let r = await s.client().get('/health/ready');
  assert.equal(r.status, 503);
  assert.equal(r.body.status, 'not_ready');
  assert.match(r.body.checks.migrations, /^error/);
  s.db.exec(`PRAGMA user_version = ${mods.v6.SCHEMA_VERSION}`);

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const dir = path.join(s.dir, 'uploads');
    fs.chmodSync(dir, 0o500);
    try {
      r = await s.client().get('/health/ready');
      assert.equal(r.status, 503);
      assert.match(r.body.checks.uploads, /^error/);
      assert.ok(!r.text.includes(s.dir), 'no filesystem paths in the response');
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  }
  r = await s.client().get('/health/ready');
  assert.equal(r.status, 200);
});

// ---------- database ----------
test('pragmas: WAL, synchronous=NORMAL, foreign_keys, busy_timeout', () => {
  assert.equal(s.q.one('PRAGMA journal_mode').journal_mode, 'wal');
  assert.equal(s.q.one('PRAGMA synchronous').synchronous, 1);
  assert.equal(s.q.one('PRAGMA foreign_keys').foreign_keys, 1);
  assert.ok(Object.values(s.q.one('PRAGMA busy_timeout'))[0] >= 1000);
});

test('v6 indexes exist and are used by the hot queries', () => {
  const names = new Set(s.q.all("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name));
  for (const [n] of mods.v6.V6_INDEXES) assert.ok(names.has(n), `missing ${n}`);
  const plan = (sql, ...p) => s.q.all(`EXPLAIN QUERY PLAN ${sql}`, ...p).map((r) => r.detail).join(' | ');
  assert.match(plan('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', 1), /idx_notifications_user_created/);
  assert.doesNotMatch(plan('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', 1), /TEMP B-TREE/);
  assert.match(plan("SELECT id FROM tests WHERE status = 'published' AND available_until < ?", 'x'), /idx_tests_status_until/);
  assert.match(plan('SELECT id FROM password_resets WHERE user_id = ? AND used_at IS NULL', 1), /idx_password_resets_user/);
  assert.equal(s.q.one('PRAGMA user_version').user_version, mods.v6.SCHEMA_VERSION);
});

// ---------- OpenAPI ----------
/** Minimal YAML scan of docs/openapi.yaml: `paths:` keys at indent 2, HTTP methods at indent 4. */
function specOperations() {
  const text = fs.readFileSync(path.resolve(import.meta.dirname, '../../docs/openapi.yaml'), 'utf8');
  const ops = new Set();
  let inPaths = false;
  let cur = null;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) { inPaths = line.startsWith('paths:'); continue; }
    if (!inPaths) continue;
    const p = line.match(/^ {2}(['"]?)(\/[^'"]*)\1:\s*$/);
    if (p) { cur = p[2]; continue; }
    const m = line.match(/^ {4}(get|post|put|patch|delete|head|options):\s*$/);
    if (m && cur) ops.add(`${m[1].toUpperCase()} ${cur}`);
  }
  return { text, ops };
}

test('OpenAPI: every mounted route is documented (and nothing undocumented is mounted)', () => {
  const { text, ops } = specOperations();
  assert.match(text, /^openapi: ['"]?3\.1/m);
  const routes = mods.inv.listRoutes(mods.api, '');
  assert.ok(routes.length > 150, `inventory found ${routes.length} routes`);
  const missing = routes.map((r) => `${r.method} ${r.path}`).filter((k) => !ops.has(k));
  assert.deepEqual(missing, [], 'routes missing from docs/openapi.yaml — document them');
  const mounted = new Set(routes.map((r) => `${r.method} ${r.path}`));
  const stale = [...ops].filter((k) => !mounted.has(k));
  assert.deepEqual(stale, [], 'documented operations that are not mounted');
});

test('OpenAPI served outside production; 404 in production unless DOCS_PUBLIC=1', async () => {
  const r = await fetch(`${s.base}/openapi.yaml`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /yaml/);
  assert.match(await r.text(), /openapi: /);
  const prev = { env: process.env.NODE_ENV, pub: process.env.DOCS_PUBLIC };
  process.env.NODE_ENV = 'production';
  try {
    delete process.env.DOCS_PUBLIC;
    const hidden = await s.client().get('/openapi.yaml');
    assert.equal(hidden.status, 404);
    assert.equal(hidden.error.code, 'NOT_FOUND');
    process.env.DOCS_PUBLIC = '1';
    assert.equal((await fetch(`${s.base}/openapi.yaml`)).status, 200);
  } finally {
    process.env.NODE_ENV = prev.env;
    if (prev.pub === undefined) delete process.env.DOCS_PUBLIC; else process.env.DOCS_PUBLIC = prev.pub;
  }
});

// ---------- load shedding ----------
test('overload: non-critical API → 503 OVERLOADED + Retry-After; health, logout, exam saves and static files pass', async () => {
  const { limits, overloadState } = mods.overload;
  const student = await s.as('student@vidyora.local');
  const saved = { lag: limits.lagMs, min: limits.minAdmit };
  limits.lagMs = -1; // any lag is "over" → the admit probability decays (AIMD) every 250 ms
  limits.minAdmit = 0; // deterministic for the test (production keeps a 5 % floor)
  try {
    for (let i = 0; i < 160 && overloadState().admit > 0; i += 1) await sleep(50);
    assert.ok(overloadState().shedding, 'shedding switched on');
    assert.equal(overloadState().admit, 0);

    const shed = await student.get('/student/dashboard');
    assert.equal(shed.status, 503);
    assert.equal(shed.error.code, 'OVERLOADED');
    assert.ok(Number(shed.headers.get('retry-after')) >= 1);
    assert.ok(shed.error.request_id);

    assert.equal((await student.get('/health')).status, 200);
    assert.notEqual((await student.get('/health/ready')).error?.code, 'OVERLOADED');
    const save = await student.put('/student/tests/999999/answers', { answers: [] });
    assert.notEqual(save.error?.code, 'OVERLOADED', 'exam answer saves are never shed');
    const site = await fetch(`${s.origin}/`);
    assert.notEqual(site.status, 503, 'static website unaffected');
    const out = await student.post('/auth/logout');
    assert.equal(out.status, 200, 'logout admitted');
  } finally {
    limits.lagMs = saved.lag;
    limits.minAdmit = saved.min;
  }
  for (let i = 0; i < 160 && overloadState().shedding; i += 1) await sleep(50);
  assert.equal(overloadState().shedding, false, 'recovers by itself');
  assert.equal((await admin.get('/dashboard/admin')).status, 200);
});

test('overload: heavy requests (uploads/exports) are capped in concurrency', async () => {
  const { limits } = mods.overload;
  const saved = limits.maxHeavy;
  limits.maxHeavy = 0;
  try {
    const r = await admin.get('/exports/users.csv');
    assert.equal(r.status, 503);
    assert.equal(r.error.code, 'OVERLOADED');
    assert.equal(r.error.details[0].reason, 'heavy_concurrency');
    assert.equal((await admin.get('/users')).status, 200, 'light requests unaffected');
  } finally {
    limits.maxHeavy = saved;
  }
  assert.equal((await admin.get('/exports/users.csv', { raw: true })).status, 200);
});

// ---------- public cache ----------
test('public GETs: short-TTL cache with Cache-Control + ETag; a successful write invalidates it', async () => {
  const c = s.client();
  const a = await c.get('/public/settings');
  const b = await c.get('/public/settings');
  assert.equal(a.status, 200);
  assert.equal(b.headers.get('x-cache'), 'HIT');
  assert.match(b.headers.get('cache-control'), /public, max-age=60/);
  const etag = b.headers.get('etag');
  assert.ok(etag);
  // (fetch() adds Cache-Control: no-cache to conditional requests, which disables 304s — use node:http like a browser cache)
  const status304 = await new Promise((resolve, reject) => {
    http.get(`${s.base}/public/settings`, { headers: { 'if-none-match': etag } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(status304, 304);
  assert.equal((await admin.get('/settings')).headers.get('cache-control'), 'no-store', 'private API stays no-store');

  const sa = await s.as('superadmin@vidyora.local');
  assert.equal((await c.get('/public/settings')).headers.get('x-cache'), 'HIT', 'login/logout and other hot non-public writes keep the cache');
  const put = await sa.put('/settings', { tagline: 'Cached? Never stale.' });
  assert.equal(put.status, 200, put.text);
  const after = await c.get('/public/settings');
  assert.equal(after.headers.get('x-cache'), 'MISS');
  assert.ok(after.text.includes('Cached? Never stale.'));
});

// ---------- password hashing pool ----------
test('password pool: hashes/compares off the main thread, compatible with existing bcrypt hashes', async () => {
  const { hashPassword, verifyPassword, passwordPoolStats } = await import('../src/utils/passwordHasher.js');
  const legacy = bcrypt.hashSync(PASSWORD, 10);
  assert.equal(await verifyPassword(PASSWORD, legacy), true);
  assert.equal(await verifyPassword('nope', legacy), false);
  assert.equal(await verifyPassword(PASSWORD, 'not-a-hash'), false);
  const h = await hashPassword('Fresh-Pass-1');
  assert.ok(bcrypt.compareSync('Fresh-Pass-1', h), 'pool hashes verify with plain bcryptjs');

  // The event loop keeps ticking while 8 hashes run.
  let maxGap = 0;
  let last = performance.now();
  const iv = setInterval(() => { const n = performance.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 5);
  await Promise.all(Array.from({ length: 8 }, (_, i) => hashPassword(`p-${i}-Abc123`)));
  clearInterval(iv);
  // 8 synchronous cost-10 hashes would block for ~500–900 ms; allow scheduler noise of a busy parallel test run.
  assert.ok(maxGap < 250, `event loop stalled ${maxGap.toFixed(0)} ms`);
  assert.ok(passwordPoolStats().size >= 1);
});

// ---------- circuit breaker ----------
test('circuit breaker: opens after N failures, fails fast, half-opens after reset, closes on success', async () => {
  const { CircuitBreaker } = await import('../src/utils/circuitBreaker.js');
  const cb = new CircuitBreaker('t', { failureThreshold: 3, resetMs: 80, timeoutMs: 50 });
  let calls = 0;
  const boom = () => { calls += 1; return Promise.reject(new Error('down')); };
  for (let i = 0; i < 3; i += 1) await assert.rejects(cb.call(boom), /down/);
  assert.equal(cb.status().state, 'open');
  await assert.rejects(cb.call(boom), (e) => e.code === 'SERVICE_UNAVAILABLE');
  assert.equal(calls, 3, 'open circuit does not call the provider');
  await assert.rejects(cb.call(() => new Promise(() => {})), (e) => e.code === 'SERVICE_UNAVAILABLE'); // still open → fail fast
  await sleep(100);
  assert.equal(cb.status().state, 'half_open');
  await assert.rejects(cb.call(() => new Promise(() => {})), /timed out/, 'timeouts count as failures');
  assert.equal(cb.status().state, 'open');
  await sleep(100);
  assert.equal(await cb.call(async () => 'ok'), 'ok');
  assert.equal(cb.status().state, 'closed');
});

// ---------- shared rate limits ----------
test('SQLite rate-limit store: two instances share one budget; window resets', async () => {
  const { SqliteRateLimitStore } = await import('../src/middleware/rateLimitStore.js');
  const a = new SqliteRateLimitStore('t');
  const b = new SqliteRateLimitStore('t'); // a second process would build its own store over the same DB file
  a.init({ windowMs: 150 });
  b.init({ windowMs: 150 });
  assert.equal((await a.increment('ip:1')).totalHits, 1);
  assert.equal((await b.increment('ip:1')).totalHits, 2);
  assert.equal((await a.increment('ip:1')).totalHits, 3);
  await b.decrement('ip:1');
  assert.equal((await a.get('ip:1')).totalHits, 2);
  await sleep(170);
  assert.equal((await b.increment('ip:1')).totalHits, 1, 'new window');
  await a.resetKey('ip:1');
  assert.equal(await a.get('ip:1'), undefined);
});
