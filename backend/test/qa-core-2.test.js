// QA §31 (second pass) — enterprise behaviour: change-password throttle, timetable tabs, closed batches, safe role
// changes, protected deletes, outbox pagination. Separate file = separate process, so the per-IP login limiter is fresh.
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

test('change-password: 5 wrong current passwords in 15 min → 429 (audited); a success or admin reset clears it', async () => {
  const u = await newUser();
  const c = await s.as(u.email);
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await c.post('/auth/change-password', { current_password: `Wrong-${i}-pass`, new_password: 'Fresh12345' })).status);
  assert.deepEqual(codes, [400, 400, 400, 400, 400]);
  const blocked = await c.post('/auth/change-password', { current_password: PASSWORD, new_password: 'Fresh12345' });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.error.code, 'RATE_LIMITED');
  const acts = s.q.all("SELECT action FROM audit_logs WHERE user_id = ? AND action LIKE 'password.change%'", u.id).map((r) => r.action);
  assert.equal(acts.filter((a) => a === 'password.change.failed').length, 5);
  assert.ok(acts.includes('password.change.blocked'));
  assert.ok(bcryptStill(u.id), 'password unchanged while throttled');
  // An admin reset lifts the throttle.
  assert.equal((await admin.post(`/users/${u.id}/reset-password`, { new_password: 'AdminSet123' })).status, 200);
  const c2 = await s.as(u.email, 'AdminSet123');
  assert.equal((await c2.post('/auth/change-password', { current_password: 'AdminSet123', new_password: 'Fresh12345' })).status, 200);
  // Failures are per account: another user is unaffected.
  const other = await s.as((await newUser()).email);
  assert.equal((await other.post('/auth/change-password', { current_password: PASSWORD, new_password: 'Other12345' })).status, 200);
});
function bcryptStill(userId) {
  return s.q.one("SELECT COUNT(*) AS n FROM audit_logs WHERE user_id = ? AND action = 'password.change'", userId).n === 0;
}

test('student timetable: each class is in exactly one tab; future cancelled classes are upcoming, never past', async () => {
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const fut = await admin.post('/classes', { batch_id: neet, title: 'Future cancelled', starts_at: iso(3 * DAY) });
  assert.equal((await admin.patch(`/classes/${fut.data.id}`, { status: 'cancelled' })).status, 200);
  const old = await admin.post('/classes', { batch_id: neet, title: 'Old cancelled', starts_at: iso(-3 * DAY) });
  assert.equal((await admin.patch(`/classes/${old.data.id}`, { status: 'cancelled' })).status, 200);
  const st = await s.as('student@vidyora.local');
  const up = (await st.get('/student/classes?scope=upcoming')).data;
  const past = (await st.get('/student/classes?scope=past')).data;
  const upF = up.find((c) => c.id === fut.data.id);
  assert.ok(upF && upF.status === 'cancelled' && upF.can_join === false);
  assert.ok(!past.some((c) => c.id === fut.data.id));
  assert.ok(past.some((c) => c.id === old.data.id) && !up.some((c) => c.id === old.data.id));
  const now = Date.now();
  assert.ok(past.every((c) => c.status === 'completed' || Date.parse(c.ends_at) < now));
  assert.ok(!up.some((c) => past.some((p) => p.id === c.id)));
  // The dashboard's "upcoming" list stays actionable (no cancelled classes).
  const dash = await st.get('/student/dashboard');
  assert.ok(dash.data.upcoming_classes.every((c) => c.status !== 'cancelled'));
});

