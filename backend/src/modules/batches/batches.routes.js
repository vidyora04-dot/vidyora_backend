import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './batches.controller.js';
import * as s from './batches.schemas.js';

const r = Router();
const params = validate(idParam, 'params');

r.get('/batches', authenticate, can('batches.read'), validate(s.batchesQuery, 'query'), c.list);
r.get('/batches/:id', authenticate, can('batches.read'), params, c.get);
r.post('/batches', authenticate, can('batches.manage'), validate(s.createBatchSchema), c.create);
r.patch('/batches/:id', authenticate, can('batches.manage'), params, validate(s.updateBatchSchema), c.update);
r.delete('/batches/:id', authenticate, can('batches.manage'), params, c.remove);
r.post('/batches/:id/enrollments', authenticate, can('enrollments.manage'), params, validate(s.enrollSchema), c.enroll);
r.delete('/enrollments/:id', authenticate, can('enrollments.manage'), params, c.unenroll);

export default r;
