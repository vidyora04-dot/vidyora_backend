// §40 SEO infrastructure with PUBLIC_ORIGIN set: server-rendered /course/<slug> (content, escaping, JSON-LD, 404, 301
// from the legacy ?slug= URL), dynamic sitemap.xml / robots.txt / llms.txt / llms-full.txt, X-Robots-Tag on portal/API
// only, crawlers never throttled, IndexNow key file off without INDEXNOW_KEY.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEBSITE = path.join(PROJECT, 'website');
const ORIGIN = 'https://vidyora.example';

let srv;
let admin;
before(async () => {
  srv = await startServer({ env: { PUBLIC_ORIGIN: ORIGIN, INDEXNOW_KEY: '' } });
  admin = await srv.as('admin@vidyora.local');
});
after(() => srv.close());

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

const notFoundPage = () => fs.readFileSync(path.join(WEBSITE, '404.html'), 'utf8');
const ldBlocks = (html) => [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
const metaOf = (html, key, attr = 'name') => (html.match(new RegExp(`<meta ${attr}="${key}" content="([^"]*)">`)) || [])[1];
const locsOf = (xml) => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);

test('GET /course/<slug> is server-rendered: head, hero, details, outline, JSON-LD, caching', async () => {
  const r = await raw('/course/neet-complete');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/html/);
  assert.equal(r.headers['cache-control'], 'no-cache');
  assert.ok(r.headers.etag);
  assert.equal(r.headers['x-robots-tag'], undefined, 'public pages carry no X-Robots-Tag');
  assert.ok(r.headers['content-security-policy']);
  assert.equal((await raw('/course/neet-complete', 'GET', { 'if-none-match': r.headers.etag })).status, 304);
  assert.equal((await raw('/course/neet-complete', 'HEAD')).status, 200);

  const html = r.body;
  const course = srv.q.one("SELECT * FROM courses WHERE slug = 'neet-complete'");
  assert.match(html, /<html[^>]* data-ssr>/);
  assert.match(html, /<title>NEET Complete — Live Classes in Small Batches \| VIDYORA<\/title>/);
  assert.equal(metaOf(html, 'description'), course.short_description);
  assert.match(html, new RegExp(`<link rel="canonical" href="${ORIGIN}/course/neet-complete">`));
  assert.equal(metaOf(html, 'og:url', 'property'), `${ORIGIN}/course/neet-complete`);
  assert.equal(metaOf(html, 'og:title', 'property'), 'NEET Complete | VIDYORA');
  assert.equal(metaOf(html, 'og:image', 'property'), `${ORIGIN}/assets/img/og-neet.png`, 'program image of the NEET landing page');
  assert.equal(metaOf(html, 'og:image:width', 'property'), '1200');
  assert.equal(metaOf(html, 'og:image:height', 'property'), '630');
  assert.match(metaOf(html, 'og:image:alt', 'property'), /NEET/);
  assert.equal(metaOf(html, 'twitter:card'), 'summary_large_image');
  assert.equal(metaOf(html, 'twitter:image'), `${ORIGIN}/assets/img/og-neet.png`);
  assert.ok(metaOf(html, 'twitter:image:alt'));
  assert.match(metaOf(html, 'robots'), /^index, follow, max-image-preview:large/);
  assert.ok(html.includes('>NEET coaching</a>'), 'descriptive footer links like the other pages');
  // every referenced program image exists
  for (const img of ['og-default', 'og-school', 'og-neet', 'og-jee', 'og-nursing']) assert.ok(fs.existsSync(path.join(WEBSITE, 'assets', 'img', `${img}.png`)), img);
  const school = await raw('/course/class-6-8-foundation');
  assert.equal(metaOf(school.body, 'og:image', 'property'), `${ORIGIN}/assets/img/og-school.png`);
  assert.equal(metaOf(html, 'twitter:title'), 'NEET Complete | VIDYORA');
  assert.ok(metaOf(html, 'twitter:description'));
  assert.match(html, /<h1 id="page-title" data-course-title>NEET Complete<\/h1>/);
  assert.match(html, /data-crumb-current>NEET Complete</);
  assert.match(html, /<div class="course-detail" data-detail-body>/, 'details visible without JavaScript');
  assert.match(html, /data-detail-loading[^>]* hidden/);
  assert.doesNotMatch(html, /<noscript>/);
  for (const s of ['Botany', 'Zoology', '₹65,000', 'Max 6 students per batch']) assert.ok(html.includes(s), s);
  assert.ok(html.includes(course.description.replace(/&/g, '&amp;').slice(0, 40)), 'description');
  assert.match(html, /href="\/demo\?course=NEET%20Complete"/);
  // curriculum outline: published lessons only, previews badged, section visible
  assert.match(html, /<section class="section curriculum-section" id="course-curriculum" aria-labelledby="curriculum-title">/);
  assert.ok(html.includes('Welcome &amp; how this course works'));
  assert.ok(html.includes('Free preview</span>'));
  assert.ok(!html.includes('Practice quiz (coming soon)'), 'draft lesson is not on the page');

  const [courseLd, crumbs] = ldBlocks(html.slice(0, html.indexOf('</head>')));
  assert.equal(courseLd['@type'], 'Course');
  assert.equal(courseLd.name, 'NEET Complete');
  assert.equal(courseLd.url, `${ORIGIN}/course/neet-complete`);
  assert.equal(courseLd.provider['@type'], 'EducationalOrganization');
  assert.equal(courseLd.provider.url, `${ORIGIN}/`);
  assert.equal(courseLd.hasCourseInstance[0]['@type'], 'CourseInstance');
  assert.equal(courseLd.hasCourseInstance[0].courseMode, 'Online');
  assert.deepEqual(courseLd.offers[0], { '@type': 'Offer', category: 'Paid', price: 65000, priceCurrency: 'INR', url: `${ORIGIN}/course/neet-complete` });
  const outline = (await admin.get('/public/courses/neet-complete/curriculum')).data;
  assert.deepEqual(courseLd.syllabusSections.map((s) => s.name), outline.modules.map((m) => m.title));
  assert.ok(courseLd.syllabusSections.every((s) => s['@type'] === 'Syllabus'));
  assert.ok(!('aggregateRating' in courseLd) && !('review' in courseLd), 'no invented ratings/reviews');
  assert.equal(crumbs['@type'], 'BreadcrumbList');
  assert.deepEqual(crumbs.itemListElement.map((i) => [i.position, i.name, i.item]), [
    [1, 'Home', `${ORIGIN}/`], [2, 'Courses', `${ORIGIN}/courses/`], [3, 'Competitive Exams', `${ORIGIN}/courses/neet`],
    [4, 'NEET Complete', `${ORIGIN}/course/neet-complete`],
  ]);
});

