// v3 coverage beyond the happy paths of v3.js (final QA pass):
//  · assignments: late rule (no-late → Missed + 409, late allowed → "Late" badge), return for rework → student
//    resubmits with a file → teacher grades → grades CSV content (formula-injection safe)
//  · tests answers_visibility 'after_close': hidden on the result page until the teacher closes the test
//  · teacher public profile + avatar → website /teachers.html (no email/phone anywhere on the page)
//  · .ics contents (student: no meeting links; teacher: own classes)
//  · PWA: manifest + service worker registered/controlling, never caches /api/
//  · password change ends the other sessions (UI), CSRF rejection of cross-origin writes (API)
//  · "Download my data" export (own data only) and admin "Anonymize" (UI)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assert, eq, includes, noErrors, waitText, textOf, fill, submitModal, waitModalClosed, waitToast, confirmModal,
  settled, pageFetch, tap, sleep, istInput, search, EXPECTED_HTTP,
} from '../lib/harness.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const PDF = path.join(FIXTURES, 'sample-notes.pdf');
const PNG = path.join(FIXTURES, 'photo.png');
const HOUR = 3600e3;

async function attach(page, selector, file) {
  const input = await page.waitForSelector(selector);
  await input.uploadFile(file);
  await page.$eval(selector, (el) => el.dispatchEvent(new Event('change', { bubbles: true })));
}

/** fetch() inside the page (same cookies) → { status, type, disposition, bom, text } (text without the BOM). */
async function pageText(page, url) {
  return page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: 'same-origin' });
    const buf = new Uint8Array(await r.arrayBuffer());
    return {
      status: r.status, type: r.headers.get('content-type'), disposition: r.headers.get('content-disposition'),
      bom: buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, text: new TextDecoder().decode(buf),
    };
  }, url);
}

const cardOf = (page, title) => page.evaluate((t) => {
  const c = [...document.querySelectorAll('.assignment-card')].find((x) => x.querySelector('.assignment-card__title')?.textContent.trim() === t);
  return c ? { text: c.innerText.replace(/\s+/g, ' '), canSubmit: !!c.querySelector('[data-submit-id]') } : null;
}, title);

