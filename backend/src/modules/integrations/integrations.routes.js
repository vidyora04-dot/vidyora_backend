// §38 meeting integrations routes. Literal paths (/integrations/available, /settings, /google_meet/*, /zoom/webhook)
// are registered before the /integrations/:provider ones.
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can, hasPermission } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import { fail } from '../../utils/response.js';
import { ApiError } from '../../utils/ApiError.js';
import * as c from './integrations.controller.js';
import * as s from './integrations.schemas.js';
import { PORTAL_PAGE } from './integrations.service.js';

const r = Router();
const params = validate(idParam, 'params');
/** :provider must be zoom | google_meet | teams — anything else is an unknown resource (404), not a bad request. */
const provider = (req, res, next) => {
  const r = s.providerParam.safeParse(req.params);
  if (!r.success) return next(ApiError.notFound('Integration'));
  req.valid = { ...(req.valid || {}), params: r.data };
  return next();
};

/** The OAuth callback is a browser navigation: answer problems with a redirect to the portal page, not JSON. */
const callbackGuard = (req, res, next) => authenticate(req, res, (err) => {
  res.set('Referrer-Policy', 'no-referrer');
  if (err) return res.redirect(302, `/portal/login?next=${encodeURIComponent(PORTAL_PAGE)}`);
  if (!hasPermission(req.user, 'settings.manage')) return res.redirect(302, `${PORTAL_PAGE}?error=forbidden`);
  return next();
});

const testLimiter = rateLimit({
  windowMs: 15 * 60_000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false,
  keyGenerator: (req) => `u${req.user?.id ?? 0}`,
  handler: (req, res) => fail(res, 429, 'RATE_LIMITED', 'Too many connection tests; wait a few minutes'),
});
const webhookLimiter = rateLimit({
  windowMs: 60_000, limit: Number(process.env.ZOOM_WEBHOOK_RATE_LIMIT) || 600, standardHeaders: 'draft-7', legacyHeaders: false,
  handler: (req, res) => fail(res, 429, 'RATE_LIMITED', 'Too many webhook calls'),
});

// public (signature-verified)
r.post('/integrations/zoom/webhook', webhookLimiter, c.zoomWebhook);

// class form + class meeting actions (teacher scope inside)
r.get('/integrations/available', authenticate, can('classes.read'), c.available);
r.get('/classes/:id/meeting', authenticate, can('classes.read'), params, c.classMeeting);
r.post('/classes/:id/meeting/retry', authenticate, can('classes.manage'), params, c.retry);
r.get('/classes/:id/meeting/host', authenticate, can('classes.manage'), params, c.host);
r.post('/classes/:id/meeting/recording/check', authenticate, can('classes.manage'), params, c.recordingCheck);
r.get('/classes/:id/meeting/participants', authenticate, can('attendance.manage'), params, c.participants);

// super admin
r.get('/integrations', authenticate, can('settings.manage'), c.overview);
r.put('/integrations/settings', authenticate, can('settings.manage'), validate(s.settingsSchema), c.updateSettings);
r.get('/integrations/google_meet/connect', authenticate, can('settings.manage'), validate(s.connectQuery, 'query'), c.googleConnect);
r.get('/integrations/google_meet/callback', callbackGuard, validate(s.callbackQuery, 'query'), c.googleCallback);
r.get('/integrations/:provider', authenticate, can('settings.manage'), provider, c.one);
r.put('/integrations/:provider/config', authenticate, can('settings.manage'), provider, c.setConfig);
r.post('/integrations/:provider/test', authenticate, can('settings.manage'), provider, testLimiter, c.test);
r.post('/integrations/:provider/disconnect', authenticate, can('settings.manage'), provider, c.disconnect);

export default r;
