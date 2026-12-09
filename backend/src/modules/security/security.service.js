// §35 TOTP two-step verification: enrollment, recovery codes, login challenge, lockout, role policy, admin reset.
// Secrets: AES-256-GCM via utils/crypto.js (AAD totp:<userId>); recovery codes: HMAC-SHA256 with a key derived from
// the encryption key. Neither secrets, codes nor URIs are ever logged or audited.
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { db, transaction } from '../../db/connection.js';
import { config } from '../../config/env.js';
import { ApiError } from '../../utils/ApiError.js';
import { encrypt, decrypt, encryptionKey } from '../../utils/crypto.js';
import { verifyPassword } from '../../utils/passwordHasher.js';
import { audit } from '../../utils/audit.js';
import { base32Decode, generateSecret, otpauthUri, verifyTotp } from './totp.js';
import { revokeAll } from './sessions.service.js';

export const MAX_FAILURES = 5;
const FAIL_WINDOW_MS = 15 * 60_000;
const LOCK_MS = 15 * 60_000;
export const CHALLENGE_TTL_S = 300;
export const CHALLENGE_MAX_ATTEMPTS = 5;
export const CHALLENGE_COOKIE = 'vid_2fa';
export const CHALLENGE_PATH = '/api/v1/auth/2fa';
export const RECOVERY_CODE_COUNT = 10;

const nowIso = () => new Date().toISOString();
const ctx = (userId) => `totp:${userId}`;
const row = (userId) => db.prepare('SELECT * FROM user_totp WHERE user_id = ?').get(userId);
const ensureRow = (userId) => db.prepare('INSERT OR IGNORE INTO user_totp (user_id) VALUES (?)').run(userId);

export const isEnabled = (userId) => !!db.prepare('SELECT 1 FROM user_totp WHERE user_id = ? AND enabled_at IS NOT NULL AND secret_enc IS NOT NULL').get(userId);

// ---------- policy ----------
export function requiredRoles() {
  const v = db.prepare("SELECT value FROM settings WHERE key = 'require_2fa_roles'").get()?.value;
  try {
    const a = JSON.parse(v || '[]');
    return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : [];
  } catch { return []; }
}

export function roleRequires2fa(role) { return requiredRoles().includes(role); }

/** True when the user must enrol before using anything else (§35.3). */
export const setupRequired = (user) => roleRequires2fa(user.role) && !(user.twoFactorEnabled ?? isEnabled(user.id));

export function securitySettings() {
  return {
    require_2fa_roles: requiredRoles(),
    roles: db.prepare('SELECT key, name FROM roles ORDER BY id').all().map((r) => ({ ...r })),
  };
}

