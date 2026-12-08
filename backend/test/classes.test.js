import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, iso, MIN, DAY } from './helpers.js';

let s;
let teacher; let student; let other; let admin;
let neet; let jee; let studentId;
before(async () => {
  s = await startServer();
  [teacher, student, other, admin] = await Promise.all(
    ['teacher@vidyora.local', 'student@vidyora.local', 'ananya.reddy@example.in', 'admin@vidyora.local'].map((e) => s.as(e)),
  );
  neet = s.q.batchId('NEET 2027 – Batch A');
  jee = s.q.batchId('JEE 2027 – Alpha');
  studentId = s.q.userId('student@vidyora.local');
});
after(async () => { await s.close(); });

const unreadOfType = async (c, type) => (await c.get('/notifications?unread=1&limit=100')).data.filter((n) => n.type === type);

test('seeded demo data: class within 24h and a completed class with recording', async () => {
  const up = await student.get('/student/classes?scope=upcoming');
  assert.ok(up.data.some((c) => Date.parse(c.starts_at) - Date.now() < DAY && Date.parse(c.starts_at) > Date.now()));
  // §25 / review MED 3: students never get meeting links in lists; only POST /student/classes/:id/join hands one out.
  assert.ok(up.data.every((c) => !('meeting_url' in c) && !('created_by' in c) && !('teacher_id' in c) && typeof c.can_join === 'boolean' && (c.join_url === null || c.join_url.startsWith('/portal/'))));
  const past = await student.get('/student/classes?scope=past');
  assert.ok(past.data.some((c) => c.status === 'completed' && /^https?:\/\//.test(c.recording_url)));
});

test('creating a class without meeting_url generates a Jitsi room and notifies the batch', async () => {
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Genetics Kick-off', starts_at: iso(2 * DAY), duration_min: 60 });
  assert.equal(r.status, 201);
  assert.match(r.data.meeting_url, /^https:\/\/meet\.jit\.si\/Vidyora-[A-Za-z0-9_-]{16}$/);
  const r2 = await teacher.post('/classes', { batch_id: neet, title: 'Genetics Part 2', starts_at: iso(3 * DAY), duration_min: 60 });
  assert.notEqual(r.data.meeting_url, r2.data.meeting_url);
  const custom = await teacher.post('/classes', { batch_id: neet, title: 'Custom link', starts_at: iso(3 * DAY), meeting_url: 'https://zoom.example.com/j/1' });
  assert.equal(custom.data.meeting_url, 'https://zoom.example.com/j/1');

  const notes = await unreadOfType(student, 'class_scheduled');
  assert.ok(notes.some((n) => n.title.includes('Genetics Kick-off')));
  assert.equal((await unreadOfType(other, 'class_scheduled')).filter((n) => n.title.includes('Genetics')).length, 0);

  // join far in the future → CONFLICT
  const j = await student.post(`/student/classes/${r.data.id}/join`);
  assert.equal(j.status, 409);
  assert.equal(j.error.code, 'CONFLICT');
  assert.match(j.error.message, /15 minutes before/);
});

test('start → join (present) → attendance → end → student attendance summary', async () => {
  const c = (await teacher.post('/classes', { batch_id: neet, title: 'Live Now: Biomolecules', starts_at: iso(5 * MIN), duration_min: 60 })).data;

  const start = await teacher.post(`/classes/${c.id}/start`);
  assert.equal(start.status, 200);
  assert.equal(start.data.status, 'live');
  assert.ok((await unreadOfType(student, 'class_started')).some((n) => n.title.includes('Biomolecules')));

  // not enrolled → forbidden
  assert.equal((await other.post(`/student/classes/${c.id}/join`)).status, 403);

  const join = await student.post(`/student/classes/${c.id}/join`);
  assert.equal(join.status, 200);
  assert.equal(join.data.meeting_url, c.meeting_url);
  assert.equal(join.data.attendance_status, 'present');
  assert.ok(join.data.joined_at);

  const att = await teacher.get(`/classes/${c.id}/attendance`);
  assert.equal(att.status, 200);
  assert.equal(att.data.class.id, c.id);
  const enrolled = s.q.all("SELECT student_id FROM enrollments WHERE batch_id = ? AND status = 'active'", neet).length;
  assert.equal(att.data.records.length, enrolled);
  const me = att.data.records.find((r) => r.student_id === studentId);
  assert.equal(me.status, 'present');
  const unmarked = att.data.records.find((r) => r.student_id !== studentId);
  assert.equal(unmarked.status, null);

  // teacher marks; a non-batch student is rejected
  const outsider = s.q.userId('ananya.reddy@example.in');
  const bad = await teacher.put(`/classes/${c.id}/attendance`, { records: [{ student_id: outsider, status: 'present' }] });
  assert.equal(bad.status, 400);
  const invalid = await teacher.put(`/classes/${c.id}/attendance`, { records: [{ student_id: unmarked.student_id, status: 'sleeping' }] });
  assert.equal(invalid.status, 400);
  const put = await teacher.put(`/classes/${c.id}/attendance`, { records: [{ student_id: unmarked.student_id, status: 'absent' }, { student_id: studentId, status: 'late' }] });
  assert.equal(put.status, 200);
  assert.equal(put.data.records.find((r) => r.student_id === studentId).status, 'late');
  assert.ok(put.data.records.find((r) => r.student_id === studentId).joined_at, 'joined_at kept');

  // other teacher cannot mark this class
  const sneha = await s.as('sneha.iyer@vidyora.local');
  assert.equal((await sneha.put(`/classes/${c.id}/attendance`, { records: [{ student_id: studentId, status: 'present' }] })).status, 403);

  const end = await teacher.post(`/classes/${c.id}/end`);
  assert.equal(end.data.status, 'completed');
  assert.equal((await student.post(`/student/classes/${c.id}/join`)).status, 409);
  assert.equal((await teacher.post(`/classes/${c.id}/start`)).status, 409);

  const mine = await student.get('/student/attendance');
  assert.equal(mine.status, 200);
  const { summary, records } = mine.data;
  assert.equal(summary.total, records.length);
  assert.equal(summary.present + summary.late + summary.absent, summary.total);
  assert.equal(summary.percentage, Math.round(((summary.present + summary.late) / summary.total) * 1000) / 10);
  assert.equal(records.find((r) => r.class_id === c.id).status, 'late');
});

test('join window: open 15 min before; late after 10 min; teacher mark wins', async () => {
  const soon = (await teacher.post('/classes', { batch_id: neet, title: 'Opens soon', starts_at: iso(10 * MIN), duration_min: 30 })).data;
  const j1 = await student.post(`/student/classes/${soon.id}/join`);
  assert.equal(j1.status, 200);
  assert.equal(j1.data.attendance_status, 'present');

  const tooEarly = (await teacher.post('/classes', { batch_id: neet, title: 'Too early', starts_at: iso(20 * MIN), duration_min: 30 })).data;
  assert.equal((await student.post(`/student/classes/${tooEarly.id}/join`)).status, 409);

  const lateClass = (await teacher.post('/classes', { batch_id: neet, title: 'Running late', starts_at: iso(-20 * MIN), duration_min: 60 })).data;
  const j2 = await student.post(`/student/classes/${lateClass.id}/join`);
  assert.equal(j2.data.attendance_status, 'late');

  const over = (await teacher.post('/classes', { batch_id: neet, title: 'Already over', starts_at: iso(-120 * MIN), duration_min: 60 })).data;
  assert.equal((await student.post(`/student/classes/${over.id}/join`)).status, 409);
  // …unless the teacher is still live
  await teacher.post(`/classes/${over.id}/start`);
  assert.equal((await student.post(`/student/classes/${over.id}/join`)).status, 200);

  const marked = (await teacher.post('/classes', { batch_id: neet, title: 'Pre-marked', starts_at: iso(-2 * MIN), duration_min: 60 })).data;
  await teacher.put(`/classes/${marked.id}/attendance`, { records: [{ student_id: studentId, status: 'absent' }] });
  const j3 = await student.post(`/student/classes/${marked.id}/join`);
  assert.equal(j3.data.attendance_status, 'absent');
});

test('cancelling a class notifies students and blocks joining', async () => {
  const c = (await teacher.post('/classes', { batch_id: neet, title: 'To be cancelled', starts_at: iso(5 * MIN), duration_min: 30 })).data;
  const r = await teacher.patch(`/classes/${c.id}`, { status: 'cancelled' });
  assert.equal(r.status, 200);
  assert.ok((await unreadOfType(student, 'class_cancelled')).some((n) => n.title.includes('To be cancelled')));
  assert.equal((await student.post(`/student/classes/${c.id}/join`)).status, 409);
  assert.equal((await teacher.put(`/classes/${c.id}/attendance`, { records: [{ student_id: studentId, status: 'present' }] })).status, 409);
});

test('admin can manage attendance for any batch', async () => {
  const c = s.q.one("SELECT id FROM live_classes WHERE batch_id = ? AND status = 'completed' LIMIT 1", jee);
  const r = await admin.get(`/classes/${c.id}/attendance`);
  assert.equal(r.status, 200);
  assert.ok(r.data.records.length > 0);
});
