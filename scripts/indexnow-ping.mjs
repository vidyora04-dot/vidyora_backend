#!/usr/bin/env node
// §40 IndexNow: tells Bing, Yandex, Seznam, Naver … (via api.indexnow.org) that the site's URLs are new or changed.
// Reads every <loc> of <origin>/sitemap.xml, checks that <origin>/<key>.txt serves the key, then submits the URLs
// (batches of ≤ 10 000). Node built-ins only.
//
//   INDEXNOW_KEY=… node scripts/indexnow-ping.mjs https://vidyoraglobal.com            # submit all sitemap URLs
//   node scripts/indexnow-ping.mjs https://vidyoraglobal.com --key <key>                 # key on the command line
//   node scripts/indexnow-ping.mjs https://vidyoraglobal.com --dry-run                   # list, do not submit
//   node scripts/indexnow-ping.mjs https://vidyoraglobal.com --only /course/neet-complete,/demo   # just these paths
//
// Without --key the key comes from INDEXNOW_KEY in the environment, else from backend/.env. The server must run with the
// same INDEXNOW_KEY so that the key file is reachable (that is how the search engines verify ownership).
// Exit codes: 0 ok (or dry run) · 1 usage / fetch / verification error · 2 IndexNow refused the submission.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENDPOINT = process.env.INDEXNOW_ENDPOINT || 'https://api.indexnow.org/indexnow';
const BATCH = 10_000;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const optValues = new Set(['--key', '--only'].map((n) => opt(n)).filter(Boolean));
const positional = args.filter((a) => !a.startsWith('--') && !optValues.has(a));
const dryRun = flag('--dry-run');

function die(msg, code = 1) { console.error(`indexnow-ping: ${msg}`); process.exit(code); }

function keyFromDotenv() {
  try {
    const env = fs.readFileSync(path.resolve(HERE, '..', 'backend', '.env'), 'utf8');
    const m = env.match(/^\s*INDEXNOW_KEY\s*=\s*["']?([A-Za-z0-9-]+)["']?\s*$/m);
    return m ? m[1] : '';
  } catch { return ''; }
}

if (!positional[0]) die('usage: node scripts/indexnow-ping.mjs <origin> [--key KEY] [--only /a,/b] [--dry-run]');
let origin;
try {
  const u = new URL(positional[0]);
  if (!/^https?:$/.test(u.protocol) || (u.pathname !== '/' && u.pathname !== '')) throw new Error('x');
  origin = u.origin;
} catch { die(`"${positional[0]}" is not an origin like https://vidyora.in`); }

const key = opt('--key') || process.env.INDEXNOW_KEY || keyFromDotenv();
if (!/^[A-Za-z0-9-]{8,128}$/.test(key || '')) die('no valid IndexNow key (8-128 chars a-z A-Z 0-9 -): pass --key or set INDEXNOW_KEY');
const keyLocation = `${origin}/${key}.txt`;

async function text(url) {
  const r = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'vidyora-indexnow-ping' } });
  if (!r.ok) die(`${url} → HTTP ${r.status}`);
  return r.text();
}

const sitemap = await text(`${origin}/sitemap.xml`);
let urls = [...sitemap.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
const host = new URL(origin).host;
urls = urls.filter((u) => { try { return new URL(u).host === host; } catch { return false; } });
const only = opt('--only');
if (only) {
  const want = new Set(only.split(',').map((p) => p.trim()).filter(Boolean));
  urls = urls.filter((u) => want.has(new URL(u).pathname));
}
if (!urls.length) die('no URLs to submit (sitemap empty, other host, or --only matched nothing)');

const keyRes = await fetch(keyLocation, { redirect: 'follow', headers: { 'user-agent': 'vidyora-indexnow-ping' } });
const served = keyRes.ok ? (await keyRes.text()).trim() : '';
if (served !== key) die(`${keyLocation} does not serve the key (HTTP ${keyRes.status}) — start the server with the same INDEXNOW_KEY first`);

console.log(`${dryRun ? 'Would submit' : 'Submitting'} ${urls.length} URL(s) of ${host} to ${ENDPOINT} (key file ${keyLocation})`);
if (dryRun) { for (const u of urls) console.log(`  ${u}`); process.exit(0); }

for (let i = 0; i < urls.length; i += BATCH) {
  const urlList = urls.slice(i, i + BATCH);
  const r = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host, key, keyLocation, urlList }),
  });
  // 200 OK / 202 Accepted = received; 4xx = key or URL problem (see https://www.indexnow.org/documentation).
  if (r.status !== 200 && r.status !== 202) die(`IndexNow answered HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`, 2);
  console.log(`  batch ${i / BATCH + 1}: ${urlList.length} URL(s) → HTTP ${r.status}`);
}
console.log('Done.');
