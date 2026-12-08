import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, iso, MIN, DAY } from './helpers.js';

let s;
let teacher; let student; let peer; let outsider; let admin;
let neetCourse; let neetBatch; let physics;
before(async () => {
  s = await startServer();
  [teacher, student, peer, outsider, admin] = await Promise.all(
    ['teacher@vidyora.local', 'student@vidyora.local', 'aditya.singh@example.in', 'ananya.reddy@example.in', 'admin@vidyora.local'].map((e) => s.as(e)),
  );
  neetCourse = s.q.courseId('neet-complete');
  neetBatch = s.q.batchId('NEET 2027 – Batch A');
  physics = s.q.subjectId('neet-complete', 'Physics');
});
after(async () => { await s.close(); });

const noAnswerLeak = (obj) => {
  const txt = JSON.stringify(obj);
  assert.ok(!txt.includes('correct_index'), 'correct_index leaked');
  assert.ok(!txt.includes('explanation'), 'explanation leaked');
};

test('seeded tests: list for staff and student, demo result', async () => {
  const list = await admin.get('/tests');
  assert.equal(list.status, 200);
  const published = list.data.filter((t) => t.status === 'published');
  assert.ok(published.length >= 2);
  assert.ok(list.data.some((t) => t.status === 'draft'));
  for (const t of list.data) {
    assert.ok(t.question_count >= 5 && t.question_count <= 10);
    assert.equal(t.total_marks, t.question_count * 4);
    assert.equal(typeof t.attempt_count, 'number');
  }

  const mine = await student.get('/student/tests');
  assert.equal(mine.status, 200);
  const breathing = mine.data.find((t) => t.title.startsWith('Breathing'));
  assert.equal(breathing.state, 'submitted');
  assert.equal(breathing.attempt.score, 23);
  assert.ok(mine.data.some((t) => t.state === 'available'));
  noAnswerLeak(mine.data);

  const res = await student.get(`/student/tests/${breathing.id}/result`);
  assert.equal(res.data.score, 23);
  assert.equal(res.data.max_score, 32);
  assert.equal(res.data.correct, 6);
  assert.equal(res.data.wrong, 1);
  assert.equal(res.data.unanswered, 1);
  assert.equal(res.data.questions.length, 8);
  assert.ok(res.data.questions.every((q) => Number.isInteger(q.correct_index) && q.explanation));

  // one attempt per test
  const again = await student.post(`/student/tests/${breathing.id}/start`);
  assert.equal(again.status, 409);
});

