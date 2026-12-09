// Shared load engine for perf/load.mjs and perf/stress.mjs (dependency-free: node:http keep-alive agent + jsonwebtoken,
// which the backend already depends on). Virtual users (VUs) arrive at a scheduled rate and each runs one session.
import http from 'node:http';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import jwt from 'jsonwebtoken';

export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const rnd = (n) => Math.floor(Math.random() * n);

export function pct(arr, p) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

export class Recorder {
  constructor() { this.reset(); }
  reset() {
    this.cats = {}; // cat → { lat: [], n, status: {} }
    this.codes = {}; // error code → n (from JSON error bodies, 4xx/5xx)
    this.netErrors = 0;
    this.started = Date.now();
  }
  add(cat, ms, status, code) {
    const c = (this.cats[cat] ||= { lat: [], n: 0, status: {} });
    c.lat.push(ms);
    c.n += 1;
    c.status[status] = (c.status[status] || 0) + 1;
    if (code) this.codes[code] = (this.codes[code] || 0) + 1;
  }
  summary(seconds = (Date.now() - this.started) / 1000) {
    const out = { seconds: Math.round(seconds * 10) / 10, total: 0, rps: 0, five_xx: 0, five_xx_not_overloaded: 0, overloaded: 0, net_errors: this.netErrors, codes: this.codes, cats: {} };
    for (const [k, c] of Object.entries(this.cats)) {
      const fiveXX = Object.entries(c.status).filter(([s]) => Number(s) >= 500).reduce((a, [, n]) => a + n, 0);
      out.total += c.n;
      out.five_xx += fiveXX;
      out.cats[k] = {
        n: c.n, p50: round(pct(c.lat, 50)), p95: round(pct(c.lat, 95)), p99: round(pct(c.lat, 99)), max: round(Math.max(0, ...c.lat.slice(-50000))),
        status: c.status,
      };
    }
    out.overloaded = this.codes.OVERLOADED || 0;
    out.five_xx_not_overloaded = out.five_xx - out.overloaded;
    out.rps = Math.round(out.total / Math.max(0.001, seconds));
    return out;
  }
}
const round = (x) => Math.round(x * 10) / 10;

export function makeClient(base, { sockets = 256 } = {}) {
  const url = new URL(base);
  const agent = new http.Agent({ keepAlive: true, maxSockets: sockets, maxFreeSockets: sockets });
  const origin = url.origin;
  let stopped = false;
  const pending = new Set();
  function request(method, path, { body, cookie, ip, timeout = 30_000 } = {}) {
    if (stopped) return Promise.resolve({ status: -1, ms: 0, code: 'STOPPED' });
    return new Promise((resolve) => {
      const headers = { accept: 'application/json' };
      if (cookie) headers.cookie = cookie;
      if (ip) headers['x-forwarded-for'] = ip; // like nginx: each VU has its own client IP (TRUST_PROXY=loopback)
      let payload;
      if (body !== undefined) {
        payload = Buffer.from(JSON.stringify(body));
        headers['content-type'] = 'application/json';
        headers['content-length'] = payload.length;
      }
      if (method !== 'GET') headers.origin = origin;
      const t0 = performance.now();
      const req = http.request({ host: url.hostname, port: url.port, path, method, headers, agent, timeout }, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          const ms = performance.now() - t0;
          let code = null;
          let json = null;
          if (/json/.test(res.headers['content-type'] || '')) {
            try { json = JSON.parse(Buffer.concat(chunks).toString()); code = json?.error?.code || null; } catch { /* partial */ }
          }
          resolve({ status: res.statusCode, ms, code, json, headers: res.headers });
        });
        res.on('error', () => resolve({ status: 0, ms: performance.now() - t0, code: 'NET' }));
      });
      pending.add(req);
      req.on('close', () => pending.delete(req));
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', () => resolve({ status: 0, ms: performance.now() - t0, code: 'NET' }));
      if (payload) req.write(payload);
      req.end();
    });
  }
  /** "Users walk away": no new requests; queued and in-flight requests are aborted. */
  request.stop = () => {
    stopped = true;
    for (const r of pending) r.destroy(); // includes requests still queued inside the agent
    pending.clear();
    agent.destroy();
  };
  return request;
}

/**
 * One realistic session. Mix (per VU): 70 % signed-in student (10 % of those log in fresh with bcrypt), 20 % website
 * visitor (public API + static), 10 % teacher. Think time between steps: uniform [think/2, 1.5·think] ms.
 */
