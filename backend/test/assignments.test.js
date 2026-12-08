// v3 §16 assignments: staff CRUD + scope, student submit (late / resubmit rules), grading, file access control.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, iso, DAY, HOUR } from './helpers.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const form = (fields, file, field = 'file') => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  if (file) fd.append(field, new Blob([file.data], { type: file.type }), file.name);
  return fd;
};

let srv; let admin; let teacher; let sneha; let student; let ananya; let aditya;
before(async () => {
  srv = await startServer();
  [admin, teacher, sneha, student, ananya, aditya] = await Promise.all([
    srv.as('admin@vidyora.local'), srv.as('teacher@vidyora.local'), srv.as('sneha.iyer@vidyora.local'),
    srv.as('student@vidyora.local'), srv.as('ananya.reddy@example.in'), srv.as('aditya.singh@example.in'),
  ]);
});
after(() => srv.close());

test('seeded assignments: 2 published + 1 draft, one graded submission with feedback', async () => {
  const list = await admin.get('/assignments');
  assert.equal(list.status, 200);
  assert.equal(list.data.filter((a) => a.status === 'published').length, 2);
  assert.equal(list.data.filter((a) => a.status === 'draft').length, 1);
  const mine = await student.get('/student/assignments');
  assert.equal(mine.status, 200);
  assert.equal(mine.data.length, 2, 'drafts are hidden from students');
  const graded = mine.data.find((a) => a.state === 'graded');
  assert.ok(graded.submission.feedback);
  assert.equal(graded.submission.marks, 8);
  assert.ok(!('submission_count' in graded) && !('created_by' in graded));
  const progress = await student.get('/student/progress');
  assert.equal(progress.status, 200);
  assert.equal(progress.data.assignments.graded, 1);
});

test('RBAC + scope: students cannot manage; teachers only their own courses/batches', async () => {
  const neet = srv.q.courseId('neet-complete');
  const neetBatch = srv.q.batchId('NEET 2027 – Batch A');
  assert.equal((await student.post('/assignments', { course_id: neet, title: 'Nope', due_at: iso(DAY) })).status, 403);
  assert.equal((await student.get('/assignments')).status, 403);
  assert.equal((await teacher.get('/student/assignments')).status, 403);
  // Sneha teaches JEE only
  assert.equal((await sneha.post('/assignments', { course_id: neet, batch_id: neetBatch, title: 'Not mine', due_at: iso(DAY) })).status, 403);
  const own = (await teacher.get('/assignments')).data;
  assert.equal((await sneha.get(`/assignments/${own[0].id}`)).status, 403);
  assert.equal((await sneha.get(`/assignments/${own[0].id}/submissions`)).status, 403);
  // batch must belong to course
  const jeeBatch = srv.q.batchId('JEE 2027 – Alpha');
  assert.equal((await admin.post('/assignments', { course_id: neet, batch_id: jeeBatch, title: 'Mismatch', due_at: iso(DAY) })).status, 400);
});

