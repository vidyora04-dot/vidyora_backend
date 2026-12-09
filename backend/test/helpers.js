// Test harness: boots the real app in-process on an ephemeral port with a throw-away
// SQLite DB + uploads dir in os.tmpdir(). Never touches backend/data/vidyora.db.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

export const PASSWORD = 'Vidyora@123';

export async function startServer({ seed: doSeed = true, beforeBoot, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidyora-test-'));
  process.env.NODE_ENV = 'test';
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.UPLOADS_DIR = path.join(dir, 'uploads');
  process.env.JWT_SECRET = 'test-only-secret-0123456789abcdef0123456789abcdef';
  // Never send real mail from tests, whatever backend/.env says (dotenv does not override variables that are set).
  process.env.SMTP_HOST = '';
  process.env.PUBLIC_ORIGIN = '';
  // §34: load shedding would trip on CPU contention of the parallel suite (also for NODE_ENV=production suites);
  // tests of the shedder opt in with env { SHED_DISABLED: '0', SHED_ENABLED: '1' }.
  process.env.SHED_DISABLED = '1';
  // §34: no access-log noise in test output (tests that inspect logs use logger.setSink + setLevel).
  if (!('LOG_LEVEL' in env)) process.env.LOG_LEVEL = 'silent';
  // v5 tests: extra env (e.g. SMTP_HOST of a mock server, NODE_ENV=production) applied before the app is imported.
  Object.assign(process.env, env);
  if (beforeBoot) beforeBoot(process.env.DB_PATH);

  const { config } = await import('../src/config/env.js');
  if (!config.dbPath.startsWith(dir)) throw new Error(`Refusing to run: DB path ${config.dbPath} is not the temp DB`);

  const { db } = await import('../src/db/connection.js');
  const quiet = console.log;
  console.log = () => {};
  try {
    if (doSeed) (await import('../src/db/seed.js')).seed();
    else (await import('../src/db/migrate.js')).migrate();
  } finally {
    console.log = quiet;
  }
  const { createApp } = await import('../src/app.js');
  const server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  const q = {
    one: (sql, ...p) => db.prepare(sql).get(...p),
    all: (sql, ...p) => db.prepare(sql).all(...p),
    run: (sql, ...p) => db.prepare(sql).run(...p),
    userId: (email) => db.prepare('SELECT id FROM users WHERE email = ?').get(email)?.id,
    batchId: (name) => db.prepare('SELECT id FROM batches WHERE name = ?').get(name)?.id,
    courseId: (slug) => db.prepare('SELECT id FROM courses WHERE slug = ?').get(slug)?.id,
    subjectId: (slug, name) => db.prepare('SELECT s.id FROM subjects s JOIN courses c ON c.id = s.course_id WHERE c.slug = ? AND s.name = ?').get(slug, name)?.id,
    roleId: (key) => db.prepare('SELECT id FROM roles WHERE key = ?').get(key)?.id,
  };

  return {
    origin,
    base: `${origin}/api/v1`,
    dir,
    db,
    q,
    client: () => new Client(`${origin}/api/v1`),
    as: async (email, password = PASSWORD) => {
      const c = new Client(`${origin}/api/v1`);
      const r = await c.post('/auth/login', { email, password });
      if (r.status !== 200) throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.body)}`);
      return c;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      try { db.close(); } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export class Client {
  constructor(base) {
    this.base = base;
    this.origin = new URL(base).origin;
    this.cookie = null;
    this.challenge = null; // §35 vid_2fa login challenge cookie
  }

  async req(method, url, body, { raw = false, headers = {} } = {}) {
    // Browsers send Origin on state-changing requests; the CSRF check (§25) requires it to be same-origin.
    const h = method === 'GET' || method === 'HEAD' ? { ...headers } : { origin: this.origin, ...headers };
    const jar = [this.cookie, this.challenge].filter(Boolean).join('; ');
    if (jar && !('cookie' in h)) h.cookie = jar;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      h['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.base + url, { method, headers: h, body: payload });
    for (const c of res.headers.getSetCookie()) {
      if (c.startsWith('vid_token=')) {
        const v = c.split(';')[0];
        this.cookie = v === 'vid_token=' ? null : v;
      } else if (c.startsWith('vid_2fa=')) {
        const v = c.split(';')[0];
        this.challenge = v === 'vid_2fa=' ? null : v;
      }
    }
    if (raw) return res;
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, text, data: json?.data, error: json?.error, meta: json?.meta, headers: res.headers };
  }

  get(u, o) { return this.req('GET', u, undefined, o); }
  post(u, b, o) { return this.req('POST', u, b, o); }
  put(u, b, o) { return this.req('PUT', u, b, o); }
  patch(u, b, o) { return this.req('PATCH', u, b, o); }
  del(u, o) { return this.req('DELETE', u, undefined, o); }
}

export const iso = (msFromNow) => new Date(Date.now() + msFromNow).toISOString();
export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
