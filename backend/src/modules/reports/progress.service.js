// Student progress (attendance + test performance), per student and per batch.
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { assertBatchAccess } from '../../utils/scope.js';
import { studentAttendance } from '../attendance/attendance.service.js';
import { percentOf } from '../tests/tests.service.js';
import { assignmentSummary } from '../assignments/assignments.service.js'; // v3

const round2 = (n) => Math.round(n * 100) / 100;
const avg = (xs) => (xs.length ? round2(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);

/** Submitted attempts of a student (optionally limited to tests of one batch's course / that batch). */
function submittedAttempts(studentId, { courseId, batchId } = {}) {
  const where = ["a.student_id = ?", "a.status = 'submitted'"];
  const params = [studentId];
  if (courseId) { where.push('t.course_id = ?'); params.push(courseId); }
  if (batchId) { where.push('(t.batch_id IS NULL OR t.batch_id = ?)'); params.push(batchId); }
  return db.prepare(`
    SELECT a.id AS attempt_id, t.id AS test_id, t.title, t.type, c.title AS course_title, s.name AS subject_name,
           a.score, a.max_score, a.correct, a.wrong, a.unanswered, a.submitted_at
    FROM test_attempts a
    JOIN tests t ON t.id = a.test_id
    JOIN courses c ON c.id = t.course_id
    LEFT JOIN subjects s ON s.id = t.subject_id
    WHERE ${where.join(' AND ')}
    ORDER BY a.submitted_at DESC`).all(...params).map((r) => ({ ...r, percentage: percentOf(r.score, r.max_score) }));
}

export function studentProgress(studentId) {
  const { summary } = studentAttendance(studentId);
  const attempts = submittedAttempts(studentId);
  const bySubject = new Map();
  for (const a of attempts) {
    const key = a.subject_name || 'General';
    if (!bySubject.has(key)) bySubject.set(key, []);
    bySubject.get(key).push(a.percentage);
  }
  return {
    attendance: summary,
    tests: {
      attempted: attempts.length,
      average_percentage: avg(attempts.map((a) => a.percentage)),
      by_subject: [...bySubject.entries()].map(([subject, ps]) => ({ subject, attempts: ps.length, average_percentage: avg(ps) }))
        .sort((x, y) => x.subject.localeCompare(y.subject)),
    },
    assignments: assignmentSummary(studentId), // v3: {total, submitted, graded, average_percentage}
    classes_completed: summary.total,
    recent_results: attempts.slice(0, 5),
  };
}

export function userProgress(userId) {
  const u = db.prepare('SELECT u.id, r.key AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(userId);
  if (!u) throw ApiError.notFound('User');
  if (u.role !== 'student') throw ApiError.validation('Progress is only available for student accounts');
  return studentProgress(u.id);
}

export function batchProgress(user, batchId) {
  const b = db.prepare('SELECT id, course_id, teacher_id FROM batches WHERE id = ?').get(batchId);
  if (!b) throw ApiError.notFound('Batch');
  assertBatchAccess(user, b);
  const students = db.prepare(`SELECT u.id, u.name, u.email FROM enrollments e JOIN users u ON u.id = e.student_id
                               WHERE e.batch_id = ? AND e.status = 'active' ORDER BY u.name`).all(batchId);
  return students.map((s) => {
    const att = studentAttendance(s.id, { batchId }).summary;
    const attempts = submittedAttempts(s.id, { courseId: b.course_id, batchId });
    return {
      student_id: s.id,
      name: s.name,
      email: s.email,
      attendance_percentage: att.percentage,
      classes_total: att.total,
      classes_attended: att.present + att.late,
      tests_attempted: attempts.length,
      average_percentage: avg(attempts.map((a) => a.percentage)),
      assignments: assignmentSummary(s.id, { courseId: b.course_id, batchId }), // v3
    };
  });
}