test('lifecycle: create with attachment → publish → submit/resubmit → grade → no resubmit; files scoped', async () => {
  const neet = srv.q.courseId('neet-complete');
  const neetBatch = srv.q.batchId('NEET 2027 – Batch A');
  // wrong file type / spoofed content rejected
  const bad = await teacher.post('/assignments', form({ course_id: neet, title: 'Bad file', due_at: iso(DAY) }, { data: Buffer.from('MZ...'), type: 'application/x-msdownload', name: 'run.exe' }, 'attachment'));
  assert.equal(bad.status, 400);
  const spoof = await teacher.post('/assignments', form({ course_id: neet, title: 'Spoof', due_at: iso(DAY) }, { data: Buffer.from('not a pdf'), type: 'application/pdf', name: 'x.pdf' }, 'attachment'));
  assert.equal(spoof.status, 400);

  const c = await teacher.post('/assignments', form({ course_id: neet, batch_id: neetBatch, title: 'Kinematics sheet', max_marks: 10, due_at: iso(2 * DAY), allow_late: 'false' },
    { data: PDF, type: 'application/pdf', name: 'sheet.pdf' }, 'attachment'));
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const a = c.data;
  assert.equal(a.status, 'draft');
  assert.equal(a.has_attachment, true);

  // draft invisible to students (404, not 403)
  assert.equal((await student.get(`/student/assignments/${a.id}`)).status, 404);
  assert.equal((await student.get(`/assignments/${a.id}/attachment`)).status, 404);
  assert.equal((await teacher.post(`/assignments/${a.id}/close`)).status, 409);
  assert.equal((await teacher.post(`/assignments/${a.id}/publish`)).status, 200);

  // attachment: enrolled student OK (sandboxed), outsider 404
  const att = await student.get(`/assignments/${a.id}/attachment`, { raw: true });
  assert.equal(att.status, 200);
  assert.match(att.headers.get('content-security-policy') || '', /sandbox/);
  assert.equal(att.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await ananya.get(`/assignments/${a.id}/attachment`)).status, 404);
  assert.equal((await ananya.get(`/student/assignments/${a.id}`)).status, 404);
  assert.equal((await ananya.post(`/student/assignments/${a.id}/submit`, { text_answer: 'hi' })).status, 404);

  // submit: empty rejected, bad type rejected, oversize rejected
  assert.equal((await student.post(`/student/assignments/${a.id}/submit`, { text_answer: '  ' })).status, 400);
  const exe = await student.post(`/student/assignments/${a.id}/submit`, form({}, { data: Buffer.from('x'), type: 'text/html', name: 'a.html' }));
  assert.equal(exe.status, 400);
  const big = await student.post(`/student/assignments/${a.id}/submit`, form({}, { data: Buffer.concat([PDF, Buffer.alloc(26 * 1024 * 1024)]), type: 'application/pdf', name: 'big.pdf' }));
  assert.equal(big.status, 400);
  assert.match(big.error.message, /too large/);

  const s1 = await student.post(`/student/assignments/${a.id}/submit`, form({ text_answer: 'v = u + at' }, { data: PNG, type: 'image/png', name: 'work.png' }));
  assert.equal(s1.status, 200, JSON.stringify(s1.body));
  assert.equal(s1.data.state, 'submitted');
  assert.equal(s1.data.submission.is_late, false);
  const firstFile = srv.q.one('SELECT file_path FROM assignment_submissions WHERE id = ?', s1.data.submission.id).file_path;

  // resubmit replaces the file (old one deleted)
  const s2 = await student.post(`/student/assignments/${a.id}/submit`, form({ text_answer: 'v = u + at (corrected)' }, { data: PDF, type: 'application/pdf', name: 'work.pdf' }));
  assert.equal(s2.status, 200);
  assert.equal(s2.data.submission.id, s1.data.submission.id);
  for (let i = 0; i < 20 && fs.existsSync(path.join(srv.dir, 'uploads', firstFile)); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(!fs.existsSync(path.join(srv.dir, 'uploads', firstFile)), 'replaced file removed');

  // submission file: owner + teacher OK; other student / other teacher 404
  const subId = s2.data.submission.id;
  assert.equal((await student.get(`/submissions/${subId}/file`, { raw: true })).status, 200);
  assert.equal((await teacher.get(`/submissions/${subId}/file`, { raw: true })).status, 200);
  assert.equal((await aditya.get(`/submissions/${subId}/file`)).status, 404);
  assert.equal((await sneha.get(`/submissions/${subId}/file`)).status, 404);

  // submissions list includes pending students
  const subs = await teacher.get(`/assignments/${a.id}/submissions`);
  assert.equal(subs.status, 200);
  assert.equal(subs.data.stats.submitted, 1);
  assert.ok(subs.data.stats.pending >= 3);

  // grading: marks bounded, other teachers refused, student can't grade
  assert.equal((await teacher.post(`/submissions/${subId}/grade`, { marks: 11 })).status, 400);
  assert.equal((await sneha.post(`/submissions/${subId}/grade`, { marks: 5 })).status, 403);
  assert.equal((await student.post(`/submissions/${subId}/grade`, { marks: 10 })).status, 403);
  const g = await teacher.post(`/submissions/${subId}/grade`, { marks: 9, feedback: 'Neat work' });
  assert.equal(g.status, 200);
  assert.equal(g.data.status, 'graded');
  const n = srv.q.one("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND type = 'assignment_graded'", srv.q.userId('student@vidyora.local')).n;
  assert.ok(n >= 1);

  // graded → no resubmission; can't delete with submissions; close then submit refused
  assert.equal((await student.post(`/student/assignments/${a.id}/submit`, { text_answer: 'again' })).status, 409);
  assert.equal((await teacher.del(`/assignments/${a.id}`)).status, 409);
  assert.equal((await teacher.post(`/assignments/${a.id}/close`)).status, 200);
  assert.equal((await aditya.post(`/student/assignments/${a.id}/submit`, { text_answer: 'late' })).status, 409);

  // CSV export of grades (teacher scope)
  const csv = await teacher.get(`/exports/assignment-grades.csv?assignment_id=${a.id}`);
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Neat work/);
  assert.equal((await sneha.get(`/exports/assignment-grades.csv?assignment_id=${a.id}`)).status, 403);
});

test('late rules: allow_late=false → 409 after due; allow_late=true → accepted and flagged', async () => {
  const pcb = srv.q.courseId('class-11-12-medical-pcb');
  const mk = async (allowLate) => {
    const r = await teacher.post('/assignments', { course_id: pcb, title: `Past due ${allowLate}`, due_at: iso(-HOUR), allow_late: allowLate });
    assert.equal(r.status, 201);
    assert.equal((await teacher.post(`/assignments/${r.data.id}/publish`)).status, 200);
    return r.data.id;
  };
  const strict = await mk(false);
  const lenient = await mk(true);
  const s = await student.get(`/student/assignments/${strict}`);
  assert.equal(s.data.state, 'overdue');
  assert.equal(s.data.can_submit, false);
  assert.equal((await student.post(`/student/assignments/${strict}/submit`, { text_answer: 'late' })).status, 409);
  const ok = await student.post(`/student/assignments/${lenient}/submit`, { text_answer: 'late but here' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.submission.is_late, true);
  // returned → resubmission allowed again
  await teacher.post(`/submissions/${ok.data.submission.id}/grade`, { marks: 3, status: 'returned', feedback: 'Redo Q2' });
  assert.equal((await student.post(`/student/assignments/${lenient}/submit`, { text_answer: 'redone' })).status, 200);
  // draft with no submissions can be deleted
  const d = await teacher.post('/assignments', { course_id: pcb, title: 'Delete me', due_at: iso(DAY) });
  assert.equal((await teacher.del(`/assignments/${d.data.id}`)).status, 200);
});
