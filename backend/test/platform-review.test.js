// §34.x review fixes: breaker trial ownership, password-worker crash recovery, rate-limit store default for
// multi-instance (+ lazy statements before migration), logger hardening, primary-only YouTube job pickup.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

let s;
before(async () => { s = await startServer(); });
after(() => s.close());

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('breaker: a slow call started while CLOSED does not free the half-open trial slot when it settles', async () => {
  const { CircuitBreaker } = await import('../src/utils/circuitBreaker.js');
  const { ApiError } = await import('../src/utils/ApiError.js');
  const cb = new CircuitBreaker('own', { failureThreshold: 1, resetMs: 40, timeoutMs: 1000 });
  let releaseSlow;
  const slow = cb.call(() => new Promise((r) => { releaseSlow = r; })); // in flight while closed
  await assert.rejects(cb.call(() => Promise.reject(new Error('down')))); // → open
  await sleep(60); // → half-open
  let releaseTrial;
  const trial = cb.call(() => new Promise((r) => { releaseTrial = r; })); // takes the trial slot
  // The stale call settles during the trial with a non-provider error (4xx: neither success nor failure).
  releaseSlow(Promise.reject(new ApiError('VALIDATION_ERROR', 'bad input')));
  await assert.rejects(slow);
  await assert.rejects(cb.call(async () => 'second'), (e) => e.code === 'SERVICE_UNAVAILABLE', 'only ONE trial at a time');
  releaseTrial('ok');
  await trial;
  assert.equal(cb.status().state, 'closed');

  // Manual (ticket) API: same rule.
  const m = new CircuitBreaker('manual', { failureThreshold: 1, resetMs: 40 });
  const stale = m.allow();
  assert.deepEqual(stale, { trial: false });
  m.failure(new Error('x'), m.allow());
  await sleep(60);
  const t = m.allow();
  assert.deepEqual(t, { trial: true });
  m.release(stale); // stale ticket must not free the trial
  assert.equal(m.allow(), false);
  m.success(t);
  assert.equal(m.status().state, 'closed');
});

test('password pool: a worker that dies mid-job does not strand the request (finished on the main thread)', async () => {
  const { hashPassword, verifyPassword, _terminateBusyWorkerForTest, passwordPoolStats } = await import('../src/utils/passwordHasher.js');
  const bcrypt = (await import('bcryptjs')).default;
  const p = hashPassword('Crash-Test-1', 12); // slow enough to be busy when terminated
  await sleep(20);
  assert.equal(_terminateBusyWorkerForTest(), true);
  const h = await Promise.race([p, sleep(15_000).then(() => 'TIMEOUT')]);
  assert.notEqual(h, 'TIMEOUT', 'job stranded');
  assert.ok(bcrypt.compareSync('Crash-Test-1', h));
  assert.equal(await verifyPassword('Crash-Test-1', h), true, 'pool keeps working after the crash');
  assert.equal(passwordPoolStats().broken, false);
});

test('rate-limit store: shared SQLite by default with more than one instance; explicit override wins', async () => {
  const { rateLimitStoreKind } = await import('../src/middleware/rateLimitStore.js');
  const prev = { n: process.env.RATE_LIMIT_INSTANCES, s: process.env.RATE_LIMIT_STORE };
  const kind = (n, st) => {
    if (n === undefined) delete process.env.RATE_LIMIT_INSTANCES; else process.env.RATE_LIMIT_INSTANCES = n;
    if (st === undefined) delete process.env.RATE_LIMIT_STORE; else process.env.RATE_LIMIT_STORE = st;
    return rateLimitStoreKind();
  };
  try {
    assert.equal(kind(undefined, undefined), 'memory');
    assert.equal(kind('1', undefined), 'memory');
    assert.equal(kind('4', undefined), 'sqlite');
    assert.equal(kind('4', 'memory'), 'memory');
    assert.equal(kind('1', 'sqlite'), 'sqlite');
    assert.equal(kind('4', 'bogus'), 'sqlite');
    assert.equal(kind('abc', undefined), 'memory');
  } finally {
    if (prev.n === undefined) delete process.env.RATE_LIMIT_INSTANCES; else process.env.RATE_LIMIT_INSTANCES = prev.n;
    if (prev.s === undefined) delete process.env.RATE_LIMIT_STORE; else process.env.RATE_LIMIT_STORE = prev.s;
  }
});

test('rate-limit store: building limiters before the table exists does not throw (fresh DB, multi-instance boot)', async () => {
  const { SqliteRateLimitStore } = await import('../src/middleware/rateLimitStore.js');
  s.q.run('ALTER TABLE rate_limits RENAME TO rate_limits_tmp');
  try {
    const st = new SqliteRateLimitStore('boot');
    assert.doesNotThrow(() => st.init({ windowMs: 1000 }), 'init must not prepare statements');
    s.q.run('ALTER TABLE rate_limits_tmp RENAME TO rate_limits'); // "migration" runs
    assert.equal((await st.increment('ip:9')).totalHits, 1);
  } finally {
    try { s.q.run('ALTER TABLE rate_limits_tmp RENAME TO rate_limits'); } catch { /* already restored */ }
  }
});

test('logger: fields cannot forge msg/level/time; bearer tokens and OTP fields are redacted', async () => {
  const { logger } = await import('../src/utils/logger.js');
  const recs = [];
  const prev = logger.level;
  logger.setSink((r) => recs.push(r));
  logger.setLevel('info');
  try {
    logger.info('real', { msg: 'forged', level: 'error', time: 'x', otp: '123456', totp_code: '654321', note: 'sent Bearer abc.def-ghi' });
  } finally {
    logger.setSink(null);
    logger.setLevel(prev);
  }
  const [r] = recs;
  assert.equal(r.msg, 'real');
  assert.equal(r.level, 'info');
  assert.notEqual(r.time, 'x');
  const text = JSON.stringify(r);
  for (const leak of ['123456', '654321', 'abc.def-ghi']) assert.ok(!text.includes(leak), `leaked ${leak}: ${text}`);
});

