import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { loadAuthUser } from '../modules/auth/auth.service.js';
import { verifySession } from '../utils/sessionToken.js';

export const clearAuthCookie = (res) => res.clearCookie(config.cookieName, {
  httpOnly: true, sameSite: 'lax', secure: config.isProd, path: '/',
});

/**
 * Verifies the vid_token cookie, then re-loads the user, role and permissions
 * from the DB on every request (so suspensions / permission edits apply at once).
 * Sets req.user = { id, name, email, role, role_name, status, permissions:Set, isSuperAdmin }.
 */
export function authenticate(req, res, next) {
  const token = req.cookies?.[config.cookieName];
  if (!token) return next(ApiError.unauthenticated());

  const payload = verifySession(req, token); // §34: verified once per request (shared with the rate limiter)
  if (!payload) {
    clearAuthCookie(res);
    return next(ApiError.unauthenticated('Your session has expired. Please log in again.'));
  }

  const user = loadAuthUser(Number(payload.sub));
  if (!user) {
    clearAuthCookie(res);
    return next(ApiError.unauthenticated('Account no longer exists'));
  }
  if ((payload.tv ?? 0) !== user.tokenVersion) {
    clearAuthCookie(res);
    return next(ApiError.unauthenticated('Your session has ended. Please log in again.'));
  }
  if (user.status !== 'active') {
    clearAuthCookie(res);
    return next(ApiError.unauthenticated('Your account is suspended. Please contact support.'));
  }
  req.user = user;
  return next();
}
