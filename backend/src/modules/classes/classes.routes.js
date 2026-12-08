import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './classes.controller.js';
import * as s from './classes.schemas.js';

const r = Router();
const params = validate(idParam, 'params');

r.get('/public/free-sessions', c.publicFreeSessions);
r.get('/classes', authenticate, can('classes.read'), validate(s.classesQuery, 'query'), c.list);
r.post('/classes', authenticate, can('classes.manage'), validate(s.createClassSchema), c.create);
r.patch('/classes/:id', authenticate, can('classes.manage'), params, validate(s.updateClassSchema), c.update);
r.post('/classes/:id/start', authenticate, can('classes.manage'), params, c.start);
r.post('/classes/:id/end', authenticate, can('classes.manage'), params, c.end);
r.delete('/classes/:id', authenticate, can('classes.manage'), params, c.remove);

export default r;
