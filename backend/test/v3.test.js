// v3 §16–18: image doubts, .ics calendars, reminders scheduler, teacher profiles + avatars, CSV exports, settings.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, iso, MIN, HOUR, DAY } from './helpers.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');
const form = (fields, file, field) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  if (file) fd.append(field, new Blob([file.data], { type: file.type }), file.name);
  return fd;
};

let srv; let superadmin; let admin; let teacher; let sneha; let student; let aditya; let ananya;
before(async () => {
  srv = await startServer();
  [superadmin, admin, teacher, sneha, student, aditya, ananya] = await Promise.all([
    srv.as('superadmin@vidyora.local'),
    srv.as('admin@vidyora.local'), srv.as('teacher@vidyora.local'), srv.as('sneha.iyer@vidyora.local'),
    srv.as('student@vidyora.local'), srv.as('aditya.singh@example.in'), srv.as('ananya.reddy@example.in'),
  ]);
});
after(() => srv.close());

test('image doubts: upload rules, scoped attachment access, teacher answer with attachment', async () => {
  const neet = srv.q.courseId('neet-complete');
  const q = { course_id: neet, question: 'Please explain this diagram of the nephron?' };
  assert.equal((await student.post('/student/doubts', form(q, { data: PDF, type: 'application/pdf', name: 'x.pdf' }, 'image'))).status, 400, 'images only');
  assert.equal((await student.post('/student/doubts', form(q, { data: Buffer.from('<svg/>'), type: 'image/svg+xml', name: 'x.svg' }, 'image'))).status, 400);
  assert.equal((await student.post('/student/doubts', form(q, { data: Buffer.from('nope'), type: 'image/png', name: 'x.png' }, 'image'))).status, 400, 'magic bytes');
  const big = await student.post('/student/doubts', form(q, { data: Buffer.concat([PNG, Buffer.alloc(11 * 1024 * 1024)]), type: 'image/png', name: 'big.png' }, 'image'));
  assert.equal(big.status, 400);
  const jee = srv.q.courseId('jee-main-advanced');
  assert.equal((await student.post('/student/doubts', form({ ...q, course_id: jee }, { data: PNG, type: 'image/png', name: 'a.png' }, 'image'))).status, 403);

  const r = await student.post('/student/doubts', form(q, { data: PNG, type: 'image/png', name: 'nephron.png' }, 'image'));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const d = r.data;
  assert.equal(d.has_attachment, true);
  assert.equal(d.attachment_url, `/api/v1/doubts/${d.id}/attachment`);
  // JSON ask still works
  assert.equal((await student.post('/student/doubts', q)).status, 201);

  const own = await student.get(`/doubts/${d.id}/attachment`, { raw: true });
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('content-type'), 'image/png');
  assert.match(own.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await teacher.get(`/doubts/${d.id}/attachment`, { raw: true })).status, 200);
  assert.equal((await aditya.get(`/doubts/${d.id}/attachment`)).status, 404, 'other student');
  assert.equal((await sneha.get(`/doubts/${d.id}/attachment`)).status, 404, 'teacher of another course');
  assert.equal((await srv.client().get(`/doubts/${d.id}/attachment`)).status, 401);
  // teachers only see/answer doubts from their own batches
  assert.ok(!(await sneha.get('/doubts')).data.some((x) => x.id === d.id));
  assert.equal((await sneha.post(`/doubts/${d.id}/answer`, { answer: 'Not my student' })).status, 403);

  const ans = await teacher.post(`/doubts/${d.id}/answer`, form({ answer: 'See the labelled diagram attached.' }, { data: PDF, type: 'application/pdf', name: 'nephron-labelled.pdf' }, 'attachment'));
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.data.has_answer_attachment, true);
  assert.equal((await student.get(`/doubts/${d.id}/answer-attachment`, { raw: true })).status, 200);
  assert.equal((await aditya.get(`/doubts/${d.id}/answer-attachment`)).status, 404);
});

