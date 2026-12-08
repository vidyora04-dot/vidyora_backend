// v5 §28.1 email in SMTP mode against a tiny local SMTP server (node:net): status hides credentials, mails are
// delivered (status sent), delivery failures are recorded without breaking the request and without the password.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { startServer } from './helpers.js';

const SMTP_PASS = 'smtp-Pa55-very-secret-value';
const SMTP_USER = 'mailer-user@vidyora.example';

// ---------- mock SMTP server (EHLO, AUTH PLAIN, MAIL, RCPT, DATA, QUIT) ----------
const mock = { messages: [], auths: [], rejectRcpt: null };
const smtp = net.createServer((sock) => {
  let buf = '';
  let inData = false;
  let data = '';
  let msg = null;
  let authPending = false;
  const reply = (l) => sock.write(`${l}\r\n`);
  reply('220 mock.smtp ESMTP ready');
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (inData) {
        if (line === '.') {
          inData = false;
          msg.data = data;
          mock.messages.push(msg);
          reply('250 2.0.0 queued');
        } else data += `${line.startsWith('..') ? line.slice(1) : line}\r\n`;
        continue;
      }
      if (authPending) {
        authPending = false;
        mock.auths.push(Buffer.from(line, 'base64').toString('utf8'));
        reply('235 2.7.0 Authentication successful');
        continue;
      }
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250-mock.smtp\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n');
      else if (cmd === 'AUTH') {
        const parts = line.split(' ');
        if (parts[2]) { mock.auths.push(Buffer.from(parts[2], 'base64').toString('utf8')); reply('235 2.7.0 Authentication successful'); } else { authPending = true; reply('334 '); }
      } else if (cmd === 'MAIL') { msg = { from: line, to: [] }; reply('250 OK'); }
      else if (cmd === 'RCPT') {
        if (mock.rejectRcpt && line.includes(mock.rejectRcpt)) reply('550 5.1.1 Mailbox unavailable');
        else { msg.to.push(line); reply('250 OK'); }
      } else if (cmd === 'DATA') { inData = true; data = ''; reply('354 End data with <CR><LF>.<CR><LF>'); }
      else if (cmd === 'QUIT') { reply('221 Bye'); sock.end(); }
      else if (cmd === 'RSET' || cmd === 'NOOP') reply('250 OK');
      else reply('502 Command not implemented');
    }
  });
  sock.on('error', () => {});
});

let s;
let sa;
let mailer;
const waitMail = async () => { await mailer.flushMail(); };

before(async () => {
  smtp.listen(0, '127.0.0.1');
  await once(smtp, 'listening');
  s = await startServer({
    env: {
      SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.address().port), SMTP_SECURE: '0',
      SMTP_USER, SMTP_PASS, MAIL_FROM: 'VIDYORA <no-reply@vidyora.example>',
    },
  });
  mailer = await import('../src/utils/mailer.js');
  sa = await s.as('superadmin@vidyora.local');
});
after(async () => {
  await s.close();
  smtp.close();
});

test('status: smtp mode shows host + from but never the user or password', async () => {
  const r = await sa.get('/email/status');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { mode: 'smtp', from: 'VIDYORA <no-reply@vidyora.example>', host: '127.0.0.1' });
  assert.ok(!r.text.includes(SMTP_PASS));
  assert.ok(!r.text.includes(SMTP_USER));
});

test('test mail is delivered over SMTP (AUTH PLAIN) and marked sent', async () => {
  const r = await sa.post('/email/test', { to: 'ops@example.in' });
  assert.equal(r.status, 202);
  assert.equal(r.data.mode, 'smtp');
  await waitMail();
  const row = s.q.one('SELECT * FROM email_outbox WHERE id = ?', r.data.id);
  assert.equal(row.status, 'sent');
  assert.ok(row.sent_at);
  assert.equal(row.error, null);
  const m = mock.messages.at(-1);
  assert.ok(m.to.some((t) => t.includes('ops@example.in')));
  assert.match(m.data, /Subject: VIDYORA test email/);
  assert.ok(mock.auths.at(-1).includes(SMTP_USER) && mock.auths.at(-1).includes(SMTP_PASS), 'credentials sent to the SMTP server');

  const list = await sa.get('/email/outbox?kind=test');
  assert.ok(!list.text.includes(SMTP_PASS));
});

test('forgot-password mail is sent with the reset link (request not delayed by failures)', async () => {
  const n = mock.messages.length;
  const r = await s.client().post('/auth/forgot-password', { email: 'meera.pillai@example.in' });
  assert.deepEqual(r.data, { sent: true });
  await waitMail();
  assert.equal(mock.messages.length, n + 1);
  const raw = mock.messages.at(-1).data.replace(/=\r\n/g, '');
  assert.match(raw, /reset-password\.html\?token=3D|reset-password\.html\?token=/);
  const row = s.q.one("SELECT * FROM email_outbox WHERE kind = 'password_reset' ORDER BY id DESC LIMIT 1");
  assert.equal(row.status, 'sent');
});

test('delivery failure is recorded as failed (no password in the error) and the request still succeeds', async () => {
  mock.rejectRcpt = 'bounce@example.in';
  const r = await sa.post('/email/test', { to: 'bounce@example.in' });
  assert.equal(r.status, 202);
  await waitMail();
  const row = s.q.one('SELECT * FROM email_outbox WHERE id = ?', r.data.id);
  assert.equal(row.status, 'failed');
  assert.ok(row.error && row.error.length > 0);
  assert.ok(!row.error.includes(SMTP_PASS));
  const d = await sa.get(`/email/outbox/${row.id}`);
  assert.equal(d.data.status, 'failed');
  assert.ok(!d.text.includes(SMTP_PASS));
  mock.rejectRcpt = null;
});
