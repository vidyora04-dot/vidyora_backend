// Public website: every page at 360 px and 1280 px, nav + mobile menu, catalog filter, course detail,
// demo / contact / free-session forms, teacher profiles, free video lessons (click-to-load facade),
// PWA manifest/icons, no third-party requests on load, and every internal link returns 200.
import { assert, eq, includes, noErrors, waitText, textOf, clickText, sleep } from '../lib/harness.js';

export const PAGES = [
  '/', '/about', '/contact', '/demo', '/free-sessions', '/teachers', '/videos',
  '/privacy', '/terms',
  '/courses/', '/courses/school', '/courses/neet', '/courses/jee', '/courses/nursing',
  '/course/neet-complete', '/course/bsc-nursing', // §40 server-rendered course pages
];

// Deterministic fixtures served through request interception, so profile / video rendering is tested
// whatever the seed contains (and even before the backend endpoints exist).
const FAKE_TEACHERS = [
  { id: 901, name: 'Dr. Asha Rao', headline: 'NEET Biology mentor', qualification: 'M.Sc., Ph.D. Botany', experience_years: 12,
    subjects: ['Biology', 'Botany'], avatar_url: null, bio: 'Explains every NEET Biology chapter with clear diagrams and short recall drills. '.repeat(5) },
  { id: 902, name: 'Vikram Singh', headline: 'Physics for JEE', qualification: 'M.Sc. Physics', experience_years: 1,
    subjects: [{ name: 'Physics' }], avatar_url: null, bio: 'Short bio.' },
  { id: 903, name: 'Neha Thomas', headline: 'Nursing faculty', qualification: 'M.Sc. Nursing', experience_years: 6,
    subjects: ['Anatomy'], avatar_url: null, bio: '<b>not html</b>' },
];
const FAKE_VIDEOS = [
  { id: 801, title: 'Limits made easy', description: 'Intro to limits.', youtube_video_id: 'AbCdEfGhIj0', course_title: 'JEE', category_slug: 'competitive', published_at: '2026-11-20T10:00:00Z' },
  { id: 802, title: 'Vital signs', description: '', youtube_video_id: 'ZyXwVuTsRq1', course_title: 'GNM', category_slug: 'nursing', published_at: '2026-11-25T10:00:00Z' },
  { id: 803, title: 'Bad id', description: '', youtube_video_id: '"><img src=x>', course_title: '', category_slug: 'school', published_at: null },
];

