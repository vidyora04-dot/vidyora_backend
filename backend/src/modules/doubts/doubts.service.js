import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import { assertCourseAccess, isTeacherScoped } from '../../utils/scope.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { removeStored } from '../../utils/uploads.js';
import { nowIso } from '../../utils/sql.js';
import { notify } from '../notifications/notifications.service.js';

export const DOUBT_SELECT = `
  SELECT d.id, d.student_id, d.course_id, d.subject_id, d.question, d.answer, d.status, d.answered_by, d.created_at, d.answered_at,
         (d.attachment_path IS NOT NULL) AS has_attachment, d.attachment_name, d.attachment_mime,
         (d.answer_attachment_path IS NOT NULL) AS has_answer_attachment, d.answer_attachment_name, d.answer_attachment_mime,
         st.name AS student_name, c.title AS course_title, s.name AS subject_name, ab.name AS answered_by_name
  FROM doubts d
  JOIN users st ON st.id = d.student_id
  JOIN courses c ON c.id = d.course_id
  LEFT JOIN subjects s ON s.id = d.subject_id
  LEFT JOIN users ab ON ab.id = d.answered_by`;

/** API shape: booleans + protected URLs (stored paths are never exposed). */
export const shapeDoubt = (r) => ({
  ...r,
  has_attachment: !!r.has_attachment,
  has_answer_attachment: !!r.has_answer_attachment,
  attachment_url: r.has_attachment ? `/api/v1/doubts/${r.id}/attachment` : null,
  answer_attachment_url: r.has_answer_attachment ? `/api/v1/doubts/${r.id}/answer-attachment` : null,
});

/**
 * Teachers see doubts only from students in their own batches of that course (§25: teachers see students of
 * their own batches only). SQL fragment with one "?" (teacher id).
 */
// §34.x perf: row-value IN (same set semantics as the former correlated EXISTS) lets SQLite start from the teacher's
// batches (idx_batches_teacher → enrollments → idx_doubts_student) instead of scanning every doubt: 2.2 → 0.14 ms
// (count) and 4.1 → 0.23 ms (page) on the perf seed (2 400 doubts; grows with the table).
const TEACHER_DOUBT_SCOPE = `(d.student_id, d.course_id) IN (SELECT e.student_id, b.course_id FROM batches b
  JOIN enrollments e ON e.batch_id = b.id WHERE b.teacher_id = ?)`;

function assertDoubtStaffAccess(user, doubtId) {
  if (!isTeacherScoped(user)) return;
  const okRow = db.prepare(`SELECT 1 FROM doubts d WHERE d.id = ? AND ${TEACHER_DOUBT_SCOPE}`).get(doubtId, user.id);
  if (!okRow) throw ApiError.forbidden('You can only answer doubts from students in your own batches');
}

export function list(user, { status, course_id }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (isTeacherScoped(user)) {
    where.push(TEACHER_DOUBT_SCOPE);
    params.push(user.id);
  }
  if (status) { where.push('d.status = ?'); params.push(status); }
  if (course_id) { where.push('d.course_id = ?'); params.push(course_id); }
  if (search) { where.push("(d.question LIKE ? ESCAPE '\\' OR st.name LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM doubts d JOIN users st ON st.id = d.student_id ${w}`).get(...params).n;
  const rows = db.prepare(`${DOUBT_SELECT} ${w} ORDER BY CASE d.status WHEN 'open' THEN 0 ELSE 1 END, d.created_at DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);
  return { rows: rows.map(shapeDoubt), meta: pageMeta({ page, limit }, total) };
}

export function answer(user, id, text, upload) {
  const d = db.prepare('SELECT id, course_id, student_id, answer_attachment_path FROM doubts WHERE id = ?').get(id);
  if (!d) throw ApiError.notFound('Doubt');
  assertCourseAccess(user, d.course_id);
  assertDoubtStaffAccess(user, id);
  db.prepare("UPDATE doubts SET answer = ?, status = 'answered', answered_by = ?, answered_at = ? WHERE id = ?")
    .run(text, user.id, nowIso(), id);
  if (upload) {
    db.prepare('UPDATE doubts SET answer_attachment_path = ?, answer_attachment_name = ?, answer_attachment_mime = ? WHERE id = ?')
      .run(upload.rel, upload.name, upload.mime, id);
    if (d.answer_attachment_path) removeStored(d.answer_attachment_path);
  }
  const out = shapeDoubt(db.prepare(`${DOUBT_SELECT} WHERE d.id = ?`).get(id));
  notify([d.student_id], {
    type: 'doubt_answered', title: 'Your doubt has been answered',
    body: `${out.answered_by_name} answered: ${out.question.slice(0, 140)}`, link: '/portal/student/doubts.html',
  });
  return out;
}

/** File for GET /doubts/:id/attachment|answer-attachment: the asking student, or staff with doubts.answer in scope. */
export function attachmentFor(user, id, which) {
  const d = db.prepare(`SELECT id, student_id, course_id, attachment_path, attachment_name, attachment_mime,
                               answer_attachment_path, answer_attachment_name, answer_attachment_mime FROM doubts WHERE id = ?`).get(id);
  if (!d) throw ApiError.notFound('Doubt');
  const owner = d.student_id === user.id;
  let staff = false;
  if (!owner && hasPermission(user, 'doubts.answer')) {
    staff = !isTeacherScoped(user) || !!db.prepare(`SELECT 1 FROM doubts d WHERE d.id = ? AND ${TEACHER_DOUBT_SCOPE}`).get(id, user.id);
  }
  if (!owner && !staff) throw ApiError.notFound('Doubt');
  const f = which === 'answer'
    ? { rel: d.answer_attachment_path, name: d.answer_attachment_name, mime: d.answer_attachment_mime }
    : { rel: d.attachment_path, name: d.attachment_name, mime: d.attachment_mime };
  if (!f.rel) throw ApiError.notFound('Attachment');
  return f;
}
