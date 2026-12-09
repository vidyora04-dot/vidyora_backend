// §36 Analytics & operations pages: live participation (teacher + admin, attendance flow, CSV), recording viewers,
// audit log filters + super-admin CSV export, admin dashboard insights (charts with table fallbacks), system health
// (RAG states), permission-gated menu entries, 360 px layout, escaping.
import { assert, eq, includes, noErrors, waitText, textOf, sleep, tap, settled, clickInRow, EXPECTED_HTTP } from '../lib/harness.js';

const SEED_CLASS = 'Laws of Motion – Problem Practice';
const XSS = '<img src=x onerror=alert(1)>';

/** Fetch text from inside the page (same cookies) → { status, type, text }. */
const fetchText = (page, url) => page.evaluate(async (u) => {
  const r = await fetch(u, { credentials: 'same-origin' });
  return { status: r.status, type: r.headers.get('content-type'), text: await r.text() };
}, url);

const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const injected = (page) => page.evaluate(() => [...document.querySelectorAll('img')].filter((i) => i.getAttribute('src') === 'x' || i.hasAttribute('onerror')).length);

export default async function analytics(suite, ctx) {
  suite.area('Analytics & operations');
  const su = await ctx.ApiClient.as('superadmin@vidyora.local');
  const tApi = await ctx.ApiClient.as('teacher@vidyora.local');
  // other specs may enrol extra students in the seeded NEET batch: count the active roster instead of assuming 4
  const neetRoster = async () => {
    const neet = (await su.get('/batches?limit=100')).data.find((b) => b.name === 'NEET 2027 – Batch A');
    return (await su.get(`/batches/${neet.id}`)).data.students.filter((x) => x.status === 'active').length;
  };

  // ---------- participation ----------
  await suite.test('teacher: Participation from the past classes list → who joined, times, minutes, attendance; CSV', async () => {
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/teacher/classes.html?scope=past');
    await clickInRow(page, SEED_CLASS, '[data-action="participation"]');
    await page.waitForSelector('.modal #part-summary');
    const t = await textOf(page, '.modal');
    includes(t, 'Live participation');
    includes(t, 'Rohan Gupta');
    includes(t, 'Dr. Anil Verma', 'teacher (host) is listed');
    includes(t, '1 h 32 min', "Rohan's time in class");
    includes(t, 'Did not join', 'students who never joined are listed');
    includes(t, `1 of ${await neetRoster()} students joined live`);
    const href = await page.$eval('#part-csv', (a) => a.getAttribute('href'));
    assert(/\/api\/v1\/exports\/participation\.csv\?class_id=\d+$/.test(href), href);
    const csv = await fetchText(page, href);
    eq(csv.status, 200, 'CSV status');
    assert(/^text\/csv/.test(csv.type), csv.type);
    includes(csv.text, 'Minutes in class');
    includes(csv.text, 'Rohan Gupta');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('admin: attendance sheet → "Live participation" opens on top; escaping of class titles', async () => {
    const neet = (await su.get('/batches?limit=100')).data.find((b) => b.name === 'NEET 2027 – Batch A');
    const c = (await tApi.post('/classes', { batch_id: neet.id, title: `Physics ${XSS}`, starts_at: new Date(Date.now() - 10 * 60e3).toISOString(), duration_min: 60 })).data;
    eq((await tApi.post(`/classes/${c.id}/start`)).status, 200, 'start');
    const page = await ctx.session('admin');
    await ctx.goto(page, '/portal/admin/classes.html');
    await clickInRow(page, 'Physics <img', '[data-action="attendance"]');
    await page.waitForSelector('.modal [data-participation]');
    await tap(page, '.modal [data-participation]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 2 && document.querySelector('.modal #part-summary, .modal .state'));
    await page.waitForFunction(() => { const m = [...document.querySelectorAll('.modal')].pop(); return m && m.querySelector('#part-summary'); });
    const t = await page.evaluate(() => [...document.querySelectorAll('.modal')].pop().innerText);
    includes(t, `0 of ${await neetRoster()} students joined live`);
    includes(await page.evaluate(() => [...document.querySelectorAll('.modal')].pop().querySelector('.modal__desc').textContent), XSS, 'title rendered as text');
    eq(await injected(page), 0, 'no injected <img>');
    // close the participation modal → the attendance sheet is still there
    await page.evaluate(() => [...document.querySelectorAll('.modal')].pop().querySelector('.modal__footer [data-close]').click());
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 1 && document.querySelector('.modal [data-save]'));
    await tApi.post(`/classes/${c.id}/end`);
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  // ---------- recording viewers ----------
  await suite.test('recording page: staff see viewers (count, last viewed, not-watched list); students do not', async () => {
    const rec = (await tApi.get(`/recordings?search=${encodeURIComponent('Laws of Motion')}`)).data.find((r) => r.title === SEED_CLASS);
    assert(rec && rec.stream_url, 'seeded recording with a file');
    // a fresh view by the student today (first view per user/day is recorded when the stream is opened)
    const sp = await ctx.session('student');
    await ctx.goto(sp, `/portal/recording.html?id=${rec.id}`);
    await sp.waitForSelector('#rec-video');
    eq(await sp.$('#rec-viewers'), null, 'students get no viewer analytics');
    const st = await sp.evaluate((u) => fetch(u, { headers: { Range: 'bytes=0-99' } }).then((r) => r.status), rec.stream_url);
    assert(st === 206 || st === 200, `stream ${st}`);
    await sp.closeAll();

    const page = await ctx.session('teacher');
    await ctx.goto(page, `/portal/recording.html?id=${rec.id}`);
    await page.waitForSelector('#rec-viewers-summary');
    const t = await textOf(page, '#rec-viewers');
    includes(t, 'Rohan Gupta');
    // the teacher's own player on this page may count as a view as well (staff views are recorded too)
    const m = /(\d+) unique viewers? (\d+) views?/.exec(t);
    assert(m && Number(m[1]) >= 1 && Number(m[2]) >= 2, `summary: ${t.slice(0, 120)}`);
    const n = await neetRoster();
    includes(t, `1 of ${n} enrolled students watched`);
    includes(await textOf(page, '#rec-not-watched'), `Not watched yet (${n - 1})`);
    // list page shows the view count and links to the analytics
    await ctx.goto(page, '/portal/teacher/recordings.html');
    await page.waitForSelector(`a[href="/portal/recording.html?id=${rec.id}#rec-viewers"]`);
    const viewsCell = (await page.$eval(`a[href="/portal/recording.html?id=${rec.id}#rec-viewers"]`, (a) => a.textContent)).trim();
    assert(Number(viewsCell.split(' ')[0]) >= 2, `views column: ${viewsCell}`);
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  // ---------- audit log ----------
  await suite.test('audit log: action / entity / user / IST date filters, chips, URL state, empty range', async () => {
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/audit.html');
    await page.waitForSelector('#list table');
    // entity options come from /audit-logs/facets
    await page.waitForFunction(() => document.querySelectorAll('#a-entity option').length > 1);
    await page.type('#a-action', 'login');
    await sleep(900);
    await settled(page);
    const actions = await page.$$eval('#list tbody td[data-label="Action"]', (tds) => tds.map((td) => td.textContent.trim()));
    assert(actions.length && actions.every((a) => a.startsWith('login')), `only login*: ${actions.slice(0, 5)}`);
    assert(page.url().includes('action=login'), page.url());
    // click a user → user filter chip
    await tap(page, '#list [data-filter-user]');
    await page.waitForSelector('#a-chips .chip');
    includes(await textOf(page, '#a-chips'), 'User:');
    const users = await page.$$eval('#list tbody td[data-label="User"]', (tds) => [...new Set(tds.map((td) => td.textContent.trim()))]);
    eq(users.length, 1, 'one user');
    // a date range in the distant past → empty state
    await page.$eval('#a-to', (el) => { el.value = '2020-01-31'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await waitText(page, '#list', 'No matching entries');
    includes(await textOf(page, '#a-chips'), 'until 2020-01-31');
    assert(page.url().includes('to=2020-01-31'), page.url());
    // today's IST date → entries again
    const today = await page.evaluate(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }));
    await page.$eval('#a-to', (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, today);
    await page.$eval('#a-from', (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, today);
    await page.waitForSelector('#list table');
    // reload keeps the filters (URL state)
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#list table');
    eq(await page.$eval('#a-action', (el) => el.value), 'login');
    eq(await page.$eval('#a-from', (el) => el.value), today);
    await tap(page, '#a-clear');
    await settled(page);
    eq(await page.$eval('#a-action', (el) => el.value), '');
    assert(!page.url().includes('action='), page.url());
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('audit log: super admin CSV export follows the filters and is itself audited; admin has no export', async () => {
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/audit.html?action=login');
    await page.waitForSelector('#list table');
    const href = await page.$eval('#a-export', (a) => a.getAttribute('href'));
    assert(href.startsWith('/api/v1/exports/audit-logs.csv?') && href.includes('action=login'), href);
    const csv = await fetchText(page, href);
    eq(csv.status, 200);
    assert(/^text\/csv/.test(csv.type), csv.type);
    const lines = csv.text.trim().split('\r\n');
    includes(lines[0], 'Time (IST)');
    assert(lines.length > 1 && lines.slice(1).every((l) => l.includes(',login')), 'only login rows');
    const logged = (await su.get('/audit-logs?action=export.audit-logs')).data;
    assert(logged.length >= 1, 'export audited');
    eq(logged[0].meta.query.action, 'login');
    // admins: no audit page (no audit.read) and the API refuses the export
    const admin = await ctx.session('admin');
    eq((await fetchText(admin, '/api/v1/exports/audit-logs.csv')).status, 403);
    noErrors(page, [EXPECTED_HTTP]);
    await admin.closeAll();
    await page.closeAll();
  });

  // ---------- insights ----------
  await suite.test('admin dashboard insights: KPIs match the API, accessible charts with table fallback, filters', async () => {
    // a little data so every card has something: an answered doubt and a submitted test exist in the seed
    const page = await ctx.session('admin');
    await ctx.goto(page, '/portal/admin/index.html');
    await page.waitForSelector('#insights #ins-kpis');
    const api = await page.evaluate(() => fetch(`/api/v1/reports/insights?from=${encodeURIComponent(new Date(Date.now() - 30 * 86400e3).toISOString())}`).then((r) => r.json()).then((j) => j.data));
    const kpi = (k) => page.$eval(`[data-kpi="${k}"] .kpi__value`, (el) => el.textContent.trim());
    const pct = (v) => (v === null ? '—' : `${Number(v).toFixed(1).replace(/\.0+$/, '')}%`);
    eq(await kpi('attendance'), pct(api.attendance.rate), 'attendance KPI');
    eq(await kpi('tests'), pct(api.test_scores.average_percentage), 'tests KPI');
    eq(await kpi('active7'), `${api.active_students.active_7d} / ${api.active_students.enrolled}`, 'active 7d KPI');
    // charts: SVG role=img with a title, and a table fallback
    const svg = await page.$eval('#ins-attendance svg[role="img"] title', (el) => el.textContent);
    includes(svg, 'Attendance rate per day');
    const rows = await page.$$eval('#ins-attendance details.chart-table tbody tr', (trs) => trs.length);
    eq(rows, api.attendance.series.length, 'table fallback rows');
    await page.waitForSelector('#ins-tests svg[role="img"], #ins-tests p');
    // 90 days → weekly buckets
    await page.select('#ins-period', '90');
    await waitText(page, '#ins-attendance', 'per week');
    // course filter narrows the batch list
    await page.waitForFunction(() => document.querySelectorAll('#ins-course option').length > 1);
    const jee = await page.$$eval('#ins-course option', (os) => os.find((o) => o.textContent.includes('JEE'))?.value);
    await page.select('#ins-course', jee);
    await page.waitForFunction(() => [...document.querySelectorAll('#ins-batch option')].every((o) => !o.value || o.textContent.includes('JEE')));
    await settled(page);
    includes(await textOf(page, '#ins-span'), '1 batch');
    // custom range shows date inputs
    await page.select('#ins-period', 'custom');
    await page.waitForSelector('#ins-from:not([hidden])', { visible: true });
    await settled(page);
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  // ---------- system health ----------
  await suite.test('system health (super admin): RAG cards for server, email, storage, YouTube, AI', async () => {
    const page = await ctx.session('super');
    const hrefs = await page.$$eval('.sidebar .nav-link', (as) => as.map((a) => a.getAttribute('href')));
    assert(hrefs.includes('/portal/admin/system-health.html'), 'menu entry for super admin');
    await ctx.goto(page, '/portal/admin/system-health.html');
    await page.waitForSelector('#h-grid [data-check="server"]');
    const rag = (k) => page.$eval(`[data-check="${k}"]`, (el) => el.dataset.rag);
    eq(await rag('server'), 'green', 'server ready');
    includes(await textOf(page, '[data-check="server"]'), 'Migrations');
    eq(await rag('email'), 'amber', 'no SMTP in e2e → outbox only');
    includes(await textOf(page, '[data-check="email"]'), 'Outbox only');
    eq(await rag('storage'), 'green');
    // YouTube depends on what earlier specs configured: not set up → grey, configured but not connected → amber
    const yt = (await su.get('/youtube/status')).data;
    const ytRag = await rag('youtube');
    if (!yt.configured) eq(ytRag, 'grey', 'YouTube not set up');
    else if (!yt.connected) eq(ytRag, 'amber', 'YouTube configured, no channel');
    else assert(['green', 'amber'].includes(ytRag), `YouTube connected: ${ytRag}`);
    eq(await rag('ai'), 'amber', 'AI has no API key');
    // overall = worst card (amber here: email + AI)
    const rags = await page.$$eval('[data-check]', (els) => els.map((e) => e.dataset.rag));
    const worst = rags.includes('red') ? 'red' : rags.includes('amber') ? 'amber' : 'green';
    eq(await page.$eval('#h-overall', (el) => el.dataset.rag), worst);
    includes(await textOf(page, '#h-overall'), worst === 'red' ? 'Outage' : 'Degraded');
    // every state has a text label (not colour only)
    const labels = await page.$$eval('[data-rag-badge]', (els) => els.every((e) => e.textContent.trim().length > 1));
    assert(labels, 'badges carry text');
    await tap(page, '#h-refresh');
    await waitText(page, '#h-checked', 'Last checked');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('menu gating: admin and teacher have no System health / Audit log; direct visit → 403 page', async () => {
    for (const role of ['admin', 'teacher']) {
      const page = await ctx.session(role);
      const hrefs = await page.$$eval('.sidebar .nav-link', (as) => as.map((a) => a.getAttribute('href')));
      assert(!hrefs.includes('/portal/admin/system-health.html') && !hrefs.includes('/portal/admin/audit.html'), `${role} menu`);
      await ctx.goto(page, '/portal/admin/system-health.html');
      await page.waitForSelector('.status-page__code');
      assert(page.url().includes('/portal/403.html'), page.url());
      await page.closeAll();
    }
  });

  // ---------- mobile ----------
  await suite.test('360 px: dashboard insights, audit, system health, recording viewers, participation fit the screen', async () => {
    const rec = (await tApi.get(`/recordings?search=${encodeURIComponent('Laws of Motion')}`)).data.find((r) => r.title === SEED_CLASS);
    const checks = [
      ['super', '/portal/admin/index.html', '#ins-kpis'],
      ['super', '/portal/admin/audit.html', '#list table'],
      ['super', '/portal/admin/system-health.html', '#h-grid .health-card'],
      ['teacher', `/portal/recording.html?id=${rec.id}`, '#rec-viewers-summary'],
    ];
    const pages = {};
    for (const [role, url, sel] of checks) {
      pages[role] = pages[role] || await ctx.session(role, { width: 360, height: 760 });
      const page = pages[role];
      await ctx.goto(page, url);
      await page.waitForSelector(sel);
      await settled(page);
      const over = await noOverflow(page);
      assert(over <= 1, `${url}: horizontal overflow ${over}px`);
    }
    const page = pages.teacher;
    await ctx.goto(page, '/portal/teacher/classes.html?scope=past');
    await clickInRow(page, SEED_CLASS, '[data-action="participation"]');
    await page.waitForSelector('.modal #part-summary');
    const modalOver = await page.$eval('.modal', (m) => m.getBoundingClientRect().right - window.innerWidth);
    assert(modalOver <= 1, `participation modal overflows by ${modalOver}px`);
    for (const p of Object.values(pages)) { noErrors(p, [EXPECTED_HTTP]); await p.closeAll(); }
  });
}
