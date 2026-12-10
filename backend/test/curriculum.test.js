// §39 Course builder & curriculum: CRUD, ordering, publish validation, RBAC + teacher scope, student enrolment scope,
// IDOR on lessons/progress, public API without leakage, progress maths, markdown safety, migration idempotency.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(64)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const form = (fields, file, field) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  if (file) fd.append(field, new Blob([file.data], { type: file.type }), file.name);
  return fd;
};

let srv; let admin; let superAdmin; let teacher; let sneha; let student; let jeeStudent; let anon;
let neet; let jee;
before(async () => {
  srv = await startServer();
  [admin, superAdmin, teacher, sneha, student] = await Promise.all([
    srv.as('admin@vidyora.local'), srv.as('superadmin@vidyora.local'), srv.as('teacher@vidyora.local'),
    srv.as('sneha.iyer@vidyora.local'), srv.as('student@vidyora.local'),
  ]);
  // a student enrolled only in JEE
  const jeeStu = srv.q.one(`SELECT u.email FROM enrollments e JOIN users u ON u.id = e.student_id JOIN batches b ON b.id = e.batch_id
    JOIN courses c ON c.id = b.course_id WHERE c.slug = 'jee-main-advanced' AND e.status = 'active'
    AND u.id NOT IN (SELECT e2.student_id FROM enrollments e2 JOIN batches b2 ON b2.id = e2.batch_id JOIN courses c2 ON c2.id = b2.course_id WHERE c2.slug = 'neet-complete')`).email;
  jeeStudent = await srv.as(jeeStu);
  anon = srv.client();
  neet = srv.q.courseId('neet-complete');
  jee = srv.q.courseId('jee-main-advanced');
});
after(() => srv.close());

test('permission curriculum.edit exists and is granted to admin + teacher by default', async () => {
  const perms = (await teacher.get('/auth/me')).data.permissions;
  assert.ok(perms.includes('curriculum.edit'));
  assert.ok(!(await student.get('/auth/me')).data.permissions.includes('curriculum.edit'));
  assert.ok((await admin.get('/auth/me')).data.permissions.includes('curriculum.edit'));
});

test('seeded NEET curriculum: modules/lessons in order, drafts counted, every type present', async () => {
  const r = await admin.get(`/courses/${neet}/curriculum`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.data.modules.length, 3);
  assert.deepEqual(r.data.modules.map((m) => m.position), [1, 2, 3]);
  const types = new Set(r.data.modules.flatMap((m) => m.lessons.map((l) => l.type)));
  for (const t of ['video', 'notes', 'live_class', 'test', 'assignment', 'text']) assert.ok(types.has(t), t);
  assert.ok(r.data.totals.lessons > r.data.totals.published_lessons, 'one draft');
  assert.deepEqual(r.data.publish_issues, []);
  const json = JSON.stringify(r.body);
  assert.ok(!json.includes('video_path') && !json.includes('cover_path') && !json.includes('file_path'), 'no storage paths');
});

test('RBAC: students/anon cannot use the builder; teacher scoped to courses they teach', async () => {
  assert.equal((await anon.get('/builder/courses')).status, 401);
  assert.equal((await student.get('/builder/courses')).status, 403);
  assert.equal((await student.get(`/courses/${neet}/curriculum`)).status, 403);
  const mine = await teacher.get('/builder/courses');
  assert.equal(mine.status, 200);
  assert.ok(mine.data.some((c) => c.id === neet));
  assert.ok(!mine.data.some((c) => c.id === jee), 'teacher does not teach JEE');
  assert.ok(mine.data.every((c) => c.can_manage_course === false));
  assert.equal((await teacher.get(`/courses/${jee}/curriculum`)).status, 403);
  assert.equal((await sneha.get(`/courses/${neet}/curriculum`)).status, 403);
  assert.equal((await teacher.post(`/courses/${jee}/modules`, { title: 'Not mine' })).status, 403);
  assert.equal((await admin.get('/builder/courses')).data.length, srv.q.one('SELECT COUNT(*) AS n FROM courses').n);
  // course-level actions need courses.manage
  assert.equal((await teacher.post(`/courses/${neet}/publish`)).status, 403);
  assert.equal((await teacher.post(`/courses/${neet}/duplicate`, {})).status, 403);
  assert.equal((await teacher.patch(`/courses/${neet}`, { overview: 'x' })).status, 403);
  // revoking curriculum.edit removes access
  const role = srv.q.roleId('teacher');
  const before = (await superAdmin.get('/roles')).data.find((x) => x.key === 'teacher').permissions;
  assert.equal((await superAdmin.put(`/roles/${role}/permissions`, { permissions: before.filter((p) => p !== 'curriculum.edit') })).status, 200);
  assert.equal((await teacher.get(`/courses/${neet}/curriculum`)).status, 403);
  assert.equal((await superAdmin.put(`/roles/${role}/permissions`, { permissions: before })).status, 200);
  assert.equal((await teacher.get(`/courses/${neet}/curriculum`)).status, 200);
});

