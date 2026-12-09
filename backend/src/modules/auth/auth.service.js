import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { verifyPassword } from '../../utils/passwordHasher.js';
import { db, transaction } from '../../db/connection.js';
import { ApiError } from '../../utils/ApiError.js';
import { nowIso } from '../../utils/sql.js';

export const BCRYPT_COST = 10;
// Used to keep login timing constant when the email does not exist.
const DUMMY_HASH = bcrypt.hashSync('timing-safe-dummy-password', BCRYPT_COST);

export const hashPassword = (plain) => bcrypt.hashSync(plain, BCRYPT_COST);

function loadRolePermissions(roleId, roleKey) {
  if (roleKey === 'super_admin') return db.prepare('SELECT key FROM permissions ORDER BY key').all().map((r) => r.key);
  return db.prepare(`SELECT p.key FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
                     WHERE rp.role_id = ? ORDER BY p.key`).all(roleId).map((r) => r.key);
}

// §35 perf: per-role permission cache for authenticate(). Edits through the roles module invalidate it at once in this
// instance; other instances converge within PERMISSION_CACHE_TTL_MS (default 30 s; 0 disables the cache).
const permCache = new Map(); // `${roleId}:${roleKey}` → { at, keys:string[], set:Set }
const permTtl = () => { const v = Number(process.env.PERMISSION_CACHE_TTL_MS); return Number.isFinite(v) && v >= 0 ? v : 30_000; };

function cachedRolePermissions(roleId, roleKey) {
  const ttl = permTtl();
  const k = `${roleId}:${roleKey}`;
  const hit = permCache.get(k);
  if (hit && Date.now() - hit.at < ttl) return hit;
  const keys = loadRolePermissions(roleId, roleKey);
  const entry = { at: Date.now(), keys, set: new Set(keys) };
  if (ttl > 0) permCache.set(k, entry);
  return entry;
}

/** Drop cached role permissions (roles.setPermissions, migrations). */
export function invalidatePermissionCache() { permCache.clear(); }

/** Sorted permission keys of a role (cached; returns a copy). */
export function permissionsForRole(roleId, roleKey) {
  return [...cachedRolePermissions(roleId, roleKey).keys];
}

const USER_SELECT = `SELECT u.id, u.name, u.email, u.phone, u.status, u.role_id, u.last_login_at, u.created_at, u.updated_at,
                            u.token_version, u.avatar_path,
                            r.key AS role, r.name AS role_name,
                            EXISTS (SELECT 1 FROM user_totp t WHERE t.user_id = u.id AND t.enabled_at IS NOT NULL) AS two_factor_enabled
                     FROM users u JOIN roles r ON r.id = u.role_id`;

/** Minimal user used by the authenticate middleware (permissions as a Set). */
export function loadAuthUser(id) {
  if (!Number.isInteger(id)) return null;
  const u = db.prepare(`${USER_SELECT} WHERE u.id = ?`).get(id);
  if (!u) return null;
  return {
    id: u.id, name: u.name, email: u.email, role: u.role, role_name: u.role_name, status: u.status,
    tokenVersion: u.token_version ?? 0,
    permissions: cachedRolePermissions(u.role_id, u.role).set, // shared, read-only
    isSuperAdmin: u.role === 'super_admin',
    twoFactorEnabled: !!u.two_factor_enabled,
  };
}

/** Full safe representation of a user (never includes password_hash). */
export function getUserView(id) {
  const u = db.prepare(`${USER_SELECT} WHERE u.id = ?`).get(id);
  if (!u) return null;
  const profile = db.prepare('SELECT class_level, city, guardian_name, guardian_phone FROM student_profiles WHERE user_id = ?').get(id);
  const { role_id, token_version, avatar_path, ...rest } = u;
  return { ...rest, two_factor_enabled: !!u.two_factor_enabled, avatar_url: avatarUrl(u.id, avatar_path), permissions: permissionsForRole(role_id, u.role), profile: profile ? { ...profile } : null };
}

export const avatarUrl = (userId, avatarPath) => (avatarPath ? `/api/v1/avatars/${userId}` : null);

