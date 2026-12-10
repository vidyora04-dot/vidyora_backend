import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { assertBatchAccess, studentBatchIds } from '../../utils/scope.js';
import { nowIso } from '../../utils/sql.js';
import { findClass } from '../classes/classes.service.js';

export const JOIN_EARLY_MIN = 15;
export const LATE_AFTER_MIN = 10;

const pct = (num, den) => (den > 0 ? Math.round((num / den) * 1000) / 10 : 0);

// ---------- staff ----------
function rosterOf(classId, batchId) {
  return db.prepare(`
    SELECT u.id AS student_id, u.name, u.email, a.status, a.joined_at, a.marked_by, a.updated_at
    FROM enrollments e
    JOIN users u ON u.id = e.student_id
    LEFT JOIN class_attendance a ON a.class_id = ? AND a.student_id = e.student_id
    WHERE e.batch_id = ? AND e.status = 'active'
    ORDER BY u.name`).all(classId, batchId).map((r) => ({ ...r, status: r.status ?? null }));
}

export function getForClass(user, classId) {
  const c = findClass(classId);
  assertBatchAccess(user, c);
  return { class: c, records: rosterOf(c.id, c.batch_id) };
}

export function setForClass(user, classId, records) {
  const c = findClass(classId);
  assertBatchAccess(user, c);
  if (c.status === 'cancelled') throw ApiError.conflict('Attendance cannot be marked for a cancelled class');
  // QA §31: no attendance before the class has started (unless it was started early).
  if (c.status !== 'live' && Date.parse(c.starts_at) > Date.now()) {
    throw ApiError.conflict('Attendance can be marked once the class has started');
  }
  const allowed = new Set(db.prepare("SELECT student_id FROM enrollments WHERE batch_id = ? AND status = 'active'").all(c.batch_id).map((r) => r.student_id));
  const bad = records.filter((r) => !allowed.has(r.student_id));
  if (bad.length) {
    throw ApiError.validation('Some students are not enrolled in this batch',
      bad.map((r) => ({ field: 'records', message: `Student ${r.student_id} is not an active student of this batch` })));
  }
  const now = nowIso();
  transaction(() => {
    const up = db.prepare(`INSERT INTO class_attendance (class_id, student_id, status, marked_by, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(class_id, student_id) DO UPDATE SET status = excluded.status, marked_by = excluded.marked_by, updated_at = excluded.updated_at`);
    for (const r of records) up.run(c.id, r.student_id, r.status, user.id, now);
  });
  return { class: c, records: rosterOf(c.id, c.batch_id) };
}

// ---------- student ----------
export function join(studentId, classId) {
  const c = findClass(classId);
  if (!studentBatchIds(studentId).includes(c.batch_id)) throw ApiError.forbidden('You are not enrolled in this class\'s batch');
  if (c.status === 'cancelled') throw ApiError.conflict('This class has been cancelled');
  if (c.status === 'completed') throw ApiError.conflict('This class has already ended');

  const now = Date.now();
  const startMs = Date.parse(c.starts_at);
  const endMs = Date.parse(c.ends_at);
  const opensAt = startMs - JOIN_EARLY_MIN * 60_000;
  if (now < opensAt) {
    throw ApiError.conflict(`You can join from ${JOIN_EARLY_MIN} minutes before the class starts (opens at ${new Date(opensAt).toISOString()})`);
  }
  if (now > endMs && c.status !== 'live') throw ApiError.conflict('This class has already ended');
  if (!c.join_url) { // v4: VIDYORA Live always has one; §38: a Zoom/Meet/Teams meeting may still be being created
    throw ApiError.conflict(c.meeting ? `The ${c.meeting.provider_name} meeting for this class is not ready yet. Please try again in a minute or contact your teacher.`
      : 'The meeting link for this class is not available yet');
  }

  const status = now > startMs + LATE_AFTER_MIN * 60_000 ? 'late' : 'present';
  const ts = nowIso();
  const existing = db.prepare('SELECT id, status, joined_at, marked_by FROM class_attendance WHERE class_id = ? AND student_id = ?').get(c.id, studentId);
  if (!existing) {
    db.prepare('INSERT INTO class_attendance (class_id, student_id, status, joined_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(c.id, studentId, status, ts, ts);
  } else if (!existing.joined_at) {
    // A teacher's mark wins; otherwise record the self check-in.
    if (existing.marked_by == null) db.prepare('UPDATE class_attendance SET status = ?, joined_at = ?, updated_at = ? WHERE id = ?').run(status, ts, ts, existing.id);
    else db.prepare('UPDATE class_attendance SET joined_at = ? WHERE id = ?').run(ts, existing.id);
  }
  const a = db.prepare('SELECT status, joined_at FROM class_attendance WHERE class_id = ? AND student_id = ?').get(c.id, studentId);
  return { class_id: c.id, meeting_url: c.meeting_url, join_url: c.join_url, meeting_provider: c.meeting_provider, attendance_status: a.status, joined_at: a.joined_at };
}

/**
 * Attendance of one student over completed classes of their active batches (since enrolment).
 * Unmarked completed classes count as absent. Optional batchId narrows to one batch.
 */
export function studentAttendance(studentId, { batchId } = {}) {
  const params = [studentId];
  let extra = '';
  if (batchId) { extra = 'AND b.id = ?'; params.push(batchId); }
  const rows = db.prepare(`
    SELECT lc.id AS class_id, lc.title, lc.starts_at, lc.duration_min, lc.recording_url,
           b.id AS batch_id, b.name AS batch_name, c.title AS course_title, s.name AS subject_name,
           a.status AS marked_status, a.joined_at
    FROM enrollments e
    JOIN batches b ON b.id = e.batch_id
    JOIN courses c ON c.id = b.course_id
    JOIN live_classes lc ON lc.batch_id = b.id
    LEFT JOIN subjects s ON s.id = lc.subject_id
    LEFT JOIN class_attendance a ON a.class_id = lc.id AND a.student_id = e.student_id
    WHERE e.student_id = ? AND e.status = 'active' AND lc.status = 'completed'
      AND lc.starts_at >= substr(e.enrolled_at, 1, 10) ${extra}
    ORDER BY lc.starts_at DESC`).all(...params);
  const records = rows.map(({ marked_status, ...r }) => ({ ...r, status: marked_status ?? 'absent' }));
  const count = (st) => records.filter((r) => r.status === st).length;
  const present = count('present');
  const late = count('late');
  const summary = { total: records.length, present, late, absent: count('absent'), percentage: pct(present + late, records.length) };
  return { summary, records };
}
