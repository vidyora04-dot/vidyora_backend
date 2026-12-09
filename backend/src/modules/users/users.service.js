import crypto from 'node:crypto';
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { likeTerm, pageMeta } from '../../utils/pagination.js';
import { nowIso } from '../../utils/sql.js';
import { avatarUrl, getUserView, hashPassword } from '../auth/auth.service.js';
import { teacherProfileOf } from '../profiles/profiles.service.js';
import { removeStored } from '../../utils/uploads.js';

const PRIVILEGED = new Set(['admin', 'super_admin']);

const roleByKey = (key) => db.prepare('SELECT id, key FROM roles WHERE key = ?').get(key);

function targetOrThrow(id) {
  const t = db.prepare('SELECT u.id, u.email, u.status, u.anonymized_at, r.key AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(id);
  if (!t) throw ApiError.notFound('User');
  return t;
}

/** Anonymized accounts (§25.7) are erased identities: they cannot be edited, re-activated or given a new password. */
function assertNotAnonymized(t) {
  if (t.anonymized_at) throw ApiError.conflict('This account has been anonymized and cannot be changed');
}

const activeSuperAdminCount = () => db.prepare(
  "SELECT COUNT(*) AS n FROM users u JOIN roles r ON r.id = u.role_id WHERE r.key = 'super_admin' AND u.status = 'active'",
).get().n;

export function list({ role, status }, { search, limit, offset, page }) {
  const where = [];
  const params = [];
  if (role) { where.push('r.key = ?'); params.push(role); }
  if (status) { where.push('u.status = ?'); params.push(status); }
  if (search) {
    where.push("(u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\')");
    const t = likeTerm(search);
    params.push(t, t, t);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM users u JOIN roles r ON r.id = u.role_id ${w}`).get(...params).n;
  const rows = db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, u.status, u.last_login_at, u.created_at, u.updated_at, u.avatar_path,
           r.key AS role, r.name AS role_name, sp.class_level, sp.city,
           (SELECT COUNT(*) FROM enrollments e WHERE e.student_id = u.id AND e.status = 'active') AS active_enrollments,
           (SELECT COUNT(*) FROM batches b WHERE b.teacher_id = u.id) AS batch_count,
           EXISTS (SELECT 1 FROM user_totp t WHERE t.user_id = u.id AND t.enabled_at IS NOT NULL) AS two_factor_enabled
    FROM users u JOIN roles r ON r.id = u.role_id
    LEFT JOIN student_profiles sp ON sp.user_id = u.id
    ${w}
    ORDER BY u.created_at DESC, u.id DESC
    LIMIT ? OFFSET ?`).all(...params, limit, offset);
  // avatar_url / has_avatar like GET /users/:id (QA §31); the storage path itself is never returned.
  return {
    rows: rows.map(({ avatar_path, ...r }) => ({ ...r, two_factor_enabled: !!r.two_factor_enabled, avatar_url: avatarUrl(r.id, avatar_path), has_avatar: !!avatar_path })),
    meta: pageMeta({ page, limit }, total),
  };
}

export function getById(id) {
  const user = getUserView(id);
  if (!user) throw ApiError.notFound('User');
  user.has_avatar = !!user.avatar_url;
  if (user.role === 'student') {
    user.enrollments = db.prepare(`
      SELECT e.id AS enrollment_id, e.status, e.enrolled_at, b.id AS batch_id, b.name AS batch_name,
             c.id AS course_id, c.title AS course_title
      FROM enrollments e JOIN batches b ON b.id = e.batch_id JOIN courses c ON c.id = b.course_id
      WHERE e.student_id = ? ORDER BY e.enrolled_at DESC`).all(id).map((r) => ({ ...r }));
  }
  if (user.role === 'teacher') {
    user.teacher_profile = teacherProfileOf(id);
    user.batches = db.prepare(`
      SELECT b.id, b.name, b.status, c.title AS course_title,
             (SELECT COUNT(*) FROM enrollments e WHERE e.batch_id = b.id AND e.status = 'active') AS enrolled_count
      FROM batches b JOIN courses c ON c.id = b.course_id WHERE b.teacher_id = ? ORDER BY b.id`).all(id).map((r) => ({ ...r }));
  }
  return user;
}

export function create(actor, data) {
  const role = roleByKey(data.role);
  if (!role) throw ApiError.validation(`Unknown role "${data.role}"`, [{ field: 'role', message: 'Unknown role' }]);
  if (PRIVILEGED.has(role.key) && !actor.isSuperAdmin) throw ApiError.forbidden('Only a Super Admin can create admin accounts');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(data.email)) throw ApiError.conflict('An account with this email already exists');

  const id = transaction(() => {
    const res = db.prepare('INSERT INTO users (name, email, phone, password_hash, role_id) VALUES (?, ?, ?, ?, ?)')
      .run(data.name, data.email, data.phone, hashPassword(data.password), role.id);
    const userId = Number(res.lastInsertRowid);
    if (role.key === 'student') {
      db.prepare('INSERT INTO student_profiles (user_id, class_level, city) VALUES (?, ?, ?)')
        .run(userId, data.class_level ?? null, data.city ?? null);
    }
    return userId;
  });
  return getUserView(id);
}

