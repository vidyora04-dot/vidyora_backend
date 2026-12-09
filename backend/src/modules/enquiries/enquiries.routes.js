import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { enquiryLimiter } from '../../middleware/rateLimiters.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './enquiries.controller.js';
import * as s from './enquiries.schemas.js';

const r = Router();

r.post('/public/enquiries', enquiryLimiter, validate(s.createEnquirySchema), c.create);
r.get('/enquiries', authenticate, can('enquiries.read'), validate(s.enquiriesQuery, 'query'), c.list);
r.get('/enquiries/:id', authenticate, can('enquiries.read'), validate(idParam, 'params'), c.get);
r.patch('/enquiries/:id', authenticate, can('enquiries.manage'), validate(idParam, 'params'), validate(s.updateEnquirySchema), c.update);

r.post('/enquiries/:id/convert', authenticate, can('enquiries.manage', 'users.create'), validate(idParam, 'params'), validate(s.convertSchema), c.convert);

export default r;
