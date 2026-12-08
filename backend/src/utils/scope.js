// Row-level access helpers (teachers → own batches, students → own active enrolments).
import { db } from '../db/connection.js';
import { ApiError } from './ApiError.js';

/** Teachers are restricted to their own batches; every other staff role sees everything they have permission for. */
export const isTeacherScoped = (user) => user?.role === 'teacher';

export const teacherBatchIds = (teacherId) =>
  db.prepare('SELECT id FROM batches WHERE teacher_id = ?').all(teacherId).map((r) => r.id);

export const teacherCourseIds = (teacherId) =>
  db.prepare('SELECT DISTINCT course_id FROM batches WHERE teacher_id = ?').all(teacherId).map((r) => r.course_id);

export const studentBatchIds = (studentId) =>
  db.prepare("SELECT batch_id FROM enrollments WHERE student_id = ? AND status = 'active'").all(studentId).map((r) => r.batch_id);

export const studentCourseIds = (studentId) => db.prepare(`
  SELECT DISTINCT b.course_id FROM enrollments e JOIN batches b ON b.id = e.batch_id
  WHERE e.student_id = ? AND e.status = 'active'`).all(studentId).map((r) => r.course_id);

/** Throws FORBIDDEN when a scoped teacher touches a batch that is not theirs. */
export function assertBatchAccess(user, batch) {
  if (isTeacherScoped(user) && batch.teacher_id !== user.id) {
    throw ApiError.forbidden('You can only manage your own batches');
  }
}

export function assertCourseAccess(user, courseId) {
  if (isTeacherScoped(user) && !teacherCourseIds(user.id).includes(Number(courseId))) {
    throw ApiError.forbidden('You can only manage courses you teach');
  }
}

/** "?, ?, ?" for an IN list; returns "NULL" for an empty list so the IN never matches. */
export const inList = (arr) => (arr.length ? arr.map(() => '?').join(', ') : 'NULL');