test('full lifecycle with auto-scoring and negative marking', async () => {
  // create (draft)
  const create = await teacher.post('/tests', {
    course_id: neetCourse, batch_id: neetBatch, subject_id: physics, title: 'Kinematics Quick Quiz', type: 'practice',
    duration_min: 15, negative_marks: 1, instructions: 'Answer all.', answers_visibility: 'immediately', // practice quiz
  });
  assert.equal(create.status, 201);
  const t = create.data;
  assert.equal(t.status, 'draft');
  assert.equal(t.show_answers, true);
  assert.equal(t.answers_visibility, 'immediately');

  // publish with no questions → refused
  assert.equal((await teacher.post(`/tests/${t.id}/publish`)).status, 409);

  // invalid questions
  assert.equal((await teacher.post(`/tests/${t.id}/questions`, { question: 'Only one option?', options: ['A'], correct_index: 0 })).status, 400);
  assert.equal((await teacher.post(`/tests/${t.id}/questions`, { question: 'Index out of range?', options: ['A', 'B'], correct_index: 2 })).status, 400);
  assert.equal((await teacher.post(`/tests/${t.id}/questions`, { question: 'Seven options?', options: ['1', '2', '3', '4', '5', '6', '7'], correct_index: 0 })).status, 400);

  const qs = [];
  for (const q of [
    { question: 'SI unit of acceleration is:', options: ['m/s', 'm/s²', 'm²/s', 's/m'], correct_index: 1, explanation: 'Acceleration = Δv/Δt.' },
    { question: 'A body starts from rest with a = 2 m/s². Its speed after 5 s is:', options: ['5 m/s', '7 m/s', '10 m/s', '25 m/s'], correct_index: 2, explanation: 'v = u + at = 0 + 2×5.' },
    { question: 'Slope of a velocity–time graph gives:', options: ['Displacement', 'Acceleration', 'Speed', 'Jerk'], correct_index: 1, marks: 2 },
    { question: 'Temporary question to delete', options: ['x', 'y'], correct_index: 0 },
  ]) {
    const r = await teacher.post(`/tests/${t.id}/questions`, q);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    qs.push(r.data);
  }
  assert.equal(qs[0].marks, 4);
  assert.equal(qs[2].marks, 2);
  const upd = await teacher.patch(`/questions/${qs[2].id}`, { marks: 4 });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.marks, 4);
  assert.equal((await teacher.patch(`/questions/${qs[2].id}`, { correct_index: 9 })).status, 400);
  assert.equal((await teacher.del(`/questions/${qs[3].id}`)).status, 200);

  const full = await teacher.get(`/tests/${t.id}`);
  assert.equal(full.data.questions.length, 3);
  assert.equal(full.data.questions[1].correct_index, 2);
  assert.equal(full.data.total_marks, 12);

  // student cannot see drafts
  assert.ok(!(await student.get('/student/tests')).data.some((x) => x.id === t.id));

  // publish → notifies eligible (batch) students only
  const pub = await teacher.post(`/tests/${t.id}/publish`);
  assert.equal(pub.status, 200);
  assert.equal(pub.data.status, 'published');
  const notes = (await student.get('/notifications?unread=1')).data;
  assert.ok(notes.some((n) => n.type === 'test_published' && n.title.includes('Kinematics Quick Quiz')));
  assert.ok(!(await outsider.get('/notifications')).data.some((n) => n.title.includes('Kinematics Quick Quiz')));

  // questions locked once published
  assert.equal((await teacher.post(`/tests/${t.id}/questions`, { question: 'Late addition?', options: ['a', 'b'], correct_index: 0 })).status, 409);
  assert.equal((await teacher.patch(`/questions/${qs[0].id}`, { question: 'Changed after publish' })).status, 409);
  assert.equal((await teacher.del(`/questions/${qs[0].id}`)).status, 409);

  // non-enrolled student cannot start it
  assert.equal((await outsider.post(`/student/tests/${t.id}/start`)).status, 404);

  // student starts: no answers leaked
  const listed = (await student.get('/student/tests')).data.find((x) => x.id === t.id);
  assert.equal(listed.state, 'available');
  const start = await student.post(`/student/tests/${t.id}/start`);
  assert.equal(start.status, 200);
  noAnswerLeak(start.body);
  assert.equal(start.data.questions.length, 3);
  assert.deepEqual(Object.keys(start.data.questions[0]).sort(), ['id', 'marks', 'options', 'question']);
  const endsIn = Date.parse(start.data.ends_at) - Date.parse(start.data.started_at);
  assert.equal(endsIn, 15 * 60_000);
  assert.equal((await student.get('/student/tests')).data.find((x) => x.id === t.id).state, 'in_progress');

  // resume returns the same attempt
  const resume = await student.post(`/student/tests/${t.id}/start`);
  assert.equal(resume.data.attempt_id, start.data.attempt_id);
  noAnswerLeak(resume.body);

  // result not available before submit
  assert.equal((await student.get(`/student/tests/${t.id}/result`)).status, 409);

  // autosave (partial, merged)
  const [q1, q2, q3] = start.data.questions;
  const save1 = await student.put(`/student/tests/${t.id}/answers`, { answers: { [q1.id]: 1 } });
  assert.equal(save1.status, 200);
  const save2 = await student.put(`/student/tests/${t.id}/answers`, { answers: { [q2.id]: 0 } });
  assert.deepEqual(save2.data.answers, { [q1.id]: 1, [q2.id]: 0 });
  noAnswerLeak(save2.body);
  assert.equal((await student.put(`/student/tests/${t.id}/answers`, { answers: { [q1.id]: 7 } })).status, 400);
  assert.equal((await student.put(`/student/tests/${t.id}/answers`, { answers: { 999999: 0 } })).status, 400);
  const resumed = await student.post(`/student/tests/${t.id}/start`);
  assert.deepEqual(resumed.data.answers, { [q1.id]: 1, [q2.id]: 0 });

  // submit: q1 correct (+4), q2 wrong (−1), q3 unanswered (0) → 3 / 12
  const submit = await student.post(`/student/tests/${t.id}/submit`, { answers: { [q3.id]: null } });
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  assert.equal(submit.data.score, 3);
  assert.equal(submit.data.max_score, 12);
  assert.equal(submit.data.correct, 1);
  assert.equal(submit.data.wrong, 1);
  assert.equal(submit.data.unanswered, 1);
  assert.equal(submit.data.percentage, 25);
  const rq = submit.data.questions;
  assert.equal(rq[0].your_answer, 1);
  assert.equal(rq[0].correct_index, 1);
  assert.equal(rq[0].is_correct, true);
  assert.equal(rq[1].is_correct, false);
  assert.equal(rq[2].your_answer, null);
  assert.equal(rq[1].explanation, 'v = u + at = 0 + 2×5.');

  // second attempt / resubmission refused
  assert.equal((await student.post(`/student/tests/${t.id}/start`)).status, 409);
  assert.equal((await student.post(`/student/tests/${t.id}/submit`, { answers: { [q2.id]: 2 } })).status, 409);
  assert.equal((await student.put(`/student/tests/${t.id}/answers`, { answers: { [q2.id]: 2 } })).status, 409);
  assert.equal(s.q.one('SELECT COUNT(*) AS n FROM test_attempts WHERE test_id = ?', t.id).n, 1);

  const result = await student.get(`/student/tests/${t.id}/result`);
  assert.equal(result.data.score, 3);

  // peer scores full marks
  const ps = await peer.post(`/student/tests/${t.id}/start`);
  const ans = Object.fromEntries(ps.data.questions.map((q, i) => [q.id, [1, 2, 1][i]]));
  const psub = await peer.post(`/student/tests/${t.id}/submit`, { answers: ans });
  assert.equal(psub.data.score, 12);
  assert.equal(psub.data.percentage, 100);

  // results stats
  const results = await teacher.get(`/tests/${t.id}/results`);
  assert.equal(results.status, 200);
  assert.equal(results.data.stats.attempts, 2);
  assert.equal(results.data.stats.average, 7.5);
  assert.equal(results.data.stats.highest, 12);
  assert.equal(results.data.stats.lowest, 3);
  assert.equal(results.data.attempts[0].percentage, 100);
  assert.equal(results.data.attempts[1].name, 'Rohan Gupta');

  // attempted test: locked fields and delete refused; close works
  assert.equal((await teacher.patch(`/tests/${t.id}`, { negative_marks: 0 })).status, 409);
  assert.equal((await teacher.patch(`/tests/${t.id}`, { title: 'Kinematics Quick Quiz (v2)' })).status, 200);
  assert.equal((await teacher.del(`/tests/${t.id}`)).status, 409);
  const closed = await teacher.post(`/tests/${t.id}/close`);
  assert.equal(closed.data.status, 'closed');
  const late = (await outsider.get('/student/tests')).data.find((x) => x.id === t.id);
  assert.equal(late, undefined);
});

