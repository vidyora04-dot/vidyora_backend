import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './live.controller.js';
import * as s from './live.schemas.js';

// The WebSocket endpoint itself (GET /api/v1/live/ws?class_id=) is attached to the HTTP server in live.ws.js.
const r = Router();
const params = validate(idParam, 'params');

r.get('/live/config', authenticate, c.config);
r.get('/live/classes/:id', authenticate, params, c.classInfo);
r.get('/classes/:id/chat', authenticate, params, validate(s.chatQuery, 'query'), c.chat);
r.get('/classes/:id/participation', authenticate, can('attendance.manage'), params, c.participation);

// v4 settings (meeting provider, recording quota/retention) — kept apart from the public site settings.
r.get('/settings/media', authenticate, can('settings.manage'), c.getMediaSettings);
r.put('/settings/media', authenticate, can('settings.manage'), validate(s.mediaSettingsSchema), c.putMediaSettings);

export default r;
