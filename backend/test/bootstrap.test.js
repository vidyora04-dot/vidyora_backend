// v5 §28.2 safe bootstrap, run as real child processes with NODE_ENV=production on throw-away databases:
// seed gating (SEED_DEMO), `npm run create-admin` (password policy, no password in output, promote), and
// server.js refusing to start while demo passwords exist (unless ALLOW_DEMO_ACCOUNTS=1).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vidyora-boot-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function envFor(name, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: 'production',
    JWT_SECRET: 'prod-like-secret-9f8e7d6c5b4a39281706f5e4d3c2b1a0ZYXWVUT',
    APP_ENCRYPTION_KEY: '0123456789abcdef'.repeat(4),
    DB_PATH: path.join(tmp, `${name}.db`),
    UPLOADS_DIR: path.join(tmp, `${name}-uploads`),
    SMTP_HOST: '',
    PUBLIC_ORIGIN: '',
    SEED_DEMO: '0',
    ALLOW_DEMO_ACCOUNTS: '0',
    ADMIN_PASSWORD: '',
    ...extra,
  };
}

const run = (script, env, args = []) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
  cwd: BACKEND, env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000,
});

const openDb = (name) => new DatabaseSync(path.join(tmp, `${name}.db`), { readOnly: true });

async function freePort() {
  const srv = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

/** Starts src/server.js; resolves {code, out} when it exits or {started:true} once it is listening (then stops it). */
function startServer(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], { cwd: BACKEND, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let started = false;
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ timeout: true, out }); }, 30_000);
    const onData = (d) => {
      out += d.toString();
      if (!started && /VIDYORA server running|"msg":"server listening"/.test(out)) { // plain or structured (JSON) ready log
        started = true;
        child.kill('SIGTERM');
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, started, out }); });
  });
}

test('production seed: catalogue only, no demo users (SEED_DEMO=1 adds them)', () => {
  const r = run('src/db/seed.js', envFor('prod'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no demo users/);
  assert.match(r.stdout, /create-admin/);
  let db = openDb('prod');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM courses').get().n >= 10);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM subjects').get().n > 0);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM roles').get().n >= 4);
  assert.ok(db.prepare("SELECT 1 AS x FROM settings WHERE key = 'org_name'").get());
  for (const t of ['batches', 'live_classes', 'enquiries', 'tests', 'notifications', 'recordings']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, `${t} empty`);
  }
  db.close();

  const demo = run('src/db/seed.js', envFor('demo', { SEED_DEMO: '1' }));
  assert.equal(demo.status, 0, demo.stderr);
  db = openDb('demo');
  assert.ok(db.prepare("SELECT 1 AS x FROM users WHERE email = 'superadmin@vidyora.local'").get());
  db.close();
});

test('create-admin: password policy, never prints the password, creates then promotes', () => {
  const noPw = run('src/db/create-admin.js', envFor('prod'), ['--email', 'owner@vidyora.example', '--name', 'Site Owner']);
  assert.equal(noPw.status, 1, 'no ADMIN_PASSWORD and no TTY');
  assert.match(noPw.stderr, /ADMIN_PASSWORD/);

  for (const bad of ['short1', 'lettersonly', 'Vidyora@123']) {
    const r = run('src/db/create-admin.js', envFor('prod', { ADMIN_PASSWORD: bad }), ['--email', 'owner@vidyora.example', '--name', 'Site Owner']);
    assert.equal(r.status, 1, `rejects ${bad}`);
    assert.match(r.stderr, /Password rejected/);
    assert.ok(!r.stdout.includes(bad) && !r.stderr.includes(bad));
  }
  assert.equal(run('src/db/create-admin.js', envFor('prod', { ADMIN_PASSWORD: 'Str0ng-Owner-Pass' }), ['--email', 'bad', '--name', 'X Y']).status, 1);

  const ok = run('src/db/create-admin.js', envFor('prod', { ADMIN_PASSWORD: 'Str0ng-Owner-Pass' }), ['--email', 'Owner@Vidyora.example', '--name', 'Site Owner']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Super admin created: owner@vidyora\.example/);
  assert.ok(!ok.stdout.includes('Str0ng-Owner-Pass') && !ok.stderr.includes('Str0ng-Owner-Pass'));
  let db = openDb('prod');
  const u = db.prepare('SELECT u.email, u.password_hash, u.status, r.key AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = ?').get('owner@vidyora.example');
  assert.equal(u.role, 'super_admin');
  assert.equal(u.status, 'active');
  assert.ok(bcrypt.compareSync('Str0ng-Owner-Pass', u.password_hash));
  db.close();

  // Promote an existing (demo) student in the demo DB.
  const pr = run('src/db/create-admin.js', envFor('demo', { ADMIN_PASSWORD: 'An0ther-Strong-Pass' }), ['--email', 'student@vidyora.local', '--name', 'Rohan Gupta']);
  assert.equal(pr.status, 0, pr.stderr);
  assert.match(pr.stdout, /now an active super admin/);
  db = openDb('demo');
  assert.equal(db.prepare("SELECT r.key FROM users u JOIN roles r ON r.id = u.role_id WHERE u.email = 'student@vidyora.local'").get().key, 'super_admin');
  db.close();
});

test('production server refuses demo passwords unless ALLOW_DEMO_ACCOUNTS=1; starts on a clean DB', async () => {
  const refused = await startServer(envFor('demo', { PORT: String(await freePort()) }));
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /Refusing to start in production/);
  assert.match(refused.out, /superadmin@vidyora\.local/);
  assert.match(refused.out, /ALLOW_DEMO_ACCOUNTS=1/);

  const allowed = await startServer(envFor('demo', { PORT: String(await freePort()), ALLOW_DEMO_ACCOUNTS: '1' }));
  assert.ok(allowed.started, allowed.out);

  const clean = await startServer(envFor('prod', { PORT: String(await freePort()) }));
  assert.ok(clean.started, clean.out);
});
