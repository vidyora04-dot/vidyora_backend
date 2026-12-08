// Student: dashboard, courses, timetable + join class, materials open/download, doubt → teacher answer →
// notification, full test flow (answer, autosave, reload resume, submit, result), progress, attendance,
// profile edit + change password, notifications.
import {
  tap, assert, eq, includes, noErrors, waitText, textOf, sleep, clickInRow, waitToast, settled, pageFetch,
  confirmModal, EXPECTED_HTTP, PASSWORD,
} from '../lib/harness.js';

export default async function student(suite, ctx) {
  suite.area('Student');
  const S = ctx.state;
  const sApi = await ctx.ApiClient.as('student@vidyora.local');
  const adminApi = await ctx.ApiClient.as('admin@vidyora.local');
  const page = await ctx.session('student');
  const ok = (p = page) => noErrors(p, [EXPECTED_HTTP]);
  const stamp = Date.now().toString(36).slice(-5);

  await suite.test('dashboard tiles + upcoming classes', async () => {
    await ctx.goto(page, '/portal/student/index.html');
    await page.waitForSelector('.stats .stat');
    const d = (await sApi.get('/student/dashboard')).data;
    const tiles = await page.$$eval('.stats .stat', (els) => Object.fromEntries(els.map((e) => [e.querySelector('.stat__label').textContent.trim(), e.querySelector('.stat__value').textContent.trim()])));
    eq(tiles['Enrolled batches'], String(d.enrollments_count), 'Enrolled tile');
    includes(await textOf(page, '#main'), 'Upcoming classes');
    ok();
  });

  await suite.test('my courses lists enrolled batches with teacher', async () => {
    await ctx.goto(page, '/portal/student/courses.html');
    await settled(page);
    const t = await textOf(page, '#main');
    includes(t, 'NEET Complete'); includes(t, 'Dr. Anil Verma');
    if (S.course) includes(t, S.course.title);
    assert(!t.includes('JEE Main & Advanced'), 'not enrolled course hidden');
    ok();
  });

  await suite.test('timetable: join a class inside the window opens the meeting + records attendance', async () => {
    // v2 Jitsi path (VIDYORA Live join is covered by specs/live.js)
    eq((await (await ctx.ApiClient.as('superadmin@vidyora.local')).put('/settings/media', { meeting_provider: 'jitsi' })).status, 200, 'provider → jitsi');
    let title = S.classJoin;
    if (!title) {
      // running alone: schedule one in a batch of this student
      const b = (await adminApi.get('/batches?limit=100')).data.find((x) => x.name === 'NEET 2027 – Batch A');
      title = `QA Join Solo ${stamp}`;
      await adminApi.post('/classes', { batch_id: b.id, title, starts_at: new Date(Date.now() + 3 * 60e3).toISOString(), duration_min: 60, is_free: false });
    }
    await ctx.goto(page, '/portal/student/timetable.html');
    await settled(page);
    await waitText(page, '#main', title);
    await clickInRow(page, title, '[data-join-class]', { rowSelector: 'li, article, .class-item, tr' });
    const url = await page.waitPopup(/^https:\/\/meet\.jit\.si\/Vidyora-/);
    await waitToast(page, 'attendance is recorded');
    const cls = (await sApi.get('/student/classes?scope=upcoming')).data.find((c) => c.title === title);
    const att = (await adminApi.get(`/classes/${cls.id}/attendance`)).data.records.find((r) => r.email === 'student@vidyora.local');
    assert(att.joined_at && ['present', 'late'].includes(att.status), `attendance ${JSON.stringify(att)}`);
    eq(url, cls.meeting_url || url, 'opened the class meeting link');
    // a class far in the future cannot be joined yet (button disabled)
    const disabled = await page.$$eval('button[disabled]', (bs) => bs.some((b) => /Starts|Opens/.test(b.textContent)));
    assert(disabled, 'future classes show a disabled "Opens …" button');
    // past tab renders
    await tap(page, '[data-tab="past"]');
    await settled(page);
    ok();
  });

  await suite.test('materials: open uploaded PDF, download allowed / view-only enforced', async () => {
    await ctx.goto(page, '/portal/student/materials.html');
    await settled(page);
    const t = await textOf(page, '#main');
    if (S.pdfTitle) includes(t, S.pdfTitle);
    if (S.tMaterial) includes(t, S.tMaterial);
    const rows = await page.evaluate(() => [...document.querySelectorAll('a[href*="/materials/"][href$="/file"]')].map((a) => {
      const card = a.closest('li, article, tr, .card');
      return { title: card.textContent, open: a.getAttribute('href'), dl: card.querySelector('a[download]')?.getAttribute('href') || null };
    }));
    assert(rows.length, 'at least one uploaded file listed');
    for (const r of rows) {
      const f = await pageFetch(page, r.open);
      eq(f.status, 200, `open ${r.open}`);
    }
    if (S.pdfTitle) {
      const r = rows.find((x) => x.title.includes(S.pdfTitle));
      assert(r && r.dl, 'downloadable PDF has a Download button');
      const d = await pageFetch(page, r.dl);
      eq(d.status, 200); includes(d.disposition, 'attachment'); eq(d.head, '%PDF-');
      // click Open → opens the file
      await page.evaluate((u) => document.querySelector(`a[href="${u}"]`).click(), r.open);
      await page.waitPopup(/\/materials\/\d+\/file$/);
    }
    if (S.tMaterial) {
      const r = rows.find((x) => x.title.includes(S.tMaterial));
      eq(r.dl, null, 'view-only material has no Download button');
      eq((await pageFetch(page, `${r.open}?download=1`)).status, 403, 'forced download refused');
    }
    // filters
    const sel = await page.$('select');
    if (sel) { await page.select('select', await page.$eval('select option:nth-child(2)', (o) => o.value)); await settled(page); }
    ok();
  });

  await suite.test('doubt: ask → teacher answers → student sees answer + notification', async () => {
    await ctx.goto(page, '/portal/student/doubts.html');
    await page.waitForSelector('#ask form');
    const course = S.tBatch?.course_title || 'NEET Complete';
    const question = `QA doubt ${stamp}: why is the sky blue during the day?`;
    await page.$eval('#ask [name="course_id"]', (s, c) => { const o = [...s.options].find((x) => x.textContent.includes(c)); s.value = o.value; s.dispatchEvent(new Event('change', { bubbles: true })); }, course);
    await tap(page, '#ask [type="submit"]');
    await page.waitForSelector('#ask [name="question"][aria-invalid="true"]');
    await page.type('#ask [name="question"]', question);
    await tap(page, '#ask [type="submit"]');
    await waitToast(page, 'Doubt sent');
    await waitText(page, '#list', question);
    includes(await textOf(page, '#list'), 'Waiting for teacher');
    // teacher answers in the UI
    const teacher = await ctx.session('teacher');
    await ctx.goto(teacher, '/portal/teacher/doubts.html');
    await settled(teacher);
    await waitText(teacher, '#list', question);
    const id = await teacher.evaluate((q) => [...document.querySelectorAll('article.doubt')].find((a) => a.textContent.includes(q)).querySelector('form[data-answer]').dataset.answer, question);
    await teacher.type(`form[data-answer="${id}"] [name="answer"]`, 'Rayleigh scattering: shorter (blue) wavelengths scatter more.');
    await tap(teacher, `form[data-answer="${id}"] [type="submit"]`);
    await waitToast(teacher, 'Answer posted');
    ok(teacher);
    await teacher.closeAll();
    // student sees it
    await page.reload({ waitUntil: 'networkidle0' });
    await waitText(page, '#list', 'Rayleigh scattering');
    await tap(page, '[data-tab="answered"]');
    await waitText(page, '#list', question);
    await page.waitForFunction(() => { const b = document.querySelector('[data-bell-badge]'); return b && !b.hidden; });
    await tap(page, '[data-bell-toggle]');
    await waitText(page, '[data-bell-list]', 'answered');
    ok();
  });

  await suite.test('test: start, answer, autosave, reload resumes, submit → correct score + review', async () => {
    let title = S.testTitle;
    let questions = S.testQuestions;
    let testId = S.testId;
    if (!title) {
      // running alone: build a test through the API (the teacher spec builds it through the UI)
      const tApi = await ctx.ApiClient.as('teacher@vidyora.local');
      const b = (await tApi.get('/batches?limit=100')).data.find((x) => x.name === 'Class 11 PCB – Evening');
      title = `QA Solo Test ${stamp}`;
      questions = [
        { q: 'What is the SI unit of force?', opts: ['Joule', 'Newton', 'Watt', 'Pascal'], correct: 1, exp: 'Newton.' },
        { q: 'Which gas do plants absorb?', opts: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Helium'], correct: 2, exp: 'CO2.' },
        { q: 'What is 12 × 12?', opts: ['124', '144'], correct: 1, exp: '144.' },
      ];
      testId = (await tApi.post('/tests', { title, course_id: b.course_id, batch_id: b.id, type: 'chapter', duration_min: 15, negative_marks: 1, answers_visibility: 'immediately' })).data.id;
      for (const q of questions) await tApi.post(`/tests/${testId}/questions`, { question: q.q, options: q.opts, correct_index: q.correct, marks: 4, explanation: q.exp });
      await tApi.post(`/tests/${testId}/publish`);
    }
    await ctx.goto(page, '/portal/student/tests.html');
    await settled(page);
    await waitText(page, '#list', title);
    await clickInRow(page, title, '[data-start]', { rowSelector: 'article' });
    await waitText(page, '.modal', 'one attempt');
    includes(await textOf(page, '.modal'), '−1 for each wrong answer');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), tap(page, '.modal [data-go]')]);
    await page.waitForSelector('#qpanel input[name="choice"]');
    await waitText(page, '#q-num', 'Question 1 of 3');
    const timer = await textOf(page, '#timer-text');
    assert(/^1[45]:\d\d$/.test(timer), `timer shows ~15 min: ${timer}`);
    const choose = async (n) => {
      await page.$$eval('#qpanel input[name="choice"]', (els, k) => els[k].click(), n);
    };
    // Q1 correct, Q2 wrong
    await choose(questions[0].correct);
    await tap(page, '[data-q="next"]');
    await waitText(page, '#q-num', 'Question 2 of 3');
    await choose((questions[1].correct + 1) % questions[1].opts.length);
    await tap(page, '[data-q="review"]');
    await waitText(page, '#save-status', 'Saved', { timeout: 10000 });
    // server has the autosaved answers
    const startRes = await sApi.post(`/student/tests/${testId}/start`);
    const saved = startRes.data.answers;
    const qids = startRes.data.questions.map((q) => String(q.id));
    eq(Number(saved[qids[0]]), questions[0].correct, 'autosaved Q1');
    eq(saved[qids[2]] ?? null, null, 'Q3 unanswered');
    // reload resumes (same tab)
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#qpanel input[name="choice"]');
    await tap(page, '[data-goto="0"]');
    await page.waitForFunction(() => document.querySelector('#q-num').textContent.includes('Question 1'));
    eq(await page.$$eval('#qpanel input[name="choice"]', (els) => els.findIndex((e) => e.checked)), questions[0].correct, 'Q1 restored after reload');
    // a fresh browser (no local backup) resumes from the server
    const other = await ctx.session('student');
    await ctx.goto(other, `/portal/student/test.html?id=${testId}`);
    await other.waitForSelector('#qpanel input[name="choice"]');
    await tap(other, '[data-goto="1"]');
    await other.waitForFunction(() => document.querySelector('#q-num').textContent.includes('Question 2'));
    eq(await other.$$eval('#qpanel input[name="choice"]', (els) => els.findIndex((e) => e.checked)), (questions[1].correct + 1) % questions[1].opts.length, 'Q2 restored on another device');
    includes(await textOf(other, '#palette'), '1');
    await other.closeAll();
    // submit with Q3 unanswered
    await tap(page, '[data-submit]');
    await waitText(page, '.modal', 'Submit your test?');
    includes(await textOf(page, '.modal'), 'Not answered');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), tap(page, '.modal [data-yes]')]);
    assert(page.url().includes(`/portal/student/result.html?id=${testId}`), `result url ${page.url()}`);
    await page.waitForSelector('.score-hero');
    const hero = await textOf(page, '.score-hero');
    includes(hero, '3 / 12', 'score = 4 − 1 (negative) = 3 of 12');
    includes(hero, '25');
    const items = await page.$$eval('.q-item', (els) => els.map((e) => e.innerText));
    eq(items.length, 3);
    includes(items[0], 'Correct'); includes(items[0], questions[0].exp);
    includes(items[1], 'Wrong'); includes(items[1], 'Correct answer'); includes(items[1], questions[1].exp);
    includes(items[2], 'Not answered'); includes(items[2], questions[2].exp);
    eq(await page.$$eval('.q-item:nth-child(2) .is-correct', (e) => e.length), 1, 'correct option highlighted');
    // tests list shows submitted + score; restarting is refused with a clear page
    await ctx.goto(page, '/portal/student/tests.html');
    await settled(page);
    await waitText(page, '#list', 'Score: 3');
    await ctx.goto(page, `/portal/student/test.html?id=${testId}`);
    await waitText(page, '#main', 'can’t be started');
    S.studentScore = { testId, title };
    ok();
  });

  await suite.test('teacher sees the student’s result in test results', async () => {
    if (!S.studentScore) throw new Error('needs the test flow');
    const teacher = await ctx.session('teacher');
    await ctx.goto(teacher, `/portal/teacher/test-edit.html?id=${S.studentScore.testId}`);
    await teacher.waitForSelector('[data-action="results"]');
    await tap(teacher, '[data-action="results"]');
    await teacher.waitForSelector('#res .stats');
    const t = await textOf(teacher, '#res');
    includes(t, 'Rohan Gupta'); includes(t, '3 / 12');
    ok(teacher);
    await teacher.closeAll();
  });

  await suite.test('progress + attendance pages show data consistent with the API', async () => {
    await ctx.goto(page, '/portal/student/progress.html');
    await settled(page);
    const p = (await sApi.get('/student/progress')).data;
    const t = await textOf(page, '#main');
    includes(t, `${p.tests.attempted}`); includes(t, 'Attendance');
    assert(p.tests.attempted >= 1, 'at least one test attempted');
    await ctx.goto(page, '/portal/student/attendance.html');
    await settled(page);
    const a = (await sApi.get('/student/attendance')).data;
    const at = await textOf(page, '#main');
    includes(at, `${Math.round(a.summary.percentage)}%`);
    if (a.records.length) includes(at, a.records[0].title || '');
    ok();
  });

  await suite.test('profile edit + change password', async () => {
    await ctx.goto(page, '/portal/profile.html');
    await page.waitForSelector('#profile-form');
    const set = async (sel, v) => { await page.$eval(sel, (el) => { el.value = ''; }); await page.type(sel, v); };
    await set('#profile-form [name="city"]', 'Udaipur');
    await set('#profile-form [name="guardian_name"]', 'Sanjay K. Gupta');
    await tap(page, '#profile-form [type="submit"]');
    await waitToast(page, 'Profile updated');
    await page.reload({ waitUntil: 'networkidle0' });
    await page.waitForSelector('#profile-form');
    eq(await page.$eval('#profile-form [name="city"]', (i) => i.value), 'Udaipur', 'city persisted');
    // wrong current password
    await set('#password-form [name="current_password"]', 'wrong-pass-1');
    await set('#password-form [name="new_password"]', 'Rohan#2026x');
    await set('#password-form [name="confirm_password"]', 'Rohan#2026x');
    await tap(page, '#password-form [type="submit"]');
    await waitText(page, '#password-form', 'Current password is incorrect');
    await set('#password-form [name="current_password"]', PASSWORD);
    await tap(page, '#password-form [type="submit"]');
    await waitToast(page, 'Password updated');
    const p2 = await ctx.newPage();
    await ctx.login(p2, 'student@vidyora.local', 'Rohan#2026x');
    assert(p2.url().includes('/portal/student/'), 'login with new password');
    await p2.closeAll();
    // restore so later runs/specs keep the demo password
    // (a password change ends the other sessions, so restore through a fresh login and re-sync sApi)
    const restore = await ctx.ApiClient.as('student@vidyora.local', 'Rohan#2026x');
    eq((await restore.post('/auth/change-password', { current_password: 'Rohan#2026x', new_password: PASSWORD })).status, 200);
    Object.assign(sApi, await ctx.ApiClient.as('student@vidyora.local'));
    noErrors(page, [EXPECTED_HTTP, /status of 400 .*change-password|change-password/]);
  });

  await suite.test('notifications: page lists items, mark one read, mark all read clears the bell', async () => {
    const fresh = await ctx.session('student');
    await ctx.goto(fresh, '/portal/notifications.html');
    await settled(fresh);
    const t = await textOf(fresh, '#main');
    if (S.broadcastTitle) includes(t, S.broadcastTitle);
    if (S.teacherAnnouncement && S.tBatch) includes(t, S.teacherAnnouncement);
    const before = (await sApi.get('/notifications?limit=1')).body.meta.unread_count;
    assert(before > 0, 'has unread');
    const mark = await fresh.$('[data-mark]');
    if (mark) {
      await tap(fresh, '[data-mark]');
      await fresh.waitForFunction((b) => {
        const el = document.querySelector('[data-bell-badge]');
        return el && (el.hidden || Number(el.textContent) < b);
      }, {}, before);
    }
    await tap(fresh, '[data-action="read-all"]');
    await waitToast(fresh, 'All notifications marked as read');
    await fresh.waitForFunction(() => document.querySelector('[data-bell-badge]').hidden);
    eq((await sApi.get('/notifications?limit=1')).body.meta.unread_count, 0, 'server unread = 0');
    ok(fresh);
    await fresh.closeAll();
  });

  await page.closeAll();
}
