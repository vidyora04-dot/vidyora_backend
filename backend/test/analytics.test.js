// §36 analytics & operations: audit log date range + facets + CSV export (super_admin, audited), live participation
// CSV, GET /reports/insights (aggregates, scope, validation, no PII).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, PASSWORD, iso, HOUR, DAY } from './helpers.js';

let s;
let su; let admin; let teacher; let student; let otherTeacher;
const stamp = Date.now().toString(36);

before(async () => {
  s = await startServer();
  [su, admin, teacher, student, otherTeacher] = await Promise.all(
    ['superadmin@vidyora.local', 'admin@vidyora.local', 'teacher@vidyora.local', 'student@vidyora.local', 'sneha.iyer@vidyora.local'].map((e) => s.as(e)),
  );
});
after(async () => { await s.close(); });

const insertAudit = (action, entity, createdAt, meta = null, userId = null) => s.q.run(
  'INSERT INTO audit_logs (user_id, action, entity, entity_id, meta, ip, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?)',
  userId, action, entity, meta, '127.0.0.1', createdAt,
);

// ---------------- audit log ----------------
test('audit log: from/to date range (inclusive, date-only `to` = end of day), validation and facets', async () => {
  insertAudit(`qa.range.${stamp}`, 'qa', '2026-03-01T10:00:00.000Z');
  insertAudit(`qa.range.${stamp}`, 'qa', '2026-03-02T23:59:59.000Z');
  insertAudit(`qa.range.${stamp}`, 'qa', '2026-03-03T00:00:00.000Z');
  const act = `qa.range.${stamp}`;
  const all = await su.get(`/audit-logs?action=${act}`);
  assert.equal(all.status, 200);
  assert.equal(all.meta.total, 3);
  const r = await su.get(`/audit-logs?action=${act}&from=2026-03-02&to=2026-03-02`);
  assert.equal(r.meta.total, 1, 'date-only to includes the whole day');
  assert.equal(r.data[0].created_at, '2026-03-02T23:59:59.000Z');
  const ist = await su.get(`/audit-logs?action=${act}&from=${encodeURIComponent('2026-03-03T00:00:00+05:30')}&to=${encodeURIComponent('2026-03-03T23:59:59.999+05:30')}`);
  assert.deepEqual(ist.data.map((x) => x.created_at), ['2026-03-03T00:00:00.000Z', '2026-03-02T23:59:59.000Z'], 'IST 3 Mar = 2 Mar 18:30Z … 3 Mar 18:29Z');
  assert.equal((await su.get(`/audit-logs?action=${act}&from=2026-03-02T00:00:00Z`)).meta.total, 2);
  assert.equal((await su.get(`/audit-logs?action=${act}&to=2026-03-01`)).meta.total, 1);
  // combined with entity + user filters
  assert.equal((await su.get(`/audit-logs?action=${act}&entity=nope&from=2026-03-01`)).meta.total, 0);

  for (const bad of ['from=2026-03-05&to=2026-03-01', 'from=yesterday', 'to=2026-02-30', 'from=12%2F10%2F2026']) {
    const b = await su.get(`/audit-logs?${bad}`);
    assert.equal(b.status, 400, bad);
    assert.equal(b.error.code, 'VALIDATION_ERROR');
  }

  insertAudit(`qa.facet.${stamp}`, 'qa_entity', new Date().toISOString());
  const f = await su.get('/audit-logs/facets');
  assert.equal(f.status, 200);
  assert.ok(f.data.actions.some((a) => a.value === `qa.facet.${stamp}` && a.count === 1));
  assert.ok(f.data.entities.some((e) => e.value === 'qa_entity'));
  assert.ok(f.data.actions.some((a) => a.value === 'login'));
  // old entries (> 365 days) are not suggested
  insertAudit(`qa.ancient.${stamp}`, 'qa', '2020-01-01T00:00:00.000Z');
  assert.ok(!(await su.get('/audit-logs/facets')).data.actions.some((a) => a.value === `qa.ancient.${stamp}`));

  for (const c of [admin, teacher, student]) {
    assert.equal((await c.get('/audit-logs?from=2026-01-01')).status, 403);
    assert.equal((await c.get('/audit-logs/facets')).status, 403);
  }
  assert.equal((await s.client().get('/audit-logs/facets')).status, 401);
});