test('course page escapes every DB value (HTML and JSON-LD) and the client keeps working on it', async () => {
  const cat = srv.q.one("SELECT id FROM categories WHERE slug = 'school'").id;
  const evil = '<img src=x onerror=alert(1)>';
  const c = await admin.post('/courses', {
    category_id: cat, slug: 'xss-seo-course', title: `XSS ${evil} </script><script>alert(2)</script> "q" 'a' & b`,
    short_description: `Short ${evil} "quoted"`, description: `Desc </p><script>alert(3)</script>`, level: `<b>lvl</b>`,
    fee: 0, fee_text: '<i>fee</i> $& $1', language: 'English <u>', overview: `Para one ${evil}\n\nPara <two>`,
    outcomes: [`Learn ${evil}`], requirements: ['Req </li><script>x</script>'], status: 'published',
  });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  assert.equal((await admin.post(`/courses/${c.data.id}/subjects`, { name: `Sub ${evil}` })).status, 201);
  const r = await raw('/course/xss-seo-course');
  assert.equal(r.status, 200);
  const body = r.body;
  assert.ok(!body.includes(evil), 'raw img tag never rendered');
  assert.ok(!/<script>alert/.test(body), 'no injected script');
  assert.ok(!body.includes('<b>lvl</b>') && !body.includes('<i>fee</i>') && !body.includes('<u>'));
  assert.ok(body.includes('&lt;img src=x onerror=alert(1)&gt;'), 'shown as text');
  assert.ok(body.includes('&lt;i&gt;fee&lt;/i&gt; $&amp; $1'), '"$" patterns are not interpreted');
  assert.match(body, /<p>Para one &lt;img src=x onerror=alert\(1\)&gt;<\/p><p>Para &lt;two&gt;<\/p>/);
  // JSON-LD: valid JSON, original strings, and nothing that can close the <script> element.
  const head = body.slice(0, body.indexOf('</head>'));
  const scripts = [...head.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 2);
  for (const s of scripts) assert.ok(!/[<>]/.test(s), 'no raw < or > inside JSON-LD');
  const ld = JSON.parse(scripts[0]);
  assert.equal(ld.name, `XSS ${evil} </script><script>alert(2)</script> "q" 'a' & b`);
  assert.ok(!('offers' in ld), 'no Offer without a fee');
  const title = (body.match(/<title>([^<]*)<\/title>/) || [])[1];
  assert.ok(title.startsWith('XSS &lt;img'), title);
  // Attribute values stay inside their quotes.
  assert.match(body, /<meta name="description" content="Short &lt;img src=x onerror=alert\(1\)&gt; &quot;quoted&quot;">/);
});

