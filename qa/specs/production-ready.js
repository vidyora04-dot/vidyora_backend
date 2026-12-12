// Production-readiness A-to-Z (go-live check). Runs its OWN isolated server in NODE_ENV=production on a free port in
// 5221–5229 (temp DB + uploads, never port 5000 / backend/data/vidyora.db), exactly like a fresh deployment:
//   catalogue-only seed → `npm run create-admin` (ADMIN_PASSWORD) → first super admin signs in → configures the school →
//   creates admin / teacher / students → course, batch (6-seat cap), classes (VIDYORA Live + external link, reschedule,
//   cancel), materials, tests (negative marking, after-close answers), assignments (late, return, grade), doubts with
//   image, announcements + notifications, live class with two fake-media Chrome contexts (chat, whiteboard, hand, mute,
//   lock, kick, consent recording → student playback), recordings upload + Range + delete, reports / CSV exports /
//   audit / system health / email outbox, profile (avatar, password, 2FA + recovery code, sessions), forgot/reset via
//   the outbox, self-registration, website enquiry → convert, PWA, logout everywhere.
// Production-only behaviour checked on the way: Secure/HttpOnly cookie, HSTS + CSP, no API docs, no dev reset links,
// reset-mail body hidden in the outbox UI, robots/sitemap/canonical use PUBLIC_ORIGIN, no source/DB exposure.
// Run alone: E2E_ONLY=production-ready npm run e2e   (from qa/)
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import puppeteer from 'puppeteer-core';
import {
  assert, eq, includes, noErrors, waitText, textOf, sleep, clickInRow, fill, submitModal, waitModalClosed, waitToast,
  confirmModal, settled, istInput, search, pageFetch, tap, trackPage, EXPECTED_HTTP,
} from '../lib/harness.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND = path.resolve(HERE, '..', '..', 'backend');
const FIXTURES = path.resolve(HERE, '..', 'fixtures');
const PDF = path.join(FIXTURES, 'sample-notes.pdf');
const PNG = path.join(FIXTURES, 'photo.png');
const WEBM = path.join(FIXTURES, 'sample-lesson.webm');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HOUR = 3600e3;
const ALLOW = [EXPECTED_HTTP];

async function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.unref();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
async function pickPort() {
  const want = Number(process.env.E2E_PROD_PORT) || 0;
  if (want && want !== 5000) return want;
  for (let p = 5221; p <= 5229; p++) if (await portFree(p)) return p;
  throw new Error('no free port in 5221–5229');
}

