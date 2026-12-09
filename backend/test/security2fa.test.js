// §35 account security: RFC 6238 vectors, 2FA enrollment, two-step login, recovery codes, replay, lockout,
// role policy, tracked sessions (incl. another device and live rooms), admin session/2FA management, RBAC and
// no secret leakage in responses, audit rows or logs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { startServer, Client, PASSWORD, iso, MIN } from './helpers.js';
import { hotp, totp, verifyTotp, base32Encode, base32Decode, timeStep } from '../src/modules/security/totp.js';

let s;
let sa; let admin; let teacher;
const logs = [];
let logger;
let truncateIp; let summarizeUserAgent; // imported after startServer (the module opens the DB)

before(async () => {
  // The per-IP 2FA limiter would trip across this file's deliberate failures (all from 127.0.0.1).
  s = await startServer({ env: { TWO_FACTOR_RATE_LIMIT: '1000', LOG_LEVEL: 'debug' } });
  ({ logger } = await import('../src/utils/logger.js'));
  ({ truncateIp, summarizeUserAgent } = await import('../src/modules/security/sessions.service.js'));
  logger.setSink((rec) => logs.push(JSON.stringify(rec)));
  [sa, admin, teacher] = await Promise.all(['superadmin@vidyora.local', 'admin@vidyora.local', 'teacher@vidyora.local'].map((e) => s.as(e)));
});
after(async () => { logger?.setSink(null); await s.close(); });

let n = 0;
async function newUser(role = 'student') {
  n += 1;
  const email = `sec${n}.${Date.now()}@example.in`;
  const r = await sa.post('/users', { name: `Security User ${n}`, email, phone: '9876500000', password: PASSWORD, role });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { id: r.data.id, email };
}

const codeAt = (secret, ms) => totp(base32Decode(secret), { time: ms });
/** A code for a step that has not been used yet (the next step after the last accepted one, within ±1). */
function freshCode(user) {
  const last = s.q.one('SELECT last_used_step FROM user_totp WHERE user_id = ?', user.id)?.last_used_step ?? 0;
  const now = timeStep();
  let step = Math.max(now - 1, last + 1);
  if (step > now + 1) { // every step of the window is used up (fast test): forget them — replay is tested explicitly
    s.q.run('UPDATE user_totp SET last_used_step = ? WHERE user_id = ?', now - 2, user.id);
    step = now - 1;
  }
  return hotp(base32Decode(user.secret), step);
}

/** Enrols a user in 2FA through the API; returns { client, secret, codes }. */
async function enrol(user, client) {
  const c = client || await s.as(user.email);
  const st = await c.post('/auth/2fa/setup', { password: PASSWORD });
  assert.equal(st.status, 200, JSON.stringify(st.body));
  user.secret = st.data.secret;
  const en = await c.post('/auth/2fa/enable', { code: codeAt(user.secret, Date.now()) });
  assert.equal(en.status, 200, JSON.stringify(en.body));
  user.codes = en.data.recovery_codes;
  return c;
}

async function passwordStep(email, password = PASSWORD, ua) {
  const c = new Client(s.base);
  const r = await c.post('/auth/login', { email, password }, ua ? { headers: { 'user-agent': ua } } : undefined);
  return { c, r };
}

// ---------------------------------------------------------------- TOTP primitives
test('RFC 6238 Appendix B test vectors (SHA1/SHA256/SHA512, 8 digits)', () => {
  const keys = {
    sha1: Buffer.from('12345678901234567890'),
    sha256: Buffer.from('12345678901234567890123456789012'),
    sha512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'),
  };
  const vectors = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [t, a, b, c] of vectors) {
    assert.equal(totp(keys.sha1, { time: t * 1000, digits: 8 }), a, `sha1 @${t}`);
    assert.equal(totp(keys.sha256, { time: t * 1000, digits: 8, algorithm: 'sha256' }), b, `sha256 @${t}`);
    assert.equal(totp(keys.sha512, { time: t * 1000, digits: 8, algorithm: 'sha512' }), c, `sha512 @${t}`);
  }
  // RFC 4226 Appendix D HOTP values (6 digits).
  const hk = Buffer.from('12345678901234567890');
  assert.deepEqual([0, 1, 2, 9].map((i) => hotp(hk, i)), ['755224', '287082', '359152', '520489']);
});

