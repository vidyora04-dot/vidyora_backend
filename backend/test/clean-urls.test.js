// §37 clean URLs: every website/portal page is served without ".html"; legacy *.html, /index and the wrong
// trailing-slash spelling answer 301 to the canonical URL (query kept); assets, /api and 404s are unaffected;
// traversal attempts are never served. Also: no internal link in the shipped HTML still points at a .html URL.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEBSITE = path.join(PROJECT, 'website');
const PORTAL = path.join(PROJECT, 'portal');

let srv;
before(async () => { srv = await startServer({ seed: false }); });
after(() => srv.close());

/** Raw request: the path is sent byte-for-byte (fetch would normalise "..", "//" and %2e). No redirect following. */
function raw(rawPath, method = 'GET', headers = {}) {
  const { hostname, port } = new URL(srv.origin);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: rawPath, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function htmlFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'assets' && e.name !== 'node_modules') out.push(...htmlFiles(p, base)); }
    else if (e.name.endsWith('.html')) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/** website/courses/index.html → /courses/ ; portal/admin/users.html → /portal/admin/users */
const cleanOf = (prefix, rel) => {
  const noExt = rel.replace(/\.html$/, '');
  return `${prefix}/${noExt.endsWith('index') ? noExt.slice(0, -'index'.length) : noExt}`;
};

const PAGES = [
  // course.html is the §40 template of the server-rendered /course/<slug> pages (test/seo.test.js), not a page itself.
  ...htmlFiles(WEBSITE).filter((f) => f !== '404.html' && f !== 'course.html').map((f) => ({ file: path.join(WEBSITE, f), legacy: `/${f}`, clean: cleanOf('', f) })),
  ...htmlFiles(PORTAL).map((f) => ({ file: path.join(PORTAL, f), legacy: `/portal/${f}`, clean: cleanOf('/portal', f) })),
];

test('every page answers 200 at its clean URL with the page itself, HTML cache + security headers', async () => {
  assert.ok(PAGES.length > 60, `expected all pages, found ${PAGES.length}`);
  for (const p of PAGES) {
    const r = await raw(p.clean);
    assert.equal(r.status, 200, `${p.clean} → ${r.status}`);
    assert.match(r.headers['content-type'], /^text\/html/, p.clean);
    assert.equal(r.body, fs.readFileSync(p.file, 'utf8'), `${p.clean} serves ${p.file}`);
    assert.equal(r.headers['cache-control'], 'no-cache', p.clean);
    assert.ok(r.headers.etag, p.clean);
    assert.ok(r.headers['content-security-policy'], p.clean);
    assert.equal(r.headers['x-frame-options'], 'DENY', p.clean);
  }
  // HEAD and conditional GET work on clean URLs.
  const head = await raw('/courses/neet', 'HEAD');
  assert.equal(head.status, 200);
  const etag = (await raw('/about')).headers.etag;
  assert.equal((await raw('/about', 'GET', { 'if-none-match': etag })).status, 304);
  // Area CSPs still apply: website allows youtube-nocookie frames, the portal allows blob: media.
  assert.match((await raw('/videos')).headers['content-security-policy'], /youtube-nocookie/);
  assert.match((await raw('/portal/live')).headers['content-security-policy'], /media-src[^;]*blob:/);
});

test('legacy *.html URLs 301 to the clean URL and keep the query string', async () => {
  for (const p of PAGES) {
    const r = await raw(`${p.legacy}?a=1&b=x%20y`);
    assert.equal(r.status, 301, `${p.legacy} → ${r.status}`);
    assert.equal(r.headers.location, `${p.clean}?a=1&b=x%20y`, p.legacy);
  }
  const cases = [
    ['/index.html', '/'], ['/index', '/'], ['/courses/index', '/courses/'], ['/portal/index', '/portal/'],
    ['/portal/admin/index.html', '/portal/admin/'],
    ['/portal/login.html?next=%2Fportal%2Fadmin%2Fusers.html', '/portal/login?next=%2Fportal%2Fadmin%2Fusers.html'],
    ['/portal/reset-password.html?token=abc_DEF-123', '/portal/reset-password?token=abc_DEF-123'],
  ];
  for (const [from, to] of cases) {
    const r = await raw(from);
    assert.equal(r.status, 301, from);
    assert.equal(r.headers.location, to, from);
  }
  // The redirect is followed to the page itself.
  const followed = await fetch(`${srv.origin}/courses/neet.html?x=1`);
  assert.equal(followed.status, 200);
  assert.equal(new URL(followed.url).pathname + new URL(followed.url).search, '/courses/neet?x=1');
});

test('trailing-slash policy: pages have none, directory indexes have one', async () => {
  const cases = [
    ['/about/', '/about'], ['/courses/neet/', '/courses/neet'], ['/portal/admin/users/', '/portal/admin/users'],
    ['/courses', '/courses/'], ['/portal', '/portal/'], ['/portal/admin', '/portal/admin/'],
    ['/portal/student', '/portal/student/'], ['/portal/teacher?x=1', '/portal/teacher/?x=1'],
  ];
  for (const [from, to] of cases) {
    const r = await raw(from);
    assert.equal(r.status, 301, `${from} → ${r.status}`);
    assert.equal(r.headers.location, to, from);
  }
  for (const ok of ['/', '/courses/', '/portal/', '/portal/admin/', '/portal/student/', '/portal/teacher/']) {
    assert.equal((await raw(ok)).status, 200, ok);
  }
});