test('.ics calendars: valid RFC 5545, scoped, CRLF + folding, escaping', async () => {
  const neetBatch = srv.q.batchId('NEET 2027 – Batch A');
  srv.q.run(`INSERT INTO live_classes (batch_id, title, starts_at, duration_min, status, meeting_url, created_by)
             VALUES (?, ?, ?, 60, 'scheduled', 'https://meet.jit.si/Vidyora-AAAAAAAAAAAAAAAA', ?)`,
  neetBatch, 'Revision; Optics, Lenses & a very long title that goes on and on to force line folding in the calendar output', iso(2 * DAY), srv.q.userId('teacher@vidyora.local'));
  const r = await student.get('/student/calendar.ics', { raw: true });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/calendar/);
  const body = await r.text();
  assert.ok(body.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'));
  assert.ok(body.endsWith('END:VCALENDAR\r\n'));
  assert.ok(!/[^\r]\n/.test(body), 'CRLF only');
  for (const line of body.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
  assert.equal((body.match(/BEGIN:VEVENT/g) || []).length, (body.match(/END:VEVENT/g) || []).length);
  const unfolded = body.replace(/\r\n /g, '');
  assert.match(unfolded, /SUMMARY:Revision\\; Optics\\, Lenses/);
  assert.match(unfolded, /DTSTART:\d{8}T\d{6}Z/);
  assert.ok(!unfolded.includes('meet.jit.si'), 'students get no meeting link');
  assert.ok(!unfolded.includes('Quadratic'), 'only own batches');

  const t = await (await teacher.get('/classes/calendar.ics', { raw: true })).text();
  assert.ok(t.includes('BEGIN:VEVENT'));
  assert.equal((await student.get('/classes/calendar.ics')).status, 403);
  assert.equal((await teacher.get('/student/calendar.ics')).status, 403);
  const s = await (await sneha.get('/classes/calendar.ics', { raw: true })).text();
  assert.ok(!s.replace(/\r\n /g, '').includes('Revision\\; Optics'), 'teachers only see own batches');
});

test('reminder scheduler: notifies batch + teacher once; setting 0 turns it off; admin-only setting', async () => {
  const { runSchedulerTick, sendClassReminders } = await import('../src/scheduler.js');
  const pcbBatch = srv.q.batchId('Class 11 PCB – Evening');
  const id = Number(srv.q.run(`INSERT INTO live_classes (batch_id, title, starts_at, duration_min, status, created_by)
    VALUES (?, 'Reminder test class', ?, 60, 'scheduled', ?)`, pcbBatch, iso(10 * MIN), srv.q.userId('teacher@vidyora.local')).lastInsertRowid);
  const count = () => srv.q.one("SELECT COUNT(*) AS n FROM notifications WHERE type = 'class_reminder' AND title LIKE '%Reminder test class%'").n;
  runSchedulerTick();
  assert.equal(count(), 4, '3 students + teacher');
  runSchedulerTick();
  assert.equal(count(), 4, 'only once');
  assert.ok(srv.q.one('SELECT reminder_sent_at FROM live_classes WHERE id = ?', id).reminder_sent_at);

  assert.equal((await teacher.put('/settings', { reminder_minutes_before: 0 })).status, 403);
  const up = await superadmin.put('/settings', { reminder_minutes_before: 0 });
  assert.equal(up.status, 200);
  assert.equal(up.data.reminder_minutes_before, '0');
  srv.q.run(`INSERT INTO live_classes (batch_id, title, starts_at, duration_min, status, created_by)
    VALUES (?, 'No reminder class', ?, 60, 'scheduled', ?)`, pcbBatch, iso(5 * MIN), srv.q.userId('teacher@vidyora.local'));
  assert.equal(sendClassReminders(), 0);
  const pub = await srv.client().get('/public/settings');
  assert.ok(!('reminder_minutes_before' in pub.data) && !('ai_enabled' in pub.data));
  await superadmin.put('/settings', { reminder_minutes_before: 30 });

  // overdue published tests are auto-closed
  const t = srv.q.one("SELECT id FROM tests WHERE status = 'published' AND available_until IS NOT NULL");
  srv.q.run('UPDATE tests SET available_until = ? WHERE id = ?', iso(-HOUR), t.id);
  assert.ok(runSchedulerTick().tests_closed >= 1);
  assert.equal(srv.q.one('SELECT status FROM tests WHERE id = ?', t.id).status, 'closed');
});

test('teacher profiles + avatars: own edit, admin publish, public avatar only for public teachers', async () => {
  assert.equal((await student.put('/auth/me/teacher-profile', { headline: 'x' })).status, 403);
  const p = await teacher.put('/auth/me/teacher-profile', { headline: 'NEET Biology mentor', subjects: ['Biology'], experience_years: 12 });
  assert.equal(p.status, 200);
  assert.equal(p.data.headline, 'NEET Biology mentor');
  assert.equal((await teacher.put('/auth/me/teacher-profile', { is_public: false })).status, 400, 'teachers cannot change visibility');

  const bad = await teacher.put('/auth/me/avatar', form({}, { data: PDF, type: 'application/pdf', name: 'me.pdf' }, 'avatar'));
  assert.equal(bad.status, 400);
  const big = await teacher.put('/auth/me/avatar', form({}, { data: Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]), type: 'image/png', name: 'me.png' }, 'avatar'));
  assert.equal(big.status, 400);
  const ok = await teacher.put('/auth/me/avatar', form({}, { data: PNG, type: 'image/png', name: 'me.png' }, 'avatar'));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const tid = srv.q.userId('teacher@vidyora.local');
  assert.equal(ok.data.avatar_url, `/api/v1/avatars/${tid}`);
  assert.equal((await srv.client().get(`/avatars/${tid}`, { raw: true })).status, 200, 'public teacher avatar');
  const pub = await (await fetch(`${srv.base}/public/teachers`)).json();
  assert.equal(pub.data.find((x) => x.id === tid).avatar_url, `/api/v1/avatars/${tid}`);

  // student avatar: only signed-in viewers
  assert.equal((await student.put('/auth/me/avatar', form({}, { data: PNG, type: 'image/png', name: 's.png' }, 'avatar'))).status, 200);
  const sid = srv.q.userId('student@vidyora.local');
  assert.equal((await srv.client().get(`/avatars/${sid}`)).status, 404);
  assert.equal((await teacher.get(`/avatars/${sid}`, { raw: true })).status, 200);

  // admin hides a teacher from the public list
  const sneId = srv.q.userId('sneha.iyer@vidyora.local');
  assert.equal((await admin.put(`/users/${sneId}/teacher-profile`, { is_public: false })).status, 200);
  const pub2 = await (await fetch(`${srv.base}/public/teachers`)).json();
  assert.ok(!pub2.data.some((x) => x.id === sneId));
  assert.equal((await admin.put(`/users/${sid}/teacher-profile`, { headline: 'x' })).status, 400, 'not a teacher');
  assert.equal((await teacher.del('/auth/me/avatar')).status, 200);
  assert.equal((await srv.client().get(`/avatars/${tid}`)).status, 404);
});

