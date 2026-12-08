// v5 §28.1 email in outbox mode (no SMTP_HOST): every mail recorded in email_outbox, API RBAC, forgot-password
// mails only for real accounts, welcome / enquiry / password_changed mails, HTML escaping, test-mail rate limit, purge.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, PASSWORD } from './helpers.js';

let s;
let sa;
const rows = (kind) => s.q.all('SELECT * FROM email_outbox WHERE kind = ? ORDER BY id', kind);
const lastRow = (kind) => s.q.one('SELECT * FROM email_outbox WHERE kind = ? ORDER BY id DESC LIMIT 1', kind);
const count = () => s.q.one('SELECT COUNT(*) AS n FROM email_outbox').n;

before(async () => {
  s = await startServer();
  sa = await s.as('superadmin@vidyora.local');
});
after(() => s.close());

test('status: outbox mode without SMTP_HOST, no credentials in the response', async () => {
  const r = await sa.get('/email/status');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.data).sort(), ['from', 'host', 'mode']);
  assert.equal(r.data.mode, 'outbox');
  assert.equal(r.data.host, null);
  assert.match(r.data.from, /VIDYORA/);
});

test('RBAC: only settings.manage (super admin) may use the email API', async () => {
  const anon = s.client();
  for (const [m, u, b] of [['get', '/email/status'], ['get', '/email/outbox'], ['get', '/email/outbox/1'], ['post', '/email/test', { to: 'x@example.in' }]]) {
    assert.equal((await anon[m](u, b)).status, 401, `${m} ${u} anon`);
  }
  for (const email of ['admin@vidyora.local', 'teacher@vidyora.local', 'student@vidyora.local']) {
    const c = await s.as(email);
    for (const [m, u, b] of [['get', '/email/status'], ['get', '/email/outbox'], ['get', '/email/outbox/1'], ['post', '/email/test', { to: 'x@example.in' }]]) {
      const r = await c[m](u, b);
      assert.equal(r.status, 403, `${m} ${u} as ${email}`);
      assert.equal(r.error.code, 'FORBIDDEN');
    }
  }
});

test('forgot-password records a reset mail only for an active account (no enumeration)', async () => {
  const c = s.client();
  const before = count();
  const unknown = await c.post('/auth/forgot-password', { email: 'nobody-here@example.in' });
  const suspended = await c.post('/auth/forgot-password', { email: 'vikram.joshi@example.in' });
  assert.deepEqual(unknown.data, { sent: true });
  assert.deepEqual(suspended.data, { sent: true });
  assert.equal(count(), before, 'no mail for unknown / suspended accounts');

  const real = await c.post('/auth/forgot-password', { email: 'ananya.reddy@example.in' });
  assert.deepEqual(real.data, { sent: true }, 'same response shape (DEV_RESET_LINKS off)');
  assert.equal(count(), before + 1);
  const row = lastRow('password_reset');
  assert.equal(row.to_email, 'ananya.reddy@example.in');
  assert.equal(row.status, 'outbox');
  const m = row.body_text.match(/(https?:\/\/[^\s]+\/portal\/reset-password\.html\?token=([\w-]+))/);
  assert.ok(m, 'text body carries the reset link');
  assert.ok(row.body_html.includes('/portal/reset-password.html?token='));

  // The mailed token really resets the password.
  const reset = await c.post('/auth/reset-password', { token: decodeURIComponent(m[2]), new_password: 'NewPass123' });
  assert.equal(reset.status, 200);
  assert.equal(lastRow('password_changed').to_email, 'ananya.reddy@example.in', 'reset sends a security notice');

  // Outside production the detail endpoint returns the body.
  const d = await sa.get(`/email/outbox/${row.id}`);
  assert.equal(d.status, 200);
  assert.equal(d.data.redacted, false);
  assert.ok(d.data.body_text.includes('reset-password.html?token='));
});

test('welcome mail on self-registration, admin-created user and enquiry convert — never with a password', async () => {
  const c = s.client();
  const reg = await c.post('/auth/register', { name: 'Kiran <b>Das</b>', email: 'kiran.das@example.in', phone: '+91 90000 55555', password: 'Kiran1234x' });
  assert.equal(reg.status, 201);
  let row = lastRow('welcome');
  assert.equal(row.to_email, 'kiran.das@example.in');
  assert.ok(!row.body_text.includes('Kiran1234x') && !row.body_html.includes('Kiran1234x'));
  assert.ok(row.body_html.includes('Kiran &lt;b&gt;Das&lt;/b&gt;'), 'names are HTML-escaped');
  assert.ok(!row.body_html.includes('<b>Das</b>'));
  assert.ok(row.body_text.includes('/portal/login.html'));

  const admin = await s.as('admin@vidyora.local');
  const u = await admin.post('/users', { name: 'Neha Teacher', email: 'neha.t@example.in', phone: '+91 90000 66666', password: 'TeachPass99', role: 'teacher' });
  assert.equal(u.status, 201);
  row = lastRow('welcome');
  assert.equal(row.to_email, 'neha.t@example.in');
  assert.ok(!row.body_text.includes('TeachPass99') && !row.body_html.includes('TeachPass99'));

  const enq = s.q.one("SELECT id FROM enquiries WHERE converted_user_id IS NULL AND status = 'new' ORDER BY id LIMIT 1");
  const conv = await admin.post(`/enquiries/${enq.id}/convert`, { email: 'converted.one@example.in' });
  assert.equal(conv.status, 201);
  row = lastRow('welcome');
  assert.equal(row.to_email, 'converted.one@example.in');
  assert.ok(conv.data.temp_password);
  assert.ok(!row.body_text.includes(conv.data.temp_password) && !row.body_html.includes(conv.data.temp_password));
});

