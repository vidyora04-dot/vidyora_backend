#!/usr/bin/env node
// VIDYORA browser end-to-end runner.
//  1. creates a temp dir with its own SQLite DB + uploads dir (never touches backend/data/vidyora.db)
//  2. resets + seeds that DB with backend/src/db/reset.js
//  3. starts the real server on an isolated port (E2E_PORT, else a free port picked by the OS)
//  4. drives the installed Google Chrome (headless) through every spec in ./specs
//  5. stops the server and deletes the temp dir
//
// Env: E2E_PORT (default: a free port picked automatically) · CHROME_PATH · E2E_HEADFUL=1 · E2E_ARTIFACTS (screenshots/logs dir, default qa/artifacts)
//      E2E_ONLY=website,auth (run only these spec files) · E2E_KEEP=1 (keep temp dir)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import puppeteer from 'puppeteer-core';
import { createSuite, trackPage, ensureDir, slug, sleep, PASSWORD, USERS, waitText } from './lib/harness.js';

const QA_ROOT = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(QA_ROOT, '..');
const BACKEND = path.join(PROJECT, 'backend');
/** A free loopback port chosen by the OS (so parallel runs never collide); never 5000. */
async function freePort() {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => { const { port: p } = srv.address(); srv.close(() => resolve(p)); });
    });
    if (port !== 5000) return port;
  }
}
const PORT = process.env.E2E_PORT ? Number(process.env.E2E_PORT) : await freePort();
const ORIGIN = `http://localhost:${PORT}`;
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ARTIFACTS = ensureDir(path.resolve(process.env.E2E_ARTIFACTS || path.join(QA_ROOT, 'artifacts')));
const SPECS = ['website', 'auth', 'superadmin', 'admin', 'teacher', 'student', 'v3', 'v3more', 'portal', 'live', 'recordings', 'ai', 'email', 'security', 'security2fa', 'resilience', 'integration', 'livesession', 'analytics', 'integrations', 'production-ready', 'coursebuilder'];

if (PORT === 5000) { console.error('Refusing to run on port 5000 (that is the live dev server).'); process.exit(2); }
if (!fs.existsSync(CHROME)) { console.error(`Chrome not found at ${CHROME}. Set CHROME_PATH.`); process.exit(2); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vidyora-e2e-'));
const BASE_ENV = {
  ...process.env,
  NODE_ENV: 'test',
  JWT_SECRET: 'e2e-only-secret-0123456789abcdef0123456789abcdef',
  ANTHROPIC_API_KEY: '', // AI stays switched off on the main isolated server (v3 spec checks the disabled state)
  ANTHROPIC_BASE_URL: '',
  DEV_RESET_LINKS: '1', // forgot-password returns dev_reset_url (loopback + non-production only, §21)
};
const NODE = process.execPath;
const nodeArgs = ['--disable-warning=ExperimentalWarning'];

let browser;
let shuttingDown = false;
const servers = []; // every isolated server started by this run (main + spec-specific ones)

async function stopServer(srv) {
  const proc = srv.proc;
  if (proc && proc.exitCode === null) {
    proc.kill('SIGTERM');
    await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(5000)]);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  }
}

async function cleanup() {
  shuttingDown = true;
  try { await browser?.close(); } catch { /* ignore */ }
  for (const srv of servers) await stopServer(srv);
  if (!process.env.E2E_KEEP) fs.rmSync(tmp, { recursive: true, force: true });
  else console.log(`Temp dir kept: ${tmp}`);
}

/**
 * Reset + seed a fresh DB in its own dir and start backend/src/server.js on `port` with BASE_ENV + extraEnv.
 * Logs go to <artifacts>/<logName>. Returns { name, origin, env, logFile, proc, stop() }.
 */
