#!/usr/bin/env node
// §34 load test (dependency-free). Default: self-hosted — seeds a TEMP database (perf/seed.mjs), starts
// `node src/server.js` (NODE_ENV=production, LOG_LEVEL=info to a file) on --port (5161), runs the load model, prints JSON.
//
//   node perf/load.mjs                         # 10 000 VUs arriving over 60 s, think time 1 s (the §34 target model)
//   node perf/load.mjs --compare               # run twice: without the v6 indexes, then with them
//   node perf/load.mjs --users 2000 --ramp 20 --think 0   # closed-loop hammering (no think time)
//   node perf/load.mjs --base http://127.0.0.1:5161 --fixtures f.json --pid 1234   # existing server (JWT_SECRET env)
//   extra: --instances N  (N server processes behind a tiny round-robin TCP proxy; RATE_LIMIT_INSTANCES=N,
//          or --env RATE_LIMIT_STORE=sqlite for the exact shared store)
//          --students 2000 --batches 300 --classes 5000  --sockets 256  --env KEY=VAL (server env, repeatable)
// Never touches port 5000 or backend/data/vidyora.db.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { Recorder, makeClient, sessionFactory, runArrivals, sampleProcess, readFixtures, sleep } from './lib.mjs';

const BACKEND = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(`--${n}`);
const envArgs = () => Object.fromEntries(args.flatMap((a, i) => (a === '--env' ? [args[i + 1].split(/=(.*)/s).slice(0, 2)] : [])));