test('assets, manifest, service worker, sitemap, robots and /api are unaffected', async () => {
  const assets = [
    ['/sitemap.xml', /xml/], ['/robots.txt', /text\/plain/], ['/manifest.webmanifest', /manifest/],
    ['/portal/sw.js', /javascript/], ['/portal/manifest.webmanifest', /manifest/],
    ['/assets/css/base.css', /css/], ['/portal/assets/css/base.css', /css/], ['/portal/assets/js/core/auth.js', /javascript/],
  ];
  for (const [u, type] of assets) {
    const r = await raw(u);
    assert.equal(r.status, 200, u);
    assert.match(r.headers['content-type'], type, u);
  }
  const versioned = await raw('/assets/css/base.css?v=37');
  assert.match(versioned.headers['cache-control'], /immutable/);
  const api = await raw('/api/v1/health');
  assert.equal(api.status, 200);
  assert.match(api.headers['content-type'], /json/);
  const apiMissing = await raw('/api/v1/nope.html');
  assert.equal(apiMissing.status, 404);
  assert.match(apiMissing.headers['content-type'], /json/);
  assert.equal((await raw('/api/v1/public/settings')).status, 200);
  // Uploaded files are only reachable through the API, never as a static path.
  assert.equal((await raw('/uploads/materials/x.pdf')).status, 404);
});

test('unknown pages are the real 404 page with status 404', async () => {
  const notFoundPage = fs.readFileSync(path.join(WEBSITE, '404.html'), 'utf8');
  for (const u of ['/nope', '/nope.html', '/nope/', '/courses/nope', '/courses/nope.html', '/portal/nope', '/portal/admin/nope.html',
    '/404', '/404.html', '/about.html/', '/about/x', '/index/', '/assets/nope.css']) {
    const r = await raw(u);
    assert.equal(r.status, 404, `${u} → ${r.status}`);
    assert.equal(r.body, notFoundPage, u);
  }
});

test('traversal, dotfiles, double slashes and malformed escapes are never served (no open redirect either)', async () => {
  const attempts = [
    '/..%2f.env', '/..%2fbackend%2f.env', '/%2e%2e/backend/.env', '/portal/../backend/.env', '/portal/%2e%2e/backend/.env',
    '/portal/..%2f..%2fbackend%2f.env', '/../backend/.env', '/..%5cbackend%5c.env', '/.env', '/portal/.env', '/.git/config',
    '/portal/..%2fbackend%2fsrc%2fapp.js', '/portal/%2e%2e%2fbackend%2fpackage', '/courses/..%2f..%2fbackend%2fpackage.json',
    '/%E0%A4%A', '/about%00.html', '//evil.example/about.html', '//evil.example/', '/portal//admin/users.html', '/\\evil.example/about',
  ];
  for (const u of attempts) {
    const r = await raw(u);
    assert.notEqual(r.status, 200, `${u} must not be served`);
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.location || '';
      assert.ok(loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith('/\\'), `${u} → unsafe redirect ${loc}`);
    }
    assert.ok(!/JWT_SECRET|"name": "vidyora-backend"|createApp/.test(r.body), `${u} leaked a backend file`);
  }
});

test('non-GET requests to pages are not served', async () => {
  assert.equal((await raw('/about', 'POST')).status, 404);
  assert.equal((await raw('/about.html', 'DELETE')).status, 404);
});

