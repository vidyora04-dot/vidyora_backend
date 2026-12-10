import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { shapeClass } from '../classes/classes.service.js';
import { MATERIAL_SELECT, queryMaterials, shapeMaterial } from '../materials/materials.service.js';
import { notify } from '../notifications/notifications.service.js';
import { DOUBT_SELECT, shapeDoubt } from '../doubts/doubts.service.js';
import { JOIN_EARLY_MIN } from '../attendance/attendance.service.js';

/**
 * Student view of a class (§25 / review MED 3): no meeting_url (the link is handed out only by
 * POST /student/classes/:id/join inside the join window) and no staff user ids.
 */
const STUDENT_CLASS_SELECT = `
  SELECT lc.id, lc.batch_id, lc.subject_id, lc.title, lc.starts_at, lc.duration_min, lc.recording_url, lc.is_free, lc.status,
         lc.meeting_url, b.name AS batch_name, b.course_id, c.title AS course_title, s.name AS subject_name, t.name AS teacher_name
  FROM live_classes lc
  JOIN batches b ON b.id = lc.batch_id
  JOIN courses c ON c.id = b.course_id
  LEFT JOIN subjects s ON s.id = lc.subject_id
  LEFT JOIN users t ON t.id = b.teacher_id`;

const shapeStudentClass = (r) => {
  // meeting_url is selected only to work out the provider; it (and any external/Jitsi join_url) is stripped.
  // join_url is kept only for VIDYORA Live (a portal path — the live room itself enforces the join window).
  const { meeting_url, join_url, meeting, ...c } = shapeClass(r); // §38: no provider meeting state for students
  if (c.meeting_provider === 'vidyora_live') c.join_url = join_url;
  else c.join_url = null;
  const now = Date.now();
  const opens = Date.parse(c.starts_at) - JOIN_EARLY_MIN * 60_000;
  return {
    ...c,
    join_opens_at: new Date(opens).toISOString(),
    can_join: c.status === 'live' || (c.status === 'scheduled' && now >= opens && now <= Date.parse(c.ends_at)),
  };
};
import { inList, studentBatchIds, studentCourseIds } from '../../utils/scope.js';

// QA §31: a class belongs to exactly one tab. "upcoming" = not yet ended and not completed — cancelled ones included
// (status 'cancelled', the timetable shows them as Cancelled); "past" = ended or completed (no future cancelled classes).
const NOT_ENDED = "lc.status <> 'completed' AND datetime(lc.starts_at, '+' || lc.duration_min || ' minutes') >= datetime(?)";

function classesFor(studentId, scope, limit = 100, { includeCancelled = true } = {}) {
  const ids = studentBatchIds(studentId);
  const now = new Date().toISOString();
  const upcoming = includeCancelled ? NOT_ENDED : `lc.status <> 'cancelled' AND ${NOT_ENDED}`;
  const cond = scope === 'past' ? `NOT (${NOT_ENDED})` : upcoming;
  const order = scope === 'past' ? 'DESC' : 'ASC';
  return db.prepare(`${STUDENT_CLASS_SELECT} WHERE lc.batch_id IN (${inList(ids)}) AND ${cond} ORDER BY lc.starts_at ${order} LIMIT ?`)
    .all(...ids, now, limit).map(shapeStudentClass);
}

export function dashboard(studentId) {
  const courseIds = studentCourseIds(studentId);
  return {
    enrollments_count: studentBatchIds(studentId).length,
    upcoming_classes: classesFor(studentId, 'upcoming', 5, { includeCancelled: false }),
    open_doubts: db.prepare("SELECT COUNT(*) AS n FROM doubts WHERE student_id = ? AND status = 'open'").get(studentId).n,
    recent_materials: db.prepare(`${MATERIAL_SELECT} WHERE m.course_id IN (${inList(courseIds)}) ORDER BY m.created_at DESC, m.id DESC LIMIT 5`)
      .all(...courseIds).map(shapeMaterial),
  };
}

