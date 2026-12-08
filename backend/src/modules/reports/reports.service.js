import { db } from '../../db/connection.js';
import { percentOf } from '../tests/tests.service.js';

const count = (sql, ...p) => db.prepare(sql).get(...p).n;
const round1 = (n) => Math.round(n * 10) / 10;

/** Group rows [{k, n}] into an object with every expected key present. */
const tally = (keys, rows) => Object.fromEntries(keys.map((k) => [k, rows.find((r) => r.k === k)?.n ?? 0]));

export function overview(days) {
  const now = Date.now();
  const since = new Date(now - days * 86_400_000);
  since.setUTCHours(0, 0, 0, 0);
  const sinceIso = since.toISOString();
  const nowIso = new Date(now).toISOString();

  // registrations (new student accounts) per UTC day, zero-filled
  const regRows = db.prepare(`SELECT substr(u.created_at, 1, 10) AS d, COUNT(*) AS n
    FROM users u JOIN roles r ON r.id = u.role_id
    WHERE r.key = 'student' AND u.created_at >= ? GROUP BY d`).all(sinceIso);
  const regMap = new Map(regRows.map((r) => [r.d, r.n]));
  const registrations_by_day = [];
  for (let t = since.getTime(); t <= now; t += 86_400_000) {
    const date = new Date(t).toISOString().slice(0, 10);
    registrations_by_day.push({ date, count: regMap.get(date) ?? 0 });
  }

  const enquiries_by_status = tally(['new', 'contacted', 'converted', 'closed'],
    db.prepare('SELECT status AS k, COUNT(*) AS n FROM enquiries WHERE created_at >= ? GROUP BY status').all(sinceIso));
  const enquiries_by_type = tally(['demo', 'contact', 'free_session'],
    db.prepare('SELECT type AS k, COUNT(*) AS n FROM enquiries WHERE created_at >= ? GROUP BY type').all(sinceIso));

  const enrollments_by_course = db.prepare(`
    SELECT c.id AS course_id, c.title AS course, COUNT(e.id) AS count
    FROM courses c
    JOIN batches b ON b.course_id = c.id
    JOIN enrollments e ON e.batch_id = b.id AND e.status = 'active'
    GROUP BY c.id ORDER BY count DESC, c.title`).all().map((r) => ({ ...r }));

  const classes_by_status = tally(['scheduled', 'live', 'completed', 'cancelled'],
    db.prepare('SELECT status AS k, COUNT(*) AS n FROM live_classes WHERE starts_at >= ? AND starts_at <= ? GROUP BY status').all(sinceIso, nowIso));

  // attendance over completed classes in the period: (present + late) / (active students of each class's batch)
  const att = db.prepare(`
    SELECT COUNT(*) AS expected,
           SUM(CASE WHEN a.status IN ('present','late') THEN 1 ELSE 0 END) AS attended
    FROM live_classes lc
    JOIN enrollments e ON e.batch_id = lc.batch_id AND e.status = 'active' AND lc.starts_at >= substr(e.enrolled_at, 1, 10)
    LEFT JOIN class_attendance a ON a.class_id = lc.id AND a.student_id = e.student_id
    WHERE lc.status = 'completed' AND lc.starts_at >= ?`).get(sinceIso);
  const attendance_rate = att.expected ? round1(((att.attended ?? 0) / att.expected) * 100) : 0;

  const attempts = db.prepare("SELECT score, max_score FROM test_attempts WHERE status = 'submitted' AND submitted_at >= ?").all(sinceIso);
  const average_test_percentage = attempts.length
    ? round1(attempts.reduce((s, a) => s + percentOf(a.score, a.max_score), 0) / attempts.length) : 0;

  const totals = {
    students: count("SELECT COUNT(*) AS n FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'student'"),
    active_students: count("SELECT COUNT(DISTINCT student_id) AS n FROM enrollments WHERE status = 'active'"),
    teachers: count("SELECT COUNT(*) AS n FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'teacher'"),
    courses: count('SELECT COUNT(*) AS n FROM courses WHERE is_active = 1'),
    active_batches: count("SELECT COUNT(*) AS n FROM batches WHERE status = 'active'"),
    new_registrations: registrations_by_day.reduce((s, r) => s + r.count, 0),
    enquiries: Object.values(enquiries_by_status).reduce((s, n) => s + n, 0),
    classes_completed: classes_by_status.completed,
    tests_published: count("SELECT COUNT(*) AS n FROM tests WHERE status IN ('published','closed')"),
    test_attempts: attempts.length,
    open_doubts: count("SELECT COUNT(*) AS n FROM doubts WHERE status = 'open'"),
  };

  return {
    days, from: sinceIso, to: nowIso,
    registrations_by_day, enquiries_by_status, enquiries_by_type, enrollments_by_course, classes_by_status,
    attendance_rate, average_test_percentage, totals,
  };
}
