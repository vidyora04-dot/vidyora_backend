// §39.1 who may edit / preview / learn a course's curriculum.
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { studentCourseIds, teacherBatchIds, teacherCourseIds } from '../../utils/scope.js';

/** courses.manage → every course (unscoped). */
export const managesAllCourses = (user) => hasPermission(user, 'courses.manage');

/** courses.manage → every course; curriculum.edit → courses in which the user teaches a batch. */
export function canEditCurriculum(user, courseId) {
  if (!user) return false;
  if (managesAllCourses(user)) return true;
  if (!hasPermission(user, 'curriculum.edit')) return false;
  return teacherCourseIds(user.id).includes(Number(courseId));
}

/** Course ids a scoped editor may edit (null = all). */
export const editableCourseIds = (user) => (managesAllCourses(user) ? null : teacherCourseIds(user.id));

export function findCourse(courseId) {
  const c = db.prepare('SELECT * FROM courses WHERE id = ?').get(courseId);
  if (!c) throw ApiError.notFound('Course');
  return c;
}

/** Course row, 404 unknown, 403 out of the caller's editor scope. */
export function assertEditor(user, courseId) {
  const c = findCourse(courseId);
  if (!canEditCurriculum(user, c.id)) throw ApiError.forbidden('You can only edit the curriculum of courses you teach');
  return c;
}

export const isEnrolledIn = (user, courseId) => !!user && studentCourseIds(user.id).includes(Number(courseId));

/** Scoped editors (no courses.manage) may only link batch-bound items of their own batches. */
export function ownsBatch(user, batchId) {
  if (batchId == null || managesAllCourses(user)) return true;
  return teacherBatchIds(user.id).includes(Number(batchId));
}