test('audit log CSV: super_admin only, same filters, BOM + formula guard, export is audited', async () => {
  const uid = s.q.userId('admin@vidyora.local');
  insertAudit(`qa.csv.${stamp}`, 'qa', '2026-04-10T05:00:00.000Z', JSON.stringify({ note: 'ok' }), uid);
  insertAudit(`qa.csv.${stamp}`, '=cmd|calc', '2026-04-11T05:00:00.000Z', null, null);
  insertAudit(`qa.csv.${stamp}`, 'qa', '2026-05-01T05:00:00.000Z');

  const res = await su.get(`/exports/audit-logs.csv?action=qa.csv.${stamp}&to=2026-04-30`, { raw: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/csv/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="vidyora-audit-logs-\d{4}-\d{2}-\d{2}\.csv"/);
  assert.equal(res.headers.get('x-export-truncated'), null);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM');
  const text = bytes.toString('utf8'); // keeps the BOM (fetch .text() strips it)
  assert.ok(text.startsWith('﻿ID,Time (IST),Time (UTC),User,Email,Action,Entity,Entity ID,IP,Details (JSON)\r\n'));
  const lines = text.trim().split('\r\n');
  assert.equal(lines.length, 3, 'header + 2 rows inside the range');
  assert.ok(lines[1].includes(",'=cmd|calc,"), 'formula-looking text is neutralised');
  assert.ok(lines[1].includes('2026-04-11 10:30:00'), 'IST column');
  assert.ok(lines[2].includes('Priya Sharma') && lines[2].includes('admin@vidyora.local'));
  assert.ok(lines[2].includes('"{""note"":""ok""}"'), 'meta JSON quoted');

  const logged = s.q.all("SELECT meta FROM audit_logs WHERE action = 'export.audit-logs' ORDER BY id DESC LIMIT 1");
  assert.equal(logged.length, 1);
  assert.equal(JSON.parse(logged[0].meta).rows, 2);

  // invalid filters → 400 (validated like the list); non super admins → 403, even with audit.read granted
  assert.equal((await su.get('/exports/audit-logs.csv?from=nope')).status, 400);
  for (const c of [admin, teacher, student]) assert.equal((await c.get('/exports/audit-logs.csv')).status, 403);
  const adminRole = s.q.one("SELECT id FROM roles WHERE key = 'admin'").id;
  const perms = (await su.get('/roles')).data.find((r) => r.key === 'admin').permissions;
  assert.equal((await su.put(`/roles/${adminRole}/permissions`, { permissions: [...perms, 'audit.read'] })).status, 200);
  try {
    assert.equal((await admin.get('/audit-logs')).status, 200, 'granted audit.read reads the log');
    const denied = await admin.get('/exports/audit-logs.csv');
    assert.equal(denied.status, 403);
    assert.match(denied.error.message, /super admin/i);
  } finally {
    await su.put(`/roles/${adminRole}/permissions`, { permissions: perms });
  }
  assert.equal((await s.client().get('/exports/audit-logs.csv')).status, 401);
});

// ---------------- participation CSV ----------------
test('participation CSV: roster + live join/leave, minutes, attendance; teacher scope; audited', async () => {
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const c = (await teacher.post('/classes', { batch_id: neet, title: `=Participation ${stamp}`, starts_at: iso(-30 * 60_000), duration_min: 60 })).data;
  assert.ok(c?.id);
  const sid = s.q.userId('student@vidyora.local');
  const tid = s.q.userId('teacher@vidyora.local');
  const t0 = Date.now() - 25 * 60_000;
  const at = (min) => new Date(t0 + min * 60_000).toISOString();
  s.q.run('INSERT INTO class_participation (class_id, user_id, joined_at, left_at, seconds) VALUES (?, ?, ?, ?, ?)', c.id, sid, at(0), at(10), 600);
  s.q.run('INSERT INTO class_participation (class_id, user_id, joined_at, left_at, seconds) VALUES (?, ?, ?, ?, ?)', c.id, sid, at(12), at(20), 480);
  s.q.run('INSERT INTO class_participation (class_id, user_id, joined_at, left_at, seconds) VALUES (?, ?, ?, NULL, 0)', c.id, tid, at(-1));
  s.q.run("INSERT INTO class_attendance (class_id, student_id, status, joined_at) VALUES (?, ?, 'late', ?)", c.id, sid, at(0));

  // the JSON endpoint the portal merges with GET /classes/:id/attendance
  const p = await teacher.get(`/classes/${c.id}/participation`);
  assert.equal(p.status, 200);
  const me = p.data.participants.find((x) => x.user_id === sid);
  assert.equal(me.seconds, 1080);
  assert.equal(me.sessions, 2);

  const res = await teacher.get(`/exports/participation.csv?class_id=${c.id}`, { raw: true });
  assert.equal(res.status, 200);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM');
  const text = bytes.toString('utf8'); // keeps the BOM (fetch .text() strips it)
  assert.ok(text.startsWith('﻿Class,Class start (IST),Batch,Name,Email,Role,Attendance,First joined (IST),Last left (IST),Minutes in class,Sessions,Still connected'));
  const lines = text.trim().split('\r\n');
  const roster = s.q.one("SELECT COUNT(*) AS n FROM enrollments WHERE batch_id = ? AND status = 'active'", neet).n;
  assert.equal(lines.length, 1 + roster + 1, 'every active student + the teacher who joined');
  const rohan = lines.find((l) => l.includes('Rohan Gupta'));
  assert.ok(rohan.startsWith(`'=Participation ${stamp},`), 'class title formula-guarded');
  assert.ok(rohan.includes(',student,late,') && rohan.includes(',18,2,no,'), rohan);
  const host = lines.find((l) => l.includes('Dr. Anil Verma'));
  assert.ok(host.includes(',teacher,,') && host.includes(',yes,'), 'teacher row: no attendance mark, still connected');
  const absent = lines.find((l) => l.includes('Aditya Singh'));
  assert.ok(absent.includes(',not marked,') && absent.includes(',0,0,no,'), absent);

  assert.equal((await admin.get(`/exports/participation.csv?class_id=${c.id}`)).status, 200);
  assert.equal((await otherTeacher.get(`/exports/participation.csv?class_id=${c.id}`)).status, 403);
  assert.equal((await student.get(`/exports/participation.csv?class_id=${c.id}`)).status, 403);
  assert.equal((await teacher.get('/exports/participation.csv?class_id=999999')).status, 404);
  assert.equal((await teacher.get('/exports/participation.csv')).status, 400);
  assert.equal((await teacher.get('/exports/participation.csv?class_id=0x10')).status, 400);
  const logged = s.q.one("SELECT meta FROM audit_logs WHERE action = 'export.participation' ORDER BY id DESC LIMIT 1");
  assert.equal(JSON.parse(logged.meta).query.class_id, c.id);
});

// ---------------- insights ----------------
async function makeUser(role, name) {
  const email = `${role}.${name.toLowerCase()}.${stamp}@example.in`;
  const r = await su.post('/users', { name: `${name} Insight`, email, phone: '+91 90000 77001', password: PASSWORD, role });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { id: r.data.id, email };
}

test('insights: exact aggregates for a controlled batch; teacher scope equals admin batch filter; no PII', async () => {
  const neetCourse = s.q.courseId('neet-complete');
  const t = await makeUser('teacher', 'Tara');
  const a = await makeUser('student', 'Asha');
  const b = await makeUser('student', 'Bala');
  const batch = (await admin.post('/batches', { course_id: neetCourse, name: `Insights ${stamp}`, teacher_id: t.id, max_students: 6, status: 'active' })).data;
  for (const u of [a, b]) assert.equal((await admin.post(`/batches/${batch.id}/enrollments`, { student_id: u.id })).status, 201);
  s.q.run("UPDATE enrollments SET enrolled_at = ? WHERE batch_id = ?", iso(-40 * DAY), batch.id);
  s.q.run('UPDATE users SET last_login_at = NULL WHERE id IN (?, ?)', a.id, b.id);

  // two completed classes (2 days and 9 days ago, at 12:00 IST): 2/2 and 1/2 attended → 75 %
  const day = (n) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
  const cls = (n) => Number(s.q.run("INSERT INTO live_classes (batch_id, title, starts_at, duration_min, status) VALUES (?, 'Insight class', ?, 60, 'completed')",
    batch.id, `${day(n)}T06:30:00.000Z`).lastInsertRowid);
  const c1 = cls(2); const c2 = cls(9);
  s.q.run("INSERT INTO class_attendance (class_id, student_id, status) VALUES (?, ?, 'present'), (?, ?, 'late'), (?, ?, 'present'), (?, ?, 'absent')",
    c1, a.id, c1, b.id, c2, a.id, c2, b.id);
  s.q.run('INSERT INTO class_participation (class_id, user_id, joined_at, left_at, seconds) VALUES (?, ?, ?, ?, 600)', c1, a.id, iso(-2 * DAY), iso(-2 * DAY + 600_000));

  // tests: 7/10 (70–79 band) by A, 3/10 (30–39) by B (B started 20 days ago → active in 30 d only)
  const testId = Number(s.q.run("INSERT INTO tests (course_id, batch_id, title, status) VALUES (?, ?, 'Insight test', 'closed')", neetCourse, batch.id).lastInsertRowid);
  s.q.run("INSERT INTO test_attempts (test_id, student_id, status, started_at, submitted_at, score, max_score) VALUES (?, ?, 'submitted', ?, ?, 7, 10), (?, ?, 'submitted', ?, ?, 3, 10)",
    testId, a.id, iso(-20 * DAY), iso(-3 * DAY), testId, b.id, iso(-20 * DAY), iso(-20 * DAY + HOUR));

  // assignment due yesterday: A submitted late → 1/2
  const asg = Number(s.q.run("INSERT INTO assignments (course_id, batch_id, title, due_at, status) VALUES (?, ?, 'Insight essay', ?, 'published')", neetCourse, batch.id, iso(-DAY)).lastInsertRowid);
  s.q.run("INSERT INTO assignment_submissions (assignment_id, student_id, submitted_at, is_late) VALUES (?, ?, ?, 1)", asg, a.id, iso(-DAY + HOUR));

  // doubts by A: answered after 6 h and 30 h, one still open
  const ins = "INSERT INTO doubts (student_id, course_id, question, status, created_at, answered_at) VALUES (?, ?, 'Q', ?, ?, ?)";
  s.q.run(ins, a.id, neetCourse, 'answered', iso(-5 * DAY), iso(-5 * DAY + 6 * HOUR));
  s.q.run(ins, a.id, neetCourse, 'answered', iso(-6 * DAY), iso(-6 * DAY + 30 * HOUR));
  s.q.run(ins, a.id, neetCourse, 'open', iso(-2 * HOUR), null);

  const from = iso(-30 * DAY);
  const to = iso(0);
  const q = `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
  const r = await admin.get(`/reports/insights?${q}&batch_id=${batch.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = r.data;
  assert.equal(d.scope, 'batches');
  assert.equal(d.attendance.bucket, 'day');
  assert.deepEqual([d.attendance.classes, d.attendance.expected, d.attendance.attended, d.attendance.rate], [2, 4, 3, 75]);
  assert.equal(d.attendance.series.length, 31, 'one zero-filled point per IST day');
  const p1 = d.attendance.series.find((x) => x.period_start === day(2));
  assert.deepEqual([p1.classes, p1.expected, p1.attended, p1.rate], [1, 2, 2, 100]);
  assert.equal(d.attendance.series.find((x) => x.classes === 0).rate, null);

  assert.equal(d.test_scores.attempts, 2);
  assert.equal(d.test_scores.average_percentage, 50);
  assert.equal(d.test_scores.pass_rate, 50);
  assert.equal(d.test_scores.buckets.length, 10);
  assert.equal(d.test_scores.buckets[7].count, 1);
  assert.equal(d.test_scores.buckets[3].count, 1);
  assert.equal(d.test_scores.buckets[9].label, '90–100%');

  assert.deepEqual([d.assignments.assignments, d.assignments.expected, d.assignments.submitted, d.assignments.late, d.assignments.on_time, d.assignments.rate], [1, 2, 1, 1, 0, 50]);
  assert.deepEqual(d.assignments.items.map((x) => [x.title, x.rate]), [['Insight essay', 50]]);

  assert.deepEqual([d.active_students.enrolled, d.active_students.active_7d, d.active_students.active_30d], [2, 1, 2]);
  assert.equal(d.active_students.rate_7d, 50);

  assert.deepEqual([d.doubts.answered, d.doubts.average_hours, d.doubts.median_hours, d.doubts.p90_hours, d.doubts.within_24h_rate, d.doubts.open],
    [2, 18, 6, 30, 50, 1]);
  assert.ok(d.doubts.oldest_open_hours >= 1.9 && d.doubts.oldest_open_hours < 3);

  // aggregate only: no names, emails or phones of students anywhere in the payload
  const json = JSON.stringify(d);
  for (const leak of ['Asha', 'Bala', a.email, b.email, '@example.in', '+91']) assert.ok(!json.includes(leak), `leaks ${leak}`);

  // a teacher holding reports.read sees only own batches: Tara's unfiltered view == admin's view of her one batch
  const teacherRole = s.q.one("SELECT id FROM roles WHERE key = 'teacher'").id;
  const tPerms = (await su.get('/roles')).data.find((x) => x.key === 'teacher').permissions;
  const tara = await s.as(t.email);
  assert.equal((await tara.get('/reports/insights')).status, 403, 'teachers lack reports.read by default');
  assert.equal((await su.put(`/roles/${teacherRole}/permissions`, { permissions: [...tPerms, 'reports.read'] })).status, 200);
  try {
    const mine = (await tara.get(`/reports/insights?${q}`)).data;
    const strip = (x) => ({ ...x, active_students: { ...x.active_students, as_of: null }, batch_id: null, scope: null, batch_count: null });
    assert.deepEqual(strip(mine), strip(d));
    assert.equal(mine.batch_count, 1);
    // another teacher's batch → 403; own batch with a different course → empty (not an error)
    assert.equal((await teacher.get(`/reports/insights?batch_id=${batch.id}`)).status, 403);
    const other = (await tara.get(`/reports/insights?${q}&course_id=${s.q.courseId('jee-main-advanced')}`)).data;
    assert.equal(other.batch_count, 0);
    assert.equal(other.attendance.expected, 0);
    assert.equal(other.active_students.enrolled, 0);
    // the seeded teacher's view excludes Tara's batch
    const anil = (await teacher.get(`/reports/insights?${q}`)).data;
    assert.ok(!anil.assignments.items.some((x) => x.title === 'Insight essay'));
  } finally {
    await su.put(`/roles/${teacherRole}/permissions`, { permissions: tPerms });
  }

  // admin, unfiltered: includes the controlled batch
  const all = (await admin.get(`/reports/insights?${q}`)).data;
  assert.equal(all.scope, 'all');
  assert.ok(all.attendance.expected >= 4 && all.test_scores.attempts >= 2 && all.active_students.enrolled >= 2);
  assert.ok(all.assignments.items.some((x) => x.title === 'Insight essay'));
  // course filter: the controlled batch is part of its course
  const course = (await admin.get(`/reports/insights?${q}&course_id=${neetCourse}`)).data;
  assert.ok(course.batch_count >= 2 && course.attendance.expected >= 4);
});

test('insights: defaults, weekly buckets, validation, 404s and permissions', async () => {
  const def = await admin.get('/reports/insights');
  assert.equal(def.status, 200);
  const span = Date.parse(def.data.to) - Date.parse(def.data.from);
  assert.ok(Math.abs(span - 30 * DAY) < 1000, 'default = last 30 days');
  assert.equal(def.data.attendance.bucket, 'day');

  const long = await admin.get(`/reports/insights?from=${encodeURIComponent(iso(-120 * DAY))}`);
  assert.equal(long.status, 200);
  assert.equal(long.data.attendance.bucket, 'week');
  assert.ok(long.data.attendance.series.length >= 17 && long.data.attendance.series.length <= 19);
  for (const p of long.data.attendance.series) assert.equal(new Date(`${p.period_start}T00:00:00Z`).getUTCDay(), 1, 'weeks start on Monday');

  for (const bad of ['from=2026-05-01&to=2026-04-01', 'from=2025-01-01&to=2026-06-01', 'from=nope', 'course_id=abc', 'batch_id=-1',
    `from=${encodeURIComponent(iso(-400 * DAY))}`]) {
    const r = await admin.get(`/reports/insights?${bad}`);
    assert.equal(r.status, 400, bad);
    assert.equal(r.error.code, 'VALIDATION_ERROR');
  }
  assert.equal((await admin.get('/reports/insights?course_id=999999')).status, 404);
  assert.equal((await admin.get('/reports/insights?batch_id=999999')).status, 404);
  assert.equal((await su.get('/reports/insights')).status, 200);
  assert.equal((await student.get('/reports/insights')).status, 403);
  assert.equal((await teacher.get('/reports/insights')).status, 403);
  assert.equal((await s.client().get('/reports/insights')).status, 401);
});