export function updateSecuritySettings({ require_2fa_roles }) {
  const known = new Set(db.prepare('SELECT key FROM roles').all().map((r) => r.key));
  const bad = require_2fa_roles.filter((k) => !known.has(k));
  if (bad.length) throw ApiError.validation(`Unknown role: ${bad.join(', ')}`, [{ field: 'require_2fa_roles', message: `Unknown role: ${bad.join(', ')}` }]);
  const roles = [...new Set(require_2fa_roles)];
  db.prepare("INSERT INTO settings (key, value) VALUES ('require_2fa_roles', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify(roles));
  return securitySettings();
}

// ---------- lockout ----------
const lockedMsg = (until) => {
  const mins = Math.max(1, Math.ceil((Date.parse(until) - Date.now()) / 60_000));
  return `Too many incorrect verification codes. Two-step verification is locked for ${mins} minute${mins === 1 ? '' : 's'}.`;
};

function assertNotLocked(req, userId) {
  const r = row(userId);
  if (r?.locked_until && Date.parse(r.locked_until) > Date.now()) {
    audit(req, '2fa.blocked', 'user', userId, null, userId);
    throw new ApiError('RATE_LIMITED', lockedMsg(r.locked_until));
  }
}

/** Counts a wrong code/password; locks after MAX_FAILURES in the window. Throws 429 when this failure locked it. */
function recordFailure(req, userId, kind) {
  ensureRow(userId);
  const r = row(userId);
  const now = Date.now();
  const fresh = !r.failed_window_start || now - Date.parse(r.failed_window_start) > FAIL_WINDOW_MS;
  const count = fresh ? 1 : r.failed_count + 1;
  audit(req, '2fa.verify.failed', 'user', userId, { kind }, userId);
  if (count >= MAX_FAILURES) {
    const until = new Date(now + LOCK_MS).toISOString();
    db.prepare('UPDATE user_totp SET failed_count = 0, failed_window_start = NULL, locked_until = ? WHERE user_id = ?').run(until, userId);
    audit(req, '2fa.locked', 'user', userId, { locked_until: until }, userId);
    throw new ApiError('RATE_LIMITED', lockedMsg(until));
  }
  db.prepare('UPDATE user_totp SET failed_count = ?, failed_window_start = ? WHERE user_id = ?')
    .run(count, fresh ? new Date(now).toISOString() : r.failed_window_start, userId);
}

const resetFailures = (userId) => db.prepare('UPDATE user_totp SET failed_count = 0, failed_window_start = NULL, locked_until = NULL WHERE user_id = ?').run(userId);

const fieldError = (field, message) => ApiError.validation(message, [{ field, message }]);

async function checkPassword(req, userId, password) {
  const h = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId)?.password_hash;
  if (!h || !(await verifyPassword(String(password ?? ''), h))) {
    recordFailure(req, userId, 'reauth'); // wrong account password on a 2FA operation
    throw fieldError('password', 'Password is incorrect');
  }
}

// ---------- recovery codes ----------
let recoveryKeyCache = null;
let recoveryKeyFor = null;
function recoveryKey() {
  const k = encryptionKey();
  if (recoveryKeyFor !== k) {
    recoveryKeyCache = Buffer.from(crypto.hkdfSync('sha256', k, 'vidyora-recovery-codes', 'recovery-code-hmac/v1', 32));
    recoveryKeyFor = k;
  }
  return recoveryKeyCache;
}
export const normalizeRecoveryCode = (c) => String(c ?? '').toLowerCase().replace(/[\s-]/g, '');
const hashRecovery = (userId, code) => crypto.createHmac('sha256', recoveryKey()).update(`${userId}:${normalizeRecoveryCode(code)}`).digest('hex');