test('base32, verification window and replay guard', () => {
  const buf = crypto.randomBytes(20);
  assert.deepEqual(base32Decode(base32Encode(buf)), buf);
  assert.equal(base32Encode(Buffer.from('foobar')), 'MZXW6YTBOI'); // RFC 4648 §10 (unpadded)
  const key = Buffer.from('12345678901234567890');
  const t = 1_700_000_000_000;
  const step = timeStep(t);
  assert.equal(verifyTotp(key, totp(key, { time: t }), { time: t }), step);
  assert.equal(verifyTotp(key, totp(key, { time: t - 30_000 }), { time: t }), step - 1);
  assert.equal(verifyTotp(key, totp(key, { time: t + 30_000 }), { time: t }), step + 1);
  assert.equal(verifyTotp(key, totp(key, { time: t - 90_000 }), { time: t }), null, 'outside ±1 step');
  assert.equal(verifyTotp(key, totp(key, { time: t }), { time: t, afterStep: step }), null, 'already used step');
  for (const bad of ['', '12345', '1234567', 'abcdef', null, undefined]) assert.equal(verifyTotp(key, bad, { time: t }), null);
});

test('IP truncation and user-agent summary', () => {
  assert.equal(truncateIp('203.0.113.77'), '203.0.113.0/24');
  assert.equal(truncateIp('::ffff:198.51.100.9'), '198.51.100.0/24');
  assert.equal(truncateIp('2001:db8:abcd:12::1'), '2001:db8:abcd::/48');
  assert.equal(truncateIp('::1'), '0:0:0::/48');
  assert.equal(truncateIp('nonsense'), null);
  assert.equal(summarizeUserAgent('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'), 'Chrome on Android');
  assert.equal(summarizeUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1'), 'Safari on iOS');
  assert.equal(summarizeUserAgent('Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/133.0'), 'Firefox on Windows');
  assert.equal(summarizeUserAgent('<img src=x onerror=alert(1)>'), 'Browser');
  assert.equal(summarizeUserAgent(''), 'Unknown device');
});

// ---------------------------------------------------------------- enrollment
test('enrollment: setup needs the password, enable needs a valid code; secret encrypted and shown once', async () => {
  const u = await newUser();
  const c = await s.as(u.email);
  const other = await s.as(u.email); // a second device, signed out when 2FA is turned on
  assert.deepEqual((await c.get('/auth/2fa/status')).data, { enabled: false, enabled_at: null, pending_setup: false, required: false, recovery_codes_remaining: 0 });
  assert.equal((await c.post('/auth/2fa/enable', { code: '123456' })).status, 409, 'no setup yet');

  const wrong = await c.post('/auth/2fa/setup', { password: 'Wrong12345' });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.error.details[0].field, 'password');

  const st = await c.post('/auth/2fa/setup', { password: PASSWORD });
  assert.equal(st.status, 200);
  assert.match(st.data.secret, /^[A-Z2-7]{32}$/);
  assert.equal(st.data.digits, 6);
  assert.equal(st.data.period, 30);
  assert.equal(st.data.algorithm, 'SHA1');
  const uri = new URL(st.data.otpauth_uri);
  assert.equal(uri.protocol, 'otpauth:');
  assert.equal(uri.searchParams.get('secret'), st.data.secret);
  assert.equal(uri.searchParams.get('issuer'), 'VIDYORA');
  assert.ok(decodeURIComponent(uri.pathname).endsWith(`VIDYORA:${u.email}`));
  const row = s.q.one('SELECT * FROM user_totp WHERE user_id = ?', u.id);
  assert.ok(row.pending_secret_enc.startsWith('v1.') && !row.pending_secret_enc.includes(st.data.secret), 'encrypted at rest');
  assert.equal(row.secret_enc, null);
  assert.equal((await c.get('/auth/2fa/status')).data.pending_setup, true);

  const bad = await c.post('/auth/2fa/enable', { code: codeAt(st.data.secret, Date.now() - 5 * MIN) });
  assert.equal(bad.status, 400);
  assert.equal(bad.error.details[0].field, 'code');
  assert.equal((await c.post('/auth/2fa/enable', { code: 'abc' })).status, 400);

  const en = await c.post('/auth/2fa/enable', { code: codeAt(st.data.secret, Date.now()) });
  assert.equal(en.status, 200);
  assert.equal(en.data.enabled, true);
  assert.equal(en.data.recovery_codes.length, 10);
  assert.equal(new Set(en.data.recovery_codes).size, 10);
  for (const rc of en.data.recovery_codes) assert.match(rc, /^[a-z2-7]{5}-[a-z2-7]{5}$/);
  const stored = s.q.all('SELECT code_hash FROM user_recovery_codes WHERE user_id = ?', u.id);
  assert.equal(stored.length, 10);
  for (const r of stored) assert.match(r.code_hash, /^[0-9a-f]{64}$/);
  assert.ok(!stored.some((r) => en.data.recovery_codes.some((rc) => r.code_hash.includes(rc.replace('-', '')))));

  const status = await c.get('/auth/2fa/status');
  assert.equal(status.data.enabled, true);
  assert.equal(status.data.recovery_codes_remaining, 10);
  assert.ok(!JSON.stringify(status.body).includes(st.data.secret));
  assert.equal((await c.get('/auth/me')).data.two_factor_enabled, true);
  assert.equal((await c.post('/auth/2fa/setup', { password: PASSWORD })).status, 409, 'already enabled: the secret is never shown again');
  assert.equal((await c.get('/auth/me')).status, 200, 'this session stays');
  assert.equal((await other.get('/auth/me')).status, 401, 'other sessions are signed out when 2FA is turned on');
  const acts = s.q.all("SELECT action, meta FROM audit_logs WHERE user_id = ? AND action LIKE '2fa.%'", u.id).map((r) => r.action);
  assert.ok(acts.includes('2fa.setup') && acts.includes('2fa.enable'));
});

