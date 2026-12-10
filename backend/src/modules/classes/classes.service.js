import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import { assertBatchAccess, isTeacherScoped } from '../../utils/scope.js';
import { jitsiRoomUrl } from '../../utils/jitsi.js';
import { joinInfo, classMeetingRow, isAutoJitsi } from '../../utils/meeting.js';
import * as meetings from '../integrations/meetings.service.js'; // §38 Zoom / Google Meet / Teams meetings
import { notify, batchStudentIds } from '../notifications/notifications.service.js';

const STUDENT_TIMETABLE = '/portal/student/timetable';
const fmtWhen = (iso) => new Date(iso).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
}) + ' IST';

function notifyStatus(c, status) {
  const msg = {
    live: ['class_started', `Class is live: ${c.title}`, `${c.batch_name} — join now from your timetable.`],
    cancelled: ['class_cancelled', `Class cancelled: ${c.title}`, `The class scheduled for ${fmtWhen(c.starts_at)} (${c.batch_name}) has been cancelled.`],
  }[status];
  if (msg) notify(batchStudentIds(c.batch_id), { type: msg[0], title: msg[1], body: msg[2], link: STUDENT_TIMETABLE });
}

export const CLASS_SELECT = `
  SELECT lc.id, lc.batch_id, lc.subject_id, lc.title, lc.starts_at, lc.duration_min, lc.meeting_url, lc.recording_url,
         lc.is_free, lc.status, lc.created_by, lc.created_at,
         b.name AS batch_name, b.course_id, c.title AS course_title, s.name AS subject_name,
         b.teacher_id, t.name AS teacher_name
  FROM live_classes lc
  JOIN batches b ON b.id = lc.batch_id
  JOIN courses c ON c.id = b.course_id
  LEFT JOIN subjects s ON s.id = lc.subject_id
  LEFT JOIN users t ON t.id = b.teacher_id`;

export const shapeClass = (r) => {
  const ends = new Date(Date.parse(r.starts_at) + r.duration_min * 60_000).toISOString();
  const info = joinInfo(r); // v4: join_url + meeting_provider (§22); §38: + meeting (provider meeting state)
  // §38: a provider class's meeting_url is the provider attendee link (null until the meeting exists).
  return { ...r, is_free: !!r.is_free, ends_at: ends, ...info, ...(info.meeting ? { meeting_url: info.join_url } : {}) };
};

export function findClass(id) {
  const r = db.prepare(`${CLASS_SELECT} WHERE lc.id = ?`).get(id);
  if (!r) throw ApiError.notFound('Class');
  return shapeClass(r);
}

function batchOrThrow(batchId) {
  const b = db.prepare('SELECT id, course_id, teacher_id, name, status FROM batches WHERE id = ?').get(batchId);
  if (!b) throw ApiError.validation('Batch does not exist', [{ field: 'batch_id', message: 'Unknown batch' }]);
  return b;
}

/** QA §31: completed batches are closed — no new classes are scheduled into them. */
function assertBatchOpen(b) {
  if (b.status === 'completed') throw ApiError.conflict(`Batch "${b.name}" is completed; classes cannot be scheduled in it`);
}

function assertSubject(subjectId, courseId) {
  if (subjectId == null) return;
  const s = db.prepare('SELECT course_id FROM subjects WHERE id = ?').get(subjectId);
  if (!s || s.course_id !== courseId) {
    throw ApiError.validation('Subject does not belong to this batch\'s course', [{ field: 'subject_id', message: 'Invalid subject for this course' }]);
  }
}

