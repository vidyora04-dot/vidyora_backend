// §36 GET /reports/insights — aggregate learning analytics for the admin dashboard (no PII: counts, rates and
// assignment titles only). Scope: admins see everything (optionally narrowed by course / batch); teachers holding
// reports.read only ever see their own batches. Every metric is one aggregate query (no per-row N+1).
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { inList, isTeacherScoped, teacherBatchIds } from '../../utils/scope.js';

const DAY_MS = 86_400_000;
const IST_OFFSET_MIN = 330;
const round1 = (n) => Math.round(n * 10) / 10;
const rate = (num, den) => (den > 0 ? round1((num / den) * 100) : null);

/** YYYY-MM-DD of an instant in IST. */
const istDay = (ms) => new Date(ms + IST_OFFSET_MIN * 60_000).toISOString().slice(0, 10);
/** Monday (IST calendar) of the week containing IST day `d`. */
function mondayOf(d) {
  const t = Date.parse(`${d}T00:00:00Z`);
  const dow = (new Date(t).getUTCDay() + 6) % 7; // Mon = 0
  return new Date(t - dow * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Resolve the batch scope. Returns { all: true } (no batch filter) or { all: false, batchIds }.
 * 404 for an unknown course/batch, 403 for a teacher asking for another teacher's batch (QA §31 order).
 */
function resolveScope(user, { course_id, batch_id }) {
  if (course_id && !db.prepare('SELECT 1 FROM courses WHERE id = ?').get(course_id)) throw ApiError.notFound('Course');
  let ids = null; // null = every batch
  if (batch_id) {
    const b = db.prepare('SELECT id, course_id, teacher_id FROM batches WHERE id = ?').get(batch_id);
    if (!b) throw ApiError.notFound('Batch');
    if (isTeacherScoped(user) && b.teacher_id !== user.id) throw ApiError.forbidden('You can only view insights of your own batches');
    ids = course_id && b.course_id !== course_id ? [] : [b.id];
  } else if (course_id) {
    ids = db.prepare('SELECT id FROM batches WHERE course_id = ?').all(course_id).map((r) => r.id);
  }
  if (isTeacherScoped(user)) {
    const own = new Set(teacherBatchIds(user.id));
    ids = (ids ?? [...own]).filter((id) => own.has(id));
  }
  return ids === null ? { all: true } : { all: false, batchIds: ids };
}

/** SQL fragment "AND <col> IN (…)" + params, or nothing when unscoped. */
const batchFilter = (sc, col) => (sc.all ? { sql: '', p: [] } : { sql: `AND ${col} IN (${inList(sc.batchIds)})`, p: sc.batchIds });

// ---------- metrics ----------

/** Attendance per IST day (or week): present + late over active students of completed classes (same rule as /reports/overview). */
function attendanceTrend(sc, from, to, bucket) {
  const f = batchFilter(sc, 'lc.batch_id');
  const rows = db.prepare(`
    SELECT date(lc.starts_at, '+${IST_OFFSET_MIN} minutes') AS d, COUNT(DISTINCT lc.id) AS classes, COUNT(e.id) AS expected,
           SUM(CASE WHEN a.status IN ('present','late') THEN 1 ELSE 0 END) AS attended
    FROM live_classes lc
    JOIN enrollments e ON e.batch_id = lc.batch_id AND e.status = 'active' AND lc.starts_at >= substr(e.enrolled_at, 1, 10)
    LEFT JOIN class_attendance a ON a.class_id = lc.id AND a.student_id = e.student_id
    WHERE lc.status = 'completed' AND lc.starts_at >= ? AND lc.starts_at <= ? ${f.sql}
    GROUP BY d`).all(from, to, ...f.p);
  const byDay = new Map(rows.map((r) => [r.d, r]));
  const points = new Map();
  const first = istDay(Date.parse(from));
  const last = istDay(Date.parse(to));
  for (let t = Date.parse(`${first}T00:00:00Z`); t <= Date.parse(`${last}T00:00:00Z`); t += DAY_MS) {
    const d = new Date(t).toISOString().slice(0, 10);
    const key = bucket === 'week' ? mondayOf(d) : d;
    const p = points.get(key) || { period_start: key, classes: 0, expected: 0, attended: 0 };
    const r = byDay.get(d);
    if (r) { p.classes += r.classes; p.expected += r.expected; p.attended += r.attended ?? 0; }
    points.set(key, p);
  }
  const series = [...points.values()].map((p) => ({ ...p, rate: rate(p.attended, p.expected) }));
  const tot = series.reduce((s, p) => ({ classes: s.classes + p.classes, expected: s.expected + p.expected, attended: s.attended + p.attended }), { classes: 0, expected: 0, attended: 0 });
  return { bucket, rate: rate(tot.attended, tot.expected), ...tot, series };
}

/** Submitted test attempts in the period, bucketed into 10-point percentage bands (negative scores count as 0 %). */
function scoreDistribution(sc, from, to) {
  const scope = sc.all ? { sql: '', p: [] } : {
    sql: `AND EXISTS (SELECT 1 FROM enrollments e JOIN batches b ON b.id = e.batch_id
                      WHERE e.student_id = ta.student_id AND b.course_id = t.course_id AND e.batch_id IN (${inList(sc.batchIds)})
                        AND (t.batch_id IS NULL OR t.batch_id = e.batch_id))`,
    p: sc.batchIds,
  };
  const rows = db.prepare(`
    SELECT MIN(9, MAX(0, CAST(pct / 10 AS INTEGER))) AS band, COUNT(*) AS n, SUM(pct) AS total
    FROM (SELECT CASE WHEN ta.max_score > 0 THEN MAX(0, MIN(100, ta.score * 100.0 / ta.max_score)) ELSE 0 END AS pct
          FROM test_attempts ta JOIN tests t ON t.id = ta.test_id
          WHERE ta.status = 'submitted' AND ta.submitted_at >= ? AND ta.submitted_at <= ? ${scope.sql})
    GROUP BY band`).all(from, to, ...scope.p);
  const byBand = new Map(rows.map((r) => [r.band, r]));
  const buckets = Array.from({ length: 10 }, (_, i) => ({ min: i * 10, max: i === 9 ? 100 : i * 10 + 9.99, label: i === 9 ? '90–100%' : `${i * 10}–${i * 10 + 9}%`, count: byBand.get(i)?.n ?? 0 }));
  const attempts = rows.reduce((s, r) => s + r.n, 0);
  const total = rows.reduce((s, r) => s + (r.total ?? 0), 0);
  const passed = buckets.filter((b) => b.min >= 40).reduce((s, b) => s + b.count, 0);
  return { attempts, average_percentage: attempts ? round1(total / attempts) : null, pass_rate: rate(passed, attempts), pass_mark: 40, buckets };
}

/** Published/closed assignments due in the period: submissions over expected (active students of the target batch/course). */
function assignmentSubmission(sc, from, to) {
  const f = batchFilter(sc, 'b.id');
  const rows = db.prepare(`
    SELECT asg.id, asg.title, asg.due_at, COUNT(DISTINCT e.student_id) AS expected, COUNT(DISTINCT s.student_id) AS submitted,
           COUNT(DISTINCT CASE WHEN s.is_late = 1 THEN s.student_id END) AS late
    FROM assignments asg
    JOIN batches b ON (asg.batch_id IS NOT NULL AND b.id = asg.batch_id) OR (asg.batch_id IS NULL AND b.course_id = asg.course_id)
    JOIN enrollments e ON e.batch_id = b.id AND e.status = 'active'
    LEFT JOIN assignment_submissions s ON s.assignment_id = asg.id AND s.student_id = e.student_id
    WHERE asg.status IN ('published','closed') AND asg.due_at >= ? AND asg.due_at <= ? ${f.sql}
    GROUP BY asg.id ORDER BY asg.due_at DESC, asg.id DESC`).all(from, to, ...f.p);
  const tot = rows.reduce((s, r) => ({ expected: s.expected + r.expected, submitted: s.submitted + r.submitted, late: s.late + r.late }), { expected: 0, submitted: 0, late: 0 });
  return {
    assignments: rows.length, ...tot, on_time: tot.submitted - tot.late, rate: rate(tot.submitted, tot.expected),
    items: rows.slice(0, 20).map((r) => ({ id: r.id, title: r.title, due_at: r.due_at, expected: r.expected, submitted: r.submitted, late: r.late, rate: rate(r.submitted, r.expected) })),
  };
}

/**
 * Students (active enrolment in scope) with any activity in the last 7 / 30 days before now: login, live-room join,
 * test start, assignment submission, recording view or doubt. One UNION ALL pass over the last 30 days.
 */
function activeStudents(sc, now) {
  const since30 = new Date(now - 30 * DAY_MS).toISOString();
  const since7 = new Date(now - 7 * DAY_MS).toISOString();
  const f = batchFilter(sc, 'e.batch_id');
  const r = db.prepare(`
    WITH scoped AS (
      SELECT DISTINCT e.student_id AS id FROM enrollments e JOIN users u ON u.id = e.student_id
      WHERE e.status = 'active' AND u.status = 'active' ${f.sql}
    ), act AS (
      SELECT user_id, MAX(t) AS last FROM (
        SELECT id AS user_id, last_login_at AS t FROM users WHERE last_login_at >= ?
        UNION ALL SELECT user_id, joined_at FROM class_participation WHERE joined_at >= ?
        UNION ALL SELECT student_id, started_at FROM test_attempts WHERE started_at >= ?
        UNION ALL SELECT student_id, submitted_at FROM assignment_submissions WHERE submitted_at >= ?
        UNION ALL SELECT user_id, viewed_at FROM recording_views WHERE viewed_at >= ? AND user_id IS NOT NULL
        UNION ALL SELECT student_id, created_at FROM doubts WHERE created_at >= ?
      ) GROUP BY user_id
    )
    SELECT COUNT(*) AS enrolled,
           COALESCE(SUM(CASE WHEN act.last >= ? THEN 1 ELSE 0 END), 0) AS d7,
           COALESCE(SUM(CASE WHEN act.last IS NOT NULL THEN 1 ELSE 0 END), 0) AS d30
    FROM scoped LEFT JOIN act ON act.user_id = scoped.id`).get(...f.p, ...Array(6).fill(since30), since7);
  return {
    enrolled: r.enrolled, active_7d: r.d7, active_30d: r.d30,
    rate_7d: rate(r.d7, r.enrolled), rate_30d: rate(r.d30, r.enrolled), as_of: new Date(now).toISOString(),
  };
}

/** Doubts answered in the period: hours from asked → answered (average, median, p90, within 24 h) + currently open. */
function doubtResponse(sc, from, to, now) {
  // Same rule as GET /doubts for teachers: the asking student is enrolled in a scoped batch of the doubt's course.
  const scope = sc.all ? { sql: '', p: [] } : {
    sql: `AND EXISTS (SELECT 1 FROM enrollments e JOIN batches b ON b.id = e.batch_id
                      WHERE e.student_id = d.student_id AND b.course_id = d.course_id AND e.batch_id IN (${inList(sc.batchIds)}))`,
    p: sc.batchIds,
  };
  const hours = db.prepare(`
    SELECT MAX(0, (julianday(d.answered_at) - julianday(d.created_at)) * 24.0) AS h
    FROM doubts d WHERE d.status = 'answered' AND d.answered_at >= ? AND d.answered_at <= ? ${scope.sql}
    ORDER BY h`).all(from, to, ...scope.p).map((r) => r.h);
  const open = db.prepare(`SELECT COUNT(*) AS n, MIN(d.created_at) AS oldest FROM doubts d WHERE d.status = 'open' ${scope.sql}`).get(...scope.p);
  const pct = (q) => (hours.length ? round1(hours[Math.min(hours.length - 1, Math.ceil(q * hours.length) - 1)]) : null);
  const within24 = hours.filter((h) => h <= 24).length;
  return {
    answered: hours.length,
    average_hours: hours.length ? round1(hours.reduce((s, h) => s + h, 0) / hours.length) : null,
    median_hours: pct(0.5), p90_hours: pct(0.9),
    within_24h_rate: rate(within24, hours.length),
    open: open.n, oldest_open_hours: open.oldest ? round1(Math.max(0, (now - Date.parse(open.oldest)) / 3_600_000)) : null,
  };
}

/**
 * GET /reports/insights?from&to&course_id&batch_id. Defaults: to = now, from = to − 30 days.
 * Buckets by IST day for ranges up to 62 days, by IST week (Monday) beyond.
 */
export function insights(user, { from, to, course_id, batch_id }, now = Date.now()) {
  const toIso = to || new Date(now).toISOString();
  const fromIso = from || new Date(Date.parse(toIso) - 30 * DAY_MS).toISOString();
  if (fromIso > toIso) throw ApiError.validation('`from` must not be after `to`', [{ field: 'to', message: 'Must be after from' }]);
  if (Date.parse(toIso) - Date.parse(fromIso) > 366 * DAY_MS) {
    throw ApiError.validation('The date range can be at most 366 days', [{ field: 'from', message: 'Range too long' }]);
  }
  const sc = resolveScope(user, { course_id, batch_id });
  const days = (Date.parse(toIso) - Date.parse(fromIso)) / DAY_MS;
  const bucket = days > 62 ? 'week' : 'day';
  return {
    from: fromIso, to: toIso, course_id: course_id ?? null, batch_id: batch_id ?? null,
    scope: sc.all ? 'all' : 'batches', batch_count: sc.all ? null : sc.batchIds.length,
    attendance: attendanceTrend(sc, fromIso, toIso, bucket),
    test_scores: scoreDistribution(sc, fromIso, toIso),
    assignments: assignmentSubmission(sc, fromIso, toIso),
    active_students: activeStudents(sc, now),
    doubts: doubtResponse(sc, fromIso, toIso, now),
  };
}