/** Serves `routes` ({ '/api/v1/public/teachers': () => ({status, data}) }) and stubs YouTube; records third-party requests. */
async function intercept(page, origin, routes) {
  page.thirdParty = [];
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (u.origin !== origin && u.protocol !== 'data:') {
      page.thirdParty.push(req.url());
      return req.respond({ status: 200, contentType: 'text/html', body: '<!doctype html><title>stub</title>' });
    }
    const route = routes[u.pathname];
    if (route) {
      const { status = 200, data } = route();
      const body = status === 200 ? { success: true, data } : { success: false, error: { code: 'INTERNAL_ERROR', message: 'Stubbed failure' } };
      return req.respond({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    return req.continue();
  });
}

export default async function website(suite, ctx) {
  suite.area('Website');

  // Until the backend ships GET /public/teachers and /public/videos (ARCHITECTURE §18, §24) their 404s are
  // expected; once they exist, any error on them fails the suite again.
  const missing = [];
  for (const e of ['teachers', 'videos']) {
    const r = await fetch(ctx.url(`/api/v1/public/${e}`));
    if (r.status === 404) missing.push(e);
  }
  const ALLOW_MISSING = missing.length ? [new RegExp(`status of 404 .*@ .*/api/v1/public/(${missing.join('|')})`)] : [];
  if (missing.length) console.log(`    (note: backend has no /public/${missing.join(', /public/')} yet — their 404s are tolerated)`);

  for (const width of [360, 1280]) {
    await suite.test(`every page loads without console errors or horizontal scroll @${width}px`, async () => {
      const page = await ctx.newPage({ width, height: 800 });
      const problems = [];
      for (const p of PAGES) {
        const res = await page.goto(ctx.url(p), { waitUntil: 'networkidle0' });
        if (res.status() !== 200) problems.push(`${p}: HTTP ${res.status()}`);
        const info = await page.evaluate(() => ({
          h1: document.querySelector('h1')?.textContent.trim() || '',
          head: ['meta[name="description"]', 'link[rel="canonical"]', 'meta[property="og:title"]', 'link[rel="manifest"]',
            'link[rel="apple-touch-icon"]', 'meta[name="theme-color"]'].filter((sel) => !document.querySelector(sel)),
          title: document.title,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          wide: [...document.querySelectorAll('body *')].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.right > window.innerWidth + 1 && getComputedStyle(el).position !== 'fixed';
          }).slice(0, 3).map((el) => `${el.tagName}.${el.className}`),
        }));
        if (!info.h1) problems.push(`${p}: no <h1>`);
        if (!info.title) problems.push(`${p}: no <title>`);
        if (info.head.length) problems.push(`${p}: missing ${info.head.join(', ')}`);
        if (info.overflow > 1) problems.push(`${p}: horizontal overflow ${info.overflow}px (${info.wide.join(', ')})`);
        const errs = page.takeErrors(ALLOW_MISSING);
        if (errs.length) problems.push(`${p}: ${errs.join(' ; ')}`);
        if (p === '/' || p === '/courses/') await ctx.screenshot(page, `website${p.replace(/\W+/g, '-')}-${width}`);
      }
      // 404 page
      const r404 = await page.goto(ctx.url('/no-such-page-xyz'), { waitUntil: 'networkidle0' });
      eq(r404.status(), 404, '404 status');
      includes(await textOf(page), 'find that page', '404 page text');
      page.takeErrors([/status of 404/]).forEach((e) => problems.push(`404 page: ${e}`));
      await page.closeAll();
      assert(!problems.length, `\n    ${problems.join('\n    ')}`);
    });
  }

  await suite.test('desktop nav links navigate', async () => {
    const page = await ctx.newPage({ width: 1280 });
    await ctx.goto(page, '/');
    const visible = await page.$eval('#site-nav', (n) => getComputedStyle(n).display !== 'none' && n.getBoundingClientRect().height > 0);
    assert(visible, 'desktop nav visible');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#site-nav a[href="/courses/neet"]')]);
    eq(new URL(page.url()).pathname, '/courses/neet');
    // header stays on one line with the Teachers + Videos links
    const navFits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth
      && document.querySelector('#site-nav a[href="/teachers"]').getBoundingClientRect().width > 0
      && document.querySelector('#site-nav a[href="/videos"]').getBoundingClientRect().width > 0);
    assert(navFits, 'desktop nav shows Teachers + Videos without overflow');
    noErrors(page, ALLOW_MISSING);
    await page.closeAll();
  });

  await suite.test('mobile menu opens, closes on Escape, link navigates', async () => {
    const page = await ctx.newPage({ width: 360, height: 760 });
    await ctx.goto(page, '/');
    const hiddenBefore = await page.$eval('#site-nav', (n) => n.classList.contains('is-open'));
    assert(!hiddenBefore, 'menu closed initially');
    await page.click('.nav-toggle');
    await page.waitForFunction(() => document.querySelector('#site-nav').classList.contains('is-open'));
    eq(await page.$eval('.nav-toggle', (b) => b.getAttribute('aria-expanded')), 'true', 'aria-expanded');
    for (const href of ['/teachers', '/videos', '/demo', '/about']) {
      assert(await page.$eval(`#site-nav a[href="${href}"]`, (a) => a.getBoundingClientRect().height > 0), `mobile menu has ${href}`);
    }
    const linkVisible = await page.$eval('#site-nav a[href="/courses/jee"]', (a) => { const r = a.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top < window.innerHeight; });
    assert(linkVisible, 'menu link visible when open');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#site-nav').classList.contains('is-open'));
    await page.click('.nav-toggle');
    await page.waitForFunction(() => document.querySelector('#site-nav').classList.contains('is-open'));
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#site-nav a[href="/courses/jee"]')]);
    eq(new URL(page.url()).pathname, '/courses/jee');
    noErrors(page, ALLOW_MISSING);
    await page.closeAll();
  });

  await suite.test('course catalog lists all courses and filters by category', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, '/courses/');
    await page.waitForFunction(() => document.querySelectorAll('[data-catalog-grid] h3, [data-catalog-grid] .card').length > 0);
    const all = await page.$$eval('[data-catalog-grid] > *', (els) => els.length);
    eq(all, 11, 'all courses count');
    await page.click('[data-filter="nursing"]');
    await sleep(200);
    const nursing = await textOf(page, '[data-catalog-grid]');
    const nCount = await page.$$eval('[data-catalog-grid] > *', (els) => els.length);
    eq(nCount, 3, 'nursing count');
    includes(nursing, 'GNM'); includes(nursing, 'ANM');
    assert(!nursing.includes('JEE'), 'nursing filter excludes JEE');
    includes(await textOf(page, '[data-catalog-status]'), '3 courses');
    eq(await page.$eval('[data-filter="nursing"]', (b) => b.getAttribute('aria-pressed')), 'true');
    await page.click('[data-filter="competitive"]');
    await sleep(200);
    eq(await page.$$eval('[data-catalog-grid] > *', (els) => els.length), 2, 'competitive count');
    // open a course detail from the grid
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), clickText(page, '[data-catalog-grid] a', 'View course')]);
    assert(/\/course\/[a-z0-9-]+$/.test(new URL(page.url()).pathname), `detail url ${page.url()}`);
    await page.waitForSelector('[data-detail-body]:not([hidden])');
    noErrors(page);
    await page.closeAll();
  });

  await suite.test('course detail shows title, fee, subjects; unknown slug is the real 404 page', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, '/course/neet-complete');
    await page.waitForSelector('[data-detail-body]:not([hidden])');
    const t = await textOf(page, 'main');
    includes(t, 'NEET Complete'); includes(t, 'Botany'); includes(t, 'Zoology');
    assert(/65,000/.test(t), 'fee shown');
    const demoHref = await page.$eval('main a[href^="/demo?course"]', (a) => a.getAttribute('href')).catch(() => '');
    includes(demoHref, 'course=', 'book demo link carries course');
    noErrors(page);
    // §40: the page is server-rendered — the same content is in the HTML before any script runs.
    const ssr = await (await fetch(ctx.url('/course/neet-complete'))).text();
    includes(ssr, '<h1 id="page-title" data-course-title>NEET Complete</h1>'); includes(ssr, 'Botany'); includes(ssr, '"@type":"Course"');
    eq(await page.$eval('link[rel="canonical"]', (l) => new URL(l.href).pathname), '/course/neet-complete', 'canonical');
    const missing = await page.goto(ctx.url('/course/does-not-exist'), { waitUntil: 'networkidle0' });
    eq(missing.status(), 404, 'unknown course → 404');
    const legacy = await page.goto(ctx.url('/course?slug=does-not-exist'), { waitUntil: 'networkidle0' });
    eq(legacy.status(), 404, 'unknown legacy course URL → 404');
    noErrors(page, [/status of 404/]);
    await page.closeAll();
  });

  await suite.test('demo booking form validates and submits (lead reaches admin)', async () => {
    const page = await ctx.newPage({ width: 360, height: 800 });
    await ctx.goto(page, '/demo?course=NEET%20Complete');
    const form = 'form[data-enquiry-form][data-type="demo"]';
    eq(await page.$eval(`${form} [name="course_interest"]`, (s) => s.value), 'NEET Complete', 'course preselected from ?course=');
    await page.click(`${form} [type="submit"]`);
    await page.waitForSelector(`${form} [name="name"][aria-invalid="true"]`);
    await page.waitForSelector(`${form} [data-form-status].alert--error`);
    await page.type(`${form} [name="name"]`, 'QA Demo Lead');
    await page.type(`${form} [name="phone"]`, '12345');
    await page.click(`${form} [type="submit"]`);
    await page.waitForSelector(`${form} [name="phone"][aria-invalid="true"]`);
    await page.$eval(`${form} [name="phone"]`, (i) => { i.value = ''; });
    await page.type(`${form} [name="phone"]`, '+91 98111 22333');
    await page.type(`${form} [name="email"]`, 'qa.demo@example.in');
    await page.click(`${form} [type="submit"]`);
    await waitText(page, `${form} [data-form-status]`, 'Thank you, QA!');
    noErrors(page);
    await page.closeAll();
    const admin = await ctx.ApiClient.as('admin@vidyora.local');
    const r = await admin.get('/enquiries?search=QA%20Demo%20Lead');
    const e = (r.data || []).find((x) => x.name === 'QA Demo Lead');
    assert(e, 'enquiry stored');
    eq(e.type, 'demo'); eq(e.phone, '9811122333'); eq(e.course_interest, 'NEET Complete');
  });

  await suite.test('contact form requires a message and submits', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, '/contact');
    const form = 'form[data-enquiry-form][data-type="contact"]';
    await page.type(`${form} [name="name"]`, 'QA Contact Person');
    await page.type(`${form} [name="phone"]`, '9876501234');
    await page.click(`${form} [type="submit"]`);
    await page.waitForSelector(`${form} [name="message"][aria-invalid="true"]`);
    await page.type(`${form} [name="message"]`, 'Please share batch timings for JEE.');
    await page.click(`${form} [type="submit"]`);
    await waitText(page, `${form} [data-form-status]`, 'Thank you, QA!');
    noErrors(page);
    await page.closeAll();
    const admin = await ctx.ApiClient.as('admin@vidyora.local');
    const r = await admin.get('/enquiries?type=contact&search=QA%20Contact');
    assert((r.data || []).some((x) => x.name === 'QA Contact Person' && x.message.includes('JEE')), 'contact enquiry stored');
  });

  await suite.test('free sessions list + reserve a seat', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, '/free-sessions');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-free-sessions] button')].some((b) => b.textContent.includes('Reserve my seat')));
    const t = await textOf(page, '[data-free-sessions]');
    includes(t, 'Free Demo: Limits Made Easy');
    assert(!/meet\.jit\.si/.test(await page.content()), 'no meeting link leaked');
    await clickText(page, '[data-free-sessions] button', 'Reserve my seat');
    const form = '[data-free-sessions] form[data-type="free_session"]';
    await page.waitForSelector(`${form} [name="name"]`, { visible: true });
    await page.type(`${form} [name="name"]`, 'QA Seat Seeker');
    await page.type(`${form} [name="phone"]`, '9123456780');
    await page.click(`${form} [type="submit"]`);
    await waitText(page, `${form} [data-form-status]`, 'Seat request received, QA!');
    noErrors(page);
    await page.closeAll();
    const admin = await ctx.ApiClient.as('admin@vidyora.local');
    const r = await admin.get('/enquiries?type=free_session&search=QA%20Seat');
    assert((r.data || []).some((x) => x.name === 'QA Seat Seeker'), 'free session enquiry stored');
  });

  await suite.test('teachers page reflects the real API (profiles, "coming soon" or error + retry)', async () => {
    const page = await ctx.newPage({ width: 360, height: 800 });
    await ctx.goto(page, '/teachers');
    await page.waitForFunction(() => !document.querySelector('[data-teacher-grid]').hasAttribute('aria-busy'));
    const grid = await textOf(page, '[data-teacher-grid]');
    if (missing.includes('teachers')) {
      includes(grid, 'could not load teacher profiles', 'error state when the endpoint is unavailable');
      assert(await page.$('[data-teacher-grid] button'), 'Try again button');
    } else {
      const api = await (await fetch(ctx.url('/api/v1/public/teachers'))).json();
      eq(api.success, true, 'public teachers ok');
      const leak = JSON.stringify(api.data);
      assert(!/"(email|phone|password\w*)"\s*:/.test(leak), 'no contact details/passwords in /public/teachers');
      if (!api.data.length) includes(grid, 'Faculty profiles coming soon');
      else eq(await page.$$eval('[data-teacher-grid] .teacher-card', (n) => n.length), api.data.length, 'one card per public teacher');
    }
    noErrors(page, ALLOW_MISSING);
    await page.closeAll();
  });

  await suite.test('teacher profiles: cards, subject filter, read more; home + landing pages use them', async () => {
    const page = await ctx.newPage({ width: 1280 });
    await intercept(page, ctx.origin, { '/api/v1/public/teachers': () => ({ data: FAKE_TEACHERS }) });
    await ctx.goto(page, '/teachers?subject=physics');
    await page.waitForSelector('[data-teacher-grid] .teacher-card');
    eq(await page.$$eval('[data-teacher-grid] .teacher-card', (n) => n.length), 1, '?subject= deep link filters');
    eq(await page.$eval('[data-subject="Physics"]', (b) => b.getAttribute('aria-pressed')), 'true');
    await page.click('[data-subject="all"]');
    eq(await page.$$eval('[data-teacher-grid] .teacher-card', (n) => n.length), 3, 'all teachers');
    const t = await textOf(page, '[data-teacher-grid]');
    includes(t, 'Dr. Asha Rao'); includes(t, '12 years teaching experience'); includes(t, '1 year teaching experience'); includes(t, 'M.Sc. Nursing');
    includes(t, '<b>not html</b>', 'bio rendered as text');
    eq(await page.$eval('.teacher-card__avatar span', (n) => n.textContent), 'AR', 'initials avatar (title stripped)');
    await page.click('[data-subject="Botany"]');
    includes(await textOf(page, '[data-teacher-status]'), '1 teacher for Botany');
    await page.click('.teacher-card__more');
    eq(await page.$eval('.teacher-card__more', (b) => b.getAttribute('aria-expanded')), 'true', 'read more expands');
    noErrors(page);

    await ctx.goto(page, '/');
    await page.waitForSelector('#teachers .teacher-card--profile');
    const home = await textOf(page, '#teachers');
    includes(home, 'Vikram Singh'); assert(!home.includes('Physics Faculty'), 'generic cards replaced');
    await ctx.goto(page, '/courses/nursing');
    await page.waitForSelector('#teachers:not([hidden]) .teacher-card--profile');
    const nursing = await textOf(page, '#teachers');
    includes(nursing, 'Neha Thomas'); assert(!nursing.includes('Vikram Singh'), 'landing filtered by subject');
    noErrors(page);
    await page.closeAll();
  });

  await suite.test('teacher directory: error state with retry, empty state; home keeps generic cards', async () => {
    const page = await ctx.newPage({ width: 360, height: 800 });
    let mode = 'error';
    await intercept(page, ctx.origin, { '/api/v1/public/teachers': () => (mode === 'error' ? { status: 500 } : { data: mode === 'empty' ? [] : FAKE_TEACHERS }) });
    await ctx.goto(page, '/teachers');
    await waitText(page, '[data-teacher-grid] [role="alert"]', 'could not load teacher profiles');
    mode = 'ok';
    await clickText(page, '[data-teacher-grid] button', 'Try again');
    await page.waitForSelector('[data-teacher-grid] .teacher-card');
    noErrors(page, [/status of 500/]);
    mode = 'empty';
    await ctx.goto(page, '/teachers');
    await waitText(page, '[data-teacher-grid]', 'Faculty profiles coming soon');
    await ctx.goto(page, '/');
    includes(await textOf(page, '#teachers'), 'Physics Faculty', 'generic cards kept');
    await ctx.goto(page, '/courses/neet');
    assert(await page.$eval('#teachers', (n) => n.hidden), 'landing teachers section stays hidden');
    noErrors(page);
    await page.closeAll();
  });

  await suite.test('free videos: click-to-load facade (no third-party request before play), filter, empty state', async () => {
    const page = await ctx.newPage({ width: 360, height: 800 });
    let mode = 'ok';
    await intercept(page, ctx.origin, { '/api/v1/public/videos': () => ({ data: mode === 'ok' ? FAKE_VIDEOS : [] }) });
    await ctx.goto(page, '/videos');
    await page.waitForSelector('[data-video-grid] .video-card');
    eq(await page.$$eval('[data-video-grid] .video-card', (n) => n.length), 2, 'invalid video id skipped');
    eq(await page.$$eval('iframe', (n) => n.length), 0, 'no iframe before play');
    eq(page.thirdParty.length, 0, `no third-party requests before play (${page.thirdParty.join(', ')})`);
    await page.click('[data-category="nursing"]');
    eq(await page.$$eval('[data-video-grid] .video-card', (n) => n.length), 1, 'category filter');
    await page.click('.video-card__play');
    const src = await page.$eval('.video-card iframe', (f) => f.src);
    assert(src.startsWith('https://www.youtube-nocookie.com/embed/ZyXwVuTsRq1'), `nocookie embed (${src})`);
    // CSP: the backend should allow frame-src youtube-nocookie on website pages (ARCHITECTURE §24/§25).
    const csp = (await fetch(ctx.url('/videos'))).headers.get('content-security-policy') || '';
    const cspAllows = /frame-src[^;]*youtube-nocookie/.test(csp);
    if (!cspAllows) console.log('    (note: server CSP has no frame-src for youtube-nocookie yet — the embed is blocked until it does)');
    await sleep(300);
    noErrors(page, cspAllows ? [] : [/Refused to frame/]);
    mode = 'empty';
    await ctx.goto(page, '/videos');
    await waitText(page, '[data-video-grid]', 'Free video lessons coming soon');
    noErrors(page);
    await page.closeAll();
  });

  await suite.test('PWA manifest and icons; no third-party requests on any page load', async () => {
    const m = await fetch(ctx.url('/manifest.webmanifest'));
    eq(m.status, 200, 'manifest');
    const man = await m.json();
    eq(man.theme_color, '#17344A');
    for (const icon of man.icons) {
      const r = await fetch(ctx.url(icon.src));
      eq(r.status, 200, icon.src);
    }
    for (const f of ['/assets/img/icon-192.png', '/assets/img/icon-512.png', '/assets/img/apple-touch-icon.png']) {
      eq((await fetch(ctx.url(f))).headers.get('content-type'), 'image/png', f);
    }
    const page = await ctx.newPage({ width: 360, height: 800 });
    await intercept(page, ctx.origin, {});
    for (const p of PAGES) await ctx.goto(page, p);
    eq(page.thirdParty.length, 0, `third-party requests: ${page.thirdParty.join(', ')}`);
    page.takeErrors();
    await page.closeAll();
  });

  await suite.test('every internal link on every page returns 200', async () => {
    const page = await ctx.newPage();
    const links = new Set();
    const htmlLinks = [];
    for (const p of [...PAGES, '/404']) {
      await ctx.goto(page, p);
      await sleep(100);
      // In-page anchors (skip link "#main") are not links to another page (the 404 page is visited at /404 → 404).
      const hrefs = await page.$$eval('a[href]:not([href^="#"])', (as) => as.map((a) => a.href));
      hrefs.forEach((h) => {
        const u = new URL(h);
        if (u.origin === ctx.origin) links.add(u.pathname + u.search);
        if (/\.html(?:[?#]|$)/.test(h)) htmlLinks.push(`${p}: ${h}`);
      });
    }
    // §37 clean URLs: no link on any page may point at a .html URL.
    assert(!htmlLinks.length, `.html links:\n    ${htmlLinks.join('\n    ')}`);
    page.takeErrors();
    await page.closeAll();
    const bad = [];
    for (const l of links) {
      const r = await fetch(ctx.url(l));
      if (r.status !== 200) bad.push(`${l} → ${r.status}`);
    }
    assert(links.size > 20, `found ${links.size} links`);
    assert(!bad.length, `broken links:\n    ${bad.join('\n    ')}`);
    // also sitemap + robots
    for (const f of ['/sitemap.xml', '/robots.txt']) eq((await fetch(ctx.url(f))).status, 200, f);
  });

  await suite.test('§37 legacy .html URLs redirect to clean URLs (query kept) and land on the page', async () => {
    const page = await ctx.newPage();
    const cases = [
      ['/about.html', '/about'],
      ['/courses/index.html', '/courses/'],
      ['/courses/neet.html?utm_source=mail', '/courses/neet?utm_source=mail'],
      ['/course.html?slug=neet-complete', '/course/neet-complete'],
      ['/course?slug=neet-complete&utm_source=mail', '/course/neet-complete?utm_source=mail'],
      ['/index.html', '/'],
      ['/courses', '/courses/'],
      ['/about/', '/about'],
      ['/portal/login.html?next=%2Fportal%2Fstudent%2Ftests.html', '/portal/login?next=%2Fportal%2Fstudent%2Ftests.html'],
    ];
    for (const [from, to] of cases) {
      const res = await page.goto(ctx.url(from), { waitUntil: 'networkidle0' });
      const u = new URL(page.url());
      eq(u.pathname + u.search, to, from);
      assert([200, 304].includes(res.status()), `${from} final status ${res.status()}`);
      const chain = res.request().redirectChain();
      assert(chain.length === 1 && chain[0].response().status() === 301, `${from}: one 301 hop`);
    }
    const missing = await page.goto(ctx.url('/no-such-page.html'), { waitUntil: 'networkidle0' });
    eq(missing.status(), 404, 'unknown .html → 404');
    page.takeErrors();
    await page.closeAll();
  });
}