export function list(user, { from, to, batch_id, course_id, status, sort = 'asc' }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (isTeacherScoped(user)) { where.push('b.teacher_id = ?'); params.push(user.id); }
  if (from) { where.push('lc.starts_at >= ?'); params.push(from); }
  if (to) { where.push('lc.starts_at <= ?'); params.push(to); }
  if (batch_id) { where.push('lc.batch_id = ?'); params.push(batch_id); }
  if (course_id) { where.push('b.course_id = ?'); params.push(course_id); }
  if (status) { where.push('lc.status = ?'); params.push(status); }
  if (search) { where.push("(lc.title LIKE ? ESCAPE '\\' OR b.name LIKE ? ESCAPE '\\')"); params.push(likeTerm(search), likeTerm(search)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM live_classes lc JOIN batches b ON b.id = lc.batch_id ${w}`).get(...params).n;
  const rows = db.prepare(`${CLASS_SELECT} ${w} ORDER BY lc.starts_at ${sort === 'desc' ? 'DESC' : 'ASC'}, lc.id ${sort === 'desc' ? 'DESC' : 'ASC'} LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map(shapeClass), meta: pageMeta({ page, limit }, total) };
}

/** §38: 400 for "Other link" without a URL, 409 for a provider that is not connected. */
function assertMeetingChoice(provider, meetingUrl) {
  if (provider === 'external' && !meetingUrl) {
    throw ApiError.validation('Enter the meeting link for "Other link"', [{ field: 'meeting_url', message: 'Required for Other link' }]);
  }
  if (meetings.isIntegration(provider)) meetings.assertUsable(provider);
}

/** The class's current "where": a provider key, 'external' (custom link) or 'vidyora_live' (live room / auto Jitsi). */
function currentPlace(c) {
  const m = classMeetingRow(c.id);
  if (m) return m.provider;
  return c.meeting_url && c.meeting_url.trim() && c.meeting_url.trim() !== '#' && !isAutoJitsi(c.meeting_url) ? 'external' : 'vidyora_live';
}

export function create(user, d) {
  const b = batchOrThrow(d.batch_id);
  assertBatchAccess(user, b);
  assertBatchOpen(b);
  assertSubject(d.subject_id, b.course_id);
  const provider = d.meeting_provider;
  assertMeetingChoice(provider, d.meeting_url);
  // Provider classes keep an auto Jitsi room as a dormant fallback until the provider meeting exists (§38).
  const url = provider && provider !== 'external' ? jitsiRoomUrl() : (d.meeting_url || jitsiRoomUrl());
  const res = db.prepare(`INSERT INTO live_classes (batch_id, subject_id, title, starts_at, duration_min, meeting_url, is_free, created_by)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(d.batch_id, d.subject_id ?? null, d.title, d.starts_at, d.duration_min, url, d.is_free ? 1 : 0, user.id);
  if (meetings.isIntegration(provider)) meetings.attach(Number(res.lastInsertRowid), provider); // job creates the meeting
  const c = findClass(Number(res.lastInsertRowid));
  notify(batchStudentIds(c.batch_id), {
    type: 'class_scheduled', title: `New class: ${c.title}`,
    body: `${c.batch_name} · ${fmtWhen(c.starts_at)} · ${c.duration_min} min`, link: STUDENT_TIMETABLE,
  });
  return c;
}

export function update(user, id, d) {
  const current = findClass(id);
  assertBatchAccess(user, current);
  let courseId = current.course_id;
  if (d.batch_id !== undefined && d.batch_id !== current.batch_id) {
    const nb = batchOrThrow(d.batch_id);
    assertBatchAccess(user, nb);
    assertBatchOpen(nb);
    courseId = nb.course_id;
    if (d.subject_id === undefined && current.subject_id != null) assertSubject(current.subject_id, courseId);
  }
  if (d.subject_id !== undefined) assertSubject(d.subject_id, courseId);
  // §38: provider switch (Zoom / Meet / Teams / VIDYORA Live / Other link).
  d = { ...d };
  const before = currentPlace(current);
  const after = d.meeting_provider ?? before;
  const switching = d.meeting_provider !== undefined && d.meeting_provider !== before;
  if (switching) {
    assertMeetingChoice(after, d.meeting_url ?? null);
    if (meetings.isIntegration(before)) meetings.detach(id); // delete the old provider meeting
    if (after !== 'external') d.meeting_url = jitsiRoomUrl(); // fresh fallback room; the provider link replaces it once made
  } else if (meetings.isIntegration(after)) {
    delete d.meeting_url; // provider classes take their link from the provider
  } else if (after === 'external' && d.meeting_url === null) {
    throw ApiError.validation('Enter the meeting link for "Other link"', [{ field: 'meeting_url', message: 'Required for Other link' }]);
  }
  delete d.meeting_provider;
  const cols = ['batch_id', 'subject_id', 'title', 'starts_at', 'duration_min', 'meeting_url', 'recording_url', 'is_free', 'status'].filter((k) => d[k] !== undefined);
  const vals = cols.map((k) => (typeof d[k] === 'boolean' ? (d[k] ? 1 : 0) : d[k]));
  if (cols.length) db.prepare(`UPDATE live_classes SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...vals, id);
  if (switching && meetings.isIntegration(after)) {
    meetings.attach(id, after);
    if ((d.status ?? current.status) === 'cancelled') meetings.cancelled(id);
  } else if (meetings.isIntegration(after)) {
    const status = d.status ?? current.status;
    if (d.status !== undefined && d.status !== current.status && status === 'cancelled') meetings.cancelled(id);
    else if (d.status !== undefined && current.status === 'cancelled' && status !== 'cancelled') meetings.uncancelled(id);
    else if (['title', 'starts_at', 'duration_min'].some((k) => d[k] !== undefined && d[k] !== current[k])) meetings.changed(id);
  }
  const updated = findClass(id);
  if (d.status !== undefined && d.status !== current.status) notifyStatus(updated, d.status);
  return updated;
}

/** POST /classes/:id/start → live (notifies the batch). */
export function start(user, id) {
  const c = findClass(id);
  assertBatchAccess(user, c);
  if (c.status === 'cancelled' || c.status === 'completed') throw ApiError.conflict(`Cannot start a ${c.status} class`);
  if (c.status === 'live') return c;
  if (c.meeting) db.prepare("UPDATE live_classes SET status = 'live' WHERE id = ?").run(id); // §38: the provider link stays
  else {
    const url = !c.meeting_url || c.meeting_url === '#' ? jitsiRoomUrl() : c.meeting_url;
    db.prepare("UPDATE live_classes SET status = 'live', meeting_url = ? WHERE id = ?").run(url, id);
  }
  const updated = findClass(id);
  notifyStatus(updated, 'live');
  return updated;
}

/** POST /classes/:id/end → completed. */
export function end(user, id) {
  const c = findClass(id);
  assertBatchAccess(user, c);
  if (c.status === 'cancelled') throw ApiError.conflict('Cannot end a cancelled class');
  if (c.status !== 'completed') db.prepare("UPDATE live_classes SET status = 'completed' WHERE id = ?").run(id);
  return findClass(id);
}

export function remove(user, id) {
  const c = findClass(id);
  assertBatchAccess(user, c);
  // Same rule as batches (review MED 6): deleting would cascade away attendance records — cancel the class instead.
  if (db.prepare('SELECT 1 FROM class_attendance WHERE class_id = ? LIMIT 1').get(id)) {
    throw ApiError.conflict('This class has attendance records. Cancel it instead of deleting it.');
  }
  meetings.detach(id); // §38: the provider meeting is deleted by a background job
  db.prepare('DELETE FROM live_classes WHERE id = ?').run(id);
  return c;
}

/** Public: upcoming free sessions (no meeting links, no student data). */
export function publicFreeSessions() {
  return db.prepare(`
    SELECT lc.id, lc.title, lc.starts_at, lc.duration_min, lc.status, c.title AS course_title, c.slug AS course_slug,
           cat.slug AS category_slug, cat.name AS category_name, s.name AS subject_name, t.name AS teacher_name
    FROM live_classes lc
    JOIN batches b ON b.id = lc.batch_id
    JOIN courses c ON c.id = b.course_id
    JOIN categories cat ON cat.id = c.category_id
    LEFT JOIN subjects s ON s.id = lc.subject_id
    LEFT JOIN users t ON t.id = b.teacher_id
    WHERE lc.is_free = 1 AND lc.status IN ('scheduled','live') AND c.is_active = 1
      AND datetime(lc.starts_at, '+' || lc.duration_min || ' minutes') > datetime(?)
    ORDER BY lc.starts_at LIMIT 50`).all(new Date().toISOString()).map((r) => ({
    ...r, ends_at: new Date(Date.parse(r.starts_at) + r.duration_min * 60_000).toISOString(),
  }));
}
