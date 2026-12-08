import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { requirePermission as can } from '../../middleware/requirePermission.js';
import { validate } from '../../middleware/validate.js';
import * as c from './student.controller.js';
import { fileUpload, validateUpload } from '../../utils/fileUpload.js';
import * as s from './student.schemas.js';

const r = Router();
const self = [authenticate, can('student.self')];

r.get('/student/dashboard', ...self, c.dashboard);
r.get('/student/courses', ...self, c.courses);
r.get('/student/classes', ...self, validate(s.classesQuery, 'query'), c.classes);
r.get('/student/materials', ...self, validate(s.materialsQuery, 'query'), c.materials);
r.get('/student/doubts', ...self, c.doubts);
const doubtImage = fileUpload({ field: 'image', subdir: 'doubts', exts: ['png', 'jpg', 'jpeg', 'webp'], maxMb: 10 });
r.post('/student/doubts', ...self, can('doubts.ask'), doubtImage, validateUpload(s.askDoubtSchema), c.askDoubt);

export default r;
