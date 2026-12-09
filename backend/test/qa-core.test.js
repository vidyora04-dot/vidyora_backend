// QA §31 — negative / edge-case tests for the core API and regression tests for the bugs fixed in the QA pass.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, PASSWORD, iso, HOUR, DAY } from './helpers.js';

let s; let sa; let admin; let teacher;
let seq = 0;
const uniq = (p = 'qa') => `${p}${Date.now().toString(36)}${(seq += 1)}`;

before(async () => {
  s = await startServer();
  sa = await s.as('superadmin@vidyora.local');
  admin = await s.as('admin@vidyora.local');
  teacher = await s.as('teacher@vidyora.local');
});
after(async () => { await s.close(); });

async function newUser(role = 'student', extra = {}) {
  const email = `${uniq(role)}@qa.example.in`;
  const r = await sa.post('/users', { name: 'QA Person', email, phone: '+91 98111 00000', password: PASSWORD, role, ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.data, email };
}

async function newBatch(extra = {}) {
  const r = await admin.post('/batches', { course_id: s.q.courseId('neet-complete'), name: uniq('Batch '), max_students: 6, status: 'active', ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.data;
}

// ---------------- pagination ----------------

test('pagination bounds: page=0, negative, non-numeric, limit=10000, and a huge page never 500 (regression)', async () => {
  for (const u of ['/users', '/courses', '/batches', '/classes', '/enquiries', '/audit-logs', '/notifications']) {
    let r = await sa.get(`${u}?page=0&limit=10000`);
    assert.equal(r.status, 200, u);
    assert.deepEqual([r.meta.page, r.meta.limit], [1, 100], u);
    r = await sa.get(`${u}?page=-3&limit=abc`);
    assert.deepEqual([r.status, r.meta.page, r.meta.limit], [200, 1, 20], u);
    // Used to fail with 500 "datatype mismatch" (OFFSET beyond a 64-bit integer).
    r = await sa.get(`${u}?page=99999999999999999999`);
    assert.equal(r.status, 200, `${u} → ${r.status} ${r.text.slice(0, 120)}`);
    assert.equal(r.meta.page, 1_000_000);
    assert.deepEqual(r.data, []);
  }
  const r = await sa.get('/users?page=2&limit=5');
  assert.equal(r.data.length, 5);
  const p1 = await sa.get('/users?page=1&limit=5');
  assert.ok(p1.data.every((u) => !r.data.some((v) => v.id === u.id)), 'pages must not overlap');
  assert.equal(r.meta.total, p1.meta.total);
});

test('id parameters must be plain positive integers (hex / exponent / fractions → 400, regression)', async () => {
  for (const bad of ['0x10', '1e2', '1.5', '-1', '0', 'abc', '99999999999999999999']) {
    const r = await sa.get(`/users/${bad}`);
    assert.equal(r.status, 400, `/users/${bad} → ${r.status}`);
    assert.equal(r.error.code, 'VALIDATION_ERROR');
  }
  assert.equal((await sa.get(`/users/${s.q.userId('admin@vidyora.local')}`)).status, 200);
  assert.equal((await sa.get('/users/999999')).status, 404);
  assert.equal((await sa.post('/batches', { course_id: '0x1', name: 'Hex batch' })).status, 400);
});

// ---------------- validation ----------------

test('validation: missing / wrong-type / oversized fields → 400 with details; extra fields are ignored', async () => {
  let r = await sa.post('/users', {});
  assert.equal(r.status, 400);
  assert.ok(Array.isArray(r.error.details) && r.error.details.length >= 4);
  assert.ok(['name', 'email', 'phone', 'password', 'role'].every((f) => r.error.details.some((d) => d.field === f)));

  r = await sa.post('/users', { name: 123, email: ['a@b.in'], phone: true, password: { a: 1 }, role: 'student' });
  assert.equal(r.status, 400);

  r = await sa.post('/courses', { category_id: 1, title: 'x'.repeat(151) });
  assert.equal(r.status, 400);
  r = await s.client().post('/public/enquiries', { name: 'Big Message', phone: '+91 99999 11111', message: 'm'.repeat(2001) });
  assert.equal(r.status, 400);
  r = await sa.req('POST', '/courses', undefined, { headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 400);
  const big = await fetch(`${s.base}/courses`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: sa.cookie, origin: s.origin }, body: JSON.stringify({ t: 'a'.repeat(1_100_000) }),
  });
  assert.equal(big.status, 400);
  const bad = await fetch(`${s.base}/courses`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: sa.cookie, origin: s.origin }, body: '{"a":' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, 'VALIDATION_ERROR');

  // Unknown / server-owned fields are stripped (no mass assignment).
  r = await sa.post('/courses', { category_id: 1, title: 'Mass Assignment Course', id: 1, created_at: '2000-01-01T00:00:00Z', is_admin: true });
  assert.equal(r.status, 201);
  assert.notEqual(r.data.id, 1);
  assert.notEqual(r.data.created_at, '2000-01-01T00:00:00Z');
  const reg = await s.client().post('/auth/register', { name: 'Role Hacker', email: `${uniq()}@qa.example.in`, phone: '+91 98111 22222', password: 'Passw0rd1', role: 'super_admin', role_id: 1, status: 'active' });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.role, 'student');
});