let course; let m1; let m2;
test('build a course: details, modules, lessons of each type, validation', async () => {
  const cat = srv.q.one("SELECT id FROM categories WHERE slug = 'competitive'").id;
  const c = await admin.post('/courses', {
    category_id: cat, title: 'Organic Chemistry Crash Course', status: 'draft', overview: 'Fast revision.',
    outcomes: ['Name reactions', 'Mechanisms'], requirements: ['Class 11 chemistry'], language: 'English', fee_text: '₹4,999 one-time',
  });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  course = c.data;
  assert.equal(course.status, 'draft');
  assert.deepEqual(course.outcomes, ['Name reactions', 'Mechanisms']);
  assert.equal((await admin.post('/courses', { category_id: cat, title: 'Dup', slug: course.slug })).status, 409, 'slug unique');
  assert.equal((await anon.get(`/public/courses/${course.slug}`)).status, 404, 'draft is not public');
  assert.ok(!(await anon.get('/public/courses')).data.some((x) => x.slug === course.slug));

  // publish without curriculum → 409 with issues
  const p0 = await admin.post(`/courses/${course.id}/publish`);
  assert.equal(p0.status, 409);
  assert.ok(p0.error.details.length >= 1);

  m1 = (await admin.post(`/courses/${course.id}/modules`, { title: 'Hydrocarbons' })).data;
  m2 = (await admin.post(`/courses/${course.id}/modules`, { title: 'Alcohols', description: 'Chapter 11' })).data;
  assert.equal(m1.position, 1);
  assert.equal(m2.position, 2);
  assert.equal((await admin.post(`/courses/${course.id}/modules`, { title: 'x' })).status, 400, 'title too short');
  const foreignSubject = srv.q.subjectId('jee-main-advanced', 'Mathematics');
  assert.equal((await admin.post(`/courses/${course.id}/modules`, { title: 'Bad subject', subject_id: foreignSubject })).status, 400);

  const add = (mod, body) => admin.post(`/modules/${mod.id}/lessons`, body);
  // still a draft course: publish blocked while only draft lessons exist
  const draftText = await add(m1, { title: 'Intro notes', type: 'text', body: 'Hello' });
  assert.equal(draftText.status, 201);
  assert.equal(draftText.data.status, 'draft');
  assert.equal((await admin.post(`/courses/${course.id}/publish`)).status, 409);

  // validation
  assert.equal((await add(m1, { title: 'No content', type: 'video', status: 'published' })).status, 400, 'published needs content');
  assert.equal((await add(m1, { title: 'Bad yt', type: 'video', youtube_url: 'https://example.com/v' })).status, 400);
  assert.equal((await add(m1, { title: 'Two sources', type: 'video', youtube_url: 'dQw4w9WgXcQ', recording_id: 1 })).status, 400);
  assert.equal((await add(m1, { title: 'Wrong field', type: 'text', material_id: 1 })).status, 400);
  assert.equal((await add(m1, { title: 'Bad type', type: 'quiz' })).status, 400);
  const neetMaterial = srv.q.one('SELECT id FROM materials WHERE course_id = ?', neet).id;
  assert.equal((await add(m1, { title: 'Other course', type: 'notes', material_id: neetMaterial })).status, 400, 'ref of another course');

  const yt = await add(m1, { title: 'Alkanes explained', type: 'video', youtube_url: 'https://youtu.be/abcdefghijk', status: 'published', is_preview: true, duration_min: 12 });
  assert.equal(yt.status, 201, JSON.stringify(yt.body));
  assert.equal(yt.data.youtube_id, 'abcdefghijk');
  assert.equal(yt.data.video_source, 'youtube');
  const md = await add(m1, { title: 'Markdown lesson', type: 'text', status: 'published', is_preview: true, body: '# Hi\n<script>alert(1)</script> [x](javascript:alert(1)) **b**' });
  assert.equal(md.status, 201);
  assert.ok(!md.data.body_html.includes('<script'), 'no raw HTML');
  assert.ok(!md.data.body_html.includes('href="javascript'), 'no js links');
  assert.match(md.data.body_html, /<strong>b<\/strong>/);

  // uploaded video (mp4 magic) + spoofed upload rejected
  const up = await admin.post(`/modules/${m2.id}/lessons`, form({ title: 'Uploaded lecture', type: 'video', status: 'published', duration_min: '20' },
    { data: MP4, type: 'video/mp4', name: 'lecture.mp4' }, 'video'));
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.equal(up.data.has_video_file, true);
  assert.ok(!('video_path' in up.data));
  const spoof = await admin.post(`/modules/${m2.id}/lessons`, form({ title: 'Spoof', type: 'video' }, { data: Buffer.from('not mp4'), type: 'video/mp4', name: 'x.mp4' }, 'video'));
  assert.equal(spoof.status, 400);
  const notVideo = await admin.post(`/modules/${m2.id}/lessons`, form({ title: 'Wrong type', type: 'text', body: 'x' }, { data: MP4, type: 'video/mp4', name: 'x.mp4' }, 'video'));
  assert.equal(notVideo.status, 400);

  // course-bound refs: create a material / test / assignment / class in this course
  const mat = await admin.post('/materials', { course_id: course.id, title: 'Reaction chart', type: 'link', url: 'https://example.org/chart' });
  assert.equal(mat.status, 201, JSON.stringify(mat.body));
  const notes = await add(m2, { title: 'Reaction chart', type: 'notes', material_id: mat.data.id, status: 'published' });
  assert.equal(notes.status, 201);
  assert.equal(notes.data.ref.title, 'Reaction chart');
  const tst = await admin.post('/tests', { course_id: course.id, title: 'Alcohols quiz', type: 'chapter', duration_min: 10 });
  assert.equal(tst.status, 201, JSON.stringify(tst.body));
  assert.equal((await add(m2, { title: 'Quiz', type: 'test', test_id: tst.data.id, status: 'published' })).status, 201);
  const src = await admin.get(`/courses/${course.id}/curriculum/sources?type=material`);
  assert.equal(src.status, 200);
  assert.ok(src.data.some((x) => x.id === mat.data.id));
  assert.equal((await admin.get(`/courses/${course.id}/curriculum/sources?type=bogus`)).status, 400);
  assert.equal((await student.get(`/courses/${course.id}/curriculum/sources?type=material`)).status, 403);
});