export function courses(studentId) {
  const rows = db.prepare(`
    SELECT e.id AS enrollment_id, e.enrolled_at,
           b.id AS batch_id, b.name AS batch_name, b.status AS batch_status, b.start_date, b.schedule_note, b.max_students,
           (SELECT COUNT(*) FROM enrollments e2 WHERE e2.batch_id = b.id AND e2.status = 'active') AS enrolled_count,
           c.id AS course_id, c.slug AS course_slug, c.title AS course_title, c.short_description, c.level,
           cat.slug AS category_slug, cat.name AS category_name,
           t.id AS teacher_id, t.name AS teacher_name
    FROM enrollments e
    JOIN batches b ON b.id = e.batch_id
    JOIN courses c ON c.id = b.course_id
    JOIN categories cat ON cat.id = c.category_id
    LEFT JOIN users t ON t.id = b.teacher_id
    WHERE e.student_id = ? AND e.status = 'active'
    ORDER BY e.enrolled_at DESC`).all(studentId);
  const subj = db.prepare('SELECT id, name FROM subjects WHERE course_id = ? ORDER BY id');
  const next = db.prepare("SELECT starts_at FROM live_classes WHERE batch_id = ? AND status IN ('scheduled','live') AND starts_at >= ? ORDER BY starts_at LIMIT 1");
  const now = new Date().toISOString();
  return rows.map((r) => ({
    ...r,
    subjects: subj.all(r.course_id).map((s) => ({ ...s })),
    next_class_at: next.get(r.batch_id, now)?.starts_at ?? null,
  }));
}

export const classes = (studentId, scope) => classesFor(studentId, scope);

export function materials(studentId, filters, pg) {
  const courseIds = studentCourseIds(studentId);
  if (filters.course_id && !courseIds.includes(filters.course_id)) throw ApiError.forbidden('You are not enrolled in this course');
  return queryMaterials({ ...filters, courseIds }, pg);
}

export const doubts = (studentId) =>
  db.prepare(`${DOUBT_SELECT} WHERE d.student_id = ? ORDER BY d.created_at DESC`).all(studentId).map(shapeDoubt);

export function askDoubt(studentId, d, upload) {
  if (!studentCourseIds(studentId).includes(d.course_id)) {
    throw ApiError.forbidden('You can only ask doubts for courses you are enrolled in');
  }
  if (d.subject_id != null) {
    const s = db.prepare('SELECT course_id FROM subjects WHERE id = ?').get(d.subject_id);
    if (!s || s.course_id !== d.course_id) throw ApiError.validation('Subject does not belong to this course', [{ field: 'subject_id', message: 'Invalid subject for this course' }]);
  }
  const res = db.prepare(`INSERT INTO doubts (student_id, course_id, subject_id, question, attachment_path, attachment_name, attachment_mime)
                          VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(studentId, d.course_id, d.subject_id ?? null, d.question, upload?.rel ?? null, upload?.name ?? null, upload?.mime ?? null);
  const doubt = shapeDoubt(db.prepare(`${DOUBT_SELECT} WHERE d.id = ?`).get(Number(res.lastInsertRowid)));
  const teachers = db.prepare(`SELECT DISTINCT b.teacher_id AS id FROM batches b JOIN enrollments e ON e.batch_id = b.id
    WHERE e.student_id = ? AND e.status = 'active' AND b.course_id = ? AND b.teacher_id IS NOT NULL`).all(studentId, d.course_id).map((r) => r.id);
  notify(teachers, {
    type: 'doubt_new', title: `New doubt from ${doubt.student_name}`,
    body: `${doubt.course_title}${doubt.subject_name ? ` · ${doubt.subject_name}` : ''}: ${doubt.question.slice(0, 140)}`,
    link: '/portal/teacher/doubts',
  });
  return doubt;
}
