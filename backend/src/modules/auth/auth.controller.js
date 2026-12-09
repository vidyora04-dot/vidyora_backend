import jwt from 'jsonwebtoken';
import { config } from '../../config/env.js';
import * as service from './auth.service.js';
import { ok, created } from '../../utils/response.js';
import { ApiError } from '../../utils/ApiError.js';
import { audit } from '../../utils/audit.js';
import { clearAuthCookie } from '../../middleware/authenticate.js';
import { sendWelcomeMail, sendPasswordResetMail, sendPasswordChangedMail } from '../email/email.service.js';

const isLoopback = (ip) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

function setAuthCookie(res, user) {
  const token = service.signToken(user);
  const { exp } = jwt.decode(token);
  res.cookie(config.cookieName, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd,
    path: '/',
    expires: new Date(exp * 1000),
  });
}

export function register(req, res) {
  const user = service.register(req.body);
  setAuthCookie(res, user);
  audit(req, 'register', 'user', user.id, { email: user.email }, user.id);
  sendWelcomeMail(req, user, { selfRegistered: true }); // v5 §28.1 (async, never blocks/fails the request)
  // data is the user itself; `user` is also included so clients can read data.user like /auth/login.
  return created(res, { ...user, user });
}

export async function login(req, res) {
  const user = await service.login(req.body, (action, userId, meta) => audit(req, action, 'user', userId, meta, userId));
  setAuthCookie(res, user);
  audit(req, 'login', 'user', user.id, null, user.id);
  return ok(res, { user });
}

export function logout(req, res) {
  if (req.user) {
    audit(req, 'logout', 'user', req.user.id);
    service.bumpTokenVersion(req.user.id); // a copied cookie stops working after logout
  }
  clearAuthCookie(res);
  return ok(res, { message: 'Logged out' });
}

export const me = (req, res) => ok(res, service.getUserView(req.user.id));

export const updateMe = (req, res) => ok(res, service.updateMe(req.user.id, req.body));

export function changePassword(req, res) {
  // QA §31: 5 wrong current passwords in 15 min → 429 for this account (stops brute force from a stolen session).
  if (service.changePasswordThrottled(req.user.id)) {
    audit(req, 'password.change.blocked', 'user', req.user.id);
    throw new ApiError('RATE_LIMITED', 'Too many incorrect current passwords. Please try again in 15 minutes or use "Forgot password".');
  }
  try {
    service.changePassword(req.user.id, req.body); // ends every other session (token_version bump)
  } catch (err) {
    if (err instanceof ApiError && err.details?.[0]?.field === 'current_password') audit(req, 'password.change.failed', 'user', req.user.id);
    throw err;
  }
  setAuthCookie(res, req.user); // …but keeps this one signed in
  audit(req, 'password.change', 'user', req.user.id);
  sendPasswordChangedMail(req, req.user.id);
  return ok(res, { message: 'Password updated' });
}

export function forgotPassword(req, res) {
  const reset = service.createPasswordReset(req.body.email);
  const data = { sent: true };
  if (reset) {
    audit(req, 'password.reset.request', 'user', reset.userId, null, reset.userId);
    // v5 §28.1: the link is mailed (or recorded in the outbox when SMTP is not configured). Unknown/suspended emails get
    // the same response and no mail (no account enumeration). The link is never logged (§25).
    sendPasswordResetMail(req, reset.userId, reset.token);
    // Additionally returned only when explicitly enabled (DEV_RESET_LINKS=1, never in production) AND the request
    // comes from this machine.
    if (config.devResetLinks && isLoopback(req.ip)) {
      data.dev_reset_url = `/portal/reset-password.html?token=${encodeURIComponent(reset.token)}`;
    }
  }
  return ok(res, data);
}

export function resetPassword(req, res) {
  const userId = service.resetPassword(req.body);
  audit(req, 'password.reset', 'user', userId, null, userId);
  sendPasswordChangedMail(req, userId);
  return ok(res, { message: 'Password has been reset. You can now log in.' });
}
