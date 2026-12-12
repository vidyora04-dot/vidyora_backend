// §39 Course builder end to end: an admin builds a course in the portal (modules + lessons of every type through the
// lesson dialog and pickers), reorders with the keyboard-accessible buttons, publishes; a student enrolled in a batch of
// the course learns in the player (mark complete, next, progress %); staff see the progress view + CSV; the website
// shows the curriculum outline with a playable free preview and JSON-LD syllabus sections.
import { assert, eq, includes, noErrors, waitText, textOf, sleep, tap, settled, fill, submitModal, waitModalClosed, EXPECTED_HTTP } from '../lib/harness.js';

const STAMP = Date.now().toString(36);
const TITLE = `Organic Chemistry Sprint ${STAMP}`;
const STUDENT = { name: 'Meera Pillai', email: `meera.${STAMP}@example.in`, phone: '+91 98450 11223', password: 'Learner2027a' };

/** Open the lesson dialog of a module, fill the common fields and the per-type content, save. */
async function addLesson(page, moduleId, { title, type, status = 'published', preview = false, duration, fillContent }) {
  await tap(page, `[data-module-id="${moduleId}"] [data-action="add-lesson"]`);
  await page.waitForSelector('#cb-lesson-dialog');
  await fill(page, 'title', title);
  await fill(page, 'type', type);
  await fill(page, 'status', status);
  if (duration != null) await fill(page, 'duration_min', duration);
  if (preview) await fill(page, 'is_preview', true);
  if (fillContent) await fillContent();
  await submitModal(page);
  await waitModalClosed(page, { timeout: 15000 });
  await waitText(page, `[data-module-id="${moduleId}"]`, title);
}

/** Pick the item titled `label` in the open picker (search box + option buttons). */
async function pick(page, label) {
  await page.waitForSelector('.modal [data-pick-id]', { timeout: 10000 });
  await page.waitForFunction((l) => [...document.querySelectorAll('.modal [data-pick-id]')].some((b) => b.textContent.includes(l)), {}, label);
  await page.evaluate((l) => [...document.querySelectorAll('.modal [data-pick-id]')].find((b) => b.textContent.includes(l)).click(), label);
}

