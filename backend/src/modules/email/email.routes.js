// v5 §28.1 email API (super admin: `settings.manage`).
import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { emailTestLimiter } from '../../middleware/rateLimiters.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './email.controller.js';
import * as s from './email.schemas.js';

const r = Router();
const staff = [authenticate, can('settings.manage')];

r.get('/email/status', ...staff, c.status);
r.get('/email/outbox', ...staff, validate(s.outboxQuery, 'query'), c.list);
r.get('/email/outbox/:id', ...staff, validate(idParam, 'params'), c.get);
r.post('/email/test', ...staff, emailTestLimiter, validate(s.testSchema), c.sendTest);

export default r;
