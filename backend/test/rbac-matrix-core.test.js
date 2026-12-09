// QA §31 — systematic RBAC matrix for the CORE API (auth, users, roles, catalog, batches, classes, attendance,
// enquiries, dashboard, student, audit, notifications, reports, settings, calendar, profiles, exports, email, public)
// plus object-level scope (teacher → own batches, student → own enrolments) and IDOR attempts.
//
// Mutating endpoints are called with an empty/invalid body or a non-existent id (999999): authorization runs before
// validation and lookups, so a denied role gets 401/403 while an allowed role gets 2xx/400/404 — never 401/403/5xx.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, iso, HOUR } from './helpers.js';

let s;
const C = {}; // clients by role
const ROLES = ['anon', 'student', 'teacher', 'admin', 'super_admin'];
const X = 999999; // id that never exists

before(async () => {
  s = await startServer();
  C.anon = s.client();
  C.student = await s.as('student@vidyora.local');
  C.teacher = await s.as('teacher@vidyora.local');
  C.admin = await s.as('admin@vidyora.local');
  C.super_admin = await s.as('superadmin@vidyora.local');
});
after(async () => { await s.close(); });

const ANY = ROLES; // public
const AUTH = ['student', 'teacher', 'admin', 'super_admin'];
const STAFF = ['teacher', 'admin', 'super_admin'];
const ADMINS = ['admin', 'super_admin'];
const SUPER = ['super_admin'];
const STUDENT = ['student', 'super_admin']; // super_admin implicitly holds every permission (incl. student.self)
const TEACHER = ['teacher', 'super_admin']; // dashboard.teacher

