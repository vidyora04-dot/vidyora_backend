import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './users.controller.js';
import * as s from './users.schemas.js';

const r = Router();
const params = validate(idParam, 'params');

r.get('/users', authenticate, can('users.read'), validate(s.listUsersQuery, 'query'), c.list);
r.get('/users/:id', authenticate, can('users.read'), params, c.get);
r.post('/users', authenticate, can('users.create'), validate(s.createUserSchema), c.create);
r.patch('/users/:id', authenticate, can('users.update'), params, validate(s.updateUserSchema), c.update);
r.post('/users/:id/reset-password', authenticate, can('users.update'), params, validate(s.resetPasswordSchema), c.resetPassword);
r.get('/users/:id/progress', authenticate, can('users.read'), params, c.progress);
r.delete('/users/:id', authenticate, can('users.delete'), params, c.remove);
r.post('/users/:id/anonymize', authenticate, can('users.delete'), params, c.anonymize);

export default r;
