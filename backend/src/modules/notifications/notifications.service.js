import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { pageMeta } from '../../utils/pagination.js';
import { isTeacherScoped } from '../../utils/scope.js';

// ---------- recipients ----------
export const batchStudentIds = (batchId) => db.prepare(`
  SELECT e.student_id AS id FROM enrollments e JOIN users u ON u.id = e.student_id
  WHERE e.batch_id = ? AND e.status = 'active' AND u.status = 'active'`).all(batchId).map((r) => r.id);

export const courseStudentIds = (courseId) => db.prepare(`
  SELECT DISTINCT e.student_id AS id FROM enrollments e JOIN batches b ON b.id = e.batch_id JOIN users u ON u.id = e.student_id
  WHERE b.course_id = ? AND e.status = 'active' AND u.status = 'active'`).all(courseId).map((r) => r.id);

export const roleUserIds = (...roleKeys) => db.prepare(`
  SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
  WHERE u.status = 'active' AND r.key IN (${roleKeys.map(() => '?').join(', ')})`).all(...roleKeys).map((r) => r.id);

export const allActiveUserIds = () => db.prepare("SELECT id FROM users WHERE status = 'active'").all().map((r) => r.id);

/**
 * Create one in-app notification per recipient (deduplicated). Never throws:
 * a failed notification must not break the request that triggered it.
 * Returns the number of notifications created.
 */
export function notify(userIds, { type, title, body = null, link = null }) {
  const ids = [...new Set((userIds || []).filter((x) => Number.isInteger(x)))];
  if (!ids.length) return 0;
  try {
    const ins = db.prepare('INSERT INTO notifications (user_id, type, title, body, link) VALUES (?, ?, ?, ?, ?)');
    const write = () => { for (const id of ids) ins.run(id, type, title, body, link); };
    transaction(write);
    return ids.length;
  } catch (err) {
    console.error('[notify] failed:', err.message);
    return 0;
  }
}

// ---------- endpoints ----------
const unreadCount = (userId) => db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0').get(userId).n;

const shape = (n) => ({ ...n, is_read: !!n.is_read });

export function list(userId, { unread }, { limit, offset, page }) {
  const where = ['user_id = ?'];
  if (unread) where.push('is_read = 0');
  const w = `WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM notifications ${w}`).get(userId).n;
  const rows = db.prepare(`SELECT id, type, title, body, link, is_read, created_at FROM notifications ${w}
                           ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(userId, limit, offset);
  return { rows: rows.map(shape), meta: { ...pageMeta({ page, limit }, total), unread_count: unreadCount(userId) } };
}

export function markRead(userId, id) {
  // Only the owner's rows match, so another user's notification is simply "not found".
  const n = db.prepare('SELECT id FROM notifications WHERE id = ? AND user_id = ?').get(id, userId);
  if (!n) throw ApiError.notFound('Notification');
  db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run(id);
  return { id, is_read: true, unread_count: unreadCount(userId) };
}

export function markAllRead(userId) {
  const res = db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0').run(userId);
  return { updated: Number(res.changes), unread_count: 0 };
}

export function broadcast(user, { title, body, link, audience, batch_id }) {
  let recipients;
  let batch = null;
  if (audience === 'batch') {
    batch = db.prepare('SELECT id, name, teacher_id FROM batches WHERE id = ?').get(batch_id);
    if (!batch) throw ApiError.validation('Batch does not exist', [{ field: 'batch_id', message: 'Unknown batch' }]);
    if (isTeacherScoped(user) && batch.teacher_id !== user.id) throw ApiError.forbidden('You can only send announcements to your own batches');
    recipients = batchStudentIds(batch.id);
  } else {
    if (isTeacherScoped(user)) throw ApiError.forbidden('Teachers can only send announcements to their own batches');
    if (audience === 'all_students') recipients = roleUserIds('student');
    else if (audience === 'all_teachers') recipients = roleUserIds('teacher');
    else recipients = allActiveUserIds();
  }
  recipients = recipients.filter((id) => id !== user.id);
  const sent = notify(recipients, { type: 'announcement', title, body: body ?? null, link: link ?? null });
  return { audience, batch_id: batch?.id ?? null, recipients: sent };
}
