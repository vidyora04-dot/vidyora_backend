import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

let s;
let student; let teacher; let admin; let superAdmin; let other;
before(async () => {
  s = await startServer();
  [student, teacher, admin, superAdmin, other] = await Promise.all(
    ['student@vidyora.local', 'teacher@vidyora.local', 'admin@vidyora.local', 'superadmin@vidyora.local', 'ananya.reddy@example.in'].map((e) => s.as(e)),
  );
});
after(async () => { await s.close(); });

test('seeded notifications for every demo user; list + unread meta', async () => {
  for (const c of [student, teacher, admin, superAdmin]) {
    const r = await c.get('/notifications');
    assert.equal(r.status, 200);
    assert.ok(r.data.length > 0);
    assert.equal(typeof r.meta.unread_count, 'number');
    assert.ok(r.meta.unread_count > 0);
    assert.ok(r.data.every((n) => typeof n.is_read === 'boolean'));
  }
  const unread = await student.get('/notifications?unread=1');
  assert.ok(unread.data.every((n) => n.is_read === false));
  assert.equal(unread.meta.total, unread.meta.unread_count);
  const paged = await student.get('/notifications?limit=2&page=1');
  assert.equal(paged.data.length, 2);
  assert.equal(paged.meta.limit, 2);
});

test('read one (own only) and read-all', async () => {
  const mine = (await student.get('/notifications?unread=1')).data[0];
  const teachers = (await teacher.get('/notifications')).data[0];

  assert.equal((await student.post(`/notifications/${teachers.id}/read`)).status, 404);
  assert.equal(s.q.one('SELECT is_read FROM notifications WHERE id = ?', teachers.id).is_read, teachers.is_read ? 1 : 0);

  const before = (await student.get('/notifications')).meta.unread_count;
  const r = await student.post(`/notifications/${mine.id}/read`);
  assert.equal(r.status, 200);
  assert.equal(r.data.unread_count, before - 1);

  const all = await student.post('/notifications/read-all');
  assert.equal(all.status, 200);
  assert.equal(all.data.updated, before - 1);
  assert.equal((await student.get('/notifications')).meta.unread_count, 0);
  assert.ok((await teacher.get('/notifications')).meta.unread_count > 0, 'other users untouched');
});

test('broadcast: admin to everyone / students / teachers / batch', async () => {
  const r = await admin.post('/notifications/broadcast', { title: 'Diwali holidays', body: 'Classes resume on Monday.', audience: 'everyone' });
  assert.equal(r.status, 201);
  const active = s.q.one("SELECT COUNT(*) AS n FROM users WHERE status = 'active'").n;
  assert.equal(r.data.recipients, active - 1);
  assert.ok((await student.get('/notifications')).data.some((n) => n.type === 'announcement' && n.title === 'Diwali holidays'));
  assert.ok(!(await admin.get('/notifications')).data.some((n) => n.title === 'Diwali holidays'), 'sender excluded');

  const st = await admin.post('/notifications/broadcast', { title: 'Students only', audience: 'all_students' });
  assert.ok((await other.get('/notifications')).data.some((n) => n.title === 'Students only'));
  assert.ok(!(await teacher.get('/notifications')).data.some((n) => n.title === 'Students only'));
  assert.equal(st.status, 201);

  await admin.post('/notifications/broadcast', { title: 'Teachers only', audience: 'all_teachers' });
  assert.ok((await teacher.get('/notifications')).data.some((n) => n.title === 'Teachers only'));
  assert.ok(!(await student.get('/notifications')).data.some((n) => n.title === 'Teachers only'));

  assert.equal((await admin.post('/notifications/broadcast', { title: 'Missing batch', audience: 'batch' })).status, 400);
  assert.equal((await admin.post('/notifications/broadcast', { title: 'Bad link', audience: 'everyone', link: 'javascript:alert(1)' })).status, 400);
});

test('broadcast scope for teachers: own batches only', async () => {
  const own = s.q.batchId('NEET 2027 – Batch A');
  const notOwn = s.q.batchId('JEE 2027 – Alpha');
  const ok = await teacher.post('/notifications/broadcast', { title: 'Bring your DPP sheets', audience: 'batch', batch_id: own, link: '/portal/student/materials.html' });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.recipients, s.q.one("SELECT COUNT(*) AS n FROM enrollments WHERE batch_id = ? AND status = 'active'", own).n);
  const n = (await student.get('/notifications')).data.find((x) => x.title === 'Bring your DPP sheets');
  assert.equal(n.link, '/portal/student/materials.html');
  assert.ok(!(await other.get('/notifications')).data.some((x) => x.title === 'Bring your DPP sheets'));

  assert.equal((await teacher.post('/notifications/broadcast', { title: 'Not my batch', audience: 'batch', batch_id: notOwn })).status, 403);
  for (const audience of ['everyone', 'all_students', 'all_teachers']) {
    assert.equal((await teacher.post('/notifications/broadcast', { title: 'Too wide', audience })).status, 403, audience);
  }
  assert.equal((await student.post('/notifications/broadcast', { title: 'Student spam', audience: 'everyone' })).status, 403);
});

test('auto notifications: doubts, enrolment, enquiries', async () => {
  const neet = s.q.courseId('neet-complete');
  const ask = await student.post('/student/doubts', { course_id: neet, question: 'Why is the right ventricle wall thinner than the left?' });
  assert.equal(ask.status, 201);
  const tn = (await teacher.get('/notifications?unread=1')).data.find((n) => n.type === 'doubt_new' && n.body.includes('right ventricle'));
  assert.ok(tn, 'batch teacher notified of new doubt');
  const sneha = await s.as('sneha.iyer@vidyora.local');
  assert.ok(!(await sneha.get('/notifications')).data.some((n) => n.type === 'doubt_new' && n.body.includes('right ventricle')));

  const ans = await teacher.post(`/doubts/${ask.data.id}/answer`, { answer: 'The left ventricle pumps blood to the whole body, so it needs a thicker wall.' });
  assert.equal(ans.status, 200);
  assert.ok((await student.get('/notifications?unread=1')).data.some((n) => n.type === 'doubt_answered'));

  const batch = s.q.batchId('Class 10 Boards – Morning');
  const sid = s.q.userId('saanvi.joshi@example.in');
  const en = await admin.post(`/batches/${batch}/enrollments`, { student_id: sid });
  assert.equal(en.status, 201);
  const saanvi = await s.as('saanvi.joshi@example.in');
  assert.ok((await saanvi.get('/notifications')).data.some((n) => n.type === 'enrollment_added' && n.title.includes('Class 10 Boards')));

  const enq = await s.client().post('/public/enquiries', { name: 'Kiran Rao', phone: '+91 98000 12345', type: 'demo', course_interest: 'NEET Complete' });
  assert.equal(enq.status, 201);
  for (const c of [admin, superAdmin]) {
    assert.ok((await c.get('/notifications?unread=1')).data.some((n) => n.type === 'enquiry_new' && n.title.includes('Kiran Rao')));
  }
  assert.ok(!(await teacher.get('/notifications')).data.some((n) => n.title.includes('Kiran Rao')));
});
