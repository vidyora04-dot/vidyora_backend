// v4 recordings + YouTube pages (§23–24, §26): every new page at 360/1280 px, admin upload (progress) → edit →
// publish checklist gating (YouTube not connected) → paste YouTube link → external link → delete; teacher list;
// student library → player plays; YouTube setup page (redirect URI, write-only secret, connect link).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assert, eq, includes, sleep, settled, tap, fill, submitModal, waitModalClosed, waitToast, waitText, confirmModal,
  noErrors, EXPECTED_HTTP, USERS,
} from '../lib/harness.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'sample-lesson.webm');
const PAGES = {
  super: ['admin/recordings', 'admin/youtube'],
  teacher: ['teacher/recordings'],
  student: ['student/recordings'],
};

export default async function recordings(suite, ctx) {
  suite.area('Recordings & YouTube');
  const stamp = Date.now().toString(36);
  const S = {};
  // a ready recording every role may open (seeded sample in the student's course)
  const studentRecs = (await (await ctx.ApiClient.as(USERS.student)).get('/student/recordings')).data || [];
  S.anyId = (studentRecs.find((r) => r.source !== 'external') || studentRecs[0] || {}).id;

  for (const [role, pages] of Object.entries(PAGES)) {
    for (const width of [360, 1280]) {
      await suite.test(`${role}: v4 pages @${width}px render (heading, no overflow, no console errors)`, async () => {
        const page = await ctx.session(role, { width, height: 820 });
        const problems = [];
        for (const p of [...pages, 'recording']) {
          const url = p === 'recording' ? `/portal/recording.html?id=${S.anyId || 1}` : `/portal/${p}.html`;
          await ctx.goto(page, url);
          await page.waitForSelector('#main');
          await settled(page);
          await sleep(200);
          const info = await page.evaluate(() => ({
            h1: document.querySelector('#main h1')?.textContent.trim() || '',
            overflow: document.documentElement.scrollWidth - window.innerWidth,
          }));
          if (!info.h1) problems.push(`${p}: no h1`);
          if (info.overflow > 1) problems.push(`${p}: horizontal overflow ${info.overflow}px`);
          const errs = page.takeErrors([EXPECTED_HTTP]);
          if (errs.length) problems.push(`${p}: ${errs.join(' ; ')}`);
        }
        await page.closeAll();
        assert(!problems.length, `\n    ${problems.join('\n    ')}`);
      });
    }
  }

  const admin = await ctx.session('admin');
  await suite.test('admin: list with storage meter + menu entry', async () => {
    await ctx.goto(admin, '/portal/admin/recordings.html');
    await settled(admin);
    assert(await admin.$('.sidebar a[href="/portal/admin/recordings.html"][aria-current="page"]'), 'menu entry active');
    await admin.waitForSelector('#rec-list tbody tr');
    await admin.waitForSelector('#rec-storage:not([hidden])');
    includes(await admin.$eval('#rec-storage-text', (e) => e.textContent), 'GB');
    S.anyId = await admin.$eval('a[data-rec-watch]', (a) => Number(a.dataset.recWatch));
    noErrors(admin, [EXPECTED_HTTP]);
  });

  await suite.test('admin: upload a WebM with progress → listed as ready', async () => {
    await tap(admin, '#rec-upload-btn');
    await admin.waitForSelector('#rec-up-file');
    const input = await admin.$('#rec-up-file');
    await input.uploadFile(FIXTURE);
    S.upTitle = `QA Upload ${stamp}`;
    await fill(admin, 'title', S.upTitle);
    await fill(admin, 'course_id', 'NEET Complete');
    await sleep(300);
    await fill(admin, 'visibility', 'enrolled');
    await tap(admin, '#rec-up-submit');
    await waitToast(admin, 'Recording uploaded', { timeout: 20000 });
    await waitModalClosed(admin);
    await waitText(admin, '#rec-list', S.upTitle);
    const api = await ctx.ApiClient.as(USERS.admin);
    const r = (await api.get(`/recordings?search=${encodeURIComponent(S.upTitle)}`)).data[0];
    eq(r.status, 'ready', 'uploaded recording status');
    eq(r.source, 'upload');
    S.upId = r.id;
  });

  await suite.test('admin: edit metadata (visibility) is saved', async () => {
    await tap(admin, `[data-action="edit"][data-id="${S.upId}"]`);
    await admin.waitForSelector('form[data-form="rec-edit"]');
    await fill(admin, 'title', `${S.upTitle} (edited)`);
    await submitModal(admin);
    await waitToast(admin, 'Recording updated');
    await waitText(admin, '#rec-list', `${S.upTitle} (edited)`);
  });

  await suite.test('admin: “Publish to YouTube” needs all 3 checklist items; not connected → clear message', async () => {
    await tap(admin, `[data-action="publish"][data-id="${S.upId}"]`);
    await admin.waitForSelector('#yt-publish-form');
    assert(await admin.$eval('#yt-publish-submit', (b) => b.disabled), 'publish disabled before checklist');
    await tap(admin, '#yt-check-teacher_consent');
    await tap(admin, '#yt-check-no_student_personal_data');
    assert(await admin.$eval('#yt-publish-submit', (b) => b.disabled), 'publish still disabled with 2/3');
    await tap(admin, '#yt-check-not_paid_content');
    assert(!(await admin.$eval('#yt-publish-submit', (b) => b.disabled)), 'publish enabled with 3/3');
    eq(await admin.$eval('#yt-privacy', (s) => s.value), 'private', 'default privacy');
    await tap(admin, '#yt-publish-submit');
    await admin.waitForSelector('#yt-not-connected');
    // manual alternative: paste a link
    await tap(admin, '#yt-paste-instead');
    await admin.waitForSelector('form[data-form="rec-yt-paste"]');
    await fill(admin, 'youtube_url', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'form[data-form="rec-yt-paste"]');
    await submitModal(admin);
    await waitToast(admin, 'YouTube link saved');
    await admin.evaluate(() => document.querySelectorAll('.modal [data-close]').forEach((b) => b.click()));
    const api = await ctx.ApiClient.as(USERS.admin);
    includes((await api.get(`/recordings/${S.upId}`)).data.youtube_url, 'dQw4w9WgXcQ');
    noErrors(admin, [EXPECTED_HTTP]);
  });

  await suite.test('admin: add an external https link; javascript: is refused', async () => {
    await tap(admin, '#rec-add-external');
    await admin.waitForSelector('form[data-form="rec-external"]');
    await fill(admin, 'url', 'javascript:alert(1)', 'form[data-form="rec-external"]');
    await fill(admin, 'title', `QA External ${stamp}`, 'form[data-form="rec-external"]');
    await fill(admin, 'course_id', 'NEET Complete', 'form[data-form="rec-external"]');
    await submitModal(admin);
    await sleep(400);
    assert(await admin.$('form[data-form="rec-external"]'), 'unsafe URL must not submit');
    await fill(admin, 'url', 'https://drive.google.com/file/d/qa-demo/view', 'form[data-form="rec-external"]');
    await submitModal(admin);
    await waitToast(admin, 'Recording link added');
    await waitText(admin, '#rec-list', `QA External ${stamp}`);
  });

  await suite.test('teacher: recordings page lists own-scope recordings (no upload errors)', async () => {
    const t = await ctx.session('teacher');
    await ctx.goto(t, '/portal/teacher/recordings.html');
    await settled(t);
    assert(await t.$('.sidebar a[href="/portal/teacher/recordings.html"]'), 'teacher menu entry');
    await t.waitForSelector('#rec-list');
    noErrors(t, [EXPECTED_HTTP]);
    await t.closeAll();
  });

  await suite.test('student: library groups by course, search, Watch → player plays + remembers position locally', async () => {
    const s = await ctx.session('student');
    await ctx.goto(s, '/portal/student/recordings.html');
    await settled(s);
    assert(await s.$('.sidebar a[href="/portal/student/recordings.html"]'), 'student menu entry');
    await waitText(s, '#main', S.upTitle);
    assert(await s.$('.rec-group__title'), 'grouped by course');
    await s.type('#sr-search', 'QA Upload');
    await sleep(700);
    const cards = await s.$$eval('.rec-card', (els) => els.map((e) => e.textContent));
    assert(cards.length >= 1 && cards.every((c) => c.includes('QA Upload')), `search result: ${cards.length}`);
    await Promise.all([s.waitForNavigation(), tap(s, `a[data-rec-watch="${S.upId}"]`)]);
    await s.waitForSelector('#rec-video');
    await s.waitForFunction(() => { const v = document.querySelector('#rec-video'); return v.readyState >= 1 && v.duration > 0; }, { timeout: 15000 });
    await s.$eval('#rec-video', (v) => { v.muted = true; return v.play(); });
    await s.waitForFunction(() => document.querySelector('#rec-video').currentTime > 1, { timeout: 10000 });
    await s.$eval('#rec-video', (v) => v.pause());
    await sleep(300);
    const keys = await s.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('vid:rec')));
    assert(keys.some((k) => k.startsWith('vid:rec-pos:') || k === 'vid:rec-watched'), `local progress keys: ${keys}`);
    assert(!(await s.$('#rec-chat-btn')), 'students do not get the staff chat transcript button');
    noErrors(s, [EXPECTED_HTTP]);
    await s.closeAll();
  });

  await suite.test('admin: delete the uploaded recording (confirm)', async () => {
    await ctx.goto(admin, '/portal/admin/recordings.html');
    await settled(admin);
    await tap(admin, `[data-action="delete"][data-id="${S.upId}"]`);
    await confirmModal(admin);
    await waitToast(admin, 'Recording deleted');
    const api = await ctx.ApiClient.as(USERS.admin);
    const r = await api.get(`/recordings/${S.upId}`);
    assert(r.status === 404, `deleted recording → ${r.status}`);
  });

  await suite.test('super admin: YouTube setup — redirect URI, save client (secret write-only), connect link', async () => {
    const p = await ctx.session('super');
    await ctx.goto(p, '/portal/admin/youtube.html');
    await settled(p);
    assert(await p.$('.sidebar a[href="/portal/admin/youtube.html"]'), 'super admin menu entry');
    includes(await p.$eval('#yt-redirect-uri', (e) => e.textContent || e.value), '/api/v1/youtube/callback');
    eq(await p.$eval('#yt-state', (e) => e.dataset.configured), '0');
    await p.$eval('#yt-client-id', (e) => { e.value = ''; });
    await p.type('#yt-client-id', '1234567890-qa.apps.googleusercontent.com');
    await p.type('#yt-client-secret', 'GOCSPX-qa-secret-value');
    await tap(p, '#yt-config-save');
    await p.waitForSelector('#yt-state[data-configured="1"]', { timeout: 10000 });
    eq(await p.$eval('#yt-client-secret', (e) => e.value), '', 'secret never shown again');
    const href = await p.$eval('#yt-connect', (a) => a.getAttribute('href'));
    includes(href, '/api/v1/youtube/connect');
    const page = await p.content();
    assert(!page.includes('GOCSPX-qa-secret-value'), 'secret not in the page');
    noErrors(p, [EXPECTED_HTTP]);
    await p.closeAll();
    // admin (no youtube.manage) is refused
    await ctx.goto(admin, '/portal/admin/youtube.html');
    await admin.waitForFunction(() => location.pathname.endsWith('/403.html'));
  });
}
