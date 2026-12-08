import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import * as c from './dashboard.controller.js';

const r = Router();

r.get('/dashboard/admin', authenticate, can('dashboard.admin'), c.admin);
r.get('/dashboard/teacher', authenticate, can('dashboard.teacher'), c.teacher);

export default r;
