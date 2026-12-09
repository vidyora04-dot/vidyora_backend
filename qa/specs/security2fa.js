// §35 Account security: TOTP two-step verification, recovery codes, tracked sessions, admin tools, role policy.
//  · a fresh student enables 2FA from Profile → Security (QR svg, setup key, wrong code inline, recovery codes)
//  · sign-in second step with a TOTP code (wrong code inline first), then with a recovery code (codes-left notice)
//  · Profile sessions list: "This device", revoke another device, sign out all others, revoke this device → login
//  · admin users page: 2FA badge, Sessions modal (revoke one / sign out everywhere), super admin "Reset 2FA"
//  · policy: Settings → Security requires 2FA for teachers → a teacher lands on security-setup.html, enrols and
//    reaches the teacher dashboard; an already signed-in teacher is redirected there too (api.js / requireAuth)
// TOTP is computed here with node:crypto (RFC 6238: HMAC-SHA1, 6 digits, 30 s). Replay protection (§35.1) means a
// step can be used once per user, so codes are taken for max(now, last used + 1) — at most now + 1 (accepted ±1).
import crypto from 'node:crypto';
import { assert, eq, includes, noErrors, waitText, sleep, settled, tap, confirmModal, waitToast, waitModalClosed, PASSWORD, USERS, EXPECTED_HTTP } from '../lib/harness.js';

const STEP = 30;
const pathOf = (page) => { const u = new URL(page.url()); return u.pathname + u.search; };

function base32Decode(s) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(s).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0; let value = 0; const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error(`bad base32 char ${ch}`);
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpAt(secret, step) {
  const key = base32Decode(secret);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const off = h[h.length - 1] & 0xf;
  const n = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(n % 1e6).padStart(6, '0');
}
const nowStep = () => Math.floor(Date.now() / 1000 / STEP);

/** Per-user TOTP source honouring replay protection: every code is for a step later than the last one used. */
function totpUser(secret) {
  let last = -1;
  return {
    secret,
    async code() {
      for (;;) {
        const cur = nowStep();
        const step = Math.max(cur, last + 1);
        if (step <= cur + 1) { last = step; return totpAt(secret, step); }
        await sleep(((cur + 1) * STEP * 1000) - Date.now() + 300); // wait for the next 30 s step
      }
    },
  };
}

