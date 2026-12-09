import { ok } from '../../utils/response.js';
import { audit } from '../../utils/audit.js';
import { clearAuthCookie } from '../../middleware/authenticate.js';
import { ApiError } from '../../utils/ApiError.js';
import { db } from '../../db/connection.js';
import { getUserView } from '../auth/auth.service.js';
import * as sec from './security.service.js';
import * as sessions from './sessions.service.js';

// ---------- 2FA ----------
export function verify(req, res) {
  const { userId, method } = sec.verifyChallenge(req, res, req.body);
  const authMethod = method === 'recovery' ? 'password+recovery' : 'password+totp';
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), userId);
  const user = getUserView(userId);
  sessions.purgeOld(userId);
  sessions.issueSession(req, res, user, authMethod);
  audit(req, 'login', 'user', userId, { mfa: method === 'recovery' ? 'recovery_code' : 'totp' }, userId);
  return ok(res, {
    user, two_factor_setup_required: false,
    used_recovery_code: method === 'recovery', recovery_codes_remaining: sec.recoveryCodesRemaining(userId),
  });
}

export const status = (req, res) => ok(res, sec.status(req.user));
export const setup = async (req, res) => ok(res, await sec.setup(req, req.user, req.body));
export const enable = (req, res) => ok(res, sec.enable(req, req.user, req.body));
export const disable = async (req, res) => ok(res, await sec.disable(req, req.user, req.body));
export const regenerate = async (req, res) => ok(res, await sec.regenerateRecoveryCodes(req, req.user, req.body));

// ---------- own sessions ----------
export const listSessions = (req, res) => ok(res, sessions.listActive(req.user.id, req.user.sessionId));

export function revokeSession(req, res) {
  const sid = req.valid.params.id;
  sessions.revokeOne(req.user.id, sid, 'user');
  const current = sid === req.user.sessionId;
  audit(req, 'session.revoke', 'session', sid, { current });
  if (current) clearAuthCookie(res);
  return ok(res, { id: sid, revoked: true, current });
}

export function revokeOthers(req, res) {
  const revoked = sessions.revokeAll(req.user.id, 'user_others', req.user.sessionId);
  audit(req, 'session.revoke_others', 'user', req.user.id, { revoked });
  return ok(res, { revoked });
}

// ---------- admin ----------
const PRIVILEGED = new Set(['admin', 'super_admin']);
function adminTarget(req) {
  const t = db.prepare('SELECT u.id, r.key AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ?').get(req.valid.params.id);
  if (!t) throw ApiError.notFound('User');
  if (PRIVILEGED.has(t.role) && !req.user.isSuperAdmin && t.id !== req.user.id) throw ApiError.forbidden('Only a Super Admin can manage admin accounts');
  return t;
}

export function userSessions(req, res) {
  const t = adminTarget(req);
  return ok(res, sessions.listActive(t.id, null));
}

export function revokeUserSession(req, res) {
  const t = adminTarget(req);
  const sid = req.valid.params.sessionId;
  sessions.revokeOne(t.id, sid, 'admin');
  audit(req, 'user.session.revoke', 'user', t.id, { session_id: sid });
  if (sid === req.user.sessionId) clearAuthCookie(res);
  return ok(res, { id: sid, revoked: true });
}

export function revokeUserSessions(req, res) {
  const t = adminTarget(req);
  const revoked = sessions.revokeAll(t.id, 'admin');
  audit(req, 'user.sessions.revoke_all', 'user', t.id, { revoked });
  if (t.id === req.user.id) clearAuthCookie(res);
  return ok(res, { revoked });
}

export const reset2fa = (req, res) => ok(res, sec.adminReset(req, req.user, req.valid.params.id));

// ---------- settings ----------
export const getSettings = (req, res) => ok(res, sec.securitySettings());
export function updateSettings(req, res) {
  const before = sec.requiredRoles();
  const out = sec.updateSecuritySettings(req.body);
  audit(req, 'settings.security.update', 'settings', null, { before, after: out.require_2fa_roles });
  return ok(res, out);
}
