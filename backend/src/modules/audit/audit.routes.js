import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import * as c from './audit.controller.js';
import * as s from './audit.schemas.js';

const r = Router();

r.get('/audit-logs', authenticate, can('audit.read'), validate(s.auditQuery, 'query'), c.list);

export default r;