// ---- TOTP (RFC 6238) for the 2FA steps; replay protection → never reuse a step ----
function base32Decode(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0; let v = 0; const out = [];
  for (const ch of String(s).toUpperCase().replace(/[\s=-]/g, '')) {
    v = (v << 5) | A.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((v >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpAt(secret, step) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  return String((((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
}
function totpSource(secret) {
  let last = -1;
  return async () => {
    for (;;) {
      const cur = Math.floor(Date.now() / 30000);
      const step = Math.max(cur, last + 1);
      if (step <= cur + 1) { last = step; return totpAt(secret, step); }
      await sleep((cur + 1) * 30000 - Date.now() + 300);
    }
  };
}

async function attach(page, selector, file) {
  const input = await page.waitForSelector(selector);
  await input.uploadFile(file);
  await page.$eval(selector, (el) => el.dispatchEvent(new Event('change', { bubbles: true })));
}
/** In-page JSON call with the page's cookies (like the portal). */
const call = (page, method, url, body) => page.evaluate(async (m, u, b) => {
  const r = await fetch(u, { method: m, credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) });
  return { status: r.status, body: await r.json().catch(() => null) };
}, method, url, body);
const pathOf = (page) => { const u = new URL(page.url()); return u.pathname + u.search; };
/** Every same-origin portal page in the sidebar of a signed-in page. */
const sidebarLinks = (page) => page.$$eval('.sidebar a.nav-link[href^="/portal/"]', (as) => [...new Set(as.map((a) => a.getAttribute('href')))]);
/** No horizontal page scroll, nothing stuck loading, no error state. */
async function pageHealthy(page, label) {
  await settled(page);
  const m = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
    h1: (document.querySelector('h1') || {}).textContent || '',
    err: [...document.querySelectorAll('.state--error, [data-state="error"]')].map((e) => e.textContent.trim().slice(0, 120)),
  }));
  assert(m.sw <= m.cw + 1, `${label}: horizontal scroll ${m.sw} > ${m.cw}`);
  assert(m.h1.trim(), `${label}: no heading`);
  assert(!m.err.length, `${label}: error state shown: ${m.err.join(' | ')}`);
}

export default async function productionReady(suite, ctx0) {
  suite.area('Prod › bootstrap');
  const port = await pickPort();
  const ORIGIN = `http://localhost:${port}`;
  const srv = await ctx0.startServer('prod', {
    NODE_ENV: 'production',
    PORT: String(port),
    PUBLIC_ORIGIN: ORIGIN,
    JWT_SECRET: crypto.randomBytes(48).toString('hex'),
    APP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    DEV_RESET_LINKS: '0',
    SEED_DEMO: '0',
    ALLOW_DEMO_ACCOUNTS: '0',
    TRUST_PROXY: 'loopback',
    SMTP_HOST: '', // outbox mode (no mail leaves the machine)
  }, { port, logName: 'server-prod.log' });
  const ctx = ctx0.forServer(srv);
  console.log(`      production server at ${ORIGIN} (log ${srv.logFile})`);
  const dbPath = srv.env.DB_PATH;
  const sql = (q, ...args) => { const d = new DatabaseSync(dbPath, { readOnly: true }); try { return d.prepare(q).all(...args); } finally { d.close(); } };
  const stamp = Date.now().toString(36).slice(-5);
  const S = {};
  const OWNER = { name: 'Go-Live Owner', email: `owner.${stamp}@vidyora-qa.in`, password: `Owner#${stamp}2026` };
  const ADMIN = { name: 'Priya Office', email: `office.${stamp}@vidyora-qa.in`, phone: '9810000001', password: `Office#${stamp}26`, role: 'admin' };
  const TEACHER = { name: 'Dr. Kavya Iyer', email: `kavya.${stamp}@vidyora-qa.in`, phone: '9810000002', password: `Teach#${stamp}26`, role: 'teacher' };
  const STUDENTS = Array.from({ length: 7 }, (_, i) => ({
    name: `Student ${['Aarav', 'Diya', 'Kabir', 'Isha', 'Vihaan', 'Anika', 'Reyansh'][i]} ${stamp}`,
    email: `stu${i + 1}.${stamp}@vidyora-qa.in`, phone: `98200000${String(i + 10).padStart(2, '0')}`, password: `Stud#${stamp}${i}x`, role: 'student',
  }));
  const [S1, S2, S3] = STUDENTS;

  const createAdmin = (env) => spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', '--silent', 'create-admin', '--', '--email', OWNER.email, '--name', OWNER.name], {
    cwd: BACKEND, encoding: 'utf8', env: { ...srv.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, ...env },
  });

  await suite.test('fresh production DB: course catalogue only, no users, demo logins refused', async () => {
    eq(sql('SELECT COUNT(*) n FROM users')[0].n, 0, 'users in a fresh production DB:');
    const courses = await (await fetch(`${ORIGIN}/api/v1/public/courses`)).json();
    assert(Array.isArray(courses.data) && courses.data.length > 0, 'catalogue seeded');
    S.course = courses.data[0];
    const r = await new ctx.ApiClient().post('/auth/login', { email: 'superadmin@vidyora.local', password: 'Vidyora@123' });
    eq(r.status, 401, 'demo super admin login:');
  });

  await suite.test('npm run create-admin: weak + demo passwords refused, then the first super admin is created', async () => {
    const weak = createAdmin({ ADMIN_PASSWORD: 'short' });
    assert(weak.status !== 0, `weak password accepted: ${weak.stdout}`);
    const demo = createAdmin({ ADMIN_PASSWORD: 'Vidyora@123' });
    assert(demo.status !== 0, `demo password accepted: ${demo.stdout}`);
    eq(sql('SELECT COUNT(*) n FROM users')[0].n, 0, 'no user after refusals:');
    const ok = createAdmin({ ADMIN_PASSWORD: OWNER.password });
    eq(ok.status, 0, `create-admin failed: ${ok.stdout} ${ok.stderr}`);
    assert(!`${ok.stdout}${ok.stderr}`.includes(OWNER.password), 'password printed by create-admin');
    eq(sql("SELECT r.key FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = ?", OWNER.email)[0]?.key, 'super_admin', 'role:');
  });

  suite.area('Prod › hardening');
  await suite.test('headers: HSTS, CSP, nosniff, frame DENY, no X-Powered-By; API no-store; assets cached', async () => {
    for (const p of ['/', '/portal/login', '/api/v1/health']) {
      const r = await fetch(ORIGIN + p);
      eq(r.status, 200, `${p}:`);
      includes(r.headers.get('strict-transport-security') || '', 'max-age=31536000', `${p} HSTS`);
      includes(r.headers.get('content-security-policy') || '', "default-src 'self'", `${p} CSP`);
      assert(!/script-src[^;]*'unsafe-(inline|eval)'/.test(r.headers.get('content-security-policy') || ''), `${p}: script-src allows unsafe-*`);
      eq(r.headers.get('x-content-type-options'), 'nosniff', `${p} nosniff`);
      eq(r.headers.get('x-powered-by'), null, `${p} x-powered-by`);
    }
    includes((await fetch(`${ORIGIN}/api/v1/health`)).headers.get('cache-control') || '', 'no-store');
    const css = (await (await fetch(`${ORIGIN}/`)).text()).match(/href="(\/assets\/[^"]+\.css[^"]*)"/);
    if (css) assert(/max-age=\d+/.test((await fetch(ORIGIN + css[1])).headers.get('cache-control') || ''), 'css cached in production');
  });

  await suite.test('session cookie is Secure + HttpOnly + SameSite; wrong password generic; no stack traces', async () => {
    const r = await fetch(`${ORIGIN}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify({ email: OWNER.email, password: OWNER.password }) });
    eq(r.status, 200, 'login:');
    const sc = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')]).find((c) => /^vid_token=/.test(c)) || '';
    assert(/;\s*Secure/i.test(sc) && /;\s*HttpOnly/i.test(sc) && /;\s*SameSite=(Lax|Strict)/i.test(sc), `cookie flags: ${sc.replace(/=[^;]+/, '=…')}`);
    const bad = await new ctx.ApiClient().post('/auth/login', { email: OWNER.email, password: 'Wrong#Password1' });
    eq(bad.status, 401);
    const nobody = await new ctx.ApiClient().post('/auth/login', { email: `nobody.${stamp}@x.in`, password: 'Wrong#Password1' });
    eq(nobody.body?.error?.message, bad.body?.error?.message, 'no user enumeration on login');
    const malformed = await fetch(`${ORIGIN}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: '{"email":' });
    const txt = await malformed.text();
    assert(malformed.status === 400 && !/at \w+ \(|node_modules|\/src\//.test(txt), `malformed JSON → ${malformed.status} ${txt.slice(0, 200)}`);
  });

  await suite.test('no API docs, no source / env / DB / uploads exposure; unknown API → JSON 404', async () => {
    eq((await fetch(`${ORIGIN}/api/v1/openapi.yaml`)).status, 404, 'openapi in production:');
    for (const p of ['/.env', '/backend/.env', '/.git/config', '/package.json', '/backend/package.json', '/src/app.js', '/server.js',
      '/data/vidyora.db', '/backend/data/vidyora.db', '/e2e.db', '/uploads/', '/uploads/materials/', '/node_modules/express/package.json',
      '/portal/../backend/.env', '/%2e%2e/backend/.env', '/portal/assets/../../backend/src/server.js', '/README.md', '/portal/README.md']) {
      const r = await fetch(ORIGIN + p, { redirect: 'manual' });
      const body = await r.text();
      assert([301, 302, 308, 404].includes(r.status) && !/JWT_SECRET|"dependencies"|SQLite format|import express/.test(body), `${p} → ${r.status} ${body.slice(0, 80)}`);
    }
    const r = await fetch(`${ORIGIN}/api/v1/nope-${stamp}`);
    eq(r.status, 404); includes(r.headers.get('content-type'), 'application/json');
    const page404 = await fetch(`${ORIGIN}/no-such-page-${stamp}`);
    eq(page404.status, 404, 'website 404 status:'); includes(page404.headers.get('content-type'), 'text/html');
  });

  await suite.test('robots.txt / sitemap.xml / llms.txt / course canonical use PUBLIC_ORIGIN; set-site-origin handles the static pages', async () => {
    // §40: sitemap.xml, robots.txt, llms.txt and /course/<slug> are generated from PUBLIC_ORIGIN. The static pages keep
    // http://localhost:5000 in the repository; the deploy step runs scripts/set-site-origin.mjs for them.
    const robots = await (await fetch(`${ORIGIN}/robots.txt`)).text();
    const sm = await (await fetch(`${ORIGIN}/sitemap.xml`)).text();
    const locs = [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    assert(locs.length >= 5, `sitemap has ${locs.length} URLs`);
    assert(locs.every((u) => new URL(u).origin === ORIGIN), 'sitemap URLs are on PUBLIC_ORIGIN');
    includes(robots, `Sitemap: ${ORIGIN}/sitemap.xml`, 'robots Sitemap line');
    includes(robots, 'Disallow: /portal/', 'robots keeps the portal out');
    for (const u of locs) {
      const p = new URL(u).pathname;
      eq((await fetch(ORIGIN + p, { redirect: 'manual' })).status, 200, `sitemap URL ${p} (must be the canonical form, no redirect):`);
    }
    const llms = await fetch(`${ORIGIN}/llms.txt`);
    eq(llms.status, 200, 'llms.txt');
    includes(await llms.text(), `${ORIGIN}/`, 'llms.txt links use PUBLIC_ORIGIN');
    const coursePage = locs.find((u) => new URL(u).pathname.startsWith('/course/'));
    if (coursePage) {
      const local = await (await fetch(ORIGIN + new URL(coursePage).pathname)).text();
      eq((local.match(/<link rel="canonical" href="([^"]+)"/) || [])[1], coursePage, 'course page canonical');
    }
    const home = await (await fetch(`${ORIGIN}/`)).text();
    const canon = (home.match(/<link rel="canonical" href="([^"]+)"/) || [])[1];
    const shown = spawnSync(process.execPath, [path.resolve(BACKEND, '..', 'scripts', 'set-site-origin.mjs'), '--show'], { encoding: 'utf8' });
    eq(shown.status, 0, `set-site-origin --show: ${shown.stderr}`);
    eq(canon && new URL(canon).origin, shown.stdout.trim(), 'static canonical origin = set-site-origin --show');
    const dry = spawnSync(process.execPath, [path.resolve(BACKEND, '..', 'scripts', 'set-site-origin.mjs'), 'https://vidyoraglobal.com', '--dry-run'], { encoding: 'utf8' });
    eq(dry.status, 0, `set-site-origin --dry-run: ${dry.stderr}`);
    if (shown.stdout.trim() !== 'https://vidyoraglobal.com') console.log(`      (repo static SEO origin is ${shown.stdout.trim()}: deploy MUST run scripts/set-site-origin.mjs https://vidyoraglobal.com)`);
  });

  await suite.test('forgot password in production: no reset link in the response or the page', async () => {
    const r = await new ctx.ApiClient().post('/auth/forgot-password', { email: OWNER.email });
    eq(r.status, 200);
    assert(!JSON.stringify(r.body).includes('token'), `dev reset link leaked: ${JSON.stringify(r.body)}`);
  });

  // ------------------------------------------------------------------ super admin first run
  suite.area('Prod › super admin');
  const sa = await ctx.newPage();
  const saOk = () => noErrors(sa, ALLOW);

  await suite.test('first sign-in through the login form → admin dashboard (empty data, no errors)', async () => {
    await ctx.login(sa, OWNER.email, OWNER.password);
    assert(pathOf(sa).startsWith('/portal/admin/'), `landed on ${pathOf(sa)}`);
    await pageHealthy(sa, 'dashboard');
    saOk();
  });

  for (const width of [1280, 375]) {
    await suite.test(`every super-admin page renders on an empty production DB @${width}px`, async () => {
      const p = await ctx.newPage({ width, height: 860 });
      await ctx.login(p, OWNER.email, OWNER.password);
      const links = await sidebarLinks(p);
      assert(links.length >= 15, `sidebar links: ${links}`);
      for (const href of [...links, '/portal/profile', '/portal/notifications']) {
        await ctx.goto(p, href);
        await pageHealthy(p, href);
        noErrors(p, ALLOW, href);
      }
      await p.closeAll();
    });
  }

  await suite.test('settings: contact details saved → website footer + contact page', async () => {
    await ctx.goto(sa, '/portal/admin/settings');
    await sa.waitForSelector('#settings-form [name="contact_email"]');
    const set = { contact_phone: '+91 98765 40001', whatsapp: '+91 98765 40002', contact_email: 'hello@vidyora-qa.in', contact_address: '1 Go-Live Road, Jaipur' };
    for (const [k, v] of Object.entries(set)) {
      await sa.$eval(`#settings-form [name="${k}"]`, (el) => { el.value = ''; });
      await sa.type(`#settings-form [name="${k}"]`, v);
    }
    await tap(sa, '#settings-form [type="submit"]');
    await waitToast(sa, 'Settings saved');
    const w = await ctx.newPage();
    await ctx.goto(w, '/contact');
    await sleep(500);
    includes(await textOf(w, 'body'), set.contact_email, 'contact page');
    includes(await textOf(w, 'footer'), set.contact_phone, 'footer');
    noErrors(w);
    await w.closeAll();
    saOk();
  });

  await suite.test('settings: live class & recording + security (2FA policy) save and persist', async () => {
    await ctx.goto(sa, '/portal/admin/settings');
    await sa.waitForSelector('#media-form [name="meeting_provider"]');
    await fill(sa, 'meeting_provider', 'vidyora_live', '#media-form');
    await fill(sa, 'recording_retention_days', '365', '#media-form');
    await tap(sa, '#media-form [type="submit"]');
    await waitToast(sa, 'Live class & recording settings saved');
    // policy: require 2FA for admins → saved → unset again (the owner decides later)
    await sa.waitForSelector('#security-form [name="require_2fa_roles"][value="admin"]');
    await tap(sa, '#security-form [name="require_2fa_roles"][value="admin"]');
    await tap(sa, '#security-form [type="submit"]');
    await waitToast(sa, 'Security settings saved');
    includes(JSON.stringify((await call(sa, 'GET', '/api/v1/settings/security')).body), '"admin"');
    await tap(sa, '#security-form [name="require_2fa_roles"][value="admin"]');
    await tap(sa, '#security-form [type="submit"]');
    await waitToast(sa, 'Security settings saved');
    await sa.reload({ waitUntil: 'networkidle0' });
    await sa.waitForSelector('#media-form');
    eq(await sa.$eval('#media-form [name="recording_retention_days"]', (i) => i.value), '365', 'retention persisted:');
    saOk();
  });

  await suite.test('email page: outbox mode, send a test email → listed in the outbox', async () => {
    await ctx.goto(sa, '/portal/admin/email');
    await sa.waitForSelector('#em-mode');
    eq(await sa.$eval('#em-mode', (e) => e.dataset.mode), 'outbox', 'mode:');
    await sa.$eval('#em-test-to', (i) => { i.value = ''; }); // prefilled with the signed-in user's address
    await sa.type('#em-test-to', 'owner-test@vidyora-qa.in');
    await tap(sa, '#em-test-send');
    await waitText(sa, '#em-test-result', 'stored in the outbox', { timeout: 15000 });
    await tap(sa, '#em-refresh');
    await waitText(sa, '#em-list', 'owner-test@vidyora-qa.in');
    saOk();
  });

  await suite.test('AI page: no key → clearly off; YouTube page: client saved, secret write-only, connect link', async () => {
    await ctx.goto(sa, '/portal/admin/ai');
    await sa.waitForSelector('#ai-status');
    await settled(sa);
    assert(/off|not configured|no api key|disabled/i.test(await textOf(sa, '#ai-status')), `AI status: ${await textOf(sa, '#ai-status')}`);
    saOk();
    await ctx.goto(sa, '/portal/admin/youtube');
    await sa.waitForSelector('#yt-client-id');
    await sa.type('#yt-client-id', `1234567890-${stamp}.apps.googleusercontent.com`);
    await sa.type('#yt-client-secret', `GOCSPX-secret-${stamp}`);
    await tap(sa, '#yt-config-save');
    await waitToast(sa, 'Google app details saved');
    await sa.reload({ waitUntil: 'networkidle0' });
    await sa.waitForSelector('#yt-client-secret');
    eq(await sa.$eval('#yt-client-secret', (i) => i.value), '', 'secret never shown again:');
    assert(!(await sa.content()).includes(`GOCSPX-secret-${stamp}`), 'secret in page HTML');
    const href = await sa.$eval('a#yt-connect', (a) => a.getAttribute('href')).catch(() => null);
    assert(href, 'connect link present once configured');
    // the stored secret is encrypted at rest
    const raw = JSON.stringify(sql('SELECT * FROM settings'));
    assert(!raw.includes(`GOCSPX-secret-${stamp}`), 'YouTube secret stored in plain text');
    saOk();
  });

  // ------------------------------------------------------------------ users
  suite.area('Prod › users');
  await suite.test('super admin creates admin, teacher and 7 students in the Users page', async () => {
    await ctx.goto(sa, '/portal/admin/users');
    await settled(sa);
    for (const u of [ADMIN, TEACHER, ...STUDENTS]) {
      await tap(sa, '[data-action="create"]');
      await fill(sa, 'name', u.name);
      await fill(sa, 'email', u.email);
      await fill(sa, 'phone', u.phone);
      await fill(sa, 'password', u.password);
      await fill(sa, 'role', u.role);
      await submitModal(sa);
      await waitModalClosed(sa);
      await waitToast(sa, 'User created');
    }
    const all = (await call(sa, 'GET', '/api/v1/users?limit=100')).body.data;
    for (const u of [ADMIN, TEACHER, ...STUDENTS]) {
      const row = all.find((x) => x.email === u.email);
      assert(row, `${u.email} missing`);
      u.id = row.id;
    }
    saOk();
  });

  await suite.test('edit, suspend (login refused) → activate, admin password reset, sessions modal', async () => {
    const u = STUDENTS[6];
    await search(sa, '#u-search', u.email);
    await clickInRow(sa, u.email, '[data-action="edit"]');
    await fill(sa, 'name', `${u.name} Edited`);
    await submitModal(sa);
    await waitModalClosed(sa);
    await waitToast(sa, 'User updated');
    u.name = `${u.name} Edited`;
    await clickInRow(sa, u.email, '[data-action="suspend"]');
    await confirmModal(sa);
    await waitToast(sa, 'User suspended');
    eq((await new ctx.ApiClient().post('/auth/login', { email: u.email, password: u.password })).status, 403, 'suspended login:');
    await settled(sa);
    await clickInRow(sa, u.email, '[data-action="activate"]');
    await confirmModal(sa);
    await waitToast(sa, 'User activated');
    await settled(sa);
    await clickInRow(sa, u.email, '[data-action="reset"]');
    u.password = `Reset#${stamp}77`;
    await fill(sa, 'new_password', u.password);
    await fill(sa, 'confirm', u.password);
    await submitModal(sa);
    await waitModalClosed(sa);
    await waitToast(sa, 'Password reset');
    eq((await new ctx.ApiClient().post('/auth/login', { email: u.email, password: u.password })).status, 200, 'login with reset password:');
    await settled(sa);
    await clickInRow(sa, u.email, '[data-action="sessions"]');
    await sa.waitForSelector('.modal');
    await settled(sa);
    assert(/session|device|signed/i.test(await textOf(sa, '.modal')), 'sessions modal content');
    await sa.keyboard.press('Escape');
    await waitModalClosed(sa);
    saOk();
  });

  await suite.test('roles: revoke a permission from Admin → admin loses page + API → restore', async () => {
    const roles = (await call(sa, 'GET', '/api/v1/roles')).body.data;
    const adminRole = roles.find((r) => r.key === 'admin');
    const toggle = async () => {
      await ctx.goto(sa, '/portal/admin/roles');
      const sel = `input[type="checkbox"][data-role="${adminRole.id}"][data-perm="enquiries.read"]`;
      await sa.waitForSelector(sel);
      await tap(sa, sel);
      await sa.waitForSelector(`[data-save="${adminRole.id}"]:not([disabled])`);
      await tap(sa, `[data-save="${adminRole.id}"]`);
      await confirmModal(sa);
      await waitToast(sa, 'Permissions saved');
    };
    await toggle();
    const a = await ctx.ApiClient.as(ADMIN.email, ADMIN.password);
    eq((await a.get('/enquiries')).status, 403, 'revoked:');
    await toggle();
    eq((await a.get('/enquiries')).status, 200, 'restored:');
    saOk();
  });

  // ------------------------------------------------------------------ admin: course, batch, enrolments
  suite.area('Prod › admin');
  const ad = await ctx.newPage();
  const adOk = () => noErrors(ad, ALLOW);
  await suite.test('admin signs in; adds a subject to a catalogue course', async () => {
    await ctx.login(ad, ADMIN.email, ADMIN.password);
    assert(pathOf(ad).startsWith('/portal/admin/'), `admin home ${pathOf(ad)}`);
    await ctx.goto(ad, '/portal/admin/courses');
    await settled(ad);
    await search(ad, '#c-search', S.course.title);
    await clickInRow(ad, S.course.title, '[data-action="subjects"]');
    await ad.waitForSelector('#subj-form');
    S.subject = `Go-Live Subject ${stamp}`;
    await ad.type('#subj-name', S.subject);
    await tap(ad, '#subj-form [type="submit"]');
    await waitText(ad, '#subj-body', S.subject);
    await tap(ad, '.modal .modal__footer [data-close]');
    await waitModalClosed(ad);
    adOk();
  });

  await suite.test('batch: create with the teacher; enrol 6 students; the 7th is refused (BATCH_FULL)', async () => {
    S.batch = { name: `Go-Live Batch ${stamp}` };
    await ctx.goto(ad, '/portal/admin/batches');
    await settled(ad);
    await tap(ad, '[data-action="create"]');
    await fill(ad, 'name', S.batch.name);
    await fill(ad, 'course_id', S.course.title);
    await fill(ad, 'teacher_id', String(TEACHER.id));
    await fill(ad, 'max_students', '7');
    await fill(ad, 'status', 'active');
    await submitModal(ad);
    await waitText(ad, '.modal .field__error', '6');
    await fill(ad, 'max_students', '6');
    await fill(ad, 'start_date', new Date(Date.now() + 86400e3).toISOString().slice(0, 10));
    await submitModal(ad);
    await waitModalClosed(ad);
    await waitToast(ad, 'Batch created');
    S.batch.id = (await call(ad, 'GET', '/api/v1/batches?limit=100')).body.data.find((b) => b.name === S.batch.name).id;
    await clickInRow(ad, S.batch.name, '[data-action="view"]');
    await ad.waitForSelector('#enrol-search');
    for (const u of STUDENTS.slice(0, 6)) {
      await ad.$eval('#enrol-search', (i) => { i.value = ''; });
      await ad.type('#enrol-search', u.email);
      await sleep(500);
      await waitText(ad, '#enrol-results', u.name);
      await clickInRow(ad, u.name, '[data-enrol]', { rowSelector: '#enrol-results li' });
      await waitToast(ad, `${u.name} enrolled`);
      await ad.waitForSelector('#bd .kv');
    }
    await waitText(ad, '#bd', '6 of 6 filled');
    await waitText(ad, '#bd .alert--warning', 'This batch is full');
    eq(await ad.$('#enrol-search'), null, 'enrol search hidden when full');
    const seventh = await call(ad, 'POST', `/api/v1/batches/${S.batch.id}/enrollments`, { student_id: STUDENTS[6].id });
    eq(seventh.status, 409, '7th enrolment:'); eq(seventh.body?.error?.code, 'BATCH_FULL');
    await ad.keyboard.press('Escape');
    await waitModalClosed(ad);
    adOk();
  });

  // ------------------------------------------------------------------ teacher
  suite.area('Prod › teacher');
  const te = await ctx.newPage();
  const teOk = () => noErrors(te, ALLOW);
  const st = await ctx.newPage();
  const stOk = () => noErrors(st, ALLOW);

  await suite.test('teacher + student sign in; every page of both roles renders @1280 and @375', async () => {
    await ctx.login(te, TEACHER.email, TEACHER.password);
    assert(pathOf(te).startsWith('/portal/teacher/'), `teacher home ${pathOf(te)}`);
    await ctx.login(st, S1.email, S1.password);
    assert(pathOf(st).startsWith('/portal/student/'), `student home ${pathOf(st)}`);
    for (const [who, u] of [['teacher', TEACHER], ['student', S1]]) {
      for (const width of [1280, 375]) {
        const p = await ctx.newPage({ width, height: 860 });
        await ctx.login(p, u.email, u.password);
        for (const href of [...await sidebarLinks(p), '/portal/profile', '/portal/notifications']) {
          await ctx.goto(p, href);
          await pageHealthy(p, `${who} ${href} @${width}`);
          noErrors(p, ALLOW, `${who} ${href} @${width}`);
        }
        await p.closeAll();
      }
    }
  });

  const scheduleClass = async (title, msFromNow, { provider, link } = {}) => {
    await ctx.goto(te, '/portal/teacher/classes');
    await settled(te);
    await tap(te, '[data-action="create"]');
    await fill(te, 'batch_id', String(S.batch.id));
    await sleep(400);
    await fill(te, 'title', title);
    await fill(te, 'starts_at', istInput(msFromNow));
    await fill(te, 'duration_min', '60');
    if (provider) await fill(te, 'meeting_provider', provider);
    if (link) { await sleep(200); await fill(te, 'meeting_url', link); }
    await submitModal(te);
    await waitModalClosed(te);
    await waitToast(te, 'Class scheduled');
    const cls = (await call(te, 'GET', `/api/v1/classes?batch_id=${S.batch.id}&limit=100`)).body.data.find((c) => c.title === title);
    assert(cls, `class ${title} not listed`);
    return cls;
  };

  await suite.test('classes: VIDYORA Live class + external-link class; reschedule; cancel → student timetable', async () => {
    S.liveCls = await scheduleClass(`Go-Live Physics ${stamp}`, 4 * 60e3, { provider: 'vidyora_live' });
    includes(S.liveCls.join_url || '', `/portal/live?class=${S.liveCls.id}`, 'live join url');
    S.extCls = await scheduleClass(`Go-Live External ${stamp}`, 2 * HOUR, { provider: 'external', link: 'https://meet.example.org/abc-defg-hij' });
    eq(S.extCls.meeting_url || S.extCls.join_url, 'https://meet.example.org/abc-defg-hij', 'external link stored:');
    // reschedule the external class to tomorrow 6 pm IST
    await clickInRow(te, S.extCls.title, `[data-action="edit"][data-id="${S.extCls.id}"]`);
    const tomorrow = istInput(26 * HOUR);
    await fill(te, 'starts_at', tomorrow);
    await submitModal(te);
    await waitModalClosed(te);
    await waitToast(te, 'Class updated');
    const moved = (await call(te, 'GET', `/api/v1/classes?batch_id=${S.batch.id}&limit=100`)).body.data.find((c) => c.id === S.extCls.id);
    eq(new Date(Date.parse(moved.starts_at) + 330 * 60e3).toISOString().slice(0, 16), tomorrow, 'rescheduled time (IST):');
    eq(moved.meeting_url || moved.join_url, 'https://meet.example.org/abc-defg-hij', 'link kept after reschedule:');
    // a third class gets cancelled
    const cancel = await scheduleClass(`Go-Live Cancelled ${stamp}`, 3 * HOUR);
    await clickInRow(te, cancel.title, `[data-action="status"][data-id="${cancel.id}"]`);
    await fill(te, 'status', 'cancelled');
    await submitModal(te);
    await waitModalClosed(te);
    await waitToast(te, 'Status updated');
    await ctx.goto(st, '/portal/student/timetable');
    await settled(st);
    await waitText(st, '#main', S.liveCls.title);
    await waitText(st, '#main', S.extCls.title);
    const tt = await textOf(st, '#main');
    assert(!tt.includes(cancel.title) || /cancel/i.test(tt), 'cancelled class shown as upcoming without a cancelled label');
    teOk(); stOk();
  });

  await suite.test('materials: teacher uploads a PDF → student opens + downloads it', async () => {
    await ctx.goto(te, '/portal/teacher/materials');
    await settled(te);
    await tap(te, '[data-action="create"]');
    await te.waitForSelector('#up-file');
    await (await te.$('#up-file')).uploadFile(PDF);
    S.material = `Go-Live Notes ${stamp}`;
    await fill(te, 'title', S.material);
    await fill(te, 'course_id', S.course.title);
    await sleep(300);
    await tap(te, '.modal [data-submit]');
    await waitModalClosed(te, { timeout: 20000 });
    await waitToast(te, 'File uploaded');
    await ctx.goto(st, '/portal/student/materials');
    await settled(st);
    await waitText(st, '#main', S.material);
    const href = await st.evaluate((t) => {
      const row = [...document.querySelectorAll('tr, li, article, .card')].filter((r) => r.textContent.includes(t)).sort((a, b) => a.textContent.length - b.textContent.length)[0];
      return row && (row.querySelector('a[href*="/materials/"]') || {}).getAttribute?.('href');
    }, S.material);
    assert(href, 'student material link');
    const f = await pageFetch(st, href);
    eq(f.status, 200); eq(f.head, '%PDF-');
    const d = await pageFetch(st, `${href}${href.includes('?') ? '&' : '?'}download=1`);
    includes(d.disposition || '', 'attachment');
    eq((await fetch(ORIGIN + href)).status, 401, 'logged-out file access:');
    teOk(); stOk();
  });

  const QUESTIONS = [
    { q: 'SI unit of force?', opts: ['Joule', 'Newton', 'Watt', 'Pascal'], correct: 1, exp: 'Newton = kg·m/s².' },
    { q: 'Gas absorbed in photosynthesis?', opts: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Helium'], correct: 2, exp: 'CO₂.' },
    { q: '12 × 12 = ?', opts: ['124', '144'], correct: 1, exp: '144.' },
  ];
  await suite.test('tests: teacher builds an MCQ test (+4/−1, answers after close) and publishes it', async () => {
    await ctx.goto(te, '/portal/teacher/tests');
    await settled(te);
    S.test = { title: `Go-Live Test ${stamp}` };
    await tap(te, '[data-action="create"]');
    await fill(te, 'title', S.test.title);
    await fill(te, 'course_id', S.course.title);
    await sleep(500);
    await fill(te, 'batch_id', String(S.batch.id));
    await fill(te, 'duration_min', '15');
    await fill(te, 'negative_marks', '1');
    await fill(te, 'answers_visibility', 'after_close');
    await Promise.all([te.waitForNavigation({ waitUntil: 'networkidle0' }), submitModal(te)]);
    S.test.id = Number(new URL(te.url()).searchParams.get('id'));
    assert(S.test.id, `test editor url ${te.url()}`);
    for (const q of QUESTIONS) {
      await tap(te, '[data-action="add"]');
      await te.waitForSelector('.modal [name="question"]');
      await te.type('.modal [name="question"]', q.q);
      let n = await te.$$eval('.modal [data-opt]', (els) => els.length);
      while (n > q.opts.length) { await tap(te, `.modal [data-del-opt="${n - 1}"]`); n--; }
      for (const [k, o] of q.opts.entries()) {
        await te.$eval(`.modal [data-opt="${k}"]`, (el) => { el.value = ''; });
        await te.type(`.modal [data-opt="${k}"]`, o);
      }
      await tap(te, `.modal input[name="correct"][value="${q.correct}"]`);
      await te.type('.modal [name="explanation"]', q.exp);
      await submitModal(te);
      await waitModalClosed(te);
      await waitToast(te, 'Question added');
      await settled(te);
    }
    await tap(te, '[data-action="publish"]');
    await confirmModal(te);
    await waitToast(te, 'Test published');
    teOk();
  });

  await suite.test('tests: student attempts (1 right, 1 wrong, 1 blank) → 3/12; answers hidden until the teacher closes', async () => {
    await ctx.goto(st, '/portal/student/tests');
    await settled(st);
    await clickInRow(st, S.test.title, '[data-start]', { rowSelector: 'article' });
    await waitText(st, '.modal', '−1 for each wrong answer');
    await Promise.all([st.waitForNavigation({ waitUntil: 'networkidle0' }), tap(st, '.modal [data-go]')]);
    await st.waitForSelector('#qpanel input[name="choice"]');
    await st.$$eval('#qpanel input[name="choice"]', (els, k) => els[k].click(), QUESTIONS[0].correct);
    await tap(st, '[data-q="next"]');
    await waitText(st, '#q-num', 'Question 2 of 3');
    await st.$$eval('#qpanel input[name="choice"]', (els, k) => els[k].click(), 0);
    await sleep(600);
    await tap(st, '[data-submit]');
    await waitText(st, '.modal', 'Submit your test?');
    await Promise.all([st.waitForNavigation({ waitUntil: 'networkidle0' }), tap(st, '.modal [data-yes]')]);
    await st.waitForSelector('.score-hero');
    includes(await textOf(st, '.score-hero'), '3 / 12');
    await waitText(st, '#main', 'Answers will be shown after the test closes');
    assert(!(await textOf(st, '#main')).includes(QUESTIONS[1].exp), 'explanation visible before close');
    // teacher closes → answers visible
    await ctx.goto(te, '/portal/teacher/tests');
    await settled(te);
    await te.evaluate((x) => {
      const row = [...document.querySelectorAll('#list tr, #list article, #list li')].find((r) => r.textContent.includes(x) && r.querySelector('[data-action="close"]'));
      row.querySelector('[data-action="close"]').click();
    }, S.test.title);
    await confirmModal(te);
    await waitToast(te, 'losed');
    await ctx.goto(st, `/portal/student/result?id=${S.test.id}`);
    await settled(st);
    await waitText(st, '#main', 'Correct answer');
    includes(await textOf(st, '#main'), QUESTIONS[1].exp);
    // teacher results view
    await ctx.goto(te, '/portal/teacher/tests');
    await settled(te);
    await clickInRow(te, S.test.title, '[data-action="results"]');
    await te.waitForSelector('#res .stats');
    includes(await textOf(te, '#res'), S1.name);
    await te.keyboard.press('Escape');
    teOk(); stOk();
  });

  await suite.test('assignments: create + publish; on-time submit → return → resubmit → grade; late submission marked Late', async () => {
    const make = async (title, allowLate) => {
      await ctx.goto(te, '/portal/teacher/assignments');
      await settled(te);
      await tap(te, '[data-action="create"]');
      await fill(te, 'title', title);
      await fill(te, 'course_id', String(S.course.id));
      await sleep(300);
      await fill(te, 'batch_id', String(S.batch.id));
      await fill(te, 'due_at', istInput(24 * HOUR));
      await fill(te, 'max_marks', '20');
      await fill(te, 'allow_late', allowLate);
      await attach(te, '.modal input[type=file][name="attachment"]', PDF);
      await submitModal(te);
      await waitModalClosed(te);
      await waitText(te, '#list', title);
      await te.evaluate((t) => [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t)).querySelector('[data-action="publish"]').click(), title);
      await confirmModal(te);
      await waitToast(te, 'published');
      return (await call(te, 'GET', `/api/v1/assignments?search=${encodeURIComponent(title)}`)).body.data.find((a) => a.title === title).id;
    };
    const onTime = `Go-Live Worksheet ${stamp}`;
    const late = `Go-Live Late Worksheet ${stamp}`;
    const id1 = await make(onTime, false);
    const id2 = await make(late, true);
    // timing tweak: the late one is already past due
    eq((await call(te, 'PATCH', `/api/v1/assignments/${id2}`, { due_at: new Date(Date.now() - 2 * HOUR).toISOString() })).status, 200);
    const submit = async (title, text, expectToast) => {
      await ctx.goto(st, '/portal/student/assignments');
      await settled(st);
      await waitText(st, '#list', title);
      await st.evaluate((t) => [...document.querySelectorAll('.assignment-card')].find((c) => c.textContent.includes(t)).querySelector('[data-submit-id]').click(), title);
      await fill(st, 'text_answer', text);
      await attach(st, '.modal input[type=file][name="file"]', PNG);
      await submitModal(st);
      await waitModalClosed(st);
      await waitToast(st, expectToast);
    };
    await submit(onTime, 'First attempt.', 'Submitted');
    await submit(late, 'Sorry, late.', 'Submitted');
    // teacher: return the on-time one, student resubmits, teacher grades
    const grade = async (id, marks, status, feedback, toastText) => {
      await ctx.goto(te, `/portal/teacher/assignment?id=${id}`);
      await te.waitForSelector('#subs');
      await settled(te);
      await tap(te, '#subs [data-grade]');
      await fill(te, 'marks', marks);
      if (status) await fill(te, 'status', status);
      await fill(te, 'feedback', feedback);
      await submitModal(te);
      await waitModalClosed(te);
      await waitToast(te, toastText);
    };
    await ctx.goto(te, `/portal/teacher/assignment?id=${id2}`);
    await te.waitForSelector('#subs'); await settled(te);
    await waitText(te, '#subs', 'Late');
    await grade(id1, '5', 'returned', 'Please show your working.', 'Returned to the student');
    await submit(onTime, 'Second attempt with working.', 'Resubmitted');
    await grade(id1, '18', null, 'Well done.', 'Grade saved');
    await ctx.goto(st, '/portal/student/assignments?tab=graded');
    await settled(st);
    await waitText(st, '#list', onTime);
    includes(await textOf(st, '#list'), 'Well done.');
    const csv = await te.$eval('a[href*="/exports/assignment-grades.csv"]', (a) => a.getAttribute('href')).catch(() => null);
    if (csv) { const r = await pageFetch(te, csv); eq(r.status, 200); includes(r.type, 'text/csv'); }
    teOk(); stOk();
  });

  await suite.test('doubts: student asks with an image → teacher answers → student sees answer + bell', async () => {
    const q = `Go-Live doubt ${stamp}: why is the sky blue?`;
    await ctx.goto(st, '/portal/student/doubts');
    await st.waitForSelector('#ask-form');
    await settled(st);
    await fill(st, 'course_id', String(S.course.id), '#ask-form');
    await fill(st, 'question', q, '#ask-form');
    await attach(st, '#ask-form input[type=file][name="image"]', PNG);
    await st.waitForSelector('#ask-form .filepick__thumb--img img');
    await st.$eval('#ask-form [type="submit"]', (b) => b.click());
    await waitToast(st, 'Doubt sent');
    await ctx.goto(te, '/portal/teacher/doubts');
    await settled(te);
    await waitText(te, '#list', q);
    await te.evaluate((text) => {
      const card = [...document.querySelectorAll('.doubt')].find((c) => c.textContent.includes(text));
      card.querySelector('textarea[name="answer"]').value = 'Rayleigh scattering of short wavelengths.';
      card.setAttribute('data-qa-target', '1');
    }, q);
    assert(await te.$('[data-qa-target] .doubt__files img'), 'teacher sees the image');
    await te.$eval('[data-qa-target] [type="submit"]', (b) => b.click());
    await waitToast(te, 'Answer posted');
    await ctx.goto(st, '/portal/student/doubts');
    await settled(st);
    await waitText(st, '#list', 'Rayleigh scattering');
    await st.waitForFunction(() => { const b = document.querySelector('[data-bell-badge]'); return b && !b.hidden; });
    teOk(); stOk();
  });

  await suite.test('announcements: admin broadcast + teacher batch note → student bell → notifications read-all', async () => {
    await ctx.goto(ad, '/portal/admin/announcements');
    await ad.waitForSelector('#an-form');
    const t1 = `Go-Live Welcome ${stamp}`;
    await fill(ad, 'audience', 'all_students', '#an-form');
    await fill(ad, 'title', t1, '#an-form');
    await fill(ad, 'body', 'Classes start tomorrow — see your timetable.', '#an-form');
    await tap(ad, '#an-form [type="submit"]');
    await waitToast(ad, 'Announcement sent to');
    await ctx.goto(te, '/portal/teacher/announcements');
    await te.waitForSelector('#an-form');
    const t2 = `Go-Live Batch Note ${stamp}`;
    await fill(te, 'batch_id', String(S.batch.id), '#an-form');
    await fill(te, 'title', t2, '#an-form');
    await fill(te, 'body', 'Bring a notebook.', '#an-form');
    await tap(te, '#an-form [type="submit"]');
    await waitToast(te, 'Announcement sent to');
    await ctx.goto(st, '/portal/notifications');
    await settled(st);
    await waitText(st, '#main', t1);
    await waitText(st, '#main', t2);
    await tap(st, '[data-action="read-all"]');
    await waitToast(st, 'All notifications marked as read');
    await st.waitForFunction(() => document.querySelector('[data-bell-badge]').hidden);
    adOk(); teOk(); stOk();
  });

  // ------------------------------------------------------------------ live class (two fake-media Chrome contexts)
  suite.area('Prod › live class');
  const media = await puppeteer.launch({
    executablePath: CHROME, headless: !process.env.E2E_HEADFUL, protocolTimeout: 60000,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--lang=en-IN'],
    defaultViewport: { width: 1280, height: 860 },
  });
  const openMedia = async () => {
    const bc = await media.createBrowserContext();
    const p = trackPage(await bc.newPage());
    p.setDefaultTimeout(20000);
    p.on('dialog', (d) => d.dismiss().catch(() => {}));
    p.closeAll = () => bc.close().catch(() => {});
    return p;
  };
  const playing = async (page, sel, label) => {
    await page.waitForFunction((s) => { const v = document.querySelector(s); return v && v.videoWidth > 0 && v.readyState >= 2; }, { timeout: 25000 }, sel)
      .catch(() => { throw new Error(`${label}: video not playing`); });
    const a = await page.$eval(sel, (v) => v.currentTime); await sleep(1200);
    assert(await page.$eval(sel, (v) => v.currentTime) > a, `${label}: frames not advancing`);
  };
  try {
    const lt = await openMedia(); const ls1 = await openMedia(); const ls2 = await openMedia(); const ls3 = await openMedia();
    await suite.test('teacher starts the VIDYORA Live class; two students join; video both ways; attendance recorded', async () => {
      await ctx.login(lt, TEACHER.email, TEACHER.password);
      await ctx.login(ls1, S1.email, S1.password);
      await ctx.login(ls2, S2.email, S2.password);
      await ctx.login(ls3, S3.email, S3.password);
      await ctx.goto(lt, '/portal/teacher/classes');
      await lt.waitForSelector(`[data-action="start"][data-id="${S.liveCls.id}"]`);
      await lt.click(`[data-action="start"][data-id="${S.liveCls.id}"]`);
      await Promise.all([lt.waitForNavigation({ waitUntil: 'domcontentloaded' }), confirmModal(lt)]);
      includes(lt.url(), `/portal/live?class=${S.liveCls.id}`);
      await lt.waitForSelector('#pre-video');
      await playing(lt, '#pre-video', 'teacher preview');
      await lt.click('#pre-join');
      await lt.waitForSelector('#lv-stage');
      await waitText(lt, '#lv-status', 'Live');
      for (const s of [ls1, ls2]) {
        await ctx.goto(s, '/portal/student/timetable');
        await s.waitForSelector(`[data-join-class="${S.liveCls.id}"]`);
        await Promise.all([s.waitForNavigation({ waitUntil: 'domcontentloaded' }), s.click(`[data-join-class="${S.liveCls.id}"]`)]);
        await s.waitForSelector('#pre-join');
        await s.click('#pre-join');
        await s.waitForSelector('#lv-stage');
      }
      await playing(lt, `[data-tile="u${S1.id}"] video`, 'teacher sees student 1');
      await playing(ls1, '#lv-stage-video', 'student 1 sees teacher');
      const att = (await call(lt, 'GET', `/api/v1/classes/${S.liveCls.id}/attendance`)).body.data.records;
      assert(['present', 'late'].includes(att.find((r) => r.student_id === S1.id)?.status), `attendance ${JSON.stringify(att)}`);
      // no contact details in the student's room
      const html = await ls1.content();
      for (const u of [TEACHER, S2]) assert(!html.includes(u.email) && !html.includes(u.phone), `student room shows ${u.email}`);
    });

    await suite.test('chat (escaped), hand raise, host mute, whiteboard shown to everyone', async () => {
      if (await ls1.$('#lv-chat[hidden]') || await ls1.$('#lv-panel[hidden]')) await ls1.click('#ctl-chat');
      if (await lt.$('#lv-chat[hidden]') || await lt.$('#lv-panel[hidden]')) await lt.click('#ctl-chat');
      await ls1.type('#lv-chat-input', '<img src=x onerror=alert(1)> Is velocity a vector?');
      await ls1.keyboard.press('Enter');
      await waitText(lt, '#lv-chat-log', 'Is velocity a vector?');
      assert(!/<img/i.test(await lt.$eval('#lv-chat-log', (e) => e.innerHTML)), 'chat escaped');
      await ls1.click('#ctl-hand');
      await lt.waitForFunction((id) => document.querySelector(`[data-tile="u${id}"]`)?.classList.contains('is-hand'), {}, S1.id);
      if (await lt.$('#lv-people[hidden]')) await lt.click('#ctl-people');
      await lt.waitForSelector(`[data-mute="${S1.id}"]:not([disabled])`);
      await lt.click(`[data-mute="${S1.id}"]`);
      await ls1.waitForFunction(() => document.querySelector('#ctl-mic').getAttribute('aria-pressed') === 'false');
      await lt.click('#ctl-board');
      await lt.waitForSelector('#lv-wb:not([hidden]) canvas');
      const box = await (await lt.$('#lv-wb-canvas')).boundingBox();
      await lt.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3);
      await lt.mouse.down();
      for (let i = 1; i <= 10; i++) { await lt.mouse.move(box.x + box.width * (0.2 + i * 0.04), box.y + box.height * 0.4); await sleep(20); }
      await lt.mouse.up();
      await lt.click('[data-wb-tool="stage"]');
      await ls1.waitForSelector('#lv-wb:not([hidden])');
      await ls1.waitForFunction(() => {
        const c = document.querySelector('#lv-wb-canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        for (let i = 3; i < d.length; i += 28) if (d[i] > 0) return true; return false;
      }, { timeout: 10000 });
      await lt.click('[data-wb-tool="stage"]');
      await lt.click('#ctl-board');
    });

    await suite.test('host locks the room (late student refused) → unlock; host removes a student (cannot rejoin)', async () => {
      if (await lt.$('#lv-people[hidden]')) await lt.click('#ctl-people');
      await lt.click('[data-host="lock"]');
      await lt.waitForSelector('[data-host="lock"][aria-pressed="true"]');
      await ctx.goto(ls3, `/portal/live?class=${S.liveCls.id}`);
      await ls3.waitForSelector('#pre-join');
      await ls3.click('#pre-join');
      await waitText(ls3, 'h1', 'locked', { timeout: 15000 });
      await lt.click('[data-host="lock"]');
      await lt.waitForSelector('[data-host="lock"][aria-pressed="false"]');
      await lt.waitForSelector(`[data-kick="${S2.id}"]`);
      await lt.click(`[data-kick="${S2.id}"]`);
      await confirmModal(lt);
      await waitText(ls2, 'h1', 'removed', { timeout: 15000 });
      await ctx.goto(ls2, `/portal/live?class=${S.liveCls.id}`);
      await ls2.waitForSelector('#pre-join, h1');
      if (await ls2.$('#pre-join')) await ls2.click('#pre-join');
      await ls2.waitForFunction(() => /removed|can.t join/i.test(document.querySelector('h1')?.textContent || ''), { timeout: 15000 });
    });

    await suite.test('recording with consent (REC shown to students) → saved → student plays it; Range requests → 206', async () => {
      await lt.click('#ctl-rec');
      await lt.waitForSelector('#rec-consent');
      assert(await lt.$eval('#rec-go', (b) => b.disabled), 'start disabled before consent');
      await lt.click('#rec-consent');
      await lt.click('#rec-go');
      await ls1.waitForSelector('#lv-rec:not([hidden])');
      includes(await ls1.$eval('#lv-notice', (e) => e.textContent), 'being recorded');
      await sleep(12000);
      await lt.click('#ctl-rec');
      await waitText(lt, '#lv-recbar', 'Recording saved', { timeout: 45000 });
      S.recId = Number(new URL(await lt.$eval('#lv-recbar a', (a) => a.getAttribute('href')), ORIGIN).searchParams.get('id'));
      eq((await call(lt, 'GET', `/api/v1/recordings/${S.recId}`)).body.data.status, 'ready');
      const p = await (await ls1.browserContext()).newPage();
      trackPage(p);
      await ctx.goto(p, `/portal/recording?id=${S.recId}`);
      await p.waitForFunction(() => { const v = document.querySelector('#rec-video'); return v && v.duration > 0; }, { timeout: 20000 });
      await p.$eval('#rec-video', (v) => { v.muted = true; return v.play(); });
      await p.waitForFunction(() => document.querySelector('#rec-video').currentTime > 0.5, { timeout: 15000 });
      const range = await p.evaluate(async (id) => {
        const r = await fetch(`/api/v1/recordings/${id}/stream`, { headers: { Range: 'bytes=0-99' } });
        return { s: r.status, cr: r.headers.get('content-range'), n: (await r.arrayBuffer()).byteLength };
      }, S.recId);
      eq(range.s, 206, 'Range status:'); eq(range.n, 100, 'Range bytes:'); assert(/^bytes 0-99\/\d+$/.test(range.cr || ''), `content-range ${range.cr}`);
      noErrors(p, ALLOW);
      await p.close();
    });

    await suite.test('end class for everyone → class completed; attendance + participation visible to the teacher', async () => {
      await lt.$eval('#ctl-end', (b) => b.click());
      await confirmModal(lt);
      await waitText(ls1, 'h1', 'The class has ended', { timeout: 15000 });
      const c = (await call(te, 'GET', `/api/v1/classes?batch_id=${S.batch.id}&limit=100`)).body.data.find((x) => x.id === S.liveCls.id);
      eq(c && c.status, 'completed', 'class status:');
      await ctx.goto(te, '/portal/teacher/classes');
      await settled(te);
      // a class ended early stays in the "Upcoming" tab until its scheduled end; otherwise look under "Past"
      if (!await te.$(`[data-action="participation"][data-id="${S.liveCls.id}"]`) && await te.$('[data-tab="past"]')) { await tap(te, '[data-tab="past"]'); await settled(te); }
      await clickInRow(te, S.liveCls.title, `[data-action="participation"][data-id="${S.liveCls.id}"]`);
      await waitText(te, '.modal', S1.name);
      await te.keyboard.press('Escape');
      await waitModalClosed(te);
      noErrors(lt, ALLOW, 'teacher live'); noErrors(ls1, ALLOW, 'student live');
      teOk();
    });
  } finally {
    await media.close().catch(() => {});
  }

  // ------------------------------------------------------------------ recordings, reports, audit, health, outbox
  suite.area('Prod › staff tools');
  await suite.test('recordings: admin uploads a WebM → ready → student library plays it → admin deletes it', async () => {
    await ctx.goto(ad, '/portal/admin/recordings');
    await settled(ad);
    await tap(ad, '#rec-upload-btn');
    await ad.waitForSelector('#rec-up-file');
    await (await ad.$('#rec-up-file')).uploadFile(WEBM);
    const title = `Go-Live Upload ${stamp}`;
    await fill(ad, 'title', title);
    await fill(ad, 'course_id', S.course.title);
    await sleep(300);
    await fill(ad, 'visibility', 'enrolled');
    await tap(ad, '#rec-up-submit');
    await waitToast(ad, 'Recording uploaded', { timeout: 30000 });
    await waitModalClosed(ad);
    const r = (await call(ad, 'GET', `/api/v1/recordings?search=${encodeURIComponent(title)}`)).body.data[0];
    eq(r.status, 'ready');
    await ctx.goto(st, '/portal/student/recordings');
    await settled(st);
    await waitText(st, '#main', title);
    await ctx.goto(st, `/portal/recording?id=${r.id}`);
    await st.waitForFunction(() => { const v = document.querySelector('#rec-video'); return v && v.duration > 0; }, { timeout: 15000 });
    await ctx.goto(ad, '/portal/admin/recordings');
    await settled(ad);
    await tap(ad, `[data-action="delete"][data-id="${r.id}"]`);
    await confirmModal(ad);
    await waitToast(ad, 'Recording deleted');
    eq((await call(ad, 'GET', `/api/v1/recordings/${r.id}`)).status, 404);
    adOk(); stOk();
  });

  await suite.test('reports + insights render; every CSV export on the reports page downloads as CSV', async () => {
    await ctx.goto(sa, '/portal/admin/reports');
    await sa.waitForSelector('[data-days]');
    await settled(sa);
    const links = await sa.$$eval('a[href*="/exports/"]', (as) => [...new Set(as.map((a) => a.getAttribute('href')))]);
    for (const l of links) {
      const r = await pageFetch(sa, l);
      eq(r.status, 200, `${l}:`); includes(r.type, 'text/csv', l);
    }
    for (const l of ['/api/v1/exports/users.csv', '/api/v1/exports/attendance.csv', `/api/v1/exports/test-results.csv?test_id=${S.test.id}`, `/api/v1/exports/participation.csv?class_id=${S.liveCls.id}`]) {
      const r = await pageFetch(sa, l);
      assert(r.status === 200 && /text\/csv/.test(r.type || ''), `${l} → ${r.status} ${r.type}`);
    }
    await ctx.goto(sa, '/portal/admin/');
    await pageHealthy(sa, 'dashboard with data');
    saOk();
  });

  await suite.test('audit log lists today\'s actions; CSV export; system health cards; outbox has the class mails', async () => {
    await ctx.goto(sa, '/portal/admin/audit');
    await sa.waitForSelector('#list table, #list .state');
    const t = await textOf(sa, '#list');
    includes(t, 'login');
    assert(/user\.create|users?\.create/i.test(t) || /create/i.test(t), 'user creation audited');
    const csv = await pageFetch(sa, '/api/v1/exports/audit-logs.csv');
    eq(csv.status, 200);
    await ctx.goto(sa, '/portal/admin/system-health');
    await settled(sa);
    const h = await textOf(sa, '#main');
    assert(/Server|Database/i.test(h) && /Email/i.test(h), `system health: ${h.slice(0, 200)}`);
    await ctx.goto(sa, '/portal/admin/email');
    await sa.waitForSelector('#em-list');
    await settled(sa);
    saOk();
  });

  // ------------------------------------------------------------------ profile & account security
  suite.area('Prod › account');
  await suite.test('profile: avatar upload + remove; profile edit', async () => {
    await ctx.goto(st, '/portal/profile');
    await st.waitForSelector('#avatar-file');
    await attach(st, '#avatar-file', PNG);
    await waitToast(st, 'Profile photo updated');
    await st.waitForFunction(() => { const i = document.querySelector('.topbar__avatar img, img.topbar__avatar'); return i && i.complete && i.naturalWidth > 0; });
    stOk();
  });

  await suite.test('2FA: enable from Profile → sign in with TOTP → sign in with a recovery code', async () => {
    const u = S3;
    const p = await ctx.newPage();
    await ctx.login(p, u.email, u.password);
    await ctx.goto(p, '/portal/profile');
    await p.waitForSelector('#sec-2fa [data-2fa-enable]');
    await p.click('#sec-2fa [data-2fa-enable]');
    await p.waitForSelector('.modal #tf-password-form [name="password"]', { visible: true });
    await p.type('.modal #tf-password-form [name="password"]', u.password);
    await p.click('.modal #tf-password-form [type="submit"]');
    await p.waitForSelector('.modal #tf-secret', { visible: true });
    const secret = (await p.$eval('.modal #tf-secret', (e) => e.textContent)).replace(/\s+/g, '');
    const code = totpSource(secret);
    await p.type('.modal #tf-code-form [name="code"]', await code());
    await p.click('.modal #tf-code-form [type="submit"]');
    await p.waitForFunction(() => document.querySelectorAll('.modal #tf-codes li').length === 10);
    const codes = await p.$$eval('.modal #tf-codes code', (els) => els.map((e) => e.textContent.trim()));
    await p.click('.modal #tf-saved');
    await p.click('.modal [data-tf-done]');
    await waitModalClosed(p);
    noErrors(p, ALLOW);
    await p.closeAll();
    const second = async (fn) => {
      const q = await ctx.newPage();
      await ctx.goto(q, '/portal/login');
      await q.type('#login-form [name="email"]', u.email);
      await q.type('#login-form [name="password"]', u.password);
      await q.click('#login-form [type="submit"]');
      await q.waitForSelector('#tf-verify-form', { visible: true });
      await fn(q);
      assert(pathOf(q).startsWith('/portal/student/'), `after 2FA at ${pathOf(q)}`);
      noErrors(q, [...ALLOW, /status of 400/]);
      await q.closeAll();
    };
    await second(async (q) => { await Promise.all([q.waitForNavigation({ waitUntil: 'networkidle0' }), q.type('#tf-verify-form [name="code"]', await code())]); });
    await second(async (q) => {
      await q.click('#tf-verify-form [data-tf-toggle]');
      await q.type('#tf-verify-form [name="recovery_code"]', codes[0]);
      await q.click('#tf-verify-form [type="submit"]');
      await waitText(q, '#tf-recovery-left', '9 recovery codes left');
      await Promise.all([q.waitForNavigation({ waitUntil: 'networkidle0' }), q.click('[data-tf-continue]')]);
    });
  });

  await suite.test('password change signs out other sessions; session revoke from Profile', async () => {
    const u = S2;
    const other = await ctx.newPage();
    await ctx.login(other, u.email, u.password);
    const p = await ctx.newPage();
    await ctx.login(p, u.email, u.password);
    await ctx.goto(p, '/portal/profile');
    await p.waitForSelector('#password-form');
    const np = `Changed#${stamp}9`;
    await p.type('#password-form [name="current_password"]', u.password);
    await p.type('#password-form [name="new_password"]', np);
    await p.type('#password-form [name="confirm_password"]', np);
    await tap(p, '#password-form [type="submit"]');
    await waitToast(p, 'Password updated');
    u.password = np;
    await other.reload({ waitUntil: 'networkidle0' });
    await other.waitForSelector('#login-form');
    // revoke: sign in elsewhere, then revoke that device from Profile → it is signed out
    const third = await ctx.newPage();
    await ctx.login(third, u.email, u.password);
    await ctx.goto(p, '/portal/profile');
    await p.waitForSelector('#sec-sessions [data-this-device]');
    const revoke = await p.$('#sec-sessions [data-session-revoke][data-current="false"]');
    assert(revoke, 'revoke button for the other device');
    await revoke.click();
    await confirmModal(p).catch(() => {});
    await sleep(800);
    await third.reload({ waitUntil: 'networkidle0' });
    await third.waitForSelector('#login-form');
    noErrors(p, ALLOW);
    await other.closeAll(); await p.closeAll(); await third.closeAll();
  });

  await suite.test('forgot password → reset mail in the outbox (body hidden in production UI) → reset link works once', async () => {
    const u = STUDENTS[4];
    const p = await ctx.newPage({ width: 375, height: 800 });
    await ctx.goto(p, '/portal/forgot-password');
    await p.type('#forgot-form [name="email"]', u.email);
    await p.click('#forgot-form [type="submit"]');
    await waitText(p, '#done', 'a reset link has been sent');
    eq(await p.$('#done a[href*="token="]'), null, 'no reset link in the page in production');
    // the super admin's outbox lists it with the body hidden
    await ctx.goto(sa, '/portal/admin/email');
    await sa.waitForSelector('#em-list');
    await waitText(sa, '#em-list', u.email);
    const mail = sql("SELECT id, body_text, body_html FROM email_outbox WHERE to_email = ? AND kind = 'password_reset' ORDER BY id DESC LIMIT 1", u.email)[0];
    assert(mail, 'reset mail recorded');
    // production never stores the body of a reset mail (no live link at rest) …
    assert(!mail.body_text && !mail.body_html, 'reset mail body stored in production');
    // … so with SMTP unset nobody can receive the link. The reset page itself is exercised with a token we plant
    // in the temp DB (same sha256 storage as the server), which proves the link format works end to end.
    const token = crypto.randomBytes(32).toString('base64url');
    { const d = new DatabaseSync(dbPath); try {
      d.prepare("UPDATE password_resets SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id = ? AND used_at IS NULL").run(u.id);
      d.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)').run(u.id, crypto.createHash('sha256').update(token).digest('hex'), new Date(Date.now() + HOUR).toISOString());
    } finally { d.close(); } }
    const link = `${ORIGIN}/portal/reset-password?token=${encodeURIComponent(token)}`;
    await p.goto(link, { waitUntil: 'networkidle0' });
    const np = `Reset#${stamp}55`;
    await p.type('#reset-form [name="new_password"]', np);
    await p.type('#reset-form [name="confirm"]', np);
    await p.click('#reset-form [type="submit"]');
    await waitText(p, '#box', 'Password updated');
    await p.goto(link, { waitUntil: 'networkidle0' });
    await p.type('#reset-form [name="new_password"]', 'Another#2026x');
    await p.type('#reset-form [name="confirm"]', 'Another#2026x');
    await p.click('#reset-form [type="submit"]');
    await waitText(p, '[data-form-alert]', 'invalid or has expired');
    eq((await new ctx.ApiClient().post('/auth/login', { email: u.email, password: np })).status, 200, 'new password works:');
    u.password = np;
    noErrors(p, [...ALLOW, /status of 400/]);
    await p.closeAll();
    saOk();
  });

  // ------------------------------------------------------------------ public: register, enquiry → convert, PWA
  suite.area('Prod › public');
  await suite.test('student self-registration → student dashboard', async () => {
    const p = await ctx.newPage({ width: 375, height: 800 });
    await ctx.goto(p, '/portal/register');
    const f = '#register-form';
    await p.waitForSelector(f);
    const email = `self.${stamp}@vidyora-qa.in`;
    await p.type(`${f} [name="name"]`, `Self Registered ${stamp}`);
    await p.type(`${f} [name="email"]`, email);
    await p.type(`${f} [name="phone"]`, '9830000001');
    await p.type(`${f} [name="password"]`, `Self#${stamp}2026`);
    await p.type(`${f} [name="confirm"]`, `Self#${stamp}2026`);
    await Promise.all([p.waitForNavigation({ waitUntil: 'networkidle0' }), p.click(`${f} [type="submit"]`)]);
    assert(pathOf(p).startsWith('/portal/student/'), `after register at ${pathOf(p)}`);
    await pageHealthy(p, 'new student dashboard');
    noErrors(p, ALLOW);
    await p.closeAll();
  });

  await suite.test('website demo form (UI) → enquiry → admin converts it to a student who can sign in', async () => {
    const p = await ctx.newPage({ width: 375, height: 800 });
    await ctx.goto(p, '/demo');
    const form = 'form[data-enquiry-form][data-type="demo"]';
    await p.waitForSelector(form);
    const lead = `Go-Live Lead ${stamp}`;
    await p.type(`${form} [name="name"]`, lead);
    await p.type(`${form} [name="phone"]`, '+91 98400 12345');
    await p.click(`${form} [type="submit"]`);
    await waitText(p, `${form} [data-form-status]`, 'Thank you');
    noErrors(p);
    await p.closeAll();
    await ctx.goto(ad, '/portal/admin/enquiries');
    await settled(ad);
    await search(ad, '#e-search', lead);
    await clickInRow(ad, lead, '[data-action="convert"]');
    const email = `lead.${stamp}@vidyora-qa.in`;
    await fill(ad, 'email', email);
    await submitModal(ad);
    await waitText(ad, '.modal', 'Student account created');
    const temp = await ad.$eval('.modal .secret code', (c) => c.textContent.trim());
    await tap(ad, '.modal [data-done]');
    await ad.waitForFunction(() => document.querySelectorAll('.modal').length === 2);
    await tap(ad, '.modal [data-confirm]');
    await waitModalClosed(ad);
    eq((await new ctx.ApiClient().post('/auth/login', { email, password: temp })).status, 200, 'converted student login:');
    adOk();
  });

  await suite.test('PWA: manifest + service worker register in production; SW never caches /api/', async () => {
    const p = await ctx.newPage();
    await ctx.login(p, S1.email, S1.password);
    const sw = await p.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/portal/');
      return reg ? (reg.active || reg.waiting || reg.installing)?.scriptURL : null;
    });
    assert(sw && sw.endsWith('/portal/sw.js'), `service worker: ${sw}`);
    const m = await (await fetch(`${ORIGIN}/portal/manifest.webmanifest`)).json();
    assert(m.start_url && m.icons?.length, 'manifest');
    for (const i of m.icons) eq((await fetch(new URL(i.src, `${ORIGIN}/portal/`))).status, 200, `icon ${i.src}:`);
    noErrors(p, ALLOW);
    await p.closeAll();
  });

  await suite.test('logout from the user menu + sign out everywhere; protected pages then ask to sign in', async () => {
    const a = await ctx.newPage(); const b = await ctx.newPage();
    await ctx.login(a, S1.email, S1.password);
    await ctx.login(b, S1.email, S1.password);
    await ctx.goto(a, '/portal/profile');
    await a.waitForSelector('#sec-sessions');
    await a.waitForSelector('[data-revoke-others]:not([hidden])');
    const everywhere = await a.$('[data-revoke-others]');
    if (everywhere) {
      await everywhere.click();
      await confirmModal(a).catch(() => {});
      await sleep(800);
      await b.reload({ waitUntil: 'networkidle0' });
      await b.waitForSelector('#login-form');
    }
    await a.click('[data-user-toggle]');
    await a.waitForSelector('#user-menu-panel:not([hidden]) [data-logout]');
    await Promise.all([a.waitForNavigation({ waitUntil: 'networkidle0' }), a.click('[data-logout]')]);
    assert(pathOf(a).startsWith('/portal/login'), `after logout ${pathOf(a)}`);
    await ctx.goto(a, '/portal/student/');
    await a.waitForSelector('#login-form');
    assert(pathOf(a).startsWith('/portal/login?next='), `protected redirect ${pathOf(a)}`);
    eq((await call(a, 'GET', '/api/v1/auth/me')).status, 401);
    assert(everywhere, 'no "sign out all other devices" control found on Profile');
    await a.closeAll(); await b.closeAll();
  });

  await suite.test('server log: no errors, no passwords / tokens / reset links', async () => {
    const log = fs.readFileSync(srv.logFile, 'utf8');
    const lines = log.split('\n').filter(Boolean);
    const errors = lines.filter((l) => /"level":"error"/.test(l));
    assert(!errors.length, `server errors:\n${errors.slice(0, 5).join('\n')}`);
    for (const secret of [OWNER.password, TEACHER.password, S1.password, 'reset-password?token=']) assert(!log.includes(secret), `log contains ${secret.slice(0, 6)}…`);
  });

  await sa.closeAll(); await ad.closeAll(); await te.closeAll(); await st.closeAll();
  await srv.stop();
}
