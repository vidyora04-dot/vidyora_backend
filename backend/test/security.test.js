// §25 security & privacy + review fixes (HIGH 1–2, MED 3–7, LOW 8–12) regression tests.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer, Client, iso, DAY, HOUR, MIN, PASSWORD } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

let srv; let admin; let superadmin; let teacher;
before(async () => {
  delete process.env.DEV_RESET_LINKS;
  srv = await startServer();
  [admin, superadmin, teacher] = await Promise.all([
    srv.as('admin@vidyora.local'), srv.as('superadmin@vidyora.local'), srv.as('teacher@vidyora.local'),
  ]);
});
after(() => srv.close());

const cloneSession = (c) => { const x = new Client(srv.base); x.cookie = c.cookie; return x; };

test('CSRF: cross-origin or header-less state-changing requests with a session are rejected (JSON + multipart)', async () => {
  const evil = { headers: { origin: 'https://evil.example' } };
  let r = await teacher.post('/notifications/read-all', undefined, evil);
  assert.equal(r.status, 403);
  assert.match(r.error.message, /CSRF/);
  const fd = new FormData();
  fd.append('title', 'x');
  fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'a.pdf');
  r = await teacher.post('/materials/upload', fd, evil);
  assert.equal(r.status, 403, 'multipart covered');
  // no Origin and no Referer, but a session cookie → rejected
  const res = await fetch(`${srv.base}/notifications/read-all`, { method: 'POST', headers: { cookie: teacher.cookie } });
  assert.equal(res.status, 403);
  // same-origin Referer is accepted
  const ok = await fetch(`${srv.base}/notifications/read-all`, { method: 'POST', headers: { cookie: teacher.cookie, referer: `${srv.origin}/portal/x.html` } });
  assert.equal(ok.status, 200);
  // GET is exempt; anonymous public POST without Origin (no cookie) still works
  assert.equal((await teacher.get('/auth/me', evil)).status, 200);
  const pub = await fetch(`${srv.base}/public/enquiries`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Test Parent', phone: '+91 98000 11111', message: 'Hello', type: 'contact' }) });
  assert.equal(pub.status, 201);
});

test('security headers per area: CSP, frame-ancestors none, Permissions-Policy, X-Request-Id', async () => {
  const api = await fetch(`${srv.base}/health`);
  const body = await api.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.db, 'ok');
  assert.match(body.version, /^\d+\.\d+\.\d+/);
  assert.match(api.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(api.headers.get('permissions-policy'), /geolocation=\(\)/);
  assert.equal(api.headers.get('x-frame-options'), 'DENY');
  assert.ok(api.headers.get('x-request-id'));
  const echoed = await fetch(`${srv.base}/health`, { headers: { 'x-request-id': 'abc-123' } });
  assert.equal(echoed.headers.get('x-request-id'), 'abc-123');

  const site = await fetch(`${srv.origin}/`);
  assert.match(site.headers.get('content-security-policy'), /frame-src[^;]*https:\/\/www\.youtube-nocookie\.com/);
  const portal = await fetch(`${srv.origin}/portal/login.html`);
  const pcsp = portal.headers.get('content-security-policy');
  assert.match(pcsp, /media-src[^;]*blob:/);
  assert.ok(!/youtube-nocookie/.test(pcsp), 'youtube frames are website-only');
});

test('HIGH 1: no dev reset link by default; placeholder JWT secret refused; DB file is 0600', async () => {
  const r = await srv.client().post('/auth/forgot-password', { email: 'student@vidyora.local' });
  assert.equal(r.status, 200);
  assert.ok(!('dev_reset_url' in (r.data || {})));
  assert.ok(!JSON.stringify(r.body).includes('token='));

  for (const secret of ['change-me-to-a-long-random-string', 'secret']) {
    assert.throws(() => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', "await import('./src/config/env.js')", '--input-type=module'], {
      cwd: ROOT, stdio: 'pipe', env: { ...process.env, NODE_ENV: 'development', JWT_SECRET: secret, DB_PATH: path.join(srv.dir, 'x.db') },
    }), `JWT_SECRET=${secret} must be refused`);
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(srv.dir, 'test.db')).mode & 0o077, 0, 'db not group/world readable');
  }
});