// JWTs (tv = token_version, sid = session id) are issued by modules/security/sessions.service.js (§35.4).

/** Invalidate all sessions of a user (password change/reset, logout, suspension, role change, anonymize). */
export function bumpTokenVersion(userId) {
  db.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').run(userId);
}

// ---------- login lockout (§18 hardening) ----------
export const LOCK_THRESHOLD = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;

const lockedMessage = (until) => {
  const mins = Math.max(1, Math.ceil((Date.parse(until) - Date.now()) / 60_000));
  return `Too many failed login attempts for this account. Please try again in ${mins} minute${mins === 1 ? '' : 's'} or reset your password.`;
};

/** Records a failed password for an existing account; returns the lock expiry when this failure triggered a lock. */
function recordFailedLogin(row) {
  const now = Date.now();
  const fresh = !row.failed_window_start || now - Date.parse(row.failed_window_start) > LOCK_WINDOW_MS;
  const count = fresh ? 1 : row.failed_logins + 1;
  if (count >= LOCK_THRESHOLD) {
    const until = new Date(now + LOCK_MS).toISOString();
    db.prepare('UPDATE users SET failed_logins = 0, failed_window_start = NULL, locked_until = ? WHERE id = ?').run(until, row.id);
    return until;
  }
  db.prepare('UPDATE users SET failed_logins = ?, failed_window_start = ? WHERE id = ?')
    .run(count, fresh ? new Date(now).toISOString() : row.failed_window_start, row.id);
  return null;
}

export function register(data) {
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(data.email)) {
    throw ApiError.conflict('An account with this email already exists');
  }
  const role = db.prepare("SELECT id FROM roles WHERE key = 'student'").get();
  const id = transaction(() => {
    const res = db.prepare('INSERT INTO users (name, email, phone, password_hash, role_id, last_login_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(data.name, data.email, data.phone, hashPassword(data.password), role.id, nowIso());
    const userId = Number(res.lastInsertRowid);
    db.prepare('INSERT INTO student_profiles (user_id, class_level, city) VALUES (?, ?, ?)')
      .run(userId, data.class_level ?? null, data.city ?? null);
    return userId;
  });
  return getUserView(id);
}

/** onEvent(action, userId, meta) is called for audit-worthy failures (login.failed / login.locked). */
// §34: async — the bcrypt compare runs on the password worker pool (src/utils/passwordHasher.js), not the event loop.
export async function login({ email, password }, onEvent = () => {}) {
  const LOGIN_ROW = `SELECT u.id, u.password_hash, u.status, u.failed_logins, u.failed_window_start, u.locked_until
                     FROM users u WHERE u.email = ?`;
  let row = db.prepare(LOGIN_ROW).get(email);
  if (row?.locked_until && Date.parse(row.locked_until) > Date.now()) {
    await verifyPassword(password, DUMMY_HASH); // constant-ish timing
    onEvent('login.blocked', row.id, null);
    throw new ApiError('RATE_LIMITED', lockedMessage(row.locked_until));
  }
  const valid = await verifyPassword(password, row ? row.password_hash : DUMMY_HASH);
  if (row) row = db.prepare(LOGIN_ROW).get(email) || row; // fresh counters: other logins may have run during the await
  if (!row || !valid) {
    if (row) {
      const lockedUntil = recordFailedLogin(row);
      onEvent(lockedUntil ? 'login.locked' : 'login.failed', row.id, lockedUntil ? { locked_until: lockedUntil } : null);
      if (lockedUntil) throw new ApiError('RATE_LIMITED', lockedMessage(lockedUntil));
    }
    throw ApiError.unauthenticated('Invalid email or password');
  }
  if (row.status !== 'active') throw ApiError.forbidden('Your account is suspended. Please contact support.');
  db.prepare('UPDATE users SET last_login_at = ?, failed_logins = 0, failed_window_start = NULL, locked_until = NULL WHERE id = ?')
    .run(nowIso(), row.id);
  return getUserView(row.id);
}