// [method, path, allowed roles, body?]
const MATRIX = () => [
  // public
  ['GET', '/health', ANY],
  ['GET', '/public/categories', ANY],
  ['GET', '/public/courses?category=school', ANY],
  ['GET', '/public/courses/neet-complete', ANY],
  ['GET', '/public/free-sessions', ANY],
  ['GET', '/public/settings', ANY],
  ['GET', '/public/teachers', ANY],
  ['POST', '/public/enquiries', ANY, {}],
  ['GET', `/avatars/${X}`, ANY],
  // auth (self)
  ['GET', '/auth/me', AUTH],
  ['PATCH', '/auth/me', AUTH, {}],
  ['POST', '/auth/change-password', AUTH, {}],
  ['GET', '/auth/me/export', AUTH],
  ['GET', '/auth/me/teacher-profile', ['teacher']],
  ['PUT', '/auth/me/teacher-profile', ['teacher'], {}],
  ['PUT', '/auth/me/avatar', AUTH, {}],
  ['DELETE', '/auth/me/avatar', AUTH],
  // users
  ['GET', '/users', ADMINS],
  ['GET', `/users/${X}`, ADMINS],
  ['GET', `/users/${X}/progress`, ADMINS],
  ['POST', '/users', ADMINS, {}],
  ['PATCH', `/users/${X}`, ADMINS, { name: 'Nobody Here' }],
  ['POST', `/users/${X}/reset-password`, ADMINS, {}],
  ['PUT', `/users/${X}/teacher-profile`, ADMINS, {}],
  ['DELETE', `/users/${X}`, SUPER],
  ['POST', `/users/${X}/anonymize`, SUPER, {}],
  // roles
  ['GET', '/roles', ADMINS],
  ['GET', '/permissions', ADMINS],
  ['PUT', `/roles/${X}/permissions`, SUPER, { permissions: [] }],
  // catalog
  ['GET', '/categories', STAFF],
  ['GET', '/courses', STAFF],
  ['GET', `/courses/${X}`, STAFF],
  ['POST', '/courses', ADMINS, {}],
  ['PATCH', `/courses/${X}`, ADMINS, { title: 'Nothing' }],
  ['DELETE', `/courses/${X}`, ADMINS],
  ['POST', `/courses/${X}/subjects`, ADMINS, { name: 'Nothing' }],
  ['DELETE', `/subjects/${X}`, ADMINS],
  // batches & enrolments
  ['GET', '/batches', STAFF],
  ['GET', `/batches/${X}`, STAFF],
  ['GET', `/batches/${X}/progress`, STAFF],
  ['POST', '/batches', ADMINS, {}],
  ['PATCH', `/batches/${X}`, ADMINS, { name: 'Nothing' }],
  ['DELETE', `/batches/${X}`, ADMINS],
  ['POST', `/batches/${X}/enrollments`, ADMINS, { student_id: X }],
  ['DELETE', `/enrollments/${X}`, ADMINS],
  // classes & attendance & calendar
  ['GET', '/classes', STAFF],
  ['GET', '/classes/calendar.ics', STAFF],
  ['POST', '/classes', STAFF, {}],
  ['PATCH', `/classes/${X}`, STAFF, { title: 'Nothing' }],
  ['POST', `/classes/${X}/start`, STAFF, {}],
  ['POST', `/classes/${X}/end`, STAFF, {}],
  ['DELETE', `/classes/${X}`, STAFF],
  ['GET', `/classes/${X}/attendance`, STAFF],
  ['PUT', `/classes/${X}/attendance`, STAFF, {}],
  // student self-service
  ['GET', '/student/dashboard', STUDENT],
  ['GET', '/student/courses', STUDENT],
  ['GET', '/student/classes?scope=past', STUDENT],
  ['GET', '/student/materials', STUDENT],
  ['GET', '/student/doubts', STUDENT],
  ['POST', '/student/doubts', STUDENT, {}],
  ['GET', '/student/attendance', STUDENT],
  ['GET', '/student/progress', STUDENT],
  ['GET', '/student/calendar.ics', STUDENT],
  ['POST', `/student/classes/${X}/join`, STUDENT, {}],
  // enquiries
  ['GET', '/enquiries', ADMINS],
  ['PATCH', `/enquiries/${X}`, ADMINS, { status: 'contacted' }],
  ['POST', `/enquiries/${X}/convert`, ADMINS, {}],
  // dashboards
  ['GET', '/dashboard/admin', ADMINS],
  ['GET', '/dashboard/teacher', TEACHER],
  // audit
  ['GET', '/audit-logs', SUPER],
  // notifications
  ['GET', '/notifications', AUTH],
  ['POST', '/notifications/read-all', AUTH, {}],
  ['POST', `/notifications/${X}/read`, AUTH, {}],
  ['POST', '/notifications/broadcast', STAFF, {}],
  // reports & settings
  ['GET', '/reports/overview', ADMINS],
  ['GET', '/settings', SUPER],
  ['PUT', '/settings', SUPER, {}],
  // exports
  ['GET', '/exports/users.csv', ADMINS],
  ['GET', '/exports/enquiries.csv', ADMINS],
  ['GET', '/exports/attendance.csv', STAFF],
  ['GET', `/exports/test-results.csv?test_id=${X}`, STAFF],
  ['GET', `/exports/assignment-grades.csv?assignment_id=${X}`, STAFF],
  // email (settings.manage)
  ['GET', '/email/status', SUPER],
  ['GET', '/email/outbox', SUPER],
  ['GET', `/email/outbox/${X}`, SUPER],
  ['POST', '/email/test', SUPER, {}],
];

test('RBAC matrix: every core endpoint × {anonymous, student, teacher, admin, super_admin}', async () => {
  const failures = [];
  let checked = 0;
  for (const [method, url, allowed, body] of MATRIX()) {
    for (const role of ROLES) {
      const r = await C[role].req(method, url, body);
      checked += 1;
      const isAllowed = allowed.includes(role);
      let okStatus;
      if (r.status >= 500) okStatus = false;
      else if (isAllowed) okStatus = r.status !== 401 && r.status !== 403;
      else okStatus = role === 'anon' ? r.status === 401 : r.status === 403;
      // Error envelope on every JSON failure.
      if (r.status >= 400 && r.body && (r.body.success !== false || !r.body.error?.code)) okStatus = false;
      if (!okStatus) failures.push(`${role.padEnd(11)} ${method} ${url} → ${r.status} (${isAllowed ? 'allowed' : 'denied'}) ${r.text.slice(0, 120)}`);
    }
  }
  assert.ok(checked >= 425, `matrix too small: ${checked}`);
  assert.deepEqual(failures, [], `RBAC mismatches:\n${failures.join('\n')}`);
});