test('no internal link in the shipped HTML/JS/sitemap/manifest points at a .html URL', () => {
  const offenders = [];
  const scan = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') scan(p); continue; }
      if (!/\.(html|js|xml|webmanifest)$/.test(e.name)) continue;
      const src = fs.readFileSync(p, 'utf8');
      // href/src/action/content attributes, quoted URL strings and <loc> entries
      const re = /(?:href|action|content)\s*=\s*["']([^"']*)["']|<loc>([^<]*)<\/loc>|["'`](\/[^"'`\s]*)["'`]/g;
      for (const m of src.matchAll(re)) {
        const v = m[1] ?? m[2] ?? m[3];
        if (/\.html(?:[?#]|$)/.test(v)) offenders.push(`${path.relative(PROJECT, p)}: ${v}`);
      }
    }
  };
  scan(WEBSITE);
  scan(PORTAL);
  assert.deepEqual(offenders, []);
});

test('stored legacy portal links are migrated to clean URLs (idempotent)', async () => {
  const { migrate } = await import('../src/db/migrate.js');
  const { cleanPortalLink } = await import('../src/db/migrate-clean-urls.js');
  assert.equal(cleanPortalLink('/portal/student/tests.html'), '/portal/student/tests');
  assert.equal(cleanPortalLink('/portal/recording.html?id=4'), '/portal/recording?id=4');
  assert.equal(cleanPortalLink('/portal/admin/index.html#x'), '/portal/admin/#x');
  assert.equal(cleanPortalLink('/portal/index.html'), '/portal/');
  assert.equal(cleanPortalLink('/portal/student/tests'), '/portal/student/tests');
  assert.equal(cleanPortalLink('https://example.com/a.html'), 'https://example.com/a.html');

  srv.q.run("INSERT INTO users (name, email, password_hash, role_id) VALUES ('Clean Url', 'clean.url@vidyora.local', 'x', ?)", srv.q.roleId('student'));
  const uid = srv.q.userId('clean.url@vidyora.local');
  srv.q.run("INSERT INTO notifications (user_id, type, title, link) VALUES (?, 'announcement', 'a', '/portal/student/doubts.html?x=1')", uid);
  srv.q.run("INSERT INTO notifications (user_id, type, title, link) VALUES (?, 'announcement', 'b', '/portal/student/index.html')", uid);
  migrate();
  migrate();
  const links = srv.q.all('SELECT link FROM notifications WHERE user_id = ? ORDER BY id', uid).map((r) => r.link);
  assert.deepEqual(links, ['/portal/student/doubts?x=1', '/portal/student/']);
});

test('non-public files in the static roots are a real 404 (README.md, maps, scripts, dotfiles)', async () => {
  const notFoundPage = fs.readFileSync(path.join(WEBSITE, '404.html'), 'utf8');
  for (const u of ['/README.md', '/portal/README.md', '/readme.MD', '/assets/js/courses.js.map', '/deploy.sh', '/x.mjs',
    '/portal/assets/js/core/auth.mjs', '/config.json', '/assets/notes.txt', '/portal/.htaccess', '/.well-known/x.md', '/index.html.bak']) {
    const r = await raw(u);
    assert.equal(r.status, 404, `${u} → ${r.status}`);
    assert.equal(r.body, notFoundPage, u);
  }
  for (const ok of ['/robots.txt', '/sitemap.xml', '/portal/sw.js', '/portal/assets/favicon.svg']) assert.equal((await raw(ok)).status, 200, ok);
});

test('compression: gzip/br for text types ≥ 1 KB; never for Range, SSE, downloads or images; ETag/cache kept', async () => {
  const br = await raw('/about', 'GET', { 'accept-encoding': 'br, gzip' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers['cache-control'], 'no-cache');
  assert.ok(br.headers.etag);
  assert.match(br.headers.vary || '', /accept-encoding/i);
  const gz = await raw('/assets/css/base.css', 'GET', { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal((await raw('/portal/assets/js/core/menu.js', 'GET', { 'accept-encoding': 'gzip' })).headers['content-encoding'], 'gzip');
  assert.equal((await raw('/sitemap.xml', 'GET', { 'accept-encoding': 'gzip' })).headers['content-encoding'], 'gzip');
  // fetch decompresses transparently: the page is byte-identical.
  assert.equal(await (await fetch(`${srv.origin}/about`)).text(), fs.readFileSync(path.join(WEBSITE, 'about.html'), 'utf8'));
  // conditional GET still answers 304 with compression on
  assert.equal((await raw('/about', 'GET', { 'accept-encoding': 'gzip', 'if-none-match': br.headers.etag })).status, 304);
  // no Accept-Encoding → identity
  assert.equal((await raw('/about')).headers['content-encoding'], undefined);
  // Range requests and already-compressed types are never compressed
  const ranged = await raw('/assets/css/base.css', 'GET', { 'accept-encoding': 'gzip', range: 'bytes=0-99' });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-encoding'], undefined);
  const png = fs.readdirSync(path.join(PORTAL, 'assets', 'icons')).find((f) => f.endsWith('.png'));
  assert.equal((await raw(`/portal/assets/icons/${png}`, 'GET', { 'accept-encoding': 'gzip' })).headers['content-encoding'], undefined);

  const { shouldCompress } = await import('../src/middleware/delivery.js');
  const res = (h) => ({ getHeader: (k) => h[k] });
  assert.equal(shouldCompress({ headers: {} }, res({ 'Content-Type': 'text/event-stream; charset=utf-8' })), false);
  assert.equal(shouldCompress({ headers: {} }, res({ 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename=x.csv' })), false);
  assert.equal(shouldCompress({ headers: {} }, res({ 'Content-Type': 'video/webm' })), false);
  assert.equal(shouldCompress({ headers: {} }, res({ 'Content-Type': 'application/pdf' })), false);
  assert.equal(shouldCompress({ headers: { range: 'bytes=0-1' } }, res({ 'Content-Type': 'text/html' })), false);
  assert.equal(shouldCompress({ headers: {} }, res({ 'Content-Type': 'application/json; charset=utf-8' })), true);
  assert.equal(shouldCompress({ headers: {} }, res({ 'Content-Type': 'image/svg+xml' })), true);
});

test('www → apex redirect is off without PUBLIC_ORIGIN', async () => {
  const r = await raw('/about?x=1', 'GET', { host: 'www.vidyora.example' });
  assert.equal(r.status, 200);
});
