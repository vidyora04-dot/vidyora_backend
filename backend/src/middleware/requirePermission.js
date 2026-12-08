import { ApiError } from '../utils/ApiError.js';

export const hasPermission = (user, key) => !!user && (user.isSuperAdmin || user.permissions.has(key));

/** Require ALL listed permissions. super_admin implicitly has every permission. */
export const requirePermission = (...keys) => (req, res, next) => {
  if (!req.user) return next(ApiError.unauthenticated());
  const missing = keys.filter((k) => !hasPermission(req.user, k));
  if (missing.length) return next(ApiError.forbidden(`Missing permission: ${missing.join(', ')}`));
  return next();
};

/** Require at least ONE of the listed permissions. */
export const requireAnyPermission = (...keys) => (req, res, next) => {
  if (!req.user) return next(ApiError.unauthenticated());
  if (keys.some((k) => hasPermission(req.user, k))) return next();
  return next(ApiError.forbidden(`Missing permission: one of ${keys.join(', ')}`));
};