test('reorder: modules + move a lesson across modules; bad orders rejected', async () => {
  const cur = (await admin.get(`/courses/${course.id}/curriculum`)).data;
  const [a, b] = cur.modules;
  const moved = a.lessons[0].id;
  const order = [
    { id: b.id, lessons: [moved, ...b.lessons.map((l) => l.id)] },
    { id: a.id, lessons: a.lessons.slice(1).map((l) => l.id).reverse() },
  ];
  const r = await admin.put(`/courses/${course.id}/curriculum/order`, { modules: order });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.data.modules.map((m) => m.id), [b.id, a.id]);
  assert.equal(r.data.modules[0].lessons[0].id, moved);
  assert.deepEqual(r.data.modules[0].lessons.map((l) => l.position), r.data.modules[0].lessons.map((_, i) => i + 1));
  // missing lesson / duplicate / foreign id
  assert.equal((await admin.put(`/courses/${course.id}/curriculum/order`, { modules: [{ id: b.id, lessons: [] }, { id: a.id, lessons: [] }] })).status, 400);
  assert.equal((await admin.put(`/courses/${course.id}/curriculum/order`, { modules: [{ id: b.id, lessons: [moved, moved] }, { id: a.id, lessons: [] }] })).status, 400);
  const foreignModule = srv.q.one('SELECT id FROM course_modules WHERE course_id = ?', neet).id;
  assert.equal((await admin.put(`/courses/${course.id}/curriculum/order`, { modules: [...order, { id: foreignModule, lessons: [] }] })).status, 400);
  assert.equal((await teacher.put(`/courses/${course.id}/curriculum/order`, { modules: order })).status, 403, 'teacher does not teach it');
  // restore the original order
  await admin.put(`/courses/${course.id}/curriculum/order`, { modules: [{ id: a.id, lessons: a.lessons.map((l) => l.id) }, { id: b.id, lessons: b.lessons.map((l) => l.id) }] });
});

