// VIDYORA Live (§22): who may enter a class room, chat persistence, participation + attendance hook.
import { db } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { hasPermission } from '../../middleware/requirePermission.js';
import { isTeacherScoped, studentBatchIds } from '../../utils/scope.js';
import { nowIso } from '../../utils/sql.js';
import { findClass } from '../classes/classes.service.js';
import { JOIN_EARLY_MIN, LATE_AFTER_MIN } from '../attendance/attendance.service.js';

export const MAX_STAFF = 3; // host teacher + up to two observers/co-hosts (admins)
export const CHAT_MAX = 1000;

/** ICE servers for WebRTC from env ICE_SERVERS (JSON array of RTCIceServer); [] works on one machine / LAN. */
export function iceServers() {
  const raw = process.env.ICE_SERVERS;
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter((s) => s && (typeof s.urls === 'string' || Array.isArray(s.urls)))
      .map((s) => ({ urls: s.urls, ...(s.username ? { username: String(s.username) } : {}), ...(s.credential ? { credential: String(s.credential) } : {}) }));
  } catch {
    return [];
  }
}

/** Staff that may see a class: classes.read/manage and (non-teacher or the batch's teacher). */
export function isStaffInScope(user, c, perm = 'classes.read') {
  if (!hasPermission(user, perm) && !hasPermission(user, 'classes.manage')) return false;
  return !isTeacherScoped(user) || c.teacher_id === user.id;
}

export const isBanned = (classId, userId) => !!db.prepare('SELECT 1 FROM class_room_bans WHERE class_id = ? AND user_id = ?').get(classId, userId);

/**
 * Decide whether a user may enter the live room of a class.
 * Returns { ok:true, class, role:'host'|'observer'|'student' } or { ok:false, code, close, message }.
 */
export function admission(user, classId, now = Date.now()) {
  let c;
  try {
    c = findClass(classId);
  } catch {
    return { ok: false, code: 'NOT_FOUND', close: 4404, message: 'Class not found' };
  }
  let role = null;
  if (c.teacher_id === user.id && hasPermission(user, 'classes.manage')) role = 'host';
  else if (hasPermission(user, 'classes.manage') && !isTeacherScoped(user)) role = 'observer';
  else if (user.role === 'student' || hasPermission(user, 'student.self')) {
    if (studentBatchIds(user.id).includes(c.batch_id)) role = 'student';
  }
  if (!role) return { ok: false, code: 'FORBIDDEN', close: 4403, message: 'You are not allowed to join this class' };
  if (isBanned(c.id, user.id)) return { ok: false, code: 'KICKED', close: 4403, message: 'You were removed from this class by the host' };
  if (c.status === 'cancelled') return { ok: false, code: 'CONFLICT', close: 4409, message: 'This class has been cancelled' };
  if (c.status === 'completed') return { ok: false, code: 'CONFLICT', close: 4409, message: 'This class has already ended' };
  if (role === 'student') {
    const startMs = Date.parse(c.starts_at);
    const opensAt = startMs - JOIN_EARLY_MIN * 60_000;
    if (now < opensAt) {
      return { ok: false, code: 'CONFLICT', close: 4409, message: `You can join from ${JOIN_EARLY_MIN} minutes before the class starts (opens at ${new Date(opensAt).toISOString()})` };
    }
    if (now > Date.parse(c.ends_at) && c.status !== 'live') return { ok: false, code: 'CONFLICT', close: 4409, message: 'This class has already ended' };
  }
  return { ok: true, class: c, role };
}

/** Max students allowed in the room = the batch's max_students. */
export const batchCapacity = (batchId) => db.prepare('SELECT max_students FROM batches WHERE id = ?').get(batchId)?.max_students ?? 6;

// ---------- chat ----------
export function saveChat(classId, userId, text) {
  const ts = nowIso();
  const res = db.prepare('INSERT INTO class_chat_messages (class_id, user_id, text, created_at) VALUES (?, ?, ?, ?)').run(classId, userId, text, ts);
  return { id: Number(res.lastInsertRowid), created_at: ts };
}

