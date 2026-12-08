// v5 §28.1/§28.2 in NODE_ENV=production (in-process, SEED_DEMO=1 so there are accounts to sign in with):
// password_reset bodies are neither stored nor returned, other mails keep their body, links use PUBLIC_ORIGIN,
// and the demo-password boot check fires until every demo password is gone.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

let s;
let sa;

before(async () => {
  s = await startServer({
    env: {
      NODE_ENV: 'production', SEED_DEMO: '1', ALLOW_DEMO_ACCOUNTS: '0', DEV_RESET_LINKS: '1',
      APP_ENCRYPTION_KEY: 'a'.repeat(16) + 'b'.repeat(16) + 'c'.repeat(16) + 'd'.repeat(16),
      PUBLIC_ORIGIN: 'https://vidyora.example',
    },
  });
  sa = await s.as('superadmin@vidyora.local');
});
after(() => s.close());

test('production: password_reset body is redacted in the API and never stored', async () => {
  const r = await s.client().post('/auth/forgot-password', { email: 'student@vidyora.local' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { sent: true }, 'no dev_reset_url in production even with DEV_RESET_LINKS=1');
  const row = s.q.one("SELECT * FROM email_outbox WHERE kind = 'password_reset' ORDER BY id DESC LIMIT 1");
  assert.equal(row.to_email, 'student@vidyora.local');
  assert.equal(row.body_text, null);
  assert.equal(row.body_html, null);

  const d = await sa.get(`/email/outbox/${row.id}`);
  assert.equal(d.status, 200);
  assert.equal(d.data.redacted, true);
  assert.equal(d.data.body_text, null);
  assert.equal(d.data.body_html, null);
  assert.ok(!d.text.includes('token='));
});

test('production: other mails keep their body; links use PUBLIC_ORIGIN, not the Host header', async () => {
  const admin = await s.as('admin@vidyora.local');
  const u = await admin.post('/users', { name: 'Prod Teacher', email: 'prod.t@example.org', phone: '+91 90000 77777', password: 'ProdPass123', role: 'teacher' }, { headers: { host: 'evil.example' } });
  assert.equal(u.status, 201);
  const row = s.q.one("SELECT * FROM email_outbox WHERE kind = 'welcome' ORDER BY id DESC LIMIT 1");
  const d = await sa.get(`/email/outbox/${row.id}`);
  assert.equal(d.data.redacted, false);
  assert.ok(d.data.body_text.includes('https://vidyora.example/portal/login.html'));
  assert.ok(!d.data.body_text.includes('evil.example'));
});

test('production boot check: refuses while demo passwords exist, passes once they are changed', async () => {
  const { assertNoDemoAccounts, findDemoPasswordAccounts } = await import('../src/utils/bootstrap.js');
  const found = findDemoPasswordAccounts();
  assert.ok(found.includes('superadmin@vidyora.local'));
  assert.throws(() => assertNoDemoAccounts(), /demo password[\s\S]*ALLOW_DEMO_ACCOUNTS=1/);

  const { hashPassword } = await import('../src/modules/auth/auth.service.js');
  s.q.run('UPDATE users SET password_hash = ?', hashPassword('Real-Prod-Pass-1'));
  assert.deepEqual(findDemoPasswordAccounts(), []);
  assert.doesNotThrow(() => assertNoDemoAccounts());
});
