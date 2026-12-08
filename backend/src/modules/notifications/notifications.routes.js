import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './notifications.controller.js';
import * as s from './notifications.schemas.js';

const r = Router();

r.get('/notifications', authenticate, validate(s.listQuery, 'query'), c.list);
r.post('/notifications/read-all', authenticate, c.readAll);
r.post('/notifications/broadcast', authenticate, can('notifications.broadcast'), validate(s.broadcastSchema), c.broadcast);
r.post('/notifications/:id/read', authenticate, validate(idParam, 'params'), c.read);

export default r;