export async function selfHost({ port, v6 = true, instances = 1, serverEnv = {}, seedArgs = [] }) {
  if (port === 5000) throw new Error('port 5000 is reserved');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidyora-perf-'));
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    NODE_ENV: 'production', SEED_DEMO: '1', ALLOW_DEMO_ACCOUNTS: '1',
    JWT_SECRET: crypto.randomBytes(32).toString('hex'), APP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    DB_PATH: path.join(dir, 'perf.db'), UPLOADS_DIR: path.join(dir, 'uploads'), SMTP_HOST: '', PUBLIC_ORIGIN: '',
    LOG_LEVEL: 'info', LOG_FORMAT: 'json',
    ...(v6 ? {} : { PERF_SKIP_V6_INDEXES: '1' }),
    ...serverEnv,
  };
  const t0 = Date.now();
  const seeded = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'perf/seed.mjs', '--out', path.join(dir, 'fixtures.json'), ...(v6 ? [] : ['--no-v6']), ...seedArgs],
    { cwd: BACKEND, env, encoding: 'utf8', maxBuffer: 1 << 26 });
  if (seeded.status !== 0) throw new Error(`seed failed: ${seeded.stderr}`);
  const seedInfo = JSON.parse(seeded.stdout.trim().split('\n').at(-1));
  const logFile = path.join(dir, 'server.log');
  const procs = [];
  const ports = instances > 1 ? Array.from({ length: instances }, (_, i) => port + 1 + i) : [port];
  for (const [i, p] of ports.entries()) {
    const log = fs.openSync(logFile, 'a');
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
      cwd: BACKEND, stdio: ['ignore', log, log],
      env: { ...env, PORT: String(p), INSTANCE_ID: `i${i}`, INSTANCE_ROLE: i === 0 ? 'primary' : 'worker', ...(instances > 1 ? { RATE_LIMIT_INSTANCES: String(instances) } : {}), ...serverEnv },
    });
    procs.push(child);
  }
  for (const p of ports) {
    for (let i = 0; ; i += 1) {
      try { if ((await fetch(`http://127.0.0.1:${p}/api/v1/health/ready`)).ok) break; } catch { /* booting */ }
      if (i > 200) throw new Error(`server on ${p} did not become ready; see ${logFile}`);
      await sleep(100);
    }
  }
  let proxy = null;
  if (instances > 1) proxy = roundRobinProxy(port, ports);
  return {
    dir, env, logFile, procs, seedInfo, seedSeconds: (Date.now() - t0) / 1000, base: `http://127.0.0.1:${port}`,
    fixtures: readFixtures(path.join(dir, 'fixtures.json')),
    async stop({ keep = false } = {}) {
      proxy?.close();
      await Promise.all(procs.map((c) => new Promise((r) => { if (c.exitCode !== null || c.signalCode !== null) return r(); c.once('exit', r); c.kill('SIGTERM'); })));
      if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Minimal L4 round-robin proxy (stands in for nginx `upstream` in the multi-instance run). */
function roundRobinProxy(port, targets) {
  let i = 0;
  const srv = net.createServer((client) => {
    const up = net.connect(targets[i++ % targets.length], '127.0.0.1');
    client.pipe(up).pipe(client);
    const kill = () => { client.destroy(); up.destroy(); };
    client.on('error', kill); up.on('error', kill);
  }).listen(port, '127.0.0.1');
  return srv;
}

export async function runModel({ base, fixtures, secret, pids = [], users, ramp, think, sockets, label }) {
  const rec = new Recorder();
  const request = makeClient(base, { sockets });
  const startSession = sessionFactory({ request, rec, fixtures, secret, think });
  const samplers = pids.map((pid) => sampleProcess(pid));
  const self0 = process.cpuUsage();
  const load0 = os.loadavg()[0];
  const t0 = Date.now();
  const arrivals = await runArrivals([{ seconds: ramp, rate: users / ramp }], startSession);
  const seconds = (Date.now() - t0) / 1000;
  const selfCpu = process.cpuUsage(self0);
  const summary = rec.summary(seconds);
  return {
    label, users, ramp_s: ramp, think_ms: think, ...arrivals, ...summary,
    host_loadavg_1m: { start: Math.round(load0 * 10) / 10, end: Math.round(os.loadavg()[0] * 10) / 10 },
    server: samplers.map((s) => s.stop()),
    load_generator_cpu_pct: Math.round(((selfCpu.user + selfCpu.system) / 1e6 / seconds) * 100),
  };
}

/** --wait-quiet <minutes>: other processes (test suites…) skew results; wait until the 1-min load average < cores/2. */
export async function waitQuiet(minutes) {
  const limit = Date.now() + minutes * 60_000;
  const target = os.cpus().length / 2;
  while (os.loadavg()[0] > target && Date.now() < limit) await sleep(5000);
  return Math.round(os.loadavg()[0] * 10) / 10;
}

export const hardware = () => ({
  cpu: os.cpus()[0]?.model, cores: os.cpus().length, mem_gb: Math.round(os.totalmem() / 2 ** 30), node: process.version, platform: `${os.platform()} ${os.release()}`,
});

function printTable(r) {
  const rows = Object.entries(r.cats).map(([k, c]) => `  ${k.padEnd(7)} n=${String(c.n).padStart(6)}  p50=${String(c.p50).padStart(6)}  p95=${String(c.p95).padStart(6)}  p99=${String(c.p99).padStart(6)}  max=${String(c.max).padStart(7)} ms  ${JSON.stringify(c.status)}`);
  console.error(`\n[${r.label}] ${r.total} req in ${r.seconds}s = ${r.rps} rps | 5xx=${r.five_xx} (OVERLOADED ${r.overloaded}) net=${r.net_errors} | server cpu avg ${r.server.map((x) => x.cpu_avg).join('/')}% rss max ${r.server.map((x) => x.rss_max_mb).join('/')} MB | generator cpu ${r.load_generator_cpu_pct}% | host load ${r.host_loadavg_1m.start}→${r.host_loadavg_1m.end}\n${rows.join('\n')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const users = Number(arg('users', 10_000));
  const ramp = Number(arg('ramp', 60));
  const think = Number(arg('think', 1000));
  const sockets = Number(arg('sockets', 256));
  const port = Number(arg('port', 5161));
  const instances = Number(arg('instances', 1));
  const seedArgs = ['students', 'batches', 'classes'].flatMap((k) => (arg(k) ? [`--${k}`, arg(k)] : []));
  const results = { hardware: hardware(), at: new Date().toISOString(), runs: [] };

  if (arg('base')) {
    const r = await runModel({ base: arg('base'), fixtures: readFixtures(arg('fixtures')), secret: process.env.JWT_SECRET, pids: arg('pid') ? [Number(arg('pid'))] : [], users, ramp, think, sockets, label: 'external' });
    printTable(r);
    results.runs.push(r);
  } else {
    for (const v6 of flag('compare') ? [false, true] : [true]) {
      if (arg('wait-quiet')) console.error(`load average before run: ${await waitQuiet(Number(arg('wait-quiet')))}`);
      const h = await selfHost({ port, v6, instances, serverEnv: envArgs(), seedArgs });
      console.error(`seeded in ${h.seedSeconds}s: ${JSON.stringify(h.seedInfo.rows)}`);
      try {
        const r = await runModel({ base: h.base, fixtures: h.fixtures, secret: h.env.JWT_SECRET, pids: h.procs.map((c) => c.pid), users, ramp, think, sockets, label: `${v6 ? 'with' : 'without'} v6 indexes${instances > 1 ? `, ${instances} instances` : ''}` });
        r.seed = h.seedInfo.rows;
        printTable(r);
        results.runs.push(r);
      } finally {
        if (flag('keep')) console.error(`kept ${h.dir} (server log: ${h.logFile})`);
        await h.stop({ keep: flag('keep') });
      }
    }
  }
  const out = arg('out');
  if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
}
