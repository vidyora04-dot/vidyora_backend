import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

let s;
let student; let teacher; let admin; let superAdmin; let anon;
before(async () => {
  s = await startServer();
  [student, teacher, admin, superAdmin] = await Promise.all(
    ['student@vidyora.local', 'teacher@vidyora.local', 'admin@vidyora.local', 'superadmin@vidyora.local'].map((e) => s.as(e)),
  );
  anon = s.client();
});
after(async () => { await s.close(); });

async function expectStatus(client, method, url, status, body) {
  const r = await client.req(method, url, body);
  assert.equal(r.status, status, `${method} ${url} → ${r.status} ${JSON.stringify(r.body)}`);
  return r;
}

test('unauthenticated requests get 401', async () => {
  for (const u of ['/auth/me', '/users', '/tests', '/notifications', '/student/tests', '/reports/overview', '/settings', '/materials/1/file']) {
    await expectStatus(anon, 'GET', u, 401);
  }
});

test('student is denied staff endpoints', async () => {
  for (const [m, u] of [['GET', '/users'], ['GET', '/tests'], ['GET', '/tests/1'], ['POST', '/tests'], ['GET', '/reports/overview'],
    ['GET', '/settings'], ['GET', '/classes/1/attendance'], ['POST', '/notifications/broadcast'], ['GET', '/batches'],
    ['GET', '/enquiries'], ['POST', '/classes/1/start'], ['POST', '/materials/upload'], ['GET', '/users/1/progress'], ['GET', '/audit-logs']]) {
    await expectStatus(student, m, u, 403, m === 'GET' ? undefined : {});
  }
});

test('teacher is denied admin-only endpoints', async () => {
  for (const [m, u] of [['GET', '/users'], ['GET', '/reports/overview'], ['GET', '/settings'], ['PUT', '/settings'], ['GET', '/enquiries'],
    ['POST', '/enquiries/1/convert'], ['GET', '/student/tests'], ['POST', '/student/tests/1/start'], ['GET', '/student/progress'],
    ['GET', '/roles'], ['POST', '/batches/1/enrollments']]) {
    await expectStatus(teacher, m, u, 403, m === 'GET' ? undefined : {});
  }
});

test('admin is denied super-admin-only endpoints', async () => {
  await expectStatus(admin, 'GET', '/settings', 403);
  await expectStatus(admin, 'PUT', '/settings', 403, { org_name: 'X' });
  await expectStatus(admin, 'GET', '/audit-logs', 403);
  await expectStatus(admin, 'PUT', `/roles/${s.q.roleId('teacher')}/permissions`, 403, { permissions: [] });
  await expectStatus(admin, 'GET', '/student/tests', 403);
});

test('teacher scope: only own batches, classes, tests', async () => {
  const batches = await expectStatus(teacher, 'GET', '/batches', 200);
  const tid = s.q.userId('teacher@vidyora.local');
  assert.ok(batches.data.length >= 2);
  assert.ok(batches.data.every((b) => b.teacher_id === tid));

  const jee = s.q.batchId('JEE 2027 – Alpha');
  await expectStatus(teacher, 'GET', `/batches/${jee}`, 403);
  await expectStatus(teacher, 'GET', `/batches/${jee}/progress`, 403);

  const classes = await expectStatus(teacher, 'GET', '/classes?limit=100', 200);
  assert.ok(classes.data.every((c) => c.teacher_id === tid));
  const jeeClass = s.q.one('SELECT id FROM live_classes WHERE batch_id = ? LIMIT 1', jee).id;
  await expectStatus(teacher, 'GET', `/classes/${jeeClass}/attendance`, 403);
  await expectStatus(teacher, 'POST', `/classes/${jeeClass}/start`, 403);

  const tests = await expectStatus(teacher, 'GET', '/tests', 200);
  const neet = s.q.courseId('neet-complete');
  const pcb = s.q.courseId('class-11-12-medical-pcb');
  assert.ok(tests.data.length >= 2);
  assert.ok(tests.data.every((t) => [neet, pcb].includes(t.course_id)));
  const jeeTest = s.q.one("SELECT id FROM tests WHERE title LIKE 'Quadratic%'").id;
  await expectStatus(teacher, 'GET', `/tests/${jeeTest}`, 403);
  await expectStatus(teacher, 'GET', `/tests/${jeeTest}/results`, 403);
  await expectStatus(teacher, 'POST', '/tests', 403, { course_id: s.q.courseId('jee-main-advanced'), title: 'Not mine', duration_min: 10 });
});