test('unicode and SQL-looking input is stored literally; LIKE wildcards in search are escaped', async () => {
  const name = "Robert'); DROP TABLE users;-- अनन्या 🎓";
  const u = await newUser('student', { name });
  const got = await sa.get(`/users/${u.id}`);
  assert.equal(got.data.name, name);
  assert.ok(s.q.one('SELECT COUNT(*) AS n FROM users').n > 5, 'users table intact');
  const found = await sa.get(`/users?search=${encodeURIComponent("'); DROP")}`);
  assert.ok(found.data.some((x) => x.id === u.id));
  // "%" and "_" are literals, not wildcards.
  assert.equal((await sa.get('/users?search=%25')).meta.total, 0);
  assert.equal((await sa.get('/users?search=_')).meta.total, 0);
  const longSearch = await sa.get(`/users?search=${'x'.repeat(5000)}`);
  assert.equal(longSearch.status, 200);
});

// ---------------- dates / timezone ----------------

test('dates: impossible calendar days and non-ISO strings are rejected; offset-less times are UTC (regression)', async () => {
  const batch = s.q.batchId('NEET 2027 – Batch A');
  for (const d of ['2026-02-30', '2026-02-31', '2026-13-01', '2027-02-29', '31/12/2026']) {
    const r = await admin.post('/batches', { course_id: s.q.courseId('neet-complete'), name: 'Bad date', start_date: d });
    assert.equal(r.status, 400, `start_date ${d} → ${r.status}`);
  }
  const leap = await admin.post('/batches', { course_id: s.q.courseId('neet-complete'), name: uniq('Leap '), start_date: '2028-02-29' });
  assert.equal(leap.status, 201);
  assert.equal(leap.data.start_date, '2028-02-29');

  for (const t of ['1', '12/10/2026', 'March 7 2027', '2026-12-10T25:00:00Z', '2026-02-30T10:00:00Z', 'now']) {
    const r = await admin.post('/classes', { batch_id: batch, title: 'Bad time', starts_at: t });
    assert.equal(r.status, 400, `starts_at ${t} → ${r.status} ${r.data?.starts_at}`);
  }
  // IST offset converts to UTC; a time without an offset is UTC whatever the server's local zone is.
  let r = await admin.post('/classes', { batch_id: batch, title: 'IST class', starts_at: '2027-01-15T17:00:00+05:30' });
  assert.equal(r.data.starts_at, '2027-01-15T11:30:00.000Z');
  r = await admin.post('/classes', { batch_id: batch, title: 'Offsetless class', starts_at: '2027-01-15T17:00' });
  assert.equal(r.status, 201);
  assert.equal(r.data.starts_at, '2027-01-15T17:00:00.000Z');
  r = await admin.post('/classes', { batch_id: batch, title: 'Compact offset', starts_at: '2027-01-15T17:00:00+0530' });
  assert.equal(r.data.starts_at, '2027-01-15T11:30:00.000Z');
  assert.equal(r.data.ends_at, '2027-01-15T12:30:00.000Z');
  assert.equal((await admin.get('/classes?from=yesterday')).status, 400);
  const win = await admin.get(`/classes?batch_id=${batch}&from=2027-01-15T11:00:00Z&to=2027-01-15T11:59:59Z`);
  assert.ok(win.data.some((c) => c.title === 'IST class') && !win.data.some((c) => c.title === 'Offsetless class'));
  // Notifications show IST wall-clock time.
  const n = s.q.one("SELECT body FROM notifications WHERE type = 'class_scheduled' AND title = 'New class: IST class'");
  assert.match(n.body, /5:00\s?pm IST/i);
});

// ---------------- duplicates & conflicts ----------------