async function bootServer(name, extraEnv = {}, { port, logName = `server-${name}.log` } = {}) {
  const p = port || await freePort();
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...BASE_ENV, PORT: String(p), DB_PATH: path.join(dir, 'e2e.db'), UPLOADS_DIR: path.join(dir, 'uploads'), ...extraEnv };
  const reset = spawnSync(NODE, [...nodeArgs, 'src/db/reset.js'], { cwd: BACKEND, env, encoding: 'utf8' });
  if (reset.status !== 0) throw new Error(`db reset failed (${name}):\n${reset.stdout}\n${reset.stderr}`);
  if (!fs.existsSync(env.DB_PATH)) throw new Error(`reset did not create the temp DB (${name})`);
  const logFile = path.join(ARTIFACTS, logName);
  const log = fs.createWriteStream(logFile);
  const proc = spawn(NODE, [...nodeArgs, 'src/server.js'], { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.pipe(log);
  proc.stderr.pipe(log);
  const srv = { name, origin: `http://localhost:${p}`, env, logFile, proc };
  srv.stop = () => stopServer(srv);
  servers.push(srv);
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${srv.origin}/api/v1/health`);
      if (r.ok) break;
    } catch { /* not up yet */ }
    if (proc.exitCode !== null) throw new Error(`server ${name} exited (${proc.exitCode}); see ${logFile}`);
    if (i > 100) throw new Error(`server ${name} did not become healthy in 10 s`);
    await sleep(100);
  }
  return srv;
}

/** Tiny cookie-jar API client (used only for verification and timing tweaks, never instead of the UI). */
export class ApiClient {
  constructor(origin = ORIGIN) { this.cookie = ''; this.origin = origin; }
  async req(method, p, body) {
    // Load shedding (503 OVERLOADED / SERVICE_UNAVAILABLE + Retry-After) is transient: wait and retry like the portal does,
    // so a busy CI machine never fails a spec in its API setup steps.
    for (let i = 0; ; i++) {
      const res = await this.reqOnce(method, p, body);
      const code = res.body && res.body.error && res.body.error.code;
      if (res.status !== 503 || !['OVERLOADED', 'SERVICE_UNAVAILABLE'].includes(code) || i >= 5) return res;
      await sleep(Math.min(5000, (Number(res.retryAfter) || 1) * 1000));
    }
  }
  async reqOnce(method, p, body) {
    const r = await fetch(`${this.origin}/api/v1${p}`, {
      method,
      // Origin like a browser on the portal: the API rejects cookie-authenticated writes without a same-origin Origin (§21 CSRF).
      headers: { 'Content-Type': 'application/json', Origin: this.origin, ...(this.cookie ? { Cookie: this.cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = r.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    const json = await r.json().catch(() => null);
    return { status: r.status, body: json, data: json && json.data, retryAfter: r.headers.get('retry-after') };
  }
  get(p) { return this.req('GET', p); }
  post(p, b) { return this.req('POST', p, b ?? {}); }
  patch(p, b) { return this.req('PATCH', p, b); }
  put(p, b) { return this.req('PUT', p, b); }
  del(p) { return this.req('DELETE', p); }
  static async as(email, password = PASSWORD, origin = ORIGIN) {
    const c = new ApiClient(origin);
    const r = await c.post('/auth/login', { email, password });
    if (r.status !== 200) throw new Error(`api login ${email}: ${r.status} ${JSON.stringify(r.body)}`);
    return c;
  }
}

const SPEC_PROVIDER = { admin: 'jitsi', teacher: 'jitsi', student: 'jitsi' };
let providerNow = null;
async function setMeetingProvider(p) {
  if (providerNow === p) return;
  const su = await ApiClient.as('superadmin@vidyora.local');
  const r = await su.put('/settings/media', { meeting_provider: p });
  if (r.status !== 200) throw new Error(`set meeting_provider=${p}: ${r.status} ${JSON.stringify(r.body)}`);
  providerNow = p;
}

async function main() {
  console.log(`VIDYORA e2e — temp dir ${tmp}`);
  // 1 + 2. reset + seed the isolated DB, start the main server
  const main = await bootServer('main', {}, { port: PORT, logName: 'server.log' });
  console.log(`Server up at ${ORIGIN}`);

  // 3. browser (relaunched before the next spec if Chrome ever crashes, so one crash fails one spec, not the run)
  const launch = () => puppeteer.launch({
    executablePath: CHROME,
    headless: !process.env.E2E_HEADFUL,
    protocolTimeout: 30000,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions', '--lang=en-IN'],
    defaultViewport: { width: 1280, height: 900 },
  });
  browser = await launch();
  const watch = (b) => b.on('disconnected', () => { if (!shuttingDown) console.log(`  ⚠ Chrome disconnected during: ${(() => { try { return ctx.currentTest; } catch { return 'setup'; } })()}`); });
  watch(browser);

  const openPages = new Set();
  const state = {}; // data shared between specs (ids, names, …)
  const makeCtx = (srv) => { const ORIGIN = srv.origin; const ctx = {
    origin: ORIGIN,
    server: srv,
    tmp,
    env: srv.env,
    get browser() { return browser; },
    artifacts: ARTIFACTS,
    state,
    // ApiClient bound to this server's origin.
    ApiClient: class extends ApiClient {
      constructor(origin = ORIGIN) { super(origin); }
      static as(email, password = PASSWORD, origin = ORIGIN) { return ApiClient.as(email, password, origin); }
    },
    /** Start another isolated server (own DB, seeded) with extra env; stopped automatically at the end. */
    startServer: (name, extraEnv, opts) => bootServer(name, extraEnv, opts), // opts: { port } (production-ready uses 5221–5229)
    /** Same helpers bound to another server started with ctx.startServer(). */
    forServer: (other) => makeCtx(other),
    url: (p) => ORIGIN + p,
    /** New isolated browser context (own cookies) + tracked page. */
    async newPage({ width = 1280, height = 900 } = {}) {
      const bc = await browser.createBrowserContext();
      const page = trackPage(await bc.newPage());
      await page.setViewport({ width, height });
      page.setDefaultTimeout(15000);
      page.on('dialog', (d) => (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {}));
      // Popups (window.open / target=_blank) are captured in-page instead of really opening tabs, so the
      // suite never depends on the internet (meet.jit.si) and never races a second renderer. Specs assert
      // the URL the app tried to open via page.waitPopup(regex).
      await page.evaluateOnNewDocument(() => {
        window.__qaOpened = [];
        const rec = (u) => { if (u) window.__qaOpened.push(String(new URL(u, location.href))); };
        window.open = (u) => {
          rec(u);
          const loc = {};
          Object.defineProperty(loc, 'href', { set: rec, get: () => '' });
          return { closed: false, opener: null, close() { this.closed = true; }, focus() {}, location: loc };
        };
        document.addEventListener('click', (e) => {
          const a = e.target.closest && e.target.closest('a[target="_blank"]');
          if (a && !e.defaultPrevented) { e.preventDefault(); rec(a.href); }
        }, true);
      });
      page.waitPopup = async (re, timeout = 10000) => {
        const end = Date.now() + timeout;
        let seen = [];
        while (Date.now() < end) {
          seen = await page.evaluate(() => window.__qaOpened || []).catch(() => []);
          const hit = seen.find((u) => re.test(u));
          if (hit) return hit;
          await sleep(100);
        }
        throw new Error(`no popup matching ${re} (saw: ${seen.join(', ') || 'none'})`);
      };
      openPages.add(page);
      page.closeAll = async () => { openPages.delete(page); await bc.close().catch(() => {}); };
      return page;
    },
    /** Log in through the real login form. */
    async login(page, email, password = PASSWORD, { next } = {}) {
      await page.goto(ORIGIN + (next ? `/portal/login?next=${encodeURIComponent(next)}` : '/portal/login'), { waitUntil: 'networkidle0' });
      await page.waitForSelector('#login-form [name="email"]');
      await page.type('#login-form [name="email"]', email);
      await page.type('#login-form [name="password"]', password);
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle0' }),
        page.click('#login-form [type="submit"]'),
      ]);
      await page.waitForSelector('#main, .status-page', { timeout: 15000 });
      return page;
    },
    async session(role, opts = {}) {
      const page = await ctx.newPage(opts);
      await ctx.login(page, USERS[role] || role, opts.password);
      return page;
    },
    async goto(page, p) {
      await page.goto(ORIGIN + p, { waitUntil: 'networkidle0' });
    },
    async screenshot(page, name) {
      const file = path.join(ARTIFACTS, `${slug(name)}.png`);
      await page.screenshot({ path: file, fullPage: true }).catch(() => {});
      return file;
    },
    async screenshotAll(name) {
      let i = 0;
      for (const p of openPages) {
        if (p.isClosed()) { openPages.delete(p); continue; }
        await ctx.screenshot(p, `${name}-${i++}`);
      }
    },
    waitText,
  }; return ctx; };
  const ctx = makeCtx(main);

  const suite = createSuite(ctx);
  const only = process.env.E2E_ONLY ? process.env.E2E_ONLY.split(',') : null;
  for (const name of SPECS) {
    if (only && !only.includes(name)) continue;
    console.log(`\n■ ${name}`);
    if (!browser.connected) {
      console.log('  (Chrome disconnected — relaunching)');
      openPages.clear();
      browser = await launch();
      watch(browser);
    }
    const mod = await import(`./specs/${name}.js`);
    try {
      // The v1/v2 class specs assert the auto-generated Jitsi links; the live spec uses the default VIDYORA Live room.
      await setMeetingProvider(SPEC_PROVIDER[name] || 'vidyora_live');
      await mod.default(suite, ctx);
    } catch (err) {
      suite.results.push({ area: name, name: '(spec crashed)', ok: false, error: err });
      console.log(`  ✗ ${name} crashed: ${err.stack}`);
    }
    for (const p of [...openPages]) await p.closeAll();
  }

  // 4. report
  const failed = suite.results.filter((r) => !r.ok);
  const byArea = new Map();
  for (const r of suite.results) {
    const a = byArea.get(r.area) || { pass: 0, fail: 0 };
    a[r.ok ? 'pass' : 'fail']++;
    byArea.set(r.area, a);
  }
  console.log('\n──────── Summary ────────');
  for (const [area, a] of byArea) console.log(`${a.fail ? '✗' : '✓'} ${area.padEnd(28)} ${a.pass} passed${a.fail ? `, ${a.fail} FAILED` : ''}`);
  console.log(`\n${suite.results.length - failed.length}/${suite.results.length} passed. Artifacts: ${ARTIFACTS}`);
  if (failed.length) {
    console.log('\nFailures:');
    failed.forEach((f) => console.log(`  - ${f.area} › ${f.name}: ${String(f.error && f.error.message || f.error).split('\n')[0]}`));
  }
  fs.writeFileSync(path.join(ARTIFACTS, 'results.json'), JSON.stringify(suite.results.map((r) => ({ ...r, error: r.error ? String(r.error.stack || r.error) : undefined })), null, 2));
  return failed.length ? 1 : 0;
}

let code = 1;
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
try {
  code = await main();
} catch (err) {
  console.error(err);
  code = 1;
} finally {
  await cleanup();
}
process.exit(code);