test('attendance only once a class has started; no classes in completed batches (409)', async () => {
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const rohan = s.q.userId('student@vidyora.local');
  const fut = await teacher.post('/classes', { batch_id: neet, title: 'Tomorrow class', starts_at: iso(DAY) });
  const put = (id) => teacher.put(`/classes/${id}/attendance`, { records: [{ student_id: rohan, status: 'present' }] });
  const r = await put(fut.data.id);
  assert.equal(r.status, 409);
  assert.match(r.error.message, /started/);
  assert.equal((await teacher.post(`/classes/${fut.data.id}/start`, {})).status, 200); // started early → allowed
  assert.equal((await put(fut.data.id)).status, 200);

  const b = await newBatch({ status: 'completed' });
  assert.equal((await admin.post('/classes', { batch_id: b.id, title: 'Too late', starts_at: iso(DAY) })).status, 409);
  const moving = await admin.post('/classes', { batch_id: neet, title: 'Mover class', starts_at: iso(DAY) });
  assert.equal((await admin.patch(`/classes/${moving.data.id}`, { batch_id: b.id })).status, 409);
  assert.equal((await admin.patch(`/classes/${moving.data.id}`, { title: 'Still editable' })).status, 200);
});

test('role changes never leave dangling ownership: teacher with open batches / student with enrolments → 409', async () => {
  const t = await newUser('teacher');
  const b = await newBatch({ teacher_id: t.id });
  const r = await sa.patch(`/users/${t.id}`, { role: 'student' });
  assert.equal(r.status, 409);
  assert.ok(r.error.message.includes(b.name));
  assert.equal(s.q.one('SELECT r.key FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?', t.id).key, 'teacher');
  assert.equal((await admin.patch(`/batches/${b.id}`, { status: 'completed' })).status, 200); // completed batches keep history
  assert.equal((await sa.patch(`/users/${t.id}`, { role: 'student' })).status, 200);

  const st = await newUser();
  const b2 = await newBatch();
  const e = await admin.post(`/batches/${b2.id}/enrollments`, { student_id: st.id });
  assert.equal((await sa.patch(`/users/${st.id}`, { role: 'teacher' })).status, 409);
  assert.equal((await admin.del(`/enrollments/${e.data.id}`)).status, 200);
  assert.equal((await sa.patch(`/users/${st.id}`, { role: 'teacher' })).status, 200);
});

test('DELETE /users/:id: 409 for accounts with academic records, plain delete only for clean accounts', async () => {
  for (const email of ['student@vidyora.local', 'teacher@vidyora.local']) {
    const r = await sa.del(`/users/${s.q.userId(email)}`);
    assert.equal(r.status, 409, email);
    assert.match(r.error.message, /anonymize/i);
    assert.ok(Array.isArray(r.error.details) && r.error.details.length >= 1);
  }
  const st = await newUser();
  const b = await newBatch();
  const e = await admin.post(`/batches/${b.id}/enrollments`, { student_id: st.id });
  assert.equal((await admin.del(`/enrollments/${e.data.id}`)).status, 200);
  assert.equal((await sa.del(`/users/${st.id}`)).status, 409, 'even a removed enrolment is history');
  assert.equal((await sa.post(`/users/${st.id}/anonymize`, {})).status, 200);
  const clean = await newUser();
  assert.equal((await sa.del(`/users/${clean.id}`)).status, 200);
  assert.equal((await sa.get(`/users/${clean.id}`)).status, 404);
});

test('email outbox pagination behaves like every other list (page=0 → 1, limit clamped)', async () => {
  const r = await sa.get('/email/outbox?page=0&limit=10000');
  assert.equal(r.status, 200);
  assert.deepEqual([r.meta.page, r.meta.limit], [1, 100]);
  const r2 = await sa.get('/email/outbox?page=abc&limit=-1');
  assert.deepEqual([r2.status, r2.meta.page, r2.meta.limit], [200, 1, 20]);
  assert.equal((await sa.get('/email/outbox?kind=spam')).status, 400);
});

// ---------------- frontend QA requests (additive fields / params) ----------------