test('HIGH 1: 500 responses hide the raw message unless NODE_ENV=development AND DEV_ERRORS=1', () => {
  const script = `
    const { errorHandler } = await import('./src/middleware/errorHandler.js');
    let out; const res = { headersSent: false, status() { return this; }, json(b) { out = b; return this; } };
    console.error = () => {};
    errorHandler(new Error('SELECT * FROM users leaked'), { method: 'GET', originalUrl: '/x?token=abc' }, res, () => {});
    process.stdout.write(out.error.message);`;
  const run = (env) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], {
    cwd: ROOT, stdio: 'pipe', env: { ...process.env, JWT_SECRET: 'test-only-secret-0123456789abcdef0123456789abcdef', DB_PATH: path.join(srv.dir, 'err.db'), ...env },
  }).toString();
  assert.equal(run({ NODE_ENV: 'test', DEV_ERRORS: '1' }), 'Something went wrong');
  assert.equal(run({ NODE_ENV: 'development', DEV_ERRORS: '' }), 'Something went wrong');
  assert.match(run({ NODE_ENV: 'development', DEV_ERRORS: '1' }), /leaked/);
});

test('HIGH 2: token_version — password change, logout and suspension end other sessions', async () => {
  const a = await srv.as('kabir.malhotra@example.in');
  const stolen = cloneSession(a);
  assert.equal((await stolen.get('/auth/me')).status, 200);
  const ch = await a.post('/auth/change-password', { current_password: PASSWORD, new_password: 'Newpass123' });
  assert.equal(ch.status, 200);
  assert.equal((await stolen.get('/auth/me')).status, 401, 'old token revoked');
  assert.equal((await a.get('/auth/me')).status, 200, 'current session re-issued');
  // weak NEW password rejected
  assert.equal((await a.post('/auth/change-password', { current_password: 'Newpass123', new_password: 'abcdefgh' })).status, 400);

  const b = await srv.as('saanvi.joshi@example.in');
  const b2 = cloneSession(b);
  await b.post('/auth/logout');
  assert.equal((await b2.get('/auth/me')).status, 401, 'logout ends all sessions');

  const c = await srv.as('nikhil.rao@example.in');
  assert.equal((await admin.patch(`/users/${srv.q.userId('nikhil.rao@example.in')}`, { status: 'suspended' })).status, 200);
  assert.equal((await c.get('/auth/me')).status, 401);
});

test('login lockout after repeated failures (429), counters reset on success', async () => {
  const cl = srv.client();
  for (let i = 0; i < 4; i++) assert.equal((await cl.post('/auth/login', { email: 'pooja.yadav@example.in', password: 'wrong-pass1' })).status, 401);
  assert.ok([401, 429].includes((await cl.post('/auth/login', { email: 'pooja.yadav@example.in', password: 'wrong-pass1' })).status));
  const locked = await cl.post('/auth/login', { email: 'pooja.yadav@example.in', password: PASSWORD });
  assert.equal(locked.status, 429);
  assert.ok(srv.q.one("SELECT COUNT(*) AS n FROM audit_logs WHERE action LIKE 'login.%'").n >= 5);
  srv.q.run("UPDATE users SET locked_until = NULL WHERE email = 'pooja.yadav@example.in'");
  assert.equal((await cl.post('/auth/login', { email: 'pooja.yadav@example.in', password: PASSWORD })).status, 200);
  assert.equal(srv.q.one("SELECT failed_logins FROM users WHERE email = 'pooja.yadav@example.in'").failed_logins, 0);
});

test('GET /auth/me/export: own data only, no secrets; POST /users/:id/anonymize', async () => {
  const st = await srv.as('student@vidyora.local');
  const ex = await st.get('/auth/me/export');
  assert.equal(ex.status, 200);
  assert.match(ex.headers.get('content-disposition'), /attachment/);
  const txt = ex.text;
  assert.ok(txt.includes('student@vidyora.local'));
  assert.ok(!/password_hash|token_version|\$2[aby]\$/.test(txt));
  assert.ok(!txt.includes('aditya.singh@example.in'), 'no other students');

  const id = srv.q.userId('lakshmi.menon@example.in');
  assert.equal((await admin.post(`/users/${id}/anonymize`)).status, 403, 'super admin only (users.delete)');
  const an = await superadmin.post(`/users/${id}/anonymize`);
  assert.equal(an.status, 200);
  const u = srv.q.one('SELECT name, email, phone, status, anonymized_at FROM users WHERE id = ?', id);
  assert.match(u.name, /^Former user/);
  assert.ok(u.email.endsWith('@invalid.local'));
  assert.equal(u.phone, null);
  assert.equal(u.status, 'suspended');
  assert.ok(u.anonymized_at);
  assert.equal((await superadmin.post(`/users/${id}/anonymize`)).status, 409);
  assert.equal((await srv.client().post('/auth/login', { email: 'lakshmi.menon@example.in', password: PASSWORD })).status, 401);
  assert.equal((await superadmin.post(`/users/${srv.q.userId('superadmin@vidyora.local')}/anonymize`)).status, 403);
});