test('student scope: only enrolled courses', async () => {
  const jeeCourse = s.q.courseId('jee-main-advanced');
  await expectStatus(student, 'GET', `/student/materials?course_id=${jeeCourse}`, 403);
  const list = await expectStatus(student, 'GET', '/student/tests', 200);
  assert.ok(list.data.every((t) => t.course_title !== 'JEE Main & Advanced'));
  const jeeTest = s.q.one("SELECT id FROM tests WHERE title LIKE 'Quadratic%'").id;
  await expectStatus(student, 'POST', `/student/tests/${jeeTest}/start`, 404);
  const draft = s.q.one("SELECT id FROM tests WHERE status = 'draft'").id;
  await expectStatus(student, 'POST', `/student/tests/${draft}/start`, 404);
});

test('BATCH_FULL when enrolling into a full batch', async () => {
  const jee = s.q.batchId('JEE 2027 – Alpha');
  const r = await expectStatus(admin, 'POST', `/batches/${jee}/enrollments`, 409, { student_id: s.q.userId('tanvi.deshmukh@example.in') });
  assert.equal(r.error.code, 'BATCH_FULL');
});

test('role permission edits apply immediately and super_admin is not editable', async () => {
  const teacherRole = s.q.roleId('teacher');
  const roles = await expectStatus(superAdmin, 'GET', '/roles', 200);
  const before = roles.data.find((r) => r.key === 'teacher').permissions;
  assert.ok(before.includes('tests.read'));

  await expectStatus(teacher, 'GET', '/tests', 200);
  await expectStatus(superAdmin, 'PUT', `/roles/${teacherRole}/permissions`, 200, { permissions: before.filter((p) => p !== 'tests.read') });
  await expectStatus(teacher, 'GET', '/tests', 403); // same session, no re-login
  await expectStatus(superAdmin, 'PUT', `/roles/${teacherRole}/permissions`, 200, { permissions: before });
  await expectStatus(teacher, 'GET', '/tests', 200);

  // grant a new capability to students live
  const studentRole = s.q.roleId('student');
  const sp = (await superAdmin.get('/roles')).data.find((r) => r.key === 'student').permissions;
  await expectStatus(student, 'GET', '/reports/overview', 403);
  await expectStatus(superAdmin, 'PUT', `/roles/${studentRole}/permissions`, 200, { permissions: [...sp, 'reports.read'] });
  await expectStatus(student, 'GET', '/reports/overview', 200);
  await expectStatus(superAdmin, 'PUT', `/roles/${studentRole}/permissions`, 200, { permissions: sp });
  await expectStatus(student, 'GET', '/reports/overview', 403);

  await expectStatus(superAdmin, 'PUT', `/roles/${s.q.roleId('super_admin')}/permissions`, 403, { permissions: [] });
  await expectStatus(superAdmin, 'PUT', `/roles/${teacherRole}/permissions`, 400, { permissions: ['no.such.permission'] });
});

test('permissions list includes v2 permissions', async () => {
  const r = await expectStatus(admin, 'GET', '/permissions', 200);
  const keys = r.data.map((p) => p.key);
  for (const k of ['tests.read', 'tests.manage', 'tests.take', 'attendance.manage', 'reports.read', 'notifications.broadcast', 'settings.manage']) {
    assert.ok(keys.includes(k), k);
  }
});