// ---------------------------------------------------------------- two-step login
test('login becomes two-step: challenge cookie, no session until a valid code; replay and challenge reuse rejected', async () => {
  const u = await newUser();
  await enrol(u);

  const { c, r } = await passwordStep(u.email);
  assert.equal(r.status, 200);
  assert.equal(r.data.two_factor_required, true);
  assert.deepEqual(r.data.methods, ['totp', 'recovery_code']);
  assert.equal(r.data.user, undefined);
  assert.equal(c.cookie, null, 'no vid_token before the second step');
  const setCookie = r.headers.getSetCookie().find((x) => x.startsWith('vid_2fa='));
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\/api\/v1\/auth\/2fa/i);
  const exp = Date.parse(/Expires=([^;]+)/i.exec(setCookie)[1]);
  assert.ok(Math.abs(exp - (Date.now() + 5 * MIN)) < 10_000, 'challenge lives 5 minutes');
  assert.equal((await c.get('/auth/me')).status, 401);
  // The challenge cookie is not a session cookie.
  const forged = new Client(s.base);
  forged.cookie = `vid_token=${c.challenge.split('=')[1]}`;
  assert.equal((await forged.get('/auth/me')).status, 401);

  const wrong = await c.post('/auth/2fa/verify', { code: '000000' === codeAt(u.secret, Date.now()) ? '111111' : '000000' });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.error.code, 'VALIDATION_ERROR');
  assert.equal((await c.post('/auth/2fa/verify', {})).status, 400, 'code or recovery_code required');
  assert.equal((await c.post('/auth/2fa/verify', { code: '123456', recovery_code: 'abcde-fghij' })).status, 400, 'not both');

  const challengeCookie = c.challenge;
  const code = freshCode(u);
  const ok = await c.post('/auth/2fa/verify', { code });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.data.user.email, u.email);
  assert.equal(ok.data.used_recovery_code, false);
  assert.ok(c.cookie, 'session cookie issued');
  assert.equal(c.challenge, null, 'challenge cookie cleared');
  assert.equal((await c.get('/auth/me')).status, 200);
  const sess = (await c.get('/auth/sessions')).data.find((x) => x.current);
  assert.equal(sess.auth_method, 'password+totp');

  // The used challenge cannot be replayed (even with another valid code).
  const reuse = new Client(s.base);
  reuse.challenge = challengeCookie;
  assert.equal((await reuse.post('/auth/2fa/verify', { code: '123456' })).status, 401);
  // The same TOTP code is rejected on a new challenge (replay within its time step).
  const again = await passwordStep(u.email);
  const replay = await again.c.post('/auth/2fa/verify', { code });
  assert.equal(replay.status, 400);
  assert.match(replay.error.message, /already used/);
  // No challenge at all / garbage / expired challenge → 401.
  assert.equal((await s.client().post('/auth/2fa/verify', { code: '123456' })).status, 401);
  const g = new Client(s.base);
  g.challenge = 'vid_2fa=garbage';
  assert.equal((await g.post('/auth/2fa/verify', { code: '123456' })).status, 401);
  const late = await passwordStep(u.email);
  s.q.run('UPDATE twofa_challenges SET expires_at = ? WHERE user_id = ? AND used_at IS NULL', iso(-MIN), u.id);
  assert.equal((await late.c.post('/auth/2fa/verify', { code: '123456' })).status, 401);
  // A password change (token_version bump) voids outstanding challenges.
  const pending = await passwordStep(u.email);
  s.q.run('UPDATE users SET token_version = token_version + 1 WHERE id = ?', u.id);
  assert.equal((await pending.c.post('/auth/2fa/verify', { code: '123456' })).status, 401);

  const acts = s.q.all('SELECT action, meta FROM audit_logs WHERE user_id = ?', u.id);
  assert.ok(acts.some((a) => a.action === 'login.2fa_challenge'));
  assert.ok(acts.some((a) => a.action === 'login' && JSON.parse(a.meta).mfa === 'totp'));
  assert.ok(acts.some((a) => a.action === '2fa.verify.failed' && JSON.parse(a.meta).kind === 'replay'));
});