test('youtube (multi-instance): the primary picks up uploads left "queued" by a worker; workers never run them', async () => {
  const yt = await import('../src/modules/youtube/youtube.service.js');
  const { idle } = await import('../src/utils/jobs.js');
  const rec = s.q.one('SELECT id FROM recordings WHERE deleted_at IS NULL LIMIT 1');
  let id = rec?.id;
  if (!id) {
    const cls = s.q.one('SELECT id FROM live_classes LIMIT 1');
    id = Number(s.q.run(`INSERT INTO recordings (class_id, title, status, created_at, updated_at) VALUES (?, 'r', 'ready', datetime('now'), datetime('now'))`, cls.id).lastInsertRowid);
  }
  // As a worker left it: queued in the DB, file missing → the job fails fast without any network call.
  s.q.run("UPDATE recordings SET youtube_status = 'queued', file_path = 'missing/nope.webm', youtube_error = NULL WHERE id = ?", id);
  assert.ok(yt.queueWaitingUploads() >= 1);
  assert.equal(yt.queueWaitingUploads(), 0, 'already queued/running → not added twice');
  await idle();
  const after = s.q.one('SELECT youtube_status, youtube_error FROM recordings WHERE id = ?', id);
  assert.equal(after.youtube_status, 'failed');
  assert.match(after.youtube_error, /missing/);
});

test('statement cache: identical SQL reuses one prepared statement; results stay correct after writes', async () => {
  const { db, statementCacheSize } = await import('../src/db/connection.js');
  const sql = 'SELECT COUNT(*) AS n FROM users WHERE status = ?';
  const a = db.prepare(sql);
  assert.equal(db.prepare(sql), a, 'cached');
  assert.notEqual(db.prepareUncached(sql), a);
  const before = a.get('active').n;
  const id = s.q.userId('admin@vidyora.local');
  s.q.run("UPDATE users SET status = 'suspended' WHERE id = ?", id);
  assert.equal(db.prepare(sql).get('active').n, before - 1);
  s.q.run("UPDATE users SET status = 'active' WHERE id = ?", id);
  assert.ok(statementCacheSize() > 0 && statementCacheSize() <= 500);
});

test('settings memo: one read per key per GET request, never across requests', async () => {
  const sa = await s.as('superadmin@vidyora.local');
  const put = await sa.put('/settings/media', { meeting_provider: 'jitsi' });
  assert.equal(put.status, 200, put.text);
  assert.equal((await sa.get('/settings/media')).data.meeting_provider, 'jitsi');
  assert.equal((await sa.put('/settings/media', { meeting_provider: 'vidyora_live' })).status, 200);
  assert.equal((await sa.get('/settings/media')).data.meeting_provider, 'vidyora_live', 'next request sees the edit');
});

test('audit facets/filters use the (action|entity, created_at) covering indexes', () => {
  const plan = (sql, ...p) => s.q.all(`EXPLAIN QUERY PLAN ${sql}`, ...p).map((r) => r.detail).join(' | ');
  const since = new Date(Date.now() - 365 * 864e5).toISOString();
  assert.match(plan('SELECT action AS k, COUNT(*) AS n FROM audit_logs WHERE created_at >= ? GROUP BY action ORDER BY action LIMIT 500', since), /idx_audit_logs_action_created/);
  assert.match(plan('SELECT entity AS k, COUNT(*) AS n FROM audit_logs WHERE created_at >= ? AND entity IS NOT NULL GROUP BY entity ORDER BY entity LIMIT 200', since), /idx_audit_logs_entity_created/);
});

test('batched shared store (API limiter): instances converge on one global count per flush; windows reset', async () => {
  const { BatchedSqliteRateLimitStore } = await import('../src/middleware/rateLimitStore.js');
  const a = new BatchedSqliteRateLimitStore('bt', { flushMs: 60_000 });
  const b = new BatchedSqliteRateLimitStore('bt', { flushMs: 60_000 });
  a.init({ windowMs: 300 });
  b.init({ windowMs: 300 });
  try {
    for (let i = 0; i < 3; i += 1) await a.increment('u:1');
    assert.equal((await b.increment('u:1')).totalHits, 1, 'before a flush each instance only knows its own hits');
    assert.equal(a.flush(), 1);
    assert.equal(b.flush(), 1);
    assert.equal((await b.get('u:1')).totalHits, 4, 'b sees a\'s hits after both flushed');
    assert.equal((await a.increment('u:1')).totalHits, 4); // a: shared 3 + pending 1 until its next flush
    a.flush();
    assert.equal(s.q.one("SELECT hits FROM rate_limits WHERE key = 'bt:u:1'").hits, 5);
    await a.decrement('u:1');
    a.flush();
    assert.equal(s.q.one("SELECT hits FROM rate_limits WHERE key = 'bt:u:1'").hits, 4);
    await sleep(320);
    assert.equal((await a.increment('u:1')).totalHits, 1, 'new window');
    a.flush();
    assert.equal(s.q.one("SELECT hits FROM rate_limits WHERE key = 'bt:u:1'").hits, 1, 'expired row restarted');
  } finally {
    clearInterval(a.timer);
    clearInterval(b.timer);
  }
});
