// CSV exports (§18). Admin: reports.export. Teachers: attendance / test results / assignment grades of their own
// batches via the same endpoints when they hold attendance.manage / tests.read / assignments.read (scope enforced).
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { inList, isTeacherScoped, teacherBatchIds, teacherCourseIds } from '../../utils/scope.js';
import { percentOf } from '../tests/tests.service.js';
import { exportRows as auditExportRows } from '../audit/audit.service.js';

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

// ---------- §36 participation + audit log ----------
const IST_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
/** UTC ISO → "YYYY-MM-DD HH:MM:SS" wall-clock time in IST ('' for null). */
export function istText(iso) {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const p = Object.fromEntries(IST_PARTS.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/**
 * GET /exports/participation.csv?class_id= (attendance.manage or reports.export; teachers: own batches).
 * One row per person: every active student of the batch (joined or not) + anyone else who joined the live room.
 */
export function participation(user, { class_id }) {
  const c = db.prepare('SELECT lc.id, lc.title, lc.starts_at, lc.batch_id, b.name AS batch, b.teacher_id FROM live_classes lc JOIN batches b ON b.id = lc.batch_id WHERE lc.id = ?').get(class_id);
  if (!c) throw ApiError.notFound('Class');
  if (!can(user, 'reports.export') && isTeacherScoped(user) && c.teacher_id !== user.id) {
    throw ApiError.forbidden('You can only export your own batches');
  }
  const rows = db.prepare(`
    WITH people AS (
      SELECT e.student_id AS user_id FROM enrollments e WHERE e.batch_id = ? AND e.status = 'active'
      UNION SELECT p.user_id FROM class_participation p WHERE p.class_id = ?
    ), part AS (
      SELECT user_id, MIN(joined_at) AS first_joined_at, MAX(COALESCE(left_at, joined_at)) AS last_left_at,
             SUM(seconds) AS seconds, COUNT(*) AS sessions, SUM(left_at IS NULL) AS online
      FROM class_participation WHERE class_id = ? GROUP BY user_id
    )
    SELECT u.name, u.email, r.key AS role, a.status AS attendance, part.first_joined_at, part.last_left_at,
           COALESCE(part.seconds, 0) AS seconds, COALESCE(part.sessions, 0) AS sessions, COALESCE(part.online, 0) AS online
    FROM people JOIN users u ON u.id = people.user_id JOIN roles r ON r.id = u.role_id
    LEFT JOIN part ON part.user_id = people.user_id
    LEFT JOIN class_attendance a ON a.class_id = ? AND a.student_id = people.user_id
    ORDER BY CASE r.key WHEN 'student' THEN 1 ELSE 0 END, u.name`).all(c.batch_id, c.id, c.id, c.id);
  return {
    header: ['Class', 'Class start (IST)', 'Batch', 'Name', 'Email', 'Role', 'Attendance', 'First joined (IST)', 'Last left (IST)',
      'Minutes in class', 'Sessions', 'Still connected', 'First joined (UTC)', 'Last left (UTC)'],
    rows: rows.map((r) => [c.title, istText(c.starts_at), c.batch, r.name, r.email, r.role,
      r.role === 'student' ? (r.attendance ?? 'not marked') : '', istText(r.first_joined_at), r.online ? '' : istText(r.last_left_at),
      Math.round((r.seconds / 60) * 10) / 10, r.sessions, r.online > 0, r.first_joined_at, r.online ? null : r.last_left_at]),
  };
}

/** GET /exports/audit-logs.csv (super_admin only, same filters as GET /audit-logs, newest first, capped). */
export function auditLogs(user, query) {
  if (!user?.isSuperAdmin) throw ApiError.forbidden('Only a super admin can export the audit log');
  const search = typeof query.search === 'string' ? query.search.trim().slice(0, 100) : '';
  const { rows, truncated } = auditExportRows(query, search);
  const out = rows.map((r) => [r.id, istText(r.created_at), r.created_at, r.user_name ?? (r.user_id ? 'Former user' : 'System / anonymous'),
    r.user_email, r.action, r.entity, r.entity_id, r.ip, r.meta]);
  return { header: ['ID', 'Time (IST)', 'Time (UTC)', 'User', 'Email', 'Action', 'Entity', 'Entity ID', 'IP', 'Details (JSON)'], rows: out, truncated };
}
