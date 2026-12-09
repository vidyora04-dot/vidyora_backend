#!/usr/bin/env node
// §34 stress / soak / chaos (dependency-free). Self-hosts a temp-seeded production-mode server (like perf/load.mjs) and
//   stress: ramps arrivals 1× → 3× → 5× → 10× the 10k-users/min model (167 → 1667 new sessions/s), then stops and
//           measures how fast a probe returns to normal latency;
//   soak:   --soak <seconds> at 1× (memory must stay flat);
//   chaos:  kill -9 the server mid-load, restart it, check integrity + readiness + background-job resume.
// Asserts: the process never exits during stress/soak, 5xx other than 503 OVERLOADED = 0, PRAGMA integrity_check = ok,
// recovery to normal latency within seconds. Prints a JSON report (and writes it with --out file).
//   node perf/stress.mjs [--stage-seconds 20] [--soak 180] [--sockets 1024] [--port 5163] [--skip-chaos] [--out f.json]
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import { selfHost, hardware, waitQuiet } from './load.mjs';
import { Recorder, makeClient, sessionFactory, runArrivals, sampleProcess, pct, sleep } from './lib.mjs';

const BACKEND = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(`--${n}`);
const BASE_RATE = 10_000 / 60;
const stageSeconds = Number(arg('stage-seconds', 20));
const soakSeconds = Number(arg('soak', 0));
const sockets = Number(arg('sockets', 1024));
const port = Number(arg('port', 5163));
const think = Number(arg('think', 1000));

const report = { hardware: hardware(), at: new Date().toISOString(), checks: {} };
const integrity = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Object.values(db.prepare('PRAGMA integrity_check').get())[0]; } finally { db.close(); }
};
const alive = (child) => child.exitCode === null && child.signalCode === null;

/** Probe: one light authenticated read every 200 ms; returns stop() → samples [{t, ms, status}]. */
function probe(request, cookie) {
  const samples = [];
  let on = true;
  (async () => {
    while (on) {
      const r = await request('GET', '/api/v1/student/dashboard', { cookie, ip: '10.255.255.1', timeout: 60_000 });
      samples.push({ t: Date.now(), ms: r.ms, status: r.status });
      await sleep(200);
    }
  })();
  return { samples, stop: () => { on = false; return samples; } };
}

if (arg('wait-quiet')) report.loadavg_before = await waitQuiet(Number(arg('wait-quiet')));
const h = await selfHost({ port, serverEnv: Object.fromEntries(args.flatMap((a, i) => (a === '--env' ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : []))) });
report.loadavg_start = os.loadavg()[0];
const server = h.procs[0];
console.error(`seeded ${JSON.stringify(h.seedInfo.rows)}; server pid ${server.pid}`);
let request = makeClient(h.base, { sockets });
const probeRequest = makeClient(h.base, { sockets: 4 });
const { default: jwt } = await import('jsonwebtoken');
const probeStudent = h.fixtures.students[0];
const probeCookie = `vid_token=${jwt.sign({ sub: probeStudent.id, role: 'student', tv: 0, ...(probeStudent.sid ? { sid: probeStudent.sid } : {}) }, h.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '8h' })}`;