test('duplicate creates → 409 CONFLICT (case-insensitive emails, slugs, subjects, enrolments)', async () => {
  const email = `${uniq('Dup')}@QA.example.in`;
  const r1 = await s.client().post('/auth/register', { name: 'Dup One', email, phone: '+91 98111 33333', password: 'Passw0rd1' });
  assert.equal(r1.status, 201);
  assert.equal(r1.data.email, email.toLowerCase());
  const r2 = await s.client().post('/auth/register', { name: 'Dup Two', email: email.toUpperCase(), phone: '+91 98111 33333', password: 'Passw0rd1' });
  assert.equal(r2.status, 409);
  assert.equal((await sa.post('/users', { name: 'Dup Three', email: email.toLowerCase(), phone: '+91 98111 33333', password: PASSWORD, role: 'student' })).status, 409);
  const u = await newUser();
  assert.equal((await sa.patch(`/users/${u.id}`, { email: 'admin@vidyora.local' })).status, 409);

  const slug = uniq('dup-slug-');
  assert.equal((await sa.post('/courses', { category_id: 1, title: 'Dup slug A', slug })).status, 201);
  assert.equal((await sa.post('/courses', { category_id: 1, title: 'Dup slug B', slug })).status, 409);
  const cid = s.q.courseId('neet-complete');
  assert.equal((await sa.post(`/courses/${cid}/subjects`, { name: 'physics' })).status, 409); // "Physics" exists

  const b = await newBatch();
  assert.equal((await admin.post(`/batches/${b.id}/enrollments`, { student_id: u.id })).status, 201);
  const again = await admin.post(`/batches/${b.id}/enrollments`, { student_id: u.id });
  assert.equal(again.status, 409);
  assert.equal(again.error.code, 'CONFLICT');
});

test('course slug from a non-Latin title is "course", then "course-2" (regression: was "-2")', async () => {
  const a = await sa.post('/courses', { category_id: 1, title: 'गणित कक्षा दस' });
  const b = await sa.post('/courses', { category_id: 1, title: 'विज्ञान कक्षा दस' });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.match(a.data.slug, /^course(-\d+)?$/);
  assert.match(b.data.slug, /^course-\d+$/);
  assert.notEqual(a.data.slug, b.data.slug);
});

test('concurrent double submits: exactly one wins (users, enquiry convert)', async () => {
  const email = `${uniq('race')}@qa.example.in`;
  const body = { name: 'Race User', email, phone: '+91 98111 44444', password: PASSWORD, role: 'student' };
  const rs = await Promise.all([sa.post('/users', body), sa.post('/users', body), sa.post('/users', body)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409]);

  const enq = await s.client().post('/public/enquiries', { name: 'Race Lead', phone: '+91 98111 55555', type: 'contact' });
  const conv = await Promise.all([1, 2].map((i) => admin.post(`/enquiries/${enq.data.id}/convert`, { email: `${uniq(`conv${i}`)}@qa.example.in` })));
  assert.deepEqual(conv.map((r) => r.status).sort(), [201, 409]);
});

// ---------------- capacity (max 6) ----------------

test('batch capacity: max 6, BATCH_FULL at the limit, concurrent enrolments never overfill', async () => {
  const jee = s.q.batchId('JEE 2027 – Alpha'); // seeded full (6/6)
  const u = await newUser();
  const full = await admin.post(`/batches/${jee}/enrollments`, { student_id: u.id });
  assert.equal(full.status, 409);
  assert.equal(full.error.code, 'BATCH_FULL');

  assert.equal((await admin.post('/batches', { course_id: s.q.courseId('neet-complete'), name: 'Seven', max_students: 7 })).status, 400);
  assert.equal((await admin.post('/batches', { course_id: s.q.courseId('neet-complete'), name: 'Zero', max_students: 0 })).status, 400);
  const b = await newBatch({ max_students: 2 });
  assert.equal(b.max_students, 2);
  const students = [];
  for (let i = 0; i < 4; i += 1) students.push(await newUser());
  assert.equal((await admin.post(`/batches/${b.id}/enrollments`, { student_id: students[0].id })).status, 201);
  const rs = await Promise.all(students.slice(1).map((st) => admin.post(`/batches/${b.id}/enrollments`, { student_id: st.id })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409]);
  assert.equal(s.q.one("SELECT COUNT(*) AS n FROM enrollments WHERE batch_id = ? AND status = 'active'", b.id).n, 2);
  // Cannot shrink below the active count; removing then re-enrolling reuses the row.
  assert.equal((await admin.patch(`/batches/${b.id}`, { max_students: 1 })).status, 409);
  const detail = await admin.get(`/batches/${b.id}`);
  const enr = detail.data.students.find((x) => x.id === students[0].id);
  assert.equal((await admin.del(`/enrollments/${enr.enrollment_id}`)).status, 200);
  assert.equal((await admin.post(`/batches/${b.id}/enrollments`, { student_id: students[0].id })).status, 201);
  assert.equal((await admin.post(`/batches/${b.id}/enrollments`, { student_id: s.q.userId('teacher@vidyora.local') })).status, 400); // not a student
  // Completed batches take no new students.
  assert.equal((await admin.patch(`/batches/${b.id}`, { status: 'completed' })).status, 200);
  const late = await newUser();
  assert.equal((await admin.post(`/batches/${b.id}/enrollments`, { student_id: late.id })).status, 409);
});