test('MED 4: teachers do not get emails of students outside their own batches in test results', async () => {
  const neet = srv.q.courseId('neet-complete');
  const testId = srv.q.one("SELECT id FROM tests WHERE title LIKE 'Breathing%'").id;
  const other = Number(srv.q.run("INSERT INTO batches (course_id, name, teacher_id, max_students, status) VALUES (?, 'NEET Other', ?, 6, 'active')",
    neet, srv.q.userId('sneha.iyer@vidyora.local')).lastInsertRowid);
  const meera = srv.q.userId('meera.pillai@example.in');
  srv.q.run("INSERT INTO enrollments (batch_id, student_id, status) VALUES (?, ?, 'active')", other, meera);
  srv.q.run(`INSERT INTO test_attempts (test_id, student_id, status, started_at, submitted_at, answers, score, max_score, correct, wrong, unanswered)
             VALUES (?, ?, 'submitted', ?, ?, '{}', 0, 32, 0, 0, 8)`, testId, meera, iso(-HOUR), iso(-HOUR + MIN));
  const r = await teacher.get(`/tests/${testId}/results`);
  assert.equal(r.status, 200);
  const rows = r.data.attempts || r.data.results || r.data;
  const m = rows.find((x) => x.student_id === meera);
  assert.equal(m.email, null);
  assert.ok(rows.some((x) => x.student_id !== meera && x.email));
  const adm = await admin.get(`/tests/${testId}/results`);
  assert.ok((adm.data.attempts || adm.data.results || adm.data).find((x) => x.student_id === meera).email);
});

test('MED 5: answers_visibility — never / after_close / immediately', async () => {
  const neet = srv.q.courseId('neet-complete');
  const neetBatch = srv.q.batchId('NEET 2027 – Batch A');
  const st = await srv.as('ishita.banerjee@example.in');
  const mk = async (mode) => {
    const t = (await teacher.post('/tests', { course_id: neet, batch_id: neetBatch, title: `Vis ${mode}`, duration_min: 10, answers_visibility: mode })).data;
    assert.equal(t.answers_visibility, mode);
    await teacher.post(`/tests/${t.id}/questions`, { question: '2 + 2 = ?', options: ['3', '4'], correct_index: 1 });
    assert.equal((await teacher.post(`/tests/${t.id}/publish`)).status, 200);
    const a = await st.post(`/student/tests/${t.id}/start`);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal((await st.post(`/student/tests/${t.id}/submit`, { answers: {} })).status, 200);
    return t.id;
  };
  const reveal = async (id) => (await st.get(`/student/tests/${id}/result`)).data;
  const after = await mk('after_close');
  let r = await reveal(after);
  assert.equal(r.test.answers_visible, false);
  assert.ok(r.questions.every((q) => q.correct_index === undefined || q.correct_index === null));
  await teacher.post(`/tests/${after}/close`);
  r = await reveal(after);
  assert.equal(r.test.answers_visible, true);
  assert.ok(r.questions.every((q) => Number.isInteger(q.correct_index)));
  const never = await mk('never');
  await teacher.post(`/tests/${never}/close`);
  r = await reveal(never);
  assert.equal(r.test.answers_visible, false);
  assert.ok(!JSON.stringify(r.questions).includes('correct_index":1'));
  r = await reveal(await mk('immediately'));
  assert.equal(r.test.answers_visible, true);
});

