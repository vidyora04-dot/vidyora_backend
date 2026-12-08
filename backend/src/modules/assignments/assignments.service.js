// Assignments: subjective work with optional attachment, student submissions (text and/or file), teacher grading.
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import {
  assertBatchAccess, assertCourseAccess, inList, isTeacherScoped, studentBatchIds, studentCourseIds, teacherBatchIds, teacherCourseIds,
} from '../../utils/scope.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { nowIso } from '../../utils/sql.js';
import { removeStored } from '../../utils/uploads.js';
import { notify } from '../notifications/notifications.service.js';

const round2 = (n) => Math.round(n * 100) / 100;

const ASSIGNMENT_SELECT = `
  SELECT a.id, a.course_id, a.batch_id, a.subject_id, a.title, a.instructions, a.max_marks, a.due_at, a.allow_late,
         (a.attachment_path IS NOT NULL) AS has_attachment, a.attachment_name, a.attachment_mime,
         a.status, a.created_by, a.created_at, a.updated_at,
         c.title AS course_title, b.name AS batch_name, s.name AS subject_name, u.name AS created_by_name,
         (SELECT COUNT(*) FROM assignment_submissions x WHERE x.assignment_id = a.id) AS submission_count,
         (SELECT COUNT(*) FROM assignment_submissions x WHERE x.assignment_id = a.id AND x.status = 'graded') AS graded_count
  FROM assignments a
  JOIN courses c ON c.id = a.course_id
  LEFT JOIN batches b ON b.id = a.batch_id
  LEFT JOIN subjects s ON s.id = a.subject_id
  LEFT JOIN users u ON u.id = a.created_by`;

const shape = (a) => ({
  ...a,
  allow_late: !!a.allow_late,
  has_attachment: !!a.has_attachment,
  attachment_url: a.has_attachment ? `/api/v1/assignments/${a.id}/attachment` : null,
  is_past_due: Date.now() > Date.parse(a.due_at),
});

function find(id) {
  const a = db.prepare(`${ASSIGNMENT_SELECT} WHERE a.id = ?`).get(id);
  if (!a) throw ApiError.notFound('Assignment');
  return shape(a);
}

/** Teachers: courses they teach; batch-specific assignments only for their own batches. */
function canStaffAccess(user, a) {
  if (!isTeacherScoped(user)) return true;
  if (!teacherCourseIds(user.id).includes(a.course_id)) return false;
  return a.batch_id == null || teacherBatchIds(user.id).includes(a.batch_id);
}