const RC_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
function newRecoveryCode() {
  const bytes = crypto.randomBytes(10);
  const s = [...bytes].map((b) => RC_ALPHABET[b & 31]).join('');
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

function replaceRecoveryCodes(userId) {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
  db.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT INTO user_recovery_codes (user_id, code_hash) VALUES (?, ?)');
  for (const c of codes) ins.run(userId, hashRecovery(userId, c));
  return codes;
}

export const recoveryCodesRemaining = (userId) => db.prepare('SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id = ? AND used_at IS NULL').get(userId).n;

// ---------- code checks ----------
/**
 * Verifies {code} (TOTP, replay-protected) or {recovery_code} (single use) for an enabled user. On a wrong code a
 * failure is recorded and a 400 thrown. Returns 'totp' | 'recovery'.
 */
function consumeCode(req, userId, { code, recovery_code }) {
  const r = row(userId);
  if (recovery_code !== undefined && recovery_code !== null && recovery_code !== '') {
    const hit = db.prepare('SELECT id FROM user_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL').get(userId, hashRecovery(userId, recovery_code));
    if (hit && db.prepare('UPDATE user_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').run(nowIso(), hit.id).changes === 1) {
      resetFailures(userId);
      audit(req, '2fa.recovery_code.used', 'user', userId, { remaining: recoveryCodesRemaining(userId) }, userId);
      return 'recovery';
    }
    recordFailure(req, userId, 'recovery_code');
    throw fieldError('recovery_code', 'This recovery code is not valid or was already used');
  }
  const key = base32Decode(decrypt(r.secret_enc, ctx(userId)));
  const step = verifyTotp(key, code, { afterStep: r.last_used_step });
  if (step !== null && db.prepare('UPDATE user_totp SET last_used_step = ? WHERE user_id = ? AND last_used_step < ?').run(step, userId, step).changes === 1) {
    resetFailures(userId);
    return 'totp';
  }
  const replay = step === null && verifyTotp(key, code, { afterStep: -1 }) !== null;
  recordFailure(req, userId, replay ? 'replay' : 'code');
  throw fieldError('code', replay ? 'This code was already used. Wait for the next code in your app.' : 'The verification code is incorrect');
}

// ---------- self-service ----------
export function status(user) {
  const r = row(user.id);
  return {
    enabled: !!(r?.enabled_at && r.secret_enc),
    enabled_at: r?.enabled_at ?? null,
    pending_setup: !!(r?.pending_secret_enc && !r.enabled_at),
    required: roleRequires2fa(user.role),
    recovery_codes_remaining: r?.enabled_at ? recoveryCodesRemaining(user.id) : 0,
  };
}

function issuer() {
  const v = db.prepare("SELECT value FROM settings WHERE key = 'org_name'").get()?.value;
  return (v && String(v).trim()) || 'VIDYORA';
}

export async function setup(req, user, { password }) {
  assertNotLocked(req, user.id);
  if (isEnabled(user.id)) throw ApiError.conflict('Two-step verification is already turned on');
  await checkPassword(req, user.id, password);
  const secret = generateSecret();
  ensureRow(user.id);
  db.prepare('UPDATE user_totp SET pending_secret_enc = ?, pending_created_at = ? WHERE user_id = ?').run(encrypt(secret, ctx(user.id)), nowIso(), user.id);
  audit(req, '2fa.setup', 'user', user.id);
  const iss = issuer();
  return { secret, otpauth_uri: otpauthUri({ secret, issuer: iss, account: user.email }), issuer: iss, account: user.email, algorithm: 'SHA1', digits: 6, period: 30 };
}

export function enable(req, user, { code }) {
  assertNotLocked(req, user.id);
  if (isEnabled(user.id)) throw ApiError.conflict('Two-step verification is already turned on');
  const r = row(user.id);
  if (!r?.pending_secret_enc) throw ApiError.conflict('Start the setup first');
  const secret = decrypt(r.pending_secret_enc, ctx(user.id));
  const step = verifyTotp(base32Decode(secret), code, { afterStep: 0 });
  if (step === null) {
    recordFailure(req, user.id, 'code');
    throw fieldError('code', 'The verification code is incorrect. Check the time on your phone and try again.');
  }
  const codes = transaction(() => {
    db.prepare(`UPDATE user_totp SET secret_enc = ?, pending_secret_enc = NULL, pending_created_at = NULL, enabled_at = ?,
                last_used_step = ?, failed_count = 0, failed_window_start = NULL, locked_until = NULL WHERE user_id = ?`)
      .run(encrypt(secret, ctx(user.id)), nowIso(), step, user.id);
    return replaceRecoveryCodes(user.id);
  });
  const revoked = revokeAll(user.id, '2fa_enabled', user.sessionId ?? null);
  audit(req, '2fa.enable', 'user', user.id, { other_sessions_revoked: revoked });
  return { enabled: true, recovery_codes: codes };
}

export async function disable(req, user, body) {
  assertNotLocked(req, user.id);
  if (!isEnabled(user.id)) throw ApiError.conflict('Two-step verification is not turned on');
  await checkPassword(req, user.id, body.password);
  consumeCode(req, user.id, body);
  transaction(() => {
    db.prepare('DELETE FROM user_totp WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').run(user.id);
  });
  audit(req, '2fa.disable', 'user', user.id);
  return { enabled: false };
}

export async function regenerateRecoveryCodes(req, user, body) {
  assertNotLocked(req, user.id);
  if (!isEnabled(user.id)) throw ApiError.conflict('Two-step verification is not turned on');
  await checkPassword(req, user.id, body.password);
  consumeCode(req, user.id, { code: body.code });
  const codes = transaction(() => replaceRecoveryCodes(user.id));
  audit(req, '2fa.recovery_codes.regenerate', 'user', user.id);
  return { recovery_codes: codes };
}

// ---------- login challenge ----------
let challengeKey = null;
let challengeKeyFor = null;
function chKey() {
  if (challengeKeyFor !== config.jwt.secret) {
    challengeKey = Buffer.from(crypto.hkdfSync('sha256', config.jwt.secret, 'vidyora-2fa-challenge', 'challenge-jwt/v1', 32));
    challengeKeyFor = config.jwt.secret;
  }
  return challengeKey;
}

/** After a correct password: sets the vid_2fa cookie. Returns the login response body. */
export function startChallenge(req, res, userId) {
  const jti = crypto.randomBytes(18).toString('base64url');
  const tv = db.prepare('SELECT token_version FROM users WHERE id = ?').get(userId)?.token_version ?? 0;
  const expires = new Date(Date.now() + CHALLENGE_TTL_S * 1000);
  db.prepare('INSERT INTO twofa_challenges (jti, user_id, expires_at) VALUES (?, ?, ?)').run(jti, userId, expires.toISOString());
  const token = jwt.sign({ sub: userId, tv, jti, typ: '2fa' }, chKey(), { algorithm: 'HS256', expiresIn: CHALLENGE_TTL_S, audience: 'vidyora-2fa' });
  res.cookie(CHALLENGE_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: config.isProd, path: CHALLENGE_PATH, expires });
  audit(req, 'login.2fa_challenge', 'user', userId, null, userId);
  return { two_factor_required: true, methods: ['totp', 'recovery_code'], expires_at: expires.toISOString() };
}