export default async function v3more(suite, ctx) {
  suite.area('v3+');
  const stamp = Date.now().toString(36).slice(-5);
  const tApi = await ctx.ApiClient.as('teacher@vidyora.local');
  const sApi = await ctx.ApiClient.as('student@vidyora.local');
  const aApi = await ctx.ApiClient.as('admin@vidyora.local');
  const tBatches = (await tApi.get('/batches?limit=100')).data;
  const sCourses = (await sApi.get('/student/courses')).data;
  const shared = tBatches.find((b) => sCourses.some((s) => String(s.batch_id) === String(b.id)));
  assert(shared, 'teacher and student share a batch in the seed');

  const teacher = await ctx.session('teacher');
  const student = await ctx.session('student');
  const tOk = () => noErrors(teacher, [EXPECTED_HTTP]);
  const sOk = () => noErrors(student, [EXPECTED_HTTP]);

  const noLate = `QA past-due no-late ${stamp}`;
  const lateOk = `QA past-due late-ok ${stamp}`;
  const idOf = async (title) => (await tApi.get(`/assignments?search=${encodeURIComponent(title)}`)).data.find((a) => a.title === title).id;

  async function createAssignment(title, { allowLate }) {
    await ctx.goto(teacher, '/portal/teacher/assignments.html');
    await settled(teacher);
    await tap(teacher, '[data-action="create"]');
    await fill(teacher, 'title', title);
    await fill(teacher, 'course_id', String(shared.course_id));
    await sleep(300);
    await fill(teacher, 'batch_id', String(shared.id));
    await fill(teacher, 'due_at', istInput(24 * HOUR)); // the form only accepts future due dates
    await fill(teacher, 'max_marks', '10');
    await fill(teacher, 'allow_late', allowLate);
    await submitModal(teacher);
    await waitModalClosed(teacher);
    await waitText(teacher, '#list', title);
    await teacher.evaluate((t) => {
      const row = [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t));
      row.querySelector('[data-action="publish"]').click();
    }, title);
    await confirmModal(teacher);
    await waitToast(teacher, 'published');
    // Timing tweak (API): move the due time into the past so the late rule applies now.
    const r = await tApi.patch(`/assignments/${await idOf(title)}`, { due_at: new Date(Date.now() - 2 * HOUR).toISOString() });
    assert(r.status === 200, `move due date: ${r.status} ${JSON.stringify(r.body)}`);
  }

  await suite.test('assignment late rule: no-late → Missed (409 on submit); late allowed → submitted as Late', async () => {
    await createAssignment(noLate, { allowLate: false });
    await createAssignment(lateOk, { allowLate: true });
    tOk();

    await ctx.goto(student, '/portal/student/assignments.html?tab=missed');
    await settled(student);
    await waitText(student, '#list', noLate);
    const missed = await cardOf(student, noLate);
    assert(missed && !missed.canSubmit, 'past-due no-late assignment has no Submit button');
    includes(missed.text, 'Overdue');
    // The API refuses it too (no UI path exists).
    const r = await sApi.req('POST', `/student/assignments/${await idOf(noLate)}/submit`, undefined);
    assert([400, 409].includes(r.status), `submit after due without allow_late refused (${r.status})`);

    await ctx.goto(student, '/portal/student/assignments.html');
    await settled(student);
    await waitText(student, '#list', lateOk);
    await student.evaluate((t) => {
      const c = [...document.querySelectorAll('.assignment-card')].find((x) => x.textContent.includes(t));
      c.querySelector('[data-submit-id]').click();
    }, lateOk);
    await waitText(student, '.modal', 'this will be marked late');
    await fill(student, 'text_answer', '=HYPERLINK("http://evil.example","x") first attempt');
    await submitModal(student);
    await waitModalClosed(student);
    await waitToast(student, 'Submitted');
    await ctx.goto(student, '/portal/student/assignments.html?tab=submitted');
    await settled(student);
    await waitText(student, '#list', lateOk);
    includes((await cardOf(student, lateOk)).text, 'Late');
    sOk();
  });

  await suite.test('teacher returns for rework → student resubmits with a file → teacher grades → CSV', async () => {
    const id = await idOf(lateOk);
    await ctx.goto(teacher, `/portal/teacher/assignment.html?id=${id}`);
    await teacher.waitForSelector('#subs');
    await settled(teacher);
    await waitText(teacher, '#subs', 'Late');
    await tap(teacher, '#subs [data-grade]');
    await waitText(teacher, '.modal', 'first attempt');
    await fill(teacher, 'marks', '3');
    await fill(teacher, 'status', 'returned');
    await fill(teacher, 'feedback', 'Please show the free-body diagram.');
    await submitModal(teacher);
    await waitModalClosed(teacher);
    await waitToast(teacher, 'Returned to the student');
    await waitText(teacher, '#subs', 'Returned for rework');

    await ctx.goto(student, '/portal/student/assignments.html');
    await settled(student);
    await waitText(student, '#list', lateOk);
    const c = await cardOf(student, lateOk);
    includes(c.text, 'Returned — please resubmit');
    includes(c.text, 'free-body diagram');
    assert(c.canSubmit, 'Resubmit button shown');
    await student.evaluate((t) => {
      const x = [...document.querySelectorAll('.assignment-card')].find((y) => y.textContent.includes(t));
      x.querySelector('[data-submit-id]').click();
    }, lateOk);
    await waitText(student, '.modal', 'replaces');
    await fill(student, 'text_answer', 'Second attempt with the diagram attached.');
    await attach(student, '.modal input[type=file][name="file"]', PDF);
    await submitModal(student);
    await waitModalClosed(student);
    await waitToast(student, 'Resubmitted');
    sOk();

    await ctx.goto(teacher, `/portal/teacher/assignment.html?id=${id}`);
    await teacher.waitForSelector('#subs');
    await settled(teacher);
    await tap(teacher, '#subs [data-grade]');
    await waitText(teacher, '.modal', 'Second attempt');
    await fill(teacher, 'marks', '8');
    await fill(teacher, 'status', 'graded');
    await fill(teacher, 'feedback', '=1+1 good');
    await submitModal(teacher);
    await waitModalClosed(teacher);
    await waitToast(teacher, 'Grade saved');
    await waitText(teacher, '#subs', 'Graded');
    // student can no longer resubmit a graded assignment
    const st = (await sApi.get('/student/assignments')).data.find((a) => a.id === id);
    eq(st.state, 'graded', 'student state');
    eq(st.can_submit, false, 'no resubmit after grading');

    const href = await teacher.$eval('a[href*="/exports/assignment-grades.csv"]', (a) => a.getAttribute('href'));
    const csv = await pageText(teacher, href);
    eq(csv.status, 200, 'CSV status');
    assert(/text\/csv/.test(csv.type) && /attachment/.test(csv.disposition || ''), `CSV headers ${csv.type} ${csv.disposition}`);
    assert(csv.bom, 'UTF-8 BOM for Excel');
    const me = (await sApi.get('/auth/me')).data;
    includes(csv.text, me.name, 'CSV has the student');
    assert(!/(^|,)"?=1\+1/m.test(csv.text), 'formula cell is neutralised');
    if (csv.text.includes('1+1')) includes(csv.text, "'=1+1", 'formula prefixed with a quote');
    tOk();
  });

  await suite.test('tests answers_visibility after_close: answers hidden until the teacher closes the test', async () => {
    const title = `QA After-close Test ${stamp}`;
    // Setup via API (test building/taking UI is covered by teacher.js / student.js).
    const t = (await tApi.post('/tests', { title, course_id: shared.course_id, batch_id: shared.id, type: 'chapter', duration_min: 10, answers_visibility: 'after_close' })).data;
    const q = (await tApi.post(`/tests/${t.id}/questions`, { question: 'Unit of power?', options: ['Watt', 'Joule'], correct_index: 0, marks: 2, explanation: 'Power is energy per second: the watt.' })).data;
    eq((await tApi.post(`/tests/${t.id}/publish`)).status, 200, 'publish');
    eq((await sApi.post(`/student/tests/${t.id}/start`)).status, 200, 'start');
    eq((await sApi.post(`/student/tests/${t.id}/submit`, { answers: { [q.id]: 1 } })).status, 200, 'submit');

    await ctx.goto(student, `/portal/student/result.html?id=${t.id}`);
    await settled(student);
    await waitText(student, '#main', 'Answers will be shown after the test closes');
    let body = await textOf(student, '#main');
    assert(!body.includes('Correct answer') && !body.includes('energy per second'), 'no correct answer / explanation before close');

    await ctx.goto(teacher, '/portal/teacher/tests.html');
    await settled(teacher);
    await waitText(teacher, '#list', title);
    await teacher.evaluate((x) => {
      const row = [...document.querySelectorAll('#list tr, #list article, #list li')].find((r) => r.textContent.includes(x) && r.querySelector('[data-action="close"]'));
      row.querySelector('[data-action="close"]').click();
    }, title);
    await confirmModal(teacher);
    await waitToast(teacher, 'losed');

    await ctx.goto(student, `/portal/student/result.html?id=${t.id}`);
    await settled(student);
    await waitText(student, '#main', 'Correct answer');
    body = await textOf(student, '#main');
    includes(body, 'energy per second');
    includes(body, 'Wrong');
    sOk();
    tOk();
  });

  await suite.test('teacher avatar + public profile appear on website /teachers.html without email/phone', async () => {
    const headline = `Mechanics made simple ${stamp}`;
    await ctx.goto(teacher, '/portal/profile.html');
    await settled(teacher);
    await (await teacher.$('#avatar-file')).uploadFile(PNG);
    await teacher.$eval('#avatar-file', (el) => el.dispatchEvent(new Event('change', { bubbles: true })));
    await teacher.waitForSelector('.topbar .avatar img.avatar__img', { timeout: 10000 });
    await teacher.waitForSelector('#tp-form [name="headline"]');
    await fill(teacher, 'headline', headline, '#tp-form');
    await teacher.$eval('#tp-form [type="submit"]', (b) => b.click());
    await waitToast(teacher, 'aved');
    tOk();

    const me = (await tApi.get('/auth/me')).data;
    // Make sure the profile is public (admin control; seeded teachers are public already).
    const tp = await aApi.get(`/users/${me.id}`);
    if (!(tp.data && tp.data.teacher_profile && tp.data.teacher_profile.is_public)) {
      await aApi.put(`/users/${me.id}/teacher-profile`, { is_public: true, headline });
    }

    const page = await ctx.newPage({ width: 1280 });
    const bodies = [];
    page.on('response', async (res) => {
      if (res.url().includes('/api/')) bodies.push(await res.text().catch(() => ''));
    });
    await ctx.goto(page, '/teachers.html');
    await waitText(page, 'body', headline);
    const img = await page.evaluate((name) => {
      const card = [...document.querySelectorAll('.teacher-card')].find((c) => c.textContent.includes(name));
      const i = card && card.querySelector('img');
      return i ? { src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0 } : null;
    }, me.name);
    assert(img && /\/api\/v1\/avatars\/\d+/.test(img.src), `teacher card shows the uploaded avatar (${img && img.src})`);
    await page.waitForFunction((n) => {
      const card = [...document.querySelectorAll('.teacher-card')].find((c) => c.textContent.includes(n));
      const i = card && card.querySelector('img');
      return i && i.complete && i.naturalWidth > 0;
    }, {}, me.name);
    const html = await page.content();
    const all = html + bodies.join('\n');
    assert(!all.includes(me.email) && !/@vidyora\.local|@example\.in/.test(all), 'no e-mail addresses on the teachers page / API');
    if (me.phone) assert(!all.includes(me.phone), 'no phone on the teachers page');
    // the avatar is public for a public teacher, but student avatars are not
    eq((await fetch(ctx.url(img.src))).status, 200, 'public teacher avatar (logged out)');
    const sid = (await sApi.get('/auth/me')).data.id;
    eq((await fetch(ctx.url(`/api/v1/avatars/${sid}`))).status, 404, 'student avatar is not public');
    noErrors(page, []);
    await page.closeAll();
  });

  await suite.test('.ics contents: student calendar has no meeting links; teacher calendar has own classes', async () => {
    await ctx.goto(student, '/portal/student/timetable.html');
    const sHref = await student.$eval('a[href*="calendar.ics"]', (a) => a.getAttribute('href'));
    const s = await pageText(student, sHref);
    eq(s.status, 200);
    includes(s.text, 'BEGIN:VCALENDAR');
    includes(s.text, 'BEGIN:VEVENT');
    assert(!/meet\.jit\.si|zoom\.|https?:\/\/(?!localhost|127\.0\.0\.1)[^\s]*meet/i.test(s.text), 'no external meeting links in the student calendar');
    assert(!/@vidyora\.local|@example\.in/.test(s.text), 'no e-mails in the student calendar');
    await ctx.goto(teacher, '/portal/teacher/classes.html');
    const tHref = await teacher.$eval('a[href*="calendar.ics"]', (a) => a.getAttribute('href'));
    const t = await pageText(teacher, tHref);
    eq(t.status, 200);
    includes(t.text, 'BEGIN:VEVENT');
    assert(/attachment|inline/.test(t.disposition || '') || /text\/calendar/.test(t.type), 'ics served as a calendar file');
    eq((await fetch(ctx.url('/api/v1/student/calendar.ics'))).status, 401, 'logged-out ics refused');
  });

  await suite.test('PWA: manifest valid, service worker controls the portal and never caches /api/', async () => {
    const m = await (await fetch(ctx.url('/portal/manifest.webmanifest'))).json();
    eq(m.scope, '/portal/');
    assert(m.icons.some((i) => i.sizes === '512x512'), 'manifest has a 512px icon');
    const page = await ctx.session('student');
    await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.ready.then(() => true), { timeout: 15000 });
    await page.evaluate(() => navigator.serviceWorker.ready);
    // reload so the page is controlled, then hit a few API-heavy pages
    for (const p of ['/portal/student/index.html', '/portal/student/assignments.html', '/portal/notifications.html']) {
      await ctx.goto(page, p);
      await settled(page);
    }
    const info = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration('/portal/');
      const keys = await caches.keys();
      const urls = [];
      for (const k of keys) for (const r of await (await caches.open(k)).keys()) urls.push(r.url);
      return { scope: reg && reg.scope, controlled: !!navigator.serviceWorker.controller, keys, urls };
    });
    assert(info.scope && info.scope.endsWith('/portal/'), `registered with scope /portal/ (${info.scope})`);
    assert(info.controlled, 'page is controlled by the service worker');
    assert(info.urls.some((u) => u.includes('/portal/offline.html')), 'offline page precached');
    const api = info.urls.filter((u) => u.includes('/api/'));
    eq(api.length, 0, `cached API responses: ${api.join(', ')}`);
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  // A throw-away student for the session / export / anonymize tests.
  const pw1 = 'QaFinal#2026a';
  const pw2 = 'QaFinal#2026b';
  const qa = { name: `Qa Privacy Student ${stamp}`, email: `qa.privacy.${stamp}@example.in`, phone: '9812345670' };
  const created = await aApi.post('/users', { ...qa, password: pw1, role: 'student' });
  assert(created.status === 201, `create privacy student ${created.status} ${JSON.stringify(created.body)}`);
  qa.id = created.data.id;
  await aApi.post(`/batches/${shared.id}/enrollments`, { student_id: qa.id });

  await suite.test('password change in one browser signs out the other sessions; old password fails', async () => {
    const a = await ctx.session(qa.email, { password: pw1 });
    const b = await ctx.session(qa.email, { password: pw1 });
    await ctx.goto(a, '/portal/profile.html');
    await settled(a);
    await fill(a, 'current_password', pw1, '#password-form');
    await fill(a, 'new_password', pw2, '#password-form');
    await fill(a, 'confirm_password', pw2, '#password-form');
    await a.$eval('#password-form [type="submit"]', (x) => x.click());
    await waitToast(a, 'signed out on your other devices');
    // this browser keeps working
    await ctx.goto(a, '/portal/student/index.html');
    assert(new URL(a.url()).pathname.startsWith('/portal/student/'), `session A still signed in (${a.url()})`);
    // the other browser is sent to login on its next page
    await b.goto(ctx.url('/portal/student/assignments.html'), { waitUntil: 'networkidle0' });
    await b.waitForFunction(() => location.pathname.endsWith('/login.html'), { timeout: 10000 });
    const old = await new ctx.ApiClient().post('/auth/login', { email: qa.email, password: pw1 });
    eq(old.status, 401, 'old password refused');
    noErrors(a, [EXPECTED_HTTP]);
    await a.closeAll();
    await b.closeAll();
  });

  await suite.test('CSRF: cookie-authenticated writes from another origin (or without Origin) are rejected', async () => {
    const c = await ctx.ApiClient.as(qa.email, pw2);
    const send = (headers, body = '{"name":"Hacked"}', type = 'application/json') => fetch(ctx.url('/api/v1/auth/me'), {
      method: 'PATCH', headers: { 'Content-Type': type, Cookie: c.cookie, ...headers }, body,
    });
    for (const [label, h] of [['evil Origin', { Origin: 'https://evil.example' }], ['evil Referer', { Referer: 'https://evil.example/x' }], ['no Origin', {}], ['null Origin', { Origin: 'null' }]]) {
      const r = await send(h);
      eq(r.status, 403, label);
      const j = await r.json();
      assert(/CSRF_REJECTED/.test(j.error.message), `${label}: CSRF_REJECTED message`);
    }
    // multipart (file upload) is covered too
    const fd = new FormData();
    fd.append('avatar', new Blob([Buffer.from('x')], { type: 'image/png' }), 'a.png');
    const up = await fetch(ctx.url('/api/v1/auth/me/avatar'), { method: 'PUT', headers: { Cookie: c.cookie, Origin: 'https://evil.example' }, body: fd });
    eq(up.status, 403, 'cross-origin multipart');
    eq((await c.get('/auth/me')).data.name, qa.name, 'name unchanged');
    // same-origin write still works
    eq((await send({ Origin: ctx.origin }, JSON.stringify({ name: qa.name }))).status, 200, 'same-origin write allowed');
  });

  await suite.test('"Download my data" export: own data only, no password hash', async () => {
    const page = await ctx.session(qa.email, { password: pw2 });
    await ctx.goto(page, '/portal/profile.html');
    await settled(page);
    const href = await page.$eval('a[href*="/auth/me/export"]', (a) => a.getAttribute('href'));
    const r = await pageText(page, href);
    eq(r.status, 200);
    assert(/attachment/.test(r.disposition || ''), `served as a download (${r.disposition})`);
    const j = JSON.parse(r.text);
    includes(r.text, qa.email);
    assert(!/password_hash|\$2[aby]\$|scrypt|argon/i.test(r.text), 'no password hash in the export');
    const emails = [...r.text.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)].map((m) => m[0]).filter((e) => e !== qa.email);
    eq(emails.length, 0, `other people's e-mails in the export: ${emails.join(', ')}`);
    assert(j && typeof j === 'object', 'JSON');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('deleting a batch with students is refused (409) and the UI offers "Mark as completed"', async () => {
    const admin = await ctx.session('admin');
    await ctx.goto(admin, '/portal/admin/batches.html');
    await settled(admin);
    await search(admin, 'input[type="search"]', shared.name);
    await admin.evaluate((name) => {
      const row = [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(name));
      row.querySelector('[data-action="delete"]').click();
    }, shared.name);
    await confirmModal(admin);
    await waitText(admin, '.modal', 'can’t be deleted');
    await waitText(admin, '.modal', 'Mark it as completed');
    await admin.evaluate(() => { const all = document.querySelectorAll('.modal [data-close]'); all[all.length - 1].click(); });
    await waitModalClosed(admin);
    eq((await aApi.get(`/batches/${shared.id}`)).status, 200, 'batch still exists');
    eq((await aApi.get(`/batches/${shared.id}`)).data.status, shared.status, 'status unchanged');
    noErrors(admin, [EXPECTED_HTTP]);
    await admin.closeAll();
  });

  await suite.test('admin anonymizes a student from the users page: PII gone, login refused, records kept', async () => {
    const admin = await ctx.session('super'); // users.delete is a super-admin permission
    await ctx.goto(admin, '/portal/admin/users.html');
    await settled(admin);
    await search(admin, '#u-search', qa.email);
    await waitText(admin, '#list', qa.name);
    await admin.evaluate((name) => {
      const row = [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(name));
      row.querySelector('[data-action="anonymize"]').click();
    }, qa.name);
    await waitText(admin, '.modal', 'cannot be undone');
    await confirmModal(admin);
    await waitToast(admin, 'anonymized');
    const u = (await aApi.get(`/users/${qa.id}`)).data;
    assert(!JSON.stringify(u).includes(qa.email) && !JSON.stringify(u).includes(qa.phone), 'e-mail/phone removed');
    eq(u.status, 'suspended');
    includes(u.name, 'Former user');
    eq((await new ctx.ApiClient().post('/auth/login', { email: qa.email, password: pw2 })).status, 401, 'login refused');
    // enrolment (academic record) kept
    const b = (await aApi.get(`/batches/${shared.id}`)).data;
    assert(JSON.stringify(b).includes(`Former user #${qa.id}`) || (b.students || []).some((s) => s.id === qa.id || s.student_id === qa.id), 'enrolment kept');
    noErrors(admin, [EXPECTED_HTTP]);
    await admin.closeAll();
  });

  await teacher.closeAll();
  await student.closeAll();
}
