import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, iso, DAY } from './helpers.js';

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

test('reports overview', async () => {
  const r = await admin.get('/reports/overview?days=30');
  assert.equal(r.status, 200);
  const d = r.data;
  assert.equal(d.registrations_by_day.length, 31);
  assert.ok(d.registrations_by_day.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.date) && Number.isInteger(x.count)));
  for (const k of ['new', 'contacted', 'converted', 'closed']) assert.equal(typeof d.enquiries_by_status[k], 'number');
  for (const k of ['demo', 'contact', 'free_session']) assert.equal(typeof d.enquiries_by_type[k], 'number');
  assert.ok(d.enquiries_by_type.free_session >= 1);
  assert.ok(d.enrollments_by_course.some((x) => x.course === 'NEET Complete' && x.count === 4));
  for (const k of ['scheduled', 'live', 'completed', 'cancelled']) assert.equal(typeof d.classes_by_status[k], 'number');
  assert.ok(d.classes_by_status.completed > 0);
  assert.ok(d.attendance_rate > 0 && d.attendance_rate <= 100);
  assert.ok(d.average_test_percentage > 0 && d.average_test_percentage <= 100);
  assert.ok(d.totals.students >= 15);
  assert.ok(d.totals.tests_published >= 3);

  assert.equal((await admin.get('/reports/overview?days=0')).status, 400);
  assert.equal((await admin.get('/reports/overview?days=7')).data.registrations_by_day.length, 8);
  assert.equal((await teacher.get('/reports/overview')).status, 403);
});

test('student progress', async () => {
  const r = await student.get('/student/progress');
  assert.equal(r.status, 200);
  const d = r.data;
  for (const k of ['total', 'present', 'late', 'absent', 'percentage']) assert.equal(typeof d.attendance[k], 'number');
  assert.ok(d.attendance.total > 0);
  assert.equal(d.classes_completed, d.attendance.total);
  assert.equal(d.tests.attempted, 1);
  assert.equal(d.tests.average_percentage, 71.88);
  assert.deepEqual(d.tests.by_subject, [{ subject: 'Zoology', attempts: 1, average_percentage: 71.88 }]);
  assert.equal(d.recent_results[0].score, 23);
});

test('users/:id/progress (admin) — students only', async () => {
  const sid = s.q.userId('student@vidyora.local');
  const r = await admin.get(`/users/${sid}/progress`);
  assert.equal(r.status, 200);
  assert.equal(r.data.tests.attempted, 1);
  assert.equal((await admin.get(`/users/${s.q.userId('teacher@vidyora.local')}/progress`)).status, 400);
  assert.equal((await admin.get('/users/99999/progress')).status, 404);
  assert.equal((await teacher.get(`/users/${sid}/progress`)).status, 403);
});

test('batch progress (teacher scope)', async () => {
  const neet = s.q.batchId('NEET 2027 – Batch A');
  const r = await teacher.get(`/batches/${neet}/progress`);
  assert.equal(r.status, 200);
  assert.equal(r.data.length, 4);
  const me = r.data.find((x) => x.name === 'Rohan Gupta');
  assert.equal(me.tests_attempted, 1);
  assert.equal(me.average_percentage, 71.88);
  assert.equal(typeof me.attendance_percentage, 'number');
  const aditya = r.data.find((x) => x.name === 'Aditya Singh');
  assert.equal(aditya.average_percentage, 100);
  assert.equal((await teacher.get(`/batches/${s.q.batchId('JEE 2027 – Alpha')}/progress`)).status, 403);
  assert.equal((await admin.get(`/batches/${s.q.batchId('JEE 2027 – Alpha')}/progress`)).status, 200);
  assert.equal((await student.get(`/batches/${neet}/progress`)).status, 403);
});