// ---------------- state transitions ----------------

test('inactive users: suspended cannot log in, live sessions end, cannot be enrolled or assigned', async () => {
  const blocked = await s.client().post('/auth/login', { email: 'vikram.joshi@example.in', password: PASSWORD });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get('set-cookie'), null);

  const st = await newUser();
  const c = await s.as(st.email);
  assert.equal((await c.get('/auth/me')).status, 200);
  assert.equal((await admin.patch(`/users/${st.id}`, { status: 'suspended' })).status, 200);
  assert.equal((await c.get('/auth/me')).status, 401);
  const b = await newBatch();
  assert.equal((await admin.post(`/batches/${b.id}/enrollments`, { student_id: st.id })).status, 400);

  const t = await newUser('teacher');
  assert.equal((await admin.patch(`/users/${t.id}`, { status: 'suspended' })).status, 200);
  assert.equal((await admin.patch(`/batches/${b.id}`, { teacher_id: t.id })).status, 400);
  assert.equal((await admin.post('/batches', { course_id: s.q.courseId('neet-complete'), name: 'Suspended T', teacher_id: t.id })).status, 400);
});

test('anonymized accounts cannot be re-activated, edited or given a password (regression)', async () => {
  const u = await newUser();
  assert.equal((await sa.post(`/users/${u.id}/anonymize`, {})).status, 200);
  assert.equal((await sa.post(`/users/${u.id}/anonymize`, {})).status, 409);
  assert.equal((await sa.patch(`/users/${u.id}`, { status: 'active' })).status, 409);
  assert.equal((await sa.patch(`/users/${u.id}`, { name: 'Back Again' })).status, 409);
  assert.equal((await sa.post(`/users/${u.id}/reset-password`, { new_password: 'NewPassw0rd' })).status, 409);
  const row = s.q.one('SELECT status, name FROM users WHERE id = ?', u.id);
  assert.equal(row.status, 'suspended');
  assert.match(row.name, /^Former user/);
});

test('deleted batches and classes: empty ones delete (then 404); ones with history → 409 (regression for classes)', async () => {
  const b = await newBatch();
  assert.equal((await admin.del(`/batches/${b.id}`)).status, 200);
  assert.equal((await admin.get(`/batches/${b.id}`)).status, 404);
  assert.equal((await admin.del(`/batches/${b.id}`)).status, 404);
  assert.equal((await admin.post(`/batches/${b.id}/enrollments`, { student_id: s.q.userId('student@vidyora.local') })).status, 404);
  assert.equal((await admin.post('/classes', { batch_id: b.id, title: 'Ghost class', starts_at: iso(DAY) })).status, 400);
  assert.equal((await admin.del(`/batches/${s.q.batchId('NEET 2027 – Batch A')}`)).status, 409);

  const neet = s.q.batchId('NEET 2027 – Batch A');
  const rohan = s.q.userId('student@vidyora.local');
  const c1 = await teacher.post('/classes', { batch_id: neet, title: 'Marked class', starts_at: iso(-2 * HOUR) });
  assert.equal((await teacher.put(`/classes/${c1.data.id}/attendance`, { records: [{ student_id: rohan, status: 'present' }] })).status, 200);
  const del = await teacher.del(`/classes/${c1.data.id}`);
  assert.equal(del.status, 409);
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM class_attendance WHERE class_id = ?', c1.data.id).n, 1);
  assert.equal((await teacher.patch(`/classes/${c1.data.id}`, { status: 'cancelled' })).status, 200);
  const c2 = await teacher.post('/classes', { batch_id: neet, title: 'Unmarked class', starts_at: iso(DAY) });
  assert.equal((await teacher.del(`/classes/${c2.data.id}`)).status, 200);
  assert.equal((await teacher.del(`/classes/${c2.data.id}`)).status, 404);
  // Attendance rules: only batch students, no duplicates, not on cancelled classes.
  assert.equal((await teacher.put(`/classes/${c1.data.id}/attendance`, { records: [{ student_id: rohan, status: 'present' }] })).status, 409);
  const c3 = await teacher.post('/classes', { batch_id: neet, title: 'Roster class', starts_at: iso(-HOUR) });
  const outsider = s.q.userId('ananya.reddy@example.in');
  assert.equal((await teacher.put(`/classes/${c3.data.id}/attendance`, { records: [{ student_id: outsider, status: 'present' }] })).status, 400);
  assert.equal((await teacher.put(`/classes/${c3.data.id}/attendance`, { records: [{ student_id: rohan, status: 'present' }, { student_id: rohan, status: 'absent' }] })).status, 400);
  assert.equal((await teacher.put(`/classes/${c3.data.id}/attendance`, { records: [{ student_id: rohan, status: 'excused' }] })).status, 400);
});

