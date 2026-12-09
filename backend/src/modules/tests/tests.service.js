import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import {
  assertBatchAccess, assertCourseAccess, inList, isTeacherScoped, studentBatchIds, studentCourseIds, teacherBatchIds, teacherCourseIds,
} from '../../utils/scope.js';
import { nowIso } from '../../utils/sql.js';
import { notify, batchStudentIds, courseStudentIds } from '../notifications/notifications.service.js';

/** Submissions are accepted up to this long after ends_at (network latency / auto-submit). */
export const GRACE_MS = 60_000;

const round2 = (n) => Math.round(n * 100) / 100;
export const percentOf = (score, max) => (max > 0 ? round2((score / max) * 100) : 0);

// ---------- scoring (pure) ----------
/**
 * Score answers against questions. answers: { "<question_id>": optionIndex|null }.
 * correct → +marks, wrong → −negative_marks, unanswered → 0.
 */
export function scoreAnswers(questions, answers, negativeMarks) {
  let score = 0; let max = 0; let correct = 0; let wrong = 0; let unanswered = 0;
  for (const q of questions) {
    max += q.marks;
    const a = answers?.[String(q.id)];
    if (a === null || a === undefined) unanswered += 1;
    else if (a === q.correct_index) { correct += 1; score += q.marks; } else { wrong += 1; score -= negativeMarks; }
  }
  return { score: round2(score), max_score: round2(max), correct, wrong, unanswered };
}

// ---------- shapes ----------
const TEST_SELECT = `
  SELECT t.*, c.title AS course_title, b.name AS batch_name, s.name AS subject_name, u.name AS created_by_name,
         (SELECT COUNT(*) FROM test_questions q WHERE q.test_id = t.id) AS question_count,
         (SELECT COALESCE(SUM(q.marks), 0) FROM test_questions q WHERE q.test_id = t.id) AS total_marks,
         (SELECT COUNT(*) FROM test_attempts a WHERE a.test_id = t.id AND a.status = 'submitted') AS attempt_count
  FROM tests t
  JOIN courses c ON c.id = t.course_id
  LEFT JOIN batches b ON b.id = t.batch_id
  LEFT JOIN subjects s ON s.id = t.subject_id
  LEFT JOIN users u ON u.id = t.created_by`;

const shapeTest = (t) => ({ ...t, answers_visibility: t.answers_visibility || 'after_close', show_answers: (t.answers_visibility || 'after_close') !== 'never' });

/** Resolve the answers mode from create/update input (answers_visibility wins; show_answers:false → 'never'). */
function answersMode(d, current = 'after_close') {
  if (d.answers_visibility) return d.answers_visibility;
  if (d.show_answers === false) return 'never';
  if (d.show_answers === true && current === 'never') return 'after_close';
  return current;
}

/** Correct answers are revealed per mode: immediately; after the test is closed / past available_until; or never. */
export function answersRevealed(t, now = Date.now()) {
  const mode = t.answers_visibility || 'after_close';
  if (mode === 'immediately') return true;
  if (mode === 'never') return false;
  return t.status === 'closed' || (!!t.available_until && now > Date.parse(t.available_until));
}
const shapeQuestion = (q) => ({ ...q, options: JSON.parse(q.options) });

const questionsOf = (testId) => db.prepare('SELECT * FROM test_questions WHERE test_id = ? ORDER BY sort_order, id').all(testId).map(shapeQuestion);

function findTest(id) {
  const t = db.prepare(`${TEST_SELECT} WHERE t.id = ?`).get(id);
  if (!t) throw ApiError.notFound('Test');
  return shapeTest(t);
}

/** Teachers: tests of courses they teach; batch-specific tests only for their own batches. */
function assertTestAccess(user, t) {
  if (!isTeacherScoped(user)) return;
  if (!teacherCourseIds(user.id).includes(t.course_id)) throw ApiError.forbidden('You can only manage tests for courses you teach');
  if (t.batch_id != null && !teacherBatchIds(user.id).includes(t.batch_id)) throw ApiError.forbidden('You can only manage tests for your own batches');
}

function accessibleTest(user, id) {
  const t = findTest(id);
  assertTestAccess(user, t);
  return t;
}