test('settings: public read, super_admin manage, validation', async () => {
  const pub = await anon.get('/public/settings');
  assert.equal(pub.status, 200);
  assert.deepEqual(pub.data, {
    org_name: 'VIDYORA', tagline: 'Learn. Grow. Achieve.', contact_phone: '', contact_email: '', contact_address: '',
    whatsapp: '', youtube_url: '', instagram_url: '', support_hours: '',
  });

  const put = await superAdmin.put('/settings', {
    contact_phone: '+91 98765 00000', contact_email: 'hello@vidyora.in', contact_address: 'Malviya Nagar, Jaipur',
    whatsapp: '+91 98765 00000', youtube_url: 'https://youtube.com/@vidyora', support_hours: 'Mon–Sat, 9 AM – 8 PM IST',
  });
  assert.equal(put.status, 200);
  assert.equal(put.data.contact_email, 'hello@vidyora.in');
  assert.equal((await anon.get('/public/settings')).data.support_hours, 'Mon–Sat, 9 AM – 8 PM IST');
  assert.equal((await superAdmin.get('/settings')).data.contact_phone, '+91 98765 00000');

  // clearing a value
  assert.equal((await superAdmin.put('/settings', { whatsapp: '' })).data.whatsapp, '');

  for (const bad of [{ contact_email: 'nope' }, { youtube_url: 'javascript:alert(1)' }, { unknown_key: 'x' }, {}, { org_name: '' }]) {
    assert.equal((await superAdmin.put('/settings', bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await admin.put('/settings', { tagline: 'Hacked' })).status, 403);
  assert.equal((await anon.put('/settings', { tagline: 'Hacked' })).status, 401);
});

test('public free sessions + free_session enquiries', async () => {
  const r = await anon.get('/public/free-sessions');
  assert.equal(r.status, 200);
  assert.ok(r.data.length >= 1);
  for (const x of r.data) {
    assert.ok(Date.parse(x.ends_at) > Date.now());
    assert.ok(x.course_title && x.category_slug);
    assert.ok(!('meeting_url' in x));
    assert.ok(!('batch_id' in x));
  }
  const txt = JSON.stringify(r.body);
  assert.ok(!txt.includes('meet.jit.si'));

  const cls = r.data[0];
  const ok = await anon.post('/public/enquiries', { name: 'Megha Jain', phone: '+91 97000 11223', type: 'free_session', class_id: cls.id });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.type, 'free_session');
  assert.equal(s.q.one('SELECT class_id FROM enquiries WHERE id = ?', ok.data.id).class_id, cls.id);

  const paid = s.q.one("SELECT id FROM live_classes WHERE is_free = 0 AND status = 'scheduled' LIMIT 1").id;
  assert.equal((await anon.post('/public/enquiries', { name: 'Megha Jain', phone: '+91 97000 11223', type: 'free_session', class_id: paid })).status, 400);
  assert.equal((await anon.post('/public/enquiries', { name: 'Megha Jain', phone: '+91 97000 11223', type: 'bogus' })).status, 400);

  // a newly scheduled free class appears; a past one does not
  const jee = s.q.batchId('JEE 2027 – Alpha');
  const sneha = await s.as('sneha.iyer@vidyora.local');
  const created = await sneha.post('/classes', { batch_id: jee, title: 'Free Demo: Vectors in 60 minutes', starts_at: iso(2 * DAY), is_free: true });
  assert.equal(created.status, 201);
  const old = await sneha.post('/classes', { batch_id: jee, title: 'Old free demo', starts_at: iso(-3 * DAY), is_free: true });
  const titles = (await anon.get('/public/free-sessions')).data.map((x) => x.title);
  assert.ok(titles.includes('Free Demo: Vectors in 60 minutes'));
  assert.ok(!titles.includes(old.data.title));

  const list = await admin.get('/enquiries?type=free_session');
  assert.ok(list.data.length >= 2);
});

test('enquiry → student conversion', async () => {
  const enq = (await anon.post('/public/enquiries', { name: 'Pranav Kulkarni', phone: '+91 96000 44556', type: 'contact', course_interest: 'JEE' })).data;

  assert.equal((await teacher.post(`/enquiries/${enq.id}/convert`, { email: 'pranav@example.in' })).status, 403);
  assert.equal((await admin.post(`/enquiries/${enq.id}/convert`, { email: 'bad' })).status, 400);
  assert.equal((await admin.post(`/enquiries/${enq.id}/convert`, { email: 'student@vidyora.local' })).status, 409);

  const r = await admin.post(`/enquiries/${enq.id}/convert`, { email: 'pranav@example.in' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.data.user.role, 'student');
  assert.equal(r.data.user.name, 'Pranav Kulkarni');
  assert.equal(r.data.user.phone, '+91 96000 44556');
  assert.ok(r.data.temp_password.length >= 8);
  assert.equal(r.data.enquiry.status, 'converted');
  assert.match(r.data.enquiry.notes, /Converted to student account #\d+/);

  const login = await s.client().post('/auth/login', { email: 'pranav@example.in', password: r.data.temp_password });
  assert.equal(login.status, 200);

  assert.equal((await admin.post(`/enquiries/${enq.id}/convert`, { email: 'pranav2@example.in' })).status, 409);

  const enq2 = (await anon.post('/public/enquiries', { name: 'Riya Sen', phone: '+91 96000 77889' })).data;
  const r2 = await admin.post(`/enquiries/${enq2.id}/convert`, { email: 'riya@example.in', password: 'Chosen@123' });
  assert.equal(r2.status, 201);
  assert.equal(r2.data.temp_password, undefined);
  assert.equal((await s.client().post('/auth/login', { email: 'riya@example.in', password: 'Chosen@123' })).status, 200);

  // admin without users.create cannot convert
  const adminRole = s.q.roleId('admin');
  const perms = (await superAdmin.get('/roles')).data.find((x) => x.key === 'admin').permissions;
  await superAdmin.put(`/roles/${adminRole}/permissions`, { permissions: perms.filter((p) => p !== 'users.create') });
  const enq3 = (await anon.post('/public/enquiries', { name: 'Blocked Case', phone: '+91 96000 00001' })).data;
  assert.equal((await admin.post(`/enquiries/${enq3.id}/convert`, { email: 'blocked@example.in' })).status, 403);
  await superAdmin.put(`/roles/${adminRole}/permissions`, { permissions: perms });
});

test('audit log records v2 actions', async () => {
  const r = await superAdmin.get('/audit-logs?limit=100');
  const actions = new Set(r.data.map((x) => x.action));
  for (const a of ['settings.update', 'enquiry.convert']) assert.ok(actions.has(a), a);
});