test('enquiries: free_session rows carry class_title / class_starts_at in the list and GET /enquiries/:id', async () => {
  const free = s.q.one("SELECT id, title, starts_at FROM live_classes WHERE is_free = 1 AND status = 'scheduled' AND starts_at > ? ORDER BY starts_at LIMIT 1", new Date().toISOString());
  const r = await s.client().post('/public/enquiries', { name: 'Free Seeker', phone: '+91 98222 00000', type: 'free_session', class_id: free.id });
  assert.equal(r.status, 201);
  assert.ok(!('class_title' in r.data), 'public response unchanged');
  const list = await admin.get('/enquiries?type=free_session&limit=100');
  const row = list.data.find((e) => e.id === r.data.id);
  assert.equal(row.class_title, free.title);
  assert.equal(row.class_starts_at, free.starts_at);
  const plain = (await admin.get('/enquiries?type=contact&limit=5')).data[0];
  assert.equal(plain.class_title, null);
  assert.equal(plain.class_starts_at, null);
  assert.ok(list.data.every((e, i, a) => i === 0 || a[i - 1].created_at >= e.created_at), 'newest first');
  assert.equal(list.meta.total, s.q.one("SELECT COUNT(*) AS n FROM enquiries WHERE type = 'free_session'").n);
  const one = await admin.get(`/enquiries/${r.data.id}`);
  assert.equal(one.status, 200);
  assert.equal(one.data.class_title, free.title);
  assert.equal(one.data.phone, '+91 98222 00000');
  assert.equal((await admin.get('/enquiries/999999')).status, 404);
  assert.equal((await admin.get('/enquiries/abc')).status, 400);
  assert.equal((await teacher.get(`/enquiries/${r.data.id}`)).status, 403);
  assert.equal((await s.client().get(`/enquiries/${r.data.id}`)).status, 401);
  const patched = await admin.patch(`/enquiries/${r.data.id}`, { status: 'contacted' });
  assert.equal(patched.data.class_title, free.title);
});

test('GET /users list returns avatar_url / has_avatar like GET /users/:id (never the storage path)', async () => {
  const tid = s.q.userId('teacher@vidyora.local');
  s.q.run("UPDATE users SET avatar_path = 'avatars/qa-test.png' WHERE id = ?", tid);
  const list = await admin.get('/users?role=teacher&limit=100');
  const t = list.data.find((u) => u.id === tid);
  assert.equal(t.avatar_url, `/api/v1/avatars/${tid}`);
  assert.equal(t.has_avatar, true);
  const other = list.data.find((u) => u.id !== tid);
  assert.equal(other.avatar_url, null);
  assert.equal(other.has_avatar, false);
  assert.ok(list.data.every((u) => !('avatar_path' in u) && !('password_hash' in u) && !('token_version' in u)));
  const one = await admin.get(`/users/${tid}`);
  assert.equal(one.data.avatar_url, t.avatar_url);
  assert.equal(one.data.has_avatar, true);
  s.q.run('UPDATE users SET avatar_path = NULL WHERE id = ?', tid);
});

test('GET /classes?sort=asc|desc orders by starts_at (default asc); other values → 400', async () => {
  const asc = (await admin.get('/classes?limit=100')).data;
  const ascExplicit = (await admin.get('/classes?limit=100&sort=asc')).data;
  const desc = (await admin.get('/classes?limit=100&sort=desc')).data;
  assert.ok(asc.length > 3);
  assert.deepEqual(ascExplicit.map((c) => c.id), asc.map((c) => c.id));
  assert.ok(asc.every((c, i, a) => i === 0 || a[i - 1].starts_at <= c.starts_at));
  assert.ok(desc.every((c, i, a) => i === 0 || a[i - 1].starts_at >= c.starts_at));
  assert.equal(desc[0].starts_at, asc[asc.length - 1].starts_at);
  const page1 = (await admin.get('/classes?limit=3&sort=desc')).data;
  assert.deepEqual(page1.map((c) => c.id), desc.slice(0, 3).map((c) => c.id));
  for (const bad of ['DESC', 'random', 'starts_at', '1']) assert.equal((await admin.get(`/classes?sort=${bad}`)).status, 400, bad);
  const tDesc = (await teacher.get('/classes?limit=100&sort=desc')).data;
  const tid = s.q.userId('teacher@vidyora.local');
  assert.ok(tDesc.length && tDesc.every((c) => c.teacher_id === tid), 'teacher scope unchanged');
});