export default async function coursebuilder(suite, ctx) {
  suite.area('Course builder (§39)');
  const admin = await ctx.ApiClient.as('admin@vidyora.local');
  let course; let batch; let modA; let modB;

  await suite.test('admin: create a draft course from the builder list', async () => {
    const page = await ctx.session('admin');
    await ctx.goto(page, '/portal/admin/course-builder');
    await settled(page);
    await tap(page, '#cb-new-course');
    await fill(page, 'title', TITLE);
    await fill(page, 'category_id', 'Competitive');
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), submitModal(page)]);
    assert(/\/portal\/admin\/course-builder\?id=\d+$/.test(page.url()), page.url());
    course = (await admin.get(`/courses/${new URL(page.url()).searchParams.get('id')}`)).data;
    eq(course.status, 'draft');
    await page.waitForSelector('#cb-add-module');
    includes(await textOf(page, '#cb-issues, #main'), 'module');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();

    // course-bound items for the pickers (+ a batch of this course with a fresh student)
    const t = await admin.post('/tests', { course_id: course.id, title: `Alcohols quiz ${STAMP}`, type: 'chapter', duration_min: 10 });
    eq(t.status, 201, 'test');
    eq((await admin.post(`/tests/${t.data.id}/questions`, { question: 'Lucas test distinguishes?', options: ['Alcohols', 'Alkanes'], correct_index: 0 })).status, 201);
    eq((await admin.post(`/tests/${t.data.id}/publish`)).status, 200);
    eq((await admin.post('/assignments', { course_id: course.id, title: `Mechanisms worksheet ${STAMP}`, due_at: new Date(Date.now() + 3 * 864e5).toISOString() })).status, 201);
    eq((await admin.post('/materials', { course_id: course.id, title: `Reaction chart ${STAMP}`, type: 'link', url: 'https://example.org/reactions' })).status, 201);
    batch = (await admin.post('/batches', { course_id: course.id, name: `Organic sprint ${STAMP}`, max_students: 6, status: 'active' })).data;
    assert(batch?.id, 'batch');
    eq((await admin.post('/classes', { batch_id: batch.id, title: `Live revision ${STAMP}`, starts_at: new Date(Date.now() + 864e5).toISOString(), duration_min: 60 })).status, 201);
    const u = await admin.post('/users', { ...STUDENT, role: 'student' });
    eq(u.status, 201, JSON.stringify(u.body));
    eq((await admin.post(`/batches/${batch.id}/enrollments`, { student_id: u.data.id })).status, 201);
  });

  await suite.test('admin: modules + lessons of every type, reorder with Move buttons, publish', async () => {
    const page = await ctx.session('admin');
    await ctx.goto(page, `/portal/admin/course-builder?id=${course.id}`);
    await page.waitForSelector('#cb-add-module');
    for (const name of ['Alcohols & ethers', 'Getting started']) {
      await tap(page, '#cb-add-module');
      await fill(page, 'title', name);
      await submitModal(page);
      await waitModalClosed(page);
      await waitText(page, '#main', name);
    }
    let cur = (await admin.get(`/courses/${course.id}/curriculum`)).data;
    [modA, modB] = cur.modules;
    eq(modB.title, 'Getting started');

    // publish is refused while nothing is published (server issues shown)
    await tap(page, '#cb-publish');
    await page.waitForSelector('#cb-publish-error:not([hidden])');

    await addLesson(page, modB.id, { title: 'Welcome', type: 'text', preview: true, duration: 5,
      fillContent: async () => { await page.waitForSelector('#cb-body'); await page.type('#cb-body', '# Welcome\n**Bold** start <script>alert(1)</script>'); } });
    await addLesson(page, modB.id, { title: 'Orientation video', type: 'video', preview: true, duration: 3,
      fillContent: async () => {
        await tap(page, '.modal [name="video_source"][value="youtube"]');
        await fill(page, 'youtube_url', 'https://youtu.be/M7lc1UVf-VE');
      } });
    await addLesson(page, modA.id, { title: 'Reaction chart', type: 'notes', duration: 10, fillContent: () => pick(page, `Reaction chart ${STAMP}`) });
    await addLesson(page, modA.id, { title: 'Chapter quiz', type: 'test', duration: 10, fillContent: () => pick(page, `Alcohols quiz ${STAMP}`) });
    await addLesson(page, modA.id, { title: 'Worksheet', type: 'assignment', fillContent: () => pick(page, `Mechanisms worksheet ${STAMP}`) });
    await addLesson(page, modA.id, { title: 'Live revision class', type: 'live_class', fillContent: () => pick(page, `Live revision ${STAMP}`) });
    await addLesson(page, modA.id, { title: 'Draft notes', type: 'text', status: 'draft',
      fillContent: async () => { await page.waitForSelector('#cb-body'); await page.type('#cb-body', 'later'); } });

    cur = (await admin.get(`/courses/${course.id}/curriculum`)).data;
    eq(cur.totals.lessons, 7, 'lessons created');
    eq(cur.totals.published_lessons, 6);
    const types = new Set(cur.modules.flatMap((m) => m.lessons.map((l) => l.type)));
    for (const t of ['text', 'video', 'notes', 'test', 'assignment', 'live_class']) assert(types.has(t), `type ${t}`);
    assert(cur.modules.flatMap((m) => m.lessons).every((l) => l.status === 'draft' || l.complete), 'published lessons have content');
    const welcome = cur.modules[1].lessons[0];
    assert(!welcome.body_html.includes('<script'), 'markdown sanitised');

    // keyboard-accessible reorder: move "Getting started" up (first)
    await tap(page, `[data-module-id="${modB.id}"] .cb-module__head [data-move="up"], [data-move="up"][data-kind="module"][data-id="${modB.id}"]`);
    await page.waitForFunction((id) => document.querySelector('[data-module-id]')?.getAttribute('data-module-id') === String(id), {}, modB.id);
    cur = (await admin.get(`/courses/${course.id}/curriculum`)).data;
    eq(cur.modules[0].id, modB.id, 'module moved up');
    // move the orientation video above the welcome text
    const video = cur.modules[0].lessons.find((l) => l.type === 'video');
    await tap(page, `[data-move="up"][data-kind="lesson"][data-id="${video.id}"]`);
    await page.waitForFunction(async (cid, vid) => {
      const r = await fetch(`/api/v1/courses/${cid}/curriculum`).then((x) => x.json());
      return r.data.modules[0].lessons[0].id === vid;
    }, { timeout: 10000 }, course.id, video.id);

    await tap(page, '#cb-publish');
    await page.waitForFunction(async (cid) => (await fetch(`/api/v1/courses/${cid}/curriculum`).then((x) => x.json())).data.course.status === 'published', {}, course.id);
    // preview as student
    const href = await page.$eval('#cb-preview', (a) => a.getAttribute('href'));
    includes(href, `/portal/learn?course=${course.id}`);
    assert(!href.includes('.html'), 'clean link');
    await ctx.goto(page, href);
    await page.waitForSelector('#learn-preview-banner');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('student: My courses → Continue learning → complete lessons, progress %, next', async () => {
    const page = await ctx.newPage();
    await ctx.login(page, STUDENT.email, STUDENT.password);
    await ctx.goto(page, '/portal/student/courses');
    await page.waitForSelector(`[data-continue-course="${course.id}"]`);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), tap(page, `[data-continue-course="${course.id}"]`)]);
    assert(page.url().includes(`/portal/learn?course=${course.id}`), page.url());
    await page.waitForSelector('#learn-outline a[data-lesson-id]');
    const outline = await textOf(page, '#learn-sidebar');
    assert(!outline.includes('Draft notes'), 'draft lesson hidden from students');
    eq(await page.$eval('#learn-progress', (e) => e.getAttribute('aria-valuenow')), '0');

    // open the text lesson, mark complete → % updates
    const welcomeId = await page.evaluate(() => [...document.querySelectorAll('#learn-outline a[data-lesson-id]')].find((a) => a.textContent.includes('Welcome')).dataset.lessonId);
    await tap(page, `#learn-outline a[data-lesson-id="${welcomeId}"]`);
    await waitText(page, '#learn-viewer', 'Welcome');
    await page.waitForSelector('#learn-text strong');
    eq(await page.$$eval('#learn-viewer script', (s) => s.length), 0, 'no script injected');
    await tap(page, '#learn-complete');
    await page.waitForSelector('#learn-complete[data-completed="true"]');
    await page.waitForFunction(() => Number(document.querySelector('#learn-progress').getAttribute('aria-valuenow')) > 0);
    await page.waitForSelector(`#learn-outline a[data-lesson-id="${welcomeId}"][data-status="completed"]`);

    // Next → the following lesson opens; the URL follows
    await tap(page, '#learn-next');
    await page.waitForFunction((id) => !location.search.includes(`lesson=${id}`) && location.search.includes('lesson='), {}, welcomeId);
    const next = new URL(page.url()).searchParams.get('lesson');
    await tap(page, '#learn-complete');
    await page.waitForSelector('#learn-complete[data-completed="true"]');
    const p = (await (await ctx.ApiClient.as(STUDENT.email, STUDENT.password)).get('/student/learning')).data.find((c) => c.course_id === course.id);
    eq(p.progress.completed, 2, `completed lessons (next=${next})`);
    eq(p.progress.percent, Math.round(200 / p.progress.total));
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('staff: course progress view per batch (no emails) + CSV', async () => {
    const page = await ctx.session('admin');
    await ctx.goto(page, `/portal/admin/course-progress?batch=${batch.id}`);
    await waitText(page, '#cp-table', STUDENT.name);
    const t = await textOf(page, '#cp-table');
    assert(!t.includes(STUDENT.email), 'no email in the progress table');
    includes(t, '%');
    const href = await page.$eval('#cp-export', (a) => a.getAttribute('href'));
    includes(href, `/api/v1/exports/curriculum-progress.csv?batch_id=${batch.id}`);
    const csv = await page.evaluate(async (u) => { const r = await fetch(u); return { status: r.status, text: await r.text() }; }, href);
    eq(csv.status, 200);
    includes(csv.text, STUDENT.name);
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('website: course page shows the outline, a playable free preview and JSON-LD syllabus', async () => {
    const page = await ctx.newPage();
    await ctx.goto(page, `/course/${encodeURIComponent(course.slug)}`);
    // §40: the outline is server-rendered; data-ready marks the interactive version (preview buttons) from curriculum.js.
    await page.waitForSelector('#course-curriculum[data-ready]:not([hidden]) [data-module]');
    await page.$$eval('details[data-module]', (ds) => ds.forEach((d) => { d.open = true; })); // modules 2+ start collapsed
    const outline = await textOf(page, '#course-curriculum');
    includes(outline, 'Getting started');
    includes(outline, 'Alcohols & ethers');
    includes(outline, 'Chapter quiz');
    assert(!outline.includes('Draft notes'), 'draft lesson not on the website');
    // free preview of the text lesson opens in the dialog (sanitised)
    const btn = await page.evaluate(() => [...document.querySelectorAll('[data-preview-lesson]')].find((b) => b.closest('[data-lesson]')?.textContent.includes('Welcome'))?.getAttribute('data-preview-lesson'));
    assert(btn, 'preview button for the welcome lesson');
    await tap(page, `[data-preview-lesson="${btn}"]`);
    await page.waitForFunction(() => document.querySelector('#preview-dialog')?.open && document.querySelector('#preview-dialog [data-preview-body] strong'));
    eq(await page.$$eval('#preview-dialog script', (s) => s.length), 0);
    // non-preview lessons have no preview button; no third-party iframe before a click
    eq(await page.$$eval('iframe', (f) => f.length), 0, 'no YouTube iframe until clicked');
    const ld = await page.$eval('#course-jsonld', (s) => JSON.parse(s.textContent));
    const courseLd = [ld].flat().find((x) => x['@type'] === 'Course') || ld;
    assert(Array.isArray(courseLd.syllabusSections) && courseLd.syllabusSections.length === 2, JSON.stringify(courseLd).slice(0, 300));
    eq(courseLd.syllabusSections[0]['@type'], 'Syllabus');
    assert(!(await page.$$eval('a[href]', (as) => as.map((a) => a.getAttribute('href')))).some((h) => /\.html(\?|#|$)/.test(h)), 'clean links');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
  });

  await suite.test('teacher: builder lists only taught courses; unpublish hides the course from the website', async () => {
    const page = await ctx.session('teacher');
    await ctx.goto(page, '/portal/teacher/course-builder');
    await settled(page);
    const t = await textOf(page, '#main');
    includes(t, 'NEET Complete');
    assert(!t.includes(TITLE), 'teacher does not teach the new course');
    await ctx.goto(page, `/portal/teacher/course-builder?id=${course.id}`);
    await page.waitForSelector('#cb-denied');
    noErrors(page, [EXPECTED_HTTP]);
    await page.closeAll();
    eq((await admin.post(`/courses/${course.id}/unpublish`)).status, 200);
    const pub = await fetch(ctx.url(`/api/v1/public/courses/${course.slug}/curriculum`));
    eq(pub.status, 404);
    eq((await fetch(ctx.url(`/course/${course.slug}`))).status, 404, 'unpublished course page → 404');
    assert(!(await (await fetch(ctx.url('/sitemap.xml'))).text()).includes(`/course/${course.slug}<`), 'unpublished course left the sitemap');
    await sleep(10);
  });
}
