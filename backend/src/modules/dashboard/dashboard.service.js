import { db } from '../../db/connection.js';
import { CLASS_SELECT, shapeClass } from '../classes/classes.service.js';
import { nowIso } from '../../utils/sql.js';

const count = (sql, ...p) => db.prepare(sql).get(...p).n;
// Upcoming = live now, or scheduled and not yet ended (review LOW 12).
const UPCOMING = "(lc.status = 'live' OR (lc.status = 'scheduled' AND datetime(lc.starts_at, '+' || lc.duration_min || ' minutes') >= datetime(?)))";

export function admin() {
  const now = nowIso();
  const counts = {
    students: count("SELECT COUNT(*) AS n FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'student'"),
    teachers: count("SELECT COUNT(*) AS n FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'teacher'"),
    courses: count('SELECT COUNT(*) AS n FROM courses WHERE is_active = 1'),
    batches: count("SELECT COUNT(*) AS n FROM batches WHERE status <> 'completed'"),
    upcoming_classes: count(`SELECT COUNT(*) AS n FROM live_classes lc WHERE ${UPCOMING}`, now),
    open_doubts: count("SELECT COUNT(*) AS n FROM doubts WHERE status = 'open'"),
    new_enquiries: count("SELECT COUNT(*) AS n FROM enquiries WHERE status = 'new'"),
  };
  const recent_enquiries = db.prepare('SELECT id, name, phone, email, course_interest, type, status, created_at FROM enquiries ORDER BY created_at DESC, id DESC LIMIT 5')
    .all().map((r) => ({ ...r }));
  const upcoming_classes = db.prepare(`${CLASS_SELECT} WHERE ${UPCOMING} ORDER BY lc.starts_at LIMIT 8`).all(now).map(shapeClass);
  return { counts, recent_enquiries, upcoming_classes };
}

export function teacher(userId) {
  const now = nowIso();
  const batches = db.prepare(`
    SELECT b.id, b.name, b.status, b.start_date, b.schedule_note, b.max_students, b.course_id, c.title AS course_title,
           (SELECT COUNT(*) FROM enrollments e WHERE e.batch_id = b.id AND e.status = 'active') AS enrolled_count
    FROM batches b JOIN courses c ON c.id = b.course_id WHERE b.teacher_id = ? ORDER BY b.id`).all(userId).map((r) => ({ ...r }));
  const upcoming_classes = db.prepare(`${CLASS_SELECT} WHERE b.teacher_id = ? AND ${UPCOMING} ORDER BY lc.starts_at LIMIT 10`)
    .all(userId, now).map(shapeClass);
  // Same scope as GET /doubts for teachers (§21): only students enrolled in the teacher's own batches of that course.
  const open_doubts = count(`SELECT COUNT(*) AS n FROM doubts d WHERE d.status = 'open' AND EXISTS (
    SELECT 1 FROM enrollments e JOIN batches b ON b.id = e.batch_id
    WHERE e.student_id = d.student_id AND b.course_id = d.course_id AND b.teacher_id = ?)`, userId);
  return { batches, upcoming_classes, open_doubts };
}
