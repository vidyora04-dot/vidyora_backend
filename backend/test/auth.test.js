import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, PASSWORD } from './helpers.js';

let s;
// Dev reset links are opt-in (review HIGH 1): this suite enables them; security.test.js checks the default (off).
before(async () => { process.env.DEV_RESET_LINKS = '1'; s = await startServer(); });
after(async () => { await s.close(); });

test('health is public', async () => {
  const r = await s.client().get('/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'ok');
});

test('login, me, logout', async () => {
  const c = s.client();
  const bad = await c.post('/auth/login', { email: 'student@vidyora.local', password: 'wrong-password' });
  assert.equal(bad.status, 401);
  assert.equal(bad.error.code, 'UNAUTHENTICATED');

  const ok = await c.post('/auth/login', { email: 'student@vidyora.local', password: PASSWORD });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.role, 'student');
  assert.ok(!('password_hash' in ok.data.user));

  const me = await c.get('/auth/me');
  assert.equal(me.status, 200);
  assert.ok(me.data.permissions.includes('tests.take'));
  assert.ok(me.data.permissions.includes('student.self'));
  assert.ok(!me.data.permissions.includes('tests.read'));

  await c.post('/auth/logout');
  assert.equal((await c.get('/auth/me')).status, 401);
});

test('new v2 permissions are granted by default', async () => {
  const t = await s.as('teacher@vidyora.local');
  const perms = (await t.get('/auth/me')).data.permissions;
  for (const p of ['tests.read', 'tests.manage', 'attendance.manage', 'notifications.broadcast']) assert.ok(perms.includes(p), p);
  for (const p of ['reports.read', 'settings.manage', 'tests.take']) assert.ok(!perms.includes(p), p);

  const a = await s.as('admin@vidyora.local');
  const ap = (await a.get('/auth/me')).data.permissions;
  for (const p of ['tests.read', 'tests.manage', 'attendance.manage', 'reports.read', 'notifications.broadcast']) assert.ok(ap.includes(p), p);
  assert.ok(!ap.includes('settings.manage'));

  const sa = await s.as('superadmin@vidyora.local');
  assert.ok((await sa.get('/auth/me')).data.permissions.includes('settings.manage'));
});

test('suspended user cannot log in', async () => {
  const r = await s.client().post('/auth/login', { email: 'vikram.joshi@example.in', password: PASSWORD });
  assert.equal(r.status, 403);
});

test('register always creates a student', async () => {
  const c = s.client();
  const r = await c.post('/auth/register', { name: 'New Learner', email: 'new.learner@example.in', phone: '+91 90000 99999', password: 'Secret@123', role: 'super_admin' });
  assert.equal(r.status, 201);
  assert.equal(r.data.role, 'student');
  assert.equal((await c.get('/auth/me')).data.email, 'new.learner@example.in');
});

test('forgot-password never reveals whether an account exists', async () => {
  const c = s.client();
  const unknown = await c.post('/auth/forgot-password', { email: 'nobody@example.in' });
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.data, { sent: true });
  const bad = await c.post('/auth/forgot-password', { email: 'not-an-email' });
  assert.equal(bad.status, 400);
});

test('forgot → reset password flow (single use, hashed, expiring)', async () => {
  const c = s.client();
  const r = await c.post('/auth/forgot-password', { email: 'ananya.reddy@example.in' });
  assert.equal(r.status, 200);
  assert.equal(r.data.sent, true);
  assert.match(r.data.dev_reset_url, /^\/portal\/reset-password\.html\?token=/);
  const token = decodeURIComponent(r.data.dev_reset_url.split('token=')[1]);

  // stored hashed, never in plain text
  const row = s.q.one('SELECT token_hash, expires_at FROM password_resets ORDER BY id DESC LIMIT 1');
  assert.notEqual(row.token_hash, token);
  const ttl = Date.parse(row.expires_at) - Date.now();
  assert.ok(ttl > 29 * 60_000 && ttl <= 30 * 60_000, `ttl ${ttl}`);

  const short = await c.post('/auth/reset-password', { token, new_password: 'short' });
  assert.equal(short.status, 400);

  const ok = await c.post('/auth/reset-password', { token, new_password: 'BrandNew@2026' });
  assert.equal(ok.status, 200);

  const again = await c.post('/auth/reset-password', { token, new_password: 'Another@2026' });
  assert.equal(again.status, 400);
  assert.equal(again.error.code, 'VALIDATION_ERROR');

  assert.equal((await s.client().post('/auth/login', { email: 'ananya.reddy@example.in', password: PASSWORD })).status, 401);
  assert.equal((await s.client().post('/auth/login', { email: 'ananya.reddy@example.in', password: 'BrandNew@2026' })).status, 200);

  // expired token
  const r2 = await c.post('/auth/forgot-password', { email: 'meera.pillai@example.in' });
  const token2 = decodeURIComponent(r2.data.dev_reset_url.split('token=')[1]);
  s.q.run("UPDATE password_resets SET expires_at = '2000-01-01T00:00:00.000Z' WHERE used_at IS NULL");
  const expired = await c.post('/auth/reset-password', { token: token2, new_password: 'BrandNew@2026' });
  assert.equal(expired.status, 400);

  const bogus = await c.post('/auth/reset-password', { token: 'x'.repeat(43), new_password: 'BrandNew@2026' });
  assert.equal(bogus.status, 400);
});

test('admin resets a user password; admin cannot touch super_admin; teacher cannot', async () => {
  const admin = await s.as('admin@vidyora.local');
  const sid = s.q.userId('saanvi.joshi@example.in');
  const r = await admin.post(`/users/${sid}/reset-password`, { new_password: 'AdminSet@123' });
  assert.equal(r.status, 200);
  assert.equal((await s.client().post('/auth/login', { email: 'saanvi.joshi@example.in', password: 'AdminSet@123' })).status, 200);

  const sa = s.q.userId('superadmin@vidyora.local');
  assert.equal((await admin.post(`/users/${sa}/reset-password`, { new_password: 'AdminSet@123' })).status, 403);
  assert.equal((await admin.post(`/users/${sid}/reset-password`, { new_password: 'short' })).status, 400);
  assert.equal((await admin.post('/users/99999/reset-password', { new_password: 'AdminSet@123' })).status, 404);

  const teacher = await s.as('teacher@vidyora.local');
  assert.equal((await teacher.post(`/users/${sid}/reset-password`, { new_password: 'AdminSet@123' })).status, 403);

  const superAdmin = await s.as('superadmin@vidyora.local');
  const adminId = s.q.userId('admin@vidyora.local');
  assert.equal((await superAdmin.post(`/users/${adminId}/reset-password`, { new_password: 'Vidyora@123' })).status, 200);
});