/**
 * QA §31: a role change must not leave dangling ownership. A teacher who still teaches planned/active batches must have
 * them reassigned first (completed batches keep their historical teacher); a student with active enrolments must be
 * removed from those batches first.
 */
function assertRoleChangeSafe(target, newRoleKey) {
  if (target.role === 'teacher' && newRoleKey !== 'teacher') {
    const open = db.prepare("SELECT id, name FROM batches WHERE teacher_id = ? AND status <> 'completed' ORDER BY id").all(target.id);
    if (open.length) {
      throw new ApiError('CONFLICT', `Reassign this teacher's batches first: ${open.map((b) => b.name).join(', ')}`,
        open.map((b) => ({ field: 'batches', message: `Batch #${b.id} ${b.name}` })));
    }
  }
  if (target.role === 'student' && newRoleKey !== 'student') {
    const n = db.prepare("SELECT COUNT(*) AS n FROM enrollments WHERE student_id = ? AND status = 'active'").get(target.id).n;
    if (n) throw ApiError.conflict(`This student has ${n} active enrolment(s). Remove them from their batches first.`);
  }
}

/** QA §31: counts of the academic records a user owns (a plain DELETE would cascade them away). */
function academicRecords(userId) {
  const r = db.prepare(`SELECT
      (SELECT COUNT(*) FROM enrollments WHERE student_id = ?) AS enrollments,
      (SELECT COUNT(*) FROM test_attempts WHERE student_id = ?) AS test_attempts,
      (SELECT COUNT(*) FROM assignment_submissions WHERE student_id = ?) AS submissions,
      (SELECT COUNT(*) FROM class_attendance WHERE student_id = ?) AS attendance,
      (SELECT COUNT(*) FROM doubts WHERE student_id = ? OR answered_by = ?) AS doubts,
      (SELECT COUNT(*) FROM batches WHERE teacher_id = ?) AS batches`).get(userId, userId, userId, userId, userId, userId, userId);
  return Object.fromEntries(Object.entries(r).filter(([, n]) => n > 0));
}

export function update(actor, id, data) {
  const target = targetOrThrow(id);
  assertNotAnonymized(target);
  const isSelf = target.id === actor.id;
  const newRole = data.role !== undefined ? roleByKey(data.role) : null;
  if (data.role !== undefined && !newRole) throw ApiError.validation(`Unknown role "${data.role}"`, [{ field: 'role', message: 'Unknown role' }]);

  const roleChanging = newRole && newRole.key !== target.role;
  const statusChanging = data.status !== undefined && data.status !== target.status;

  if (isSelf && (roleChanging || statusChanging)) throw ApiError.forbidden('You cannot change your own role or status');
  if (!actor.isSuperAdmin && (PRIVILEGED.has(target.role) || (newRole && PRIVILEGED.has(newRole.key)))) {
    throw ApiError.forbidden('Only a Super Admin can modify admin accounts');
  }
  if (target.role === 'super_admin' && target.status === 'active'
      && ((roleChanging) || data.status === 'suspended') && activeSuperAdminCount() <= 1) {
    throw ApiError.conflict('Cannot demote or suspend the last active Super Admin');
  }
  if (roleChanging) assertRoleChangeSafe(target, newRole.key);
  if (data.email !== undefined && db.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(data.email, id)) {
    throw ApiError.conflict('An account with this email already exists');
  }

  const sets = [];
  const vals = [];
  for (const k of ['name', 'email', 'phone', 'status']) {
    if (data[k] !== undefined) { sets.push(`${k} = ?`); vals.push(data[k]); }
  }
  if (newRole) { sets.push('role_id = ?'); vals.push(newRole.id); }
  if (data.password !== undefined) { sets.push('password_hash = ?'); vals.push(hashPassword(data.password)); }
  // §25: role change, suspension or a new password ends the user's existing sessions.
  if (roleChanging || data.status === 'suspended' || data.password !== undefined) sets.push('token_version = token_version + 1');
  sets.push('updated_at = ?');
  vals.push(nowIso());

  transaction(() => {
    db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    if (newRole?.key === 'student') db.prepare('INSERT OR IGNORE INTO student_profiles (user_id) VALUES (?)').run(id);
  });

  const changes = Object.fromEntries(Object.entries(data).filter(([k, v]) => v !== undefined && k !== 'password'));
  if (data.password !== undefined) changes.password = '(reset)';
  return { user: getUserView(id), changes, before: { role: target.role, status: target.status } };
}

