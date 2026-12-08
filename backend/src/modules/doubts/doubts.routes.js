import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import { idParam } from '../../utils/schemas.js';
import * as c from './doubts.controller.js';
import { fileUpload, validateUpload } from '../../utils/fileUpload.js';
import * as s from './doubts.schemas.js';

const r = Router();

r.get('/doubts', authenticate, can('doubts.answer'), validate(s.doubtsQuery, 'query'), c.list);
const answerUpload = fileUpload({ field: 'attachment', subdir: 'doubts', exts: ['png', 'jpg', 'jpeg', 'webp', 'pdf'], maxMb: 10 });
r.post('/doubts/:id/answer', authenticate, can('doubts.answer'), validate(idParam, 'params'), answerUpload, validateUpload(s.answerSchema), c.answer);
r.get('/doubts/:id/attachment', authenticate, validate(idParam, 'params'), c.attachment);
r.get('/doubts/:id/answer-attachment', authenticate, validate(idParam, 'params'), c.answerAttachment);

export default r;