test('a challenge allows at most 5 attempts; wrong password never reaches the challenge', async () => {
  const u = await newUser();
  await enrol(u);
  const bad = await passwordStep(u.email, 'Wrong12345');
  assert.equal(bad.r.status, 401);
  assert.equal(bad.c.challenge, null);
  const { c } = await passwordStep(u.email);
  for (let i = 0; i < 4; i++) assert.equal((await c.post('/auth/2fa/verify', { recovery_code: `zzzzz-zzzz${i}` })).status, 400);
  s.q.run('UPDATE user_totp SET failed_count = 0, failed_window_start = NULL WHERE user_id = ?', u.id); // isolate the per-challenge cap
  assert.equal((await c.post('/auth/2fa/verify', { recovery_code: 'zzzzz-zzzzz' })).status, 400);
  assert.equal((await c.post('/auth/2fa/verify', { code: freshCode(u) })).status, 401, 'challenge exhausted');
});

test('recovery codes: single use, case/dash-insensitive, count down; regenerate voids the old set', async () => {
  const u = await newUser();
  await enrol(u);
  const [first, second] = u.codes;
  const { c } = await passwordStep(u.email);
  const r = await c.post('/auth/2fa/verify', { recovery_code: first.toUpperCase().replace('-', ' ') });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.data.used_recovery_code, true);
  assert.equal(r.data.recovery_codes_remaining, 9);
  assert.equal((await c.get('/auth/sessions')).data.find((x) => x.current).auth_method, 'password+recovery');

  const again = await passwordStep(u.email);
  const reused = await again.c.post('/auth/2fa/verify', { recovery_code: first });
  assert.equal(reused.status, 400);
  assert.equal(reused.error.details[0].field, 'recovery_code');
  assert.equal((await again.c.post('/auth/2fa/verify', { recovery_code: second })).status, 200);
  assert.ok(s.q.all("SELECT 1 FROM audit_logs WHERE user_id = ? AND action = '2fa.recovery_code.used'", u.id).length === 2);

  // Regenerate: password + current code; old codes stop working.
  assert.equal((await c.post('/auth/2fa/recovery-codes', { password: PASSWORD })).status, 400, 'code required');
  assert.equal((await c.post('/auth/2fa/recovery-codes', { password: 'Wrong12345', code: freshCode(u) })).status, 400);
  const regen = await c.post('/auth/2fa/recovery-codes', { password: PASSWORD, code: freshCode(u) });
  assert.equal(regen.status, 200, JSON.stringify(regen.body));
  assert.equal(regen.data.recovery_codes.length, 10);
  assert.equal((await c.get('/auth/2fa/status')).data.recovery_codes_remaining, 10);
  const third = await passwordStep(u.email);
  assert.equal((await third.c.post('/auth/2fa/verify', { recovery_code: u.codes[2] })).status, 400, 'old set is void');
  assert.equal((await third.c.post('/auth/2fa/verify', { recovery_code: regen.data.recovery_codes[0] })).status, 200);
});