test('allowed GETs answer 2xx with the success envelope; list endpoints carry meta {page, limit, total}', async () => {
  const lists = ['/users', '/courses', '/batches', '/classes', '/enquiries', '/audit-logs', '/notifications', '/student/materials', '/email/outbox'];
  for (const u of lists) {
    const r = await C.super_admin.get(u);
    assert.equal(r.status, 200, u);
    assert.equal(r.body.success, true, u);
    assert.ok(Array.isArray(r.data), u);
    assert.deepEqual(Object.keys(r.meta).filter((k) => ['page', 'limit', 'total'].includes(k)).sort(), ['limit', 'page', 'total'], u);
  }
  for (const u of ['/auth/me', '/dashboard/admin', '/reports/overview', '/settings', '/roles', '/permissions', '/categories']) {
    const r = await C.super_admin.get(u);
    assert.equal(r.status, 200, u);
    assert.equal(r.body.success, true, u);
  }
});

// ---------------- object-level scope ----------------

test('teacher scope: other teachers\' batches/classes are refused (403), lists are filtered', async () => {
  const t = C.teacher;
  const jee = s.q.batchId('JEE 2027 – Alpha');
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const jeeClass = s.q.one('SELECT id FROM live_classes WHERE batch_id = ? ORDER BY id LIMIT 1', jee).id;
  const jeeStudent = s.q.userId('ananya.reddy@example.in');

  assert.equal((await t.get(`/batches/${neet}`)).status, 200);
  for (const [m, u, b] of [
    ['GET', `/batches/${jee}`], ['GET', `/batches/${jee}/progress`],
    ['PATCH', `/classes/${jeeClass}`, { title: 'Hijacked class' }], ['POST', `/classes/${jeeClass}/start`, {}],
    ['POST', `/classes/${jeeClass}/end`, {}], ['DELETE', `/classes/${jeeClass}`],
    ['GET', `/classes/${jeeClass}/attendance`], ['PUT', `/classes/${jeeClass}/attendance`, { records: [{ student_id: jeeStudent, status: 'absent' }] }],
    ['POST', '/classes', { batch_id: jee, title: 'Sneaky class', starts_at: iso(HOUR) }],
    ['POST', '/notifications/broadcast', { title: 'Hello there', audience: 'batch', batch_id: jee }],
    ['POST', '/notifications/broadcast', { title: 'Hello there', audience: 'all_students' }],
    ['GET', `/exports/attendance.csv?batch_id=${jee}`],
  ]) {
    const r = await t.req(m, u, b);
    assert.equal(r.status, 403, `${m} ${u} → ${r.status} ${r.text.slice(0, 120)}`);
  }
  // Nothing changed.
  assert.notEqual(s.q.one('SELECT title FROM live_classes WHERE id = ?', jeeClass).title, 'Hijacked class');
  assert.equal(s.q.one("SELECT COUNT(*) AS n FROM live_classes WHERE title = 'Sneaky class'").n, 0);

  const tid = s.q.userId('teacher@vidyora.local');
  const cls = await t.get(`/classes?batch_id=${jee}&limit=100`);
  assert.equal(cls.status, 200);
  assert.equal(cls.data.length, 0, 'filtering by a foreign batch must not reveal its classes');
  const all = await t.get('/classes?limit=100');
  assert.ok(all.data.length > 0 && all.data.every((c) => c.teacher_id === tid));
  const ics = await t.get('/classes/calendar.ics', { raw: true });
  const body = await ics.text();
  assert.ok(!body.includes(`UID:class-${jeeClass}@`), 'teacher calendar must not include other batches');
});

test('student scope: only own enrolments; IDOR on classes, courses, notifications is refused', async () => {
  const st = C.student;
  const me = s.q.userId('student@vidyora.local');
  const jee = s.q.batchId('JEE 2027 – Alpha');
  const jeeCourse = s.q.courseId('jee-main-advanced');
  const jeeClass = s.q.one('SELECT id FROM live_classes WHERE batch_id = ? ORDER BY id LIMIT 1', jee).id;

  assert.equal((await st.post(`/student/classes/${jeeClass}/join`, {})).status, 403);
  assert.equal((await st.get(`/student/materials?course_id=${jeeCourse}`)).status, 403);
  assert.equal((await st.post('/student/doubts', { course_id: jeeCourse, question: 'Can I ask here?' })).status, 403);

  // Another user's notification → 404 (indistinguishable from a missing one); it stays unread.
  const other = s.q.userId('admin@vidyora.local');
  const nid = Number(s.q.run("INSERT INTO notifications (user_id, type, title) VALUES (?, 'announcement', 'Private')", other).lastInsertRowid);
  assert.equal((await st.post(`/notifications/${nid}/read`, {})).status, 404);
  assert.equal(s.q.one('SELECT is_read FROM notifications WHERE id = ?', nid).is_read, 0);
  const mine = await st.get('/notifications?limit=100');
  assert.ok(mine.data.every((n) => n.id !== nid));

  // Lists only show own data.
  const courses = await st.get('/student/courses');
  const myBatches = s.q.all("SELECT batch_id FROM enrollments WHERE student_id = ? AND status = 'active'", me).map((r) => r.batch_id).sort();
  assert.deepEqual(courses.data.map((c) => c.batch_id).sort(), myBatches);
  const classes = await st.get('/student/classes?scope=upcoming');
  assert.ok(classes.data.every((c) => myBatches.includes(c.batch_id)));
  assert.ok(classes.data.every((c) => !('meeting_url' in c) && !('teacher_id' in c) && !('created_by' in c)));
  const doubts = await st.get('/student/doubts');
  assert.ok(doubts.data.every((d) => d.student_id === undefined || d.student_id === me));
  const ics = await (await st.get('/student/calendar.ics', { raw: true })).text();
  assert.ok(!ics.includes(`UID:class-${jeeClass}@`));
  assert.ok(!/meet\.jit\.si/.test(ics), 'student calendar must not carry meeting links');
});