test('password_changed mail on change-password and admin reset', async () => {
  const st = await s.as('kabir.malhotra@example.in');
  const r = await st.post('/auth/change-password', { current_password: PASSWORD, new_password: 'Changed123x' });
  assert.equal(r.status, 200);
  const row = lastRow('password_changed');
  assert.equal(row.to_email, 'kabir.malhotra@example.in');
  assert.ok(!row.body_text.includes('Changed123x'));

  const admin = await s.as('admin@vidyora.local');
  const id = s.q.userId('saanvi.joshi@example.in');
  assert.equal((await admin.post(`/users/${id}/reset-password`, { new_password: 'AdminSet123' })).status, 200);
  const row2 = lastRow('password_changed');
  assert.equal(row2.to_email, 'saanvi.joshi@example.in');
  assert.match(row2.body_text, /administrator/);
  assert.ok(!row2.body_text.includes('AdminSet123'));
});

test('enquiry_received goes to contact_email only when set; no visitor phone/email; escaped', async () => {
  const pub = s.client();
  const n0 = rows('enquiry_received').length;
  assert.equal((await pub.post('/public/enquiries', { name: 'No Mail', phone: '+91 91234 56789', message: 'hi' })).status, 201);
  assert.equal(rows('enquiry_received').length, n0, 'no contact_email → no mail');

  assert.equal((await sa.put('/settings', { contact_email: 'office@vidyora.example' })).status, 200);
  const r = await pub.post('/public/enquiries', {
    name: 'Asha <img src=x onerror=alert(1)>', phone: '+91 91234 00000', email: 'asha.visitor@example.in',
    course_interest: 'NEET Complete', message: 'Need <script>alert(1)</script> help\nwith Biology', type: 'demo',
  });
  assert.equal(r.status, 201);
  const row = lastRow('enquiry_received');
  assert.equal(row.to_email, 'office@vidyora.example');
  assert.match(row.subject, /^Demo request: Asha/);
  for (const body of [row.body_text, row.body_html]) {
    assert.ok(!body.includes('91234 00000'), 'no phone');
    assert.ok(!body.includes('asha.visitor@example.in'), 'no visitor email');
    assert.ok(body.includes('NEET Complete'));
  }
  assert.ok(!row.body_html.includes('<script>') && !row.body_html.includes('<img'));
  assert.ok(row.body_html.includes('&lt;script&gt;'));
  assert.ok(row.body_text.includes('with Biology'));
});

test('outbox list: pagination, kind filter, row shape; detail 404; bad kind 400', async () => {
  const all = await sa.get('/email/outbox?limit=2');
  assert.equal(all.status, 200);
  assert.equal(all.data.length, 2);
  assert.equal(all.meta.limit, 2);
  assert.equal(all.meta.total, count());
  assert.deepEqual(Object.keys(all.data[0]).sort(), ['created_at', 'error', 'id', 'kind', 'sent_at', 'status', 'subject', 'to_email']);
  assert.ok(all.data[0].id > all.data[1].id, 'newest first');

  const w = await sa.get('/email/outbox?kind=welcome&limit=100');
  assert.ok(w.data.length >= 3);
  assert.ok(w.data.every((x) => x.kind === 'welcome'));
  assert.equal((await sa.get('/email/outbox?kind=bogus')).status, 400);
  assert.equal((await sa.get('/email/outbox/999999')).status, 404);
});

test('POST /email/test → 202, recorded, audited, rate-limited to 10/hour', async () => {
  const r = await sa.post('/email/test', { to: 'ops@example.in' });
  assert.equal(r.status, 202);
  assert.equal(r.data.status, 'outbox');
  assert.equal(r.data.mode, 'outbox');
  const row = s.q.one('SELECT * FROM email_outbox WHERE id = ?', r.data.id);
  assert.equal(row.kind, 'test');
  assert.equal(row.to_email, 'ops@example.in');
  assert.ok(s.q.one("SELECT 1 AS x FROM audit_logs WHERE action = 'email.test' AND entity_id = ?", r.data.id));
  assert.equal((await sa.post('/email/test', { to: 'not-an-email' })).status, 400);

  let last;
  for (let i = 0; i < 10; i += 1) last = await sa.post('/email/test', { to: 'ops@example.in' });
  assert.equal(last.status, 429);
  assert.equal(last.error.code, 'RATE_LIMITED');
});

test('scheduler purges outbox rows older than 30 days', async () => {
  s.q.run("INSERT INTO email_outbox (to_email, subject, kind, status, created_at) VALUES ('old@example.in', 'old', 'test', 'outbox', ?)",
    new Date(Date.now() - 31 * 86_400_000).toISOString());
  const { runSchedulerTick } = await import('../src/scheduler.js');
  assert.ok(runSchedulerTick().emails_purged >= 1);
  assert.equal(s.q.one("SELECT COUNT(*) AS n FROM email_outbox WHERE to_email = 'old@example.in'").n, 0);
  assert.ok(count() > 0, 'recent rows kept');
});
