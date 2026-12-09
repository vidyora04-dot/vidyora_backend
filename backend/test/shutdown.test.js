// §34 process lifecycle (real `node src/server.js` child processes on temp DBs):
// graceful SIGTERM (WebSockets closed with 1001, in-flight request finishes, exit 0, DB intact),
// crash safety (uncaught exception → logged + exit 1), kill -9 mid-write → DB integrity ok after restart.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { Client, PASSWORD, iso, MIN } from './helpers.js';

const BACKEND = path.resolve(import.meta.dirname, '..');
let tmp;
before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vidyora-life-')); });
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const envFor = (name, extra = {}) => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: 'test',
  JWT_SECRET: 'lifecycle-secret-0123456789abcdef0123456789abcdef',
  DB_PATH: path.join(tmp, `${name}.db`),
  UPLOADS_DIR: path.join(tmp, `${name}-uploads`),
  SMTP_HOST: '',
  PUBLIC_ORIGIN: '',
  LOG_LEVEL: 'info',
  LOG_FORMAT: 'json',
  ...extra,
});

async function freePort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

function boot(env) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { text: '' };
  child.stdout.on('data', (d) => { out.text += d; });
  child.stderr.on('data', (d) => { out.text += d; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const listening = new Promise((resolve, reject) => {
    const iv = setInterval(() => { if (out.text.includes('"msg":"server listening"')) { clearInterval(iv); resolve(); } }, 20);
    exited.then(() => { clearInterval(iv); reject(new Error(`server exited early:\n${out.text}`)); });
  });
  return { child, out, exited, listening };
}

const integrity = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return Object.values(db.prepare('PRAGMA integrity_check').get())[0]; } finally { db.close(); }
};

test('SIGTERM: live WebSockets get 1001, idle keep-alive sockets do not block, exit 0, DB intact', async () => {
  const env = envFor('graceful', { PORT: String(await freePort()) });
  const seeded = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/db/seed.js'], { cwd: BACKEND, env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  const srv = boot(env);
  await srv.listening;
  const base = `http://127.0.0.1:${env.PORT}/api/v1`;

  const teacher = new Client(base);
  assert.equal((await teacher.post('/auth/login', { email: 'teacher@vidyora.local', password: PASSWORD })).status, 200);
  const batch = (await teacher.get('/batches')).data[0].id;
  const cls = await teacher.post('/classes', { batch_id: batch, title: 'Shutdown drill', starts_at: iso(5 * MIN), duration_min: 30 });
  assert.equal(cls.status, 201, cls.text);

  const ws = new WebSocket(`ws://127.0.0.1:${env.PORT}/api/v1/live/ws?class_id=${cls.data.id}`, { headers: { origin: `http://127.0.0.1:${env.PORT}`, cookie: teacher.cookie } });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('unexpected-response', (q, r) => reject(new Error(`ws ${r.statusCode}`))); });
  const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));

  // An idle keep-alive connection must not hold the shutdown open.
  await fetch(`${base}/health`);

  srv.child.kill('SIGTERM');
  const t0 = Date.now();
  const wsClose = await closed;
  assert.equal(wsClose.code, 1001);
  assert.equal(wsClose.reason, 'SERVER_SHUTDOWN');
  const { code } = await srv.exited;
  assert.equal(code, 0, srv.out.text);
  assert.ok(Date.now() - t0 < 8000, 'drained well within the shutdown budget');
  assert.match(srv.out.text, /"msg":"shutdown started"/);
  assert.match(srv.out.text, /"msg":"shutdown complete"/);
  assert.equal(integrity(env.DB_PATH), 'ok');
  for (const secret of [PASSWORD, 'lifecycle-secret']) assert.ok(!srv.out.text.includes(secret), 'no secrets in logs');
});

test('uncaught exception: logged as JSON and the process exits non-zero (supervisor restarts it)', async () => {
  const env = envFor('crash', { PORT: String(await freePort()) });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'data:text/javascript,setTimeout(()=>{throw new Error("kaboom password=hunter2")},1500)', 'src/server.js'],
    { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { text += d; });
  const { code } = await new Promise((resolve) => child.on('exit', (c) => resolve({ code: c })));
  assert.equal(code, 1, text);
  assert.match(text, /"msg":"uncaught exception — exiting"/);
  assert.match(text, /kaboom/);
  assert.ok(!text.includes('hunter2'), 'scrubbed');
});

test('kill -9 during writes: restart passes integrity_check and serves again', async () => {
  const env = envFor('chaos', { PORT: String(await freePort()) });
  const seeded = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/db/seed.js'], { cwd: BACKEND, env, encoding: 'utf8' });
  assert.equal(seeded.status, 0, seeded.stderr);
  let srv = boot(env);
  await srv.listening;
  const base = `http://127.0.0.1:${env.PORT}/api/v1`;
  const admin = new Client(base);
  assert.equal((await admin.post('/auth/login', { email: 'admin@vidyora.local', password: PASSWORD })).status, 200);
  const writes = [];
  for (let i = 0; i < 60; i += 1) {
    writes.push(admin.post('/public/enquiries', { name: `Chaos ${i}`, phone: '+91 98765 43210', type: 'contact', message: 'x'.repeat(200) }).catch(() => null));
  }
  setTimeout(() => srv.child.kill('SIGKILL'), 30);
  await Promise.all(writes);
  await srv.exited;

  srv = boot(env);
  await srv.listening;
  const ready = await fetch(`${base}/health/ready`);
  assert.equal(ready.status, 200);
  srv.child.kill('SIGTERM');
  assert.equal((await srv.exited).code, 0);
  assert.equal(integrity(env.DB_PATH), 'ok');
});
