import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import * as c from './settings.controller.js';
import * as s from './settings.schemas.js';

const r = Router();

r.get('/public/settings', c.publicSettings);
r.get('/settings', authenticate, can('settings.manage'), c.get);
r.put('/settings', authenticate, can('settings.manage'), validate(s.updateSettingsSchema), c.update);

export default r;