test('lockout: 5 wrong codes in 15 min lock 2FA (429 even with the right code); audited', async () => {
  const u = await newUser();
  await enrol(u);
  let last;
  for (let i = 0; i < 5; i++) {
    const { c } = await passwordStep(u.email);
    last = await c.post('/auth/2fa/verify', { recovery_code: `wrong-code${i}` });
  }
  assert.equal(last.status, 429);
  assert.equal(last.error.code, 'RATE_LIMITED');
  const { c } = await passwordStep(u.email);
  const blocked = await c.post('/auth/2fa/verify', { code: freshCode(u) });
  assert.equal(blocked.status, 429, 'locked even with a right code');
  const acts = s.q.all('SELECT action FROM audit_logs WHERE user_id = ?', u.id).map((r) => r.action);
  assert.ok(acts.includes('2fa.locked') && acts.includes('2fa.blocked'));
  // Signed-in 2FA operations are locked as well.
  s.q.run('UPDATE user_totp SET locked_until = NULL WHERE user_id = ?', u.id);
  const ok = await c.post('/auth/2fa/verify', { code: freshCode(u) });
  assert.equal(ok.status, 200);
  s.q.run('UPDATE user_totp SET locked_until = ? WHERE user_id = ?', iso(10 * MIN), u.id);
  assert.equal((await c.post('/auth/2fa/disable', { password: PASSWORD, code: freshCode(u) })).status, 429);
  assert.match(s.q.one('SELECT locked_until FROM user_totp WHERE user_id = ?', u.id).locked_until, /Z$/);
});

test('disable needs password + code (or a recovery code); then login is single-step again', async () => {
  const u = await newUser();
  const c = await enrol(u);
  assert.equal((await c.post('/auth/2fa/disable', { password: PASSWORD })).status, 400);
  assert.equal((await c.post('/auth/2fa/disable', { password: 'Wrong12345', code: freshCode(u) })).status, 400);
  assert.equal((await c.post('/auth/2fa/disable', { password: PASSWORD, recovery_code: 'aaaaa-bbbbb' })).status, 400);
  const off = await c.post('/auth/2fa/disable', { password: PASSWORD, recovery_code: u.codes[0] });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(off.data.enabled, false);
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id = ?', u.id).n, 0);
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM user_totp WHERE user_id = ?', u.id).n, 0);
  assert.equal((await c.post('/auth/2fa/disable', { password: PASSWORD, code: '123456' })).status, 409);
  const { r } = await passwordStep(u.email);
  assert.ok(r.data.user, 'single-step login');
  assert.ok(s.q.one("SELECT 1 FROM audit_logs WHERE user_id = ? AND action = '2fa.disable'", u.id));
});

