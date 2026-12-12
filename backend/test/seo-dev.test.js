// §40 SEO without PUBLIC_ORIGIN (development): the request origin is used; IndexNow key file + ping script (dry run
// only — never contacts api.indexnow.org); set-site-origin detects the origin from index.html and stays idempotent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const KEY = 'seo-test-key-0123456789';

let srv;
before(async () => { srv = await startServer({ env: { INDEXNOW_KEY: KEY } }); });
after(() => srv.close());

// Async spawn: the test server runs in this process, so a blocking spawnSync would deadlock it.
function run(script, args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(PROJECT, 'scripts', script), ...args], {
      env: { ...process.env, INDEXNOW_KEY: '', INDEXNOW_ENDPOINT: 'http://127.0.0.1:9/never-called', ...env },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    p.on('close', (status) => resolve({ status, out, err }));
  });
}

test('without PUBLIC_ORIGIN the sitemap, robots and llms.txt use the request origin', async () => {
  const sm = await (await fetch(`${srv.origin}/sitemap.xml`)).text();
  const locs = [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  assert.ok(locs.length > 20);
  assert.ok(locs.every((u) => u.startsWith(`${srv.origin}/`)));
  assert.ok((await (await fetch(`${srv.origin}/robots.txt`)).text()).includes(`Sitemap: ${srv.origin}/sitemap.xml`));
  assert.ok((await (await fetch(`${srv.origin}/llms.txt`)).text()).includes(`(${srv.origin}/course/neet-complete)`));
  const page = await (await fetch(`${srv.origin}/course/neet-complete`)).text();
  assert.ok(page.includes(`<link rel="canonical" href="${srv.origin}/course/neet-complete">`));
});

test('IndexNow key file is served at /<INDEXNOW_KEY>.txt (text/plain), nothing else', async () => {
  const r = await fetch(`${srv.origin}/${KEY}.txt`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await r.text(), KEY);
  assert.equal((await fetch(`${srv.origin}/${KEY}x.txt`)).status, 404);
  assert.equal((await fetch(`${srv.origin}/${KEY.toUpperCase()}.txt`)).status, 404);
});

test('scripts/indexnow-ping.mjs: dry run lists the sitemap URLs; key checks fail safely', async () => {
  const dry = await run('indexnow-ping.mjs', [srv.origin, '--key', KEY, '--dry-run']);
  assert.equal(dry.status, 0, dry.err);
  assert.match(dry.out, /Would submit \d+ URL\(s\)/);
  assert.ok(dry.out.includes(`${srv.origin}/course/neet-complete`));
  assert.ok(dry.out.includes(`${srv.origin}/about`));
  const only = await run('indexnow-ping.mjs', [srv.origin, '--only', '/course/neet-complete,/demo', '--dry-run'], { INDEXNOW_KEY: KEY });
  assert.equal(only.status, 0, only.err);
  assert.match(only.out, /Would submit 2 URL\(s\)/);
  const wrong = await run('indexnow-ping.mjs', [srv.origin, '--key', 'another-key-123', '--dry-run']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.err, /does not serve the key/);
  const nokey = await run('indexnow-ping.mjs', [srv.origin, '--dry-run'], { INDEXNOW_KEY: 'bad key!' });
  assert.equal(nokey.status, 1);
  const usage = await run('indexnow-ping.mjs', []);
  assert.equal(usage.status, 1);
});

test('set-site-origin.mjs detects the origin from index.html (no sitemap.xml needed) and is idempotent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidyora-seo-site-'));
  try {
    fs.cpSync(path.join(PROJECT, 'website'), dir, { recursive: true });
    fs.rmSync(path.join(dir, 'sitemap.xml'), { force: true });
    const before = (await run('set-site-origin.mjs', ['--show', dir])).out.trim();
    assert.match(before, /^https?:\/\/[^/]+$/);
    const set = await run('set-site-origin.mjs', ['https://vidyora.example', dir]);
    assert.equal(set.status, 0, set.err);
    const show = await run('set-site-origin.mjs', ['--show', dir]);
    assert.equal(show.out.trim(), 'https://vidyora.example');
    const home = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
    assert.ok(home.includes('<link rel="canonical" href="https://vidyora.example/">'));
    assert.ok(!home.includes(before), 'old origin fully replaced');
    const again = await run('set-site-origin.mjs', ['https://vidyora.example', dir]);
    assert.equal(again.status, 0);
    assert.match(again.out, /nothing to do/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
