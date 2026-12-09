// §32 QA — RBAC + object-scope matrix for the learning & media modules.
// Every row: one endpoint on one concrete object of the NEET batch (teacher@ owns it, student@ is enrolled), checked for
// anon · student (enrolled) · other-batch student · teacher (owner) · other teacher · admin · super_admin.
// `undefined` = not asserted for that role (a success that would mutate shared fixtures).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, iso, MIN, DAY } from './helpers.js';

const SAMPLE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'fixtures', 'sample-lesson.webm'));
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6364f8ffff3f0005fe02fea7d6a4a10000000049454e44ae426082', 'hex');

let s;
const R = {};
const o = {};
before(async () => {
  // AI: a key is configured (conversation endpoints are reachable) but nothing here calls the upstream API.
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-matrix-0000000000000000000';
  process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:9';
  s = await startServer();
  R.anon = s.client();
  [R.student, R.ostudent, R.teacher, R.oteacher, R.admin, R.super] = await Promise.all(
    ['student@vidyora.local', 'ananya.reddy@example.in', 'teacher@vidyora.local', 'sneha.iyer@vidyora.local', 'admin@vidyora.local',
      'superadmin@vidyora.local'].map((e) => s.as(e)),
  );
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const course = s.q.courseId('neet-complete');
  const fd = (fields, field, name, type, data) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
    f.append(field, new Blob([data], { type }), name);
    return f;
  };

  const t = (await R.teacher.post('/tests', { course_id: course, batch_id: neet, title: 'Matrix test', duration_min: 30 })).data;
  await R.teacher.post(`/tests/${t.id}/questions`, { question: 'Matrix question?', options: ['a', 'b'], correct_index: 0 });
  await R.teacher.post(`/tests/${t.id}/publish`);
  o.test = t.id;

  const a = await R.teacher.post('/assignments', fd({ course_id: course, batch_id: neet, title: 'Matrix assignment', due_at: iso(2 * DAY) }, 'attachment', 'brief.pdf', 'application/pdf', PDF));
  assert.equal(a.status, 201, JSON.stringify(a.body));
  o.assignment = a.data.id;
  await R.teacher.post(`/assignments/${o.assignment}/publish`);
  const sub = await R.student.post(`/student/assignments/${o.assignment}/submit`, fd({ text_answer: 'My work' }, 'file', 'work.pdf', 'application/pdf', PDF));
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  o.submission = sub.data.submission.id;

  const m = await R.teacher.post('/materials/upload', fd({ course_id: course, title: 'Matrix notes' }, 'file', 'notes.pdf', 'application/pdf', PDF));
  assert.equal(m.status, 201, JSON.stringify(m.body));
  o.material = m.data.id;

  const d = await R.student.post('/student/doubts', fd({ course_id: course, question: 'Matrix doubt question?' }, 'image', 'q.png', 'image/png', PNG));
  assert.equal(d.status, 201, JSON.stringify(d.body));
  o.doubt = d.data.id;

  const rec = await R.teacher.post('/recordings/upload', fd({ batch_id: neet, title: 'Matrix recording' }, 'file', 'lesson.webm', 'video/webm', SAMPLE));
  assert.equal(rec.status, 201, JSON.stringify(rec.body));
  o.recording = rec.data.id;

  o.class = (await R.teacher.post('/classes', { batch_id: neet, title: 'Matrix class', starts_at: iso(5 * MIN), duration_min: 60 })).data.id;
  o.conv = (await R.student.post('/ai/conversations', { course_id: course })).data.id;
});
after(async () => { await s.close(); });