// ---------------------------------------------------------------- policy
test('policy require_2fa_roles: forced enrollment (403 TWO_FACTOR_REQUIRED) except me/logout/enrollment; RBAC on the setting', async () => {
  assert.equal((await admin.get('/settings/security')).status, 403, 'settings.manage needed');
  assert.equal((await teacher.put('/settings/security', { require_2fa_roles: [] })).status, 403);
  const g = await sa.get('/settings/security');
  assert.deepEqual(g.data.require_2fa_roles, []);
  assert.ok(g.data.roles.some((r) => r.key === 'teacher'));
  assert.equal((await sa.put('/settings/security', { require_2fa_roles: ['wizard'] })).status, 400);
  assert.equal((await sa.put('/settings/security', { require_2fa_roles: 'teacher' })).status, 400);
  // Admin (users.update but no settings.manage) cannot change it either.
  assert.equal((await admin.put('/settings/security', { require_2fa_roles: [] })).status, 403);

  const t = await newUser('teacher');
  const put = await sa.put('/settings/security', { require_2fa_roles: ['teacher', 'teacher'] });
  assert.equal(put.status, 200);
  assert.deepEqual(put.data.require_2fa_roles, ['teacher']);
  assert.ok(s.q.one("SELECT 1 FROM audit_logs WHERE action = 'settings.security.update'"));
  try {
    const { c, r } = await passwordStep(t.email);
    assert.equal(r.data.two_factor_setup_required, true);
    const me = await c.get('/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.data.two_factor_required, true);
    assert.equal(me.data.two_factor_setup_required, true);
    for (const [m, p] of [['get', '/classes'], ['get', '/auth/sessions'], ['get', '/notifications'], ['patch', '/auth/me']]) {
      const x = await c[m](p, m === 'patch' ? { name: 'X Name' } : undefined);
      assert.equal(x.status, 403, `${m} ${p}`);
      assert.equal(x.error.code, 'TWO_FACTOR_REQUIRED');
    }
    assert.equal((await c.get('/auth/2fa/status')).data.required, true);
    // The live WebSocket upgrade is refused too.
    const ws = new WebSocket(`${s.origin.replace(/^http/, 'ws')}/api/v1/live/ws?class_id=1`, { headers: { origin: s.origin, cookie: c.cookie } });
    const status = await new Promise((resolve) => { ws.on('unexpected-response', (q, res) => { resolve(res.statusCode); res.resume(); }); ws.on('open', () => resolve(101)); ws.on('error', () => {}); });
    assert.equal(status, 401);

    await enrol(t, c);
    assert.equal((await c.get('/classes')).status, 200, 'enrolled → unlocked');
    assert.equal((await c.get('/auth/me')).data.two_factor_setup_required, false);
    // A student is unaffected.
    const st = await newUser();
    assert.equal((await (await s.as(st.email)).get('/student/dashboard')).status, 200);
    // logout works while blocked
    const t2 = await newUser('teacher');
    const { c: c2 } = await passwordStep(t2.email);
    assert.equal((await c2.post('/auth/logout', {})).status, 200);
    assert.equal(s.q.one("SELECT COUNT(*) AS n FROM audit_logs WHERE user_id = ? AND action = 'logout'", t2.id).n, 1);
  } finally {
    assert.equal((await sa.put('/settings/security', { require_2fa_roles: [] })).status, 200);
  }
});

// ---------------------------------------------------------------- sessions
test('sessions: list own, revoke another device, revoke others, revoke current; foreign ids 404', async () => {
  const u = await newUser();
  const ua = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36 <script>';
  const { c: phone } = await passwordStep(u.email, PASSWORD, ua);
  const laptop = await s.as(u.email);
  const tablet = await s.as(u.email);
  const list = await laptop.get('/auth/sessions');
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 3);
  assert.equal(list.data.filter((x) => x.current).length, 1);
  const ph = list.data.find((x) => x.user_agent === 'Chrome on Android');
  assert.ok(ph, 'UA summary stored');
  assert.ok(!JSON.stringify(list.body).includes('<script>'), 'raw UA never stored/returned');
  for (const x of list.data) {
    assert.deepEqual(Object.keys(x).sort(), ['auth_method', 'created_at', 'current', 'expires_at', 'id', 'ip', 'last_seen_at', 'user_agent']);
    assert.equal(x.ip, '127.0.0.0/24');
  }
  const raw = s.q.one('SELECT ip, user_agent FROM sessions WHERE id = ?', ph.id);
  assert.equal(raw.ip, '127.0.0.0/24');

  // Revoke the phone from the laptop → the phone is signed out at once.
  const rv = await laptop.del(`/auth/sessions/${ph.id}`);
  assert.equal(rv.status, 200);
  assert.deepEqual(rv.data, { id: ph.id, revoked: true, current: false });
  assert.equal((await phone.get('/auth/me')).status, 401);
  assert.equal((await laptop.del(`/auth/sessions/${ph.id}`)).status, 404, 'already revoked');
  assert.equal((await laptop.get('/auth/sessions')).data.length, 2);

  // Someone else's session id → 404.
  const other = await newUser();
  const oc = await s.as(other.email);
  const oid = (await oc.get('/auth/sessions')).data[0].id;
  assert.equal((await laptop.del(`/auth/sessions/${oid}`)).status, 404);
  assert.equal((await laptop.del('/auth/sessions/abc')).status, 400);
  assert.equal((await oc.get('/auth/me')).status, 200);

  // revoke-others keeps the current one.
  const ro = await tablet.post('/auth/sessions/revoke-others', {});
  assert.equal(ro.data.revoked, 1);
  assert.equal((await laptop.get('/auth/me')).status, 401);
  assert.equal((await tablet.get('/auth/me')).status, 200);
  // Revoking the current session signs this device out (cookie cleared).
  const cur = (await tablet.get('/auth/sessions')).data[0];
  const self = await tablet.del(`/auth/sessions/${cur.id}`);
  assert.equal(self.data.current, true);
  assert.equal(tablet.cookie, null);
  const acts = s.q.all('SELECT action FROM audit_logs WHERE user_id = ?', u.id).map((r) => r.action);
  assert.ok(acts.includes('session.revoke') && acts.includes('session.revoke_others'));
});