export function updateMe(userId, data) {
  transaction(() => {
    const sets = [];
    const vals = [];
    if (data.name !== undefined) { sets.push('name = ?'); vals.push(data.name); }
    if (data.phone !== undefined) { sets.push('phone = ?'); vals.push(data.phone); }
    if (sets.length) {
      sets.push('updated_at = ?');
      vals.push(nowIso());
      db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, userId);
    }
    const profileKeys = ['class_level', 'city', 'guardian_name', 'guardian_phone'].filter((k) => data[k] !== undefined);
    if (profileKeys.length) {
      db.prepare('INSERT OR IGNORE INTO student_profiles (user_id) VALUES (?)').run(userId);
      db.prepare(`UPDATE student_profiles SET ${profileKeys.map((k) => `${k} = ?`).join(', ')} WHERE user_id = ?`)
        .run(...profileKeys.map((k) => data[k]), userId);
    }
  });
  return getUserView(userId);
}

// ---------- change-password throttle (QA §31) ----------
export const CHANGE_PW_MAX_FAILURES = 5;
const CHANGE_PW_WINDOW_MS = 15 * 60 * 1000;

/**
 * True when the account has CHANGE_PW_MAX_FAILURES wrong current passwords in the last 15 min (since its last successful
 * change). Counted from the audit log, so it is shared by every server process and survives restarts.
 */
export function changePasswordThrottled(userId) {
  const since = new Date(Date.now() - CHANGE_PW_WINDOW_MS).toISOString();
  return db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE user_id = ? AND action = 'password.change.failed' AND created_at >= ?
    AND id > COALESCE((SELECT MAX(id) FROM audit_logs WHERE (user_id = ? AND action IN ('password.change', 'password.reset'))
                       OR (action = 'user.password.reset' AND entity = 'user' AND entity_id = ?)), 0)`)
    .get(userId, since, userId, userId).n >= CHANGE_PW_MAX_FAILURES;
}

export function changePassword(userId, { current_password, new_password }) {
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId);
  if (!row || !bcrypt.compareSync(current_password, row.password_hash)) {
    throw ApiError.validation('Current password is incorrect', [{ field: 'current_password', message: 'Current password is incorrect' }]);
  }
  if (current_password === new_password) {
    throw ApiError.validation('New password must be different from the current one', [{ field: 'new_password', message: 'Must differ from current password' }]);
  }
  const now = nowIso();
  transaction(() => {
    db.prepare('UPDATE users SET password_hash = ?, updated_at = ?, token_version = token_version + 1 WHERE id = ?')
      .run(hashPassword(new_password), now, userId);
    // An outstanding reset link must not be able to override the password that was just chosen (QA §31).
    db.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, userId);
  });
}

// ---------- password reset ----------
const RESET_TTL_MS = 30 * 60 * 1000;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * Creates a single-use 30-min reset token for an active account. Returns the raw token
 * (only ever handed to the caller, stored hashed) or null when no such account exists.
 */
export function createPasswordReset(email) {
  const u = db.prepare('SELECT id, status FROM users WHERE email = ?').get(email);
  if (!u || u.status !== 'active') return null;
  const token = crypto.randomBytes(32).toString('base64url');
  const now = nowIso();
  transaction(() => {
    // Only the newest link works.
    db.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, u.id);
    db.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)')
      .run(u.id, sha256(token), new Date(Date.now() + RESET_TTL_MS).toISOString());
  });
  return { token, userId: u.id };
}

export function resetPassword({ token, new_password }) {
  const invalid = () => ApiError.validation('This reset link is invalid or has expired. Please request a new one.',
    [{ field: 'token', message: 'Invalid or expired token' }]);
  const row = db.prepare('SELECT id, user_id, expires_at, used_at FROM password_resets WHERE token_hash = ?').get(sha256(token));
  if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) throw invalid();
  const u = db.prepare('SELECT id, status FROM users WHERE id = ?').get(row.user_id);
  if (!u || u.status !== 'active') throw invalid();
  const now = nowIso();
  transaction(() => {
    db.prepare(`UPDATE users SET password_hash = ?, updated_at = ?, token_version = token_version + 1,
                failed_logins = 0, failed_window_start = NULL, locked_until = NULL WHERE id = ?`).run(hashPassword(new_password), now, u.id);
    db.prepare('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, u.id);
  });
  return u.id;
}