// [method, path(), body?, {anon, student, ostudent, teacher, oteacher, admin, super}]
const X = (anon, student, ostudent, teacher, oteacher, admin, sup) => ({ anon, student, ostudent, teacher, oteacher, admin, super: sup });
const MATRIX = [
  // tests
  ['GET', () => '/tests', null, X(401, 403, 403, 200, 200, 200, 200)],
  ['GET', () => `/tests/${o.test}`, null, X(401, 403, 403, 200, 403, 200, 200)],
  ['GET', () => `/tests/${o.test}/results`, null, X(401, 403, 403, 200, 403, 200, 200)],
  ['PATCH', () => `/tests/${o.test}`, { title: 'Hijacked title' }, X(401, 403, 403, undefined, 403, undefined, undefined)],
  ['POST', () => `/tests/${o.test}/close`, {}, X(401, 403, 403, undefined, 403, undefined, undefined)],
  ['DELETE', () => `/tests/${o.test}`, null, X(401, 403, 403, undefined, 403, undefined, undefined)],
  ['GET', () => '/student/tests', null, X(401, 200, 200, 403, 403, 403, 200)],
  ['POST', () => `/student/tests/${o.test}/start`, {}, X(401, 200, 404, 403, 403, 403, undefined)],
  ['PUT', () => `/student/tests/${o.test}/answers`, { answers: {} }, X(401, 200, 404, 403, 403, 403, undefined)],
  ['GET', () => `/student/tests/${o.test}/result`, null, X(401, 409, 404, 403, 403, 403, undefined)],
  // assignments
  ['GET', () => '/assignments', null, X(401, 403, 403, 200, 200, 200, 200)],
  ['GET', () => `/assignments/${o.assignment}`, null, X(401, 403, 403, 200, 403, 200, 200)],
  ['GET', () => `/assignments/${o.assignment}/submissions`, null, X(401, 403, 403, 200, 403, 200, 200)],
  ['PATCH', () => `/assignments/${o.assignment}`, { title: 'Hijacked' }, X(401, 403, 403, undefined, 403, undefined, undefined)],
  ['DELETE', () => `/assignments/${o.assignment}`, null, X(401, 403, 403, 409, 403, 409, 409)],
  ['POST', () => `/submissions/${o.submission}/grade`, { marks: 1 }, X(401, 403, 403, undefined, 403, undefined, undefined)],
  ['GET', () => `/assignments/${o.assignment}/attachment`, null, X(401, 200, 404, 200, 404, 200, 200)],
  ['GET', () => `/submissions/${o.submission}/file`, null, X(401, 200, 404, 200, 404, 200, 200)],
  ['GET', () => `/student/assignments/${o.assignment}`, null, X(401, 200, 404, 403, 403, 403, undefined)],
  ['POST', () => `/student/assignments/${o.assignment}/submit`, { text_answer: 'Sneaky' }, X(401, undefined, 404, 403, 403, 403, undefined)],
  // materials
  ['GET', () => '/materials', null, X(401, 403, 403, 200, 200, 200, 200)],
  ['GET', () => `/materials/${o.material}/file`, null, X(401, 200, 403, 200, 403, 200, 200)],
  ['DELETE', () => `/materials/${o.material}`, null, X(401, 403, 403, undefined, 403, undefined, undefined)],
  // doubts
  ['GET', () => '/doubts', null, X(401, 403, 403, 200, 200, 200, 200)],
  ['GET', () => `/doubts/${o.doubt}/attachment`, null, X(401, 200, 404, 200, 404, 200, 200)],
  ['GET', () => `/doubts/${o.doubt}/answer-attachment`, null, X(401, 404, 404, 404, 404, 404, 404)],
  ['POST', () => `/doubts/${o.doubt}/answer`, { answer: 'Hijacked answer' }, X(401, 403, 403, undefined, 403, undefined, undefined)],
  // recordings
  ['GET', () => '/recordings', null, X(401, 403, 403, 200, 200, 200, 200)],
  ['GET', () => '/recordings/storage', null, X(401, 403, 403, 200, 200, 200, 200)],
  ['GET', () => `/recordings/${o.recording}`, null, X(401, 200, 403, 200, 403, 200, 200)],
  ['GET', () => `/recordings/${o.recording}/stream`, null, X(401, 200, 403, 200, 403, 200, 200)],
  ['GET', () => `/recordings/${o.recording}/views`, null, X(401, 403, 403, 200, 403, 200, 200)],
  ['PATCH', () => `/recordings/${o.recording}`, { title: 'Hijacked' }, X(401, 403, 403, undefined, 403, undefined, undefined)],
  ['PATCH', () => `/recordings/${o.recording}`, { visibility: 'public' }, X(401, 403, 403, 403, 403, undefined, undefined)],
  ['DELETE', () => `/recordings/${o.recording}`, null, X(401, 403, 403, undefined, 403, undefined, undefined)],
  ['POST', () => `/recordings/${o.recording}/abort`, {}, X(401, 403, 403, 409, 403, 409, 409)],
  // creator only — 403 even for admins (§27)
  ['POST', () => `/recordings/${o.recording}/complete`, {}, X(401, 403, 403, 409, 403, 403, 403)],
  ['PUT', () => `/recordings/${o.recording}/chunks/0`, null, X(401, 403, 403, 409, 403, 403, 403)],
  ['POST', () => `/recordings/${o.recording}/youtube`, { title: 'Matrix', privacy: 'private', checklist: { teacher_consent: true, no_student_personal_data: true, not_paid_content: true } },
    X(401, 403, 403, 403, 403, 409, 409)],
  ['GET', () => '/student/recordings', null, X(401, 200, 200, 403, 403, 403, 200)],
  // live
  ['GET', () => '/live/config', null, X(401, 200, 200, 200, 200, 200, 200)],
  ['GET', () => `/live/classes/${o.class}`, null, X(401, 200, 403, 200, 403, 200, 200)],
  ['GET', () => `/classes/${o.class}/chat`, null, X(401, 200, 403, 200, 403, 200, 200)],
  ['GET', () => `/classes/${o.class}/participation`, null, X(401, 403, 403, 200, 403, 200, 200)],
  ['GET', () => '/settings/media', null, X(401, 403, 403, 403, 403, 403, 200)],
  // AI (IDOR on conversations)
  ['GET', () => '/ai/status', null, X(401, 200, 200, 200, 200, 200, 200)],
  ['GET', () => `/ai/conversations/${o.conv}`, null, X(401, 200, 404, 404, 404, 404, 404)],
  ['POST', () => `/ai/conversations/${o.conv}/escalate`, {}, X(401, undefined, 404, 403, 403, 403, 404)],
  ['DELETE', () => `/ai/conversations/${o.conv}`, null, X(401, undefined, 404, 404, 404, 404, 404)],
  ['GET', () => '/ai/usage', null, X(401, 403, 403, 403, 403, 403, 200)],
  ['PUT', () => '/ai/settings', { ai_daily_limit_student: 20 }, X(401, 403, 403, 403, 403, 403, 200)],
  // YouTube
  ['GET', () => '/youtube/status', null, X(401, 403, 403, 403, 403, 403, 200)],
  ['PUT', () => '/youtube/config', { client_id: 'matrix-client-id.apps', client_secret: 'matrix-secret-0000' }, X(401, 403, 403, 403, 403, 403, undefined)],
  ['GET', () => '/youtube/connect?format=json', null, X(401, 403, 403, 403, 403, 403, 409)],
  ['POST', () => '/youtube/disconnect', {}, X(401, 403, 403, 403, 403, 403, 200)],
  ['GET', () => '/public/videos', null, X(200, 200, 200, 200, 200, 200, 200)],
];

