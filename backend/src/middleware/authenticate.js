import { config } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { loadAuthUser } from '../modules/auth/auth.service.js';
import { verifySession } from '../utils/sessionToken.js';
import { liveSession } from '../modules/security/sessions.service.js';
import { setupRequired } from '../modules/security/security.service.js';

export const clearAuthCookie = (res) => res.clearCookie(config.cookieName, {
  httpOnly: true, sameSite: 'lax', secure: config.isProd, path: '/',
});

/**
 * Verifies the vid_token cookie, then re-loads the user, role and permissions
 * from the DB on every request (so suspensions / permission edits apply at once).
 * §35: the token's session (`sid`) must be live, and users of a 2FA-required role without 2FA get 403
 * TWO_FACTOR_REQUIRED (except on the enrollment routes, which use authenticateEnrollment).
 * Sets req.user = { id, name, email, role, role_name, status, permissions:Set, isSuperAdmin, sessionId, twoFactorEnabled }.
 */
function authenticateWith(allowPending2fa) {
  return function authenticate(req, res, next) {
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
    if ((payload.tv ?? 0) !== user.tokenVersion || !liveSession(payload.sid, user, req.ip)) {
      clearAuthCookie(res);
      return next(ApiError.unauthenticated('Your session has ended. Please log in again.'));
    }
    if (user.status !== 'active') {
      clearAuthCookie(res);
      return next(ApiError.unauthenticated('Your account is suspended. Please contact support.'));
    }
    user.sessionId = payload.sid;
    req.user = user;
    if (!allowPending2fa && setupRequired(user)) {
      return next(new ApiError('TWO_FACTOR_REQUIRED', 'Your role requires two-step verification. Set it up to continue.'));
    }
    return next();
  };
}

export const authenticate = authenticateWith(false);
/** §35.3: also lets users who still have to enrol in 2FA through (GET /auth/me, logout, 2FA enrollment). */
export const authenticateEnrollment = authenticateWith(true);
