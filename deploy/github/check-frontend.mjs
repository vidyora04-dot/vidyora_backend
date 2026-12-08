#!/usr/bin/env node
// VIDYORA frontend sanity check (no backend needed, no npm dependencies; Node 22+).
// Installed into the frontend repo as .github/scripts/check-frontend.mjs by scripts/sync-repos.sh.
//
//   node check-frontend.mjs [root]     root = folder that contains website/ and portal/ (default: cwd)
//
// Checks
//   1. Syntax of every .js/.mjs file with `node --check` (as an ES module; classic scripts as a fallback).
//   2. Every .json/.webmanifest file parses.
//   3. No external CDN / third-party assets: <script src>, <link href>, CSS @import/url(), JS import from http(s).
//      (Plain <a href> links to other sites are fine.)
//   4. No secrets (API keys, private keys, tokens) in any text file.
//   5. Local <script src>/<link href>/<img src> targets exist (/portal/* -> portal/, other /* -> website/).
// Warnings (do not fail): hard-coded http://localhost URLs (canonical/og/sitemap — replace with the real domain).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(process.argv[2] || process.cwd());
const APPS = ['website', 'portal'];
const TEXT_EXT = new Set(['.html', '.css', '.js', '.mjs', '.json', '.webmanifest', '.xml', '.txt', '.svg', '.md']);
const SKIP_DIRS = new Set(['node_modules', '.git', '.github']);

const errors = [];
const warnings = [];
const rel = (f) => path.relative(root, f);

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') && ent.name !== '.well-known') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) walk(p, out); }
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

const lineOf = (src, idx) => src.slice(0, idx).split('\n').length;

for (const app of APPS) {
  if (!fs.existsSync(path.join(root, app))) errors.push(`${app}/ folder not found under ${root}`);
}
if (errors.length) finish();

const files = APPS.flatMap((a) => walk(path.join(root, a)));
const ext = (f) => path.extname(f).toLowerCase();

// ---------- 1. JavaScript syntax ----------
let jsCount = 0;
for (const f of files.filter((x) => ['.js', '.mjs'].includes(ext(x)))) {
  jsCount++;
  const src = fs.readFileSync(f, 'utf8');
  // `node --check file.js` silently passes ESM files with syntax errors on some Node 22 versions, so the source is
  // checked via stdin with an explicit input type.
  const asModule = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: src, encoding: 'utf8' });
  if (asModule.status === 0) continue;
  let classicOk = false;
  if (!/^\s*(import|export)\b/m.test(src)) {
    try { new vm.Script(src, { filename: f }); classicOk = true; } catch { /* report the module error below */ }
  }
  if (!classicOk) {
    const msg = (asModule.stderr || '').split('\n').filter((l) => /Error|\^|^\[stdin\]:\d+/.test(l)).slice(0, 3).join(' | ');
    errors.push(`${rel(f)}: JavaScript syntax error: ${msg.replace(/\[stdin\]/g, rel(f))}`);
  }
}