export const clearChallenge = (res) => res.clearCookie(CHALLENGE_COOKIE, { httpOnly: true, sameSite: 'strict', secure: config.isProd, path: CHALLENGE_PATH });

/** POST /auth/2fa/verify → { userId, method } or throws (401 expired challenge, 400 wrong code, 429 locked). */
export function verifyChallenge(req, res, body) {
  const expired = () => { clearChallenge(res); return ApiError.unauthenticated('Your sign-in attempt has expired. Please sign in again.'); };
  let p = null;
  try { p = jwt.verify(req.cookies?.[CHALLENGE_COOKIE] || '', chKey(), { algorithms: ['HS256'], audience: 'vidyora-2fa' }); } catch { p = null; }
  if (!p || p.typ !== '2fa' || typeof p.jti !== 'string') throw expired();
  const userId = Number(p.sub);
  const ch = db.prepare('SELECT * FROM twofa_challenges WHERE jti = ? AND user_id = ?').get(p.jti, userId);
  const u = db.prepare('SELECT status, token_version FROM users WHERE id = ?').get(userId);
  if (!ch || ch.used_at || Date.parse(ch.expires_at) <= Date.now() || ch.attempts >= CHALLENGE_MAX_ATTEMPTS
      || !u || u.status !== 'active' || (u.token_version ?? 0) !== p.tv || !isEnabled(userId)) throw expired();
  assertNotLocked(req, userId);
  db.prepare('UPDATE twofa_challenges SET attempts = attempts + 1 WHERE jti = ?').run(p.jti);
  const method = consumeCode(req, userId, body);
  if (db.prepare('UPDATE twofa_challenges SET used_at = ? WHERE jti = ? AND used_at IS NULL').run(nowIso(), p.jti).changes !== 1) throw expired();
  clearChallenge(res);
  return { userId, method };
}

// ---------- admin ----------
export function adminReset(req, actor, targetId) {
  const t = db.prepare('SELECT u.id, r.key AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(targetId);
  if (!t) throw ApiError.notFound('User');
  if (t.id === actor.id) throw ApiError.forbidden('Use Profile → Security to turn off your own two-step verification');
  if (!isEnabled(t.id)) throw ApiError.conflict('Two-step verification is not turned on for this user');
  transaction(() => {
    db.prepare('DELETE FROM user_totp WHERE user_id = ?').run(t.id);
    db.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').run(t.id);
  });
  const revoked = revokeAll(t.id, 'admin_2fa_reset');
  audit(req, 'user.2fa.reset', 'user', t.id, { sessions_revoked: revoked });
  return { id: t.id, two_factor_enabled: false };
}