test('MED 6 / LOW 10: batch delete 409 with history; course delete blocked by recordings and removes files', async () => {
  const neetBatch = srv.q.batchId('NEET 2027 – Batch A');
  const del = await admin.del(`/batches/${neetBatch}`);
  assert.equal(del.status, 409);

  const recCourse = srv.q.one('SELECT course_id FROM recordings LIMIT 1')?.course_id;
  if (recCourse) assert.equal((await admin.del(`/courses/${recCourse}`)).status, 409);

  const cat = srv.q.one('SELECT id FROM categories LIMIT 1').id;
  const course = await admin.post('/courses', { category_id: cat, title: 'Temp Course For Delete', slug: 'temp-course-del', level: 'Class 9', fee: 0 });
  assert.equal(course.status, 201, JSON.stringify(course.body));
  const fd = new FormData();
  fd.append('course_id', String(course.data.id));
  fd.append('title', 'Temp notes');
  fd.append('file', new Blob([PDF], { type: 'application/pdf' }), 'temp.pdf');
  const m = await admin.post('/materials/upload', fd);
  assert.equal(m.status, 201, JSON.stringify(m.body));
  const rel = srv.q.one('SELECT file_path FROM materials WHERE id = ?', m.data.id).file_path;
  const abs = path.join(srv.dir, 'uploads', rel);
  assert.ok(fs.existsSync(abs));
  assert.equal((await admin.del(`/courses/${course.data.id}`)).status, 200);
  for (let i = 0; i < 20 && fs.existsSync(abs); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(!fs.existsSync(abs), 'stored file removed with the course');
});

test('LOW 11: converted_user_id is set and blocks a second conversion', async () => {
  const e = srv.q.one("SELECT id FROM enquiries WHERE status = 'new' AND email IS NOT NULL LIMIT 1");
  const r = await admin.post(`/enquiries/${e.id}/convert`, { email: 'converted.parent@example.in', password: 'Welcome123' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(srv.q.one('SELECT converted_user_id FROM enquiries WHERE id = ?', e.id).converted_user_id);
  assert.equal((await admin.post(`/enquiries/${e.id}/convert`, { email: 'second.try@example.in', password: 'Welcome123' })).status, 409);
});

test('LOW 12: broadcast links portal-relative only; dashboard upcoming includes live classes', async () => {
  const bad = await admin.post('/notifications/broadcast', { title: 'Hello all', audience: 'all_students', link: 'https://evil.example/' });
  assert.equal(bad.status, 400);
  const js = await admin.post('/notifications/broadcast', { title: 'Hello all', audience: 'all_students', link: 'javascript:alert(1)' });
  assert.equal(js.status, 400);
  assert.equal((await admin.post('/notifications/broadcast', { title: 'Hello all', audience: 'all_students', link: '/portal/student/tests.html' })).status, 201);

  const neetBatch = srv.q.batchId('NEET 2027 – Batch A');
  const id = Number(srv.q.run(`INSERT INTO live_classes (batch_id, title, starts_at, duration_min, status, meeting_url, created_by)
    VALUES (?, 'Running right now', ?, 180, 'live', 'https://zoom.example.com/j/123', ?)`, neetBatch, iso(-2 * HOUR), srv.q.userId('teacher@vidyora.local')).lastInsertRowid);
  const d = await admin.get('/dashboard/admin');
  assert.ok(d.data.upcoming_classes.some((c) => c.id === id), 'live class listed');
  // MED 3: student class lists never carry the external link
  const st = await srv.as('student@vidyora.local');
  const list = await st.get('/student/classes');
  const row = list.data.find((c) => c.id === id);
  assert.ok(row);
  assert.ok(!JSON.stringify(list.body).includes('zoom.example.com'));
  assert.equal(row.join_url, null);
  assert.equal(row.meeting_provider, 'external', 'external-link class is labelled external (without the link)');
  const dash = await st.get('/student/dashboard');
  assert.ok(!JSON.stringify(dash.body).includes('zoom.example.com'));
  const ics = await st.get('/student/calendar.ics');
  assert.ok(!ics.text.includes('zoom.example.com'));
  const join = await st.post(`/student/classes/${id}/join`);
  assert.equal(join.status, 200);
  assert.equal(join.data.join_url, 'https://zoom.example.com/j/123');
});

test('PII: public teachers expose no contact data; students never see other students\' contacts', async () => {
  const r = await fetch(`${srv.base}/public/teachers`);
  const body = await r.text();
  assert.equal(r.status, 200);
  const list = JSON.parse(body).data;
  assert.ok(list.length >= 4);
  assert.ok(!/email|phone|password|@vidyora\.local|\+91/.test(body));
  const st = await srv.as('student@vidyora.local');
  for (const p of ['/student/dashboard', '/student/courses', '/student/classes', '/student/doubts', '/student/assignments', '/student/tests']) {
    const res = await st.get(p);
    assert.equal(res.status, 200, p);
    assert.ok(!/@example\.in/.test(res.text), `${p} leaks another student's email`);
  }
});