function validateRefs(user, { course_id, batch_id, subject_id }) {
  if (!db.prepare('SELECT 1 FROM courses WHERE id = ?').get(course_id)) {
    throw ApiError.validation('Course does not exist', [{ field: 'course_id', message: 'Unknown course' }]);
  }
  assertCourseAccess(user, course_id);
  if (batch_id != null) {
    const b = db.prepare('SELECT id, course_id, teacher_id FROM batches WHERE id = ?').get(batch_id);
    if (!b || b.course_id !== course_id) throw ApiError.validation('Batch does not belong to this course', [{ field: 'batch_id', message: 'Invalid batch for this course' }]);
    assertBatchAccess(user, b);
  }
  if (subject_id != null) {
    const s = db.prepare('SELECT course_id FROM subjects WHERE id = ?').get(subject_id);
    if (!s || s.course_id !== course_id) throw ApiError.validation('Subject does not belong to this course', [{ field: 'subject_id', message: 'Invalid subject for this course' }]);
  }
}

function assertWindow(from, until) {
  if (from && until && Date.parse(until) <= Date.parse(from)) {
    throw ApiError.validation('available_until must be after available_from', [{ field: 'available_until', message: 'Must be after available_from' }]);
  }
}

// ---------- staff: tests ----------
export function list(user, { course_id, batch_id, status }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (isTeacherScoped(user)) {
    const cIds = teacherCourseIds(user.id);
    const bIds = teacherBatchIds(user.id);
    where.push(`t.course_id IN (${inList(cIds)}) AND (t.batch_id IS NULL OR t.batch_id IN (${inList(bIds)}))`);
    params.push(...cIds, ...bIds);
  }
  if (course_id) { where.push('t.course_id = ?'); params.push(course_id); }
  if (batch_id) { where.push('t.batch_id = ?'); params.push(batch_id); }
  if (status) { where.push('t.status = ?'); params.push(status); }
  if (search) { where.push("t.title LIKE ? ESCAPE '\\'"); params.push(likeTerm(search)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM tests t ${w}`).get(...params).n;
  const rows = db.prepare(`${TEST_SELECT} ${w} ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map(shapeTest), meta: pageMeta({ page, limit }, total) };
}

export function get(user, id) {
  const t = accessibleTest(user, id);
  return { ...t, questions: questionsOf(id) };
}

export function create(user, d) {
  validateRefs(user, d);
  assertWindow(d.available_from, d.available_until);
  const res = db.prepare(`INSERT INTO tests (course_id, batch_id, subject_id, title, type, instructions, duration_min, negative_marks,
                            available_from, available_until, show_answers, answers_visibility, created_by)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(d.course_id, d.batch_id ?? null, d.subject_id ?? null, d.title, d.type, d.instructions ?? null, d.duration_min,
      d.negative_marks, d.available_from ?? null, d.available_until ?? null, answersMode(d) === 'never' ? 0 : 1, answersMode(d), user.id);
  return get(user, Number(res.lastInsertRowid));
}

const LOCKED_WHEN_ATTEMPTED = ['course_id', 'batch_id', 'duration_min', 'negative_marks'];

export function update(user, id, d) {
  const t = accessibleTest(user, id);
  const next = {
    course_id: d.course_id ?? t.course_id,
    batch_id: d.batch_id !== undefined ? d.batch_id : t.batch_id,
    subject_id: d.subject_id !== undefined ? d.subject_id : t.subject_id,
  };
  if (d.course_id !== undefined && d.course_id !== t.course_id) {
    if (d.batch_id === undefined) next.batch_id = null;
    if (d.subject_id === undefined) next.subject_id = null;
  }
  validateRefs(user, next);
  assertWindow(d.available_from !== undefined ? d.available_from : t.available_from,
    d.available_until !== undefined ? d.available_until : t.available_until);
  const anyAttempt = db.prepare('SELECT 1 FROM test_attempts WHERE test_id = ? LIMIT 1').get(id);
  if (anyAttempt) {
    const after = { ...next, duration_min: d.duration_min ?? t.duration_min, negative_marks: d.negative_marks ?? t.negative_marks };
    const locked = LOCKED_WHEN_ATTEMPTED.filter((k) => after[k] !== t[k]);
    if (locked.length) throw ApiError.conflict(`Students have already attempted this test; ${locked.join(', ')} can no longer be changed`);
  }
  const vals = { ...d, ...next };
  if (d.answers_visibility !== undefined || d.show_answers !== undefined) {
    vals.answers_visibility = answersMode(d, t.answers_visibility);
    vals.show_answers = vals.answers_visibility !== 'never';
  }
  const cols = ['course_id', 'batch_id', 'subject_id', 'title', 'type', 'instructions', 'duration_min', 'negative_marks',
    'available_from', 'available_until', 'show_answers', 'answers_visibility'].filter((k) => vals[k] !== undefined);
  const v = cols.map((k) => (typeof vals[k] === 'boolean' ? (vals[k] ? 1 : 0) : vals[k]));
  db.prepare(`UPDATE tests SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...v, nowIso(), id);
  return get(user, id);
}

export function remove(user, id) {
  const t = accessibleTest(user, id);
  if (db.prepare('SELECT 1 FROM test_attempts WHERE test_id = ? LIMIT 1').get(id)) {
    throw ApiError.conflict('Students have already attempted this test. Close it instead of deleting it.');
  }
  db.prepare('DELETE FROM tests WHERE id = ?').run(id);
  return t;
}

export function publish(user, id) {
  const t = accessibleTest(user, id);
  if (t.status === 'published') return get(user, id);
  if (t.question_count < 1) throw ApiError.conflict('Add at least one question before publishing');
  db.prepare("UPDATE tests SET status = 'published', updated_at = ? WHERE id = ?").run(nowIso(), id);
  if (t.status === 'draft') {
    const recipients = t.batch_id != null ? batchStudentIds(t.batch_id) : courseStudentIds(t.course_id);
    notify(recipients, {
      type: 'test_published', title: `New test: ${t.title}`,
      body: `${t.course_title} · ${t.question_count} questions · ${t.duration_min} min`, link: '/portal/student/tests.html',
    });
  }
  return get(user, id);
}

export function close(user, id) {
  const t = accessibleTest(user, id);
  if (t.status === 'draft') throw ApiError.conflict('A draft test cannot be closed; publish it or delete it');
  transaction(() => {
    db.prepare("UPDATE tests SET status = 'closed', updated_at = ? WHERE id = ?").run(nowIso(), id);
    // Closing ends every running attempt with its saved answers: otherwise a student could keep answering after
    // 'after_close' answers were revealed to everyone else.
    const running = db.prepare("SELECT * FROM test_attempts WHERE test_id = ? AND status = 'in_progress'").all(id)
      .map((a) => ({ ...a, answers: JSON.parse(a.answers || '{}') }));
    for (const a of running) finalize(t, a, a.answers);
  });
  return get(user, id);
}

// ---------- staff: questions ----------
function assertDraft(t) {
  if (t.status !== 'draft') throw ApiError.conflict('Questions can only be changed while the test is a draft');
}

function assertCorrectIndex(options, idx) {
  if (idx < 0 || idx >= options.length) {
    throw ApiError.validation('correct_index must point to one of the options', [{ field: 'correct_index', message: `Must be between 0 and ${options.length - 1}` }]);
  }
}

export function addQuestion(user, testId, d) {
  const t = accessibleTest(user, testId);
  assertDraft(t);
  assertCorrectIndex(d.options, d.correct_index);
  const order = d.sort_order ?? (db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM test_questions WHERE test_id = ?').get(testId).n);
  const res = db.prepare(`INSERT INTO test_questions (test_id, question, options, correct_index, marks, explanation, sort_order)
                          VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(testId, d.question, JSON.stringify(d.options), d.correct_index, d.marks, d.explanation ?? null, order);
  db.prepare('UPDATE tests SET updated_at = ? WHERE id = ?').run(nowIso(), testId);
  return shapeQuestion(db.prepare('SELECT * FROM test_questions WHERE id = ?').get(Number(res.lastInsertRowid)));
}

function questionWithTest(user, qid) {
  const q = db.prepare('SELECT * FROM test_questions WHERE id = ?').get(qid);
  if (!q) throw ApiError.notFound('Question');
  const t = accessibleTest(user, q.test_id);
  return { q: shapeQuestion(q), t };
}

export function updateQuestion(user, qid, d) {
  const { q, t } = questionWithTest(user, qid);
  assertDraft(t);
  const options = d.options ?? q.options;
  assertCorrectIndex(options, d.correct_index ?? q.correct_index);
  const vals = { ...d };
  if (vals.options) vals.options = JSON.stringify(vals.options);
  const cols = ['question', 'options', 'correct_index', 'marks', 'explanation', 'sort_order'].filter((k) => vals[k] !== undefined);
  db.prepare(`UPDATE test_questions SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => vals[k]), qid);
  db.prepare('UPDATE tests SET updated_at = ? WHERE id = ?').run(nowIso(), t.id);
  return { question: shapeQuestion(db.prepare('SELECT * FROM test_questions WHERE id = ?').get(qid)), test_id: t.id };
}

export function deleteQuestion(user, qid) {
  const { q, t } = questionWithTest(user, qid);
  assertDraft(t);
  db.prepare('DELETE FROM test_questions WHERE id = ?').run(qid);
  return { ...q, test_id: t.id };
}

// ---------- staff: results ----------
export function results(user, id) {
  const t = accessibleTest(user, id);
  const rows = db.prepare(`
    SELECT a.id AS attempt_id, a.student_id, u.name, u.email, a.score, a.max_score, a.correct, a.wrong, a.unanswered,
           a.started_at, a.submitted_at
    FROM test_attempts a JOIN users u ON u.id = a.student_id
    WHERE a.test_id = ? AND a.status = 'submitted'
    ORDER BY a.score DESC, a.submitted_at ASC`).all(id).map((r) => ({ ...r, percentage: percentOf(r.score, r.max_score) }));
  // §25 / review MED 4: teachers get contact details only for students of their own batches.
  if (isTeacherScoped(user)) {
    const own = new Set(db.prepare(`SELECT DISTINCT e.student_id FROM enrollments e JOIN batches b ON b.id = e.batch_id
                                    WHERE b.teacher_id = ?`).all(user.id).map((x) => x.student_id));
    for (const r of rows) if (!own.has(r.student_id)) r.email = null;
  }
  const scores = rows.map((r) => r.score);
  const stats = {
    attempts: rows.length,
    in_progress: db.prepare("SELECT COUNT(*) AS n FROM test_attempts WHERE test_id = ? AND status = 'in_progress'").get(id).n,
    average: scores.length ? round2(scores.reduce((a, b) => a + b, 0) / scores.length) : 0,
    highest: scores.length ? Math.max(...scores) : 0,
    lowest: scores.length ? Math.min(...scores) : 0,
    average_percentage: rows.length ? round2(rows.reduce((a, r) => a + r.percentage, 0) / rows.length) : 0,
    max_score: t.total_marks,
  };
  return { test: t, stats, attempts: rows };
}

// ---------- student ----------
function attemptOf(testId, studentId) {
  const a = db.prepare('SELECT * FROM test_attempts WHERE test_id = ? AND student_id = ?').get(testId, studentId);
  return a ? { ...a, answers: JSON.parse(a.answers || '{}') } : null;
}

/** ends_at = started_at + duration, capped by available_until. */
function endsAtMs(t, attempt) {
  const byDuration = Date.parse(attempt.started_at) + t.duration_min * 60_000;
  return t.available_until ? Math.min(byDuration, Date.parse(t.available_until)) : byDuration;
}

/** Tests a student may see: published/closed, their course, and (if batch-specific) their batch. */
function studentTest(studentId, testId) {
  const t = db.prepare(`${TEST_SELECT} WHERE t.id = ?`).get(testId);
  const courseIds = studentCourseIds(studentId);
  const batchIds = studentBatchIds(studentId);
  if (!t || t.status === 'draft' || !courseIds.includes(t.course_id) || (t.batch_id != null && !batchIds.includes(t.batch_id))) {
    throw ApiError.notFound('Test');
  }
  return shapeTest(t);
}

function finalize(t, attempt, answers) {
  const qs = questionsOf(t.id);
  const r = scoreAnswers(qs, answers, t.negative_marks);
  const submittedAt = nowIso();
  const res = db.prepare(`UPDATE test_attempts SET status = 'submitted', submitted_at = ?, answers = ?, score = ?, max_score = ?,
                            correct = ?, wrong = ?, unanswered = ?
                          WHERE id = ? AND status = 'in_progress'`)
    .run(submittedAt, JSON.stringify(answers), r.score, r.max_score, r.correct, r.wrong, r.unanswered, attempt.id);
  return Number(res.changes) > 0;
}

/** Auto-submits an in-progress attempt whose time (plus grace) has run out. Returns true if it did. */
function finalizeIfExpired(t, attempt) {
  if (attempt?.status !== 'in_progress') return false;
  if (Date.now() <= endsAtMs(t, attempt) + GRACE_MS) return false;
  finalize(t, attempt, attempt.answers);
  return true;
}

function stateOf(t, attempt) {
  const now = Date.now();
  if (attempt?.status === 'submitted') return 'submitted';
  if (attempt?.status === 'in_progress') return 'in_progress';
  if (t.status === 'closed' || (t.available_until && now > Date.parse(t.available_until))) return 'missed';
  if (t.available_from && now < Date.parse(t.available_from)) return 'upcoming';
  return 'available';
}

const attemptSummary = (t, a) => (a ? {
  id: a.id, status: a.status, started_at: a.started_at, submitted_at: a.submitted_at,
  ends_at: new Date(endsAtMs(t, a)).toISOString(),
  score: a.score, max_score: a.max_score, percentage: a.status === 'submitted' ? percentOf(a.score, a.max_score) : null,
} : null);

export function studentList(studentId) {
  const courseIds = studentCourseIds(studentId);
  const batchIds = studentBatchIds(studentId);
  const rows = db.prepare(`${TEST_SELECT}
    WHERE t.status IN ('published','closed') AND t.course_id IN (${inList(courseIds)})
      AND (t.batch_id IS NULL OR t.batch_id IN (${inList(batchIds)}))
    ORDER BY COALESCE(t.available_from, t.created_at) DESC, t.id DESC`).all(...courseIds, ...batchIds).map(shapeTest);
  return rows.map((t) => {
    let a = attemptOf(t.id, studentId);
    if (finalizeIfExpired(t, a)) a = attemptOf(t.id, studentId);
    return {
      id: t.id, title: t.title, type: t.type, instructions: t.instructions, course_id: t.course_id, course_title: t.course_title,
      batch_id: t.batch_id, batch_name: t.batch_name, subject_name: t.subject_name, duration_min: t.duration_min,
      negative_marks: t.negative_marks, question_count: t.question_count, total_marks: t.total_marks,
      available_from: t.available_from, available_until: t.available_until, status: t.status,
      state: stateOf(t, a), attempt: attemptSummary(t, a),
    };
  });
}

/** Questions for the exam screen — never includes correct_index or explanation. */
const examQuestions = (testId) => questionsOf(testId).map((q) => ({ id: q.id, question: q.question, options: q.options, marks: q.marks }));

export function start(studentId, testId) {
  const t = studentTest(studentId, testId);
  let a = attemptOf(testId, studentId);
  if (a && finalizeIfExpired(t, a)) throw ApiError.conflict('Time is up for this test. Your saved answers were submitted.');
  if (a?.status === 'submitted') throw ApiError.conflict('You have already attempted this test');
  if (!a) {
    const state = stateOf(t, null);
    if (state === 'upcoming') throw ApiError.conflict(`This test opens at ${t.available_from}`);
    if (state === 'missed') throw ApiError.conflict('This test is closed');
    if (t.question_count < 1) throw ApiError.conflict('This test has no questions');
    try {
      db.prepare("INSERT INTO test_attempts (test_id, student_id, status, started_at, answers) VALUES (?, ?, 'in_progress', ?, '{}')")
        .run(testId, studentId, nowIso());
    } catch (err) {
      if (!/UNIQUE/i.test(String(err.message))) throw err; // concurrent start: fall through and resume
    }
    a = attemptOf(testId, studentId);
    if (a.status !== 'in_progress') throw ApiError.conflict('You have already attempted this test');
  }
  return {
    attempt_id: a.id,
    test: { id: t.id, title: t.title, type: t.type, instructions: t.instructions, duration_min: t.duration_min,
      negative_marks: t.negative_marks, total_marks: t.total_marks, question_count: t.question_count, course_title: t.course_title, subject_name: t.subject_name },
    started_at: a.started_at,
    ends_at: new Date(endsAtMs(t, a)).toISOString(),
    server_time: nowIso(),
    questions: examQuestions(testId),
    answers: a.answers,
  };
}

/** Validates {qid: idx|null}; returns a clean object keyed by question id strings. */
function cleanAnswers(testId, answers) {
  const qs = new Map(questionsOf(testId).map((q) => [String(q.id), q]));
  const out = {};
  const errors = [];
  for (const [k, v] of Object.entries(answers || {})) {
    const q = qs.get(String(k));
    if (!q) { errors.push({ field: `answers.${k}`, message: 'Not a question of this test' }); continue; }
    if (v === null) { out[k] = null; continue; }
    if (!Number.isInteger(v) || v < 0 || v >= q.options.length) { errors.push({ field: `answers.${k}`, message: 'Invalid option' }); continue; }
    out[k] = v;
  }
  if (errors.length) throw ApiError.validation('Some answers are invalid', errors);
  return out;
}

function inProgressAttempt(studentId, testId) {
  const t = studentTest(studentId, testId);
  const a = attemptOf(testId, studentId);
  if (!a) throw ApiError.conflict('Start the test first');
  if (a.status === 'submitted') throw ApiError.conflict('This test has already been submitted');
  return { t, a };
}

/** Autosave: an idempotent merge of {qid: idx|null} into the attempt, read-merge-write in one transaction. */
export function saveAnswers(studentId, testId, answers) {
  const { t, a } = inProgressAttempt(studentId, testId);
  if (finalizeIfExpired(t, a)) throw ApiError.conflict('Time is up for this test. Your saved answers were submitted.');
  const clean = cleanAnswers(testId, answers);
  const merged = transaction(() => {
    const cur = db.prepare("SELECT answers FROM test_attempts WHERE id = ? AND status = 'in_progress'").get(a.id);
    if (!cur) throw ApiError.conflict('This test has already been submitted');
    const next = { ...JSON.parse(cur.answers || '{}'), ...clean };
    db.prepare("UPDATE test_attempts SET answers = ? WHERE id = ? AND status = 'in_progress'").run(JSON.stringify(next), a.id);
    return next;
  });
  return { saved: true, saved_at: nowIso(), answers: merged, ends_at: new Date(endsAtMs(t, a)).toISOString() };
}

export function submit(studentId, testId, answers) {
  const { t, a } = inProgressAttempt(studentId, testId);
  const withinTime = Date.now() <= endsAtMs(t, a) + GRACE_MS;
  // Late submissions only score what was saved before the deadline.
  const final = withinTime && answers ? { ...a.answers, ...cleanAnswers(testId, answers) } : a.answers;
  if (!transaction(() => finalize(t, a, final))) throw ApiError.conflict('This test has already been submitted');
  return { ...result(studentId, testId), late: !withinTime };
}

export function result(studentId, testId) {
  const t = studentTest(studentId, testId);
  let a = attemptOf(testId, studentId);
  if (a && finalizeIfExpired(t, a)) a = attemptOf(testId, studentId);
  if (!a || a.status !== 'submitted') throw ApiError.conflict('You have not submitted this test yet');
  const reveal = answersRevealed(t);
  const questions = questionsOf(testId).map((q) => {
    const yours = a.answers[String(q.id)] ?? null;
    const item = { id: q.id, question: q.question, options: q.options, marks: q.marks, your_answer: yours };
    if (reveal) {
      item.correct_index = q.correct_index;
      item.explanation = q.explanation;
      item.is_correct = yours === null ? null : yours === q.correct_index;
    }
    return item;
  });
  return {
    test: { id: t.id, title: t.title, type: t.type, course_title: t.course_title, subject_name: t.subject_name,
      negative_marks: t.negative_marks, duration_min: t.duration_min, show_answers: t.show_answers,
      answers_visibility: t.answers_visibility, answers_visible: reveal,
      answers_available_at: t.answers_visibility === 'after_close' && !reveal ? (t.available_until || null) : null },
    attempt_id: a.id,
    started_at: a.started_at,
    submitted_at: a.submitted_at,
    score: a.score,
    max_score: a.max_score,
    percentage: percentOf(a.score, a.max_score),
    correct: a.correct,
    wrong: a.wrong,
    unanswered: a.unanswered,
    questions,
  };
}