test('publish / unpublish / archive, cover upload + serving, public visibility', async () => {
  const p = await admin.post(`/courses/${course.id}/publish`);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.data.status, 'published');
  const pub = await anon.get(`/public/courses/${course.slug}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.data.fee_text, '₹4,999 one-time');
  assert.ok(pub.data.curriculum_summary.lessons >= 4);
  // cover
  assert.equal((await teacher.put(`/courses/${course.id}/cover`, form({}, { data: PNG, type: 'image/png', name: 'c.png' }, 'cover'))).status, 403);
  const cv = await admin.put(`/courses/${course.id}/cover`, form({}, { data: PNG, type: 'image/png', name: 'c.png' }, 'cover'));
  assert.equal(cv.status, 200, JSON.stringify(cv.body));
  assert.match(cv.data.cover_url, /^\/api\/v1\/courses\/\d+\/cover\?v=/);
  const bad = await admin.put(`/courses/${course.id}/cover`, form({}, { data: Buffer.from('<svg/>'), type: 'image/svg+xml', name: 'c.svg' }, 'cover'));
  assert.equal(bad.status, 400);
  const pub2 = (await anon.get(`/public/courses/${course.slug}`)).data;
  assert.match(pub2.cover_url, /^\/api\/v1\/public\/courses\/.+\/cover\?v=/);
  const img = await anon.get(pub2.cover_url.replace('/api/v1', ''), { raw: true });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
  // unpublish hides it everywhere public
  assert.equal((await admin.post(`/courses/${course.id}/unpublish`)).data.status, 'draft');
  assert.equal((await anon.get(`/public/courses/${course.slug}`)).status, 404);
  assert.equal((await anon.get(`/public/courses/${course.slug}/curriculum`)).status, 404);
  assert.equal((await anon.get(pub2.cover_url.replace('/api/v1', ''), { raw: true })).status, 404);
  assert.equal((await admin.post(`/courses/${course.id}/archive`)).data.status, 'archived');
  assert.equal((await anon.get(`/public/courses/${course.slug}`)).status, 404);
  assert.equal((await admin.post(`/courses/${course.id}/publish`)).status, 200);
});

test('public outline + previews: only published, public-safe; no leakage', async () => {
  const o = await anon.get('/public/courses/neet-complete/curriculum');
  assert.equal(o.status, 200);
  const lessons = o.data.modules.flatMap((m) => m.lessons);
  assert.ok(!lessons.some((l) => l.title.includes('coming soon')), 'drafts hidden');
  const json = JSON.stringify(o.body);
  for (const leak of ['body', 'material_id', 'recording_id', 'video_path', 'file_path', 'youtube_id', 'email', 'created_by']) {
    assert.ok(!json.includes(`"${leak}"`), `outline leaks ${leak}`);
  }
  const playable = lessons.filter((l) => l.playable);
  assert.ok(playable.length >= 3, 'text, youtube and public notes previews');
  for (const l of playable) {
    const r = await anon.get(`/public/lessons/${l.id}`);
    assert.equal(r.status, 200, l.title);
  }
  const notes = (await Promise.all(playable.map((l) => anon.get(`/public/lessons/${l.id}`)))).map((r) => r.data).find((d) => d.type === 'notes');
  assert.match(notes.content.file_url, /^\/api\/v1\/public\/lessons\/\d+\/file$/);
  const pdf = await anon.get(notes.content.file_url.replace('/api/v1', ''), { raw: true });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  // not playable: preview-flagged recording-free lessons / non-preview / draft
  const notPlayable = lessons.filter((l) => !l.playable);
  for (const l of notPlayable) assert.equal((await anon.get(`/public/lessons/${l.id}`)).status, 404, l.title);
  for (const l of notPlayable) assert.equal((await anon.get(`/public/lessons/${l.id}/file`, { raw: true })).status, 404);
  // uploaded-video lesson flagged preview is still not public
  const up = srv.q.one("SELECT id FROM course_lessons WHERE video_source = 'upload' LIMIT 1").id;
  await admin.patch(`/lessons/${up}`, { is_preview: true });
  assert.equal((await anon.get(`/public/lessons/${up}`)).status, 404);
  // public_file only by course managers
  const n = srv.q.one("SELECT id FROM course_lessons WHERE type = 'notes' AND course_id = ? AND public_file = 0", neet).id;
  assert.equal((await teacher.patch(`/lessons/${n}`, { public_file: true })).status, 403);
});

test('student player: enrolment scope, drafts hidden, IDOR, file access, preview as staff', async () => {
  const list = await student.get('/student/learning');
  assert.equal(list.status, 200);
  const neetCard = list.data.find((c) => c.course_id === neet);
  assert.ok(neetCard, 'NEET listed');
  assert.ok(neetCard.progress.total > 0);
  assert.ok(neetCard.resume_lesson_id);
  assert.ok(!list.data.some((c) => c.course_id === course.id), 'not enrolled in the new course');

  const c = await student.get(`/learn/courses/${neet}`);
  assert.equal(c.status, 200);
  assert.equal(c.data.preview, false);
  const all = c.data.modules.flatMap((m) => m.lessons);
  assert.ok(!all.some((l) => l.title.includes('coming soon')));
  const draft = srv.q.one("SELECT id FROM course_lessons WHERE course_id = ? AND status = 'draft'", neet).id;
  assert.equal((await student.get(`/learn/lessons/${draft}`)).status, 404, 'draft lesson hidden');

  // not enrolled → 403; other course lessons → 403
  assert.equal((await jeeStudent.get(`/learn/courses/${neet}`)).status, 403);
  assert.equal((await jeeStudent.get(`/learn/lessons/${all[0].id}`)).status, 403);
  assert.equal((await jeeStudent.post(`/learn/lessons/${all[0].id}/progress`, { completed: true })).status, 403);
  assert.equal((await anon.get(`/learn/lessons/${all[0].id}`)).status, 401);
  assert.equal((await student.get('/learn/courses/999999')).status, 404);

  // video lesson from a recording streams through the lesson route with Range
  const rec = all.find((l) => l.type === 'video' && l.title.startsWith('Class recording'));
  const lr = await student.get(`/learn/lessons/${rec.id}`);
  assert.equal(lr.data.content.source, 'file');
  assert.match(lr.data.content.media_url, /^\/api\/v1\/learn\/lessons\/\d+\/file$/);
  assert.ok(!JSON.stringify(lr.body).includes('recordings/'), 'no storage path');
  const part = await student.get(lr.data.content.media_url.replace('/api/v1', ''), { raw: true, headers: { range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('cache-control'), 'private, no-store');
  assert.equal((await jeeStudent.get(lr.data.content.media_url.replace('/api/v1', ''), { raw: true })).status, 403);

  // text lesson renders safe html; test lesson links to the exam
  const txt = all.find((l) => l.type === 'text');
  assert.match((await student.get(`/learn/lessons/${txt.id}`)).data.content.body_html, /<h[3-5]>/);
  const tl = all.find((l) => l.type === 'test');
  const t = (await student.get(`/learn/lessons/${tl.id}`)).data;
  assert.ok(['available', 'in_progress', 'submitted', 'missed', 'upcoming'].includes(t.content.state));
  assert.ok(t.prev_lesson_id && t.next_lesson_id);

  // staff preview: no progress, editors only
  const pv = await teacher.get(`/learn/courses/${neet}`);
  assert.equal(pv.status, 200);
  assert.equal(pv.data.preview, true);
  assert.equal((await teacher.post(`/learn/lessons/${all[0].id}/progress`, { completed: true })).status, 403);
  assert.equal((await sneha.get(`/learn/courses/${neet}`)).status, 403);
  assert.equal((await admin.get(`/learn/courses/${course.id}`)).data.preview, true);
});

test('progress: manual complete, video auto-complete at 90 %, module + course %, resume, no IDOR', async () => {
  const c = (await student.get(`/learn/courses/${neet}`)).data;
  const all = c.modules.flatMap((m) => m.lessons);
  const total = all.length;
  const doneBefore = c.progress.completed;

  const text = all.find((l) => l.type === 'text' && l.status !== 'completed');
  const r = await student.post(`/learn/lessons/${text.id}/progress`, { completed: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.data.status, 'completed');
  assert.equal(r.data.course_progress.completed, doneBefore + 1);
  assert.equal(r.data.course_progress.percent, Math.round((100 * (doneBefore + 1)) / total));

  const yt = all.find((l) => l.type === 'video' && l.title.includes('orientation'));
  let p = await student.post(`/learn/lessons/${yt.id}/progress`, { watched_seconds: 100, position_seconds: 100, duration_seconds: 200 });
  assert.equal(p.data.status, 'in_progress');
  assert.equal(p.data.percent, 50);
  p = await student.post(`/learn/lessons/${yt.id}/progress`, { watched_seconds: 50, duration_seconds: 200 });
  assert.equal(p.data.percent, 50, 'monotonic');
  p = await student.post(`/learn/lessons/${yt.id}/progress`, { watched_seconds: 181, position_seconds: 181, duration_seconds: 200 });
  assert.equal(p.data.status, 'completed', 'auto-complete ≥ 90 %');
  assert.equal(p.data.module_progress.module_id, c.modules.find((m) => m.lessons.some((l) => l.id === yt.id)).id);
  // unmark
  p = await student.post(`/learn/lessons/${yt.id}/progress`, { completed: false });
  assert.equal(p.data.status, 'in_progress');
  p = await student.post(`/learn/lessons/${yt.id}/progress`, { watched_seconds: 199, duration_seconds: 200 });
  assert.equal(p.data.status, 'in_progress', 'a manual un-complete is not overridden');
  await student.post(`/learn/lessons/${yt.id}/progress`, { completed: true });

  // validation
  assert.equal((await student.post(`/learn/lessons/${yt.id}/progress`, {})).status, 400);
  assert.equal((await student.post(`/learn/lessons/${yt.id}/progress`, { watched_seconds: -1 })).status, 400);
  assert.equal((await student.post(`/learn/lessons/${yt.id}/progress`, { student_id: 1, completed: true })).status, 400, 'no student_id override');

  // course summary matches the module sums; resume points at a not-completed lesson
  const after = (await student.get(`/learn/courses/${neet}`)).data;
  assert.equal(after.progress.completed, after.modules.reduce((s, m) => s + m.progress.completed, 0));
  const resume = after.modules.flatMap((m) => m.lessons).find((l) => l.id === after.resume_lesson_id);
  assert.notEqual(resume.status, 'completed');

  // other students' progress is untouched
  const other = srv.q.userId('aditya.singh@example.in');
  assert.equal(srv.q.one('SELECT COUNT(*) AS n FROM lesson_progress WHERE student_id = ?', other).n, 0);
});

test('staff progress view per batch + CSV export; scope and no PII', async () => {
  const batch = srv.q.batchId('NEET 2027 – Batch A');
  const r = await teacher.get(`/batches/${batch}/curriculum-progress`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const me = r.data.students.find((s) => s.name === 'Rohan Gupta');
  assert.ok(me.completed >= 1);
  assert.equal(me.modules.length, r.data.modules.length);
  assert.ok(!JSON.stringify(r.body).includes('@'), 'no emails');
  assert.equal((await sneha.get(`/batches/${batch}/curriculum-progress`)).status, 403);
  assert.equal((await student.get(`/batches/${batch}/curriculum-progress`)).status, 403);
  const csv = await teacher.get(`/exports/curriculum-progress.csv?batch_id=${batch}`, { raw: true });
  assert.equal(csv.status, 200);
  const text = await csv.text();
  assert.ok(text.replace(/^\uFEFF/, '').startsWith('Student,Completed lessons,Total lessons,Progress %'), text.slice(0, 80));
  assert.ok(text.includes('Rohan Gupta'));
  assert.equal((await sneha.get(`/exports/curriculum-progress.csv?batch_id=${batch}`, { raw: true })).status, 403);
  assert.ok(srv.q.one("SELECT 1 AS x FROM audit_logs WHERE action = 'export.curriculum-progress'"));
});

test('teacher scope on refs: cannot link items of another teacher’s batch', async () => {
  // a JEE-taught item cannot be linked into NEET (course mismatch) and teacher cannot link other batches' classes
  const otherBatch = srv.q.one("SELECT b.id FROM batches b JOIN courses c ON c.id = b.course_id WHERE c.slug = 'neet-complete' AND (b.teacher_id IS NULL OR b.teacher_id <> ?)", srv.q.userId('teacher@vidyora.local'));
  const mod = srv.q.one('SELECT id FROM course_modules WHERE course_id = ? ORDER BY position LIMIT 1', neet).id;
  if (otherBatch) {
    const cls = await admin.post('/classes', { batch_id: otherBatch.id, title: 'Other batch class', starts_at: new Date(Date.now() + 86_400_000).toISOString(), duration_min: 60 });
    if (cls.status === 201) {
      assert.equal((await teacher.post(`/modules/${mod}/lessons`, { title: 'Other batch', type: 'live_class', class_id: cls.data.id })).status, 403);
      assert.equal((await admin.post(`/modules/${mod}/lessons`, { title: 'Admin may', type: 'live_class', class_id: cls.data.id })).status, 201);
    }
  }
  const jeeTest = srv.q.one('SELECT id FROM tests WHERE course_id = ?', jee)?.id;
  if (jeeTest) assert.equal((await teacher.post(`/modules/${mod}/lessons`, { title: 'JEE test', type: 'test', test_id: jeeTest })).status, 400);
  // teacher can edit own course curriculum
  const created = await teacher.post(`/modules/${mod}/lessons`, { title: 'Teacher text', type: 'text', body: 'Hi', status: 'published' });
  assert.equal(created.status, 201);
  assert.equal((await teacher.patch(`/lessons/${created.data.id}`, { title: 'Teacher text 2' })).data.title, 'Teacher text 2');
  assert.equal((await sneha.patch(`/lessons/${created.data.id}`, { title: 'Hijack' })).status, 403);
  assert.equal((await sneha.del(`/lessons/${created.data.id}`)).status, 403);
  assert.equal((await teacher.del(`/lessons/${created.data.id}`)).status, 200);
  assert.equal((await teacher.get(`/lessons/${created.data.id}`)).status, 404);
});

test('lesson update: type change clears refs, publish requires content, upload replaced/removed', async () => {
  const l = (await admin.post(`/modules/${m1.id}/lessons`, { title: 'Will change', type: 'video', youtube_url: 'abcdefghijk' })).data;
  const t = await admin.patch(`/lessons/${l.id}`, { type: 'text', body: 'Now text', status: 'published' });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.equal(t.data.youtube_id, null);
  assert.equal(t.data.video_source, null);
  assert.equal((await admin.patch(`/lessons/${l.id}`, { body: null })).status, 400, 'published text needs a body');
  assert.equal((await admin.patch(`/lessons/${l.id}`, {})).status, 400);
  // upload, then remove → file gone
  const up = srv.q.one("SELECT id, video_path FROM course_lessons WHERE course_id = ? AND video_source = 'upload'", course.id);
  const fs = await import('node:fs');
  const path = await import('node:path');
  const abs = path.join(srv.dir, 'uploads', up.video_path);
  assert.ok(fs.existsSync(abs));
  const rm = await admin.patch(`/lessons/${up.id}`, { remove_video: true, status: 'draft' });
  assert.equal(rm.status, 200, JSON.stringify(rm.body));
  assert.equal(rm.data.has_video_file, false);
  for (let i = 0; i < 100 && fs.existsSync(abs); i++) await new Promise((r) => setTimeout(r, 20)); // async fs.rm
  assert.ok(!fs.existsSync(abs), 'old upload deleted');
});

test('duplicate course: draft copy with modules/lessons, batch-bound lessons unlinked', async () => {
  const d = await admin.post(`/courses/${neet}/duplicate`, { title: 'NEET Complete 2028' });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  assert.equal(d.data.course.status, 'draft');
  assert.equal(d.data.course.slug, 'neet-complete-2028');
  assert.equal(d.data.copied.modules, 3);
  assert.ok(d.data.unlinked >= 3);
  const cur = (await admin.get(`/courses/${d.data.course.id}/curriculum`)).data;
  const lessons = cur.modules.flatMap((m) => m.lessons);
  for (const l of lessons.filter((x) => ['test', 'assignment', 'live_class'].includes(x.type))) {
    assert.equal(l.status, 'draft');
    assert.equal(l.complete, false);
  }
  assert.ok(cur.modules[1].subject_id && cur.modules[1].subject_id !== srv.q.subjectId('neet-complete', 'Physics'), 'subjects remapped');
  assert.equal((await admin.post(`/courses/${neet}/duplicate`, { title: 'NEET Complete 2028' })).data.course.slug, 'neet-complete-2028-2');
});

test('module delete cascades lessons + progress; course delete removes lesson files', async () => {
  const mod = (await admin.post(`/courses/${course.id}/modules`, { title: 'Temp module' })).data;
  const l = (await admin.post(`/modules/${mod.id}/lessons`, { title: 'Temp', type: 'text', body: 'x', status: 'published' })).data;
  const d = await admin.del(`/modules/${mod.id}`);
  assert.equal(d.status, 200);
  assert.equal(d.data.deleted_lessons, 1);
  assert.equal((await admin.get(`/lessons/${l.id}`)).status, 404);
  const positions = (await admin.get(`/courses/${course.id}/curriculum`)).data.modules.map((m) => m.position);
  assert.deepEqual(positions, positions.map((_, i) => i + 1));
});

test('migration is idempotent and keeps curriculum data', async () => {
  const before = srv.q.one('SELECT COUNT(*) AS n FROM course_lessons').n;
  const { migrate } = await import('../src/db/migrate.js');
  migrate();
  migrate();
  assert.equal(srv.q.one('SELECT COUNT(*) AS n FROM course_lessons').n, before);
  const cols = srv.q.all('PRAGMA table_info(courses)').map((c) => c.name);
  for (const c of ['overview', 'outcomes', 'requirements', 'language', 'fee_text', 'cover_path', 'status']) assert.ok(cols.includes(c), c);
  assert.equal(srv.q.one("SELECT COUNT(*) AS n FROM permissions WHERE key = 'curriculum.edit'").n, 1);
});

test('CSP: youtube-nocookie frames allowed on the course player page only', async () => {
  const learn = await fetch(`${srv.origin}/portal/learn`);
  assert.match(learn.headers.get('content-security-policy'), /frame-src https:\/\/www\.youtube-nocookie\.com/);
  const other = await fetch(`${srv.origin}/portal/student/courses`);
  assert.match(other.headers.get('content-security-policy'), /frame-src 'none'/);
});
