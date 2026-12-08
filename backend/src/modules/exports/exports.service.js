// CSV exports (§18). Admin: reports.export. Teachers: attendance / test results / assignment grades of their own
// batches via the same endpoints when they hold attendance.manage / tests.read / assignments.read (scope enforced).
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { inList, isTeacherScoped, teacherBatchIds, teacherCourseIds } from '../../utils/scope.js';
import { percentOf } from '../tests/tests.service.js';

const can = (user, key) => hasPermission(user, key);

/** reports.export → everything; otherwise the fallback permission with teacher scope. */
function scopeFor(user, fallbackPerm) {
  if (can(user, 'reports.export')) return { all: true };
  if (can(user, fallbackPerm) && isTeacherScoped(user)) return { all: false, batchIds: teacherBatchIds(user.id), courseIds: teacherCourseIds(user.id) };
  throw ApiError.forbidden(`Missing permission: reports.export or ${fallbackPerm}`);
}

export function users(user, { role }) {
  if (!can(user, 'reports.export')) throw ApiError.forbidden('Missing permission: reports.export');
  const rows = db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, r.key AS role, u.status, sp.class_level, sp.city, u.created_at, u.last_login_at
    FROM users u JOIN roles r ON r.id = u.role_id LEFT JOIN student_profiles sp ON sp.user_id = u.id
    WHERE u.anonymized_at IS NULL ${role ? 'AND r.key = ?' : ''} ORDER BY u.id`).all(...(role ? [role] : []));
  return {
    header: ['ID', 'Name', 'Email', 'Phone', 'Role', 'Status', 'Class', 'City', 'Created at', 'Last login'],
    rows: rows.map((u) => [u.id, u.name, u.email, u.phone, u.role, u.status, u.class_level, u.city, u.created_at, u.last_login_at]),
  };
}

export function enquiries(user, { status, type }) {
  if (!can(user, 'reports.export')) throw ApiError.forbidden('Missing permission: reports.export');
  const where = [];
  const p = [];
  if (status) { where.push('status = ?'); p.push(status); }
  if (type) { where.push('type = ?'); p.push(type); }
  const rows = db.prepare(`SELECT * FROM enquiries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC`).all(...p);
  return {
    header: ['ID', 'Name', 'Phone', 'Email', 'Course interest', 'Type', 'Status', 'Message', 'Notes', 'Created at'],
    rows: rows.map((e) => [e.id, e.name, e.phone, e.email, e.course_interest, e.type, e.status, e.message, e.notes, e.created_at]),
  };
}

export function attendance(user, { batch_id }) {
  const sc = scopeFor(user, 'attendance.manage');
  let batchIds;
  if (batch_id) {
    if (!db.prepare('SELECT 1 FROM batches WHERE id = ?').get(batch_id)) throw ApiError.notFound('Batch');
    if (!sc.all && !sc.batchIds.includes(batch_id)) throw ApiError.forbidden('You can only export your own batches');
    batchIds = [batch_id];
  } else {
    batchIds = sc.all ? db.prepare('SELECT id FROM batches').all().map((b) => b.id) : sc.batchIds;
  }
  const rows = db.prepare(`
    SELECT b.name AS batch, lc.starts_at, lc.title, s.name AS subject, u.name AS student, u.email,
           a.status, a.joined_at, lc.status AS class_status
    FROM live_classes lc
    JOIN batches b ON b.id = lc.batch_id
    JOIN enrollments e ON e.batch_id = lc.batch_id AND e.status = 'active'
    JOIN users u ON u.id = e.student_id
    LEFT JOIN subjects s ON s.id = lc.subject_id
    LEFT JOIN class_attendance a ON a.class_id = lc.id AND a.student_id = e.student_id
    WHERE lc.batch_id IN (${inList(batchIds)}) AND lc.status IN ('completed','live')
    ORDER BY b.name, lc.starts_at, u.name`).all(...batchIds);
  return {
    header: ['Batch', 'Class date (UTC)', 'Class', 'Subject', 'Student', 'Email', 'Status', 'Joined at'],
    rows: rows.map((r) => [r.batch, r.starts_at, r.title, r.subject, r.student, r.email,
      r.status ?? (r.class_status === 'completed' ? 'absent (unmarked)' : ''), r.joined_at]),
  };
}

export function testResults(user, { test_id }) {
  const sc = scopeFor(user, 'tests.read');
  const t = db.prepare('SELECT id, title, course_id, batch_id FROM tests WHERE id = ?').get(test_id);
  if (!t) throw ApiError.notFound('Test');
  if (!sc.all && (!sc.courseIds.includes(t.course_id) || (t.batch_id != null && !sc.batchIds.includes(t.batch_id)))) {
    throw ApiError.forbidden('You can only export tests of your own batches');
  }
  const scopeSql = sc.all ? '' : `AND a.student_id IN (SELECT e.student_id FROM enrollments e WHERE e.batch_id IN (${inList(sc.batchIds)}))`;
  const rows = db.prepare(`
    SELECT u.id AS student_id, u.name, u.email, a.score, a.max_score, a.correct, a.wrong, a.unanswered, a.submitted_at
    FROM test_attempts a JOIN users u ON u.id = a.student_id
    WHERE a.test_id = ? AND a.status = 'submitted' ${scopeSql}
    ORDER BY a.score DESC, u.name`).all(test_id, ...(sc.all ? [] : sc.batchIds));
  return {
    header: ['Student', 'Email', 'Score', 'Max score', 'Percentage', 'Correct', 'Wrong', 'Unanswered', 'Submitted at'],
    rows: rows.map((r) => [r.name, r.email, r.score, r.max_score, percentOf(r.score, r.max_score), r.correct, r.wrong, r.unanswered, r.submitted_at]),
  };
}

export function assignmentGrades(user, { assignment_id }) {
  const sc = scopeFor(user, 'assignments.read');
  const a = db.prepare('SELECT id, title, course_id, batch_id, max_marks FROM assignments WHERE id = ?').get(assignment_id);
  if (!a) throw ApiError.notFound('Assignment');
  if (!sc.all && (!sc.courseIds.includes(a.course_id) || (a.batch_id != null && !sc.batchIds.includes(a.batch_id)))) {
    throw ApiError.forbidden('You can only export assignments of your own batches');
  }
  const where = ["e.status = 'active'", 'b.course_id = ?'];
  const p = [a.course_id];
  if (a.batch_id != null) { where.push('b.id = ?'); p.push(a.batch_id); }
  if (!sc.all) { where.push(`b.id IN (${inList(sc.batchIds)})`); p.push(...sc.batchIds); }
  const rows = db.prepare(`
    SELECT DISTINCT u.id, u.name, u.email, s.status, s.submitted_at, s.is_late, s.marks, s.feedback
    FROM enrollments e JOIN batches b ON b.id = e.batch_id JOIN users u ON u.id = e.student_id
    LEFT JOIN assignment_submissions s ON s.assignment_id = ? AND s.student_id = u.id
    WHERE ${where.join(' AND ')} ORDER BY u.name`).all(a.id, ...p);
  return {
    header: ['Student', 'Email', 'Status', 'Submitted at', 'Late', 'Marks', 'Max marks', 'Feedback'],
    rows: rows.map((r) => [r.name, r.email, r.status ?? 'pending', r.submitted_at, r.submitted_at ? !!r.is_late : '', r.marks, a.max_marks, r.feedback]),
  };
}
