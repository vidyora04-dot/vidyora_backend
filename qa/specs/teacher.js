// Teacher: dashboard, only own batches, classes start + attendance, material upload, test with questions →
// publish, answer a doubt, results view, batch announcement.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  tap,
  assert, eq, includes, noErrors, waitText, textOf, sleep, clickInRow, fill, submitModal, waitModalClosed,
  waitToast, confirmModal, settled, istInput, pageFetch, EXPECTED_HTTP,
} from '../lib/harness.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

export default async function teacher(suite, ctx) {
  suite.area('Teacher');
  const S = ctx.state;
  const tApi = await ctx.ApiClient.as('teacher@vidyora.local');
  const page = await ctx.session('teacher');
  const ok = (p = page) => noErrors(p, [EXPECTED_HTTP]);
  const stamp = Date.now().toString(36).slice(-5);
  // Works on its own too: fall back to a seeded batch of this teacher.
  const myBatches = (await tApi.get('/batches?limit=100')).data;
  const batch = myBatches.find((b) => b.name === S.batch?.name) || myBatches.find((b) => b.name === 'Class 11 PCB – Evening');
  S.tBatch = { id: batch.id, name: batch.name, course_id: batch.course_id, course_title: batch.course_title };

  await suite.test('dashboard renders with own numbers', async () => {
    await ctx.goto(page, '/portal/teacher/index.html');
    await page.waitForSelector('.stats .stat');
    const tiles = await page.$$eval('.stats .stat', (els) => Object.fromEntries(els.map((e) => [e.querySelector('.stat__label').textContent.trim(), e.querySelector('.stat__value').textContent.trim()])));
    eq(tiles['My batches'], String(myBatches.length), 'My batches tile');
    includes(await textOf(page, '#main'), batch.name);
    ok();
  });

  await suite.test('sees only own batches (UI + API scope)', async () => {
    await ctx.goto(page, '/portal/teacher/batches.html');
    await settled(page);
    const t = await textOf(page, '#list');
    for (const b of myBatches) includes(t, b.name);
    assert(!t.includes('JEE 2027 – Alpha'), 'other teacher’s batch hidden');
    assert(myBatches.every((b) => b.teacher_name === 'Dr. Anil Verma'), 'API returns only own batches');
    eq(await page.$('[data-action="create"]'), null, 'teacher cannot create batches');
    // batch detail shows students, no enrol controls
    await clickInRow(page, batch.name, '[data-action="view"]');
    await page.waitForSelector('#bd .kv');
    eq(await page.$('#enrol-search'), null, 'no enrol search for teacher');
    await tap(page, '.modal [data-tab="progress"]');
    await page.waitForFunction(() => { const p = document.querySelector('#bp'); return p && !p.hidden && !p.querySelector('.skeleton') && p.textContent.trim(); });
    await page.keyboard.press('Escape');
    await waitModalClosed(page);
    // other teacher's batch → 403/404 via API
    const all = await (await ctx.ApiClient.as('admin@vidyora.local')).get('/batches?limit=100');
    const other = all.data.find((b) => b.name === 'JEE 2027 – Alpha');
    assert([403, 404].includes((await tApi.get(`/batches/${other.id}`)).status), 'other batch denied');
    ok();
  });

  await suite.test('classes: schedule, start (opens meeting), attendance, end', async () => {
    // v2 Jitsi path (VIDYORA Live start is covered by specs/live.js)
    eq((await (await ctx.ApiClient.as('superadmin@vidyora.local')).put('/settings/media', { meeting_provider: 'jitsi' })).status, 200, 'provider → jitsi');
    await ctx.goto(page, '/portal/teacher/classes.html');
    await settled(page);
    const opts = await page.$$eval('#cl-batch option', (o) => o.map((x) => x.textContent));
    assert(!opts.some((o) => o.includes('JEE 2027')), 'batch filter only own batches');
    S.tClass = `QA Teacher Class ${stamp}`;
    await tap(page, '[data-action="create"]');
    await fill(page, 'batch_id', batch.name);
    await sleep(400);
    await fill(page, 'title', S.tClass);
    await fill(page, 'starts_at', istInput(-10 * 60e3));
    await fill(page, 'duration_min', '60');
    await submitModal(page);
    await waitModalClosed(page);
    await waitToast(page, 'Class scheduled');
    await waitText(page, '#list', S.tClass);
    await clickInRow(page, S.tClass, '[data-action="start"]');
    await confirmModal(page);
    await waitToast(page, 'Class is live');
    await page.waitPopup(/meet\.jit\.si/);
    await settled(page);
    await clickInRow(page, S.tClass, '[data-action="attendance"]');
    await page.waitForSelector('.roster__item');
    await tap(page, '[data-all="present"]');
    await page.evaluate(() => document.querySelector('.roster__item input[value="late"]').click());
    await tap(page, '.modal [data-save]');
    await waitToast(page, 'Attendance saved');
    await page.keyboard.press('Escape');
    await waitModalClosed(page);
    await clickInRow(page, S.tClass, '[data-action="end"]');
    await confirmModal(page);
    await waitToast(page, 'Class ended');
    await page.waitForSelector('.modal .roster__item');
    await waitText(page, '#att-summary', '1 late');
    await page.keyboard.press('Escape');
    await waitModalClosed(page);
    ok();
  });

  await suite.test('materials: upload a PDF for own course; only own courses offered', async () => {
    await ctx.goto(page, '/portal/teacher/materials.html');
    await settled(page);
    await tap(page, '[data-action="create"]');
    await page.waitForSelector('#up-file');
    const courses = await page.$$eval('.modal [name="course_id"] option', (o) => o.map((x) => x.textContent));
    assert(!courses.some((c) => c.includes('JEE Main')), `teacher course list: ${courses.join(', ')}`);
    await (await page.$('#up-file')).uploadFile(path.join(FIXTURES, 'sample-notes.pdf'));
    S.tMaterial = `QA Teacher Notes ${stamp}`;
    await fill(page, 'title', S.tMaterial);
    await fill(page, 'course_id', batch.course_title);
    await fill(page, 'is_downloadable', false);
    await tap(page, '.modal [data-submit]');
    await waitModalClosed(page, { timeout: 20000 });
    await waitToast(page, 'File uploaded');
    await waitText(page, '#list', S.tMaterial);
    includes(await textOf(page, '#list'), 'view only for students');
    const href = await page.evaluate((t) => [...document.querySelectorAll('#list tr')].find((r) => r.textContent.includes(t)).querySelector('.cell-title a').getAttribute('href'), S.tMaterial);
    const f = await pageFetch(page, href);
    eq(f.status, 200); eq(f.head, '%PDF-');
    ok();
  });

  // Questions: index of the correct option for each, used later by the student spec.
  const QUESTIONS = [
    { q: 'What is the SI unit of force?', opts: ['Joule', 'Newton', 'Watt', 'Pascal'], correct: 1, exp: 'Force is measured in newtons (N = kg·m/s²).' },
    { q: 'Which gas do plants absorb for photosynthesis?', opts: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Helium'], correct: 2, exp: 'Plants take in CO₂ and release O₂.' },
    { q: 'What is 12 × 12?', opts: ['124', '144'], correct: 1, exp: '12 × 12 = 144.' },
  ];
  S.testQuestions = QUESTIONS;

  await suite.test('tests: create, add 3 questions (validation), publish', async () => {
    await ctx.goto(page, '/portal/teacher/tests.html');
    await settled(page);
    S.testTitle = `QA Chapter Test ${stamp}`;
    await tap(page, '[data-action="create"]');
    await fill(page, 'title', S.testTitle);
    await fill(page, 'course_id', batch.course_title);
    await sleep(500);
    await fill(page, 'batch_id', batch.name);
    await fill(page, 'type', 'chapter');
    await fill(page, 'duration_min', '15');
    await fill(page, 'negative_marks', '1');
    await fill(page, 'answers_visibility', 'immediately'); // student spec reviews answers right after submitting
    await fill(page, 'instructions', 'Answer all questions. +4 / −1.');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), submitModal(page)]);
    assert(page.url().includes('/portal/teacher/test-edit.html?id='), `redirected to editor: ${page.url()}`);
    S.testId = Number(new URL(page.url()).searchParams.get('id'));
    await waitText(page, 'h1', S.testTitle);
    // publish disabled with 0 questions
    assert(await page.$eval('[data-action="publish"]', (b) => b.disabled), 'publish disabled without questions');
    for (const [i, q] of QUESTIONS.entries()) {
      await tap(page, '[data-action="add"]');
      await page.waitForSelector('.modal [name="question"]');
      await page.type('.modal [name="question"]', q.q);
      // trim the default 4 options to the needed count
      let n = await page.$$eval('.modal [data-opt]', (els) => els.length);
      while (n > q.opts.length) { await tap(page, `.modal [data-del-opt="${n - 1}"]`); n--; }
      if (i === 0) {
        // validation: empty options rejected
        await submitModal(page);
        await waitText(page, '.modal .field__error', 'option');
      }
      for (const [k, o] of q.opts.entries()) {
        await page.$eval(`.modal [data-opt="${k}"]`, (el) => { el.value = ''; });
        await page.type(`.modal [data-opt="${k}"]`, o);
      }
      await tap(page, `.modal input[name="correct"][value="${q.correct}"]`);
      await page.type('.modal [name="explanation"]', q.exp);
      await submitModal(page);
      await waitModalClosed(page);
      await waitToast(page, 'Question added');
      await settled(page);
    }
    const qt = await textOf(page, '#main');
    for (const q of QUESTIONS) includes(qt, q.q);
    await tap(page, '[data-action="publish"]');
    await confirmModal(page);
    await waitToast(page, 'Test published');
    await settled(page);
    eq(await page.$('[data-action="add"]'), null, 'no editing after publish');
    const t = (await tApi.get(`/tests/${S.testId}`)).data;
    eq(t.status, 'published'); eq(t.questions.length, 3);
    QUESTIONS.forEach((q, i) => eq(t.questions[i].correct_index, q.correct, `q${i + 1} correct index`));
    ok();
  });

  await suite.test('doubts: answer an open doubt', async () => {
    await ctx.goto(page, '/portal/teacher/doubts.html');
    await settled(page);
    const form = await page.$('form[data-answer]');
    assert(form, 'an open doubt exists');
    const id = await form.evaluate((f) => f.dataset.answer);
    await tap(page, `form[data-answer="${id}"] [type="submit"]`);
    await page.waitForSelector(`form[data-answer="${id}"] [aria-invalid="true"]`);
    await page.type(`form[data-answer="${id}"] [name="answer"]`, 'Use the mole ratio: divide moles by the coefficient; the smallest value is limiting.');
    await tap(page, `form[data-answer="${id}"] [type="submit"]`);
    await waitToast(page, 'Answer posted');
    await tap(page, '[data-tab="answered"]');
    await settled(page);
    await waitText(page, '#list', 'smallest value is limiting');
    ok();
  });

  await suite.test('results view of a test with attempts', async () => {
    await ctx.goto(page, '/portal/teacher/tests.html');
    await settled(page);
    const tests = (await tApi.get('/tests?limit=100')).data.filter((t) => Number(t.attempt_count) > 0);
    assert(tests.length, 'teacher has a test with attempts (seed)');
    await clickInRow(page, tests[0].title, '[data-action="results"]');
    await page.waitForSelector('#res .stats');
    const t = await textOf(page, '#res');
    includes(t, 'Attempts'); includes(t, 'Highest');
    assert(/\d+ \/ \d+/.test(t), 'score column shows x / max');
    await page.keyboard.press('Escape');
    await waitModalClosed(page);
    ok();
  });

  await suite.test('announcement to own batch only', async () => {
    await ctx.goto(page, '/portal/teacher/announcements.html');
    await page.waitForSelector('#an-form');
    const opts = await page.$$eval('#an-form [name="batch_id"] option', (o) => o.map((x) => x.textContent));
    assert(!opts.some((o) => o.includes('JEE 2027')), 'only own batches');
    S.teacherAnnouncement = `QA Teacher Note ${stamp}`;
    await fill(page, 'batch_id', batch.name, '#an-form');
    await fill(page, 'title', S.teacherAnnouncement, '#an-form');
    await fill(page, 'body', 'Bring your lab notebook tomorrow.', '#an-form');
    await tap(page, '#an-form [type="submit"]');
    await waitToast(page, 'Announcement sent to');
    ok();
  });

  await page.closeAll();
}
