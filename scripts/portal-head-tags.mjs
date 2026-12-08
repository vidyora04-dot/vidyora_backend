#!/usr/bin/env node
// Idempotently adds the PWA head tags (manifest, apple-touch-icon, app-capable metas) to every portal HTML page.
// Re-run after adding pages: node scripts/portal-head-tags.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORTAL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'portal');
const TAGS = [
  ['rel="manifest"', '<link rel="manifest" href="/portal/manifest.webmanifest">'],
  ['rel="apple-touch-icon"', '<link rel="apple-touch-icon" href="/portal/assets/icons/apple-touch-icon-180.png">'],
  ['name="apple-mobile-web-app-capable"', '<meta name="apple-mobile-web-app-capable" content="yes">'],
  ['name="mobile-web-app-capable"', '<meta name="mobile-web-app-capable" content="yes">'],
  ['name="apple-mobile-web-app-title"', '<meta name="apple-mobile-web-app-title" content="VIDYORA">'],
  ['name="apple-mobile-web-app-status-bar-style"', '<meta name="apple-mobile-web-app-status-bar-style" content="default">'],
];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'assets' ? [] : walk(p);
    return e.name.endsWith('.html') ? [p] : [];
  });
}

let changed = 0;
for (const file of walk(PORTAL)) {
  let src = fs.readFileSync(file, 'utf8');
  const missing = TAGS.filter(([probe]) => !src.includes(probe)).map(([, tag]) => tag);
  if (!missing.length) continue;
  const anchor = src.match(/^([ \t]*)<link rel="icon"[^>]*>\s*$/m) || src.match(/^([ \t]*)<title>.*<\/title>\s*$/m);
  if (!anchor) { console.warn(`skip (no favicon/title line): ${path.relative(PORTAL, file)}`); continue; }
  const indent = anchor[1];
  const line = anchor[0].replace(/\s*$/, '');
  src = src.replace(line, `${line}\n${missing.map((t) => indent + t).join('\n')}`);
  fs.writeFileSync(file, src);
  changed++;
  console.log(`updated ${path.relative(PORTAL, file)}`);
}
console.log(`${changed} file(s) updated`);