// ---------- 2. JSON / manifests ----------
for (const f of files.filter((x) => ['.json', '.webmanifest'].includes(ext(x)))) {
  try { JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { errors.push(`${rel(f)}: invalid JSON (${e.message})`); }
}

// ---------- 3. external assets / CDNs, 4. secrets, 5. local references ----------
const CDN_HOSTS = /\b(?:cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|ajax\.googleapis\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|code\.jquery\.com|stackpath\.bootstrapcdn\.com|maxcdn\.bootstrapcdn\.com|cdn\.tailwindcss\.com|use\.fontawesome\.com|kit\.fontawesome\.com|cdn\.skypack\.dev|esm\.sh|ga\.jspm\.io|www\.googletagmanager\.com|www\.google-analytics\.com|connect\.facebook\.net)\b/i;
const SECRET_PATTERNS = [
  [/sk-ant-[A-Za-z0-9_-]{20,}/, 'Anthropic API key'],
  [/\bsk-(?:proj-)?[A-Za-z0-9]{32,}/, 'OpenAI-style API key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
  [/\bGOCSPX-[A-Za-z0-9_-]{20,}/, 'Google OAuth client secret'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, 'GitHub token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, 'private key'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'JWT'],
  [/\b(?:JWT_SECRET|APP_ENCRYPTION_KEY|SMTP_PASS|ANTHROPIC_API_KEY)\s*[=:]\s*['"]?[A-Za-z0-9+/=_-]{16,}/, 'server secret'],
];

const PLACEHOLDER = /your[-_]|change[-_]?me|example|placeholder|xxxx|dummy|sample/i;

function localTarget(ref, fromFile) {
  const clean = ref.split(/[?#]/)[0];
  if (!clean) return null;
  if (clean.startsWith('/')) {
    if (clean === '/portal' || clean.startsWith('/portal/')) return path.join(root, 'portal', clean.slice('/portal'.length));
    return path.join(root, 'website', clean);
  }
  return path.resolve(path.dirname(fromFile), clean);
}

function checkAssetRef(ref, f, src, idx, what) {
  const r = ref.trim();
  if (/^(?:https?:)?\/\//i.test(r)) {
    errors.push(`${rel(f)}:${lineOf(src, idx)}: external ${what} "${r}" (self-host it instead — no CDNs)`);
    return;
  }
  if (/^(?:data:|blob:|mailto:|tel:|#|javascript:)/i.test(r) || r.includes('${') || r.includes('{{')) return;
  const target = localTarget(r, f);
  if (!target) return;
  const exists = fs.existsSync(target) || fs.existsSync(`${target}.html`)
    || (fs.existsSync(target) && fs.statSync(target).isDirectory() && fs.existsSync(path.join(target, 'index.html')));
  if (!exists) errors.push(`${rel(f)}:${lineOf(src, idx)}: ${what} "${r}" not found (${rel(target)})`);
}

let localhostHits = 0;
for (const f of files.filter((x) => TEXT_EXT.has(ext(x)))) {
  const src = fs.readFileSync(f, 'utf8');
  const e = ext(f);

  for (const [re, label] of SECRET_PATTERNS) {
    for (const m of src.matchAll(new RegExp(re.source, 'g'))) {
      if (PLACEHOLDER.test(m[0])) continue; // documentation samples such as SMTP_PASS=your-smtp-password
      errors.push(`${rel(f)}:${lineOf(src, m.index)}: possible secret (${label}) — never put secrets in the frontend`);
      break;
    }
  }

  if (e !== '.md') {
    const cdn = CDN_HOSTS.exec(src);
    if (cdn) errors.push(`${rel(f)}:${lineOf(src, cdn.index)}: reference to CDN/tracker host "${cdn[0]}"`);
  }

  if (e === '.html') {
    for (const m of src.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) checkAssetRef(m[1], f, src, m.index, 'script');
    for (const m of src.matchAll(/<link\b[^>]*>/gi)) {
      const tag = m[0];
      const rels = (/\brel\s*=\s*["']([^"']+)["']/i.exec(tag) || [])[1] || '';
      if (/\b(?:canonical|alternate|preconnect|dns-prefetch|me|author|license)\b/i.test(rels)) continue;
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag);
      if (href) checkAssetRef(href[1], f, src, m.index, `<link rel="${rels}">`);
    }
    for (const m of src.matchAll(/<(?:img|source|video|audio)\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) checkAssetRef(m[1], f, src, m.index, 'media');
    for (const m of src.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      for (const u of m[1].matchAll(/url\(\s*["']?(https?:)?\/\/[^)"']+/gi)) errors.push(`${rel(f)}:${lineOf(src, m.index)}: external url() in <style>: ${u[0]}`);
    }
  }
  if (e === '.css') {
    for (const m of src.matchAll(/@import\s+(?:url\()?\s*["']?((?:https?:)?\/\/[^"')\s;]+)/gi)) errors.push(`${rel(f)}:${lineOf(src, m.index)}: external @import ${m[1]}`);
    for (const m of src.matchAll(/url\(\s*["']?((?:https?:)?\/\/[^"')]+)/gi)) errors.push(`${rel(f)}:${lineOf(src, m.index)}: external url(${m[1]})`);
  }
  if (e === '.js' || e === '.mjs') {
    for (const m of src.matchAll(/(?:\bimport\s*(?:[\w${}*,\s]+\s+from\s*)?|\bimport\s*\(\s*)["']((?:https?:)?\/\/[^"']+)["']/g)) {
      errors.push(`${rel(f)}:${lineOf(src, m.index)}: external module import ${m[1]}`);
    }
    for (const m of src.matchAll(/importScripts\(\s*["']((?:https?:)?\/\/[^"']+)/g)) errors.push(`${rel(f)}:${lineOf(src, m.index)}: external importScripts ${m[1]}`);
  }

  const lh = src.match(/https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/g);
  if (lh && !['.md', '.js', '.mjs'].includes(e)) { localhostHits += lh.length; if (warnings.length < 5) warnings.push(`${rel(f)}: ${lh.length}x ${lh[0]}`); }
}
if (localhostHits) {
  warnings.push(`${localhostHits} hard-coded localhost URL(s) in total (canonical / og:url / sitemap). Before going live replace them with the real domain — see docs/DEPLOY.md in the backend repo.`);
}

finish();

function finish() {
  for (const w of warnings) console.log(`warning: ${w}`);
  if (errors.length) {
    for (const e of errors) console.error(`error: ${e}`);
    console.error(`\nFrontend check FAILED: ${errors.length} problem(s).`);
    process.exit(1);
  }
  console.log(`Frontend check passed: ${jsCount} JS files, ${files.length} files in ${APPS.join('/ + ')}/.`);
  process.exit(0);
}
