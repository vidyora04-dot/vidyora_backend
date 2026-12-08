#!/usr/bin/env node
// Rewrites the public site origin used in the website's absolute SEO URLs (canonical, og:url / og:image,
// sitemap.xml <loc>, robots.txt Sitemap:) to the given origin. Node built-ins only.
//
//   node scripts/set-site-origin.mjs https://vidyora.in                 # website/ next to scripts/
//   node scripts/set-site-origin.mjs https://vidyora.in /path/to/website  # explicit website folder
//   node scripts/set-site-origin.mjs https://vidyora.in --dry-run        # show what would change
//   node scripts/set-site-origin.mjs --show                              # print the current origin
//
// The current origin is detected from website/sitemap.xml (first <loc>), so the script is idempotent and can
// be run again with another origin at any time. The repository keeps http://localhost:5000 (development).
// Only website/**/*.html, sitemap.xml and robots.txt are touched (never README/JS/CSS).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const show = args.includes('--show');
const positional = args.filter((a) => !a.startsWith('--'));

function die(msg) { console.error(`set-site-origin: ${msg}`); process.exit(1); }

function findWebsite(explicit) {
  const candidates = explicit ? [path.resolve(explicit)] : [
    path.resolve(HERE, '..', 'website'), // this workspace / a repo that holds website/
    path.resolve(HERE, '..', '..', 'vidyora_frontend', 'website'), // split repos side by side (deploy layout)
  ];
  const hit = candidates.find((d) => fs.existsSync(path.join(d, 'sitemap.xml')));
  if (!hit) die(`no website folder with sitemap.xml found (looked in: ${candidates.join(', ')})`);
  return hit;
}

function normalizeOrigin(value) {
  let u;
  try { u = new URL(value); } catch { die(`"${value}" is not a URL. Example: https://vidyora.in`); }
  if (!/^https?:$/.test(u.protocol)) die('the origin must start with http:// or https://');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash || u.username || u.password) {
    die(`give only scheme + host (+ port), e.g. https://vidyora.in — not "${value}"`);
  }
  return u.origin;
}

function detectOrigin(dir) {
  const xml = fs.readFileSync(path.join(dir, 'sitemap.xml'), 'utf8');
  const m = xml.match(/<loc>\s*([^<\s]+)\s*<\/loc>/);
  if (!m) die('sitemap.xml has no <loc> entry to detect the current origin from');
  try { return new URL(m[1]).origin; } catch { return die(`sitemap.xml <loc> is not a URL: ${m[1]}`); }
}

function listFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'assets' && !e.name.startsWith('.')) out.push(...listFiles(p)); }
    else if (e.name.endsWith('.html')) out.push(p);
  }
  return out;
}

const websiteDir = findWebsite(show ? positional[0] : positional[1]);
const current = detectOrigin(websiteDir);
if (show) { console.log(current); process.exit(0); }
if (!positional[0]) die('usage: node scripts/set-site-origin.mjs <origin> [websiteDir] [--dry-run]   (or --show)');
const next = normalizeOrigin(positional[0]);

console.log(`Website: ${websiteDir}`);
console.log(`Current origin: ${current}`);
if (current === next) { console.log(`Already set to ${next} — nothing to do.`); process.exit(0); }

// Match the origin only as a whole origin (followed by "/", a quote, "<", whitespace or end), so
// http://localhost:5000 never matches inside http://localhost:50001.
const esc = current.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const re = new RegExp(`${esc}(?=[/"'<\\s]|$)`, 'g');
const files = [...listFiles(websiteDir), path.join(websiteDir, 'sitemap.xml'), path.join(websiteDir, 'robots.txt')]
  .filter((f) => fs.existsSync(f));
let total = 0;
let changed = 0;
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  let n = 0;
  const out = src.replace(re, () => { n++; return next; });
  if (!n) continue;
  total += n;
  changed++;
  console.log(`  ${path.relative(websiteDir, f)}: ${n}`);
  if (!dryRun) fs.writeFileSync(f, out);
}
console.log(`${dryRun ? 'Would replace' : 'Replaced'} ${total} URL(s) in ${changed} file(s): ${current} → ${next}`);
