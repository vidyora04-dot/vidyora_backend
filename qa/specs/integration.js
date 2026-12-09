// Frontend ↔ API integration sweep (§33). Runs on its OWN isolated server (own seeded DB) because it plants
// XSS payloads in every free-text field and changes site settings.
//  - stored XSS: `<img src=x onerror=alert(1)>` in courses, batches, classes, materials, tests (title, instructions,
//    questions, options, explanations), assignments, announcements, doubts, enquiries, user names, teacher profiles,
//    site settings → every portal page of every role + public website pages render it as TEXT (no dialog, no <img>)
//  - past classes are listed newest first across pages
//  - settings: class-reminder minutes + live/recording settings save and persist
//  - clearing an optional field on edit really clears it (batch schedule note / start date)
//  - session expiry mid-page → login?next= → back to the same page
//  - website + portal unknown URLs answer 404 with a way home
import { assert, eq, includes, sleep, settled, tap, waitText, textOf, fill, submitModal, waitModalClosed, waitToast, clickInRow, noErrors, EXPECTED_HTTP, USERS } from '../lib/harness.js';

const P = '<img src=x onerror=alert(1)>';

export default async function integration(suite, ctx0) {
  suite.area('Integration');
  const srv = await ctx0.startServer('integration');
  const ctx = ctx0.forServer(srv);
  const stamp = Date.now().toString(36);
  const su = await ctx.ApiClient.as(USERS.super);
  const tApi = await ctx.ApiClient.as(USERS.teacher);
  const sApi = await ctx.ApiClient.as(USERS.student);
  const anon = new ctx.ApiClient();
  const ok = (r, what) => { assert(r.status >= 200 && r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.data; };

  const tb = (await tApi.get('/batches?limit=100')).data.find((x) => x.name === 'Class 11 PCB – Evening');
  const teacherMe = (await tApi.get('/auth/me')).data;
  const studentMe = (await sApi.get('/auth/me')).data;
  let course; let testId; let freeClassId;

  await suite.test('set up: XSS payload stored in every free-text field through the API', async () => {
    const cat = ok(await su.get('/categories'), 'categories')[0];
    course = ok(await su.post('/courses', { category_id: cat.id, title: `XSS Course ${P}`, slug: `xss-course-${stamp}`, short_description: `Short ${P}`, description: `Long ${P}`, level: `Lvl ${P}`, fee: 1000, is_active: true }), 'course');
    ok(await su.post(`/courses/${course.id}/subjects`, { name: `Subj ${P}` }), 'subject');
    ok(await su.post('/batches', { course_id: tb.course_id, name: `XSS Batch ${P}`, teacher_id: teacherMe.id, max_students: 6, schedule_note: `Note ${P}`, status: 'active' }), 'batch');
    freeClassId = ok(await tApi.post('/classes', { batch_id: tb.id, title: `XSS Class ${P}`, starts_at: new Date(Date.now() + 2 * 86400e3).toISOString(), duration_min: 45, is_free: true }), 'class').id;
    ok(await tApi.post('/materials', { course_id: tb.course_id, title: `XSS Material ${P}`, type: 'link', url: 'https://example.com/notes', description: `Desc ${P}` }), 'material');
    testId = ok(await tApi.post('/tests', { title: `XSS Test ${P}`, course_id: tb.course_id, batch_id: tb.id, type: 'chapter', duration_min: 10, instructions: `Instr ${P}`, answers_visibility: 'immediately' }), 'test').id;
    ok(await tApi.post(`/tests/${testId}/questions`, { question: `Q ${P}`, options: [`Opt ${P}`, 'Plain'], correct_index: 0, marks: 4, explanation: `Expl ${P}` }), 'question');
    ok(await tApi.post(`/tests/${testId}/publish`), 'publish');
    ok(await tApi.post('/assignments', { course_id: tb.course_id, batch_id: tb.id, title: `XSS Assignment ${P}`, instructions: `Do ${P}`, max_marks: 10, due_at: new Date(Date.now() + 3 * 86400e3).toISOString() }), 'assignment');
    ok(await su.post('/notifications/broadcast', { title: `XSS Notice ${P}`, body: `Body ${P}`, audience: 'everyone' }), 'broadcast');
    ok(await sApi.post('/student/doubts', { course_id: tb.course_id, question: `XSS Doubt ${P}` }), 'doubt');
    ok(await anon.post('/public/enquiries', { name: `Enq ${P}`, phone: '9876500011', message: `Msg ${P}`, course_interest: `Int ${P}`, type: 'contact' }), 'enquiry');
    ok(await sApi.patch('/auth/me', { name: `Stu ${P}`, city: `City ${P}` }), 'student name');
    ok(await tApi.put('/auth/me/teacher-profile', { headline: `Head ${P}`, bio: `Bio ${P}`, qualification: `Qual ${P}`, subjects: [`Sub ${P}`] }), 'teacher profile');
    ok(await su.put(`/users/${teacherMe.id}/teacher-profile`, { is_public: true }), 'teacher public');
    ok(await su.put('/settings', { tagline: `Tag ${P}`, contact_address: `Addr ${P}`, support_hours: `Hours ${P}` }), 'settings');
  });

  const ROLE_PAGES = {
    super: ['admin/index', 'admin/courses', 'admin/batches', 'admin/classes', 'admin/materials', 'admin/tests', `admin/test-edit?id=${'{TEST}'}`,
      'admin/assignments', 'admin/enquiries', 'admin/users', 'admin/announcements', 'admin/audit', 'admin/reports', 'notifications'],
    teacher: ['teacher/index', 'teacher/batches', 'teacher/classes', 'teacher/materials', 'teacher/tests', `teacher/test-edit?id=${'{TEST}'}`,
      'teacher/assignments', 'teacher/doubts', 'teacher/announcements', 'notifications', 'profile'],
    student: ['student/index', 'student/courses', 'student/timetable', 'student/materials', 'student/tests', 'student/assignments',
      'student/doubts', 'notifications', 'profile'],
  };

  /** Open url, fail on any JS dialog or live <img src=x>, return visible text. */
  async function visit(page, url) {
    await ctx.goto(page, url);
    await settled(page);
    await sleep(250);
    const bad = await page.evaluate(() => [...document.querySelectorAll('img')].filter((i) => i.getAttribute('src') === 'x' || i.hasAttribute('onerror')).length);
    assert(!bad, `${url}: ${bad} injected <img> element(s) in the DOM`);
    assert(!page.__dialogs.length, `${url}: a JS dialog fired (${page.__dialogs.join(', ')})`);
    return page.evaluate(() => document.body.innerText);
  }
  const watchDialogs = (page) => { page.__dialogs = []; page.on('dialog', (d) => page.__dialogs.push(`${d.type()}:${d.message()}`)); return page; };

  for (const role of Object.keys(ROLE_PAGES)) {
    await suite.test(`XSS: ${role} pages render every payload as text (no dialog, no injected element)`, async () => {
      const page = watchDialogs(await ctx.session(role));
      let shown = 0;
      for (const p of ROLE_PAGES[role]) {
        const [file, qs] = p.replace('{TEST}', testId).split('?');
        const text = await visit(page, `/portal/${file}.html${qs ? `?${qs}` : ''}`);
        if (text.includes(P)) shown++;
      }
      assert(shown >= 4, `payload visible as literal text on several pages (got ${shown})`);
      // open a few detail views (modals / drawers) that render more free text
      if (role === 'super') {
        await ctx.goto(page, '/portal/admin/enquiries.html');
        await clickInRow(page, 'Enq <img', '[data-action="open"]');
        await waitText(page, '.modal', `Msg ${P}`);
        await page.keyboard.press('Escape');
        await ctx.goto(page, '/portal/admin/batches.html');
        await clickInRow(page, 'XSS Batch', '[data-action="view"]');
        await page.waitForSelector('.modal, .drawer');
        await sleep(500);
      }
      if (role === 'student') {
        const text = await visit(page, `/portal/student/test.html?id=${testId}`);
        includes(text, `Q ${P}`, 'question as text'); includes(text, `Opt ${P}`, 'option as text');
      }
      const bad = await page.evaluate(() => document.querySelectorAll('img[src="x"]').length);
      eq(bad, 0, 'no injected img in modals');
      eq(page.__dialogs.length, 0, 'no dialogs');
      noErrors(page, [EXPECTED_HTTP]);
      await page.closeAll();
    });
  }

  await suite.test('XSS: public website pages render course / session / teacher / settings payloads as text', async () => {
    const page = watchDialogs(await ctx.newPage());
    const checks = [
      ['/courses/index.html', `XSS Course ${P}`],
      [`/course.html?slug=xss-course-${stamp}`, `Long ${P}`],
      ['/free-sessions.html', `XSS Class ${P}`],
      ['/teachers.html', `Head ${P}`],
      ['/contact.html', `Addr ${P}`],
      ['/', `Addr ${P}`],
    ];
    for (const [url, needle] of checks) {
      await ctx.goto(page, url);
      try { await page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: 8000 }, needle); } catch { /* asserted below */ }
      const text = await visit(page, url).catch((e) => { throw e; });
      includes(text, needle, `${url} shows the payload as text`);
    }
    noErrors(page);
    await page.closeAll();
  });

  await suite.test('past classes: newest first across pages (page 1 = most recent)', async () => {
    const day = 86400e3;
    for (let i = 1; i <= 23; i++) {
      ok(await tApi.post('/classes', { batch_id: tb.id, title: `Past QA ${String(i).padStart(2, '0')}`, starts_at: new Date(Date.now() - i * day).toISOString(), duration_min: 30 }), `past class ${i}`);
    }
    const page = await ctx.session('teacher');
    await ctx.goto(page, `/portal/teacher/classes.html?scope=past&batch_id=${tb.id}`);
    await settled(page);
    await page.waitForSelector('#list tbody tr');
    const titles = await page.$$eval('#list tbody tr', (rows) => rows.map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
    const nums = titles.map((t) => Number((/Past QA (\d+)/.exec(t) || [])[1])).filter(Boolean);
    eq(nums[0], 1, `the most recent QA past class leads page 1 (rows: ${titles.slice(0, 3).join(' | ')})`);
    assert(nums.every((n, i) => i === 0 || n > nums[i - 1]), `descending by date: ${nums.join(',')}`);
    await tap(page, '#list [data-page="2"]');
    await settled(page);
    await sleep(300);
    const p2 = await page.$$eval('#list tbody tr', (rows) => rows.map((r) => r.innerText.replace(/\s+/g, ' ').trim()));
    assert(p2.length > 0 && !p2.some((t) => titles.includes(t)), 'page 2 holds older classes, no overlap');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('settings: class-reminder minutes + live/recording settings save and persist', async () => {
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/settings.html');
    await page.waitForSelector('#settings-form [name="reminder_minutes_before"]');
    await page.waitForSelector('#media-form [name="recording_retention_days"]');
    await fill(page, 'reminder_minutes_before', '45', '#settings-form');
    await fill(page, 'tagline', 'Learn. Grow. Achieve.', '#settings-form');
    await fill(page, 'contact_address', '1 Plain Street', '#settings-form');
    await fill(page, 'support_hours', 'Mon–Sat', '#settings-form');
    await tap(page, '#settings-form [type="submit"]');
    await waitToast(page, 'Settings saved');
    await fill(page, 'recording_retention_days', '5000', '#media-form');
    await tap(page, '#media-form [type="submit"]');
    await page.waitForSelector('#media-form [name="recording_retention_days"][aria-invalid="true"]');
    await fill(page, 'recording_retention_days', '90', '#media-form');
    await fill(page, 'recording_quota_gb', '25', '#media-form');
    await tap(page, '#media-form [type="submit"]');
    await waitToast(page, 'recording settings saved');
    const s = (await su.get('/settings')).data;
    eq(Number(s.reminder_minutes_before), 45, 'reminder saved');
    const m = (await su.get('/settings/media')).data;
    eq(Number(m.recording_retention_days), 90, 'retention saved');
    eq(Number(m.recording_quota_gb), 25, 'quota saved');
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#media-form [name="recording_quota_gb"]');
    eq(await page.$eval('#media-form [name="recording_quota_gb"]', (i) => i.value), '25', 'persisted in the form');
    noErrors(page, [EXPECTED_HTTP, /status of 400/]);
    await page.closeAll();
  });

  await suite.test('edit batch: clearing the schedule note and start date really clears them', async () => {
    const b = ok(await su.post('/batches', { course_id: tb.course_id, name: `Clear Me ${stamp}`, max_students: 4, start_date: '2027-01-15', schedule_note: 'Mon/Wed 6 pm', status: 'planned' }), 'batch');
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/batches.html');
    await settled(page);
    await clickInRow(page, `Clear Me ${stamp}`, '[data-action="edit"]');
    await page.waitForSelector('.modal [name="schedule_note"]');
    await page.$eval('.modal [name="schedule_note"]', (el) => { el.value = ''; });
    await page.$eval('.modal [name="start_date"]', (el) => { el.value = ''; });
    await submitModal(page);
    await waitModalClosed(page);
    const after = (await su.get(`/batches/${b.id}`)).data;
    eq(after.schedule_note ?? null, null, 'schedule note cleared');
    eq(after.start_date ?? null, null, 'start date cleared');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('form limits match the API: long batch name is stopped in the browser (no 400)', async () => {
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/batches.html');
    await settled(page);
    await tap(page, '[data-action="create"]');
    await page.waitForSelector('.modal [name="name"]');
    eq(await page.$eval('.modal [name="name"]', (el) => el.maxLength), 100, 'batch name maxlength = API max');
    await page.keyboard.press('Escape');
    await ctx.goto(page, `/portal/admin/test-edit.html?id=${testId}`);
    await settled(page);
    const ml = await page.evaluate(() => document.querySelector('[name="title"]')?.maxLength ?? null);
    assert(ml === null || ml === 150, `test title maxlength ${ml}`);
    await page.closeAll();
  });

  await suite.test('§31 (a): a class that has not started offers no Attendance action (hint instead)', async () => {
    const page = await ctx.session('teacher');
    await ctx.goto(page, `/portal/teacher/classes.html?batch_id=${tb.id}`);
    await settled(page);
    const row = await page.evaluate(() => {
      const tr = [...document.querySelectorAll('#list tbody tr')].find((r) => r.textContent.includes('XSS Class'));
      return tr ? { att: !!tr.querySelector('[data-action="attendance"]'), hint: tr.querySelector('[data-attendance-later]')?.textContent || '' } : null;
    });
    assert(row, 'future class listed');
    eq(row.att, false, 'no attendance button before start');
    includes(row.hint, 'Attendance opens at start');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('§31 (c): changing the role of a teacher with active batches lists those batches in the dialog', async () => {
    const page = await ctx.session('super');
    await ctx.goto(page, '/portal/admin/users.html?tab=teacher');
    await settled(page);
    await clickInRow(page, teacherMe.email, '[data-action="edit"]', { rowSelector: 'tr' });
    await fill(page, 'role', 'student');
    await submitModal(page);
    await page.waitForSelector('.modal [data-form-alert]:not([hidden])');
    const alertText = await textOf(page, '.modal [data-form-alert]');
    includes(alertText, 'Reassign');
    includes(alertText, tb.name, 'the blocking batch is named');
    eq((await su.get(`/users/${teacherMe.id}`)).data.role, 'teacher', 'role unchanged');
    await page.keyboard.press('Escape');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('§31 (d): deleting a user with academic records explains why and offers Suspend / Anonymize', async () => {
    const email = `records-${stamp}@vidyora.test`;
    const u = ok(await su.post('/users', { name: `Records Keeper ${stamp}`, email, phone: '9811122233', password: 'Records#2026', role: 'student' }), 'user');
    const enr = ok(await su.post(`/batches/${tb.id}/enrollments`, { student_id: u.id }), 'enrol');
    const enrId = enr && (enr.id || enr.enrollment_id);
    if (enrId) await su.del(`/enrollments/${enrId}`); // a removed enrolment still counts as an academic record
    const page = await ctx.session('super');
    await ctx.goto(page, `/portal/admin/users.html?tab=student&search=${encodeURIComponent(email)}`);
    await settled(page);
    await clickInRow(page, email, '[data-action="delete"]', { rowSelector: 'tr' });
    await page.waitForSelector('.modal [data-confirm]');
    await page.evaluate(() => document.querySelector('.modal [data-confirm]').click());
    await waitText(page, '.modal', 'can’t be deleted');
    includes(await textOf(page, '.modal [data-records]'), 'Enrolments');
    assert(await page.$('.modal [data-alt="anonymize"]'), 'Anonymize offered');
    await tap(page, '.modal [data-alt="suspend"]');
    await page.waitForSelector('.modal [data-confirm]');
    await page.evaluate(() => document.querySelector('.modal [data-confirm]').click());
    await waitToast(page, 'User suspended');
    eq((await su.get(`/users/${u.id}`)).data.status, 'suspended', 'suspended instead of deleted');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('enquiries: a free-session lead shows the class title and IST date (list + detail)', async () => {
    ok(await anon.post('/public/enquiries', { name: `Free Lead ${stamp}`, phone: '9876500022', type: 'free_session', class_id: freeClassId }), 'free-session enquiry');
    const page = await ctx.session('super');
    await ctx.goto(page, `/portal/admin/enquiries.html?search=${encodeURIComponent(`Free Lead ${stamp}`)}`);
    await settled(page);
    await waitText(page, '#list', `Free Lead ${stamp}`);
    const row = await page.evaluate((n) => [...document.querySelectorAll('#list tbody tr')].find((r) => r.textContent.includes(n))?.innerText || '', `Free Lead ${stamp}`);
    includes(row, `XSS Class ${P}`, 'class title in the list');
    assert(/\d{1,2} \w{3} \d{4}/.test(row), `class date in the list: ${row}`);
    await clickInRow(page, `Free Lead ${stamp}`, '[data-action="open"]', { rowSelector: 'tr' });
    await waitText(page, '.modal', 'Free session');
    includes(await textOf(page, '.modal'), `XSS Class ${P}`);
    await page.keyboard.press('Escape');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('session expires mid-page → login?next= → signed back in on the same page', async () => {
    const page = await ctx.session('student');
    await ctx.goto(page, '/portal/student/materials.html');
    await settled(page);
    const cookies = await page.cookies();
    await page.deleteCookie(...cookies.filter((c) => c.name === 'vid_token'));
    await page.$eval('#sm-type', (el) => { el.value = 'link'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await page.waitForFunction(() => location.pathname === '/portal/login.html', { timeout: 15000 });
    await page.waitForSelector('#login-form [name="email"]');
    const u = new URL(page.url());
    eq(u.pathname, '/portal/login.html', 'redirected to login');
    includes(u.searchParams.get('next') || '', '/portal/student/materials.html', 'next keeps the page');
    await page.type('#login-form [name="email"]', USERS.student);
    await page.type('#login-form [name="password"]', 'Vidyora@123');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#login-form [type="submit"]')]);
    eq(new URL(page.url()).pathname, '/portal/student/materials.html', 'back on the same page');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('unknown URLs: website and portal answer 404 with a link home', async () => {
    const page = await ctx.newPage();
    const r1 = await page.goto(ctx.url('/no-such-page-qa.html'), { waitUntil: 'networkidle0' });
    eq(r1.status(), 404, 'website 404 status');
    assert(await page.$('a[href="/"], a[href="/index.html"]'), 'website 404 links home');
    const r2 = await page.goto(ctx.url('/portal/no-such-page-qa.html'), { waitUntil: 'networkidle0' });
    eq(r2.status(), 404, 'portal 404 status');
    const r3 = await page.goto(ctx.url('/api/v1/no-such-endpoint'), { waitUntil: 'networkidle0' });
    eq(r3.status(), 404, 'api 404');
    const body = JSON.parse(await page.evaluate(() => document.body.innerText));
    eq(body.success, false); eq(body.error.code, 'NOT_FOUND');
    await page.closeAll();
  });

  void studentMe; void sleep;
}