try {
  // ---------- baseline probe ----------
  let p = probe(probeRequest, probeCookie);
  await sleep(3000);
  const baseline = p.stop().filter((x) => x.status === 200).map((x) => x.ms);
  report.baseline_probe_ms = { p50: pct(baseline, 50), p95: pct(baseline, 95) };

  // ---------- stress ----------
  const rec = new Recorder();
  const startSession = sessionFactory({ request, rec, fixtures: h.fixtures, secret: h.env.JWT_SECRET, think });
  const mem = sampleProcess(server.pid);
  p = probe(probeRequest, probeCookie);
  const stages = [1, 3, 5, 10].map((m) => ({ seconds: stageSeconds, rate: BASE_RATE * m, mult: m }));
  const perStage = [];
  const stageStart = Date.now();
  for (const st of stages) {
    const before = rec.summary();
    const t0 = Date.now();
    const arrivalsDone = runArrivals([st], startSession, { maxActive: 30_000 });
    // Stage stats are taken when the arrival window ends (sessions keep running into the next stage).
    await sleep(st.seconds * 1000);
    const after = rec.summary();
    perStage.push({ multiplier: st.mult, sessions_per_s: Math.round(st.rate), requests: after.total - before.total, rps: Math.round((after.total - before.total) / ((Date.now() - t0) / 1000)), overloaded: after.overloaded - before.overloaded, five_xx_not_overloaded: after.five_xx_not_overloaded - before.five_xx_not_overloaded, server_alive: alive(server) });
    arrivalsDone.catch(() => {});
    console.error(`stage ${st.mult}x: ${JSON.stringify(perStage.at(-1))}`);
  }
  // Load stops: every virtual user walks away (queued/in-flight generator requests are aborted, as browsers would).
  const loadEnd = Date.now();
  const totals = rec.summary((loadEnd - stageStart) / 1000); // snapshot before the aborts
  request.stop();
  await sleep(30_000);
  const probeSamples = p.stop();
  const memStats = mem.stop();
  // Recovery: first moment after load end from which every probe is 200 and < max(100 ms, 3× baseline p95).
  const normal = Math.max(100, 3 * report.baseline_probe_ms.p95);
  const after = probeSamples.filter((x) => x.t >= loadEnd);
  let recoveredAt = null;
  for (let i = 0; i < after.length; i += 1) {
    if (after.slice(i).every((x) => x.status === 200 && x.ms < normal)) { recoveredAt = after[i].t; break; }
  }
  report.stress = {
    stages: perStage, totals: { requests: totals.total, overloaded: totals.overloaded, five_xx_not_overloaded: totals.five_xx_not_overloaded, net_errors: totals.net_errors, codes: totals.codes, cats: totals.cats },
    probe_during_load: { p50: pct(probeSamples.filter((x) => x.t < loadEnd).map((x) => x.ms), 50), p95: pct(probeSamples.filter((x) => x.t < loadEnd).map((x) => x.ms), 95), shed: probeSamples.filter((x) => x.status === 503).length },
    recovery_seconds_after_load_stop: recoveredAt ? Math.round((recoveredAt - loadEnd) / 100) / 10 : null,
    probe_after_stop: after.map((x) => `${Math.round((x.t - loadEnd) / 100) / 10}s:${x.status}/${Math.round(x.ms)}`).join(' '),
    normal_threshold_ms: normal,
    memory: memStats,
  };
  report.checks.stress_process_alive = alive(server);
  report.checks.stress_no_5xx_except_overloaded = totals.five_xx_not_overloaded === 0;
  report.checks.stress_recovered = recoveredAt !== null;

  request = makeClient(h.base, { sockets });

  // ---------- soak ----------
  if (soakSeconds > 0) {
    const srec = new Recorder();
    const sStart = sessionFactory({ request, rec: srec, fixtures: h.fixtures, secret: h.env.JWT_SECRET, think });
    const smem = sampleProcess(server.pid, 5000);
    await runArrivals([{ seconds: soakSeconds, rate: BASE_RATE }], sStart);
    const sm = smem.stop();
    const rss = smem.samples.filter((x) => !x.dead).map((x) => x.rss_mb);
    const q = Math.max(1, Math.floor(rss.length / 4));
    const s = srec.summary();
    report.soak = { seconds: soakSeconds, requests: s.total, rps: s.rps, cats: s.cats, five_xx_not_overloaded: s.five_xx_not_overloaded, overloaded: s.overloaded, memory: sm, rss_first_quarter_avg: avg(rss.slice(0, q)), rss_last_quarter_avg: avg(rss.slice(-q)) };
    report.checks.soak_process_alive = alive(server);
    report.checks.soak_no_5xx_except_overloaded = s.five_xx_not_overloaded === 0;
    report.checks.soak_memory_stable = report.soak.rss_last_quarter_avg <= report.soak.rss_first_quarter_avg * 1.25 + 30;
  }

  // ---------- chaos: kill -9 mid-load, restart ----------
  if (!flag('skip-chaos')) {
    // Simulate a YouTube upload that was in progress (it must be resumed by the primary after the restart).
    const w = new DatabaseSync(h.env.DB_PATH);
    w.exec('PRAGMA busy_timeout = 5000');
    const recId = w.prepare('SELECT id FROM recordings WHERE deleted_at IS NULL LIMIT 1').get()?.id;
    if (recId) w.prepare("UPDATE recordings SET youtube_status = 'uploading' WHERE id = ?").run(recId);
    w.close();

    const crec = new Recorder();
    const cStart = sessionFactory({ request, rec: crec, fixtures: h.fixtures, secret: h.env.JWT_SECRET, think: 200 });
    const loadP = runArrivals([{ seconds: 6, rate: BASE_RATE * 3 }], cStart);
    await sleep(3000);
    server.kill('SIGKILL');
    await loadP;
    const logLen = fs.statSync(h.logFile).size;
    const log = fs.openSync(h.logFile, 'a');
    const restarted = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], { cwd: BACKEND, stdio: ['ignore', log, log], env: { ...h.env, PORT: String(port), INSTANCE_ID: 'i0-restarted' } });
    h.procs.push(restarted);
    const t0 = Date.now();
    let ready = false;
    for (let i = 0; i < 300 && !ready; i += 1) {
      try { ready = (await fetch(`${h.base}/api/v1/health/ready`)).ok; } catch { /* booting */ }
      if (!ready) await sleep(100);
    }
    await sleep(500);
    const newLog = fs.readFileSync(h.logFile, 'utf8').slice(logLen);
    report.chaos = {
      requests_before_kill: crec.summary().total, restart_to_ready_ms: Date.now() - t0, ready,
      youtube_resumed: /"msg":"youtube uploads resumed","count":\d+/.test(newLog), recording_marked_uploading: recId ?? null,
    };
    report.checks.chaos_ready_after_restart = ready;
    report.checks.chaos_jobs_resumed = recId ? report.chaos.youtube_resumed : 'n/a (no recording)';
  }
} finally {
  await h.stop({ keep: true });
  report.checks.integrity_check = integrity(h.env.DB_PATH) === 'ok';
  report.server_log = h.logFile;
  const out = arg('out');
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  if (!flag('keep')) fs.rmSync(h.dir, { recursive: true, force: true });
}

function avg(a) { return a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0; }