// ---------------- sessions, cookies, passwords ----------------

test('cookie flags: HttpOnly, SameSite=Lax, Path=/, ~8h expiry, not Secure outside production; logout clears it', async () => {
  const res = await fetch(`${s.base}/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: s.origin },
    body: JSON.stringify({ email: 'kavita.nair@vidyora.local', password: PASSWORD }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('vid_token='));
  assert.ok(cookie);
  assert.match(cookie, /; HttpOnly/i);
  assert.match(cookie, /; SameSite=Lax/i);
  assert.match(cookie, /; Path=\//i);
  assert.doesNotMatch(cookie, /; Secure/i);
  const exp = Date.parse(/Expires=([^;]+)/i.exec(cookie)[1]);
  assert.ok(Math.abs(exp - (Date.now() + 8 * HOUR)) < 5 * 60_000, 'expires in ~8h');
  const body = await res.json();
  assert.ok(!JSON.stringify(body).includes('password_hash') && !JSON.stringify(body).includes('token_version'));
  const out = await fetch(`${s.base}/auth/logout`, { method: 'POST', headers: { origin: s.origin, cookie: cookie.split(';')[0] } });
  assert.match(out.headers.getSetCookie().join(';'), /vid_token=;.*Expires=Thu, 01 Jan 1970/i);
});

test('token_version: logout, password change, role change and admin reset end other sessions', async () => {
  const u = await newUser();
  const a = await s.as(u.email);
  const copy = s.client();
  copy.cookie = a.cookie;
  assert.equal((await a.post('/auth/logout', {})).status, 200);
  assert.equal((await copy.get('/auth/me')).status, 401, 'copied cookie must die with logout');

  const d1 = await s.as(u.email);
  const d2 = await s.as(u.email);
  assert.equal((await d1.post('/auth/change-password', { current_password: PASSWORD, new_password: 'Changed123' })).status, 200);
  assert.equal((await d1.get('/auth/me')).status, 200, 'current session is kept');
  assert.equal((await d2.get('/auth/me')).status, 401, 'other device is signed out');

  const d3 = await s.as(u.email, 'Changed123');
  assert.equal((await sa.patch(`/users/${u.id}`, { role: 'teacher' })).status, 200);
  assert.equal((await d3.get('/auth/me')).status, 401);
  const d4 = await s.as(u.email, 'Changed123');
  assert.equal((await d4.get('/auth/me')).data.role, 'teacher');
  assert.equal((await admin.post(`/users/${u.id}/reset-password`, { new_password: 'AdminSet123' })).status, 200);
  assert.equal((await d4.get('/auth/me')).status, 401);
  // A forged token (wrong secret) and garbage cookies are 401, never 500.
  for (const v of ['garbage', 'a.b.c', 'eyJhbGciOiJub25lIn0.eyJzdWIiOjF9.']) {
    const c = s.client();
    c.cookie = `vid_token=${v}`;
    assert.equal((await c.get('/auth/me')).status, 401);
  }
});

test('change-password voids outstanding reset links (regression)', async () => {
  const u = await newUser();
  const { createPasswordReset } = await import('../src/modules/auth/auth.service.js');
  const { token } = createPasswordReset(u.email);
  const c = await s.as(u.email);
  assert.equal((await c.post('/auth/change-password', { current_password: PASSWORD, new_password: 'Chosen1234' })).status, 200);
  const r = await s.client().post('/auth/reset-password', { token, new_password: 'Attacker123' });
  assert.equal(r.status, 400);
  assert.equal((await s.client().post('/auth/login', { email: u.email, password: 'Chosen1234' })).status, 200);
});

test('password policy for new passwords: length, letter + digit, at most 72 bytes (regression), unicode ok', async () => {
  const reg = (password) => s.client().post('/auth/register', { name: 'Policy Test', email: `${uniq('pw')}@qa.example.in`, phone: '+91 98111 66666', password });
  for (const pw of ['abcdefgh', '12345678', 'short1', 'a1'.repeat(36) + 'x', `${'é'.repeat(36)}1`]) {
    assert.equal((await reg(pw)).status, 400, `password "${pw.slice(0, 20)}…" (${Buffer.byteLength(pw)} bytes)`);
  }
  assert.equal((await reg('a1'.repeat(36))).status, 201); // exactly 72 bytes
  const uni = `${uniq('uni')}@qa.example.in`;
  const r = await s.client().post('/auth/register', { name: 'यूनिकोड', email: uni, phone: '+91 98111 77777', password: 'पासवर्ड-abc-123' });
  assert.equal(r.status, 201);
  assert.equal((await s.client().post('/auth/login', { email: uni, password: 'पासवर्ड-abc-123' })).status, 200);
  // Change-password: wrong current → 400, same as current → 400, weak → 400.
  const c = await s.as(uni, 'पासवर्ड-abc-123');
  assert.equal((await c.post('/auth/change-password', { current_password: 'nope', new_password: 'Another123' })).status, 400);
  assert.equal((await c.post('/auth/change-password', { current_password: 'पासवर्ड-abc-123', new_password: 'पासवर्ड-abc-123' })).status, 400);
  assert.equal((await c.post('/auth/change-password', { current_password: 'पासवर्ड-abc-123', new_password: 'weakweak' })).status, 400);
});

test('login lockout: 5 failures lock the account (429 even with the right password); admin reset unlocks', async () => {
  const u = await newUser();
  const anon = s.client();
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await anon.post('/auth/login', { email: u.email, password: 'Wrong-pass-1' })).status);
  assert.deepEqual(codes, [401, 401, 401, 401, 429]);
  const locked = await anon.post('/auth/login', { email: u.email, password: PASSWORD });
  assert.equal(locked.status, 429);
  assert.equal(locked.error.code, 'RATE_LIMITED');
  assert.match(locked.error.message, /minute/);
  const acts = s.q.all("SELECT action FROM audit_logs WHERE user_id = ? AND action LIKE 'login.%'", u.id).map((r) => r.action);
  assert.ok(acts.includes('login.locked') && acts.includes('login.blocked') && acts.includes('login.failed'));
  assert.equal((await admin.post(`/users/${u.id}/reset-password`, { new_password: 'Unlock1234' })).status, 200);
  assert.equal((await anon.post('/auth/login', { email: u.email, password: 'Unlock1234' })).status, 200);
});

// ---------------- exports / calendar injection ----------------

test('CSV export: formula injection neutralised; numbers (incl. negative) unchanged (regression)', async () => {
  const { csvCell } = await import('../src/utils/csv.js');
  assert.equal(csvCell(-2), '-2');
  assert.equal(csvCell(-0.5), '-0.5');
  assert.equal(csvCell('-2+3'), "'-2+3");
  assert.equal(csvCell('=1+1'), "'=1+1");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');

  const evil = '=HYPERLINK("http://evil.example","click")';
  const r = await s.client().post('/public/enquiries', { name: '+Evil Name', phone: '+91 98111 88888', course_interest: '@SUM(1+1)', message: evil, type: 'contact' });
  assert.equal(r.status, 201);
  const res = await admin.get('/exports/enquiries.csv', { raw: true });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /attachment; filename="vidyora-enquiries-\d{4}-\d{2}-\d{2}\.csv"/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM');
  const text = bytes.toString('utf8');
  const line = text.split('\r\n').find((l) => l.includes('Evil Name'));
  assert.ok(line.includes("'+Evil Name"));
  assert.ok(line.includes("'@SUM(1+1)"));
  assert.ok(line.includes(`"'=HYPERLINK(""http://evil.example"",""click"")"`));
  assert.ok(!/(^|,)[=+@]/.test(line), 'no cell may start with a formula character');
  assert.ok(s.q.one("SELECT 1 AS x FROM audit_logs WHERE action = 'export.enquiries'"));
});

test('iCalendar: a bare CR/LF in a title cannot inject properties (regression)', async () => {
  const { icsEscape } = await import('../src/modules/calendar/calendar.service.js');
  assert.equal(icsEscape('a\rb\nc\r\nd'), 'a\\nb\\nc\\nd');
  assert.equal(icsEscape('x;y,z\\'), 'x\\;y\\,z\\\\');
  assert.equal(icsEscape('bell\u0007'), 'bell');

  const neet = s.q.batchId('NEET 2027 – Batch A');
  const r = await teacher.post('/classes', { batch_id: neet, title: 'Evil\rATTENDEE:mailto:x@evil.example\rX', starts_at: iso(2 * DAY) });
  assert.equal(r.status, 201);
  for (const c of [teacher, await s.as('student@vidyora.local')]) {
    const url = c === teacher ? '/classes/calendar.ics' : '/student/calendar.ics';
    const body = await (await c.get(url, { raw: true })).text();
    assert.ok(body.includes('SUMMARY:Evil\\nATTENDEE:mailto:x@evil.example\\nX'));
    const lines = body.split('\r\n');
    assert.ok(!lines.some((l) => /^ATTENDEE/i.test(l)), 'no injected property line');
    assert.ok(!/\r(?!\n)/.test(body), 'no bare CR');
  }
});

// ---------------- dashboards, enquiries, notifications, settings ----------------

test('teacher dashboard open_doubts matches the teacher\'s /doubts scope (regression)', async () => {
  // A NEET student in another teacher's NEET batch asks a doubt: not visible to teacher@ and not counted.
  const other = await newBatch({ teacher_id: s.q.userId('sneha.iyer@vidyora.local') });
  const st = await newUser();
  assert.equal((await admin.post(`/batches/${other.id}/enrollments`, { student_id: st.id })).status, 201);
  const sc = await s.as(st.email);
  assert.equal((await sc.post('/student/doubts', { course_id: s.q.courseId('neet-complete'), question: 'Out of scope doubt?' })).status, 201);
  const dash = await teacher.get('/dashboard/teacher');
  const list = await teacher.get('/doubts?status=open&limit=100');
  assert.equal(dash.data.open_doubts, list.meta.total);
  assert.ok(!list.data.some((d) => d.question === 'Out of scope doubt?'));
});

test('enquiries: public response leaks nothing; free_session needs an upcoming free class; temp password meets policy', async () => {
  const anon = s.client();
  const r = await anon.post('/public/enquiries', { name: 'Lead Person', phone: '+91 98111 99999', type: 'demo', status: 'converted', notes: 'x' });
  assert.equal(r.status, 201);
  assert.deepEqual(Object.keys(r.data).sort(), ['created_at', 'id', 'name', 'status', 'type']);
  assert.equal(r.data.status, 'new');
  const paid = s.q.one('SELECT id FROM live_classes WHERE is_free = 0 LIMIT 1').id;
  assert.equal((await anon.post('/public/enquiries', { name: 'Lead Person', phone: '+91 98111 99999', type: 'free_session', class_id: paid })).status, 400);
  assert.equal((await anon.post('/public/enquiries', { name: 'Lead Person', phone: 'not-a-phone' })).status, 400);
  assert.equal((await anon.post('/public/enquiries', { name: 'Lead Person', phone: '+91 98111 99999', type: 'spam' })).status, 400);

  const conv = await admin.post(`/enquiries/${r.data.id}/convert`, { email: `${uniq('lead')}@qa.example.in` });
  assert.equal(conv.status, 201);
  assert.match(conv.data.temp_password, /[A-Za-z]/);
  assert.match(conv.data.temp_password, /[0-9]/);
  assert.ok(Buffer.byteLength(conv.data.temp_password) <= 72);
  assert.equal((await s.client().post('/auth/login', { email: conv.data.user.email, password: conv.data.temp_password })).status, 200);
  assert.equal((await admin.patch(`/enquiries/${r.data.id}`, { status: 'archived' })).status, 400);
  assert.equal((await admin.patch(`/enquiries/${r.data.id}`, {})).status, 400);
});

test('broadcast links must stay inside /portal/ (no dot segments, regression); settings reject null minutes', async () => {
  for (const link of ['/portal/../api/v1/users', '/portal/./x', '/portal/a/..', '/portal/%2e%2e/admin', 'https://evil.example/portal/', '//evil.example/portal/', 'javascript:alert(1)']) {
    const r = await admin.post('/notifications/broadcast', { title: 'Bad link', audience: 'all_teachers', link });
    assert.equal(r.status, 400, link);
  }
  const ok = await admin.post('/notifications/broadcast', { title: 'Good link', audience: 'all_teachers', link: '/portal/teacher/tests.html?x=1#top' });
  assert.equal(ok.status, 201);
  assert.ok(ok.data.recipients >= 1);
  assert.equal((await admin.post('/notifications/broadcast', { title: 'No batch', audience: 'batch' })).status, 400);

  assert.equal((await sa.put('/settings', { reminder_minutes_before: null })).status, 400);
  assert.equal((await sa.put('/settings', { reminder_minutes_before: true })).status, 400);
  assert.equal((await sa.put('/settings', { reminder_minutes_before: 1441 })).status, 400);
  const set = await sa.put('/settings', { reminder_minutes_before: '45' });
  assert.equal(set.status, 200);
  assert.equal(set.data.reminder_minutes_before, '45');
  assert.equal((await sa.put('/settings', { unknown_key: 'x' })).status, 400);
  assert.equal((await sa.put('/settings', { youtube_url: 'javascript:alert(1)' })).status, 400);
  const pub = await s.client().get('/public/settings');
  assert.ok(!('reminder_minutes_before' in pub.data));
});

test('a batch with history cannot move to another course (regression); empty batches can', async () => {
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const r = await admin.patch(`/batches/${neet}`, { course_id: s.q.courseId('jee-main-advanced') });
  assert.equal(r.status, 409);
  assert.equal(s.q.one('SELECT course_id FROM batches WHERE id = ?', neet).course_id, s.q.courseId('neet-complete'));
  const b = await newBatch();
  const moved = await admin.patch(`/batches/${b.id}`, { course_id: s.q.courseId('jee-main-advanced') });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.course_title, 'JEE Main & Advanced');
});

test('fuzz: wrong-typed bodies and queries on every core write endpoint → 4xx, never 500', async () => {
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const cls = s.q.one('SELECT id FROM live_classes WHERE batch_id = ? LIMIT 1', neet).id;
  const uid = s.q.userId('kabir.malhotra@example.in');
  const enq = s.q.one('SELECT id FROM enquiries LIMIT 1').id;
  const obj = { $gt: '' };
  const fields = ['name', 'email', 'phone', 'password', 'role', 'status', 'title', 'slug', 'category_id', 'course_id', 'batch_id', 'teacher_id',
    'student_id', 'subject_id', 'max_students', 'start_date', 'starts_at', 'duration_min', 'meeting_url', 'is_free', 'is_active', 'fee', 'records',
    'permissions', 'notes', 'audience', 'link', 'body', 'current_password', 'new_password', 'token', 'question', 'org_name', 'headline', 'subjects', 'to', 'type'];
  const garbage = Object.fromEntries(fields.map((f) => [f, obj]));
  const writes = [
    ['POST', '/auth/register'], ['POST', '/auth/login'], ['PATCH', '/auth/me'], ['POST', '/auth/change-password'],
    ['POST', '/auth/forgot-password'], ['POST', '/auth/reset-password'], ['PUT', '/auth/me/teacher-profile'],
    ['POST', '/users'], ['PATCH', `/users/${uid}`], ['POST', `/users/${uid}/reset-password`], ['PUT', `/users/${s.q.userId('teacher@vidyora.local')}/teacher-profile`],
    ['PUT', `/roles/${s.q.roleId('teacher')}/permissions`], ['POST', '/courses'], ['PATCH', '/courses/1'], ['POST', '/courses/1/subjects'],
    ['POST', '/batches'], ['PATCH', `/batches/${neet}`], ['POST', `/batches/${neet}/enrollments`],
    ['POST', '/classes'], ['PATCH', `/classes/${cls}`], ['PUT', `/classes/${cls}/attendance`],
    ['POST', '/public/enquiries'], ['PATCH', `/enquiries/${enq}`], ['POST', `/enquiries/${enq}/convert`],
    ['POST', '/notifications/broadcast'], ['PUT', '/settings'], ['POST', '/email/test'], ['POST', '/student/doubts'],
  ];
  const bad = [];
  for (const [m, u] of writes) {
    for (const body of [garbage, [garbage], { ...garbage, name: 'x'.repeat(10_000) }]) {
      const r = await sa.req(m, u, body);
      if (r.status >= 500 || r.status < 400) bad.push(`${m} ${u} → ${r.status} ${r.text.slice(0, 100)}`);
    }
  }
  for (const u of ['/users', '/courses', '/batches', '/classes', '/enquiries', '/audit-logs', '/notifications', '/reports/overview', '/student/classes', '/exports/attendance.csv']) {
    for (const q of ['status[a]=1', 'role[]=x&role[]=y', 'batch_id[$gt]=0', 'days=0', 'days=366', 'unread=maybe', 'scope=all', 'from=2026-02-30', 'user_id=1;DROP']) {
      const r = await sa.get(`${u}?${q}`);
      if (r.status >= 500) bad.push(`GET ${u}?${q} → ${r.status}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('reports, audit and notifications filters behave and validate', async () => {
  assert.equal((await sa.get('/reports/overview?days=0')).status, 400);
  assert.equal((await sa.get('/reports/overview?days=366')).status, 400);
  const rep = await sa.get('/reports/overview?days=7');
  assert.equal(rep.status, 200);
  assert.equal(rep.data.registrations_by_day.length, 8);
  assert.ok(rep.data.registrations_by_day.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)));
  const sid = s.q.userId('superadmin@vidyora.local');
  const logs = await sa.get(`/audit-logs?user_id=${sid}&action=login&limit=5`);
  assert.equal(logs.status, 200);
  assert.ok(logs.data.length >= 1 && logs.data.every((l) => l.user_id === sid && l.action.startsWith('login')));
  assert.ok(logs.data.every((l) => !JSON.stringify(l.meta ?? '').match(/password|token/i)));
  // "%" in the action prefix is literal.
  assert.equal((await sa.get('/audit-logs?action=%25')).meta.total, 0);
  const n = await sa.get('/notifications?unread=1');
  assert.ok(n.data.every((x) => x.is_read === false));
  assert.equal(typeof n.meta.unread_count, 'number');
  assert.equal((await sa.get('/notifications?unread=maybe')).status, 400);
});