function accessible(user, id) {
  const a = find(id);
  if (!canStaffAccess(user, a)) throw ApiError.forbidden('You can only manage assignments for your own courses and batches');
  return a;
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

/** Active students an assignment is for (teachers: only students of their own batches). */
function eligibleStudents(a, user) {
  const where = ["e.status = 'active'", 'b.course_id = ?'];
  const params = [a.course_id];
  if (a.batch_id != null) { where.push('b.id = ?'); params.push(a.batch_id); }
  if (user && isTeacherScoped(user)) { where.push('b.teacher_id = ?'); params.push(user.id); }
  return db.prepare(`SELECT DISTINCT u.id, u.name, u.email FROM enrollments e JOIN batches b ON b.id = e.batch_id
                     JOIN users u ON u.id = e.student_id WHERE ${where.join(' AND ')} ORDER BY u.name`).all(...params);
}

const teacherIdsFor = (a, studentId) => db.prepare(`
  SELECT DISTINCT b.teacher_id AS id FROM batches b JOIN enrollments e ON e.batch_id = b.id
  WHERE e.student_id = ? AND e.status = 'active' AND b.course_id = ? AND b.teacher_id IS NOT NULL
    AND (? IS NULL OR b.id = ?)`).all(studentId, a.course_id, a.batch_id, a.batch_id).map((r) => r.id);

// ---------- staff ----------
export function list(user, { course_id, batch_id, status }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (isTeacherScoped(user)) {
    const cIds = teacherCourseIds(user.id);
    const bIds = teacherBatchIds(user.id);
    where.push(`a.course_id IN (${inList(cIds)}) AND (a.batch_id IS NULL OR a.batch_id IN (${inList(bIds)}))`);
    params.push(...cIds, ...bIds);
  }
  if (course_id) { where.push('a.course_id = ?'); params.push(course_id); }
  if (batch_id) { where.push('a.batch_id = ?'); params.push(batch_id); }
  if (status) { where.push('a.status = ?'); params.push(status); }
  if (search) { where.push("a.title LIKE ? ESCAPE '\\'"); params.push(likeTerm(search)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM assignments a ${w}`).get(...params).n;
  const rows = db.prepare(`${ASSIGNMENT_SELECT} ${w} ORDER BY a.due_at DESC, a.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map(shape), meta: pageMeta({ page, limit }, total) };
}

export const get = (user, id) => accessible(user, id);

export function create(user, d, upload) {
  validateRefs(user, d);
  const res = db.prepare(`INSERT INTO assignments (course_id, batch_id, subject_id, title, instructions, max_marks, due_at, allow_late,
                            attachment_path, attachment_name, attachment_mime, created_by)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(d.course_id, d.batch_id ?? null, d.subject_id ?? null, d.title, d.instructions ?? null, d.max_marks ?? 10, d.due_at,
      d.allow_late === false ? 0 : 1, upload?.rel ?? null, upload?.name ?? null, upload?.mime ?? null, user.id);
  return find(Number(res.lastInsertRowid));
}

export function update(user, id, d, upload) {
  const a = accessible(user, id);
  const next = {
    course_id: d.course_id ?? a.course_id,
    batch_id: d.batch_id !== undefined ? d.batch_id : a.batch_id,
    subject_id: d.subject_id !== undefined ? d.subject_id : a.subject_id,
  };
  if (d.course_id !== undefined && d.course_id !== a.course_id) {
    if (d.batch_id === undefined) next.batch_id = null;
    if (d.subject_id === undefined) next.subject_id = null;
  }
  validateRefs(user, next);
  if (a.submission_count > 0 && (next.course_id !== a.course_id || next.batch_id !== a.batch_id)) {
    throw ApiError.conflict('Students have already submitted; the course and batch can no longer be changed');
  }
  if (d.max_marks !== undefined) {
    const top = db.prepare('SELECT MAX(marks) AS m FROM assignment_submissions WHERE assignment_id = ? AND marks IS NOT NULL').get(id).m;
    if (top != null && d.max_marks < top) throw ApiError.conflict(`max_marks cannot be lower than an awarded mark (${top})`);
  }
  const vals = { ...d, ...next };
  const cols = ['course_id', 'batch_id', 'subject_id', 'title', 'instructions', 'max_marks', 'due_at', 'allow_late'].filter((k) => vals[k] !== undefined);
  const old = db.prepare('SELECT attachment_path FROM assignments WHERE id = ?').get(id).attachment_path;
  transaction(() => {
    if (cols.length) {
      db.prepare(`UPDATE assignments SET ${cols.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
        .run(...cols.map((k) => (typeof vals[k] === 'boolean' ? (vals[k] ? 1 : 0) : vals[k])), nowIso(), id);
    }
    if (upload) {
      db.prepare('UPDATE assignments SET attachment_path = ?, attachment_name = ?, attachment_mime = ?, updated_at = ? WHERE id = ?')
        .run(upload.rel, upload.name, upload.mime, nowIso(), id);
    } else if (d.remove_attachment) {
      db.prepare('UPDATE assignments SET attachment_path = NULL, attachment_name = NULL, attachment_mime = NULL, updated_at = ? WHERE id = ?').run(nowIso(), id);
    }
  });
  if (old && (upload || d.remove_attachment)) removeStored(old);
  return find(id);
}

export function remove(user, id) {
  const a = accessible(user, id);
  if (a.submission_count > 0) throw ApiError.conflict('Students have already submitted this assignment. Close it instead of deleting it.');
  const old = db.prepare('SELECT attachment_path FROM assignments WHERE id = ?').get(id).attachment_path;
  db.prepare('DELETE FROM assignments WHERE id = ?').run(id);
  if (old) removeStored(old);
  return a;
}

export function publish(user, id) {
  const a = accessible(user, id);
  if (a.status === 'published') return a;
  db.prepare("UPDATE assignments SET status = 'published', updated_at = ? WHERE id = ?").run(nowIso(), id);
  if (a.status === 'draft') {
    notify(eligibleStudents(a).map((s) => s.id), {
      type: 'assignment_published', title: `New assignment: ${a.title}`,
      body: `${a.course_title}${a.subject_name ? ` · ${a.subject_name}` : ''} · due ${a.due_at.slice(0, 16).replace('T', ' ')} UTC`,
      link: '/portal/student/assignments.html',
    });
  }
  return find(id);
}

export function close(user, id) {
  const a = accessible(user, id);
  if (a.status === 'draft') throw ApiError.conflict('A draft assignment cannot be closed; publish it or delete it');
  db.prepare("UPDATE assignments SET status = 'closed', updated_at = ? WHERE id = ?").run(nowIso(), id);
  return find(id);
}

const fileUrl = (subId) => `/api/v1/submissions/${subId}/file`;

const shapeSubmission = (s) => (s ? {
  id: s.id, text_answer: s.text_answer, has_file: !!s.file_path, file_name: s.file_name, file_size: s.file_size, file_mime: s.file_mime,
  file_url: s.file_path ? fileUrl(s.id) : null, submitted_at: s.submitted_at, is_late: !!s.is_late, status: s.status,
  marks: s.marks, feedback: s.feedback, graded_at: s.graded_at, graded_by_name: s.graded_by_name ?? null,
} : null);

const SUB_SELECT = `SELECT s.*, g.name AS graded_by_name FROM assignment_submissions s LEFT JOIN users g ON g.id = s.graded_by`;

/** Every eligible student (in scope) with their submission or status 'pending'. */
export function submissions(user, id) {
  const a = accessible(user, id);
  const subs = db.prepare(`${SUB_SELECT} WHERE s.assignment_id = ?`).all(id);
  const byStudent = new Map(subs.map((s) => [s.student_id, s]));
  const students = eligibleStudents(a, user);
  const seen = new Set(students.map((s) => s.id));
  // Students who submitted but are no longer enrolled stay visible to admins (records are kept).
  if (!isTeacherScoped(user)) {
    for (const sub of subs) {
      if (!seen.has(sub.student_id)) {
        const u = db.prepare('SELECT id, name, email FROM users WHERE id = ?').get(sub.student_id);
        if (u) students.push(u);
      }
    }
  }
  const rows = students.map((st) => {
    const sub = byStudent.get(st.id);
    return { student_id: st.id, name: st.name, email: st.email, status: sub ? sub.status : 'pending', submission: shapeSubmission(sub) };
  });
  return {
    assignment: a,
    stats: {
      students: rows.length,
      submitted: rows.filter((r) => r.submission).length,
      graded: rows.filter((r) => r.status === 'graded').length,
      pending: rows.filter((r) => !r.submission).length,
      late: rows.filter((r) => r.submission?.is_late).length,
    },
    submissions: rows,
  };
}

function submissionWithAssignment(subId) {
  const s = db.prepare('SELECT * FROM assignment_submissions WHERE id = ?').get(subId);
  if (!s) throw ApiError.notFound('Submission');
  return { s, a: find(s.assignment_id) };
}

function assertStudentInScope(user, a, studentId) {
  if (!isTeacherScoped(user)) return;
  if (!eligibleStudents(a, user).some((x) => x.id === studentId)) {
    throw ApiError.forbidden('You can only grade students of your own batches');
  }
}

export function grade(user, subId, { marks, feedback, status }) {
  const { s, a } = submissionWithAssignment(subId);
  if (!canStaffAccess(user, a)) throw ApiError.forbidden('You can only grade assignments for your own courses and batches');
  assertStudentInScope(user, a, s.student_id);
  if (marks > a.max_marks) {
    throw ApiError.validation(`marks must be between 0 and ${a.max_marks}`, [{ field: 'marks', message: `Must be between 0 and ${a.max_marks}` }]);
  }
  db.prepare('UPDATE assignment_submissions SET marks = ?, feedback = ?, status = ?, graded_by = ?, graded_at = ? WHERE id = ?')
    .run(marks, feedback ?? null, status, user.id, nowIso(), subId);
  notify([s.student_id], {
    type: 'assignment_graded',
    title: status === 'returned' ? `Assignment returned for changes: ${a.title}` : `Assignment graded: ${a.title}`,
    body: status === 'returned' ? 'Your teacher returned it with feedback — please resubmit.' : `You scored ${marks} / ${a.max_marks}.`,
    link: '/portal/student/assignments.html',
  });
  return { ...shapeSubmission(db.prepare(`${SUB_SELECT} WHERE s.id = ?`).get(subId)), assignment_id: a.id, student_id: s.student_id };
}

/** Attachment of an assignment: staff in scope, or an eligible student once it is published. */
export function attachmentFor(user, id) {
  const a = find(id);
  const row = db.prepare('SELECT attachment_path, attachment_name, attachment_mime FROM assignments WHERE id = ?').get(id);
  const staff = hasPermission(user, 'assignments.read') && canStaffAccess(user, a);
  if (!staff && !studentCanSee(user.id, a)) throw ApiError.notFound('Assignment');
  if (!row.attachment_path) throw ApiError.notFound('Attachment');
  return { rel: row.attachment_path, name: row.attachment_name, mime: row.attachment_mime };
}

/** Submission file: the owner student, or staff with assignments.read in scope. */
export function submissionFileFor(user, subId) {
  const { s, a } = submissionWithAssignment(subId);
  const owner = s.student_id === user.id;
  let staff = false;
  if (!owner && hasPermission(user, 'assignments.read') && canStaffAccess(user, a)) {
    staff = !isTeacherScoped(user) || eligibleStudents(a, user).some((x) => x.id === s.student_id);
  }
  if (!owner && !staff) throw ApiError.notFound('Submission');
  if (!s.file_path) throw ApiError.notFound('File');
  return { rel: s.file_path, name: s.file_name, mime: s.file_mime };
}

// ---------- student ----------
function studentCanSee(studentId, a) {
  if (a.status === 'draft') return false;
  if (!studentCourseIds(studentId).includes(a.course_id)) return false;
  return a.batch_id == null || studentBatchIds(studentId).includes(a.batch_id);
}

function studentAssignment(studentId, id) {
  const a = db.prepare(`${ASSIGNMENT_SELECT} WHERE a.id = ?`).get(id);
  if (!a || !studentCanSee(studentId, a)) throw ApiError.notFound('Assignment');
  return shape(a);
}

function stateOf(a, sub, now = Date.now()) {
  if (sub) return sub.status; // submitted | graded | returned
  return now > Date.parse(a.due_at) ? 'overdue' : 'pending';
}

function canSubmit(a, sub, now = Date.now()) {
  if (a.status !== 'published') return false;
  if (sub && sub.status === 'graded') return false;
  return now <= Date.parse(a.due_at) || a.allow_late;
}

function studentView(a, sub) {
  // Students do not see class-wide counters.
  const { submission_count, graded_count, created_by, ...rest } = a;
  return { ...rest, state: stateOf(a, sub), can_submit: canSubmit(a, sub), submission: shapeSubmission(sub) };
}

const subOf = (assignmentId, studentId) => db.prepare(`${SUB_SELECT} WHERE s.assignment_id = ? AND s.student_id = ?`).get(assignmentId, studentId);

export function studentList(studentId) {
  const courseIds = studentCourseIds(studentId);
  const batchIds = studentBatchIds(studentId);
  const rows = db.prepare(`${ASSIGNMENT_SELECT}
    WHERE a.status IN ('published','closed') AND a.course_id IN (${inList(courseIds)})
      AND (a.batch_id IS NULL OR a.batch_id IN (${inList(batchIds)}))
    ORDER BY a.due_at DESC, a.id DESC`).all(...courseIds, ...batchIds).map(shape);
  return rows.map((a) => studentView(a, subOf(a.id, studentId)));
}

export function studentGet(studentId, id) {
  const a = studentAssignment(studentId, id);
  return studentView(a, subOf(id, studentId));
}

/**
 * Submit or resubmit (text and/or one file). A resubmission replaces the previous text and file.
 * After due_at: 409 unless allow_late (then is_late). Resubmission allowed while 'submitted' or 'returned'.
 */
export function submit(studentId, id, { text_answer }, upload) {
  const a = studentAssignment(studentId, id);
  const hasText = typeof text_answer === 'string' && text_answer.trim().length > 0;
  if (!hasText && !upload) throw ApiError.validation('Write an answer or attach a file', [{ field: 'text_answer', message: 'Provide text_answer and/or file' }]);
  if (a.status !== 'published') throw ApiError.conflict('This assignment is closed for submissions');
  const now = Date.now();
  const late = now > Date.parse(a.due_at);
  if (late && !a.allow_late) throw ApiError.conflict('The due date has passed and late submissions are not accepted');
  const prev = db.prepare('SELECT id, status, file_path FROM assignment_submissions WHERE assignment_id = ? AND student_id = ?').get(id, studentId);
  if (prev && prev.status === 'graded') throw ApiError.conflict('This assignment has already been graded');
  const at = new Date(now).toISOString();
  const vals = [hasText ? text_answer : null, upload?.rel ?? null, upload?.name ?? null, upload?.mime ?? null, upload?.size ?? null, at, late ? 1 : 0];
  if (prev) {
    db.prepare(`UPDATE assignment_submissions SET text_answer = ?, file_path = ?, file_name = ?, file_mime = ?, file_size = ?, submitted_at = ?,
                is_late = ?, status = 'submitted', marks = NULL, graded_by = NULL, graded_at = NULL WHERE id = ?`).run(...vals, prev.id);
    if (prev.file_path && prev.file_path !== upload?.rel) removeStored(prev.file_path);
  } else {
    db.prepare(`INSERT INTO assignment_submissions (text_answer, file_path, file_name, file_mime, file_size, submitted_at, is_late, assignment_id, student_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...vals, id, studentId);
  }
  const who = db.prepare('SELECT name FROM users WHERE id = ?').get(studentId).name;
  notify(teacherIdsFor(a, studentId), {
    type: 'assignment_submitted', title: `${prev ? 'Resubmission' : 'New submission'}: ${a.title}`,
    body: `${who}${late ? ' (late)' : ''} · ${a.course_title}`, link: `/portal/teacher/assignment.html?id=${a.id}`,
  });
  return studentGet(studentId, id);
}

// ---------- progress ----------
/** {total, submitted, graded, average_percentage} for a student (optionally one batch's assignments). */
export function assignmentSummary(studentId, { courseId, batchId } = {}) {
  const courseIds = courseId ? [courseId] : studentCourseIds(studentId);
  const batchIds = batchId ? [batchId] : studentBatchIds(studentId);
  const list = db.prepare(`SELECT a.id, a.max_marks FROM assignments a
    WHERE a.status IN ('published','closed') AND a.course_id IN (${inList(courseIds)})
      AND (a.batch_id IS NULL OR a.batch_id IN (${inList(batchIds)}))`).all(...courseIds, ...batchIds);
  let submitted = 0; let graded = 0; const pcts = [];
  const get = db.prepare('SELECT status, marks FROM assignment_submissions WHERE assignment_id = ? AND student_id = ?');
  for (const a of list) {
    const s = get.get(a.id, studentId);
    if (!s) continue;
    submitted += 1;
    if (s.status === 'graded' && s.marks != null) { graded += 1; pcts.push(a.max_marks > 0 ? (s.marks / a.max_marks) * 100 : 0); }
  }
  return { total: list.length, submitted, graded, average_percentage: pcts.length ? round2(pcts.reduce((x, y) => x + y, 0) / pcts.length) : 0 };
}