test('show_answers=false hides correct answers in the result', async () => {
  const t = (await teacher.post('/tests', { course_id: neetCourse, title: 'Hidden answers quiz', duration_min: 5, show_answers: false })).data;
  await teacher.post(`/tests/${t.id}/questions`, { question: 'Speed of light is about:', options: ['3×10⁸ m/s', '3×10⁶ m/s'], correct_index: 0, explanation: 'c ≈ 3×10⁸ m/s' });
  await teacher.post(`/tests/${t.id}/publish`);
  const st = await student.post(`/student/tests/${t.id}/start`);
  const r = await student.post(`/student/tests/${t.id}/submit`, { answers: { [st.data.questions[0].id]: 0 } });
  assert.equal(r.data.score, 4);
  noAnswerLeak(r.data.questions);
  assert.equal(r.data.questions[0].your_answer, 0);
});

test('time limit enforced server-side (autosave after deadline refused, late submit scores saved answers)', async () => {
  const t = (await teacher.post('/tests', { course_id: neetCourse, title: 'Timed quiz', duration_min: 2, negative_marks: 0 })).data;
  const q1 = (await teacher.post(`/tests/${t.id}/questions`, { question: '2 + 2 = ?', options: ['3', '4'], correct_index: 1 })).data;
  const q2 = (await teacher.post(`/tests/${t.id}/questions`, { question: '3 × 3 = ?', options: ['9', '6'], correct_index: 0 })).data;
  await teacher.post(`/tests/${t.id}/publish`);

  // student A: saves one correct answer, then time runs out (deadline + grace passed)
  await student.post(`/student/tests/${t.id}/start`);
  await student.put(`/student/tests/${t.id}/answers`, { answers: { [q1.id]: 1 } });
  s.q.run('UPDATE test_attempts SET started_at = ? WHERE test_id = ? AND student_id = ?', iso(-10 * MIN), t.id, s.q.userId('student@vidyora.local'));
  const lateSave = await student.put(`/student/tests/${t.id}/answers`, { answers: { [q2.id]: 0 } });
  assert.equal(lateSave.status, 409);
  const res = await student.get(`/student/tests/${t.id}/result`);
  assert.equal(res.status, 200);
  assert.equal(res.data.score, 4, 'only the answer saved before the deadline counts');

  // student B: late submit with extra answers → only saved answers are scored
  await peer.post(`/student/tests/${t.id}/start`);
  await peer.put(`/student/tests/${t.id}/answers`, { answers: { [q1.id]: 0 } });
  s.q.run('UPDATE test_attempts SET started_at = ? WHERE test_id = ? AND student_id = ?', iso(-(2 * MIN + 90_000)), t.id, s.q.userId('aditya.singh@example.in'));
  const sub = await peer.post(`/student/tests/${t.id}/submit`, { answers: { [q1.id]: 1, [q2.id]: 0 } });
  assert.equal(sub.status, 200);
  assert.equal(sub.data.late, true);
  assert.equal(sub.data.score, 0);
  assert.equal(sub.data.wrong, 1);
  assert.equal(sub.data.unanswered, 1);

  // within grace (deadline passed by 30 s) → answers accepted
  const kabirlike = await s.as('ishita.banerjee@example.in');
  await kabirlike.post(`/student/tests/${t.id}/start`);
  s.q.run('UPDATE test_attempts SET started_at = ? WHERE test_id = ? AND student_id = ?', iso(-(2 * MIN + 30_000)), t.id, s.q.userId('ishita.banerjee@example.in'));
  const graceSub = await kabirlike.post(`/student/tests/${t.id}/submit`, { answers: { [q1.id]: 1, [q2.id]: 0 } });
  assert.equal(graceSub.data.score, 8);
  assert.equal(graceSub.data.late, false);
});