test('sessions keep token_version semantics: change-password keeps this session only; logout ends all; tokens without sid are rejected', async () => {
  const u = await newUser();
  const a = await s.as(u.email);
  const b = await s.as(u.email);
  const before = (await a.get('/auth/sessions')).data.find((x) => x.current).id;
  assert.equal((await a.post('/auth/change-password', { current_password: PASSWORD, new_password: 'Changed123' })).status, 200);
  assert.equal((await b.get('/auth/me')).status, 401);
  const after2 = await a.get('/auth/sessions');
  assert.equal(after2.data.length, 1, 'the other device is no longer listed');
  assert.equal(after2.data[0].id, before, 'same session row kept');
  // Legacy JWT (no sid) and a sid of another user are rejected.
  const tv = s.q.one('SELECT token_version FROM users WHERE id = ?', u.id).token_version;
  const secret = process.env.JWT_SECRET;
  const legacy = new Client(s.base);
  legacy.cookie = `vid_token=${jwt.sign({ sub: u.id, role: 'student', tv }, secret, { expiresIn: '1h' })}`;
  assert.equal((await legacy.get('/auth/me')).status, 401);
  const foreignSid = s.q.one('SELECT id FROM sessions WHERE user_id <> ? ORDER BY id LIMIT 1', u.id).id;
  legacy.cookie = `vid_token=${jwt.sign({ sub: u.id, role: 'student', tv, sid: foreignSid }, secret, { expiresIn: '1h' })}`;
  assert.equal((await legacy.get('/auth/me')).status, 401);
  // Expired session row → 401 even with a valid JWT.
  const c = await s.as(u.email, 'Changed123');
  const sid = (await c.get('/auth/sessions')).data.find((x) => x.current).id;
  s.q.run('UPDATE sessions SET expires_at = ? WHERE id = ?', iso(-MIN), sid);
  assert.equal((await c.get('/auth/me')).status, 401);
  // logout = every device.
  const d1 = await s.as(u.email, 'Changed123');
  const d2 = await s.as(u.email, 'Changed123');
  assert.equal((await d1.post('/auth/logout', {})).status, 200);
  assert.equal((await d2.get('/auth/me')).status, 401);
  const fresh = await s.as(u.email, 'Changed123');
  assert.equal((await fresh.get('/auth/sessions')).data.length, 1, 'only the new session is active');
});

test('last_seen_at is refreshed at most once a minute', async () => {
  const u = await newUser();
  const c = await s.as(u.email);
  const sid = (await c.get('/auth/sessions')).data[0].id;
  const recent = iso(-30_000);
  s.q.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', recent, sid);
  await c.get('/auth/me');
  assert.equal(s.q.one('SELECT last_seen_at FROM sessions WHERE id = ?', sid).last_seen_at, recent, 'not refreshed within 60 s');
  const old = iso(-5 * MIN);
  s.q.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', old, sid);
  await c.get('/auth/me');
  assert.ok(Date.parse(s.q.one('SELECT last_seen_at FROM sessions WHERE id = ?', sid).last_seen_at) > Date.parse(old) + 4 * MIN);
});

// ---------------------------------------------------------------- admin
test('admin: list / revoke a user\'s sessions (users.update; admin targets need super admin); RBAC', async () => {
  const u = await newUser();
  const dev = await s.as(u.email);
  const list = await admin.get(`/users/${u.id}/sessions`);
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].current, false);
  assert.equal((await teacher.get(`/users/${u.id}/sessions`)).status, 403);
  assert.equal((await dev.get(`/users/${u.id}/sessions`)).status, 403);
  assert.equal((await s.client().get(`/users/${u.id}/sessions`)).status, 401);
  assert.equal((await admin.get('/users/999999/sessions')).status, 404);
  const saId = s.q.userId('superadmin@vidyora.local');
  assert.equal((await admin.get(`/users/${saId}/sessions`)).status, 403, 'admin cannot manage a super admin');
  assert.equal((await sa.get(`/users/${saId}/sessions`)).status, 200);

  // Revoke one (foreign session id → 404), then revoke-all.
  const otherSid = s.q.one('SELECT id FROM sessions WHERE user_id <> ? ORDER BY id DESC LIMIT 1', u.id).id;
  assert.equal((await admin.del(`/users/${u.id}/sessions/${otherSid}`)).status, 404);
  assert.equal((await admin.del(`/users/${u.id}/sessions/${list.data[0].id}`)).status, 200);
  assert.equal((await dev.get('/auth/me')).status, 401);
  const d2 = await s.as(u.email);
  const d3 = await s.as(u.email);
  assert.equal((await teacher.post(`/users/${u.id}/sessions/revoke-all`, {})).status, 403);
  const all = await admin.post(`/users/${u.id}/sessions/revoke-all`, {});
  assert.equal(all.data.revoked, 2);
  assert.equal((await d2.get('/auth/me')).status, 401);
  assert.equal((await d3.get('/auth/me')).status, 401);
  const acts = s.q.all("SELECT action FROM audit_logs WHERE entity = 'user' AND entity_id = ?", u.id).map((r) => r.action);
  assert.ok(acts.includes('user.session.revoke') && acts.includes('user.sessions.revoke_all'));
});

