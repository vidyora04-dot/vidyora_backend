import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import { assertBatchAccess, isTeacherScoped } from '../../utils/scope.js';
import { notify } from '../notifications/notifications.service.js';

const BATCH_SELECT = `
  SELECT b.id, b.course_id, b.name, b.teacher_id, b.max_students, b.start_date, b.schedule_note, b.status, b.created_at,
         c.title AS course_title, c.slug AS course_slug, u.name AS teacher_name,
         (SELECT COUNT(*) FROM enrollments e WHERE e.batch_id = b.id AND e.status = 'active') AS enrolled_count
  FROM batches b
  JOIN courses c ON c.id = b.course_id
  LEFT JOIN users u ON u.id = b.teacher_id`;

const shape = (b) => ({ ...b, seats_left: Math.max(0, b.max_students - b.enrolled_count), is_full: b.enrolled_count >= b.max_students });

const activeCount = (batchId) => db.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE batch_id = ? AND status = 'active'").get(batchId).n;

export function findBatch(id) {
  const b = db.prepare(`${BATCH_SELECT} WHERE b.id = ?`).get(id);
  if (!b) throw ApiError.notFound('Batch');
  return shape(b);
}

export function list(user, { course_id, teacher_id, status }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (isTeacherScoped(user)) { where.push('b.teacher_id = ?'); params.push(user.id); }
  if (course_id) { where.push('b.course_id = ?'); params.push(course_id); }
  if (teacher_id) { where.push('b.teacher_id = ?'); params.push(teacher_id); }
  if (status) { where.push('b.status = ?'); params.push(status); }
  if (search) { where.push("(b.name LIKE ? ESCAPE '\\' OR c.title LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM batches b JOIN courses c ON c.id = b.course_id ${w}`).get(...params).n;
  const rows = db.prepare(`${BATCH_SELECT} ${w} ORDER BY CASE b.status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END, b.start_date, b.id LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { rows: rows.map(shape), meta: pageMeta({ page, limit }, total) };
}

export function getDetail(user, id) {
  const b = findBatch(id);
  assertBatchAccess(user, b);
  b.students = db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, e.id AS enrollment_id, e.status, e.enrolled_at
    FROM enrollments e JOIN users u ON u.id = e.student_id
    WHERE e.batch_id = ? ORDER BY e.status, u.name`).all(id).map((r) => ({ ...r }));
  b.subjects = db.prepare('SELECT id, name FROM subjects WHERE course_id = ? ORDER BY id').all(b.course_id).map((r) => ({ ...r }));
  return b;
}

function assertCourse(courseId) {
  if (!db.prepare('SELECT 1 FROM courses WHERE id = ?').get(courseId)) {
    throw ApiError.validation('Course does not exist', [{ field: 'course_id', message: 'Unknown course' }]);
  }
}

function assertTeacher(teacherId) {
  if (teacherId == null) return;
  const t = db.prepare('SELECT r.key AS role, u.status FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(teacherId);
  if (!t || t.role !== 'teacher') throw ApiError.validation('teacher_id must be a teacher account', [{ field: 'teacher_id', message: 'Not a teacher' }]);
  if (t.status !== 'active') throw ApiError.validation('This teacher account is suspended', [{ field: 'teacher_id', message: 'Teacher is suspended' }]);
}

export function create(user, d) {
  assertCourse(d.course_id);
  if (isTeacherScoped(user) && d.teacher_id != null && d.teacher_id !== user.id) throw ApiError.forbidden('Teachers can only create batches for themselves');
  assertTeacher(d.teacher_id);
  const res = db.prepare(`INSERT INTO batches (course_id, name, teacher_id, max_students, start_date, schedule_note, status)
                          VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(d.course_id, d.name, d.teacher_id ?? null, d.max_students, d.start_date ?? null, d.schedule_note ?? null, d.status);
  return findBatch(Number(res.lastInsertRowid));
}

export function update(user, id, d) {
  const b = findBatch(id);
  assertBatchAccess(user, b);
  if (isTeacherScoped(user) && d.teacher_id !== undefined && d.teacher_id !== user.id) throw ApiError.forbidden('You cannot reassign your batch');
  if (d.course_id !== undefined) assertCourse(d.course_id);
  if (d.course_id !== undefined && d.course_id !== b.course_id) {
    // Moving a batch with history to another course would orphan its classes' subjects, tests and assignments (QA §31).
    const used = db.prepare(`SELECT
        EXISTS (SELECT 1 FROM enrollments WHERE batch_id = ?) OR EXISTS (SELECT 1 FROM live_classes WHERE batch_id = ?)
        OR EXISTS (SELECT 1 FROM tests WHERE batch_id = ?) OR EXISTS (SELECT 1 FROM assignments WHERE batch_id = ?) AS used`)
      .get(id, id, id, id).used;
    if (used) throw ApiError.conflict('This batch already has students, classes, tests or assignments; its course cannot change. Create a new batch instead.');
  }
  if (d.teacher_id !== undefined) assertTeacher(d.teacher_id);
  if (d.max_students !== undefined && d.max_students < b.enrolled_count) {
    throw ApiError.conflict(`This batch already has ${b.enrolled_count} active students; max_students cannot be lower than that`);
  }
  const cols = ['course_id', 'name', 'teacher_id', 'max_students', 'start_date', 'schedule_note', 'status'].filter((k) => d[k] !== undefined);
  db.prepare(`UPDATE batches SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((k) => d[k]), id);
  return findBatch(id);
}

export function remove(user, id) {
  const b = findBatch(id);
  assertBatchAccess(user, b);
  // Review MED 6: never cascade away academic records. Batches with history are marked completed instead.
  const history = db.prepare(`SELECT
      (SELECT COUNT(*) FROM enrollments WHERE batch_id = ?) AS enrollments,
      (SELECT COUNT(*) FROM class_attendance a JOIN live_classes lc ON lc.id = a.class_id WHERE lc.batch_id = ?) AS attendance,
      (SELECT COUNT(*) FROM test_attempts ta JOIN tests t ON t.id = ta.test_id WHERE t.batch_id = ?) AS attempts,
      (SELECT COUNT(*) FROM assignment_submissions s JOIN assignments a ON a.id = s.assignment_id WHERE a.batch_id = ?) AS submissions`)
    .get(id, id, id, id);
  if (history.enrollments || history.attendance || history.attempts || history.submissions) {
    throw ApiError.conflict('This batch has students, attendance or results. Mark it as completed instead of deleting it.');
  }
  db.prepare('DELETE FROM batches WHERE id = ?').run(id);
  return b;
}

export function enroll(user, batchId, studentId) {
  return transaction(() => {
    const b = findBatch(batchId);
    assertBatchAccess(user, b);
    if (b.status === 'completed') throw ApiError.conflict('Cannot enrol students into a completed batch');
    const s = db.prepare('SELECT u.id, u.name, u.status, r.key AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(studentId);
    if (!s || s.role !== 'student') throw ApiError.validation('student_id must be a student account', [{ field: 'student_id', message: 'Not a student' }]);
    if (s.status !== 'active') throw ApiError.validation('This student account is suspended', [{ field: 'student_id', message: 'Student is suspended' }]);

    const existing = db.prepare('SELECT id, status FROM enrollments WHERE batch_id = ? AND student_id = ?').get(batchId, studentId);
    if (existing?.status === 'active') throw ApiError.conflict('Student is already enrolled in this batch');
    if (activeCount(batchId) >= b.max_students) {
      throw ApiError.batchFull(`Batch "${b.name}" is full (${b.max_students}/${b.max_students} students)`);
    }
    let enrollmentId;
    if (existing) {
      db.prepare("UPDATE enrollments SET status = 'active', enrolled_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(existing.id);
      enrollmentId = existing.id;
    } else {
      enrollmentId = Number(db.prepare('INSERT INTO enrollments (batch_id, student_id) VALUES (?, ?)').run(batchId, studentId).lastInsertRowid);
    }
    const e = db.prepare('SELECT id, batch_id, student_id, status, enrolled_at FROM enrollments WHERE id = ?').get(enrollmentId);
    notify([studentId], {
      type: 'enrollment_added', title: `You have been enrolled in ${b.name}`,
      body: `${b.course_title}${b.teacher_name ? ` · Teacher: ${b.teacher_name}` : ''}${b.schedule_note ? ` · ${b.schedule_note}` : ''}`,
      link: '/portal/student/courses.html',
    });
    return { ...e, student_name: s.name, batch_name: b.name, enrolled_count: activeCount(batchId), max_students: b.max_students };
  });
}

export function unenroll(user, enrollmentId) {
  const e = db.prepare('SELECT id, batch_id, student_id, status FROM enrollments WHERE id = ?').get(enrollmentId);
  if (!e) throw ApiError.notFound('Enrollment');
  assertBatchAccess(user, findBatch(e.batch_id));
  db.prepare("UPDATE enrollments SET status = 'removed' WHERE id = ?").run(enrollmentId);
  return { ...e, status: 'removed' };
}
