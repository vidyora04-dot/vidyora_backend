// §35 account security routes (2FA, sessions, admin session/2FA management, security settings).
import { Router } from 'express';
import { authenticate, authenticateEnrollment } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { twoFactorLimiter } from '../../middleware/rateLimiters.js';
import { idParam } from '../../utils/schemas.js';
import { ApiError } from '../../utils/ApiError.js';
import * as c from './security.controller.js';
import * as s from './security.schemas.js';

const r = Router();
const params = validate(idParam, 'params');
const superAdmin = (req, res, next) => next(req.user?.isSuperAdmin ? undefined : ApiError.forbidden('Only a Super Admin can do this'));

r.post('/auth/2fa/verify', twoFactorLimiter, validate(s.verifySchema), c.verify);
r.get('/auth/2fa/status', authenticateEnrollment, c.status);
r.post('/auth/2fa/setup', authenticateEnrollment, twoFactorLimiter, validate(s.setupSchema), c.setup);
r.post('/auth/2fa/enable', authenticateEnrollment, twoFactorLimiter, validate(s.enableSchema), c.enable);
r.post('/auth/2fa/disable', authenticate, twoFactorLimiter, validate(s.disableSchema), c.disable);
r.post('/auth/2fa/recovery-codes', authenticate, twoFactorLimiter, validate(s.regenerateSchema), c.regenerate);

r.get('/auth/sessions', authenticate, c.listSessions);
r.post('/auth/sessions/revoke-others', authenticate, c.revokeOthers);
r.delete('/auth/sessions/:id', authenticate, params, c.revokeSession);

r.get('/users/:id/sessions', authenticate, can('users.update'), params, c.userSessions);
r.post('/users/:id/sessions/revoke-all', authenticate, can('users.update'), params, c.revokeUserSessions);
r.delete('/users/:id/sessions/:sessionId', authenticate, can('users.update'), validate(s.userSessionParams, 'params'), c.revokeUserSession);
r.post('/users/:id/2fa/reset', authenticate, superAdmin, params, c.reset2fa);

r.get('/settings/security', authenticate, can('settings.manage'), c.getSettings);
r.put('/settings/security', authenticate, superAdmin, validate(s.securitySettingsSchema), c.updateSettings);

export default r;