test('admin reset 2FA: super admin only, audited, ends the user\'s sessions; 409 when off; not for oneself', async () => {
  const u = await newUser();
  const c = await enrol(u);
  assert.equal((await admin.post(`/users/${u.id}/2fa/reset`, {})).status, 403, 'admin is not enough');
  assert.equal((await teacher.post(`/users/${u.id}/2fa/reset`, {})).status, 403);
  const listed = await admin.get('/users', { });
  assert.equal(listed.status, 200);
  const row = (await admin.get(`/users?search=${encodeURIComponent(u.email)}`)).data[0];
  assert.equal(row.two_factor_enabled, true);
  assert.equal((await admin.get(`/users/${u.id}`)).data.two_factor_enabled, true);
  const r = await sa.post(`/users/${u.id}/2fa/reset`, {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { id: u.id, two_factor_enabled: false });
  assert.equal((await c.get('/auth/me')).status, 401, 'sessions ended');
  assert.equal((await sa.post(`/users/${u.id}/2fa/reset`, {})).status, 409);
  assert.equal((await sa.post('/users/999999/2fa/reset', {})).status, 404);
  assert.equal((await sa.post(`/users/${s.q.userId('superadmin@vidyora.local')}/2fa/reset`, {})).status, 403, 'not for oneself');
  assert.ok(s.q.one("SELECT 1 FROM audit_logs WHERE action = 'user.2fa.reset' AND entity_id = ?", u.id));
  const { r: login } = await passwordStep(u.email);
  assert.ok(login.data.user, 'password-only login again');
});

// ---------------------------------------------------------------- live rooms
test('live room: a revoked session is dropped by revalidatePeers (4001 SESSION_ENDED)', async () => {
  const { revalidatePeers } = await import('../src/modules/live/live.ws.js');
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const cls = await teacher.post('/classes', { batch_id: neet, title: 'Live: sessions', starts_at: iso(5 * MIN), duration_min: 60 });
  assert.equal(cls.status, 201, JSON.stringify(cls.body));
  const host = await s.as('teacher@vidyora.local');
  const ws = new WebSocket(`${s.origin.replace(/^http/, 'ws')}/api/v1/live/ws?class_id=${cls.data.id}`, { headers: { origin: s.origin, cookie: host.cookie } });
  const msgs = [];
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  for (let i = 0; i < 50 && !msgs.some((m) => m.type === 'welcome'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(revalidatePeers(cls.data.id), 0, 'live session stays');
  const sid = (await host.get('/auth/sessions')).data.find((x) => x.current).id;
  assert.equal((await teacher.del(`/auth/sessions/${sid}`)).status, 200);
  assert.equal(revalidatePeers(cls.data.id), 1);
  assert.equal(await closed, 4001);
  assert.ok(msgs.some((m) => m.type === 'error' && m.code === 'SESSION_ENDED'));
});

// ---------------------------------------------------------------- leakage
test('no secret, code or token leaks into audit rows or logs', async () => {
  const u = await newUser();
  const c = await enrol(u);
  const { c: d } = await passwordStep(u.email);
  await d.post('/auth/2fa/verify', { recovery_code: u.codes[3] });
  await c.post('/auth/2fa/verify', { code: '999999' });
  const metas = s.q.all('SELECT meta FROM audit_logs WHERE user_id = ? OR entity_id = ?', u.id, u.id).map((r) => r.meta || '').join('\n');
  const logText = logs.join('\n');
  const needles = [u.secret, ...u.codes, u.codes[3].replace('-', '')];
  for (const x of needles) {
    assert.ok(!metas.includes(x), 'audit meta must not contain secrets/codes');
    assert.ok(!logText.includes(x), 'logs must not contain secrets/codes');
  }
  assert.ok(!/otpauth:/.test(metas + logText));
  assert.ok(logs.length > 0, 'logs were captured');
  // Responses other than setup/enable/regenerate never include the secret.
  for (const p of ['/auth/me', '/auth/2fa/status', '/auth/sessions']) assert.ok(!(await d.get(p)).text.includes(u.secret));
  assert.ok(!(await sa.get(`/users/${u.id}`)).text.includes(u.secret));
  assert.ok(!(await sa.get(`/users/${u.id}`)).text.includes('secret_enc'));
});