export function remove(actor, id) {
  const target = targetOrThrow(id);
  if (target.id === actor.id) throw ApiError.forbidden('You cannot delete your own account');
  if (PRIVILEGED.has(target.role) && !actor.isSuperAdmin) throw ApiError.forbidden('Only a Super Admin can delete admin accounts');
  if (target.role === 'super_admin' && target.status === 'active' && activeSuperAdminCount() <= 1) {
    throw ApiError.conflict('Cannot delete the last active Super Admin');
  }
  const records = academicRecords(id);
  if (Object.keys(records).length) {
    throw new ApiError('CONFLICT', `This account has academic records (${Object.entries(records).map(([k, n]) => `${n} ${k.replace('_', ' ')}`).join(', ')}). Suspend or anonymize it instead of deleting it.`,
      Object.entries(records).map(([k, n]) => ({ field: k, message: `${n} record(s)` })));
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  return target;
}

export function resetPassword(actor, id, newPassword) {
  const target = targetOrThrow(id);
  assertNotAnonymized(target);
  if (PRIVILEGED.has(target.role) && !actor.isSuperAdmin) throw ApiError.forbidden('Only a Super Admin can modify admin accounts');
  db.prepare(`UPDATE users SET password_hash = ?, updated_at = ?, token_version = token_version + 1,
              failed_logins = 0, failed_window_start = NULL, locked_until = NULL WHERE id = ?`).run(hashPassword(newPassword), nowIso(), id);
  db.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(nowIso(), id);
  return target;
}

/**
 * §25 personal-data erasure that keeps aggregate academic records (attendance, test attempts, grades) for reports:
 * removes name/email/phone/guardian/city, avatar, teacher profile, AI chats, notifications, reset tokens and
 * personal audit metadata; the account is suspended and every session ends.
 */
export function anonymize(actor, id) {
  const target = targetOrThrow(id);
  if (target.id === actor.id) throw ApiError.forbidden('You cannot anonymize your own account');
  if (PRIVILEGED.has(target.role) && !actor.isSuperAdmin) throw ApiError.forbidden('Only a Super Admin can anonymize admin accounts');
  if (target.role === 'super_admin' && target.status === 'active' && activeSuperAdminCount() <= 1) {
    throw ApiError.conflict('Cannot anonymize the last active Super Admin');
  }
  const already = db.prepare('SELECT anonymized_at, avatar_path FROM users WHERE id = ?').get(id);
  if (already.anonymized_at) throw ApiError.conflict('This account has already been anonymized');
  const now = nowIso();
  transaction(() => {
    db.prepare(`UPDATE users SET name = ?, email = ?, phone = NULL, password_hash = ?, status = 'suspended', avatar_path = NULL,
                token_version = token_version + 1, anonymized_at = ?, updated_at = ? WHERE id = ?`)
      .run(`Former user #${id}`, `anonymized-${id}@invalid.local`, hashPassword(crypto.randomBytes(24).toString('base64url')), now, now, id);
    db.prepare('UPDATE student_profiles SET city = NULL, guardian_name = NULL, guardian_phone = NULL WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM teacher_profiles WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM ai_conversations WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM ai_usage WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM notifications WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(id);
    db.prepare("UPDATE audit_logs SET meta = NULL, ip = NULL WHERE user_id = ? OR (entity = 'user' AND entity_id = ?)").run(id, id);
  });
  if (already.avatar_path) removeStored(already.avatar_path);
  return { id: target.id, role: target.role };
}