const CHAT_SELECT = `
  SELECT m.id, m.user_id, COALESCE(u.name, 'Former user') AS name,
         CASE WHEN r.key = 'student' THEN 'student' WHEN m.user_id = b.teacher_id THEN 'host' ELSE 'staff' END AS role,
         m.text, m.created_at
  FROM class_chat_messages m
  JOIN live_classes lc ON lc.id = m.class_id
  JOIN batches b ON b.id = lc.batch_id
  LEFT JOIN users u ON u.id = m.user_id
  LEFT JOIN roles r ON r.id = u.role_id`;

export function recentChat(classId, limit = 50) {
  return db.prepare(`${CHAT_SELECT} WHERE m.class_id = ? ORDER BY m.id DESC LIMIT ?`).all(classId, limit).reverse().map((r) => ({ ...r }));
}

/** GET /classes/:id/chat — staff in scope, or a student actively enrolled in the batch. */
export function chatFor(user, classId, { after_id, limit = 200 } = {}) {
  const c = findClass(classId);
  const staff = isStaffInScope(user, c);
  if (!staff && !studentBatchIds(user.id).includes(c.batch_id)) throw ApiError.forbidden('You do not have access to this class');
  const rows = db.prepare(`${CHAT_SELECT} WHERE m.class_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?`).all(c.id, after_id ?? 0, Math.min(limit, 500));
  return rows.map((r) => ({ ...r }));
}

// ---------- participation ----------
export function participationStart(classId, userId) {
  const res = db.prepare('INSERT INTO class_participation (class_id, user_id, joined_at) VALUES (?, ?, ?)').run(classId, userId, nowIso());
  return Number(res.lastInsertRowid);
}

export function participationEnd(rowId) {
  const row = db.prepare('SELECT joined_at, left_at FROM class_participation WHERE id = ?').get(rowId);
  if (!row || row.left_at) return;
  const left = nowIso();
  const seconds = Math.max(0, Math.round((Date.parse(left) - Date.parse(row.joined_at)) / 1000));
  db.prepare('UPDATE class_participation SET left_at = ?, seconds = ? WHERE id = ?').run(left, seconds, rowId);
}

/** GET /classes/:id/participation (attendance.manage, scope) → per-user totals. */
export function participationFor(user, classId) {
  const c = findClass(classId);
  if (isTeacherScoped(user) && c.teacher_id !== user.id) throw ApiError.forbidden('You can only manage your own batches');
  const rows = db.prepare(`
    SELECT p.user_id, u.name, r.key AS role, MIN(p.joined_at) AS first_joined_at, MAX(COALESCE(p.left_at, p.joined_at)) AS last_left_at,
           SUM(p.seconds) AS seconds, COUNT(*) AS sessions, SUM(p.left_at IS NULL) AS online
    FROM class_participation p JOIN users u ON u.id = p.user_id JOIN roles r ON r.id = u.role_id
    WHERE p.class_id = ? GROUP BY p.user_id ORDER BY u.name`).all(c.id);
  return { class_id: c.id, participants: rows.map((r) => ({ ...r, online: r.online > 0 })) };
}

/** First student join marks attendance present/late (v2 rules); a teacher's manual mark is never overridden. */
export function markAttendanceFromLive(c, studentId, now = Date.now()) {
  const status = now > Date.parse(c.starts_at) + LATE_AFTER_MIN * 60_000 ? 'late' : 'present';
  const ts = new Date(now).toISOString();
  const existing = db.prepare('SELECT id, joined_at, marked_by FROM class_attendance WHERE class_id = ? AND student_id = ?').get(c.id, studentId);
  if (!existing) {
    db.prepare('INSERT INTO class_attendance (class_id, student_id, status, joined_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(c.id, studentId, status, ts, ts);
  } else if (!existing.joined_at) {
    if (existing.marked_by == null) db.prepare('UPDATE class_attendance SET status = ?, joined_at = ?, updated_at = ? WHERE id = ?').run(status, ts, ts, existing.id);
    else db.prepare('UPDATE class_attendance SET joined_at = ? WHERE id = ?').run(ts, existing.id);
  }
}

export function ban(classId, userId, byId) {
  db.prepare('INSERT OR IGNORE INTO class_room_bans (class_id, user_id, banned_by) VALUES (?, ?, ?)').run(classId, userId, byId);
}