const ROLES = ['anon', 'student', 'ostudent', 'teacher', 'oteacher', 'admin', 'super'];

test('RBAC + object scope matrix (learning & media)', async () => {
  const failures = [];
  for (const [method, p, body, exp] of MATRIX) {
    for (const role of ROLES) {
      const want = exp[role];
      if (want === undefined) continue;
      const url = p();
      const opts = method === 'PUT' && url.includes('/chunks/') ? { headers: { 'content-type': 'application/octet-stream' } } : {};
      const r = await R[role].req(method, url, body ?? undefined, opts);
      if (r.status !== want) failures.push(`${method} ${url} as ${role}: expected ${want}, got ${r.status} ${r.error?.message ?? ''}`);
      if (r.status >= 400 && r.headers.get('content-type')?.includes('json')) {
        // denials never leak stored paths or other users' data
        if (/uploads\/|file_path/.test(r.text)) failures.push(`${method} ${url} as ${role}: leaks a storage path`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('student views never expose file paths, emails or other students', async () => {
  const views = [
    await R.student.get(`/recordings/${o.recording}`), await R.student.get('/student/recordings'),
    await R.student.get(`/student/assignments/${o.assignment}`), await R.student.get(`/classes/${o.class}/chat`),
    await R.student.get(`/live/classes/${o.class}`),
  ];
  for (const v of views) {
    assert.equal(v.status, 200);
    assert.doesNotMatch(v.text, /file_path|@example\.in|@vidyora\.local|recordings\/[0-9a-f-]{36}/);
  }
});