test('unknown, draft, inactive and unpublished courses are the real 404 page (status 404)', async () => {
  const cat = srv.q.one("SELECT id FROM categories WHERE slug = 'nursing'").id;
  const draft = await admin.post('/courses', { category_id: cat, slug: 'seo-draft-course', title: 'SEO Draft Course', status: 'draft' });
  assert.equal(draft.status, 201);
  const inactive = await admin.post('/courses', { category_id: cat, slug: 'seo-inactive-course', title: 'SEO Inactive', is_active: false });
  assert.equal(inactive.status, 201);
  for (const u of ['/course/does-not-exist', '/course/seo-draft-course', '/course/seo-inactive-course', '/course/a.b', '/course/x/y',
    '/course/%E0%A4%A', '/course/..%2f..%2fbackend%2f.env', '/course/-bad-', '/course?slug=does-not-exist', '/course?slug=seo-draft-course',
    '/course?slug=..%2f.env']) {
    const r = await raw(u);
    assert.equal(r.status, 404, `${u} → ${r.status}`);
    assert.equal(r.body, notFoundPage(), u);
  }
  // Publishing makes it a page; unpublishing (draft) or archiving makes it a 404 again.
  const live = await admin.post('/courses', { category_id: cat, slug: 'seo-toggle-course', title: 'SEO Toggle Course', status: 'published' });
  assert.equal((await raw('/course/seo-toggle-course')).status, 200);
  assert.equal((await admin.post(`/courses/${live.data.id}/archive`)).status, 200);
  assert.equal((await raw('/course/seo-toggle-course')).status, 404);
});