test('CSV exports: RBAC, scope, BOM, formula-injection escaping', async () => {
  srv.q.run(`INSERT INTO enquiries (name, phone, email, course_interest, message, type, status)
             VALUES ('=HYPERLINK("http://evil","x")', '+91 98000 22222', NULL, '@SUM(A1)', '-2+3', 'contact', 'new')`);
  const r = await admin.get('/exports/enquiries.csv');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/csv/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="vidyora-enquiries-/);
  const raw = Buffer.from(await (await admin.get('/exports/enquiries.csv', { raw: true })).arrayBuffer());
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM for Excel');
  assert.ok(r.text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), r.text.slice(0, 400));
  assert.ok(r.text.includes("'@SUM(A1)"));
  assert.ok(r.text.includes("'-2+3"));
  assert.ok(!/(^|,)=HYPERLINK/m.test(r.text));

  const users = await admin.get('/exports/users.csv?role=student');
  assert.equal(users.status, 200);
  assert.ok(!/password|token_version/i.test(users.text));
  assert.equal((await teacher.get('/exports/users.csv')).status, 403);
  assert.equal((await teacher.get('/exports/enquiries.csv')).status, 403);
  assert.equal((await student.get('/exports/attendance.csv')).status, 403);

  const att = await teacher.get('/exports/attendance.csv');
  assert.equal(att.status, 200);
  assert.ok(!att.text.includes('ananya.reddy@example.in'), 'teacher sees only own batches');
  const jeeBatch = srv.q.batchId('JEE 2027 – Alpha');
  assert.equal((await teacher.get(`/exports/attendance.csv?batch_id=${jeeBatch}`)).status, 403);
  const quad = srv.q.one("SELECT id FROM tests WHERE title LIKE 'Quadratic%'").id;
  assert.equal((await teacher.get(`/exports/test-results.csv?test_id=${quad}`)).status, 403);
  const tr = await sneha.get(`/exports/test-results.csv?test_id=${quad}`);
  assert.equal(tr.status, 200);
  assert.ok(tr.text.includes('ananya.reddy@example.in'));
  assert.equal(srv.q.one("SELECT COUNT(*) AS n FROM audit_logs WHERE action LIKE 'export.%'").n >= 3, true);
  void ananya;
});
