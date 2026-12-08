import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can, hasPermission } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './youtube.controller.js';
import * as s from './youtube.schemas.js';
import { PORTAL_PAGE } from './youtube.service.js';

const r = Router();

/** The OAuth callback is a browser navigation: answer problems with a redirect to the portal page, not JSON. */
const callbackGuard = (req, res, next) => authenticate(req, res, (err) => {
  res.set('Referrer-Policy', 'no-referrer');
  if (err) return res.redirect(302, `/portal/login.html?next=${encodeURIComponent(PORTAL_PAGE)}`);
  if (!hasPermission(req.user, 'youtube.manage')) return res.redirect(302, `${PORTAL_PAGE}?error=forbidden`);
  return next();
});

r.get('/youtube/status', authenticate, can('youtube.manage'), c.status);
r.put('/youtube/config', authenticate, can('youtube.manage'), validate(s.configSchema), c.setConfig);
r.get('/youtube/connect', authenticate, can('youtube.manage'), validate(s.connectQuery, 'query'), c.connect);
r.get('/youtube/callback', callbackGuard, validate(s.callbackQuery, 'query'), c.callback);
r.post('/youtube/disconnect', authenticate, can('youtube.manage'), c.disconnect);
r.post('/recordings/:id/youtube', authenticate, can('recordings.publish'), validate(idParam, 'params'), validate(s.publishSchema), c.publish);
r.get('/public/videos', c.publicVideos);

export default r;
