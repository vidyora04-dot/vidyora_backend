// v3 portal features: assignment create (attachment) → publish → student submit (text + file) → teacher grade →
// student sees marks + feedback, grades CSV; doubt with image → teacher answer with PDF → student sees both;
// AI assistant disabled state (no API key on the isolated server); .ics calendar links; avatar upload/remove.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assert, includes, noErrors, waitText, textOf, fill, submitModal, waitModalClosed, waitToast, confirmModal,
  settled, pageFetch, tap, sleep, EXPECTED_HTTP,
} from '../lib/harness.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const PDF = path.join(FIXTURES, 'sample-notes.pdf');
const PNG = path.join(FIXTURES, 'photo.png');
const EXPECTED_503 = /Failed to load resource: the server responded with a status of 503/;

async function attach(page, selector, file) {
  const input = await page.waitForSelector(selector);
  await input.uploadFile(file);
  await page.$eval(selector, (el) => el.dispatchEvent(new Event('change', { bubbles: true })));
}

export default async function v3(suite, ctx) {
  suite.area('v3');
  const S = ctx.state;
  const stamp = Date.now().toString(36).slice(-5);
  const title = `Laws of motion worksheet ${stamp}`;
  const tApi = await ctx.ApiClient.as('teacher@vidyora.local');
  const sApi = await ctx.ApiClient.as('student@vidyora.local');
  // A batch taught by the teacher in which the student is enrolled.
  const tBatches = (await tApi.get('/batches?limit=100')).data;
  const sBatches = (await sApi.get('/student/courses')).data;
  const shared = tBatches.find((b) => sBatches.some((s) => String(s.batch_id ?? s.id) === String(b.id)))
    || tBatches.find((b) => sBatches.some((s) => String(s.course_id) === String(b.course_id)));
  assert(shared, 'teacher and student share a batch in the seed');

  const teacher = await ctx.session('teacher');
  const student = await ctx.session('student');
  const tOk = () => noErrors(teacher, [EXPECTED_HTTP]);
  const sOk = () => noErrors(student, [EXPECTED_HTTP]);

  await suite.test('teacher creates an assignment with an attachment and publishes it', async () => {
    await ctx.goto(teacher, '/portal/teacher/assignments.html');
    await settled(teacher);
    await tap(teacher, '[data-action="create"]');
    await fill(teacher, 'title', title);
    await fill(teacher, 'course_id', String(shared.course_id));
    await sleep(300);
    await fill(teacher, 'batch_id', String(shared.id));
    await fill(teacher, 'max_marks', '20');
    await fill(teacher, 'instructions', 'Solve questions 1–5. Show your working.');
    await attach(teacher, '.modal input[type=file][name="attachment"]', PDF);
    await waitText(teacher, '.modal .filepick__chosen', 'sample-notes.pdf');
    await submitModal(teacher);
    await waitModalClosed(teacher);
    await waitText(teacher, '#list', title);
    includes(await textOf(teacher, '#list'), 'Draft');
    await teacher.evaluate((t) => {
      const row = [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t));
      row.querySelector('[data-action="publish"]').click();
    }, title);
    await confirmModal(teacher);
    await waitToast(teacher, 'published');
    await waitText(teacher, '#list', 'Published');
    tOk();
  });

  await suite.test('student submits text + file (drag-drop picker, progress) and sees it as submitted', async () => {
    await ctx.goto(student, '/portal/student/assignments.html');
    await settled(student);
    await waitText(student, '#list', title);
    includes(await textOf(student, '#list'), 'Due in');
    await student.evaluate((t) => {
      const card = [...document.querySelectorAll('.assignment-card')].find((c) => c.textContent.includes(t));
      card.querySelector('[data-submit-id]').click();
    }, title);
    await fill(student, 'text_answer', 'F = ma, so a = 2 m/s². Working attached.');
    await attach(student, '.modal input[type=file][name="file"]', PNG);
    await student.waitForSelector('.modal .filepick__thumb--img img');
    await submitModal(student);
    await waitModalClosed(student);
    await waitToast(student, 'Submitted');
    await waitText(student, '#list', 'Your submission');
    const file = await student.evaluate((t) => {
      const card = [...document.querySelectorAll('.assignment-card')].find((c) => c.textContent.includes(t));
      return card.querySelector('.assignment-card__mine a.file-link')?.getAttribute('href');
    }, title);
    assert(file && /\/api\/v1\/submissions\/\d+\/file/.test(file), `protected submission link (${file})`);
    eqStatus(await pageFetch(student, file), 200, 'student opens own file');
    sOk();
  });

  await suite.test('teacher grades the submission; grades CSV exports', async () => {
    await ctx.goto(teacher, '/portal/teacher/assignments.html');
    await settled(teacher);
    await teacher.evaluate((t) => {
      const row = [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t));
      row.querySelector('a[href*="assignment.html?id="]').click();
    }, title);
    await teacher.waitForSelector('#subs');
    await settled(teacher);
    await waitText(teacher, '#subs', 'Submitted');
    await tap(teacher, '#subs [data-grade]');
    await waitText(teacher, '.modal', 'F = ma');
    await fill(teacher, 'marks', '17.5');
    await fill(teacher, 'feedback', 'Good working — check units in Q4.');
    await submitModal(teacher);
    await waitModalClosed(teacher);
    await waitToast(teacher, 'Grade saved');
    await waitText(teacher, '#subs', '17.5');
    const csv = await teacher.$eval('a[href*="/exports/assignment-grades.csv"]', (a) => a.getAttribute('href'));
    const r = await pageFetch(teacher, csv);
    eqStatus(r, 200, 'grades CSV');
    assert(/text\/csv/.test(r.type), `csv content type (${r.type})`);
    tOk();
  });

  await suite.test('student sees marks and feedback under Graded', async () => {
    await ctx.goto(student, '/portal/student/assignments.html?tab=graded');
    await settled(student);
    await waitText(student, '#list', title);
    const t = await textOf(student, '#list');
    includes(t, '17.5');
    includes(t, 'check units in Q4');
    sOk();
  });

  await suite.test('doubt with an image → teacher answers with a PDF → student sees both', async () => {
    const q = `Why does the block slow down on the ramp? (${stamp})`;
    await ctx.goto(student, '/portal/student/doubts.html');
    await student.waitForSelector('#ask-form');
    await settled(student);
    await fill(student, 'course_id', String(shared.course_id), '#ask-form');
    await fill(student, 'question', q, '#ask-form');
    await attach(student, '#ask-form input[type=file][name="image"]', PNG);
    await student.waitForSelector('#ask-form .filepick__thumb--img img');
    await student.$eval('#ask-form [type="submit"]', (b) => b.click());
    await waitToast(student, 'Doubt sent');
    await waitText(student, '#list', q);
    await student.waitForSelector('#list .doubt__files img');

    await ctx.goto(teacher, '/portal/teacher/doubts.html');
    await settled(teacher);
    await waitText(teacher, '#list', q);
    await teacher.evaluate((text) => {
      const card = [...document.querySelectorAll('.doubt')].find((c) => c.textContent.includes(text));
      card.querySelector('textarea[name="answer"]').value = 'Friction acts opposite to motion — see the attached diagram notes.';
      card.setAttribute('data-qa-target', '1');
    }, q);
    assert(await teacher.$('[data-qa-target] .doubt__files img'), 'teacher sees the student image thumbnail');
    await attach(teacher, '[data-qa-target] input[type=file][name="attachment"]', PDF);
    await teacher.$eval('[data-qa-target] [type="submit"]', (b) => b.click());
    await waitToast(teacher, 'Answer posted');

    await ctx.goto(student, '/portal/student/doubts.html');
    await settled(student);
    await waitText(student, '#list', 'Friction acts opposite');
    const link = await student.evaluate((text) => {
      const card = [...document.querySelectorAll('.doubt')].find((c) => c.textContent.includes(text));
      return card.querySelector('.doubt__a a.file-link')?.getAttribute('href');
    }, q);
    assert(link && /answer-attachment/.test(link), `answer attachment link (${link})`);
    eqStatus(await pageFetch(student, link), 200, 'answer attachment');
    sOk();
    tOk();
  });

  await suite.test('AI assistant shows the disabled state when no key is configured', async () => {
    const st = (await sApi.get('/ai/status')).data;
    if (st && st.enabled) { console.log('      (AI enabled on this server — disabled-state check skipped)'); return; }
    await ctx.goto(student, '/portal/ai.html');
    await settled(student);
    await waitText(student, '#main', 'AI assistant is not switched on yet');
    const disabled = await student.$eval('#main textarea', (t) => t.disabled).catch(() => true);
    assert(disabled, 'composer disabled');
    await ctx.goto(student, '/portal/student/doubts.html');
    await settled(student);
    await waitText(student, '#main', 'AI assistant is not switched on yet');
    noErrors(student, [EXPECTED_HTTP, EXPECTED_503]);
  });

  await suite.test('calendar (.ics) links on student timetable and teacher classes', async () => {
    await ctx.goto(student, '/portal/student/timetable.html');
    const sHref = await student.$eval('a[href*="calendar.ics"]', (a) => a.getAttribute('href'));
    const r1 = await pageFetch(student, sHref);
    eqStatus(r1, 200, 'student ics');
    assert(/text\/calendar/.test(r1.type), `ics type ${r1.type}`);
    await ctx.goto(teacher, '/portal/teacher/classes.html');
    const tHref = await teacher.$eval('a[href*="calendar.ics"]', (a) => a.getAttribute('href'));
    eqStatus(await pageFetch(teacher, tHref), 200, 'teacher ics');
    sOk();
    tOk();
  });

  await suite.test('avatar upload shows in the top bar, then remove falls back to initials', async () => {
    await ctx.goto(student, '/portal/profile.html');
    await settled(student);
    const input = await student.$('#avatar-file');
    assert(input, 'avatar file input on profile');
    await input.uploadFile(PNG);
    await student.$eval('#avatar-file', (el) => el.dispatchEvent(new Event('change', { bubbles: true })));
    await student.waitForSelector('.topbar .avatar img.avatar__img', { timeout: 10000 });
    await waitToast(student, 'hoto');
    await ctx.goto(student, '/portal/student/index.html');
    await student.waitForSelector('.topbar .avatar img.avatar__img');
    await ctx.goto(student, '/portal/profile.html');
    await settled(student);
    await tap(student, '[data-avatar-remove]');
    if (await student.$('.modal [data-confirm]')) await confirmModal(student);
    await student.waitForFunction(() => !document.querySelector('.topbar .avatar img'), { timeout: 10000 });
    sOk();
  });

  await teacher.closeAll();
  await student.closeAll();
  S.v3 = { assignment: title };
}

function eqStatus(r, status, label) {
  if (r.status !== status) throw new Error(`${label}: expected HTTP ${status}, got ${r.status}`);
}