/** Minimal API client with a real cookie jar (vid_token + vid_2fa challenge cookie). */
class Jar {
  constructor(origin) { this.origin = origin; this.cookies = new Map(); }
  async req(method, p, body) {
    const r = await fetch(`${this.origin}/api/v1${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: this.origin, 'User-Agent': this.ua || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', ...(this.cookies.size ? { Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const sc of r.headers.getSetCookie ? r.headers.getSetCookie() : []) {
      const [pair, ...attrs] = sc.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim(); const value = pair.slice(i + 1).trim();
      const expired = !value || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a) || (/^\s*expires=/i.test(a) && Date.parse(a.split('=')[1]) < Date.now()));
      if (expired) this.cookies.delete(name); else this.cookies.set(name, value);
    }
    const json = await r.json().catch(() => null);
    return { status: r.status, body: json, data: json && json.data };
  }
  get(p) { return this.req('GET', p); }
  post(p, b) { return this.req('POST', p, b ?? {}); }
  put(p, b) { return this.req('PUT', p, b); }
  del(p) { return this.req('DELETE', p); }
}

export default async function security2fa(suite, ctx) {
  suite.area('Security 2FA');
  const stamp = Date.now().toString(36);
  const rnd = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
  const student = { name: `Qa TwoStep ${stamp}`, email: `qa.2fa.${stamp}@example.in`, phone: rnd(), password: 'QaTwoStep#2026', role: 'student' };
  const teacher = { name: `Qa Policy Teacher ${stamp}`, email: `qa.2fa.t.${stamp}@example.in`, phone: rnd(), password: 'QaTeacher#2026', role: 'teacher' };
  const su = await ctx.ApiClient.as(USERS.super);
  for (const u of [student, teacher]) {
    const r = await su.post('/users', { name: u.name, email: u.email, phone: u.phone, password: u.password, role: u.role });
    if (r.status !== 201 && r.status !== 200) throw new Error(`create ${u.email}: ${r.status} ${JSON.stringify(r.body)}`);
    u.id = r.data.id;
  }
  const ALLOW = [EXPECTED_HTTP, /status of 400/, /status of 429/];
  let otp = null; // student's TOTP source
  let codes = [];
  const pages = {};

  /** Fill e-mail + password on the login page; waits for the 2FA step. */
  async function passwordStep(page, u) {
    await ctx.goto(page, '/portal/login.html');
    await page.waitForSelector('#login-form [name="email"]');
    await page.type('#login-form [name="email"]', u.email);
    await page.type('#login-form [name="password"]', u.password);
    await page.click('#login-form [type="submit"]');
    await page.waitForSelector('#tf-verify-form', { visible: true });
  }

  /** Enrollment flow (shared module) inside `scope`: password → QR + key → code → recovery codes. Returns { secret, codes }. */
  async function enroll(page, scope, u, { wrongFirst = false } = {}) {
    await page.waitForSelector(`${scope} #tf-password-form [name="password"]`, { visible: true });
    await page.type(`${scope} #tf-password-form [name="password"]`, u.password);
    await page.click(`${scope} #tf-password-form [type="submit"]`);
    await page.waitForSelector(`${scope} #tf-qr svg[role="img"]`, { visible: true });
    const qr = await page.$eval(`${scope} #tf-qr svg`, (svg) => ({ label: svg.getAttribute('aria-label'), paths: svg.querySelectorAll('path').length, viewBox: svg.getAttribute('viewBox'), outer: svg.outerHTML }));
    assert(qr.label && qr.paths === 1 && /^0 0 \d+ \d+$/.test(qr.viewBox), `QR svg looks wrong: ${JSON.stringify({ ...qr, outer: undefined })}`);
    const secret = (await page.$eval(`${scope} #tf-secret`, (el) => el.textContent)).replace(/\s+/g, '');
    assert(/^[A-Z2-7]{32}$/.test(secret), `setup key "${secret}" is not 20 bytes of base32`);
    // Decode the rendered QR when the browser has a barcode detector (Chrome with the shape-detection API).
    const decoded = await page.evaluate(async (svg) => {
      if (typeof BarcodeDetector === 'undefined') return null;
      const img = new Image();
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      await img.decode();
      const c = document.createElement('canvas'); c.width = 400; c.height = 400;
      c.getContext('2d').drawImage(img, 0, 0, 400, 400);
      const r = await new BarcodeDetector({ formats: ['qr_code'] }).detect(c);
      return r.map((x) => x.rawValue);
    }, qr.outer).catch((e) => `error: ${e.message}`);
    if (Array.isArray(decoded)) {
      assert(decoded.length === 1 && decoded[0].startsWith('otpauth://totp/') && decoded[0].includes(`secret=${secret}`), `QR decodes to ${JSON.stringify(decoded)}`);
      console.log('      (QR decoded in the page with BarcodeDetector ✓)');
    } else {
      console.log(`      (BarcodeDetector unavailable in this Chrome: ${decoded}; QR verified by qr.js self-test instead)`);
    }
    const src = totpUser(secret);
    if (wrongFirst) {
      const bad = (Number(totpAt(secret, nowStep())) + 500000) % 1e6;
      await page.type(`${scope} #tf-code-form [name="code"]`, String(bad).padStart(6, '0'));
      await page.click(`${scope} #tf-code-form [type="submit"]`);
      await page.waitForSelector(`${scope} #tf-code-form [data-form-alert]:not([hidden])`, { visible: true });
      eq(await page.$eval(`${scope} #tf-code-form [name="code"]`, (el) => el.value), '', 'code input cleared after a wrong code:');
    }
    await page.type(`${scope} #tf-code-form [name="code"]`, await src.code());
    await page.click(`${scope} #tf-code-form [type="submit"]`);
    await page.waitForFunction((s) => document.querySelectorAll(`${s} #tf-codes li`).length === 10, {}, scope);
    const got = await page.$$eval(`${scope} #tf-codes code`, (els) => els.map((e) => e.textContent.trim()));
    assert(got.every((c) => /^[a-z2-7]{5}-[a-z2-7]{5}$/.test(c)), `recovery code format: ${got.join(',')}`);
    eq(new Set(got).size, 10, 'distinct recovery codes:');
    assert(await page.$eval(`${scope} [data-tf-done]`, (b) => b.disabled), 'Continue must wait for "I have saved my codes"');
    for (const sel of ['[data-codes-download]', '[data-codes-print]', '[data-codes-copy]']) assert(await page.$(`${scope} ${sel}`), `missing ${sel}`);
    await page.click(`${scope} #tf-saved`);
    return { secret, src, codes: got };
  }

  try {
    await suite.test('enable 2FA from Profile → Security (QR, setup key, wrong code inline, 10 recovery codes)', async () => {
      const page = await ctx.newPage({ width: 390, height: 844 });
      pages.a = page;
      await ctx.login(page, student.email, student.password);
      await ctx.goto(page, '/portal/profile.html');
      await page.waitForSelector('#sec-2fa [data-2fa-enable]');
      eq(await page.$eval('#sec-2fa-status', (el) => el.dataset.enabled), 'false', '2FA initially off:');
      await page.click('#sec-2fa [data-2fa-enable]');
      const r = await enroll(page, '.modal', student, { wrongFirst: true });
      otp = r.src; codes = r.codes;
      await page.click('.modal [data-tf-done]');
      await waitModalClosed(page);
      await page.waitForSelector('#sec-2fa-status[data-enabled="true"]');
      await waitText(page, '#sec-codes-left', '10');
      const st = await page.evaluate(() => fetch('/api/v1/auth/2fa/status').then((x) => x.json()));
      eq(st.data.enabled, true, 'API status enabled:');
      noErrors(page, ALLOW);
    });

    await suite.test('sign-in asks for the code: wrong code inline, right TOTP code → student home', async () => {
      const page = await ctx.newPage();
      pages.b = page;
      await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) <img src=x onerror="window.__xss=1"> AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36');
      await passwordStep(page, student);
      const attrs = await page.$eval('#tf-verify-form [name="code"]', (i) => ({ mode: i.inputMode, ac: i.autocomplete, pattern: i.getAttribute('pattern'), focused: document.activeElement === i }));
      eq(attrs.mode, 'numeric', 'inputmode:'); eq(attrs.ac, 'one-time-code', 'autocomplete:'); assert(attrs.pattern, 'pattern set'); assert(attrs.focused, 'code input focused');
      const cookieNames = (await page.cookies()).map((c) => c.name);
      assert(!cookieNames.includes('vid_token'), `no session cookie before the second step (${cookieNames})`);
      await page.type('#tf-verify-form [name="code"]', String((Number(totpAt(otp.secret, nowStep())) + 123457) % 1e6).padStart(6, '0'));
      await page.waitForSelector('#tf-verify-form [data-form-alert]:not([hidden])', { visible: true });
      const code = await otp.code();
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.type('#tf-verify-form [name="code"]', code)]);
      assert(pathOf(page).startsWith('/portal/student/'), `landed on ${pathOf(page)}`);
      noErrors(page, ALLOW);
    });

    await suite.test('sign-in with a recovery code → "9 recovery codes left" → continue', async () => {
      const page = await ctx.newPage();
      pages.c = page;
      await passwordStep(page, student);
      await page.click('#tf-verify-form [data-tf-toggle]');
      await page.waitForSelector('#tf-verify-form [name="recovery_code"]');
      await page.type('#tf-verify-form [name="recovery_code"]', codes[0].toUpperCase());
      await page.click('#tf-verify-form [type="submit"]');
      await waitText(page, '#tf-recovery-left', '9 recovery codes left');
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('[data-tf-continue]')]);
      assert(pathOf(page).startsWith('/portal/student/'), `landed on ${pathOf(page)}`);
      // the used code is void now
      const j = new Jar(ctx.origin);
      const l = await j.post('/auth/login', { email: student.email, password: student.password });
      eq(l.data && l.data.two_factor_required, true, 'challenge:');
      const v = await j.post('/auth/2fa/verify', { recovery_code: codes[0] });
      eq(v.status, 400, 'reused recovery code rejected:');
      noErrors(page, ALLOW);
    });

    await suite.test('Profile sessions: this device badge, revoke another device, sign out others, sign out here', async () => {
      const page = pages.c;
      await ctx.goto(page, '/portal/profile.html');
      await page.waitForSelector('#sec-sessions [data-this-device]');
      const rows = await page.$$eval('#sec-sessions tbody tr', (trs) => trs.length);
      assert(rows >= 3, `expected ≥ 3 sessions (profile, TOTP, recovery), got ${rows}`);
      eq(await page.evaluate(() => window.__xss), undefined, 'user agent rendered as text:');
      const html = await page.$eval('#sec-sessions', (el) => el.innerHTML);
      assert(!/<img/i.test(html), 'no markup from the user agent');
      // Revoke device B (find its id from B itself).
      const bSessions = await pages.b.evaluate(() => fetch('/api/v1/auth/sessions').then((x) => x.json()));
      const bId = bSessions.data.find((s) => s.current).id;
      assert(!/<img|onerror/i.test(bSessions.data.find((s) => s.current).user_agent || ''), 'raw user agent never stored/returned');
      await tap(page, `#sec-sessions [data-session-revoke="${bId}"]`);
      await confirmModal(page);
      await waitToast(page, 'Session signed out');
      eq(await pages.b.evaluate(() => fetch('/api/v1/auth/me').then((x) => x.status)), 401, 'device B signed out:');
      await waitText(page, '#sec-sessions', 'This device');
      // Sign out all others → device A (profile tab) loses its session.
      await page.waitForSelector('[data-revoke-others]:not([hidden])');
      await tap(page, '[data-revoke-others]');
      await confirmModal(page);
      await waitToast(page, 'other session');
      eq(await pages.a.evaluate(() => fetch('/api/v1/auth/me').then((x) => x.status)), 401, 'device A signed out:');
      await settled(page);
      eq(await page.$$eval('#sec-sessions tbody tr', (trs) => trs.length), 1, 'only this device left:');
      // Revoke the current session = sign out here.
      await tap(page, '#sec-sessions [data-current="true"]');
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), confirmModal(page)]);
      assert(pathOf(page).startsWith('/portal/login.html'), `after revoking this device: ${pathOf(page)}`);
      noErrors(page, ALLOW);
    });

    await suite.test('admin users: 2FA badge, Sessions modal (revoke, sign out everywhere), super admin Reset 2FA', async () => {
      // Two API sessions for the student (password + TOTP).
      const jars = [];
      for (let i = 0; i < 2; i++) {
        const j = new Jar(ctx.origin);
        await j.post('/auth/login', { email: student.email, password: student.password });
        const v = await j.post('/auth/2fa/verify', { code: await otp.code() });
        eq(v.status, 200, `api 2FA login ${i}:`);
        jars.push(j);
      }
      const page = await ctx.session('super');
      await ctx.goto(page, `/portal/admin/users.html?tab=student&search=${encodeURIComponent(student.email)}`);
      await waitText(page, '#list', student.name);
      await waitText(page, '#list .badge', '2FA');
      await tap(page, `[data-action="sessions"][data-id="${student.id}"]`);
      await page.waitForSelector('.modal [data-session-revoke]');
      const n = await page.$$eval('.modal [data-session-revoke]', (b) => b.length);
      assert(n >= 2, `admin sees ≥ 2 sessions, got ${n}`);
      const sid = (await jars[0].get('/auth/sessions')).data.find((s) => s.current).id;
      await tap(page, `.modal [data-session-revoke="${sid}"]`);
      await confirmModal(page);
      await waitToast(page, 'Session signed out');
      eq((await jars[0].get('/auth/me')).status, 401, 'revoked session ends:');
      eq((await jars[1].get('/auth/me')).status, 200, 'other session still alive:');
      await tap(page, '.modal [data-revoke-all]');
      await confirmModal(page);
      await waitToast(page, 'Signed out');
      eq((await jars[1].get('/auth/me')).status, 401, 'sign out everywhere ends every session:');
      await page.keyboard.press('Escape');
      await waitModalClosed(page);
      // Reset 2FA (super admin only).
      await tap(page, `[data-action="reset2fa"][data-id="${student.id}"]`);
      await confirmModal(page);
      await waitToast(page, 'Two-step verification reset');
      const j = new Jar(ctx.origin);
      const l = await j.post('/auth/login', { email: student.email, password: student.password });
      eq(l.status, 200, 'password login after reset:');
      assert(l.data && l.data.user && !l.data.two_factor_required, `no challenge after reset: ${JSON.stringify(l.data)}`);
      await settled(page);
      assert(!(await page.$(`[data-action="reset2fa"][data-id="${student.id}"]`)), 'Reset 2FA hidden once 2FA is off');
      // A plain admin never sees Reset 2FA.
      const ad = await ctx.session('admin');
      await ctx.goto(ad, '/portal/admin/users.html?tab=teacher');
      await settled(ad);
      eq(await ad.$('[data-action="reset2fa"]'), null, 'admin has no Reset 2FA:');
      noErrors(page, ALLOW);
      noErrors(ad, ALLOW);
    });

    await suite.test('policy: Settings → Security requires 2FA for teachers → forced enrollment → teacher dashboard', async () => {
      const admin = await ctx.session('super');
      await ctx.goto(admin, '/portal/admin/settings.html');
      await admin.waitForSelector('#security-form [name="require_2fa_roles"][value="teacher"]');
      const checked = await admin.$eval('#security-form [value="teacher"]', (el) => el.checked);
      if (!checked) await admin.click('#security-form [value="teacher"]');
      eq(await admin.$eval('#sec-warn', (el) => el.textContent.trim()), '', 'no self-warning for super admin:');
      await admin.click('#security-form [type="submit"]');
      await waitToast(admin, 'Security settings saved');
      const s = await su.get('/settings/security');
      assert(s.data.require_2fa_roles.includes('teacher'), `saved: ${JSON.stringify(s.data)}`);

      // An already signed-in teacher (seeded) is blocked by the API and sent to the setup page.
      const seeded = await ctx.newPage();
      await ctx.login(seeded, USERS.teacher).catch(() => {});
      await seeded.waitForFunction(() => location.pathname.endsWith('/security-setup.html'), { timeout: 15000 });
      const blocked = await seeded.evaluate(() => fetch('/api/v1/classes').then(async (x) => ({ status: x.status, body: await x.json() })));
      eq(blocked.status, 403, 'blocked endpoint status:');
      eq(blocked.body.error.code, 'TWO_FACTOR_REQUIRED', 'blocked endpoint code:');
      await seeded.waitForSelector('[data-signout]');
      await Promise.all([seeded.waitForNavigation({ waitUntil: 'networkidle0' }), seeded.click('[data-signout]')]);
      assert(pathOf(seeded).startsWith('/portal/login.html'), `sign out from setup page: ${pathOf(seeded)}`);

      // The new teacher signs in → security-setup.html?next=… → enrols → teacher dashboard.
      const page = await ctx.newPage({ width: 390, height: 844 });
      await ctx.goto(page, '/portal/login.html');
      await page.type('#login-form [name="email"]', teacher.email);
      await page.type('#login-form [name="password"]', teacher.password);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#login-form [type="submit"]')]);
      await page.waitForFunction(() => location.pathname.endsWith('/security-setup.html'), { timeout: 15000 });
      includes(pathOf(page), 'next=', 'setup page keeps the destination:');
      await waitText(page, 'h1', 'Set up two-step verification');
      await enroll(page, '#ss-flow', teacher);
      await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#ss-flow [data-tf-done]')]);
      assert(pathOf(page).startsWith('/portal/teacher/'), `after enrollment: ${pathOf(page)}`);
      await page.waitForSelector('.sidebar .nav-link');
      // Visiting the setup page again just continues (2FA already on).
      await page.goto(ctx.url('/portal/security-setup.html?next=%2Fportal%2Fprofile.html')).catch(() => {});
      await page.waitForFunction(() => location.pathname === '/portal/profile.html', { timeout: 15000 });
      noErrors(page, ALLOW);
      noErrors(admin, ALLOW);
    });
  } finally {
    // Always restore the policy so later specs can sign in normally.
    const r = await su.put('/settings/security', { require_2fa_roles: [] }).catch((e) => ({ status: 0, body: String(e) }));
    if (r.status !== 200) console.log(`  ⚠ could not restore require_2fa_roles: ${r.status} ${JSON.stringify(r.body)}`);
  }
}
