import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './roles.controller.js';
import * as s from './roles.schemas.js';

const r = Router();

r.get('/roles', authenticate, can('roles.read'), c.listRoles);
r.get('/permissions', authenticate, can('roles.read'), c.listPermissions);
r.put('/roles/:id/permissions', authenticate, can('roles.manage'), validate(idParam, 'params'), validate(s.updatePermissionsSchema), c.setPermissions);

export default r;
