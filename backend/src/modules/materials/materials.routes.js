import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './materials.controller.js';
import * as s from './materials.schemas.js';
import { uploadSingleFile } from '../../utils/uploads.js';
import { uploadLimiter } from '../../middleware/rateLimiters.js';

const r = Router();

r.get('/materials', authenticate, can('materials.read'), validate(s.materialsQuery, 'query'), c.list);
r.post('/materials', authenticate, can('materials.manage'), validate(s.createMaterialSchema), c.create);
r.post('/materials/upload', authenticate, can('materials.manage'), uploadLimiter, uploadSingleFile, c.upload);
r.get('/materials/:id/file', authenticate, validate(idParam, 'params'), validate(s.fileQuery, 'query'), c.file);
r.delete('/materials/:id', authenticate, can('materials.manage'), validate(idParam, 'params'), c.remove);

export default r;
