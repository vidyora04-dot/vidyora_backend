import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './reports.controller.js';
import * as s from './reports.schemas.js';

const r = Router();

r.get('/reports/overview', authenticate, can('reports.read'), validate(s.overviewQuery, 'query'), c.overview);
r.get('/reports/insights', authenticate, can('reports.read'), validate(s.insightsQuery, 'query'), c.insights); // §36
r.get('/student/progress', authenticate, can('student.self'), c.studentProgress);
r.get('/batches/:id/progress', authenticate, can('batches.read'), validate(idParam, 'params'), c.batchProgress);

export default r;