export function sessionFactory({ request, rec, fixtures, secret, think = 1000 }) {
  const pause = () => (think > 0 ? sleep(think / 2 + Math.random() * think) : Promise.resolve());
  const tokenFor = (id, role, sid) => `vid_token=${jwt.sign({ sub: id, role, tv: 0, ...(sid ? { sid } : {}) }, secret, { algorithm: 'HS256', expiresIn: '8h' })}`;
  const hitAs = (ip) => async (cat, method, path, opts = {}) => {
    const r = await request(method, path, { ...opts, ip });
    if (r.status === -1) return r; // generator stopped
    if (r.status === 0) rec.netErrors += 1;
    rec.add(cat, r.ms, r.status, r.status >= 400 ? r.code : null);
    return r;
  };

  async function student(hit) {
    const s = fixtures.students[rnd(fixtures.students.length)];
    let cookie = tokenFor(s.id, 'student', s.sid);
    if (Math.random() < 0.10) {
      const r = await hit('login', 'POST', '/api/v1/auth/login', { body: { email: s.email, password: fixtures.password } });
      const sc = r.headers?.['set-cookie']?.find((c) => c.startsWith('vid_token='));
      if (sc) cookie = sc.split(';')[0];
      await pause();
    }
    const answer = () => (s.test_id ? hit('write', 'PUT', `/api/v1/student/tests/${s.test_id}/answers`, {
      cookie, body: { answers: Object.fromEntries(s.qids.slice(0, 1 + rnd(s.qids.length)).map((q) => [String(q), rnd(4)])) },
    }) : null);
    await hit('read', 'GET', '/api/v1/student/dashboard', { cookie }); await pause();
    await hit('read', 'GET', '/api/v1/notifications?limit=10', { cookie }); await pause();
    await hit('read', 'GET', '/api/v1/student/classes', { cookie }); await pause();
    await hit('read', 'GET', '/api/v1/student/materials', { cookie }); await pause();
    await answer(); await pause();
    await hit('read', 'GET', '/api/v1/student/doubts', { cookie }); await pause();
    await hit('read', 'GET', '/api/v1/notifications?limit=10', { cookie }); await pause();
    await answer();
  }

  async function visitor(hit) {
    const slug = fixtures.courses[rnd(fixtures.courses.length)];
    await hit('static', 'GET', '/'); await pause();
    await hit('public', 'GET', '/api/v1/public/settings'); await pause();
    await hit('public', 'GET', '/api/v1/public/courses'); await pause();
    await hit('public', 'GET', `/api/v1/public/courses/${slug}`); await pause();
    await hit('public', 'GET', '/api/v1/public/free-sessions'); await pause();
    await hit('static', 'GET', '/assets/css/base.css');
  }

  async function teacher(hit) {
    const t = fixtures.teachers[rnd(fixtures.teachers.length)];
    const cookie = tokenFor(t.id, 'teacher', t.sid);
    await hit('read', 'GET', '/api/v1/dashboard/teacher', { cookie }); await pause();
    await hit('read', 'GET', '/api/v1/classes?limit=20', { cookie }); await pause();
    await hit('read', 'GET', '/api/v1/doubts?limit=20', { cookie }); await pause();
    await hit('read', 'GET', '/api/v1/notifications?limit=10', { cookie });
  }

  return () => {
    const hit = hitAs(`10.${rnd(250)}.${rnd(250)}.${1 + rnd(250)}`); // like nginx: one client IP per VU
    const x = Math.random();
    return (x < 0.7 ? student(hit) : x < 0.9 ? visitor(hit) : teacher(hit)).catch(() => { rec.netErrors += 1; });
  };
}

/**
 * Arrival schedule: stages [{ seconds, rate }] (VUs per second). Resolves when every session has finished.
 * maxActive caps concurrently running sessions (protects the generator itself); skipped arrivals are counted.
 */
export async function runArrivals(stages, startSession, { maxActive = 20_000, onTick } = {}) {
  const active = new Set();
  let launched = 0;
  let skipped = 0;
  for (const st of stages) {
    const end = Date.now() + st.seconds * 1000;
    const tickMs = 50;
    let carry = 0;
    while (Date.now() < end) {
      carry += (st.rate * tickMs) / 1000;
      while (carry >= 1) {
        carry -= 1;
        if (active.size >= maxActive) { skipped += 1; continue; }
        const p = startSession();
        active.add(p);
        p.finally(() => active.delete(p));
        launched += 1;
      }
      onTick?.({ active: active.size, launched });
      await sleep(tickMs);
    }
  }
  await Promise.all(active);
  return { launched, skipped };
}

/** CPU% / RSS of a pid via ps (macOS/Linux), sampled every second. */
export function sampleProcess(pid, intervalMs = 1000) {
  const samples = [];
  const iv = setInterval(() => {
    try {
      const [cpu, rss] = execFileSync('ps', ['-o', '%cpu=,rss=', '-p', String(pid)]).toString().trim().split(/\s+/).map(Number);
      samples.push({ t: Date.now(), cpu, rss_mb: Math.round(rss / 1024) });
    } catch { samples.push({ t: Date.now(), dead: true }); }
  }, intervalMs);
  return {
    samples,
    stop() {
      clearInterval(iv);
      const live = samples.filter((x) => !x.dead);
      return {
        cpu_avg: round(live.reduce((a, x) => a + x.cpu, 0) / Math.max(1, live.length)),
        cpu_max: round(Math.max(0, ...live.map((x) => x.cpu))),
        rss_start_mb: live[0]?.rss_mb, rss_max_mb: Math.max(0, ...live.map((x) => x.rss_mb)), rss_end_mb: live.at(-1)?.rss_mb,
        died: samples.some((x) => x.dead),
      };
    },
  };
}

export const readFixtures = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