test('availability window: upcoming and missed states', async () => {
  const future = (await teacher.post('/tests', { course_id: neetCourse, title: 'Next week mock', type: 'mock', duration_min: 30, available_from: iso(7 * DAY) })).data;
  await teacher.post(`/tests/${future.id}/questions`, { question: 'Placeholder?', options: ['a', 'b'], correct_index: 0 });
  await teacher.post(`/tests/${future.id}/publish`);
  const past = (await teacher.post('/tests', { course_id: neetCourse, title: 'Expired quiz', duration_min: 30, available_from: iso(-3 * DAY), available_until: iso(-DAY) })).data;
  await teacher.post(`/tests/${past.id}/questions`, { question: 'Placeholder?', options: ['a', 'b'], correct_index: 0 });
  await teacher.post(`/tests/${past.id}/publish`);

  const list = (await student.get('/student/tests')).data;
  assert.equal(list.find((x) => x.id === future.id).state, 'upcoming');
  assert.equal(list.find((x) => x.id === past.id).state, 'missed');
  assert.equal((await student.post(`/student/tests/${future.id}/start`)).status, 409);
  assert.equal((await student.post(`/student/tests/${past.id}/start`)).status, 409);

  const badWindow = await teacher.post('/tests', { course_id: neetCourse, title: 'Bad window', available_from: iso(DAY), available_until: iso(-DAY) });
  assert.equal(badWindow.status, 400);
});

test('draft test can be deleted; validation on create', async () => {
  const t = (await teacher.post('/tests', { course_id: neetCourse, title: 'Delete me' })).data;
  assert.equal((await teacher.del(`/tests/${t.id}`)).status, 200);
  assert.equal((await teacher.get(`/tests/${t.id}`)).status, 404);
  assert.equal((await teacher.post('/tests', { course_id: neetCourse, title: 'x' })).status, 400);
  assert.equal((await teacher.post('/tests', { course_id: neetCourse, title: 'Wrong batch', batch_id: s.q.batchId('JEE 2027 – Alpha') })).status, 400);
  assert.equal((await teacher.post('/tests', { course_id: neetCourse, title: 'Bad type', type: 'surprise' })).status, 400);
});