test('privilege escalation attempts are refused', async () => {
  const me = s.q.userId('student@vidyora.local');
  // Self-service cannot change role/status/email.
  const r = await C.student.patch('/auth/me', { role: 'admin', status: 'active', email: 'x@y.in', name: 'Rohan Gupta' });
  assert.equal(r.status, 200);
  assert.equal(r.data.role, 'student');
  assert.equal(r.data.email, 'student@vidyora.local');
  // Admin cannot create/modify/reset/delete admins or super admins, nor promote anyone to admin.
  const sa = s.q.userId('superadmin@vidyora.local');
  const adm = s.q.userId('admin@vidyora.local');
  assert.equal((await C.admin.post('/users', { name: 'New Admin', email: 'na@x.in', phone: '+91 99999 00001', password: 'Passw0rd!', role: 'admin' })).status, 403);
  assert.equal((await C.admin.patch(`/users/${sa}`, { name: 'Pwned' })).status, 403);
  assert.equal((await C.admin.post(`/users/${sa}/reset-password`, { new_password: 'Passw0rd!x' })).status, 403);
  assert.equal((await C.admin.patch(`/users/${me}`, { role: 'admin' })).status, 403);
  assert.equal((await C.admin.patch(`/users/${me}`, { role: 'super_admin' })).status, 403);
  assert.equal((await C.admin.patch(`/users/${adm}`, { status: 'suspended' })).status, 403); // self
  assert.equal((await C.admin.del(`/users/${sa}`)).status, 403);
  // Super admin cannot edit the super_admin role, nor delete/demote themselves (last super admin).
  assert.equal((await C.super_admin.put(`/roles/${s.q.roleId('super_admin')}/permissions`, { permissions: [] })).status, 403);
  assert.equal((await C.super_admin.del(`/users/${sa}`)).status, 403);
  assert.equal((await C.super_admin.patch(`/users/${sa}`, { role: 'admin' })).status, 403);
  // Unknown permission keys are rejected, not silently stored.
  const t = await C.super_admin.put(`/roles/${s.q.roleId('teacher')}/permissions`, { permissions: ['users.delete', 'root.everything'] });
  assert.equal(t.status, 400);
  assert.ok(!s.q.one("SELECT 1 AS x FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ? AND p.key = 'users.delete'", s.q.roleId('teacher')));
});

test('permission edits apply immediately (no stale permission cache)', async () => {
  const teacherRole = s.q.roleId('teacher');
  const before = (await C.super_admin.get('/roles')).data.find((r) => r.key === 'teacher').permissions;
  assert.equal((await C.teacher.get('/enquiries')).status, 403);
  assert.equal((await C.super_admin.put(`/roles/${teacherRole}/permissions`, { permissions: [...before, 'enquiries.read'] })).status, 200);
  assert.equal((await C.teacher.get('/enquiries')).status, 200);
  assert.equal((await C.super_admin.put(`/roles/${teacherRole}/permissions`, { permissions: before.filter((k) => k !== 'batches.read') })).status, 200);
  assert.equal((await C.teacher.get('/batches')).status, 403);
  assert.equal((await C.super_admin.put(`/roles/${teacherRole}/permissions`, { permissions: before })).status, 200);
  assert.equal((await C.teacher.get('/batches')).status, 200);
});