test('legacy /course?slug= URLs 301 to /course/<slug> (other query kept); one spelling per course page', async () => {
  const cases = [
    ['/course?slug=neet-complete', '/course/neet-complete'],
    ['/course?slug=neet-complete&utm_source=mail', '/course/neet-complete?utm_source=mail'],
    ['/course.html?slug=neet-complete', '/course/neet-complete'],
    ['/course?slug=NEET-Complete', '/course/neet-complete'],
    ['/course', '/courses/'], ['/course.html', '/courses/'], ['/course/', '/courses/'],
    ['/course/neet-complete/', '/course/neet-complete'],
    ['/course/NEET-Complete', '/course/neet-complete'],
  ];
  for (const [from, to] of cases) {
    const r = await raw(from);
    assert.equal(r.status, 301, `${from} → ${r.status}`);
    assert.equal(r.headers.location, to, from);
  }
  const followed = await fetch(`${srv.origin}/course.html?slug=neet-complete`);
  assert.equal(followed.status, 200);
  assert.equal(new URL(followed.url).pathname, '/course/neet-complete');
  // Course cards on the website link to the new URL.
  const js = fs.readFileSync(path.join(WEBSITE, 'assets', 'js', 'courses.js'), 'utf8');
  assert.ok(js.includes('`/course/${encodeURIComponent(course.slug)}`'));
  assert.ok(!/\/course\?slug=\$\{/.test(js), 'no card links to /course?slug=');
});

test('sitemap.xml: static pages (file mtime) + every public course (updated_at), PUBLIC_ORIGIN, no drafts', async () => {
  const r = await raw('/sitemap.xml');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'application/xml; charset=utf-8');
  assert.equal(r.headers['x-robots-tag'], undefined);
  assert.match(r.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  const locs = locsOf(r.body);
  assert.ok(locs.every((u) => u.startsWith(`${ORIGIN}/`)), 'every URL on PUBLIC_ORIGIN');
  assert.equal(new Set(locs).size, locs.length, 'no duplicates');
  const paths = locs.map((u) => new URL(u).pathname);
  for (const p of ['/', '/courses/', '/courses/school', '/courses/neet', '/courses/jee', '/courses/nursing', '/demo', '/free-sessions',
    '/teachers', '/videos', '/about', '/contact', '/privacy', '/terms']) assert.ok(paths.includes(p), p);
  assert.ok(!paths.includes('/course') && !paths.includes('/404'), 'no template / error page');
  const pub = srv.q.all("SELECT slug FROM courses WHERE is_active = 1 AND status = 'published'").map((c) => `/course/${c.slug}`);
  const priv = srv.q.all("SELECT slug FROM courses WHERE NOT (is_active = 1 AND status = 'published')").map((c) => `/course/${c.slug}`);
  assert.ok(pub.length >= 10 && priv.length >= 2);
  for (const p of pub) assert.ok(paths.includes(p), p);
  for (const p of priv) assert.ok(!paths.includes(p), `${p} must not be listed`);
  // lastmod: file mtime for pages, updated_at for courses
  const entry = (p) => r.body.match(new RegExp(`<url><loc>${ORIGIN}${p.replace(/[/.]/g, '\\$&')}</loc><lastmod>([^<]+)</lastmod>`))?.[1];
  const aboutMtime = fs.statSync(path.join(WEBSITE, 'about.html')).mtime.toISOString().replace(/\.\d{3}Z$/, 'Z');
  assert.equal(entry('/about'), aboutMtime);
  const neet = srv.q.one("SELECT COALESCE(updated_at, published_at, created_at) AS t FROM courses WHERE slug = 'neet-complete'").t;
  assert.equal(entry('/course/neet-complete'), new Date(neet).toISOString().replace(/\.\d{3}Z$/, 'Z'));
  assert.match(r.body, /<loc>https:\/\/vidyora\.example\/free-sessions<\/loc><lastmod>[^<]+<\/lastmod><changefreq>daily<\/changefreq><priority>0\.8<\/priority>/);
  // Every listed URL is the canonical form: 200 on this server, no redirect.
  for (const p of paths) assert.equal((await raw(p)).status, 200, `sitemap URL ${p}`);
});

test('robots.txt: public site open to search + AI crawlers, portal/API closed, Sitemap on PUBLIC_ORIGIN', async () => {
  const r = await raw('/robots.txt');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
  const t = r.body;
  for (const ua of ['*', 'Googlebot', 'Bingbot', 'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'PerplexityBot', 'ClaudeBot', 'Claude-SearchBot',
    'Google-Extended', 'Applebot']) assert.ok(t.includes(`User-agent: ${ua}\n`), ua);
  assert.match(t, /^Allow: \/$/m);
  assert.match(t, /^Disallow: \/portal\/$/m);
  assert.match(t, /^Disallow: \/api\/$/m);
  assert.match(t, /^Allow: \/api\/v1\/public\/$/m);
  assert.match(t, new RegExp(`^Sitemap: ${ORIGIN}/sitemap\\.xml$`, 'm'));
  assert.doesNotMatch(t, /^Disallow: \/$/m);
});

test('llms.txt / llms-full.txt: summary from settings + published courses on PUBLIC_ORIGIN', async () => {
  const superadmin = await srv.as('superadmin@vidyora.local');
  assert.equal((await superadmin.put('/settings', { contact_phone: '+91 70151 32711', contact_email: 'hello@vidyora.example' })).status, 200);
  const r = await raw('/llms.txt');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
  const t = r.body;
  assert.match(t, /^# VIDYORA\n\n> /);
  assert.ok(t.includes('maximum of 6 students per batch'));
  assert.ok(t.includes('- Phone: +91 70151 32711'));
  assert.ok(t.includes('- Email: hello@vidyora.example'));
  assert.ok(t.includes(`(${ORIGIN}/course/neet-complete)`));
  assert.ok(t.includes(`(${ORIGIN}/courses/neet)`));
  assert.ok(t.includes(`(${ORIGIN}/demo)`));
  assert.ok(t.includes(`${ORIGIN}/llms-full.txt`));
  assert.ok(!t.includes('seo-draft-course') && !t.includes('seo-inactive-course'), 'drafts not listed');
  assert.ok(!/localhost|127\.0\.0\.1/.test(t), 'only the live origin');
  // Markdown structure: H2 sections and list links
  assert.match(t, /^## Courses$/m);
  assert.match(t, /^- \[NEET Complete\]\(https:\/\/vidyora\.example\/course\/neet-complete\)/m);
  // XSS course: link text cannot break out of the markdown link
  assert.ok(!/\[XSS [^\]]*\[/.test(t));

  const full = await raw('/llms-full.txt');
  assert.equal(full.status, 200);
  assert.ok(full.body.includes('### NEET Complete'));
  assert.ok(full.body.includes(`- URL: ${ORIGIN}/course/neet-complete`));
  assert.ok(full.body.includes('Syllabus:'));
  assert.ok(full.body.includes('Welcome & how this course works (free preview)'));
  assert.ok(!full.body.includes('Practice quiz (coming soon)'), 'draft lessons not listed');
  assert.ok(full.body.includes('- Batch size: maximum 6 students'));
});

test('X-Robots-Tag noindex only on portal and API (public course covers stay indexable)', async () => {
  for (const u of ['/portal/login', '/portal/', '/api/v1/health', '/api/v1/public/courses', '/api/v1/nope']) {
    assert.equal((await raw(u)).headers['x-robots-tag'], 'noindex, nofollow', u);
  }
  for (const u of ['/', '/about', '/courses/neet', '/course/neet-complete', '/sitemap.xml', '/robots.txt', '/llms.txt', '/nope',
    '/api/v1/public/courses/neet-complete/cover']) {
    assert.equal((await raw(u)).headers['x-robots-tag'], undefined, u);
  }
});

test('crawlers are not throttled: bursts of page / sitemap requests all answer 200', async () => {
  const ua = { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' };
  const urls = ['/', '/sitemap.xml', '/robots.txt', '/course/neet-complete', '/courses/neet', '/llms.txt'];
  // 300 requests, 10 in parallel (far above a normal crawl rate): no 429 / 503, ever.
  const statuses = new Set();
  for (let i = 0; i < 300; i += 10) {
    const batch = await Promise.all(Array.from({ length: 10 }, (_, j) => raw(urls[(i + j) % urls.length], 'GET', ua)));
    for (const r of batch) statuses.add(r.status);
  }
  assert.deepEqual([...statuses], [200]);
});

test('IndexNow key file is off without INDEXNOW_KEY; other .txt files stay 404', async () => {
  for (const u of ['/abcdef0123456789.txt', '/undefined.txt', '/.txt', '/notes.txt']) assert.equal((await raw(u)).status, 404, u);
});
