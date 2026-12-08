// Admin: dashboard tiles, users (CRUD, suspend/activate, reset password, progress drawer), courses + subjects,
// batches + enrolments (max 6 / BATCH_FULL) + progress, classes (auto Jitsi, start/end, attendance),
// materials (link + PDF upload + open), enquiries (status, convert), announcements → student bell, reports.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  tap,
  assert, eq, includes, noErrors, waitText, textOf, sleep, clickText, clickInRow, fill, submitModal, waitModalClosed,
  waitToast, confirmModal, settled, istInput, search, pageFetch, PASSWORD, EXPECTED_HTTP,
} from '../lib/harness.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

export default async function admin(suite, ctx) {
  suite.area('Admin');
  const S = ctx.state;
  const api = await ctx.ApiClient.as('admin@vidyora.local');
  const page = await ctx.session('admin');
  const ok = (p = page) => noErrors(p, [EXPECTED_HTTP]);
  const stamp = Date.now().toString(36).slice(-5);

  S.course = { title: `QA Robotics ${stamp}`, slug: `qa-robotics-${stamp}` };
  S.batch = { name: `QA Batch ${stamp}` };
  S.qaStudent = { name: 'Qa Admin Student', email: `qa.admin.student.${stamp}@example.in`, password: 'QaAdmin#2026' };

  await suite.test('dashboard tiles match the API counts', async () => {
    await ctx.goto(page, '/portal/admin/index.html');
    await page.waitForSelector('.stats .stat');
    const counts = (await api.get('/dashboard/admin')).data.counts;
    const tiles = await page.$$eval('.stats .stat', (els) => Object.fromEntries(els.map((e) => [e.querySelector('.stat__label').textContent.trim(), e.querySelector('.stat__value').textContent.trim()])));
    eq(tiles.Students, String(counts.students), 'Students tile');
    eq(tiles.Teachers, String(counts.teachers), 'Teachers tile');
    eq(tiles['Active courses'], String(counts.courses), 'Courses tile');
    eq(tiles.Batches, String(counts.batches), 'Batches tile');
    eq(tiles['Upcoming classes'], String(counts.upcoming_classes), 'Upcoming tile');
    eq(tiles['Open doubts'], String(counts.open_doubts), 'Doubts tile');
    // tiles link to their pages
    await Promise.all([page.waitForNavigation(), tap(page, '.stats a.stat[href*="tab=teacher"]')]);
    await waitText(page, '[role="tab"][aria-selected="true"]', 'Teachers');
    ok();
  });

  await suite.test('users: create student, search, edit', async () => {
    await ctx.goto(page, '/portal/admin/users.html');
    await settled(page);
    await tap(page, '[data-action="create"]');
    await fill(page, 'name', S.qaStudent.name);
    await fill(page, 'email', S.qaStudent.email);
    await fill(page, 'phone', '9811100001');
    await fill(page, 'password', 'short');
    await submitModal(page);
    await waitText(page, '.modal .field__error', '8');
    await fill(page, 'password', S.qaStudent.password);
    await fill(page, 'role', 'student');
    const roles = await page.$$eval('.modal [name="role"] option', (o) => o.map((x) => x.value));
    assert(!roles.includes('admin') && !roles.includes('super_admin'), 'admin cannot create admins');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'User created');
    await search(page, '#u-search', S.qaStudent.email);
    await waitText(page, '#list', S.qaStudent.name);
    await clickInRow(page, S.qaStudent.email, '[data-action="edit"]');
    await fill(page, 'name', `${S.qaStudent.name} Edited`);
    await fill(page, 'phone', '9811100002');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'User updated');
    await waitText(page, '#list', 'Qa Admin Student Edited');
    S.qaStudent.name = 'Qa Admin Student Edited';
    // duplicate email is rejected in the dialog
    await tap(page, '[data-action="create"]');
    await fill(page, 'name', 'Dup'); await fill(page, 'email', S.qaStudent.email); await fill(page, 'phone', '9811100003'); await fill(page, 'password', 'Whatever#123');
    await submitModal(page);
    await waitText(page, '.modal [data-form-alert]', 'already');
    await tap(page, '.modal [data-close].btn--secondary');
    await waitModalClosed(page);
    // admin has no delete permission → no delete buttons
    eq(await page.$('[data-action="delete"]'), null, 'admin sees no delete');
    ok();
  });

  await suite.test('users: suspend kicks the live session + blocks login; activate restores', async () => {
    const stu = await ctx.newPage();
    await ctx.login(stu, S.qaStudent.email, S.qaStudent.password);
    assert(stu.url().includes('/portal/student/'), 'student logged in');
    await clickInRow(page, S.qaStudent.email, '[data-action="suspend"]');
    await confirmModal(page);
    await waitToast(page, 'User suspended');
    await waitText(page, '#list tr', 'Suspended');
    // existing session rejected
    await stu.reload({ waitUntil: 'networkidle0' });
    await stu.waitForSelector('#login-form');
    await stu.type('#login-form [name="email"]', S.qaStudent.email);
    await stu.type('#login-form [name="password"]', S.qaStudent.password);
    await tap(stu, '#login-form [type="submit"]');
    await waitText(stu, '[data-form-alert]', 'suspended');
    // status filter
    await page.select('#u-status', 'suspended');
    await settled(page); await sleep(300);
    includes(await textOf(page, '#list'), S.qaStudent.email);
    await page.select('#u-status', '');
    await settled(page); await sleep(300);
    await clickInRow(page, S.qaStudent.email, '[data-action="activate"]');
    await confirmModal(page);
    await waitToast(page, 'User activated');
    await stu.closeAll();
    const again = await ctx.newPage();
    await ctx.login(again, S.qaStudent.email, S.qaStudent.password);
    assert(again.url().includes('/portal/student/'), 'login after activate');
    await again.closeAll();
    ok();
  });

  await suite.test('users: reset password (admin action) → user logs in with the new one', async () => {
    await clickInRow(page, S.qaStudent.email, '[data-action="reset"]');
    await fill(page, 'new_password', 'QaNewPass#1');
    await fill(page, 'confirm', 'QaNewPass#9');
    await submitModal(page);
    await waitText(page, '.modal .field__error', 'match');
    await fill(page, 'confirm', 'QaNewPass#1');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Password reset');
    S.qaStudent.password = 'QaNewPass#1';
    const p = await ctx.newPage();
    await ctx.login(p, S.qaStudent.email, S.qaStudent.password);
    assert(p.url().includes('/portal/student/'), 'login with reset password');
    await p.closeAll();
    ok();
  });

  await suite.test('users: student progress drawer + reset from drawer', async () => {
    await search(page, '#u-search', 'student@vidyora.local');
    await clickInRow(page, 'student@vidyora.local', '[data-action="view"]');
    await page.waitForSelector('.modal--drawer');
    await waitText(page, '.modal', 'Progress');
    await page.waitForFunction(() => !document.querySelector('.modal .skeleton'));
    const t = await textOf(page, '.modal');
    includes(t, 'Rohan Gupta'); includes(t, 'Jaipur');
    assert(/Attendance/i.test(t) && /Tests?/i.test(t), `progress sections: ${t.slice(0, 300)}`);
    // nested reset-password dialog opens on top of the drawer and closes cleanly
    await tap(page, '.modal [data-reset]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 2);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 1);
    await tap(page, '.modal .modal__footer [data-close]');
    await waitModalClosed(page);
    // teacher tab "View" drawer
    await ctx.goto(page, '/portal/admin/users.html?tab=teacher');
    await settled(page);
    await clickInRow(page, 'teacher@vidyora.local', '[data-action="view"]');
    await waitText(page, '.modal', 'Dr. Anil Verma');
    await page.keyboard.press('Escape');
    await waitModalClosed(page);
    ok();
  });

  await suite.test('courses: create, edit, subjects add/delete, toggle visibility, delete', async () => {
    await ctx.goto(page, '/portal/admin/courses.html');
    await settled(page);
    await tap(page, '[data-action="create"]');
    await fill(page, 'title', S.course.title);
    await fill(page, 'category_id', 'School Education');
    await fill(page, 'slug', S.course.slug);
    await fill(page, 'level', 'Class 8');
    await fill(page, 'fee', '12000');
    await fill(page, 'short_description', 'Hands-on robotics for curious minds.');
    await fill(page, 'description', 'Build and program small robots in live classes.');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Course created');
    await search(page, '#c-search', 'QA Robotics');
    await waitText(page, '#list', S.course.title);
    // edit fee
    await clickInRow(page, S.course.title, '[data-action="edit"]');
    await fill(page, 'fee', '15000');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Course updated');
    // subjects
    await clickInRow(page, S.course.title, '[data-action="subjects"]');
    await page.waitForSelector('#subj-form');
    for (const s of ['Robotics Basics', 'Electronics']) {
      await page.type('#subj-name', s);
      await tap(page, '#subj-form [type="submit"]');
      await waitText(page, '#subj-body', s);
    }
    await clickInRow(page, 'Electronics', '[data-del-subject]', { rowSelector: '#subj-body li' });
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 2);
    await tap(page, '.modal [data-confirm]');
    await page.waitForFunction(() => !document.querySelector('#subj-body').textContent.includes('Electronics'));
    await tap(page, '.modal .modal__footer [data-close]');
    await waitModalClosed(page);
    const course = (await api.get(`/courses?search=${encodeURIComponent(S.course.title)}`)).data.find((c) => c.slug === S.course.slug);
    assert(course && course.fee === 15000, 'course persisted with new fee');
    S.course.id = course.id;
    // visible on the public website
    const pub = await fetch(ctx.url(`/api/v1/public/courses/${S.course.slug}`));
    eq(pub.status, 200, 'public course visible');
    // toggle inactive → hidden from website; toggle back
    await tap(page, `[data-action="toggle"][data-id="${course.id}"]`);
    await waitToast(page, 'is now hidden');
    eq((await fetch(ctx.url(`/api/v1/public/courses/${S.course.slug}`))).status, 404, 'inactive course hidden');
    await settled(page);
    await tap(page, `[data-action="toggle"][data-id="${course.id}"]`);
    await waitToast(page, 'is now active');
    // create + delete a throw-away course
    await tap(page, '[data-action="create"]');
    await fill(page, 'title', `QA Temp ${stamp}`);
    await fill(page, 'category_id', 'Nursing Education');
    await fill(page, 'fee', '1');
    await submitModal(page);
    await waitModalClosed(page);
    await search(page, '#c-search', `QA Temp ${stamp}`);
    await clickInRow(page, `QA Temp ${stamp}`, '[data-action="delete"]');
    await confirmModal(page);
    await waitToast(page, 'Course deleted');
    ok();
  });

  await suite.test('batches: create, edit, enrol up to 6 → BATCH_FULL, remove, progress tab', async () => {
    const teacher = (await api.get('/users?role=teacher&search=teacher@vidyora.local')).data[0];
    await ctx.goto(page, '/portal/admin/batches.html');
    await settled(page);
    await tap(page, '[data-action="create"]');
    await fill(page, 'name', S.batch.name);
    await fill(page, 'course_id', S.course.title);
    await fill(page, 'teacher_id', String(teacher.id));
    await fill(page, 'max_students', '9');
    await fill(page, 'status', 'active');
    await submitModal(page);
    await waitText(page, '.modal .field__error', '6');
    await fill(page, 'max_students', '6');
    await fill(page, 'start_date', new Date(Date.now() - 7 * 86400e3).toISOString().slice(0, 10));
    await fill(page, 'schedule_note', 'Mon & Thu 6 pm');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Batch created');
    await waitText(page, '#list', S.batch.name);
    await clickInRow(page, S.batch.name, '[data-action="edit"]');
    await fill(page, 'schedule_note', 'Mon & Thu · 6–7 pm IST');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Batch updated');
    const b = (await api.get('/batches?limit=100')).data.find((x) => x.name === S.batch.name);
    S.batch.id = b.id;
    // enrol 5 through the UI
    await clickInRow(page, S.batch.name, '[data-action="view"]');
    await page.waitForSelector('#enrol-search');
    const enrol = async (q, name) => {
      await page.$eval('#enrol-search', (i) => { i.value = ''; });
      await page.type('#enrol-search', q);
      await sleep(500);
      await waitText(page, '#enrol-results', name);
      await clickInRow(page, name, '[data-enrol]', { rowSelector: '#enrol-results li' });
      await waitToast(page, `${name} enrolled`);
      await page.waitForSelector('#bd .kv');
    };
    const roster = [['student@vidyora.local', 'Rohan Gupta'], [S.qaStudent.email, S.qaStudent.name], ['ananya.reddy', 'Ananya Reddy'], ['meera.pillai', 'Meera Pillai'], ['nikhil.rao', 'Nikhil Rao']];
    for (const [q, n] of roster) await enrol(q, n);
    await waitText(page, '#bd', '5 of 6 filled');
    // someone else fills the last seat meanwhile → UI shows BATCH_FULL on next click
    await page.$eval('#enrol-search', (i) => { i.value = ''; });
    await page.type('#enrol-search', 'pooja');
    await sleep(500);
    await waitText(page, '#enrol-results', 'Pooja Yadav');
    const arjun = (await api.get('/users?role=student&search=arjun.patel')).data[0];
    eq((await api.post(`/batches/${b.id}/enrollments`, { student_id: arjun.id })).status, 201, 'api enrol 6th');
    await clickInRow(page, 'Pooja Yadav', '[data-enrol]', { rowSelector: '#enrol-results li' });
    await waitToast(page, 'Batch is full');
    await waitText(page, '#bd', '6 of 6 filled');
    await waitText(page, '#bd .alert--warning', 'This batch is full');
    eq(await page.$('#enrol-search'), null, 'search hidden when full');
    // remove an enrolment
    await clickInRow(page, 'Nikhil Rao', '[data-remove]', { rowSelector: '#bd li' });
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 2);
    await tap(page, '.modal [data-confirm]');
    await waitToast(page, 'Student removed');
    await waitText(page, '#bd', '5 of 6 filled');
    assert(!(await textOf(page, '#bd ul.list')).includes('Nikhil Rao'), 'Nikhil removed');
    // progress tab
    await tap(page, '.modal [data-tab="progress"]');
    await page.waitForFunction(() => { const p = document.querySelector('#bp'); return p && !p.hidden && !p.querySelector('.skeleton') && p.textContent.trim().length > 0; });
    const pt = await textOf(page, '#bp');
    includes(pt, 'Rohan Gupta');
    await tap(page, '.modal .modal__footer [data-close]');
    await waitModalClosed(page);
    await settled(page);
    await waitText(page, '#list', '5');
    ok();
  });

  await suite.test('classes: schedule (auto Jitsi link), start, attendance save, end', async () => {
    // v2 Jitsi path: switch the v4 meeting provider to Jitsi (VIDYORA Live itself is covered by specs/live.js).
    eq((await (await ctx.ApiClient.as('superadmin@vidyora.local')).put('/settings/media', { meeting_provider: 'jitsi' })).status, 200, 'provider → jitsi');
    await ctx.goto(page, '/portal/admin/classes.html');
    await settled(page);
    const schedule = async (title, startsMs, dur = 60) => {
      await tap(page, '[data-action="create"]');
      await fill(page, 'batch_id', S.batch.name);
      await sleep(400);
      await fill(page, 'subject_id', 'Robotics Basics');
      await fill(page, 'title', title);
      await fill(page, 'starts_at', istInput(startsMs));
      await fill(page, 'duration_min', String(dur));
      await submitModal(page);
      await waitModalClosed(page);
      await waitToast(page, 'meeting link was created');
    };
    S.classLive = `QA Live Class ${stamp}`;
    S.classJoin = `QA Join Class ${stamp}`;
    await schedule(S.classLive, 5 * 60e3);
    await schedule(S.classJoin, 3 * 60e3, 90);
    await waitText(page, '#list', S.classLive);
    const meetHref = await page.evaluate((t) => [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t))?.querySelector('a[href*="meet.jit.si"]')?.href, S.classLive);
    assert(/^https:\/\/meet\.jit\.si\/Vidyora-[A-Za-z0-9_-]{16}$/.test(meetHref || ''), `jitsi link: ${meetHref}`);
    // start
    await clickInRow(page, S.classLive, '[data-action="start"]');
    await confirmModal(page);
    await waitToast(page, 'Class is live');
    await page.waitPopup(/meet\.jit\.si\/Vidyora-/);
    await settled(page);
    await waitText(page, '#list tr', 'Join meeting');
    // attendance
    await clickInRow(page, S.classLive, '[data-action="attendance"]');
    await page.waitForSelector('.roster__item');
    const count = await page.$$eval('.roster__item', (els) => els.length);
    eq(count, 5, 'roster = active batch students (5 after one removal)');
    await tap(page, '[data-all="present"]');
    await page.evaluate(() => {
      const li = [...document.querySelectorAll('.roster__item')].find((x) => x.textContent.includes('Meera Pillai'));
      li.querySelector('input[value="absent"]').click();
    });
    await waitText(page, '#att-summary', '4 present · 0 late · 1 absent');
    await tap(page, '.modal [data-save]');
    await waitToast(page, 'Attendance saved');
    await tap(page, '.modal .modal__footer [data-close]');
    await waitModalClosed(page);
    const cls = (await api.get(`/classes?batch_id=${S.batch.id}`)).data.find((c) => c.title === S.classLive);
    S.classLiveId = cls.id;
    const att = (await api.get(`/classes/${cls.id}/attendance`)).data.records;
    eq(att.find((r) => r.name === 'Meera Pillai').status, 'absent', 'saved absent');
    eq(att.filter((r) => r.status === 'present').length, 4, 'saved present');
    // end
    await clickInRow(page, S.classLive, '[data-action="end"]');
    await confirmModal(page);
    await waitToast(page, 'Class ended');
    eq((await api.get(`/classes?batch_id=${S.batch.id}`)).data.find((c) => c.id === cls.id).status, 'completed');
    // ending a class opens the attendance sheet automatically, with the saved values
    await page.waitForSelector('.modal .roster__item');
    await waitText(page, '#att-summary', '1 absent');
    await page.keyboard.press('Escape');
    await waitModalClosed(page);
    ok();
  });

  await suite.test('materials: add link, upload PDF, open + download it', async () => {
    await ctx.goto(page, '/portal/admin/materials.html');
    await settled(page);
    await tap(page, '[data-action="create-link"]');
    await fill(page, 'title', `QA Link ${stamp}`);
    await fill(page, 'course_id', S.course.title);
    await sleep(300);
    await fill(page, 'type', 'link');
    await fill(page, 'url', 'https://example.org/robotics');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Link added');
    // upload
    await tap(page, '[data-action="create"]');
    await page.waitForSelector('#up-file');
    await tap(page, '#up-form [data-submit], .modal [data-submit]');
    await waitText(page, '#up-file-err', 'Choose a file');
    const input = await page.$('#up-file');
    await input.uploadFile(path.join(FIXTURES, 'sample-notes.pdf'));
    await waitText(page, '#up-file-info', 'sample-notes.pdf');
    await fill(page, 'title', `QA Notes PDF ${stamp}`);
    await fill(page, 'course_id', S.course.title);
    await sleep(400);
    await fill(page, 'subject_id', 'Robotics Basics');
    await tap(page, '.modal [data-submit]');
    await waitModalClosed(page, { timeout: 20000 });
    await waitToast(page, 'File uploaded');
    await waitText(page, '#list', `QA Notes PDF ${stamp}`);
    const links = await page.evaluate((t) => {
      const row = [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t));
      return { open: row.querySelector('.cell-title a')?.getAttribute('href'), dl: row.querySelector('a[download]')?.getAttribute('href') };
    }, `QA Notes PDF ${stamp}`);
    assert(/\/api\/v1\/materials\/\d+\/file$/.test(links.open || ''), `open link ${links.open}`);
    includes(links.dl, 'download=1');
    const f = await pageFetch(page, links.open);
    eq(f.status, 200); includes(f.type, 'application/pdf'); eq(f.head, '%PDF-'); includes(f.disposition, 'inline');
    const d = await pageFetch(page, links.dl);
    includes(d.disposition, 'attachment');
    // click "open" → new tab with the file
    await page.evaluate((t) => [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t)).querySelector('.cell-title a').click(), `QA Notes PDF ${stamp}`);
    await page.waitPopup(/\/api\/v1\/materials\/\d+\/file/);
    S.pdfTitle = `QA Notes PDF ${stamp}`;
    S.linkTitle = `QA Link ${stamp}`;
    // delete the link material
    await clickInRow(page, `QA Link ${stamp}`, '[data-action="delete"]');
    await confirmModal(page);
    await waitToast(page, 'Material deleted');
    ok();
  });

  await suite.test('enquiries: update status + notes, convert to student (temp password logs in)', async () => {
    // make sure there are leads even when running this spec alone
    const pub = async (body) => fetch(ctx.url('/api/v1/public/enquiries'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await pub({ name: `QA Lead ${stamp}`, phone: '9898989898', type: 'demo', course_interest: 'JEE Main & Advanced' });
    await pub({ name: `QA Convert ${stamp}`, phone: '9797979797', type: 'contact', message: 'Please enrol me' });
    await ctx.goto(page, '/portal/admin/enquiries.html');
    await settled(page);
    await search(page, '#e-search', `QA Lead ${stamp}`);
    await clickInRow(page, `QA Lead ${stamp}`, '[data-action="open"]');
    await fill(page, 'status', 'contacted');
    await fill(page, 'notes', 'Called, demo booked for Saturday.');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Enquiry updated');
    await waitText(page, '#list tr', 'Contacted');
    // status filter
    await page.select('#e-status', 'contacted');
    await settled(page); await sleep(300);
    includes(await textOf(page, '#list'), `QA Lead ${stamp}`);
    await page.select('#e-status', '');
    // convert
    await search(page, '#e-search', `QA Convert ${stamp}`);
    await clickInRow(page, `QA Convert ${stamp}`, '[data-action="convert"]');
    const email = `qa.convert.${stamp}@example.in`;
    await fill(page, 'email', email);
    await submitModal(page);
    await waitText(page, '.modal', 'Student account created');
    const temp = await page.$eval('.modal .secret code', (c) => c.textContent.trim());
    assert(temp.length >= 8, 'temp password shown');
    await tap(page, '.modal [data-done]');
    await page.waitForFunction(() => document.querySelectorAll('.modal').length === 2);
    await tap(page, '.modal [data-confirm]');
    await waitModalClosed(page);
    await settled(page);
    await waitText(page, '#list tr', 'Converted');
    eq(await page.$(`#list [data-action="convert"]`), null, 'no convert button after conversion');
    const p = await ctx.newPage();
    await ctx.login(p, email, temp);
    assert(p.url().includes('/portal/student/'), 'converted student logs in with temp password');
    await p.closeAll();
    ok();
  });

  await suite.test('announcement broadcast → appears in student bell', async () => {
    await ctx.goto(page, '/portal/admin/announcements.html');
    await page.waitForSelector('#an-form');
    const title = `QA Broadcast ${stamp}`;
    await fill(page, 'audience', 'all_students', '#an-form');
    await fill(page, 'title', title, '#an-form');
    await fill(page, 'body', 'Holiday on Friday — classes resume Monday.', '#an-form');
    await fill(page, 'link', 'javascript:alert(1)', '#an-form');
    await tap(page, '#an-form [type="submit"]');
    await waitText(page, '#an-form .field__error', 'path');
    await fill(page, 'link', '/portal/student/timetable.html', '#an-form');
    await waitText(page, '#preview', title);
    await tap(page, '#an-form [type="submit"]');
    await waitToast(page, 'Announcement sent to');
    S.broadcastTitle = title;
    const stu = await ctx.session('student');
    await stu.waitForFunction(() => { const b = document.querySelector('[data-bell-badge]'); return b && !b.hidden && Number(b.textContent) > 0; });
    await tap(stu, '[data-bell-toggle]');
    await waitText(stu, '[data-bell-list]', title);
    ok(stu);
    await stu.closeAll();
    ok();
  });

  await suite.test('reports page renders charts and switches period', async () => {
    await ctx.goto(page, '/portal/admin/reports.html');
    await page.waitForSelector('[data-days]');
    await settled(page);
    await page.waitForFunction(() => document.querySelectorAll('#main svg rect, #main svg path, #main .hbar, #main .ring').length > 5);
    const t = await textOf(page, '#main');
    for (const s of ['Registrations per day', 'Classes by status', 'Enquiries by status', 'Active enrolments by course']) includes(t, s);
    includes(t, S.course.title, 'enrolment chart lists the new course');
    await tap(page, '[data-days="7"]');
    await settled(page); await sleep(400);
    eq(await page.$eval('[data-days="7"]', (b) => b.getAttribute('aria-pressed')), 'true');
    includes(await textOf(page, '#main'), 'last 7 days');
    // "Show as table" fallback exists
    assert(await page.$('#main details, #main [data-table-toggle], #main table'), 'table fallback present');
    ok();
  });

  await suite.test('super admin can delete a user (admin cannot)', async () => {
    const sa = await ctx.session('super');
    await ctx.goto(sa, '/portal/admin/users.html');
    await settled(sa);
    await tap(sa, '[data-action="create"]');
    await fill(sa, 'name', 'QA Delete Me');
    await fill(sa, 'email', `qa.delete.${stamp}@example.in`);
    await fill(sa, 'phone', '9811100009');
    await fill(sa, 'password', 'Delete#2026');
    await fill(sa, 'role', 'teacher');
    await submitModal(sa);
    await waitModalClosed(sa);
    await search(sa, '#u-search', `qa.delete.${stamp}`);
    await clickInRow(sa, `qa.delete.${stamp}`, '[data-action="delete"]');
    await confirmModal(sa);
    await waitToast(sa, 'User deleted');
    await settled(sa);
    assert(!(await textOf(sa, '#list')).includes(`qa.delete.${stamp}`), 'deleted from list');
    eq((await api.del('/users/1')).status, 403, 'admin API delete forbidden');
    ok(sa);
    await sa.closeAll();
  });

  await page.closeAll();
}
